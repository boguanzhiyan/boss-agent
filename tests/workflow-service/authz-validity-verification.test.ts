/**
 * ADR-0002 v5 签字前核验证据（三项必答）——全部在测试域，不触碰生产 authz 链路
 * （真实版本端点/票据 claim/治理管线均不在本文件；参考实现仅作证据装置）。
 *
 * 证据 1（撤权时延）：参考校验器的严格相等/TTL 上限装配拒绝/超时 fail-closed/
 *   缓存窗口语义 + δ 测量方法学实测（进程内 δ_source=0，D_allow 实测=TTL_cache）。
 * 证据 2（创建时基线）：callerContextJson 快照确为 create 时刻持久化、Worker 派发
 *   身份取自快照而非系统身份；基线缺失(NULL)一律拒；决议人版本不覆盖申请人基线。
 * 证据 3（执行路径）：Worker 异步派发路径（execution-entry advanceFor → scheduler
 *   runTick → approvalGuard，execution-entry.ts:302 接线）上，版本不匹配 → sticky
 *   deny（零外呼零 attempt）；端点不可用 → 同样拦截不绕过。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { CallerContext } from '@boss-agent/contracts'
import { BossAgentStorage } from '@boss-agent/storage'
import { loadMigrations } from '@boss-agent/storage/migrations'
import {
  AttemptRepository,
  ReconciliationRepository,
  StepExecutor,
  WorkflowRepository,
  WorkflowScheduler,
  type ExternalCaller,
} from '@boss-agent/workflow'
import {
  BUILTIN_PRESETS,
  ExecutionEntry,
  PresetRegistry,
  WorkflowService,
  reconcileApprovals,
  WorkflowAuditRepository,
} from '@boss-agent/workflow-service'

const migrationsDir = fileURLToPath(new URL('../../storage/migrations/', import.meta.url))

// ── 参考实现（证据装置，非生产代码）─────────────────────────────────────

/** 参考版本端点：进程内存版本库 + 故障/延迟注入（扮演客户授权源的版本查询接口）。 */
class ReferenceVersionEndpoint {
  private readonly versions = new Map<string, number>()
  down = false
  delayMs = 0
  malformed = false
  queryCount = 0

  key(tenant: string, subject: string) { return `${tenant}§${subject}` }
  bump(tenant: string, subject: string): number {
    const v = (this.versions.get(this.key(tenant, subject)) ?? 0) + 1
    this.versions.set(this.key(tenant, subject), v)
    return v
  }
  set(tenant: string, subject: string, v: number) { this.versions.set(this.key(tenant, subject), v) }

  /** 模拟 GET /authz/version：故障注入优先于正常返回。 */
  async query(tenant: string, subject: string): Promise<{ version: number; versionTimestamp: number }> {
    this.queryCount++
    if (this.delayMs > 0) await new Promise((r) => setTimeout(r, this.delayMs))
    if (this.down) throw new Error('endpoint unreachable')
    if (this.malformed) return { version: Number.NaN, versionTimestamp: Date.now() }
    const v = this.versions.get(this.key(tenant, subject))
    if (v === undefined) throw new Error('subject unknown')
    return { version: v, versionTimestamp: Date.now() }
  }
}

type ValidityVerdict =
  | { valid: true; source: 'live' | 'cache' }
  | { valid: false; code: 'authorization-revoked' | 'authorization-status-unavailable' }

/**
 * 参考校验器：ADR-0002 v5 §3.6 的逐条落地形态——
 * 严格相等（</>/伪造高版本/缺失/非整数全拒）、TTL 上限装配拒绝（读 ≤60s/写必 0）、
 * 超时 fail-closed、缓存只存版本快照（不存放行结论）、TTL 过期重查。
 */
class ReferenceValidityChecker {
  private readonly cache = new Map<string, { version: number; fetchedAt: number }>()
  constructor(
    private readonly endpoint: ReferenceVersionEndpoint,
    private readonly opts: { readTtlMs: number; writeTtlMs: number; timeoutMs: number; now?: () => number },
  ) {
    // §3.6-③：TTL 超上限装配期解析失败（fail-loud）
    if (opts.readTtlMs > 60_000) throw new Error('read TTL 超上限（≤60s）')
    if (opts.writeTtlMs !== 0) throw new Error('写路径 TTL 必须为 0（每次派发前真实查询）')
    if (opts.timeoutMs > 3_000) throw new Error('超时上限 3s')
  }
  private now() { return this.opts.now?.() ?? Date.now() }

  async assertValid(tenant: string, subject: string, ticketVersion: unknown, path: 'read' | 'write'): Promise<ValidityVerdict> {
    // §3.6-⑤：票据版本缺失/非整数 → 拒绝（不作自证依据）
    if (typeof ticketVersion !== 'number' || !Number.isInteger(ticketVersion)) {
      return { valid: false, code: 'authorization-revoked' }
    }
    const k = `${tenant}§${subject}`
    const ttl = path === 'write' ? this.opts.writeTtlMs : this.opts.readTtlMs
    const hit = this.cache.get(k)
    let current: number
    let source: 'live' | 'cache'
    if (hit !== undefined && this.now() - hit.fetchedAt < ttl) {
      current = hit.version
      source = 'cache'
    } else {
      let res: { version: number; versionTimestamp: number }
      try {
        res = await Promise.race([
          this.endpoint.query(tenant, subject),
          new Promise<never>((_, rej) => setTimeout(() => rej(new Error('timeout')), this.opts.timeoutMs)),
        ])
      } catch {
        // §3.3/§3.6-④：不可达/超时 → fail-closed，不用旧缓存续命
        return { valid: false, code: 'authorization-status-unavailable' }
      }
      // 畸形响应/版本字段缺失 → 拒绝
      if (!Number.isInteger(res.version)) return { valid: false, code: 'authorization-status-unavailable' }
      current = res.version
      source = 'live'
      this.cache.set(k, { version: current, fetchedAt: this.now() })
    }
    // §3.6-⑤：严格相等——旧票（<）与伪造高版本（>）同一 deny code
    return current === ticketVersion
      ? { valid: true, source }
      : { valid: false, code: 'authorization-revoked' }
  }
}

// ── 工作流夹具（复用 D-3/D-4 形态）──────────────────────────────────────

const WRITE_GATED_DEF = {
  defName: 'write-gated-demo',
  defVersion: '1',
  description: 'ADR-0002 核验定义：准备 → 审批门 → 写步骤',
  outputStepSeq: 3,
  steps: [
    { seq: 1, stepType: 'domain-tool', toolName: 'mock.read-a', arguments: {}, failurePolicy: 'abort', description: '准备' },
    { seq: 2, stepType: 'approval-gate', dependsOnSeq: [1], failurePolicy: 'abort', description: '人工审批' },
    {
      seq: 3, stepType: 'domain-tool', toolName: 'boss_agent_create_purchase_order', dependsOnSeq: [2],
      arguments: { plant: '${input.plant}', materialCode: 'M-3003', quantity: '${input.qty}' },
      failurePolicy: 'abort', description: '创建采购单（写操作）',
    },
  ],
} as const

const applicant: CallerContext = {
  subject: 'op-user', tenant: 't1', dataScopes: [],
  permissions: ['workflow:start', 'workflow:read', 'workflow:approve'],
  source: 'development-config',
}
const approver: CallerContext = {
  subject: 'boss-1', tenant: 't1', dataScopes: [],
  permissions: ['workflow:read', 'workflow:approve'],
  source: 'development-config',
}
const systemCaller: CallerContext = {
  subject: 'system-worker', tenant: 't1', dataScopes: [], permissions: [],
  source: 'development-config',
}

function openHarness() {
  const dir = mkdtempSync(join(tmpdir(), 'authz-verify-'))
  const storage = BossAgentStorage.open(join(dir, 'wf.db'))
  storage.runMigrations(loadMigrations(migrationsDir))
  const allTools = new Set([
    ...BUILTIN_PRESETS.flatMap((p) => p.steps.map((s) => s.toolName)),
    'mock.read-a', 'boss_agent_create_purchase_order',
  ])
  const service = new WorkflowService({
    storage,
    referenceableTools: allTools,
    presets: new PresetRegistry([...BUILTIN_PRESETS, WRITE_GATED_DEF as never]),
  })
  const close = () => {
    storage.close()
    rmSync(dir, { recursive: true, force: true })
  }
  return { dir, storage, service, close }
}

/** 建单 → start → tick 到 gate waiting → 批准（写步骤 ready 待派发）。 */
async function toApproved(h: ReturnType<typeof openHarness>) {
  const created = h.service.create({ defName: 'write-gated-demo', arguments: { plant: 'HB03', qty: 50 } }, applicant)
  h.service.start(created.intentId, applicant)
  const wfId = h.service.repositories.intents.get(created.intentId)!.engineWorkflowId!
  const driver = new ExecutionEntry({
    storage: h.storage,
    externalCaller: { async call() { return { httpStatus: 200, effect: 'succeeded' as const, externalRef: 'PO-1' } } },
    authorizer: { authorize: async () => ({ allowed: true }) },
    // D-4：写步骤派发须登记校验器；本证据关注版本维度，登记恒过校验器
    businessPreconditions: new Map([['boss_agent_create_purchase_order', { validate: async () => ({ ok: true }) as const }]]),
  })
  let gate: { stepId: string; seq: number; status: string } | undefined
  for (let i = 0; i < 6; i++) {
    await driver.advanceFor(created.intentId, systemCaller).catch(() => {})
    const steps = h.service.repositories.engineWorkflows.listSteps(wfId)
    gate = steps.find((s) => s.stepType === 'approval-gate')
    if (gate?.status === 'waiting') break
  }
  reconcileApprovals(h.storage, new WorkflowAuditRepository(h.storage))
  expect(gate?.status).toBe('waiting')
  h.service.approvals.decide(created.intentId, gate!.seq, approver, { decision: 'approved', reason: 'ok' })
  const writeStep = h.service.repositories.engineWorkflows.listSteps(wfId)
    .find((s) => s.toolName === 'boss_agent_create_purchase_order')!
  // gate 已 completed；写步骤的 pending→ready 推进与派发判定都在下一次 runTick
  // （就绪推进由调度器 computeReady 完成，decide 只收敛 gate 与实例派生态）
  expect(h.service.repositories.engineWorkflows.getStep(gate!.stepId)!.status).toBe('completed')
  return { intentId: created.intentId, wfId, writeStepId: writeStep.stepId }
}

const rows = (h: ReturnType<typeof openHarness>, sql: string, ...p: unknown[]) =>
  h.storage.prepare(sql).all(...p) as Array<Record<string, unknown>>

describe('ADR-0002 v5 核验证据', () => {
  let h: ReturnType<typeof openHarness>
  beforeEach(() => { h = openHarness() })
  afterEach(() => { h.close() })

  // ── 证据 1：撤权时延契约（参考实现逐条实测）────────────────────────────

  it('E1-a 严格相等：旧票/伪造高版本/缺失/非整数全拒（同一 deny code）', async () => {
    const ep = new ReferenceVersionEndpoint()
    ep.set('t1', 'op-user', 8)
    const checker = new ReferenceValidityChecker(ep, { readTtlMs: 60_000, writeTtlMs: 0, timeoutMs: 1_000 })
    expect((await checker.assertValid('t1', 'op-user', 8, 'read'))).toMatchObject({ valid: true, source: 'live' })
    expect((await checker.assertValid('t1', 'op-user', 7, 'write'))).toMatchObject({ valid: false, code: 'authorization-revoked' })
    expect((await checker.assertValid('t1', 'op-user', 9, 'write'))).toMatchObject({ valid: false, code: 'authorization-revoked' })
    expect((await checker.assertValid('t1', 'op-user', undefined, 'write'))).toMatchObject({ valid: false, code: 'authorization-revoked' })
    expect((await checker.assertValid('t1', 'op-user', '8', 'write'))).toMatchObject({ valid: false, code: 'authorization-revoked' })
    expect((await checker.assertValid('t1', 'op-user', 8.5, 'write'))).toMatchObject({ valid: false, code: 'authorization-revoked' })
  })

  it('E1-b TTL 上限装配拒绝：读 >60s / 写 ≠0 / 超时 >3s 一律解析失败', () => {
    const ep = new ReferenceVersionEndpoint()
    expect(() => new ReferenceValidityChecker(ep, { readTtlMs: 60_001, writeTtlMs: 0, timeoutMs: 1_000 })).toThrow()
    expect(() => new ReferenceValidityChecker(ep, { readTtlMs: 60_000, writeTtlMs: 1, timeoutMs: 1_000 })).toThrow()
    expect(() => new ReferenceValidityChecker(ep, { readTtlMs: 60_000, writeTtlMs: 0, timeoutMs: 3_001 })).toThrow()
    // 边界值合法
    expect(() => new ReferenceValidityChecker(ep, { readTtlMs: 60_000, writeTtlMs: 0, timeoutMs: 3_000 })).not.toThrow()
  })

  it('E1-c 超时 fail-closed：端点延迟 200ms > 超时 50ms → unavailable，且实际等待 ≈ 超时上界', async () => {
    const ep = new ReferenceVersionEndpoint()
    ep.set('t1', 'op-user', 8)
    ep.delayMs = 200
    const checker = new ReferenceValidityChecker(ep, { readTtlMs: 60_000, writeTtlMs: 0, timeoutMs: 50 })
    const t0 = Date.now()
    const v = await checker.assertValid('t1', 'op-user', 8, 'write')
    const elapsed = Date.now() - t0
    expect(v).toMatchObject({ valid: false, code: 'authorization-status-unavailable' })
    expect(elapsed).toBeLessThan(200) // 不等端点慢响应
    expect(elapsed).toBeGreaterThanOrEqual(45) // 确实等了超时窗
  })

  it('E1-d 缓存窗口：TTL 内用快照（source=cache）；端点 down 且快照过期 → unavailable（不续命）', async () => {
    let clock = 1_000_000
    const ep = new ReferenceVersionEndpoint()
    ep.set('t1', 'op-user', 8)
    const checker = new ReferenceValidityChecker(ep, { readTtlMs: 60_000, writeTtlMs: 0, timeoutMs: 1_000, now: () => clock })
    expect((await checker.assertValid('t1', 'op-user', 8, 'read'))).toMatchObject({ valid: true, source: 'live' })
    clock += 30_000 // TTL 内
    expect((await checker.assertValid('t1', 'op-user', 8, 'read'))).toMatchObject({ valid: true, source: 'cache' })
    expect(ep.queryCount).toBe(1) // 缓存命中不再查询
    ep.down = true
    clock += 31_000 // 超过 TTL
    const v = await checker.assertValid('t1', 'op-user', 8, 'read')
    expect(v).toMatchObject({ valid: false, code: 'authorization-status-unavailable' })
  })

  it('E1-e δ 测量方法学实测：注入 bump 后 ≤100ms 间隔探测，D_allow = TTL_cache（进程内 δ_source=0）', async () => {
    let clock = 1_000_000
    const ep = new ReferenceVersionEndpoint()
    ep.set('t1', 'op-user', 8)
    const READ_TTL = 1_000 // 演示用小 TTL；生产默认 60s
    const checker = new ReferenceValidityChecker(ep, { readTtlMs: READ_TTL, writeTtlMs: 0, timeoutMs: 1_000, now: () => clock })
    // 预热缓存（t=0 查询到 v8）
    await checker.assertValid('t1', 'op-user', 8, 'read')
    // t=100 撤权（bump → v9），随后每 100ms 探测旧票
    clock += 100
    ep.bump('t1', 'op-user')
    let lastAllowedAt = -1
    let firstDeniedAt = -1
    for (let probe = 0; probe < 20; probe++) {
      clock += 100
      const v = await checker.assertValid('t1', 'op-user', 8, 'read')
      if (v.valid) lastAllowedAt = clock
      else if (firstDeniedAt === -1) firstDeniedAt = clock
    }
    const revokedAt = 1_000_100
    // D_allow = 最后一次允许调用时刻 - 撤权时刻 = TTL_cache（δ_source=0）
    expect(lastAllowedAt - revokedAt).toBeLessThanOrEqual(READ_TTL)
    expect(firstDeniedAt - revokedAt).toBeLessThanOrEqual(READ_TTL + 100)
    expect(firstDeniedAt).toBeGreaterThan(0) // 确实转为拒绝
    // 写路径（TTL=0）：撤权后下一次派发前校验即拒
    const wv = await checker.assertValid('t1', 'op-user', 8, 'write')
    expect(wv).toMatchObject({ valid: false, code: 'authorization-revoked' })
  })

  // ── 证据 2：创建时基线 ────────────────────────────────────────────────

  it('E2-a callerContextJson 是 create 时刻快照；Worker 派发身份取自快照而非系统身份', async () => {
    const created = h.service.create({ defName: 'write-gated-demo', arguments: { plant: 'HB03', qty: 50 } }, applicant)
    // 快照持久化于 create 时刻（含 permissions 全集）
    const intentRow = h.service.repositories.intents.get(created.intentId)!
    const snapshot = JSON.parse(intentRow.callerContextJson!) as Record<string, unknown>
    expect(snapshot.subject).toBe('op-user')
    expect(snapshot.tenant).toBe('t1')
    expect(snapshot.permissions).toEqual(['workflow:start', 'workflow:read', 'workflow:approve'])

    // Worker 路径（advanceFor）：派发时授权器见到的是快照身份，不是 systemCaller
    h.service.start(created.intentId, applicant)
    const captured: CallerContext[] = []
    const driver = new ExecutionEntry({
      storage: h.storage,
      externalCaller: { async call() { return { httpStatus: 200, effect: 'succeeded' as const, externalRef: 'PO-1' } } },
      authorizer: (caller: CallerContext) => {
        captured.push(caller)
        return { authorize: async () => ({ allowed: true }) }
      },
      businessPreconditions: new Map([['boss_agent_create_purchase_order', { validate: async () => ({ ok: true }) as const }]]),
    })
    await driver.advanceFor(created.intentId, systemCaller)
    expect(captured.length).toBeGreaterThan(0)
    // 快照身份生效：subject=申请人；permissions=create 时刻快照（systemCaller 是空权限）
    expect(captured[0]!.subject).toBe('op-user')
    expect(captured[0]!.permissions).toEqual(['workflow:start', 'workflow:read', 'workflow:approve'])
    expect(systemCaller.permissions).toEqual([])
  })

  it('E2-b 基线缺失（NULL）一律拒；决议人版本不覆盖申请人基线', async () => {
    const ep = new ReferenceVersionEndpoint()
    ep.set('t1', 'op-user', 8) // 申请人 create 时刻基线 v8
    ep.set('t1', 'boss-1', 3) // 决议人版本 v3（决议时校验点二）
    const checker = new ReferenceValidityChecker(ep, { readTtlMs: 60_000, writeTtlMs: 0, timeoutMs: 1_000 })
    // 基线缺失（callerContextJson 无 authzVersion 字段 → undefined）→ 拒
    expect((await checker.assertValid('t1', 'op-user', undefined, 'write')))
      .toMatchObject({ valid: false, code: 'authorization-revoked' })
    // 决议人版本不变（决议行为不影响申请人基线判定）：申请人基线 v8 仍放行
    ep.bump('t1', 'boss-1') // 决议人 v3→v4
    expect((await checker.assertValid('t1', 'op-user', 8, 'write'))).toMatchObject({ valid: true })
    // 申请人被撤权（v8→v9）→ 旧基线即拒——与决议人版本无关
    ep.bump('t1', 'op-user')
    expect((await checker.assertValid('t1', 'op-user', 8, 'write')))
      .toMatchObject({ valid: false, code: 'authorization-revoked' })
  })

  // ── 证据 3：Worker 异步派发路径的版本校验（真实派发接缝）────────────────

  /**
   * 在真实派发接缝（scheduler.runTick 的 approvalGuard 端口，execution-entry.ts:302
   * 接线、workflow-scheduler.ts:207 调用点）上安装"版本校验 guard"，验证：
   * 版本不匹配 → sticky deny（零外呼零 attempt）；端点不可用 → 同样拦截不绕过。
   */
  function dispatchWithGuard(intentId: string, guard: NonNullable<Parameters<WorkflowScheduler['runTick']>[1]>['approvalGuard']) {
    const workflows = new WorkflowRepository(h.storage)
    const attempts = new AttemptRepository(h.storage)
    const recon = new ReconciliationRepository(h.storage)
    const calls: string[] = []
    const caller: ExternalCaller = {
      async call(input) {
        calls.push(input.stepId)
        return { httpStatus: 200, effect: 'succeeded' as const, externalRef: 'PO-1' }
      },
    }
    const scheduler = new WorkflowScheduler(
      workflows, attempts, recon,
      new StepExecutor(workflows, attempts, caller, { storage: h.storage, repo: recon, externalSystem: 'test', dueInMs: 86_400_000 }),
    )
    return { scheduler, calls, intentId }
  }

  it('E3-a 申请人撤权（版本 bump）→ Worker 派发前被拦：零外呼、零 attempt、sticky deny', async () => {
    const { intentId, wfId, writeStepId } = await toApproved(h)
    const ep = new ReferenceVersionEndpoint()
    ep.set('t1', 'op-user', 8)
    const checker = new ReferenceValidityChecker(ep, { readTtlMs: 60_000, writeTtlMs: 0, timeoutMs: 1_000 })
    // create 时刻基线（生产将由 create 写入 callerContextJson.authzVersion；此处为测试见证）
    const createTimeBaseline = 8
    // 审批挂起期间申请人被撤权（批准之后、派发之前）
    ep.bump('t1', 'op-user') // v8 → v9

    const attemptsBefore = rows(h, 'SELECT COUNT(*) AS c FROM boss_agent_workflow_attempts')[0]!.c
    const guard = async () => {
      const v = await checker.assertValid('t1', 'op-user', createTimeBaseline, 'write')
      return v.valid
        ? { allowed: true as const }
        : { allowed: false as const, code: v.code, detail: `版本校验未通过（基线 ${createTimeBaseline} ≠ 端点当前版本）` }
    }
    const { scheduler, calls } = dispatchWithGuard(intentId, guard)
    const tick = await scheduler.runTick(wfId, {
      runAs: 'worker-1',
      authorizer: { authorize: async () => ({ allowed: true }) },
      approvalGuard: guard,
    })
    expect(tick.approvalDenied?.some((d) => d.stepId === writeStepId && d.code === 'authorization-revoked')).toBe(true)
    const writeStep = h.service.repositories.engineWorkflows.getStep(writeStepId)!
    expect(writeStep.status).toBe('blocked_uncertain')
    expect(writeStep.waitReason).toBe('await_human_input')
    expect(h.service.repositories.engineWorkflows.getWorkflow(wfId)!.status).toBe('blocked')
    // 零外呼、零 attempt
    expect(calls).not.toContain(writeStepId)
    expect(rows(h, 'SELECT COUNT(*) AS c FROM boss_agent_workflow_attempts')[0]!.c).toBe(attemptsBefore)

    // sticky deny：人工恢复 ready 后版本仍不匹配（版本单调递增，基线永不再匹配）→ 再拦
    h.storage.prepare("UPDATE boss_agent_workflow_steps SET status='ready', wait_reason=NULL WHERE step_id=?").run(writeStepId)
    await scheduler.runTick(wfId, {
      runAs: 'worker-1',
      authorizer: { authorize: async () => ({ allowed: true }) },
      approvalGuard: guard,
    })
    expect(h.service.repositories.engineWorkflows.getStep(writeStepId)!.status).toBe('blocked_uncertain')
    expect(calls).not.toContain(writeStepId)
  })

  it('E3-b 版本端点不可用 → 派发前拦截（fail-closed，不绕过继续执行）', async () => {
    const { intentId, wfId, writeStepId } = await toApproved(h)
    const ep = new ReferenceVersionEndpoint()
    ep.set('t1', 'op-user', 8)
    ep.down = true
    const checker = new ReferenceValidityChecker(ep, { readTtlMs: 60_000, writeTtlMs: 0, timeoutMs: 1_000 })
    const guard = async () => {
      const v = await checker.assertValid('t1', 'op-user', 8, 'write')
      return v.valid
        ? { allowed: true as const }
        : { allowed: false as const, code: v.code, detail: '版本端点不可用' }
    }
    const { scheduler, calls } = dispatchWithGuard(intentId, guard)
    const tick = await scheduler.runTick(wfId, {
      runAs: 'worker-1',
      authorizer: { authorize: async () => ({ allowed: true }) },
      approvalGuard: guard,
    })
    // TickResult.approvalDenied 携带判定码（execution-entry 据此写 APPROVAL_EXECUTION_DENIED
    // 审计——Entry 层的映射已由 D-3/D-4 套件覆盖，此处断言引擎侧信号）
    expect(tick.approvalDenied?.some((d) => d.stepId === writeStepId && d.code === 'authorization-status-unavailable')).toBe(true)
    expect(h.service.repositories.engineWorkflows.getStep(writeStepId)!.status).toBe('blocked_uncertain')
    expect(calls).not.toContain(writeStepId)
  })

  it('E3-c 版本匹配 → 同一接缝放行（对照组：证明拦截由版本判定驱动）', async () => {
    const { intentId, wfId, writeStepId } = await toApproved(h)
    const ep = new ReferenceVersionEndpoint()
    ep.set('t1', 'op-user', 8)
    const checker = new ReferenceValidityChecker(ep, { readTtlMs: 60_000, writeTtlMs: 0, timeoutMs: 1_000 })
    const guard = async () => {
      const v = await checker.assertValid('t1', 'op-user', 8, 'write')
      return v.valid
        ? { allowed: true as const }
        : { allowed: false as const, code: v.code, detail: '版本不匹配' }
    }
    const { scheduler, calls } = dispatchWithGuard(intentId, guard)
    await scheduler.runTick(wfId, {
      runAs: 'worker-1',
      authorizer: { authorize: async () => ({ allowed: true }) },
      approvalGuard: guard,
    })
    expect(calls).toContain(writeStepId)
    expect(h.service.repositories.engineWorkflows.getStep(writeStepId)!.status).toBe('completed')
  })
})

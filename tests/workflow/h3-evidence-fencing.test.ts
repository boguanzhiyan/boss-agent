/**
 * H3-1 证据 fencing 验收测试（设计 §7.1 第 1–12 项；P1–P21）。
 *
 * 三条安全底线在这里被逐条钉死：
 *  ① fail-closed：compensated/unknown/旧证据不得仅凭 confirmed_failed 自动重试；
 *  ② confirmed_succeeded 只能收敛完成，绝不回 ready 再派发；
 *  ③ 迟到旧执行结果不得覆盖接管后状态，CAS 0 行不得触发错误状态迁移。
 *
 * 全部用例使用真实 BossAgentStorage（node:sqlite）与真实条件 UPDATE，不 mock 存储；
 * 竞争用"外呼 await 期间由独立连接/恢复器插入真实接管提交"制造（HTTP 不持事务/锁）。
 * 仅两个现实中不可达的不变量分支用 spy/触发器故障注入（recovery CAS invariant、
 * EVIDENCE_SUPERSEDED 审计写失败、SQLITE_BUSY）。
 */
import { mkdtempSync, rmSync, readFileSync, readdirSync, existsSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { CallerContext } from '@boss-agent/contracts'
import { BossAgentStorage } from '@boss-agent/storage'
import { loadMigrations } from '@boss-agent/storage/migrations'
import {
  AttemptRepository,
  EVIDENCE_FAILURE_CODES,
  ReconciliationRepository,
  StepExecutor,
  WorkflowRecoveryService,
  WorkflowRepository,
  WorkflowScheduler,
  retrySafetyOf,
  type ExternalCaller,
  type LookupResult,
  type OutcomeLookup,
  type StepAuthorizer,
} from '@boss-agent/workflow'
import {
  BUILTIN_PRESETS,
  ExecutionEntry,
  WorkflowService,
  WorkflowServiceError,
  WorkflowWorker,
  RecoveryService,
  AuditReconciler,
  reconcileApprovals,
} from '@boss-agent/workflow-service'
import {
  executorReport,
  forceLegacyAttemptState,
  manualReport,
  recoveryReport,
} from '../helpers/evidence.js'

/**
 * KINDS 未从包索引导出（实现细节），按源码解析元组本体：既验证唯一事实源的
 * 字面量无重复，也不为此打开包的深路径出口。派生联合约束由生产 tsc 保证。
 */
function readAuditKinds(): string[] {
  const text = readFileSync(
    join(pkgRoot, 'packages/boss-agent-workflow-service/src/workflow-audit-repository.ts'),
    'utf8',
  )
  const start = text.indexOf('WORKFLOW_AUDIT_KINDS')
  const open = text.indexOf('[', start)
  const close = text.indexOf('] as const', open)
  const body = text.slice(open + 1, close)
  return [...body.matchAll(/'([A-Z0-9_]+)'/g)].map((m) => m[1]!)
}

const migrationsDir = fileURLToPath(new URL('../../storage/migrations/', import.meta.url))
const pkgRoot = fileURLToPath(new URL('../../', import.meta.url))
const T0 = new Date('2026-02-01T00:00:00Z')
const DUE = Date.parse('2026-02-02T00:00:00Z')

const allowAll: StepAuthorizer = { authorize: async () => ({ allowed: true }) }

const caller: CallerContext = {
  subject: 'op-user',
  tenant: 't1',
  dataScopes: [],
  permissions: [
    'workflow:retry',
    'workflow:skip',
    'workflow:resolve',
    'workflow:acknowledge',
    'workflow:start',
    'workflow:read',
  ],
  source: 'development-config',
}
const systemCaller: CallerContext = {
  subject: 'system-worker',
  tenant: 't1',
  dataScopes: [],
  permissions: [],
  source: 'development-config',
}

function migrations() {
  return loadMigrations(migrationsDir)
}

// ── 引擎级夹具（直接操作仓库，无服务层）─────────────────────────────────
interface EngineHarness {
  dir: string
  storage: BossAgentStorage
  workflows: WorkflowRepository
  attempts: AttemptRepository
  recon: ReconciliationRepository
}

function openEngine(): EngineHarness {
  const dir = mkdtempSync(join(tmpdir(), 'h3-eng-'))
  const storage = BossAgentStorage.open(join(dir, 'wf.db'))
  storage.runMigrations(migrations())
  return {
    dir,
    storage,
    workflows: new WorkflowRepository(storage),
    attempts: new AttemptRepository(storage),
    recon: new ReconciliationRepository(storage),
  }
}

function seedDispatched(
  h: EngineHarness,
  opts: { failurePolicy?: 'retry' | 'abort'; now?: Date; idempotencyKey?: string | null } = {},
) {
  const now = opts.now ?? T0
  const w = h.workflows.createWorkflow(
    { workflowDef: 'd', defVersion: 'v1', subject: 'u', tenant: 't' },
    now,
  )
  const step = h.workflows.addStep(
    {
      workflowId: w.workflowId,
      seq: 1,
      stepType: 'domain-tool',
      toolName: 'tool',
      argumentsHash: 'h',
      failurePolicy: opts.failurePolicy ?? 'retry',
    },
    now,
  )
  h.workflows.markReady(step.stepId, now)
  const claim = h.workflows.claimStep(step.stepId, 'runner', now)!
  const attempt = h.attempts.createAndDispatch(
    { workflowId: w.workflowId, stepId: step.stepId, idempotencyKey: opts.idempotencyKey ?? 'IDEM-1' },
    claim.leaseToken,
    now,
  )!
  return { w, step, claim, attempt }
}

/** 仅"证据 + running 步骤"，不 claim 不出租约（供调度器自行认领派发的时序用例）。 */
function seedPending(h: EngineHarness, failurePolicy: 'retry' | 'abort' = 'retry') {
  const w = h.workflows.createWorkflow(
    { workflowDef: 'd', defVersion: 'v1', subject: 'u', tenant: 't' },
    T0,
  )
  const step = h.workflows.addStep(
    { workflowId: w.workflowId, seq: 1, stepType: 'domain-tool', toolName: 'tool', argumentsHash: 'h', failurePolicy },
    T0,
  )
  return { w, step }
}

function scriptedLookup(script: Array<LookupResult | Error>): OutcomeLookup {
  const queue = [...script]
  return {
    async lookup() {
      const next = queue.shift() ?? { kind: 'unknown', reason: 'exhausted' }
      if (next instanceof Error) throw next
      return next
    },
  }
}

function executor(h: EngineHarness, externalCaller: ExternalCaller) {
  return new StepExecutor(h.workflows, h.attempts, externalCaller, {
    storage: h.storage,
    repo: h.recon,
    externalSystem: 'test',
    dueInMs: 24 * 60 * 60 * 1000,
  })
}

function scheduler(h: EngineHarness, externalCaller: ExternalCaller) {
  return new WorkflowScheduler(h.workflows, h.attempts, h.recon, executor(h, externalCaller))
}

/** 可在外呼 await 中点暂停的调用器；记录调用数与 callId。 */
function blockingCaller(route?: (i: { workflowId: string; callId: string }) => ExternalOutcomeLite | undefined) {
  const calls: Array<{ workflowId: string; callId: string }> = []
  let release: () => void = () => {}
  const gate = new Promise<void>((r) => {
    release = r
  })
  const caller: ExternalCaller = {
    async call(i) {
      calls.push({ workflowId: i.workflowId, callId: i.callId })
      const custom = route?.(i)
      if (custom) return toOutcome(custom)
      await gate
      return { httpStatus: 200, effect: 'succeeded', externalRef: 'late-A' }
    },
  }
  return { caller, calls, gate, release: () => release() }
}
type ExternalOutcomeLite = { httpStatus?: number; effect: 'succeeded' | 'failed-no-side-effect' | 'uncertain'; externalRef?: string | null; failureCode?: string | null }
function toOutcome(x: ExternalOutcomeLite) {
  return { httpStatus: x.httpStatus ?? 200, effect: x.effect, externalRef: x.externalRef ?? null, failureCode: x.failureCode ?? null }
}

// ── 服务级夹具 ─────────────────────────────────────────────────────────
interface ServiceHarness {
  dir: string
  storage: BossAgentStorage
  service: WorkflowService
  audit: ReturnType<WorkflowService['repositories']>['audit']
  auditReconciler: AuditReconciler
  close: () => void
}

function openService(): ServiceHarness {
  const dir = mkdtempSync(join(tmpdir(), 'h3-svc-'))
  const storage = BossAgentStorage.open(join(dir, 'wf.db'))
  storage.runMigrations(migrations())
  const allTools = new Set(BUILTIN_PRESETS.flatMap((p) => p.steps.map((s) => s.toolName)))
  const service = new WorkflowService({ storage, referenceableTools: allTools })
  return {
    dir,
    storage,
    service,
    audit: service.repositories.audit,
    auditReconciler: new AuditReconciler(storage),
    close() {
      storage.close()
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

function startLinear(h: ServiceHarness) {
  const c = h.service.create({ defName: 'linear-readonly' }, caller)
  h.service.start(c.intentId, caller)
  const wfId = h.service.repositories.intents.get(c.intentId)!.engineWorkflowId!
  const steps = h.service.repositories.engineWorkflows.listSteps(wfId).sort((a, b) => a.seq - b.seq)
  return { intentId: c.intentId, wfId, steps }
}

async function parkUncertain(h: ServiceHarness, intentId: string) {
  const entry = new ExecutionEntry({
    storage: h.storage,
    externalCaller: { async call() { return { httpStatus: 503, effect: 'uncertain' as const, failureCode: 'upstream-5xx' } } },
    authorizer: { authorize: async () => ({ allowed: true }) },
  })
  await entry.advanceFor(intentId, systemCaller)
}

function openReconForStep(h: ServiceHarness, stepId: string) {
  return h.service.repositories.reconciliations
    .listOpen()
    .filter((r) => r.stepId === stepId)
}

/** 测试夹具：把一条 open 对账行强置为 resolved（仅用于构造 §3.4 历史组合）。 */
function forceReconResolved(
  storage: BossAgentStorage,
  reconciliationId: string,
  resolution: 'confirmed_succeeded' | 'confirmed_failed' | 'compensated',
  now: Date = T0,
) {
  storage
    .prepare(
      `UPDATE boss_agent_workflow_reconciliations
         SET status='resolved', resolution=?, evidence='fixture: 已记录决议', resolved_at=?
       WHERE reconciliation_id=?`,
    )
    .run(resolution, now.toISOString(), reconciliationId)
}

function countEvents(storage: BossAgentStorage, where: string, params: unknown[] = []) {
  const row = storage.prepare(`SELECT COUNT(*) AS c FROM boss_agent_workflow_audit_events WHERE ${where}`).get(...params) as { c: number }
  return row.c
}

function expectWfError(e: unknown, code: string) {
  expect(e).toBeInstanceOf(WorkflowServiceError)
  expect((e as WorkflowServiceError).code).toBe(code)
}

afterEach(() => {
  vi.restoreAllMocks()
})

// ════════════════════════════════════════════════════════════════════════
// §7.1-1：origin 迁移矩阵（每 origin × from × to 的 1 行/0 行）
// ════════════════════════════════════════════════════════════════════════
describe('H3-1 §7.1-1：证据 origin 迁移矩阵', () => {
  let h: EngineHarness
  beforeEach(() => { h = openEngine() })
  afterEach(() => { h.storage.close(); rmSync(h.dir, { recursive: true, force: true }) })

  it('executor origin：仅 dispatched+正确令牌 1 行；目标三态与 ref/result/failure 绑定正确', () => {
    // success
    {
      const { attempt } = seedDispatched(h)
      const r = executorReport(h.storage, h.attempts, attempt.attemptId, { state: 'confirmed_succeeded', externalRef: 'PO-1', resultRef: 'res-1' })
      expect(r).toEqual({ outcome: 'written' })
      const row = h.attempts.getByCallId(attempt.callId)!
      expect(row.dispatchState).toBe('confirmed_succeeded')
      expect(row.externalRef).toBe('PO-1')
      expect(row.resultRef).toBe('res-1')
      expect(row.failureCode).toBeNull()
    }
    // failed：failure_code 强制 executor-failed: 前缀
    {
      const { attempt } = seedDispatched(h)
      const r = executorReport(h.storage, h.attempts, attempt.attemptId, { state: 'confirmed_failed', failureCode: 'rejected' })
      expect(r).toEqual({ outcome: 'written' })
      expect(h.attempts.getByCallId(attempt.callId)!.failureCode).toBe('executor-failed:rejected')
    }
    // uncertain：reason 落 failure_code
    {
      const { attempt } = seedDispatched(h)
      const r = executorReport(h.storage, h.attempts, attempt.attemptId, { state: 'uncertain', reason: 'timeout' })
      expect(r).toEqual({ outcome: 'written' })
      const row = h.attempts.getByCallId(attempt.callId)!
      expect(row.dispatchState).toBe('uncertain')
      expect(row.failureCode).toBe('timeout')
    }
  })

  it('executor origin：状态已被接管/终态/未派发 → CAS 0 行 superseded，不覆盖', () => {
    for (const from of ['uncertain', 'confirmed_succeeded', 'confirmed_failed', 'not_dispatched'] as const) {
      const { attempt } = seedDispatched(h)
      forceLegacyAttemptState(h.storage, attempt.attemptId, { dispatchState: from })
      const r = executorReport(h.storage, h.attempts, attempt.attemptId, { state: 'confirmed_succeeded', externalRef: 'STALE' })
      expect(r.outcome, `from=${from}`).toBe('superseded')
      if (r.outcome === 'superseded') expect(r.currentState, `from=${from}`).toBe(from)
      const row = h.attempts.getByCallId(attempt.callId)!
      expect(row.dispatchState, `from=${from}`).toBe(from)
      expect(row.externalRef, `from=${from}`).toBeNull()
    }
  })

  it('executor origin：状态仍是 dispatched 但派发令牌不匹配 → 0 行（接管不改 token，状态 CAS 才是围栏）', () => {
    const { attempt } = seedDispatched(h)
    const r = h.storage.transaction((tx) =>
      h.attempts.markEvidenceAsExecutorTx(tx, {
        attemptId: attempt.attemptId,
        leaseToken: 'stolen-token',
        evidence: { state: 'confirmed_succeeded', resultRef: null },
        externalRef: 'PO-X',
      }))
    expect(r.outcome).toBe('superseded')
    expect(h.attempts.getByCallId(attempt.callId)!.dispatchState).toBe('dispatched')
  })

  it('executor origin：行已删除 → superseded.currentState=missing', () => {
    const { attempt, claim } = seedDispatched(h)
    h.storage.prepare('DELETE FROM boss_agent_workflow_attempts WHERE attempt_id=?').run(attempt.attemptId)
    const r = h.storage.transaction((tx) =>
      h.attempts.markEvidenceAsExecutorTx(tx, {
        attemptId: attempt.attemptId,
        leaseToken: claim.leaseToken,
        evidence: { state: 'confirmed_succeeded', resultRef: null },
      }))
    expect(r).toMatchObject({ outcome: 'superseded', currentState: 'missing' })
  })

  it('recovery origin：dispatched→uncertain 仅接受 dispatched；终态结论接受 dispatched/uncertain', () => {
    {
      const { attempt } = seedDispatched(h)
      expect(recoveryReport(h.storage, h.attempts, attempt.attemptId, { state: 'uncertain', reason: 'no-outcome-lookup' }))
        .toEqual({ outcome: 'written' })
      expect(h.attempts.getByCallId(attempt.callId)!.dispatchState).toBe('uncertain')
    }
    // uncertain 结论不能作用于已是 uncertain 的行（repair 分支不执行证据 UPDATE）
    {
      const { attempt } = seedDispatched(h)
      forceLegacyAttemptState(h.storage, attempt.attemptId, { dispatchState: 'uncertain' })
      const r = recoveryReport(h.storage, h.attempts, attempt.attemptId, { state: 'uncertain', reason: 'again' })
      expect(r.outcome).toBe('superseded')
    }
    // 终态成功：dispatched 与 uncertain 均可
    for (const from of ['dispatched', 'uncertain'] as const) {
      const { attempt } = seedDispatched(h)
      if (from === 'uncertain') forceLegacyAttemptState(h.storage, attempt.attemptId, { dispatchState: 'uncertain' })
      const r = recoveryReport(h.storage, h.attempts, attempt.attemptId, { state: 'confirmed_succeeded', externalRef: 'PO-R' })
      expect(r.outcome, `from=${from}`).toBe('written')
      const row = h.attempts.getByCallId(attempt.callId)!
      expect(row.dispatchState).toBe('confirmed_succeeded')
      expect(row.externalRef).toBe('PO-R')
      expect(row.resultRef).toBeNull() // recovery 永不写 resultRef
    }
    // 终态失败两 kind → recovery: 命名空间码
    {
      const { attempt } = seedDispatched(h)
      recoveryReport(h.storage, h.attempts, attempt.attemptId, { state: 'confirmed_failed', kind: 'found-failed-no-side-effect' })
      expect(h.attempts.getByCallId(attempt.callId)!.failureCode).toBe(EVIDENCE_FAILURE_CODES.recoveryFoundFailedNoSideEffect)
    }
    {
      const { attempt } = seedDispatched(h)
      recoveryReport(h.storage, h.attempts, attempt.attemptId, { state: 'confirmed_failed', kind: 'not-found-safe' })
      expect(h.attempts.getByCallId(attempt.callId)!.failureCode).toBe(EVIDENCE_FAILURE_CODES.recoveryNotFoundSafe)
    }
    // 终态结论不接受已终态/未派发
    for (const from of ['confirmed_succeeded', 'confirmed_failed', 'not_dispatched'] as const) {
      const { attempt } = seedDispatched(h)
      forceLegacyAttemptState(h.storage, attempt.attemptId, { dispatchState: from })
      const r = recoveryReport(h.storage, h.attempts, attempt.attemptId, { state: 'confirmed_succeeded', externalRef: 'x' })
      expect(r.outcome, `from=${from}`).toBe('superseded')
    }
  })

  it('manual origin：仅 uncertain 1 行；basis+resolution 绑定命名空间码；COALESCE 保留 reason', () => {
    // resolve 成功
    {
      const { attempt } = seedDispatched(h)
      forceLegacyAttemptState(h.storage, attempt.attemptId, { dispatchState: 'uncertain', failureCode: 'timeout' })
      const r = manualReport(h.storage, h.attempts, attempt.attemptId, { state: 'confirmed_succeeded', externalRef: 'PO-M' }, 'resolve')
      expect(r).toEqual({ outcome: 'written' })
      const row = h.attempts.getByCallId(attempt.callId)!
      expect(row.dispatchState).toBe('confirmed_succeeded')
      expect(row.externalRef).toBe('PO-M')
    }
    // resolve 失败 no-side-effect
    {
      const { attempt } = seedDispatched(h)
      forceLegacyAttemptState(h.storage, attempt.attemptId, { dispatchState: 'uncertain', failureCode: 'timeout' })
      manualReport(h.storage, h.attempts, attempt.attemptId, { state: 'confirmed_failed', resolution: 'confirmed_failed' }, 'resolve')
      const row = h.attempts.getByCallId(attempt.callId)!
      expect(row.dispatchState).toBe('confirmed_failed')
      expect(row.failureCode).toBe(EVIDENCE_FAILURE_CODES.manualConfirmedFailedNoSideEffect)
    }
    // resolve compensated
    {
      const { attempt } = seedDispatched(h)
      forceLegacyAttemptState(h.storage, attempt.attemptId, { dispatchState: 'uncertain', failureCode: 'timeout' })
      manualReport(h.storage, h.attempts, attempt.attemptId, { state: 'confirmed_failed', resolution: 'compensated' }, 'resolve')
      expect(h.attempts.getByCallId(attempt.callId)!.failureCode).toBe(EVIDENCE_FAILURE_CODES.manualCompensated)
    }
    // replay 失败码族不属重试白名单；且 COALESCE 保留 uncertain reason 的语义由 manual 路径置换成命名空间码
    {
      const { attempt } = seedDispatched(h)
      forceLegacyAttemptState(h.storage, attempt.attemptId, { dispatchState: 'uncertain' })
      manualReport(h.storage, h.attempts, attempt.attemptId, { state: 'confirmed_failed', resolution: 'confirmed_failed' }, 'replay')
      expect(h.attempts.getByCallId(attempt.callId)!.failureCode).toBe('manual-replay:confirmed_failed')
    }
    // 非 uncertain → 0 行
    for (const from of ['dispatched', 'confirmed_succeeded', 'confirmed_failed', 'not_dispatched'] as const) {
      const { attempt } = seedDispatched(h)
      forceLegacyAttemptState(h.storage, attempt.attemptId, { dispatchState: from })
      const r = manualReport(h.storage, h.attempts, attempt.attemptId, { state: 'confirmed_succeeded' }, 'resolve')
      expect(r.outcome, `from=${from}`).toBe('superseded')
    }
  })

  it('旧裸签名 markEvidence(id,state) 已删除：生产源码无任何裸调用（origin 化无例外）', () => {
    const roots = [
      join(pkgRoot, 'packages/boss-agent-workflow/src'),
      join(pkgRoot, 'packages/boss-agent-workflow-service/src'),
    ]
    const offenders: string[] = []
    const walk = (dir: string) => {
      if (!existsSync(dir)) return
      for (const name of readdirSync(dir)) {
        const p = join(dir, name)
        const st = statSync(p)
        if (st.isDirectory()) walk(p)
        else if (p.endsWith('.ts')) {
          const text = readFileSync(p, 'utf8')
          // 裸 markEvidence( 已删除；合法形式必为 markEvidenceAs{Executor,Recovery,Manual}Tx(
          if (/markEvidence\s*\(/.test(text)) offenders.push(p)
        }
      }
    }
    for (const r of roots) walk(r)
    expect(offenders).toEqual([])
  })
})

// ════════════════════════════════════════════════════════════════════════
// §7.1-12 / P21：retrySafetyOf 穷举表 + 命名空间运行时 confine
// ════════════════════════════════════════════════════════════════════════
describe('P21：重试安全三分类穷举（状态名不编码副作用安全）', () => {
  const C = EVIDENCE_FAILURE_CODES
  const cases: Array<{ state: string; code: string | null; want: 'no-side-effect' | 'compensated' | 'unknown'; note: string }> = [
    { state: 'confirmed_failed', code: C.executorFailed('not-found'), want: 'no-side-effect', note: 'executor 前缀' },
    { state: 'confirmed_failed', code: C.executorFailed(), want: 'no-side-effect', note: 'executor unspecified' },
    { state: 'confirmed_failed', code: 'executor-failedX:not-found', want: 'unknown', note: '形似前缀（无冒号）不得放行' },
    { state: 'confirmed_failed', code: C.recoveryNotFoundSafe, want: 'no-side-effect', note: 'recovery not-found' },
    { state: 'confirmed_failed', code: C.recoveryFoundFailedNoSideEffect, want: 'no-side-effect', note: 'recovery found-failed' },
    { state: 'confirmed_failed', code: C.manualConfirmedFailedNoSideEffect, want: 'no-side-effect', note: '人工显式无副作用' },
    { state: 'confirmed_failed', code: C.manualCompensated, want: 'compensated', note: '人工已补偿' },
    { state: 'confirmed_failed', code: C.manualReplay('confirmed_failed'), want: 'unknown', note: 'replay 补证据不放行' },
    { state: 'confirmed_failed', code: C.manualReplay('compensated'), want: 'unknown', note: 'replay 补偿不放行' },
    { state: 'confirmed_failed', code: null, want: 'unknown', note: '旧库裸 confirmed_failed 无码' },
    { state: 'confirmed_failed', code: 'arbitrary-code', want: 'unknown', note: '白名单外一律 unknown' },
    { state: 'confirmed_succeeded', code: C.executorFailed('x'), want: 'unknown', note: '成功证据不可重试' },
    { state: 'uncertain', code: 'timeout', want: 'unknown', note: 'uncertain 不分类' },
    { state: 'dispatched', code: null, want: 'unknown', note: '在途不分类' },
    { state: 'not_dispatched', code: null, want: 'unknown', note: '未派发不分类' },
  ]
  for (const c of cases) {
    it(`${c.note}：state=${c.state} code=${c.code} → ${c.want}`, () => {
      expect(retrySafetyOf({ dispatchState: c.state as never, failureCode: c.code })).toBe(c.want)
    })
  }

  it('运行时 confine：任何 origin 都无法把自由码写入白名单（executor 失败码必带前缀）', () => {
    const h = openEngine()
    try {
      const { attempt } = seedDispatched(h)
      // 调用方即便传入长得像 recovery 白名单的字符串，executor origin 也强制加前缀
      executorReport(h.storage, h.attempts, attempt.attemptId, {
        state: 'confirmed_failed',
        failureCode: C.recoveryNotFoundSafe,
      })
      const row = h.attempts.getByCallId(attempt.callId)!
      expect(row.failureCode).toBe(`executor-failed:${C.recoveryNotFoundSafe}`)
      expect(retrySafetyOf(row)).toBe('no-side-effect') // 仍按 executor 命名空间归类，无伪装通道
    } finally {
      h.storage.close()
      rmSync(h.dir, { recursive: true, force: true })
    }
  })
})

// ════════════════════════════════════════════════════════════════════════
// P18：写路径重算义务（有写入恰好一次 / 零写入必然零次）+ 源码锁
// ════════════════════════════════════════════════════════════════════════
describe('P18：Tx-only 写方法只写不重算（源码锁）', () => {
  it('attempt/reconciliation 仓库完全不持有重算能力；workflow 的 Tx-only 收敛方法内部不重算', () => {
    const attemptSrc = readFileSync(join(pkgRoot, 'packages/boss-agent-workflow/src/attempt-repository.ts'), 'utf8')
    const reconSrc = readFileSync(join(pkgRoot, 'packages/boss-agent-workflow/src/reconciliation-repository.ts'), 'utf8')
    expect(attemptSrc).not.toContain('recomputeStatus')
    expect(reconSrc).not.toContain('recomputeStatus')

    const wfSrc = readFileSync(join(pkgRoot, 'packages/boss-agent-workflow/src/workflow-repository.ts'), 'utf8')
    // 抽取指定 Tx-only 方法体，断言体内无 recompute 调用（宿主在合并事务末尾统一重算）
    const writeOnly = [
      'markBlockedUncertainTx',
      'settleSucceededTx',
      'holdForApprovalTx',
      'settleApprovalGateTx',
      'setStepIOTx',
      'settleReadyForRetryTx',
      'convergeBlockedSucceededTx',
      'cancelConfirmedFailedStepsTx',
    ]
    for (const name of writeOnly) {
      // 必须命中"定义点"（行首两空格），不能落在公开包装器内的调用点
      const sig = wfSrc.indexOf(`\n  ${name}(`)
      expect(sig, name).toBeGreaterThan(-1)
      // 方法体：头部行末的 "{" 后紧跟换行（参数类型字面量均为单行，不会提前命中）
      const bodyStart = wfSrc.indexOf('{\n', sig)
      const bodyEnd = wfSrc.indexOf('\n  }\n', bodyStart)
      const body = wfSrc.slice(bodyStart, bodyEnd)
      expect(body, `${name} 内部不得重算（宿主义务）`).not.toMatch(/recomputeStatus(Tx)?\s*\(/)
    }
  })
})

// ════════════════════════════════════════════════════════════════════════
// §7.1-7：恢复器 P5/P11/P11b/P14/ref 规则/throw/SQLITE_BUSY/过期快照/不变量
// ════════════════════════════════════════════════════════════════════════
describe('恢复器：事务内所有权 + repair 分支 + ref 规则', () => {
  let h: EngineHarness
  beforeEach(() => { h = openEngine() })
  afterEach(() => { h.storage.close(); rmSync(h.dir, { recursive: true, force: true }) })

  function recoveryService(opts: { lookup?: OutcomeLookup | null; workflows?: WorkflowRepository } = {}) {
    return new WorkflowRecoveryService(
      h.storage,
      opts.workflows ?? h.workflows,
      h.attempts,
      h.recon,
      opts.lookup === undefined ? null : opts.lookup,
    )
  }

  it('P11：uncertain+blocked+无对账行 + unknown → repaired-open-flag，证据字节零改动', async () => {
    const { attempt, step } = seedDispatched(h)
    recoveryReport(h.storage, h.attempts, attempt.attemptId, { state: 'uncertain', reason: 'prev' })
    h.workflows.markBlockedUncertain(step.stepId)
    const before = h.storage.prepare('SELECT * FROM boss_agent_workflow_attempts WHERE attempt_id=?').get(attempt.attemptId)

    const spy = vi.spyOn(h.workflows, 'recomputeStatusTx')
    const report = await recoveryService().recoverAsync({ externalSystem: 'erp', dueAt: DUE, onlyCallIds: [attempt.callId] })
    expect(report.recovered[0].result).toBe('repaired-open-flag')
    expect(report.recovered[0].reconciliationOpened).toBe(true)
    expect(spy).toHaveBeenCalledTimes(1)
    const after = h.storage.prepare('SELECT * FROM boss_agent_workflow_attempts WHERE attempt_id=?').get(attempt.attemptId)
    expect(after).toEqual(before) // 无证据 UPDATE（updated_at/failure_code/state 全不变）
    expect(h.recon.listOpen()).toHaveLength(1)
  })

  const combos = ['no-row', 'resolved-consistent', 'resolved-conflict'] as const
  for (const verdict of [
    { kind: 'found-success' as const, externalRef: 'PO-V', target: 'confirmed_succeeded' },
    { kind: 'found-failed-no-side-effect' as const, target: 'confirmed_failed' },
  ]) {
    for (const combo of combos) {
      it(`P11b：uncertain+终态结论(${verdict.target}) × ${combo} → 只写证据、0 settle/converge/open、blockedCombo 正确`, async () => {
        const { attempt, step } = seedDispatched(h)
        recoveryReport(h.storage, h.attempts, attempt.attemptId,
          verdict.kind === 'found-success'
            ? { state: 'uncertain', reason: 'prev' }
            : { state: 'uncertain', reason: 'prev' })
        h.workflows.markBlockedUncertain(step.stepId)

        if (combo !== 'no-row') {
          const rec = h.recon.open({
            workflowId: attempt.workflowId, stepId: step.stepId, attemptCallId: attempt.callId,
            externalSystem: 'erp', owner: 'human', dueAt: DUE,
          })
          const consistent = verdict.target === 'confirmed_succeeded' ? 'confirmed_succeeded' : 'confirmed_failed'
          forceReconResolved(
            h.storage,
            rec.reconciliationId,
            combo === 'resolved-consistent'
              ? (consistent as 'confirmed_succeeded' | 'confirmed_failed')
              : (verdict.target === 'confirmed_succeeded' ? 'confirmed_failed' : 'confirmed_succeeded'),
          )
        }

        const settle = vi.spyOn(h.workflows, 'settleSucceededTx')
        const converge = vi.spyOn(h.workflows, 'convergeBlockedSucceededTx')
        const ready = vi.spyOn(h.workflows, 'settleReadyForRetry')
        const open = vi.spyOn(h.recon, 'openWithFlagTx')
        const recompute = vi.spyOn(h.workflows, 'recomputeStatusTx')

        const lookup: OutcomeLookup = verdict.kind === 'found-success'
          ? { lookup: async () => ({ kind: 'found-success', externalRef: verdict.externalRef! }) }
          : { lookup: async () => ({ kind: 'found-failed-no-side-effect' }) }
        const report = await recoveryService({ lookup }).recoverAsync({
          externalSystem: 'erp', dueAt: DUE, onlyCallIds: [attempt.callId],
        })
        const rec = report.recovered[0]
        expect(rec.result).toBe('terminal-evidence-blocked-step')
        expect(rec.blockedCombo).toBe(combo)
        expect(rec.reconciliationOpened).toBe(false)
        expect(settle).not.toHaveBeenCalled()
        expect(converge).not.toHaveBeenCalled()
        expect(ready).not.toHaveBeenCalled()
        expect(open).not.toHaveBeenCalled()
        expect(recompute).toHaveBeenCalledTimes(1)
        // 步骤保持 blocked，证据已终态
        expect(h.workflows.getStep(step.stepId)!.status).toBe('blocked_uncertain')
        expect(h.attempts.getByCallId(attempt.callId)!.dispatchState).toBe(verdict.target)
      })
    }
  }

  it('P5：uncertain + open 人工对账 → 终态结论也让路（skipped-human-owned，零写入）', async () => {
    const { attempt, step } = seedDispatched(h)
    recoveryReport(h.storage, h.attempts, attempt.attemptId, { state: 'uncertain', reason: 'prev' })
    h.workflows.markBlockedUncertain(step.stepId)
    h.recon.open({
      workflowId: attempt.workflowId, stepId: step.stepId, attemptCallId: attempt.callId,
      externalSystem: 'erp', owner: 'human', dueAt: DUE,
    })
    const before = h.storage.prepare('SELECT updated_at FROM boss_agent_workflow_attempts WHERE attempt_id=?').get(attempt.attemptId)
    const recompute = vi.spyOn(h.workflows, 'recomputeStatusTx')
    const report = await recoveryService({ lookup: scriptedLookup([{ kind: 'found-success', externalRef: 'PO' }]) })
      .recoverAsync({ externalSystem: 'erp', dueAt: DUE, onlyCallIds: [attempt.callId] })
    expect(report.recovered[0].result).toBe('skipped-human-owned')
    expect(recompute).not.toHaveBeenCalled()
    const after = h.storage.prepare('SELECT updated_at, dispatch_state FROM boss_agent_workflow_attempts WHERE attempt_id=?').get(attempt.attemptId) as { updated_at: string; dispatch_state: string }
    expect(after.updated_at).toBe((before as { updated_at: string }).updated_at)
    expect(after.dispatch_state).toBe('uncertain')
  })

  it('过期快照：lookup await 期间被独立连接接管为终态 → skipped-terminal（丢弃事务外结论）', async () => {
    const { attempt } = seedDispatched(h)
    const dir = h.dir
    const storage2 = BossAgentStorage.open(join(dir, 'wf.db'))
    try {
      const wf2 = new WorkflowRepository(storage2)
      const att2 = new AttemptRepository(storage2)
      const recon2 = new ReconciliationRepository(storage2)
      const takeover = new WorkflowRecoveryService(storage2, wf2, att2, recon2, null)
      const lookup: OutcomeLookup = {
        async lookup() {
          // await 期间由独立连接真实接管（恢复器 null lookup → uncertain+blocked+open）
          await takeover.recoverAsync({ externalSystem: 'erp', dueAt: DUE, onlyCallIds: [attempt.callId] })
          return { kind: 'found-success', externalRef: 'PO-LATE' }
        },
      }
      // 该组合：接管后 current=uncertain 且有 open 对账 → skipped-human-owned
      const report = await recoveryService({ lookup }).recoverAsync({
        externalSystem: 'erp', dueAt: DUE, onlyCallIds: [attempt.callId],
      })
      // 接管已开 open 对账：事务内重读 uncertain + findOpen → 让路给人工所有权
      expect(report.recovered[0].result).toBe('skipped-human-owned')
      expect(h.attempts.getByCallId(attempt.callId)!.externalRef).not.toBe('PO-LATE')
      expect(h.attempts.getByCallId(attempt.callId)!.dispatchState).toBe('uncertain')
    } finally {
      storage2.close()
    }
  })

  it('§5.2 ref 规则：双非空且不等 → unknown 降级；failed 结论携带 ref → unknown；not-found 豁免', async () => {
    {
      const { attempt } = seedDispatched(h)
      h.storage.prepare('UPDATE boss_agent_workflow_attempts SET external_ref=? WHERE attempt_id=?').run('REF-1', attempt.attemptId)
      const report = await recoveryService({ lookup: scriptedLookup([{ kind: 'found-success', externalRef: 'REF-2' }]) })
        .recoverAsync({ externalSystem: 'erp', dueAt: DUE, onlyCallIds: [attempt.callId] })
      expect(report.recovered[0].result).toBe('blocked-flag-opened')
      expect(h.attempts.getByCallId(attempt.callId)!.dispatchState).toBe('uncertain')
      expect(h.attempts.getByCallId(attempt.callId)!.failureCode).toBe('external-ref-mismatch')
    }
    {
      const { attempt } = seedDispatched(h)
      h.storage.prepare('UPDATE boss_agent_workflow_attempts SET external_ref=? WHERE attempt_id=?').run('REF-1', attempt.attemptId)
      const report = await recoveryService({ lookup: scriptedLookup([{ kind: 'found-success', externalRef: 'REF-1' }]) })
        .recoverAsync({ externalSystem: 'erp', dueAt: DUE, onlyCallIds: [attempt.callId] })
      expect(report.recovered[0].result).toBe('succeeded')
      expect(h.attempts.getByCallId(attempt.callId)!.externalRef).toBe('REF-1')
    }
    {
      // 契约外私塞 externalRef 的 found-failed：运行时防御按 unknown
      const { attempt } = seedDispatched(h)
      const evil = { kind: 'found-failed-no-side-effect', externalRef: 'smuggled' } as unknown as LookupResult
      const report = await recoveryService({ lookup: scriptedLookup([evil]) })
        .recoverAsync({ externalSystem: 'erp', dueAt: DUE, onlyCallIds: [attempt.callId] })
      expect(report.recovered[0].result).toBe('blocked-flag-opened')
      expect(h.attempts.getByCallId(attempt.callId)!.failureCode).toBe('failed-conclusion-carried-external-ref')
    }
    {
      const { attempt } = seedDispatched(h)
      h.storage.prepare('UPDATE boss_agent_workflow_attempts SET external_ref=? WHERE attempt_id=?').run('REF-9', attempt.attemptId)
      const report = await recoveryService({ lookup: scriptedLookup([{ kind: 'not-found-safe' }]) })
        .recoverAsync({ externalSystem: 'erp', dueAt: DUE, onlyCallIds: [attempt.callId] })
      expect(report.recovered[0].result).toBe('failed-retry-eligible')
    }
  })

  it('lookup 抛错 → unknown 降级 blocked-flag-opened（绝不当作无副作用）', async () => {
    const { attempt } = seedDispatched(h)
    const report = await recoveryService({ lookup: scriptedLookup([new Error('timeout')]) })
      .recoverAsync({ externalSystem: 'erp', dueAt: DUE, onlyCallIds: [attempt.callId] })
    expect(report.recovered[0].result).toBe('blocked-flag-opened')
    expect(h.attempts.getByCallId(attempt.callId)!.dispatchState).toBe('uncertain')
    expect(h.attempts.getByCallId(attempt.callId)!.failureCode).toBe('lookup-failed')
  })

  it('SQLITE_BUSY：单候选隔离为 deferred-busy、零写入，下轮真实恢复成功', async () => {
    const { attempt } = seedDispatched(h)
    const realTx = h.storage.transaction.bind(h.storage)
    const spy = vi.spyOn(h.storage, 'transaction').mockImplementationOnce((fn: never) => {
      throw Object.assign(new Error('busy'), { code: 'SQLITE_BUSY' })
    }).mockImplementation(realTx as never)
    const report = await recoveryService().recoverAsync({ externalSystem: 'erp', dueAt: DUE, onlyCallIds: [attempt.callId] })
    expect(report.recovered[0].result).toBe('deferred-busy')
    spy.mockRestore()
    expect(h.attempts.getByCallId(attempt.callId)!.dispatchState).toBe('dispatched')
    const again = await recoveryService().recoverAsync({ externalSystem: 'erp', dueAt: DUE, onlyCallIds: [attempt.callId] })
    expect(again.recovered[0].result).toBe('blocked-flag-opened')
  })

  it('不变量：事务内重读 dispatched 但终态 CAS 仍 0 行 → 抛错（不静默计冲突）', async () => {
    const { attempt } = seedDispatched(h)
    const svc = recoveryService()
    vi.spyOn(h.attempts, 'markEvidenceAsRecoveryTx').mockReturnValueOnce({
      outcome: 'superseded', currentState: 'dispatched', currentExternalRef: null,
    })
    await expect(
      svc.recoverAsync({ externalSystem: 'erp', dueAt: DUE, onlyCallIds: [attempt.callId] }),
    ).rejects.toThrow(/不变量违反/)
  })
})

// ════════════════════════════════════════════════════════════════════════
// §7.1-2/3：executor fencing、scheduler 早返回（零重算）
// ════════════════════════════════════════════════════════════════════════
describe('executor/scheduler：迟到回报被围栏拦截', () => {
  let h: EngineHarness
  beforeEach(() => { h = openEngine() })
  afterEach(() => { h.storage.close(); rmSync(h.dir, { recursive: true, force: true }) })

  it('P4/P6：外呼 await 期间被恢复器接管为 uncertain → 迟到成功 0 行：attempt 仍 uncertain、step blocked、对账 open、零重算', async () => {
    const { w, step } = seedPending(h)
    h.workflows.markReady(step.stepId, T0)
    const blocked = blockingCaller()
    const exec = executor(h, blocked.caller)
    // 接管使用独立的 workflows 实例，隔离 executor 的重算 spy
    const wfTakeover = new WorkflowRepository(h.storage)
    const takeover = new WorkflowRecoveryService(h.storage, wfTakeover, h.attempts, h.recon, null)

    const recompute = vi.spyOn(h.workflows, 'recomputeStatusTx')
    const p = exec.executeOnce(step.stepId, 'runner', { idempotencyKey: 'IDEM-1', now: T0 })
    await vi.waitFor(() => expect(blocked.calls).toHaveLength(1))
    // 外呼前 claim 等路径的重算已发生；以此为基线，CAS 0 行后不得再有任何重算
    recompute.mockClear()
    const callId = blocked.calls[0]!.callId
    await takeover.recoverAsync({ externalSystem: 'test', dueAt: DUE, now: T0, onlyCallIds: [callId] })
    blocked.release()
    const r = await p

    expect(r.evidenceSuperseded).toMatchObject({ callId, targetState: 'confirmed_succeeded', currentState: 'uncertain' })
    const attempt = h.attempts.getByCallId(callId)!
    expect(attempt.dispatchState).toBe('uncertain')
    expect(attempt.externalRef).toBeNull() // 迟到 externalRef 未写入
    expect(h.workflows.getStep(step.stepId)!.status).toBe('blocked_uncertain')
    expect(h.recon.listOpen()).toHaveLength(1)
    // executor 合并事务 CAS 0 行即返回：无步骤写、无重算（claim/markReady 的重算发生在外呼之前）
    expect(recompute).toHaveBeenCalledTimes(0)
    expect(h.workflows.getWorkflow(w.workflowId)!.status).toBe('blocked')
  })

  it('scheduler 早返回：evidenceSuperseded 直达 TickResult，跳过结尾 recomputeStatus，状态由接管方事务决定', async () => {
    const { step } = seedPending(h)
    const blocked = blockingCaller()
    const sched = scheduler(h, blocked.caller)
    const wfTakeover = new WorkflowRepository(h.storage)
    const takeover = new WorkflowRecoveryService(h.storage, wfTakeover, h.attempts, h.recon, null)
    const recomputeTx = vi.spyOn(h.workflows, 'recomputeStatusTx')
    const recomputePub = vi.spyOn(h.workflows, 'recomputeStatus')

    const p = sched.runTick(step.workflowId, { runAs: 'runner', authorizer: allowAll, now: T0 })
    await vi.waitFor(() => expect(blocked.calls).toHaveLength(1))
    // 基线：pending→ready、claim 的重算都发生在外呼之前
    recomputeTx.mockClear()
    await takeover.recoverAsync({ externalSystem: 'test', dueAt: DUE, now: T0, onlyCallIds: [blocked.calls[0]!.callId] })
    blocked.release()
    const tick = await p

    expect(tick.evidenceSuperseded).toBeDefined()
    expect(tick.executed).toEqual([])
    expect(tick.status).toBeNull() // 早返回，未执行结尾重算
    // 接管发生在独立 workflows 实例；早返回后本实例零新增重算（Tx 与 public 均零）
    expect(recomputeTx).not.toHaveBeenCalled()
    expect(recomputePub).not.toHaveBeenCalled()
    expect(h.workflows.getStep(step.stepId)!.status).toBe('blocked_uncertain')
  })
})

// ════════════════════════════════════════════════════════════════════════
// §7.1-3：Entry 信号链（deriveStepEvents 之前抛错、事件幂等）+ P17
// ════════════════════════════════════════════════════════════════════════
describe('ExecutionEntry：wf-evidence-superseded 信号链', () => {
  let h: ServiceHarness
  beforeEach(() => { h = openService() })
  afterEach(() => { h.close() })

  it('Entry 在 deriveStepEvents 之前抛 wf-evidence-superseded；EVIDENCE_SUPERSEDED 恰好 1 条', async () => {
    const { intentId, wfId } = startLinear(h)
    const blocked = blockingCaller((i) =>
      i.workflowId === wfId ? undefined : { effect: 'succeeded', externalRef: 'other' })
    const entry = new ExecutionEntry({
      storage: h.storage,
      externalCaller: blocked.caller,
      authorizer: { authorize: async () => ({ allowed: true }) },
    })
    const store2 = BossAgentStorage.open(join(h.dir, 'wf.db'))
    const p = entry.advanceFor(intentId, systemCaller)
    await vi.waitFor(() => expect(blocked.calls).toHaveLength(1))
    const callId = blocked.calls[0]!.callId
    const wf2 = new WorkflowRepository(store2)
    const att2 = new AttemptRepository(store2)
    const rec2 = new ReconciliationRepository(store2)
    await new WorkflowRecoveryService(store2, wf2, att2, rec2, null)
      .recoverAsync({ externalSystem: 'default', dueAt: DUE, onlyCallIds: [callId] })
    blocked.release()
    await expect(p).rejects.toMatchObject({ code: 'wf-evidence-superseded' })
    store2.close()

    // 恰好一条诊断事件，稳定键；B 类步骤推导未执行（无 STEP_*/ATTEMPT_* 事件）
    expect(countEvents(h.storage, "kind='EVIDENCE_SUPERSEDED' AND intent_id=?", [intentId])).toBe(1)
    expect(countEvents(h.storage, "intent_id=? AND kind IN ('STEP_OUTCOME','STEP_BLOCKED','ATTEMPT_RESULT','STEP_FAILED')", [intentId])).toBe(0)
    // 事件键幂等：同键再写返回 false，不新增
    const again = h.audit.appendEvent({
      eventKey: `evidence-superseded:${callId}`, intentId, workflowId: wfId, callId,
      tenant: 't1', subject: 'x', kind: 'EVIDENCE_SUPERSEDED', occurredAt: new Date(),
    })
    expect(again).toBe(false)
    expect(countEvents(h.storage, "kind='EVIDENCE_SUPERSEDED' AND intent_id=?", [intentId])).toBe(1)
  })

  it('P17：诊断审计写失败只 stderr 不反噬——仍抛 wf-evidence-superseded，拦截动作已提交', async () => {
    const { intentId } = startLinear(h)
    const blocked = blockingCaller()
    const entry = new ExecutionEntry({
      storage: h.storage,
      externalCaller: blocked.caller,
      authorizer: { authorize: async () => ({ allowed: true }) },
    })
    h.storage.exec(`CREATE TRIGGER h3_block_superseded
      BEFORE INSERT ON boss_agent_workflow_audit_events
      WHEN NEW.kind='EVIDENCE_SUPERSEDED'
      BEGIN SELECT RAISE(ABORT,'audit down'); END`)
    const store2 = BossAgentStorage.open(join(h.dir, 'wf.db'))
    const p = entry.advanceFor(intentId, systemCaller)
    await vi.waitFor(() => expect(blocked.calls).toHaveLength(1))
    const callId = blocked.calls[0]!.callId
    const wf2 = new WorkflowRepository(store2)
    const att2 = new AttemptRepository(store2)
    const rec2 = new ReconciliationRepository(store2)
    await new WorkflowRecoveryService(store2, wf2, att2, rec2, null)
      .recoverAsync({ externalSystem: 'default', dueAt: DUE, onlyCallIds: [callId] })
    blocked.release()
    await expect(p).rejects.toMatchObject({ code: 'wf-evidence-superseded' })
    store2.close()
    // 安全不依赖事件：attempt 仍 uncertain、step 仍 blocked
    const att = h.service.repositories.attempts.getByCallId(callId)!
    expect(att.dispatchState).toBe('uncertain')
  })
})

// ════════════════════════════════════════════════════════════════════════
// §7.1-3：Worker 四连断言（不记 TICK_ERROR / 不清租约 guard / continue 下一意图 / 下轮空转）
// ════════════════════════════════════════════════════════════════════════
describe('WorkflowWorker：superseded 只让出本意图', () => {
  let h: ServiceHarness
  beforeEach(() => { h = openService() })
  afterEach(() => { h.close() })

  it('同轮下一意图正常推进；不记 WORKER_TICK_ERROR；worker-loop 租约仍属本 Worker；下轮该意图零外呼空转', async () => {
    const A = startLinear(h)
    const B = startLinear(h)
    const blocked = blockingCaller((i) =>
      i.workflowId === A.wfId ? undefined : { effect: 'succeeded', externalRef: `r-${i.callId.slice(-4)}` })
    const entry = new ExecutionEntry({
      storage: h.storage,
      externalCaller: blocked.caller,
      authorizer: { authorize: async () => ({ allowed: true }) },
    })
    const recovery = new RecoveryService({
      storage: h.storage, lookup: null, externalSystem: 'default',
      reconciler: h.service.repositories.reconciler,
    })
    let releaseSleep: () => void = () => {}
    const sleepGate = new Promise<void>((r) => { releaseSleep = r })
    const worker = new WorkflowWorker({
      storage: h.storage,
      executionEntry: entry,
      recovery,
      auditReconciler: h.auditReconciler,
      intents: h.service.repositories.intents,
      engineWorkflows: h.service.repositories.engineWorkflows,
      systemCaller,
      intervalMs: 5,
      leaseMs: 60_000,
      sleep: async () => { await sleepGate },
    })

    const p = worker.start()

    await vi.waitFor(() => expect(blocked.calls.some((c) => c.workflowId === A.wfId)).toBe(true))
    const callA = blocked.calls.find((c) => c.workflowId === A.wfId)!
    // 独立连接跑恢复（lookup=null → uncertain + blocked + open 对账）
    const store2 = BossAgentStorage.open(join(h.dir, 'wf.db'))
    const wf2 = new WorkflowRepository(store2)
    const att2 = new AttemptRepository(store2)
    const rec2 = new ReconciliationRepository(store2)
    await new WorkflowRecoveryService(store2, wf2, att2, rec2, null)
      .recoverAsync({ externalSystem: 'default', dueAt: DUE, onlyCallIds: [callA.callId] })
    store2.close()
    blocked.release()

    // B 在同一轮 tickAll 内被推进到终态（A 的 catch 是 continue 而不是 break）
    await vi.waitFor(() => expect(h.service.get(B.intentId, caller).engineStatus).toBe('succeeded'))
    // A：uncertain/blocked/open 对账/恰好 1 条诊断/无 completed/无 TICK_ERROR
    const attA = h.service.repositories.attempts.getByCallId(callA.callId)!
    expect(attA.dispatchState).toBe('uncertain')
    const stepA = h.service.repositories.engineWorkflows.listSteps(A.wfId)[0]!
    expect(stepA.status).toBe('blocked_uncertain')
    expect(openReconForStep(h, stepA.stepId)).toHaveLength(1)
    expect(countEvents(h.storage, "kind='EVIDENCE_SUPERSEDED' AND intent_id=?", [A.intentId])).toBe(1)
    expect(countEvents(h.storage, "kind='WORKER_TICK_ERROR'")).toBe(0)
    // worker-loop 租约仍由本 Worker 持有（未失租、未清 guard）
    const lease = worker.currentLease()
    expect(lease).not.toBeNull()
    expect(lease!.leaseUntil).toBeGreaterThan(Date.now())

    // 下一轮：A 仍被发现但无进展空转，不产生新的外呼（不重新派发）
    const callsBefore = blocked.calls.length
    const attemptsBefore = h.service.repositories.attempts.listByStep(stepA.stepId).length
    const round2 = await worker.tickAll()
    expect(round2.errored).toEqual([])
    expect(round2.terminal).toEqual([])
    expect(blocked.calls.length).toBe(callsBefore)
    expect(h.service.repositories.attempts.listByStep(stepA.stepId)).toHaveLength(attemptsBefore)
    const stepAAfter = h.service.repositories.engineWorkflows.listSteps(A.wfId)[0]!
    expect(stepAAfter.status).toBe('blocked_uncertain')

    releaseSleep()
    await worker.stop()
    await p
  }, 30_000)
})

// ════════════════════════════════════════════════════════════════════════
// §7.1-5：resolve（P10 三前置 + 同生共死 + P19 成功路径）
// ════════════════════════════════════════════════════════════════════════
describe('人工 resolve：单事务四合一', () => {
  let h: ServiceHarness
  beforeEach(() => { h = openService() })
  afterEach(() => { h.close() })

  it('成功 resolve：attempt/对账/步骤/审计 同生共死，步骤 completed，恰好一次重算', async () => {
    const { intentId } = startLinear(h)
    await parkUncertain(h, intentId)
    const wfId = h.service.repositories.intents.get(intentId)!.engineWorkflowId!
    const step = h.service.repositories.engineWorkflows.listSteps(wfId)[0]!
    const rec = openReconForStep(h, step.stepId)[0]!

    const spy = vi.spyOn(WorkflowRepository.prototype, 'recomputeStatusTx').mockClear()
    const r = h.service.manual.resolveReconciliation(intentId, rec.reconciliationId, caller, {
      resolution: 'confirmed_succeeded',
      evidence: 'ERP 回查单据 PO-1 已存在',
      externalRef: 'PO-1',
    })
    expect(r).toMatchObject({ resolution: 'confirmed_succeeded', stepStatus: 'completed' })
    expect(spy).toHaveBeenCalledTimes(1)
    const att = h.service.repositories.attempts.listByStep(step.stepId).at(-1)!
    expect(att.dispatchState).toBe('confirmed_succeeded')
    expect(att.externalRef).toBe('PO-1')
    expect(openReconForStep(h, step.stepId)).toHaveLength(0)
    expect(countEvents(h.storage, "kind='MANUAL_RESOLVE' AND intent_id=?", [intentId])).toBe(1)
  })

  it('失败 resolve（带 attestation）：attempt confirmed_failed 无副作用码，步骤保持 blocked 不 ready', async () => {
    const { intentId } = startLinear(h)
    await parkUncertain(h, intentId)
    const wfId = h.service.repositories.intents.get(intentId)!.engineWorkflowId!
    const step = h.service.repositories.engineWorkflows.listSteps(wfId)[0]!
    const rec = openReconForStep(h, step.stepId)[0]!
    const r = h.service.manual.resolveReconciliation(intentId, rec.reconciliationId, caller, {
      resolution: 'confirmed_failed',
      evidence: 'ERP 确认未建单',
      sideEffectAttestation: 'no-side-effect',
    })
    expect(r.stepStatus).toBe('blocked_uncertain')
    const att = h.service.repositories.attempts.listByStep(step.stepId).at(-1)!
    expect(att.dispatchState).toBe('confirmed_failed')
    expect(att.failureCode).toBe(EVIDENCE_FAILURE_CODES.manualConfirmedFailedNoSideEffect)
    expect(h.service.repositories.engineWorkflows.getStep(step.stepId)!.status).toBe('blocked_uncertain')
  })

  it('P10 三前置失败：零写入（400 wf-arguments-invalid）', async () => {
    const { intentId } = startLinear(h)
    await parkUncertain(h, intentId)
    const wfId = h.service.repositories.intents.get(intentId)!.engineWorkflowId!
    const step = h.service.repositories.engineWorkflows.listSteps(wfId)[0]!
    const rec = openReconForStep(h, step.stepId)[0]!
    const snapshot = h.storage.prepare('SELECT * FROM boss_agent_workflow_reconciliations WHERE reconciliation_id=?').get(rec.reconciliationId)

    const badInputs = [
      { resolution: 'bogus', evidence: 'x' },
      { resolution: 'confirmed_succeeded', evidence: '   ' },
      { resolution: 'confirmed_failed', evidence: '确认失败但无 attestation' },
    ]
    for (const input of badInputs) {
      try {
        h.service.manual.resolveReconciliation(intentId, rec.reconciliationId, caller, input as never)
        throw new Error('expected 400')
      } catch (e) {
        expectWfError(e, 'wf-arguments-invalid')
      }
    }
    const after = h.storage.prepare('SELECT * FROM boss_agent_workflow_reconciliations WHERE reconciliation_id=?').get(rec.reconciliationId)
    expect(after).toEqual(snapshot)
    expect(countEvents(h.storage, "kind='MANUAL_RESOLVE'")).toBe(0)
    expect(h.service.repositories.attempts.listByStep(step.stepId).at(-1)!.dispatchState).toBe('uncertain')
  })

  it('attempt 已终态时 resolve 409（终态证据走 dismiss，不是第二裁决通道）', async () => {
    const { intentId } = startLinear(h)
    await parkUncertain(h, intentId)
    const wfId = h.service.repositories.intents.get(intentId)!.engineWorkflowId!
    const step = h.service.repositories.engineWorkflows.listSteps(wfId)[0]!
    const rec = openReconForStep(h, step.stepId)[0]!
    const att = h.service.repositories.attempts.listByStep(step.stepId)[0]!
    recoveryReport(h.storage, h.service.repositories.attempts, att.attemptId, { state: 'confirmed_succeeded', externalRef: 'PO' })
    try {
      h.service.manual.resolveReconciliation(intentId, rec.reconciliationId, caller, {
        resolution: 'confirmed_succeeded', evidence: '终态了还想 resolve',
      })
      throw new Error('expected 409')
    } catch (e) {
      expectWfError(e, 'wf-step-state-conflict')
    }
  })

  it('事件与状态同生共死：末步 MANUAL_RESOLVE 审计写失败 → 整事务回滚（对账仍 open、attempt 仍 uncertain）', async () => {
    const { intentId } = startLinear(h)
    await parkUncertain(h, intentId)
    const wfId = h.service.repositories.intents.get(intentId)!.engineWorkflowId!
    const step = h.service.repositories.engineWorkflows.listSteps(wfId)[0]!
    const rec = openReconForStep(h, step.stepId)[0]!
    // 审计 append-only 表触发器：末步事件 INSERT 失败必须回滚前面的证据/对账/步骤写
    h.storage.exec(`CREATE TRIGGER h3_fail_manual_resolve
      BEFORE INSERT ON boss_agent_workflow_audit_events
      WHEN NEW.kind='MANUAL_RESOLVE'
      BEGIN SELECT RAISE(ABORT,'audit down'); END`)
    await expect(
      Promise.resolve().then(() => h.service.manual.resolveReconciliation(intentId, rec.reconciliationId, caller, {
        resolution: 'confirmed_succeeded', evidence: '末步冲突探针',
      })),
    ).rejects.toThrow(/audit down/)
    expect(openReconForStep(h, step.stepId)[0]!.reconciliationId).toBe(rec.reconciliationId)
    expect(h.service.repositories.attempts.listByStep(step.stepId).at(-1)!.dispatchState).toBe('uncertain')
    expect(h.service.repositories.engineWorkflows.getStep(step.stepId)!.status).toBe('blocked_uncertain')
  })
})

// ════════════════════════════════════════════════════════════════════════
// §7.1-6：dismiss（P15/P19/P21e：字节不变、矩阵 409、completed 不重复 converge）
// ════════════════════════════════════════════════════════════════════════
describe('人工 dismiss：终态证据 + open 对账的唯一合法解除', () => {
  let h: ServiceHarness
  beforeEach(() => { h = openService() })
  afterEach(() => { h.close() })

  async function parkTerminal(
    h: ServiceHarness,
    intentId: string,
    terminal: { state: 'confirmed_succeeded'; externalRef?: string } | { state: 'confirmed_failed'; kind: 'not-found-safe' | 'found-failed-no-side-effect' },
  ) {
    await parkUncertain(h, intentId)
    const wfId = h.service.repositories.intents.get(intentId)!.engineWorkflowId!
    const step = h.service.repositories.engineWorkflows.listSteps(wfId)[0]!
    const att = h.service.repositories.attempts.listByStep(step.stepId)[0]!
    recoveryReport(
      h.storage,
      h.service.repositories.attempts,
      att.attemptId,
      terminal.state === 'confirmed_succeeded'
        ? { state: 'confirmed_succeeded', externalRef: terminal.externalRef ?? 'PO-D' }
        : { state: 'confirmed_failed', kind: terminal.kind },
    )
    return { wfId, step, rec: openReconForStep(h, step.stepId)[0]!, att: h.service.repositories.attempts.listByStep(step.stepId)[0]! }
  }

  it('P15 成功 dismiss：attempt 字节完全不变；blocked→completed；DISMISSED 事件稳定键', async () => {
    const { intentId } = startLinear(h)
    const { step, rec, att } = await parkTerminal(h, intentId, { state: 'confirmed_succeeded', externalRef: 'PO-D' })
    const before = h.storage.prepare('SELECT * FROM boss_agent_workflow_attempts WHERE attempt_id=?').get(att.attemptId)
    const r = h.service.manual.dismissReconciliation(intentId, rec.reconciliationId, caller, {
      resolution: 'confirmed_succeeded', evidence: '接受恢复器终态成功证据',
    })
    expect(r.stepStatus).toBe('completed')
    const after = h.storage.prepare('SELECT * FROM boss_agent_workflow_attempts WHERE attempt_id=?').get(att.attemptId)
    expect(after).toEqual(before) // 零 attempt 字节改动（含 updated_at）
    expect(openReconForStep(h, step.stepId)).toHaveLength(0)
    expect(countEvents(h.storage, "kind='WORKFLOW_RECONCILIATION_DISMISSED'")).toBe(1)
  })

  it('completed 步骤 dismiss：只读幂等成功，不重复 converge', async () => {
    const { intentId } = startLinear(h)
    const { step, rec } = await parkTerminal(h, intentId, { state: 'confirmed_succeeded' })
    h.storage.prepare("UPDATE boss_agent_workflow_steps SET status='completed' WHERE step_id=?").run(step.stepId)
    const converge = vi.spyOn(WorkflowRepository.prototype, 'convergeBlockedSucceededTx')
    const r = h.service.manual.dismissReconciliation(intentId, rec.reconciliationId, caller, {
      resolution: 'confirmed_succeeded', evidence: '步骤已完成，补解除对账',
    })
    expect(r.stepStatus).toBe('completed')
    expect(converge).not.toHaveBeenCalled()
  })

  it('P21e 失败 dismiss（no-side-effect 证据 + attestation）：对账解除，步骤保持 blocked，不放行重试', async () => {
    const { intentId } = startLinear(h)
    const { step, rec, att } = await parkTerminal(h, intentId, { state: 'confirmed_failed', kind: 'not-found-safe' })
    const r = h.service.manual.dismissReconciliation(intentId, rec.reconciliationId, caller, {
      resolution: 'confirmed_failed', evidence: '确认无副作用，接受失败', sideEffectAttestation: 'no-side-effect',
    })
    expect(r.stepStatus).toBe('blocked_uncertain')
    expect(openReconForStep(h, step.stepId)).toHaveLength(0)
    // 无副作用白名单证据：解除后人工 retry 通道按既有谓词放行（dismiss 本身不改证据）
    expect(retrySafetyOf(h.service.repositories.attempts.getByCallId(att.callId)!)).toBe('no-side-effect')
  })

  it('dismiss 409/400 矩阵：compensated/unknown/uncertain/决议冲突/重复/缺 attestation', async () => {
    const { intentId } = startLinear(h)
    const { step, rec } = await parkTerminal(h, intentId, { state: 'confirmed_failed', kind: 'not-found-safe' })
    const att = h.service.repositories.attempts.listByStep(step.stepId)[0]!
    const reject = async (input: never, code: string) => {
      try {
        h.service.manual.dismissReconciliation(intentId, rec.reconciliationId, caller, input)
        throw new Error('expected reject')
      } catch (e) {
        expectWfError(e, code)
      }
    }
    // 缺 attestation → 400
    await reject({ resolution: 'confirmed_failed', evidence: 'x' } as never, 'wf-arguments-invalid')
    // 决议与证据冲突 → 409
    await reject({ resolution: 'confirmed_succeeded', evidence: 'x' } as never, 'wf-step-state-conflict')
    // compensated 证据 → 409
    forceLegacyAttemptState(h.storage, att.attemptId, { failureCode: EVIDENCE_FAILURE_CODES.manualCompensated })
    await reject({ resolution: 'confirmed_failed', evidence: 'x', sideEffectAttestation: 'no-side-effect' } as never, 'wf-step-state-conflict')
    // unknown 证据（manual-replay 码）→ 409
    forceLegacyAttemptState(h.storage, att.attemptId, { failureCode: 'manual-replay:confirmed_failed' })
    await reject({ resolution: 'confirmed_failed', evidence: 'x', sideEffectAttestation: 'no-side-effect' } as never, 'wf-step-state-conflict')

    // attempt 仍 uncertain → 409（指向正常 resolve）
    const { intentId: id2 } = startLinear(h)
    await parkUncertain(h, id2)
    const wf2 = h.service.repositories.intents.get(id2)!.engineWorkflowId!
    const s2 = h.service.repositories.engineWorkflows.listSteps(wf2)[0]!
    const r2 = openReconForStep(h, s2.stepId)[0]!
    await reject2(h, id2, r2.reconciliationId, 'wf-step-state-conflict')

    // 合法失败 dismiss 后重复 → 409 already-dismissed（稳定键不重复）
    forceLegacyAttemptState(h.storage, att.attemptId, { failureCode: EVIDENCE_FAILURE_CODES.recoveryNotFoundSafe })
    h.service.manual.dismissReconciliation(intentId, rec.reconciliationId, caller, {
      resolution: 'confirmed_failed', evidence: 'ok', sideEffectAttestation: 'no-side-effect',
    })
    try {
      h.service.manual.dismissReconciliation(intentId, rec.reconciliationId, caller, {
        resolution: 'confirmed_failed', evidence: 'again', sideEffectAttestation: 'no-side-effect',
      })
      throw new Error('expected 409')
    } catch (e) {
      expectWfError(e, 'wf-step-state-conflict')
    }
    expect(countEvents(h.storage, "kind='WORKFLOW_RECONCILIATION_DISMISSED'")).toBe(1)
  })
})

function reject2(h: ServiceHarness, intentId: string, reconId: string, code: string) {
  try {
    h.service.manual.dismissReconciliation(intentId, reconId, caller, {
      resolution: 'confirmed_succeeded', evidence: 'uncertain 时 dismiss',
    })
    throw new Error('expected reject')
  } catch (e) {
    expectWfError(e, code)
  }
}

// ════════════════════════════════════════════════════════════════════════
// §7.1-8/12：P12/P13/P20 行无关 gap + reopenLegacy/reopenResolved/replay×2 + 幂等
// ════════════════════════════════════════════════════════════════════════
describe('旧库修复链：reopen / replay 与行无关 gap', () => {
  let h: ServiceHarness
  beforeEach(() => { h = openService() })
  afterEach(() => { h.close() })

  /** blocked + 终态证据 + 可控对账行组合（无服务层事件噪声）。 */
  function terminalBlockedFixture(combo: 'no-row' | 'open' | 'resolved-consistent' | 'resolved-conflict', target: 'confirmed_succeeded' | 'confirmed_failed') {
    const { intentId, wfId, steps } = startLinear(h)
    const step = steps[0]!
    const repos = h.service.repositories
    repos.engineWorkflows.markReady(step.stepId)
    const claim = repos.engineWorkflows.claimStep(step.stepId, 'fix')!
    const att = repos.attempts.createAndDispatch({ workflowId: wfId, stepId: step.stepId, idempotencyKey: 'k' }, claim.leaseToken)!
    if (target === 'confirmed_succeeded') {
      executorReport(h.storage, repos.attempts, att.attemptId, { state: 'confirmed_succeeded', externalRef: 'PO-F' })
    } else {
      executorReport(h.storage, repos.attempts, att.attemptId, { state: 'confirmed_failed', failureCode: 'not-found' })
    }
    repos.engineWorkflows.markBlockedUncertain(step.stepId)
    if (combo !== 'no-row') {
      const rec = repos.reconciliations.open({
        workflowId: wfId, stepId: step.stepId, attemptCallId: att.callId,
        externalSystem: 'legacy', owner: 'fixture', dueAt: DUE,
      })
      if (combo.startsWith('resolved')) {
        const consistent = target === 'confirmed_succeeded' ? 'confirmed_succeeded' : 'confirmed_failed'
        forceReconResolved(
          h.storage, rec.reconciliationId,
          combo === 'resolved-consistent'
            ? (consistent as 'confirmed_succeeded' | 'confirmed_failed')
            : (target === 'confirmed_succeeded' ? 'confirmed_failed' : 'confirmed_succeeded'),
        )
      }
    }
    return { intentId, wfId, step, att }
  }

  it('P12/P13：行无关 gap 四组合分类 + 冲突双 gap + 残留 b pending-evidence', () => {
    const f1 = terminalBlockedFixture('no-row', 'confirmed_succeeded')
    const f2 = terminalBlockedFixture('open', 'confirmed_succeeded')
    const f3 = terminalBlockedFixture('resolved-consistent', 'confirmed_succeeded')
    const f4 = terminalBlockedFixture('resolved-conflict', 'confirmed_failed')
    h.auditReconciler.reconcileAll()

    const gaps = (intentId: string) =>
      h.storage.prepare('SELECT reason, scope FROM boss_agent_workflow_audit_gaps WHERE intent_id=? ORDER BY reason').all(intentId) as Array<{ reason: string; scope: string | null }>

    expect(gaps(f1.intentId)).toContainEqual({ reason: 'terminal-evidence-blocked-step', scope: 'step:no-row' })
    expect(gaps(f2.intentId)).toContainEqual({ reason: 'terminal-evidence-blocked-step', scope: 'step:open' })
    expect(gaps(f3.intentId)).toContainEqual({ reason: 'terminal-evidence-blocked-step', scope: 'step:resolved-consistent' })
    const g4 = gaps(f4.intentId).map((g) => g.reason)
    expect(g4).toContain('terminal-evidence-blocked-step')
    expect(g4).toContain('resolved-reconciliation-evidence-conflict')

    // 残留 b：latest uncertain + resolved 对账 → pending-evidence
    const f5 = startLinear(h)
    const repos = h.service.repositories
    repos.engineWorkflows.markReady(f5.steps[0]!.stepId)
    const claim = repos.engineWorkflows.claimStep(f5.steps[0]!.stepId, 'fix')!
    const att = repos.attempts.createAndDispatch({ workflowId: f5.wfId, stepId: f5.steps[0]!.stepId, idempotencyKey: 'k' }, claim.leaseToken)!
    executorReport(h.storage, repos.attempts, att.attemptId, { state: 'uncertain', reason: 'crash-window' })
    repos.engineWorkflows.markBlockedUncertain(f5.steps[0]!.stepId)
    const rec = repos.reconciliations.open({
      workflowId: f5.wfId, stepId: f5.steps[0]!.stepId, attemptCallId: att.callId,
      externalSystem: 'legacy', owner: 'fixture', dueAt: DUE,
    })
    forceReconResolved(h.storage, rec.reconciliationId, 'confirmed_succeeded')
    h.auditReconciler.reconcileAll()
    const g5 = gaps(f5.intentId).map((g) => g.reason)
    expect(g5).toContain('resolved-reconciliation-pending-evidence')
  })

  it('P12 C1：reopenLegacy 补开 → dismiss 收敛闭环；已有 open/resolved 行各 409', () => {
    const f = terminalBlockedFixture('no-row', 'confirmed_succeeded')
    const r = h.service.manual.reopenLegacyReconciliation(f.intentId, 1, caller)
    expect(r.seq).toBe(1)
    expect(countEvents(h.storage, "kind='WORKFLOW_RECONCILIATION_REOPENED'")).toBe(1)
    const dismiss = h.service.manual.dismissReconciliation(f.intentId, r.reconciliationId, caller, {
      resolution: 'confirmed_succeeded', evidence: 'C1 补开后接受终态成功',
    })
    expect(dismiss.stepStatus).toBe('completed')

    // 已有 open 行 → 409（直接 dismiss）
    const o = terminalBlockedFixture('open', 'confirmed_succeeded')
    try {
      h.service.manual.reopenLegacyReconciliation(o.intentId, 1, caller)
      throw new Error('expected 409')
    } catch (e) {
      expectWfError(e, 'wf-step-state-conflict')
    }
    // 已有 resolved 行 → 409（走 replay/reopen-resolved）
    const rc = terminalBlockedFixture('resolved-consistent', 'confirmed_succeeded')
    try {
      h.service.manual.reopenLegacyReconciliation(rc.intentId, 1, caller)
      throw new Error('expected 409')
    } catch (e) {
      expectWfError(e, 'wf-step-state-conflict')
    }
  })

  it('P20 C2b：reopenResolved 翻案（旧值留痕、ref 保留、evidence 清空），翻回后只能 dismiss', () => {
    const f = terminalBlockedFixture('resolved-conflict', 'confirmed_succeeded')
    const row = h.storage.prepare('SELECT * FROM boss_agent_workflow_reconciliations WHERE step_id=?').get(f.step.stepId) as {
      reconciliation_id: string; external_ref: string | null
    }
    const r = h.service.manual.reopenResolvedReconciliation(f.intentId, row.reconciliation_id, caller)
    expect(r.reconciliationId).toBe(row.reconciliation_id)
    const flipped = h.storage.prepare('SELECT status, resolution, evidence, owner, external_ref FROM boss_agent_workflow_reconciliations WHERE reconciliation_id=?').get(row.reconciliation_id) as {
      status: string; resolution: string | null; evidence: string | null; owner: string; external_ref: string | null
    }
    expect(flipped.status).toBe('open')
    expect(flipped.resolution).toBeNull()
    expect(flipped.evidence).toBeNull()
    expect(flipped.owner).toBe('legacy-reopen-resolved:op-user')
    expect(flipped.external_ref).toBe(row.external_ref)
    const evt = h.storage.prepare('SELECT message FROM boss_agent_workflow_audit_events WHERE event_key=?').get(`manual-reopen-resolved:${row.reconciliation_id}`) as { message: string }
    expect(evt.message).toContain('resolved→open')
    // 非 resolved 行再翻 → 409
    try {
      h.service.manual.reopenResolvedReconciliation(f.intentId, row.reconciliation_id, caller)
      throw new Error('expected 409')
    } catch (e) {
      expectWfError(e, 'wf-step-state-conflict')
    }
  })

  it('replay 残留 b（evidence-backfill）：补 manual-replay 证据后成功收敛；重复调用幂等一条事件', () => {
    const f = startLinear(h)
    const repos = h.service.repositories
    repos.engineWorkflows.markReady(f.steps[0]!.stepId)
    const claim = repos.engineWorkflows.claimStep(f.steps[0]!.stepId, 'fix')!
    const att = repos.attempts.createAndDispatch({ workflowId: f.wfId, stepId: f.steps[0]!.stepId, idempotencyKey: 'k' }, claim.leaseToken)!
    executorReport(h.storage, repos.attempts, att.attemptId, { state: 'uncertain', reason: 'crash' })
    repos.engineWorkflows.markBlockedUncertain(f.steps[0]!.stepId)
    const rec = repos.reconciliations.open({
      workflowId: f.wfId, stepId: f.steps[0]!.stepId, attemptCallId: att.callId,
      externalSystem: 'legacy', owner: 'fixture', dueAt: DUE,
    })
    forceReconResolved(h.storage, rec.reconciliationId, 'confirmed_succeeded')

    const r1 = h.service.manual.replayResolvedReconciliation(f.intentId, rec.reconciliationId, caller)
    expect(r1.variant).toBe('evidence-backfill')
    expect(r1.stepStatus).toBe('completed')
    expect(repos.attempts.getByCallId(att.callId)!.dispatchState).toBe('confirmed_succeeded')
    // 第二次：converge-only + completed 只读幂等；稳定事件键不重复
    const r2 = h.service.manual.replayResolvedReconciliation(f.intentId, rec.reconciliationId, caller)
    expect(r2.variant).toBe('converge-only')
    expect(countEvents(h.storage, "kind='WORKFLOW_RECONCILIATION_REPLAYED'")).toBe(1)
  })

  it('replay 残留 b 失败：补证据但保持 blocked，manual-replay 码不属重试白名单', () => {
    const f = startLinear(h)
    const repos = h.service.repositories
    repos.engineWorkflows.markReady(f.steps[0]!.stepId)
    const claim = repos.engineWorkflows.claimStep(f.steps[0]!.stepId, 'fix')!
    const att = repos.attempts.createAndDispatch({ workflowId: f.wfId, stepId: f.steps[0]!.stepId, idempotencyKey: 'k' }, claim.leaseToken)!
    executorReport(h.storage, repos.attempts, att.attemptId, { state: 'uncertain', reason: 'crash' })
    repos.engineWorkflows.markBlockedUncertain(f.steps[0]!.stepId)
    const rec = repos.reconciliations.open({
      workflowId: f.wfId, stepId: f.steps[0]!.stepId, attemptCallId: att.callId,
      externalSystem: 'legacy', owner: 'fixture', dueAt: DUE,
    })
    forceReconResolved(h.storage, rec.reconciliationId, 'confirmed_failed')
    const r = h.service.manual.replayResolvedReconciliation(f.intentId, rec.reconciliationId, caller)
    expect(r.variant).toBe('evidence-backfill')
    expect(r.stepStatus).toBe('blocked_uncertain')
    expect(retrySafetyOf(repos.attempts.getByCallId(att.callId)!)).toBe('unknown')
  })

  it('C2a replay converge-only：一致→blocked 收敛 completed；冲突→409 指向 reopen-resolved', () => {
    const ok = terminalBlockedFixture('resolved-consistent', 'confirmed_succeeded')
    const okRow = h.storage.prepare('SELECT reconciliation_id AS id FROM boss_agent_workflow_reconciliations WHERE step_id=?').get(ok.step.stepId) as { id: string }
    const r = h.service.manual.replayResolvedReconciliation(ok.intentId, okRow.id, caller)
    expect(r.variant).toBe('converge-only')
    expect(r.stepStatus).toBe('completed')

    const bad = terminalBlockedFixture('resolved-conflict', 'confirmed_failed')
    const badRow = h.storage.prepare('SELECT reconciliation_id AS id FROM boss_agent_workflow_reconciliations WHERE step_id=?').get(bad.step.stepId) as { id: string }
    try {
      h.service.manual.replayResolvedReconciliation(bad.intentId, badRow.id, caller)
      throw new Error('expected 409')
    } catch (e) {
      expectWfError(e, 'wf-step-state-conflict')
    }
  })
})

// ════════════════════════════════════════════════════════════════════════
// §7.1-12：retryStep 两分支 + evaluateRetries 拦截 gap + 旧库 unknown 拒绝 + 无副作用不误伤
// ════════════════════════════════════════════════════════════════════════
describe('P21：重试通道 fail-closed', () => {
  let eng: EngineHarness
  beforeEach(() => { eng = openEngine() })
  afterEach(() => { eng.storage.close(); rmSync(eng.dir, { recursive: true, force: true }) })

  function scripted(script: Array<'ok' | 'fail'>) {
    const q = [...script]
    const state = { httpCount: 0 }
    const c: ExternalCaller = {
      async call() {
        state.httpCount += 1
        const n = q.shift() ?? 'ok'
        if (n === 'fail') return { httpStatus: 422, effect: 'failed-no-side-effect', failureCode: 'rejected' }
        return { httpStatus: 200, effect: 'succeeded', externalRef: 'PO-1' }
      },
    }
    return { c, state }
  }

  it('evaluateRetries：compensated/unknown 最新证据 → settleFailed + 告警信号，零外呼零新 attempt', async () => {
    for (const code of [EVIDENCE_FAILURE_CODES.manualCompensated, 'manual-replay:confirmed_failed', null]) {
      const h2 = openEngine()
      try {
        const { step } = seedDispatched(h2, { failurePolicy: 'retry' })
        forceLegacyAttemptState(h2.storage, h2.attempts.listByStep(step.stepId)[0]!.attemptId, {
          dispatchState: 'confirmed_failed',
          ...(code === null ? { failureCode: null } : { failureCode: code }),
        })
        const ext = scripted([])
        const sched = scheduler(h2, ext.c)
        const tick = await sched.runTick(step.workflowId, { runAs: 'runner', authorizer: allowAll })
        expect(tick.retrySafetyDenied).toHaveLength(1)
        expect(tick.retrySafetyDenied![0]!.safety)
          .toBe(code === EVIDENCE_FAILURE_CODES.manualCompensated ? 'compensated' : 'unknown')
        expect(h2.workflows.getStep(step.stepId)!.status).toBe('failed')
        expect(ext.state.httpCount).toBe(0)
        expect(h2.attempts.listByStep(step.stepId)).toHaveLength(1)
      } finally {
        h2.storage.close()
        rmSync(h2.dir, { recursive: true, force: true })
      }
    }
  })

  it('Entry 把 retry-safety-denied 落为确定性 gap（幂等 gapId）', async () => {
    const h = openService()
    try {
      const { intentId, wfId, steps } = startLinear(h)
      const repos = h.service.repositories
      repos.engineWorkflows.markReady(steps[0]!.stepId)
      const claim = repos.engineWorkflows.claimStep(steps[0]!.stepId, 'runner')!
      const att = repos.attempts.createAndDispatch({ workflowId: wfId, stepId: steps[0]!.stepId, idempotencyKey: 'k' }, claim.leaseToken)!
      forceLegacyAttemptState(h.storage, att.attemptId, {
        dispatchState: 'confirmed_failed', failureCode: EVIDENCE_FAILURE_CODES.manualCompensated,
      })
      const entry = new ExecutionEntry({
        storage: h.storage,
        externalCaller: { async call() { throw new Error('不得外呼') } },
        authorizer: { authorize: async () => ({ allowed: true }) },
      })
      await entry.advanceFor(intentId, systemCaller)
      const gaps = h.storage.prepare('SELECT reason FROM boss_agent_workflow_audit_gaps WHERE intent_id=?').all(intentId) as Array<{ reason: string }>
      expect(gaps.map((g) => g.reason)).toContain('retry-safety-denied')
      // 再跑一轮：确定性 gapId 不重复
      await entry.advanceFor(intentId, systemCaller).catch(() => {})
      const n = h.storage.prepare("SELECT COUNT(*) AS c FROM boss_agent_workflow_audit_gaps WHERE intent_id=? AND reason='retry-safety-denied'").get(intentId) as { c: number }
      expect(n.c).toBe(1)
    } finally {
      h.close()
    }
  })

  it('无副作用白名单证据的自动重试不被误伤：failed→ready→同 tick 新 attempt 成功', async () => {
    const { step } = seedPending(eng, 'retry')
    // 第一 tick：真实外呼失败（executor 证据）
    const ext = scripted(['fail', 'ok'])
    const sched = scheduler(eng, ext.c)
    await sched.runTick(step.workflowId, { runAs: 'runner', authorizer: allowAll })
    expect(eng.attempts.listByStep(step.stepId)[0]!.failureCode).toBe('executor-failed:rejected')
    // 第二 tick：评估放行回 ready，同 tick 重新派发成功
    const r2 = await sched.runTick(step.workflowId, { runAs: 'runner', authorizer: allowAll })
    expect(r2.retrySafetyDenied ?? []).toEqual([])
    expect(eng.workflows.getStep(step.stepId)!.status).toBe('completed')
    expect(eng.attempts.listByStep(step.stepId)).toHaveLength(2)
  })

  it('manual retryStep：blocked 分支——open 对账/uncertain/成功证据/compensated 全拒，no-side-effect 放行', () => {
    const h = openService()
    try {
      // open 对账 + uncertain
      const a = startLinear(h)
      const repos = h.service.repositories
      const s1 = a.steps[0]!
      // 直接构造 blocked+uncertain+open（executor 路径）
      repos.engineWorkflows.markReady(s1.stepId)
      const claim = repos.engineWorkflows.claimStep(s1.stepId, 'runner')!
      const att = repos.attempts.createAndDispatch({ workflowId: a.wfId, stepId: s1.stepId, idempotencyKey: 'k' }, claim.leaseToken)!
      executorReport(h.storage, repos.attempts, att.attemptId, { state: 'uncertain', reason: 'timeout' })
      repos.engineWorkflows.markBlockedUncertain(s1.stepId)
      repos.reconciliations.open({ workflowId: a.wfId, stepId: s1.stepId, attemptCallId: att.callId, externalSystem: 'x', owner: 'o', dueAt: DUE })
      try {
        h.service.manual.retryStep(a.intentId, 1, caller, undefined)
        throw new Error('expected 409')
      } catch (e) {
        expectWfError(e, 'wf-step-state-conflict')
        expect((e as WorkflowServiceError).detail).toBeTruthy()
      }

      // blocked + 成功证据 → 409（底线②：成功只能收敛，不能重派）
      const b = startLinear(h)
      const rb = b.steps[0]!
      repos.engineWorkflows.markReady(rb.stepId)
      const cb = repos.engineWorkflows.claimStep(rb.stepId, 'runner')!
      const ab = repos.attempts.createAndDispatch({ workflowId: b.wfId, stepId: rb.stepId, idempotencyKey: 'k' }, cb.leaseToken)!
      executorReport(h.storage, repos.attempts, ab.attemptId, { state: 'confirmed_succeeded', externalRef: 'PO' })
      repos.engineWorkflows.markBlockedUncertain(rb.stepId)
      try {
        h.service.manual.retryStep(b.intentId, 1, caller, undefined)
        throw new Error('expected 409')
      } catch (e) {
        expectWfError(e, 'wf-step-state-conflict')
        expect((e as Error).message).toContain('禁止重新派发')
      }

      // blocked + no-side-effect confirmed_failed → ready
      const c2 = startLinear(h)
      const rc = c2.steps[0]!
      repos.engineWorkflows.markReady(rc.stepId)
      const cc = repos.engineWorkflows.claimStep(rc.stepId, 'runner')!
      const ac = repos.attempts.createAndDispatch({ workflowId: c2.wfId, stepId: rc.stepId, idempotencyKey: 'k' }, cc.leaseToken)!
      executorReport(h.storage, repos.attempts, ac.attemptId, { state: 'confirmed_failed', failureCode: 'not-found' })
      repos.engineWorkflows.markBlockedUncertain(rc.stepId)
      const moved = h.service.manual.retryStep(c2.intentId, 1, caller, '证据无副作用，重试')
      expect(moved.status).toBe('ready')
      expect(countEvents(h.storage, "kind='MANUAL_RETRY'")).toBe(1)
    } finally {
      h.close()
    }
  })

  it('manual retryStep：failed 分支——依赖传播拒绝；unknown 证据拒绝；自身 no-side-effect 放行', async () => {
    const h = openService()
    try {
      // 依赖传播失败（linear：step1 失败 → step2 dependency-failed）
      const dep = startLinear(h)
      const failEntry = new ExecutionEntry({
        storage: h.storage,
        externalCaller: { async call() { return { httpStatus: 404, effect: 'failed-no-side-effect' as const, failureCode: 'not-found' } } },
        authorizer: { authorize: async () => ({ allowed: true }) },
      })
      await failEntry.advanceFor(dep.intentId, systemCaller)
      await failEntry.advanceFor(dep.intentId, systemCaller)
      try {
        h.service.manual.retryStep(dep.intentId, 2, caller, undefined)
        throw new Error('expected 409')
      } catch (e) {
        expectWfError(e, 'wf-step-state-conflict')
        expect((e as Error).message).toContain('dependency')
      }
      // 自身 no-side-effect 失败 → 放行
      const moved = h.service.manual.retryStep(dep.intentId, 1, caller, undefined)
      expect(moved.status).toBe('ready')

      // 旧库 unknown：failed + confirmed_failed 无码 → 409
      const old = startLinear(h)
      const repos = h.service.repositories
      const s1 = old.steps[0]!
      repos.engineWorkflows.markReady(s1.stepId)
      const claim = repos.engineWorkflows.claimStep(s1.stepId, 'runner')!
      const att = repos.attempts.createAndDispatch({ workflowId: old.wfId, stepId: s1.stepId, idempotencyKey: 'k' }, claim.leaseToken)!
      forceLegacyAttemptState(h.storage, att.attemptId, { dispatchState: 'confirmed_failed', failureCode: null })
      repos.engineWorkflows.settleFailed(s1.stepId)
      try {
        h.service.manual.retryStep(old.intentId, 1, caller, undefined)
        throw new Error('expected 409')
      } catch (e) {
        expectWfError(e, 'wf-step-state-conflict')
      }
    } finally {
      h.close()
    }
  })
})

// ════════════════════════════════════════════════════════════════════════
// §7.1-10：WORKFLOW_AUDIT_KINDS 派生联合 + 无重复 + 管道全覆盖
// ════════════════════════════════════════════════════════════════════════
describe('WORKFLOW_AUDIT_KINDS 集中词表', () => {
  it('元组无重复字面量，新增四个 kind 在册', () => {
    const KINDS = readAuditKinds()
    expect(new Set(KINDS).size).toBe(KINDS.length)
    for (const k of [
      'EVIDENCE_SUPERSEDED',
      'WORKFLOW_RECONCILIATION_DISMISSED',
      'WORKFLOW_RECONCILIATION_REOPENED',
      'WORKFLOW_RECONCILIATION_REPLAYED',
    ]) {
      expect(KINDS).toContain(k)
    }
  })

  it('B 类推导/审批对账管道里出现的每个 kind 都是词表成员（漏登记 tsc 之外的运行时锁）', () => {
    const KINDS = new Set(readAuditKinds())
    const files = [
      'packages/boss-agent-workflow-service/src/audit-derivation.ts',
      'packages/boss-agent-workflow-service/src/approval-reconcile.ts',
    ]
    const re = /'([A-Z]{2,}(?:_[A-Z0-9]+)+)'/g
    for (const f of files) {
      const text = readFileSync(join(pkgRoot, f), 'utf8')
      const found = new Set<string>()
      let m: RegExpExecArray | null
      while ((m = re.exec(text))) found.add(m[1]!)
      for (const kind of found) {
        expect(KINDS.has(kind), `${f} 使用了未登记 kind ${kind}`).toBe(true)
      }
    }
  })
})

// ════════════════════════════════════════════════════════════════════════
// §7.1-4：两张 HTTP_STATUS 表完整一致（source-parse）+ 错误码联合
// ════════════════════════════════════════════════════════════════════════
describe('P16：HTTP 错误映射双表一致', () => {
  function parseTable(file: string): Record<string, number> {
    const text = readFileSync(file, 'utf8')
    const start = text.indexOf('const HTTP_STATUS')
    expect(start, file).toBeGreaterThan(-1)
    const open = text.indexOf('{', start)
    const close = text.indexOf('\n}', open)
    const body = text.slice(open + 1, close)
    const map: Record<string, number> = {}
    const re = /'([^']+)'\s*:\s*(\d+)/g
    let m: RegExpExecArray | null
    while ((m = re.exec(body))) map[m[1]!] = Number(m[2])
    return map
  }

  it('两表键集 == errors 联合集，键值完全一致，关键状态码锚定', () => {
    const errorsSrc = readFileSync(join(pkgRoot, 'packages/boss-agent-workflow-service/src/errors.ts'), 'utf8')
    const union = new Set<string>()
    const re = /\|\s*'(wf-[^']+)'/g
    let m: RegExpExecArray | null
    while ((m = re.exec(errorsSrc))) union.add(m[1]!)

    const routes = parseTable(join(pkgRoot, 'apps/capability-api/src/workflow-routes.ts'))
    const debug = parseTable(join(pkgRoot, 'apps/capability-api/src/debug-workflow-routes.ts'))

    expect(new Set(Object.keys(routes))).toEqual(union)
    expect(new Set(Object.keys(debug))).toEqual(union)
    expect(routes).toEqual(debug)
    expect(routes['wf-not-found']).toBe(404)
    expect(routes['wf-arguments-invalid']).toBe(400)
    expect(routes['wf-permission-denied']).toBe(403)
    expect(routes['wf-manual-operation-failed']).toBe(500)
    expect(routes['wf-evidence-superseded']).toBe(409)
    expect(routes['wf-lease-lost']).toBe(409)
  })
})

// ════════════════════════════════════════════════════════════════════════
// §7.1-9：P8 审批对账证据字节不变
// ════════════════════════════════════════════════════════════════════════
describe('P8：审批实体对账不触碰证据/对账责任字节', () => {
  it('blocked+uncertain+open 对账的工作流跑 reconcileApprovals：attempt/recon 字节不变，无新增审批事件', () => {
    const h = openService()
    try {
      const { intentId, wfId } = startLinear(h)
      const repos = h.service.repositories
      const s1 = repos.engineWorkflows.listSteps(wfId)[0]!
      repos.engineWorkflows.markReady(s1.stepId)
      const claim = repos.engineWorkflows.claimStep(s1.stepId, 'runner')!
      const att = repos.attempts.createAndDispatch({ workflowId: wfId, stepId: s1.stepId, idempotencyKey: 'k' }, claim.leaseToken)!
      executorReport(h.storage, repos.attempts, att.attemptId, { state: 'uncertain', reason: 'timeout' })
      repos.engineWorkflows.markBlockedUncertain(s1.stepId)
      const rec = repos.reconciliations.open({
        workflowId: wfId, stepId: s1.stepId, attemptCallId: att.callId,
        externalSystem: 'x', owner: 'o', dueAt: DUE,
      })
      const attBefore = h.storage.prepare('SELECT * FROM boss_agent_workflow_attempts WHERE attempt_id=?').get(att.attemptId)
      const recBefore = h.storage.prepare('SELECT * FROM boss_agent_workflow_reconciliations WHERE reconciliation_id=?').get(rec.reconciliationId)
      const eventsBefore = countEvents(h.storage, '1=1')

      const r = reconcileApprovals(h.storage, h.audit, new Date(), { workflowId: wfId, reconstructed: 0 })
      expect(r.auditKeys).toEqual([])

      const attAfter = h.storage.prepare('SELECT * FROM boss_agent_workflow_attempts WHERE attempt_id=?').get(att.attemptId)
      const recAfter = h.storage.prepare('SELECT * FROM boss_agent_workflow_reconciliations WHERE reconciliation_id=?').get(rec.reconciliationId)
      expect(attAfter).toEqual(attBefore)
      expect(recAfter).toEqual(recBefore)
      expect(countEvents(h.storage, '1=1')).toBe(eventsBefore)
    } finally {
      h.close()
    }
  })
})

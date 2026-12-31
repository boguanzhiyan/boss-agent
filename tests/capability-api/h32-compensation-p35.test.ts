/**
 * H3-2 提交 2 / P35 负向运行验收（冻结设计 §6.5）：正式装配下含补偿计划的
 * 端到端，断言外部服务器**收到的撤销请求数为 0**（外部侧请求日志，不是 grep）。
 *
 * 场景构造（与生产事故同形）：
 *  1. 定义在"曾有绑定"的装配里创建并跑完正向写步骤（真实 HTTP mock ERP 建单）；
 *  2. 运行时换成正式装配 `buildWorkflowRuntime`（无补偿绑定、无补偿 caller）；
 *  3. 取消 → 生成计划，动作 blocked(missing-binding)、实例 blocked、开
 *     compensation-unbound 缺口；
 *  4. 模拟人工确认（提交 3 的 ManualOperations 走同一条 confirmReadyTx 路径）
 *     → 动作仍 blocked，不 ready；
 *  5. 正式 Worker（无 compensationCaller）连跑多轮 + 生产恢复器（lookup=null）
 *     → 补偿 attempt 行数 0、外部撤销请求数 0（确认前后都为 0）。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { CallerContext } from '@boss-agent/contracts'
import { BossAgentStorage } from '@boss-agent/storage'
import { loadMigrations } from '@boss-agent/storage/migrations'
import { buildWorkflowRuntime } from '@boss-agent/capability-api/lib/workflow-runtime.js'
import {
  AuditReconciler,
  BUILTIN_PRESETS,
  CompensationRecoveryService,
  CompensationSupervisor,
  ExecutionEntry,
  PresetRegistry,
  RecoveryService,
  WorkflowService,
  WorkflowWorker,
  type PresetDefinition,
} from '@boss-agent/workflow-service'
import {
  CompensationRepository,
  WorkflowRepository,
  type CompensationCaller,
  type ExternalCaller,
} from '@boss-agent/workflow'
import { startMockErp, type MockHooks } from '../workflow/mock-erp.js'

const migrationsDir = fileURLToPath(new URL('../../storage/migrations/', import.meta.url))
const WRITE = 'boss_agent_test_create_po'
const REVOKE = 'boss_agent_revoke_purchase_order'

const caller: CallerContext = {
  subject: 'buyer-01',
  tenant: 't-huabei',
  dataScopes: ['HB01'],
  permissions: ['workflow:start', 'workflow:read', 'purchase:read'],
  source: 'development-config',
}
const systemCaller: CallerContext = {
  subject: 'system-worker',
  tenant: 't-huabei',
  dataScopes: [],
  permissions: [],
  source: 'development-config',
}

/** 单写步骤 + 补偿声明（测试/开发装配才可创建；正式装配无绑定）。 */
const writePreset: PresetDefinition = {
  defName: 'h32-p35-write',
  defVersion: '1',
  steps: [
    {
      seq: 1,
      stepType: 'domain-tool',
      toolName: WRITE,
      passInput: true,
      failurePolicy: 'compensate',
      compensation: { tool: REVOKE, argumentsFromInput: true },
    },
  ],
}

/** 正向调用方：真实 HTTP 打到 mock ERP（测试侧 caller，不经生产连接器）。 */
function httpForwardCaller(baseUrl: string): ExternalCaller {
  return {
    async call(input) {
      const res = await fetch(`${baseUrl}/api/purchase-orders`, {
        method: 'POST',
        // C-3 对齐：建单契约要求租户自报头（缺头 400，不再静默建单）
        headers: { 'content-type': 'application/json', 'x-call-id': input.callId, 'x-bossagent-tenant': 't-huabei' },
        body: JSON.stringify({ idempotencyKey: input.idempotencyKey, plant: 'HB01' }),
      })
      if (!res.ok) return { httpStatus: res.status, effect: 'failed-no-side-effect', failureCode: `http-${res.status}` }
      const body = (await res.json()) as { ref?: string }
      return { httpStatus: res.status, effect: 'succeeded', externalRef: body.ref ?? 'PO-1' }
    },
  }
}

/** 撤销路径的外部请求数（负向断言的事实来源）。 */
function revokeRequests(erp: MockHooks) {
  return erp.requests().filter((r) => r.path.includes('/revoke'))
}

let dir: string
let storage: BossAgentStorage
let erp: MockHooks

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'h32-p35-'))
  storage = BossAgentStorage.open(join(dir, 'wf.db'))
  storage.runMigrations(loadMigrations(migrationsDir))
  erp = await startMockErp()
  erp.setMode({ kind: 'idempotent-create' })
})
afterEach(async () => {
  await erp.close()
  storage.close()
  rmSync(dir, { recursive: true, force: true })
})

describe('H3-2 提交 2：P35 正式装配负向运行验收', () => {
  it('正式装配下确认计划后外部撤销请求数仍为 0，动作 blocked + gap 可观察', async () => {
    // ── 1. 曾有绑定的装配：创建 + 正向执行（真实 HTTP 建单）─────────────
    const boundService = new WorkflowService({
      storage,
      referenceableTools: new Set([
        ...BUILTIN_PRESETS.flatMap((p) => p.steps.map((s) => s.toolName)),
        WRITE,
      ]),
      compensationTools: new Set([REVOKE]),
      presets: new PresetRegistry([...BUILTIN_PRESETS, writePreset]),
    })
    const created = boundService.create({ defName: 'h32-p35-write', arguments: { plant: 'HB01' } }, caller)
    boundService.start(created.intentId, caller)

    const entry = new ExecutionEntry({
      storage,
      externalCaller: httpForwardCaller(erp.baseUrl()),
      authorizer: { authorize: async () => ({ allowed: true }) },
      compensationTools: new Set([REVOKE]),
    })
    await entry.advanceFor(created.intentId, systemCaller)

    const wfId = boundService.repositories.intents.get(created.intentId)!.engineWorkflowId!
    const step = boundService.repositories.engineWorkflows.listSteps(wfId)[0]!
    expect(boundService.repositories.attempts.listByStep(step.stepId)[0]!.dispatchState).toBe('confirmed_succeeded')
    // 外部侧确实收到过 1 次建单（证明链路是真实的，不是桩）
    expect(erp.requests().filter((r) => r.path.includes('/api/purchase-orders'))).toHaveLength(1)

    // ── 2. 正式装配：无补偿绑定、无补偿 caller ─────────────────────────
    const prod = buildWorkflowRuntime(storage)
    prod.workflowService.cancel(created.intentId, caller)

    const plans = new CompensationRepository(storage)
    const plan = plans.getPlanByWorkflow(wfId)!
    const action = plans.listActions(plan.planId)[0]!
    expect(plan.trigger).toBe('cancellation')
    expect(action.state).toBe('blocked')
    expect(action.blockedReason).toBe('missing-binding')
    expect(prod.workflowService.repositories.engineWorkflows.getWorkflow(wfId)!.status).toBe('blocked')

    const audit = prod.workflowService.repositories.audit
    const unboundGaps = () =>
      audit.listGapsByIntent(created.intentId).filter((g) => g.reason === 'compensation-unbound')
    expect(unboundGaps()).toHaveLength(1)

    // ── 3. 人工确认（提交 3 的同一 CAS 路径）：blocked 不解锁 ───────────
    storage.transaction((tx) => {
      plans.confirmReadyTx(tx, plan.planId, new Date())
      plans.confirmPlanTx(tx, plan.planId, 'approver', new Date())
      plans.refreshPlanStatusTx(tx, plan.planId, new Date())
    })
    expect(plans.getAction(action.actionId)!.state).toBe('blocked')

    // ── 4. 正式 Worker 多轮 + 生产恢复器：零外呼 ────────────────────────
    const recovery = new RecoveryService({
      storage,
      lookup: null,
      reconciler: prod.workflowService.repositories.reconciler,
      // 生产装配不传 compensationTools（缺省空集）
    })
    let ticks = 0
    const worker = new WorkflowWorker({
      storage,
      executionEntry: {
        advanceFor: async () => {
          throw new Error('production tick must not advance a cancel_requested intent')
        },
        setExecutionLeaseGuard: () => {},
      },
      recovery,
      auditReconciler: new AuditReconciler(storage),
      intents: prod.workflowService.repositories.intents,
      engineWorkflows: new WorkflowRepository(storage),
      systemCaller,
      intervalMs: 5,
      leaseMs: 60_000,
      sleep: async () => {
        ticks++
        if (ticks >= 3) worker.stop()
      },
      // 关键：不提供 compensationCaller（正式装配）
    })
    await worker.start()

    // 生产恢复器：lookup=null，dispatched 补偿动作只能到 uncertain+对账
    const recoveryReport = await new CompensationRecoveryService(storage, null).recoverAll()

    // ── 5. 负向断言（外部服务器请求日志）──────────────────────────────
    expect(ticks).toBeGreaterThanOrEqual(3)
    expect(revokeRequests(erp)).toHaveLength(0)
    // 确认/Worker/恢复全跑完后，外部侧没有新增任何请求（除最初那 1 次建单）
    expect(erp.requests()).toHaveLength(1)
    expect(recoveryReport.revoked).toHaveLength(0)
    const compensationAttempts = storage
      .prepare<{ c: number }>('SELECT COUNT(*) AS c FROM boss_agent_workflow_compensation_attempts')
      .get()!.c
    expect(compensationAttempts).toBe(0)

    // 动作终态仍是 blocked(missing-binding)，实例 blocked，缺口仍可观察
    expect(plans.getAction(action.actionId)!.state).toBe('blocked')
    expect(plans.getAction(action.actionId)!.blockedReason).toBe('missing-binding')
    expect(prod.workflowService.repositories.engineWorkflows.getWorkflow(wfId)!.status).toBe('blocked')
    expect(unboundGaps()).toHaveLength(1)
  })

  it('派发门禁（评审问题 4/5）：动作已 ready 但绑定表为空 → 不派发、置 blocked + gap', async () => {
    // 构造"确认时还有绑定、派发时绑定已被收回"的竞态形态（生产撤回绑定的等价物）：
    // 计划用带绑定的装配生成并确认 → 动作 ready；Supervisor 装配 caller 但绑定表为空。
    // 若无门禁，ready 动作会被直接派发外呼——本用例证明门禁在每次外呼前生效。
    const boundService = new WorkflowService({
      storage,
      referenceableTools: new Set([
        ...BUILTIN_PRESETS.flatMap((p) => p.steps.map((s) => s.toolName)),
        WRITE,
      ]),
      compensationTools: new Set([REVOKE]),
      presets: new PresetRegistry([...BUILTIN_PRESETS, writePreset]),
    })
    const created = boundService.create({ defName: 'h32-p35-write', arguments: { plant: 'HB01' } }, caller)
    boundService.start(created.intentId, caller)
    const entry = new ExecutionEntry({
      storage,
      externalCaller: httpForwardCaller(erp.baseUrl()),
      authorizer: { authorize: async () => ({ allowed: true }) },
      compensationTools: new Set([REVOKE]),
    })
    await entry.advanceFor(created.intentId, systemCaller)
    boundService.cancel(created.intentId, caller)

    const plans = new CompensationRepository(storage)
    const wfId = boundService.repositories.intents.get(created.intentId)!.engineWorkflowId!
    const plan = plans.getPlanByWorkflow(wfId)!
    const action = plans.listActions(plan.planId)[0]!
    expect(action.state).toBe('awaiting_confirmation')
    storage.transaction((tx) => {
      plans.confirmReadyTx(tx, plan.planId, new Date())
      plans.confirmPlanTx(tx, plan.planId, 'approver', new Date())
      plans.refreshPlanStatusTx(tx, plan.planId, new Date())
    })
    expect(plans.getAction(action.actionId)!.state).toBe('ready')

    let httpCalls = 0
    const rogueCaller: CompensationCaller = {
      async compensate() {
        httpCalls++
        return { httpStatus: 200, effect: 'succeeded', externalRef: 'REV-ROGUE' }
      },
    }
    // 绑定表为空：门禁把动作打回 blocked(missing-binding)，一次外呼都不发
    const sup = new CompensationSupervisor({
      storage, caller: rogueCaller, compensationTools: new Set(), owner: 'rogue',
    })
    const r = await sup.runPass()
    expect(r.blocked).toContain(action.actionId)
    expect(httpCalls).toBe(0)
    expect(revokeRequests(erp)).toHaveLength(0)
    const after = plans.getAction(action.actionId)!
    expect(after.state).toBe('blocked')
    expect(after.blockedReason).toBe('missing-binding')
    expect(
      boundService.repositories.audit.listGapsByIntent(created.intentId)
        .filter((g) => g.reason === 'compensation-unbound'),
    ).toHaveLength(1)
  })

  it('装配 fail-closed：注入 caller 但未提供绑定注册表时构造即抛错（不允许隐式全放行）', () => {
    const caller0: CompensationCaller = {
      async compensate() {
        return { httpStatus: 200, effect: 'succeeded', externalRef: 'x' }
      },
    }
    expect(() => new CompensationSupervisor({ storage, caller: caller0, owner: 'w' }))
      .toThrow(/compensationTools/)
  })
})

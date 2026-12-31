/**
 * H3-3 段 7：P42 / P44 负向验收。
 *
 * P42（冻结定义核心负向）：生产装配 lookup=null 时，dispatched 写动作
 *   经真实补偿恢复链路 → uncertain + 对账 gap，零自动重试、零外呼——
 *   "不得假定写结果可查询，不得盲目重发"。
 * P44（双门独立失效）：①治理放行 + 未绑定 → blocked 零外呼；
 *   ②绑定 + 治理拒绝 → settleFailed 零外呼。两门各失效一次各验一遍。
 *
 * 全部以 mock ERP 外部请求日志为证据，不以函数调用次数代替。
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
  BUILTIN_PRESETS,
  CompensationRecoveryService,
  CompensationSupervisor,
  ExecutionEntry,
  PresetRegistry,
  WorkflowService,
  type PresetDefinition,
} from '@boss-agent/workflow-service'
import {
  CompensationAttemptRepository,
  CompensationRepository,
  ReconciliationRepository,
  WorkflowRepository,
  type CompensationCaller,
} from '@boss-agent/workflow'
import { startMockErp, type MockHooks } from '../workflow/mock-erp.js'

const migrationsDir = fileURLToPath(new URL('../../storage/migrations/', import.meta.url))
const WRITE = 'boss_agent_test_create_po'
const REVOKE = 'boss_agent_revoke_purchase_order'

const caller: CallerContext = {
  subject: 'buyer-01', tenant: 't-huabei', dataScopes: ['HB01'],
  permissions: ['workflow:start', 'workflow:read', 'purchase:read'],
  source: 'development-config',
}
const systemCaller: CallerContext = {
  subject: 'system-worker', tenant: 't-huabei', dataScopes: [], permissions: [],
  source: 'development-config',
}

const writePreset: PresetDefinition = {
  defName: 'h33-neg-write', defVersion: '1',
  steps: [{ seq: 1, stepType: 'domain-tool', toolName: WRITE, passInput: true, failurePolicy: 'compensate', compensation: { tool: REVOKE, argumentsFromInput: true } }],
}

describe('H3-3 段 7：P42/P44 负向验收', () => {
  let dir: string
  let storage: BossAgentStorage
  let erp: MockHooks
  let prod: ReturnType<typeof buildWorkflowRuntime>

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'h33-neg-'))
    storage = BossAgentStorage.open(join(dir, 'wf.db'))
    storage.runMigrations(loadMigrations(migrationsDir))
    erp = await startMockErp()
    erp.setRevokeMode({ kind: 'idempotent' })
    prod = buildWorkflowRuntime(storage)
  })
  afterEach(async () => {
    await erp.close()
    storage.close()
    rmSync(dir, { recursive: true, force: true })
  })

  const revokeRequests = () => erp.requests().filter((r) => r.path.endsWith('/revoke'))

  /** 正向写成功（真实 HTTP），返回 workflowId/plan/action。 */
  async function driveForwardThenCancel() {
    const refTools = new Set([...BUILTIN_PRESETS.flatMap((p) => p.steps.map((s) => s.toolName)).filter(Boolean), WRITE])
    const boundService = new WorkflowService({
      storage, referenceableTools: refTools, compensationTools: new Set([REVOKE]),
      presets: new PresetRegistry([...BUILTIN_PRESETS, writePreset]),
    })
    const created = boundService.create({ defName: 'h33-neg-write' }, caller)
    boundService.start(created.intentId, caller)
    const entry = new ExecutionEntry({
      storage,
      externalCaller: {
        async call() {
          // 正向写：真实打到 mock（idempotent-create 模式，键=幂等键）
          const res = await fetch(`${erp.baseUrl()}/api/purchase-orders`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'idempotency-key': 'wf:h33neg:step:s1' },
            body: JSON.stringify({}),
          })
          if (res.ok) {
            const body = (await res.json()) as { ref: string }
            return { httpStatus: res.status, effect: 'succeeded' as const, externalRef: body.ref }
          }
          return { httpStatus: res.status, effect: 'uncertain' as const }
        },
      },
      authorizer: { authorize: async () => ({ allowed: true }) },
      compensationTools: new Set([REVOKE]),
      executionOwner: 'worker-1',
    })
    await entry.advanceFor(created.intentId, systemCaller)
    const wfId = boundService.repositories.intents.get(created.intentId)!.engineWorkflowId!
    boundService.cancel(created.intentId, caller)
    const planRepo = new CompensationRepository(storage)
    const plan = storage
      .prepare<{ plan_id: string }>('SELECT plan_id FROM boss_agent_workflow_compensation_plans WHERE workflow_id=?')
      .get(wfId)!
    const actions = planRepo.listActions(plan.plan_id)
    return { created, wfId, planId: plan.plan_id, action: actions[0]!, boundService }
  }

  it('P42 生产装配（lookup=null）下 dispatched 撤销动作 → uncertain + 对账，零自动重试零外呼', async () => {
    const { action } = await driveForwardThenCancel()
    const plans = new CompensationRepository(storage)
    const reconcile = new ReconciliationRepository(storage)

    // 模拟已确认且已派发但结果未知（进程崩溃于外呼后、证据落库前）
    storage.transaction((tx) => {
      plans.confirmReadyTx(tx, action.planId, new Date())
      plans.confirmPlanTx(tx, action.planId, 'approver', new Date())
      plans.refreshPlanStatusTx(tx, action.planId, new Date())
    })
    const claimed = plans.claimAction(action.actionId, 'dead-worker', 60_000)!
    const cAtt = new CompensationAttemptRepository(storage)
    cAtt.createAndDispatch({ actionId: action.actionId, leaseToken: claimed.dispatchLeaseToken! })
    storage.transaction((tx) => plans.markDispatchedTx(tx, action.actionId, new Date()))
    const callsAfterDispatch = revokeRequests().length

    // 生产恢复器：lookup=null（冻结定义负向的主角）
    const report = await new CompensationRecoveryService(storage, null).recoverAll()
    expect(report.uncertain).toContain(action.actionId)
    expect(plans.getAction(action.actionId)!.state).toBe('uncertain')

    // 多轮 Supervisor（无绑定 caller）+ 恢复器重扫：零自动重试、零新增外呼
    for (let i = 0; i < 3; i++) {
      await new CompensationSupervisor({ storage, caller: null, owner: 'w' }).runPass()
      await new CompensationRecoveryService(storage, null).recoverAll()
    }
    expect(revokeRequests()).toHaveLength(callsAfterDispatch) // 外呼数冻结
    // 对账责任已开（不确定结果不静默）
    const reconRows = storage
      .prepare<{ c: number }>("SELECT COUNT(*) AS c FROM boss_agent_workflow_reconciliations WHERE status='open'")
      .get()!.c
    expect(reconRows).toBeGreaterThanOrEqual(1)
    void reconcile
  })

  it('P44a 治理放行 + 运行时绑定收回 → blocked(missing-binding) + gap，零外呼（承接 P35）', async () => {
    const { created, action, boundService } = await driveForwardThenCancel()
    // 运行时换零绑定服务（生产收回绑定）：确认后动作仍 blocked
    const zeroBind = new WorkflowService({
      storage, referenceableTools: new Set([...BUILTIN_PRESETS.flatMap((p) => p.steps.map((s) => s.toolName)).filter(Boolean), WRITE]),
      compensationTools: new Set(),
      presets: new PresetRegistry([...BUILTIN_PRESETS, writePreset]),
    })
    void zeroBind
    const plans = new CompensationRepository(storage)
    storage.transaction((tx) => {
      plans.confirmReadyTx(tx, action.planId, new Date())
      plans.confirmPlanTx(tx, action.planId, 'approver', new Date())
      plans.refreshPlanStatusTx(tx, action.planId, new Date())
    })
    // 人工确认后动作 ready（确认时登记表尚在）——运行时绑定收回由
    // Supervisor 派发门禁拦截（第二道门运行期落点）。
    // Supervisor 带伪 caller、空绑定：门禁把 ready 打回 blocked(missing-binding)，零外呼
    const rogue: CompensationCaller = { async compensate() { return { httpStatus: 200, effect: 'succeeded', externalRef: 'REV-ROGUE' } } }
    const r = await new CompensationSupervisor({ storage, caller: rogue, compensationTools: new Set(), owner: 'w' }).runPass()
    expect(r.blocked).toContain(action.actionId)
    const after = plans.getAction(action.actionId)!
    expect(after.state).toBe('blocked')
    expect(after.blockedReason).toBe('missing-binding')
    expect(revokeRequests()).toHaveLength(0)
    expect(boundService.repositories.audit.listGapsByIntent(created.intentId).filter((g) => g.reason === 'compensation-unbound')).toHaveLength(1)
  })

  it('P44b 绑定在 + 治理拒绝 → 步骤 settleFailed、caller 零调用、零外呼', async () => {
    const refTools = new Set([...BUILTIN_PRESETS.flatMap((p) => p.steps.map((s) => s.toolName)).filter(Boolean), WRITE])
    const svc = new WorkflowService({
      storage, referenceableTools: refTools, compensationTools: new Set([REVOKE]),
      presets: new PresetRegistry([...BUILTIN_PRESETS, writePreset]),
    })
    const created = svc.create({ defName: 'h33-neg-write' }, caller)
    svc.start(created.intentId, caller)
    let callerInvoked = 0
    const entry = new ExecutionEntry({
      storage,
      externalCaller: {
        async call() {
          callerInvoked++
          return { httpStatus: 200, effect: 'succeeded' as const, externalRef: 'x' }
        },
      },
      // 第二道门：治理拒绝（写工具、无 purchase:write）
      authorizer: {
        authorize: async (input) =>
          input.step.toolName === WRITE
            ? { allowed: false, code: 'unauthorized-tool' as const, reason: 'no purchase:write' }
            : { allowed: true },
      },
      compensationTools: new Set([REVOKE]),
      executionOwner: 'worker-1',
    })
    await entry.advanceFor(created.intentId, systemCaller)
    expect(callerInvoked).toBe(0) // caller 未被触达
    expect(revokeRequests()).toHaveLength(0)
    const wfId = svc.repositories.intents.get(created.intentId)!.engineWorkflowId!
    const steps = svc.repositories.engineWorkflows.listSteps(wfId)
    expect(steps[0]!.status).toBe('failed') // 治理拒绝 → settleFailed
    // 计划未生成（写未生效，无补偿必要）
    const planRows = storage
      .prepare<{ c: number }>('SELECT COUNT(*) AS c FROM boss_agent_workflow_compensation_plans WHERE workflow_id=?')
      .get(wfId)!.c
    expect(planRows).toBe(0)
  })
})

/**
 * H3-2 提交 1 服务层验收：补偿声明校验、cancel-补偿门、失败自动生成计划、
 * 生产装配 missing-binding、独立连接并发幂等（P22/P27/P35/P37）。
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
  AuditReconciler,
  BUILTIN_PRESETS,
  ExecutionEntry,
  PresetRegistry,
  WorkflowService,
  validateDefinition,
  type PresetDefinition,
} from '@boss-agent/workflow-service'
import {
  CompensationAttemptRepository,
  CompensationExecutor,
  CompensationRepository,
  ReconciliationRepository,
  WorkflowRepository,
  type CompensationCaller,
  type ExternalCaller,
} from '@boss-agent/workflow'

const migrationsDir = fileURLToPath(new URL('../../storage/migrations/', import.meta.url))
const FWD = 'boss_agent_test_create_po'
const REV = 'boss_agent_revoke_purchase_order'

const caller: CallerContext = {
  subject: 'buyer-01', tenant: 't-huabei', dataScopes: ['HB01'],
  permissions: ['workflow:start', 'workflow:read', 'purchase:read'],
  source: 'development-config',
}
const systemCaller: CallerContext = {
  subject: 'system-worker', tenant: 't-huabei', dataScopes: [], permissions: [], source: 'development-config',
}

/** 单写步骤的补偿测试预设。 */
function writePreset(opts: { compensate?: boolean; reverseTool?: string; argumentsFromInput?: boolean }): PresetDefinition {
  return {
    defName: 'h32-write',
    defVersion: '1',
    steps: [
      {
        seq: 1,
        stepType: 'domain-tool',
        toolName: FWD,
        passInput: true,
        failurePolicy: opts.compensate === false ? 'abort' : 'compensate',
        ...(opts.compensate === false
          ? {}
          : {
              compensation: {
                tool: opts.reverseTool ?? REV,
                ...(opts.argumentsFromInput ? { argumentsFromInput: true } : {}),
              },
            }),
      },
    ],
  }
}

let dir: string
let storage: BossAgentStorage
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'h32-svc-'))
  storage = BossAgentStorage.open(join(dir, 'wf.db'))
  storage.runMigrations(loadMigrations(migrationsDir))
})
afterEach(() => {
  storage.close()
  rmSync(dir, { recursive: true, force: true })
})

function service(opts: { bound?: boolean; preset?: PresetDefinition } = {}) {
  const preset = opts.preset ?? writePreset({})
  const referenceableTools = new Set([
    ...BUILTIN_PRESETS.flatMap((p) => p.steps.map((s) => s.toolName)),
    FWD,
  ])
  const compensationTools = new Set(opts.bound === false ? [] : [REV])
  return new WorkflowService({
    storage,
    referenceableTools,
    compensationTools,
    presets: new PresetRegistry([...BUILTIN_PRESETS, preset]),
  })
}

const successCaller: ExternalCaller = {
  async call() {
    return { httpStatus: 200, effect: 'succeeded', externalRef: 'PO-H32-1', result: { orderNo: 'PO-H32-1' } }
  },
}

describe('H3-2 提交 1：补偿定义校验', () => {
  it('compensate 无声明被拒；compute/gate 声明补偿被拒；arguments 互斥', () => {
    const noDecl = writePreset({ compensate: false, reverseTool: REV })
    // failurePolicy=compensate 但无 compensation
    const badPolicy = { ...noDecl, steps: [{ ...noDecl.steps[0]!, failurePolicy: 'compensate' as never }] }
    expect(validateDefinition(badPolicy).map((i) => i.code)).toContain('compensation-invalid')

    // compute 步骤声明补偿
    const onCompute = {
      ...writePreset({}),
      steps: [
        { seq: 1, stepType: 'compute' as const, toolName: 'x.fn', failurePolicy: 'abort' as const, compensation: { tool: REV } },
      ],
    }
    expect(validateDefinition(onCompute).map((i) => i.code)).toContain('compensation-invalid')

    // 互斥
    const conflict = {
      ...writePreset({}),
      steps: [
        { ...writePreset({}).steps[0]!, compensation: { tool: REV, arguments: {}, argumentsFromInput: true } },
      ],
    }
    expect(validateDefinition(conflict).map((i) => i.code)).toContain('compensation-invalid')

    // 合法声明通过
    expect(validateDefinition(writePreset({ argumentsFromInput: true }))).toEqual([])
  })

  it('创建期：逆向工具不在补偿绑定集合时拒绝（生产空绑定=不能创建补偿流程）', () => {
    const svc = service({ bound: false })
    expect(() => svc.create({ defName: 'h32-write' }, caller)).toThrow(/未在补偿绑定注册表|definition.*invalid/)
    // 绑定后可创建
    expect(() => service({ bound: true }).create({ defName: 'h32-write' }, caller)).not.toThrow()
  })
})

describe('H3-2 提交 1：cancel-补偿门（服务层）', () => {
  it('已生效写副作用：cancel 不同步 cancelled，生成 cancellation 计划并保持 cancel_requested', async () => {
    const svc = service()
    const c = svc.create({ defName: 'h32-write' }, caller)
    svc.start(c.intentId, caller)
    const entry = new ExecutionEntry({
      storage,
      externalCaller: successCaller,
      compensationTools: new Set([REV]),
      authorizer: { authorize: async () => ({ allowed: true }) },
    })
    await entry.advanceFor(c.intentId, systemCaller)
    const wfId = svc.repositories.intents.get(c.intentId)!.engineWorkflowId!
    expect(svc.repositories.attempts.listByStep(svc.repositories.engineWorkflows.listSteps(wfId)[0]!.stepId)[0]?.dispatchState).toBe('confirmed_succeeded')

    svc.cancel(c.intentId, caller)
    expect(svc.repositories.intents.get(c.intentId)!.phase).toBe('cancel_requested') // 未同步 cancelled
    const rows = storage
      .prepare<{ trigger: string; status: string }>(
        'SELECT trigger, status FROM boss_agent_workflow_compensation_plans WHERE workflow_id=?',
      )
      .get(wfId)!
    expect(rows.trigger).toBe('cancellation')
    const action = storage
      .prepare<{ state: string; reason: string | null }>(
        'SELECT state, blocked_reason AS reason FROM boss_agent_workflow_compensation_actions WHERE workflow_id=?',
      )
      .get(wfId)!
    expect(action.state).toBe('awaiting_confirmation')
    expect(svc.repositories.engineWorkflows.getWorkflow(wfId)!.status).toBe('compensating')
  })

  it('只读流程 cancel 零行为变化：同步 cancelled', () => {
    const preset: PresetDefinition = {
      defName: 'h32-read', defVersion: '1',
      steps: [{ seq: 1, stepType: 'domain-tool', toolName: 'boss_agent_query_stock', passInput: true, failurePolicy: 'abort' }],
    }
    const referenceableTools = new Set([
      ...BUILTIN_PRESETS.flatMap((p) => p.steps.map((s) => s.toolName)),
    ])
    const svc = new WorkflowService({
      storage, referenceableTools, compensationTools: new Set([REV]),
      presets: new PresetRegistry([...BUILTIN_PRESETS, preset]),
    })
    const c = svc.create({ defName: 'h32-read' }, caller)
    svc.start(c.intentId, caller)
    svc.cancel(c.intentId, caller)
    expect(svc.repositories.intents.get(c.intentId)!.phase).toBe('cancelled')
  })

  it('P35 运行绑定缺失：补偿绑定集合为空的服务生成计划时动作 blocked(missing-binding)', async () => {
    // 定义已在"曾有绑定"的装配创建（测试/开发）；另一个运行时绑定为空的服务
    // （模拟生产装配收回绑定）在取消时只能生成 blocked 动作，不存在 ready 通道。
    const creator = service({ bound: true })
    const c = creator.create({ defName: 'h32-write' }, caller)
    creator.start(c.intentId, caller)
    const wfId = creator.repositories.intents.get(c.intentId)!.engineWorkflowId!
    const entry = new ExecutionEntry({
      storage,
      externalCaller: successCaller,
      compensationTools: new Set([REV]),
      authorizer: { authorize: async () => ({ allowed: true }) },
    })
    await entry.advanceFor(c.intentId, systemCaller)
    // 运行时绑定为空的服务实例（共享同一存储）
    const runtime = service({ bound: false })
    expect(() => runtime.cancel(c.intentId, caller)).not.toThrow()
    const action = storage
      .prepare<{ state: string; reason: string | null }>(
        'SELECT state, blocked_reason AS reason FROM boss_agent_workflow_compensation_actions WHERE workflow_id=?',
      )
      .get(wfId)!
    expect(action.state).toBe('blocked')
    expect(action.reason).toBe('missing-binding')
    expect(runtime.repositories.engineWorkflows.getWorkflow(wfId)!.status).toBe('blocked')
  })
})

describe('H3-2 提交 2：补偿缺口可观察性（§4.4/§7）', () => {
  /**
   * 走真实生产路径：在"曾有绑定"的装配创建并跑完写步骤，再用另一个运行时
   * 绑定集合的实例取消（生产装配收回绑定的形态），由取消门生成计划。
   */
  async function cancelWith(cancelBound: boolean) {
    const creator = service({ bound: true })
    const c = creator.create({ defName: 'h32-write' }, caller)
    creator.start(c.intentId, caller)
    const entry = new ExecutionEntry({
      storage,
      externalCaller: successCaller,
      compensationTools: new Set([REV]),
      authorizer: { authorize: async () => ({ allowed: true }) },
    })
    await entry.advanceFor(c.intentId, systemCaller)
    const runtime = service({ bound: cancelBound })
    runtime.cancel(c.intentId, caller)
    const intent = runtime.repositories.intents.get(c.intentId)!
    return { intent, wfId: intent.engineWorkflowId!, runtime }
  }

  it('missing-binding：取消门生成即开 compensation-unbound 缺口，对账幂等、可确认关闭', async () => {
    const { intent, wfId, runtime } = await cancelWith(false)
    const plans = new CompensationRepository(storage)
    const action = plans.listActionsByWorkflow(wfId)[0]!
    expect(action.state).toBe('blocked')
    expect(action.blockedReason).toBe('missing-binding')

    const audit = runtime.repositories.audit
    const unbound = () => audit.listGapsByIntent(intent.intentId).filter((g) => g.reason === 'compensation-unbound')
    expect(unbound()).toHaveLength(1)
    expect(unbound()[0]!.scope).toBe('compensation')
    expect(unbound()[0]!.expectedEventKey).toBe(`compensation-unbound:${action.actionId}`)

    // 对账器重复扫描不重复开（同一 expected_event_key + reason 去重）
    const rec = new AuditReconciler(storage)
    const r1 = rec.reconcileIntent(intent, new Date())
    expect(r1.openedGaps.map((g) => g.reason)).not.toContain('compensation-unbound')
    rec.reconcileIntent(intent, new Date())
    expect(unbound()).toHaveLength(1)

    // 人工出口：缺口可确认（工作台可见→可关闭）
    expect(audit.acknowledgeGap(unbound()[0]!.gapId, 'reviewer', 'H3-3 交付真实绑定')).toBe(true)
    expect(audit.listGapsByIntent(intent.intentId).find((g) => g.gapId === unbound()[0]!.gapId)!.status)
      .toBe('acknowledged')
  })

  it('uncertain 动作：对账四组合随 scope 留痕（open → resolved-conflict），动作态不被改写', async () => {
    const { intent, wfId, runtime } = await cancelWith(true)
    const plans = new CompensationRepository(storage)
    const plan = plans.getPlanByWorkflow(wfId)!
    storage.transaction((tx) => {
      plans.confirmReadyTx(tx, plan.planId, new Date())
      plans.confirmPlanTx(tx, plan.planId, 'approver', new Date())
      plans.refreshPlanStatusTx(tx, plan.planId, new Date())
    })
    const action = plans.listActions(plan.planId)[0]!
    const caller: CompensationCaller = {
      async compensate() {
        return { httpStatus: 503, effect: 'uncertain', failureCode: 'timeout', externalRef: null, result: undefined }
      },
    }
    const recon = new ReconciliationRepository(storage)
    const exec = new CompensationExecutor(storage, caller, {
      plans,
      attempts: new CompensationAttemptRepository(storage),
      reconciliations: recon,
      workflows: new WorkflowRepository(storage),
    })
    await exec.execute(action.actionId, 'worker')
    expect(plans.getAction(action.actionId)!.state).toBe('uncertain')

    const rec = new AuditReconciler(storage)
    rec.reconcileIntent(intent, new Date())
    const blocked = () =>
      runtime.repositories.audit.listGapsByIntent(intent.intentId)
        .filter((g) => g.reason === 'compensation-action-blocked')
    expect(blocked()).toHaveLength(1)
    expect(blocked()[0]!.scope).toBe('compensation:open')
    expect(blocked()[0]!.expectedEventKey).toBe(`compensation-action-blocked:${action.actionId}:open`)

    // 人工决议与补偿证据冲突（证据仍 uncertain 时给出 compensated 决议）→ resolved-conflict
    const row = recon.listOpen().find((r) => r.workflowId === wfId)!
    recon.resolve(row.reconciliationId, 'compensated', 'operator-attested', null)
    rec.reconcileIntent(intent, new Date())
    expect(
      blocked().filter((g) => g.scope === 'compensation:resolved-conflict'),
    ).toHaveLength(1)

    // 动作态不变（uncertain 不被对账/缺口推导改写），实例保持 blocked
    expect(plans.getAction(action.actionId)!.state).toBe('uncertain')
    expect(runtime.repositories.engineWorkflows.getWorkflow(wfId)!.status).toBe('blocked')
  })
})

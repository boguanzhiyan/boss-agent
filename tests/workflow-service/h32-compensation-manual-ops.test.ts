/**
 * H3-2 提交 3（冻结设计 §6.4/§6.5、P23/P28/P33/P35）：补偿人工操作。
 *
 * 五条约束逐条落测：
 *   1. 确认：权限 workflow:compensate + 租户隔离 + 动作状态；一次确认只授权一次外呼；
 *   2. 重试：只接受 failed_no_side_effect 白名单证据；uncertain 绝不重置为 ready；
 *   3. 对账：证据 CAS 决定动作迁移，不能凭人工选择伪造成功；
 *   4. 绑定门禁：确认/重试与 Supervisor 共用同一张注册表，缺绑定不放行外呼；
 *   5. 接口安全：全部操作经服务层权限/审计链，调试入口不新增旁路认证。
 *
 * 负向场景：无权限、跨租户、重复确认、非法状态迁移、绑定撤回。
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
const BOUND = new Set([REV])

const operator: CallerContext = {
  subject: 'ops-approver', tenant: 't-huabei', dataScopes: ['HB01'],
  permissions: ['workflow:start', 'workflow:read', 'workflow:resolve', 'workflow:compensate'],
  source: 'development-config',
}
const noCompensatePerm: CallerContext = { ...operator, permissions: ['workflow:start', 'workflow:read', 'workflow:resolve'] }
const otherTenant: CallerContext = { ...operator, tenant: 't-other' }
const systemCaller: CallerContext = {
  subject: 'system-worker', tenant: 't-huabei', dataScopes: [], permissions: [], source: 'development-config',
}

const writePreset: PresetDefinition = {
  defName: 'h32-manual-write',
  defVersion: '1',
  steps: [{
    seq: 1, stepType: 'domain-tool', toolName: FWD, passInput: true,
    failurePolicy: 'compensate', compensation: { tool: REV, argumentsFromInput: true },
  }],
}

let dir: string
let storage: BossAgentStorage

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'h32-manual-'))
  storage = BossAgentStorage.open(join(dir, 'wf.db'))
  storage.runMigrations(loadMigrations(migrationsDir))
})
afterEach(() => {
  storage.close()
  rmSync(dir, { recursive: true, force: true })
})

function service(compensationTools: ReadonlySet<string> = BOUND) {
  return new WorkflowService({
    storage,
    referenceableTools: new Set([...BUILTIN_PRESETS.flatMap((p) => p.steps.map((s) => s.toolName)), FWD]),
    compensationTools,
    presets: new PresetRegistry([...BUILTIN_PRESETS, writePreset]),
  })
}

const okCaller: ExternalCaller = {
  async call() {
    return { httpStatus: 200, effect: 'succeeded', externalRef: 'PO-MANUAL-1', result: { orderNo: 'PO-MANUAL-1' } }
  },
}

/** 真实路径：创建→start→跑完写步骤→cancel 生成 cancellation 计划（动作 awaiting_confirmation）。 */
async function seedCancellationPlan(opts: { cancelBound?: boolean } = {}) {
  const svc = service()
  const c = svc.create({ defName: 'h32-manual-write' }, operator)
  svc.start(c.intentId, operator)
  const wfId = svc.repositories.intents.get(c.intentId)!.engineWorkflowId!
  const entry = new ExecutionEntry({
    storage, externalCaller: okCaller, compensationTools: BOUND,
    authorizer: { authorize: async () => ({ allowed: true }) },
  })
  await entry.advanceFor(c.intentId, systemCaller)
  // 取消时用另一个绑定集合的运行时（模拟"确认前绑定被撤回"的同一形态）
  const canceller = service(opts.cancelBound === false ? new Set() : BOUND)
  canceller.cancel(c.intentId, operator)
  const plans = new CompensationRepository(storage)
  const plan = plans.getPlanByWorkflow(wfId)!
  return { intentId: c.intentId, wfId, plan, plans, runtime: canceller }
}

/** 计划确认到 ready，并让动作进入指定后续状态（经真实执行器，不直接改库）。 */
async function driveAction(
  actionId: string,
  outcome: 'revoked' | 'failed_no_side_effect' | 'uncertain',
): Promise<void> {
  const plans = new CompensationRepository(storage)
  const caller: CompensationCaller = {
    async compensate() {
      return {
        httpStatus: outcome === 'revoked' ? 200 : outcome === 'uncertain' ? 503 : 404,
        effect: outcome === 'revoked' ? 'succeeded' : outcome === 'failed_no_side_effect' ? 'failed-no-side-effect' : 'uncertain',
        externalRef: outcome === 'revoked' ? 'REV-1' : null,
        failureCode: outcome === 'revoked' ? null : outcome === 'uncertain' ? 'timeout' : 'contract-rejected',
        result: undefined,
      }
    },
  }
  const exec = new CompensationExecutor(storage, caller, {
    plans,
    attempts: new CompensationAttemptRepository(storage),
    reconciliations: new ReconciliationRepository(storage),
    workflows: new WorkflowRepository(storage),
  })
  const r = await exec.execute(actionId, 'worker')
  expect(r.attempted).toBe(true)
}

// ════════════════════════════════════════════════════════════════════════
// 1. 计划确认
// ════════════════════════════════════════════════════════════════════════
describe('H3-2 提交 3：确认计划（P23/P28）', () => {
  it('有绑定：awaiting_confirmation → ready，写 confirmed 字段与 C 类审计；一次确认只授权一次外呼', async () => {
    const { intentId, wfId, plan, plans, runtime } = await seedCancellationPlan()
    const action = plans.listActions(plan.planId)[0]!
    expect(action.state).toBe('awaiting_confirmation')

    const r = runtime.manual.confirmCompensationPlan(intentId, plan.planId, operator, { evidence: '对账确认单据仍有效，需撤销' })
    expect(r.ready).toBe(1)
    expect(r.stillBlocked).toBe(0)
    expect(r.planStatus).toBe('compensating')
    expect(plans.getAction(action.actionId)!.state).toBe('ready')
    const after = plans.getPlan(plan.planId)!
    expect(after.confirmedBy).toBe(operator.subject)
    expect(after.confirmedAt).not.toBeNull()
    expect(runtime.repositories.audit.getEvent(`comp-plan-confirm:${plan.planId}`)!.kind)
      .toBe('COMPENSATION_PLAN_CONFIRMED')

    // 一次确认只授权一次外呼：动作领取即 dispatched，不会被重复授权
    const exec = new CompensationExecutor(storage, {
      async compensate() {
        return { httpStatus: 200, effect: 'succeeded', externalRef: 'REV-1', failureCode: null, result: undefined }
      },
    }, { plans, attempts: new CompensationAttemptRepository(storage), workflows: new WorkflowRepository(storage) })
    await exec.execute(action.actionId, 'worker')
    expect(plans.getAction(action.actionId)!.state).toBe('revoked')
    expect(new CompensationAttemptRepository(storage).listByAction(action.actionId)).toHaveLength(1)
    // 已终结后再次确认被拒（计划已确认）
    expect(() => runtime.manual.confirmCompensationPlan(intentId, plan.planId, operator, { evidence: 'x' }))
      .toThrow(/已由|not-awaiting|只有 awaiting_confirmation/)
    expect(new CompensationAttemptRepository(storage).listByAction(action.actionId)).toHaveLength(1)
    expect(runtime.repositories.engineWorkflows.getWorkflow(wfId)!.status).toBe('cancelled')
  })

  it('重复确认：第二次 409 wf-compensation-not-awaiting，且不产生第二条审计/第二次放行', async () => {
    const { intentId, plan, plans, runtime } = await seedCancellationPlan()
    runtime.manual.confirmCompensationPlan(intentId, plan.planId, operator, { evidence: 'e1' })
    const before = plans.getAction(plans.listActions(plan.planId)[0]!.actionId)!.state
    try {
      runtime.manual.confirmCompensationPlan(intentId, plan.planId, operator, { evidence: 'e2' })
      throw new Error('expected wf-compensation-not-awaiting')
    } catch (e) {
      expect((e as { code?: string }).code).toBe('wf-compensation-not-awaiting')
    }
    expect(plans.getAction(plans.listActions(plan.planId)[0]!.actionId)!.state).toBe(before)
    const events = runtime.repositories.audit.listByIntent(intentId)
      .filter((e) => e.kind === 'COMPENSATION_PLAN_CONFIRMED')
    expect(events).toHaveLength(1)
  })

  it('无 workflow:compensate 权限 → 403 wf-permission-denied，零状态变化', async () => {
    const { intentId, plan, plans, runtime } = await seedCancellationPlan()
    try {
      runtime.manual.confirmCompensationPlan(intentId, plan.planId, noCompensatePerm, { evidence: 'e' })
      throw new Error('expected wf-permission-denied')
    } catch (e) {
      expect((e as { code?: string }).code).toBe('wf-permission-denied')
    }
    expect(plans.getAction(plans.listActions(plan.planId)[0]!.actionId)!.state).toBe('awaiting_confirmation')
    expect(plans.getPlan(plan.planId)!.confirmedBy).toBeNull()
  })

  it('跨租户 → 404 wf-not-found（与不存在同形，不泄露存在性），零状态变化', async () => {
    const { intentId, plan, plans, runtime } = await seedCancellationPlan()
    try {
      runtime.manual.confirmCompensationPlan(intentId, plan.planId, otherTenant, { evidence: 'e' })
      throw new Error('expected wf-not-found')
    } catch (e) {
      expect((e as { code?: string }).code).toBe('wf-not-found')
    }
    expect(plans.getPlan(plan.planId)!.confirmedBy).toBeNull()
  })

  it('计划不属于该意图 → wf-compensation-plan-not-found（不跨实例误操作）', async () => {
    const a = await seedCancellationPlan()
    const svc = service()
    const c2 = svc.create({ defName: 'h32-manual-write' }, operator)
    svc.start(c2.intentId, operator)
    try {
      a.runtime.manual.confirmCompensationPlan(c2.intentId, a.plan.planId, operator, { evidence: 'e' })
      throw new Error('expected wf-compensation-plan-not-found')
    } catch (e) {
      expect((e as { code?: string }).code).toBe('wf-compensation-plan-not-found')
    }
    expect(a.plans.getPlan(a.plan.planId)!.confirmedBy).toBeNull()
  })

  it('P28 绑定撤回：确认不放行 missing-binding 动作，开 compensation-unbound 缺口，外部零外呼', async () => {
    const { intentId, wfId, plan, plans } = await seedCancellationPlan({ cancelBound: false })
    const action = plans.listActions(plan.planId)[0]!
    expect(action.state).toBe('blocked')
    expect(action.blockedReason).toBe('missing-binding')

    // 即便用"有绑定"的运行时确认，已 blocked 的动作也不会被确认放行
    const runtime = service(BOUND)
    const r = runtime.manual.confirmCompensationPlan(intentId, plan.planId, operator, { evidence: '尝试确认' })
    expect(r.ready).toBe(0)
    expect(r.stillBlocked).toBe(1)
    expect(plans.getAction(action.actionId)!.state).toBe('blocked')
    expect(plans.getAction(action.actionId)!.blockedReason).toBe('missing-binding')
    expect(runtime.repositories.engineWorkflows.getWorkflow(wfId)!.status).toBe('blocked')
    const gaps = runtime.repositories.audit.listGapsByIntent(intentId)
      .filter((g) => g.reason === 'compensation-unbound')
    expect(gaps).toHaveLength(1)

    // 正式 Worker/恢复器同样零外呼
    let calls = 0
    const sup = new CompensationSupervisor({
      storage, caller: { async compensate() { calls++; return { httpStatus: 200, effect: 'succeeded', externalRef: 'x', failureCode: null, result: undefined } } },
      compensationTools: new Set(), owner: 'w',
    })
    await sup.runPass()
    await new CompensationRecoveryService(storage, null).recoverAll()
    expect(calls).toBe(0)
    expect(plans.getAction(action.actionId)!.state).toBe('blocked')
  })

  it('确认时的绑定门禁：awaiting 动作但注册表为空 → 置 blocked(missing-binding) + gap，不放行', async () => {
    // 计划在"有绑定"时生成（awaiting_confirmation），确认时运行时绑定表为空
    const { intentId, wfId, plan, plans } = await seedCancellationPlan()
    const action = plans.listActions(plan.planId)[0]!
    expect(action.state).toBe('awaiting_confirmation')

    const unboundRuntime = service(new Set())
    const r = unboundRuntime.manual.confirmCompensationPlan(intentId, plan.planId, operator, { evidence: '绑定已撤回' })
    expect(r.ready).toBe(0)
    expect(r.unboundActionIds).toEqual([action.actionId])
    expect(plans.getAction(action.actionId)!.state).toBe('blocked')
    expect(plans.getAction(action.actionId)!.blockedReason).toBe('missing-binding')
    expect(unboundRuntime.repositories.audit.listGapsByIntent(intentId)
      .filter((g) => g.reason === 'compensation-unbound')).toHaveLength(1)
    // 计划已确认但无动作可执行 → 实例 blocked，不会静默全绿
    expect(unboundRuntime.repositories.engineWorkflows.getWorkflow(wfId)!.status).toBe('blocked')
  })

  it('混合计划（§10.3）：只放行有绑定动作，missing-binding 成员确认后仍 blocked', async () => {
    // 两步写：step1 逆向工具已绑定，step2 的逆向工具未绑定 → 同一计划里
    // 一个 awaiting_confirmation、一个 blocked(missing-binding)，计划派生 blocked。
    const REV2 = 'boss_agent_revoke_purchase_order_v2'
    const mixed: PresetDefinition = {
      defName: 'h32-manual-mixed',
      defVersion: '1',
      steps: [
        {
          seq: 1, stepType: 'domain-tool', toolName: FWD, passInput: true,
          failurePolicy: 'compensate', compensation: { tool: REV, argumentsFromInput: true },
        },
        {
          seq: 2, stepType: 'domain-tool', toolName: FWD, passInput: true, dependsOnSeq: [1],
          failurePolicy: 'compensate', compensation: { tool: REV2, argumentsFromInput: true },
        },
      ],
    }
    const svc = new WorkflowService({
      storage,
      referenceableTools: new Set([...BUILTIN_PRESETS.flatMap((p) => p.steps.map((s) => s.toolName)), FWD]),
      compensationTools: new Set([REV, REV2]),
      presets: new PresetRegistry([...BUILTIN_PRESETS, mixed]),
    })
    const c = svc.create({ defName: 'h32-manual-mixed' }, operator)
    svc.start(c.intentId, operator)
    const wfId = svc.repositories.intents.get(c.intentId)!.engineWorkflowId!
    const entry = new ExecutionEntry({
      storage, externalCaller: okCaller, compensationTools: new Set([REV, REV2]),
      authorizer: { authorize: async () => ({ allowed: true }) },
    })
    // 依赖链两跳：每 tick 只推进一轮，需两次才能让 seq2 也产生已生效副作用
    await entry.advanceFor(c.intentId, systemCaller)
    await entry.advanceFor(c.intentId, systemCaller)
    // 取消时 REV2 绑定被撤回（生产形态：只有部分逆向契约可用）
    const runtime = service(new Set([REV]))
    runtime.cancel(c.intentId, operator)

    const plans = new CompensationRepository(storage)
    const plan = plans.getPlanByWorkflow(wfId)!
    const actions = plans.listActions(plan.planId)
    expect(actions.map((a) => a.state).sort()).toEqual(['awaiting_confirmation', 'blocked'])
    expect(plan.status).toBe('blocked')

    const r = runtime.manual.confirmCompensationPlan(c.intentId, plan.planId, operator, { evidence: '混合计划确认' })
    expect(r.ready).toBe(1)
    expect(r.stillBlocked).toBe(1)
    const after = plans.listActions(plan.planId)
    expect(after.find((a) => a.reverseTool === REV)!.state).toBe('ready')
    expect(after.find((a) => a.reverseTool === REV2)!.state).toBe('blocked')
    expect(after.find((a) => a.reverseTool === REV2)!.blockedReason).toBe('missing-binding')
    // 外部零调用：确认本身不外呼
    expect(new CompensationAttemptRepository(storage).listRecoverable()).toHaveLength(0)
  })

  it('证据必填：空 evidence → 400 wf-arguments-invalid', async () => {
    const { intentId, plan, runtime } = await seedCancellationPlan()
    try {
      runtime.manual.confirmCompensationPlan(intentId, plan.planId, operator, { evidence: '   ' })
      throw new Error('expected wf-arguments-invalid')
    } catch (e) {
      expect((e as { code?: string }).code).toBe('wf-arguments-invalid')
    }
  })
})

// ════════════════════════════════════════════════════════════════════════
// 2. 人工重试
// ════════════════════════════════════════════════════════════════════════
describe('H3-2 提交 3：人工重试（D9 边界）', () => {
  async function readyAction() {
    const seeded = await seedCancellationPlan()
    seeded.runtime.manual.confirmCompensationPlan(seeded.intentId, seeded.plan.planId, operator, { evidence: 'e' })
    const action = seeded.plans.listActions(seeded.plan.planId)[0]!
    expect(action.state).toBe('ready')
    return { ...seeded, action }
  }

  it('failed_no_side_effect + 白名单证据 + 未超限 → ready（不外呼，审计留痕）', async () => {
    const { intentId, action, plans, runtime } = await readyAction()
    await driveAction(action.actionId, 'failed_no_side_effect')
    expect(plans.getAction(action.actionId)!.state).toBe('failed_no_side_effect')
    expect(plans.getAction(action.actionId)!.attemptCount).toBe(1)

    const r = runtime.manual.retryCompensationAction(intentId, action.actionId, operator, '契约返回 404，确认无副作用')
    expect(r.state).toBe('ready')
    expect(plans.getAction(action.actionId)!.state).toBe('ready')
    // 重试本身不外呼：补偿 attempt 仍是 1 条
    expect(new CompensationAttemptRepository(storage).listByAction(action.actionId)).toHaveLength(1)
    expect(runtime.repositories.audit.getEvent(`comp-action-retry:${action.actionId}:2`)!.kind)
      .toBe('COMPENSATION_ACTION_RETRIED')
  })

  it('uncertain 绝不重置为 ready（必须走对账证据决议）', async () => {
    const { intentId, action, plans, runtime } = await readyAction()
    await driveAction(action.actionId, 'uncertain')
    expect(plans.getAction(action.actionId)!.state).toBe('uncertain')
    try {
      runtime.manual.retryCompensationAction(intentId, action.actionId, operator, '重试')
      throw new Error('expected wf-compensation-action-blocked')
    } catch (e) {
      expect((e as { code?: string }).code).toBe('wf-compensation-action-blocked')
      expect((e as Error).message).toMatch(/uncertain/)
    }
    expect(plans.getAction(action.actionId)!.state).toBe('uncertain')
  })

  it('非法状态迁移：revoked / ready / awaiting 动作一律 409，状态不变', async () => {
    const { intentId, action, plans, runtime } = await readyAction()
    // ready 状态重试 → 409
    try {
      runtime.manual.retryCompensationAction(intentId, action.actionId, operator, undefined)
      throw new Error('expected conflict')
    } catch (e) {
      expect((e as { code?: string }).code).toBe('wf-step-state-conflict')
    }
    // revoked 后重试 → 409（成功终态不可逆）
    await driveAction(action.actionId, 'revoked')
    expect(plans.getAction(action.actionId)!.state).toBe('revoked')
    try {
      runtime.manual.retryCompensationAction(intentId, action.actionId, operator, undefined)
      throw new Error('expected conflict')
    } catch (e) {
      expect((e as { code?: string }).code).toBe('wf-step-state-conflict')
    }
    expect(plans.getAction(action.actionId)!.state).toBe('revoked')
  })

  it('绑定撤回：注册表无该工具 → wf-compensation-unbound，状态不变（人工重试不得绕过门禁）', async () => {
    const { intentId, action, plans } = await readyAction()
    await driveAction(action.actionId, 'failed_no_side_effect')
    const unboundRuntime = service(new Set())
    try {
      unboundRuntime.manual.retryCompensationAction(intentId, action.actionId, operator, '重试')
      throw new Error('expected wf-compensation-unbound')
    } catch (e) {
      expect((e as { code?: string }).code).toBe('wf-compensation-unbound')
    }
    expect(plans.getAction(action.actionId)!.state).toBe('failed_no_side_effect')
  })

  it('无权限 / 跨租户：403 与 404，状态不变', async () => {
    const { intentId, action, plans, runtime } = await readyAction()
    await driveAction(action.actionId, 'failed_no_side_effect')
    try {
      runtime.manual.retryCompensationAction(intentId, action.actionId, noCompensatePerm, undefined)
      throw new Error('expected 403')
    } catch (e) {
      expect((e as { code?: string }).code).toBe('wf-permission-denied')
    }
    try {
      runtime.manual.retryCompensationAction(intentId, action.actionId, otherTenant, undefined)
      throw new Error('expected 404')
    } catch (e) {
      expect((e as { code?: string }).code).toBe('wf-not-found')
    }
    expect(plans.getAction(action.actionId)!.state).toBe('failed_no_side_effect')
  })

  it('重试穷尽：attempt_count 达上限 → wf-compensation-action-blocked（指向计划级决议）', async () => {
    const { intentId, action, plans, runtime } = await readyAction()
    // 经真实执行器跑满 3 次无副作用失败
    for (let i = 0; i < 3; i++) {
      await driveAction(action.actionId, 'failed_no_side_effect')
      if (i < 2) {
        expect(plans.getAction(action.actionId)!.state).toBe('failed_no_side_effect')
        runtime.manual.retryCompensationAction(intentId, action.actionId, operator, `第 ${i + 1} 次`)
      }
    }
    const after = plans.getAction(action.actionId)!
    expect(after.attemptCount).toBe(3)
    expect(after.state).toBe('failed_no_side_effect')
    try {
      runtime.manual.retryCompensationAction(intentId, action.actionId, operator, '第 4 次')
      throw new Error('expected wf-compensation-action-blocked')
    } catch (e) {
      expect((e as { code?: string }).code).toBe('wf-compensation-action-blocked')
      expect((e as Error).message).toMatch(/用尽/)
    }
  })
})

// ════════════════════════════════════════════════════════════════════════
// 3. 补偿对账决议（证据决定状态，不接受人工伪造成功）
// ════════════════════════════════════════════════════════════════════════
describe('H3-2 提交 3：补偿对账决议（P33）', () => {
  async function uncertainAction() {
    const seeded = await seedCancellationPlan()
    seeded.runtime.manual.confirmCompensationPlan(seeded.intentId, seeded.plan.planId, operator, { evidence: 'e' })
    const action = seeded.plans.listActions(seeded.plan.planId)[0]!
    await driveAction(action.actionId, 'uncertain')
    const open = seeded.runtime.repositories.reconciliations.listOpen()
    expect(open).toHaveLength(1)
    return { ...seeded, action, reconId: open[0]!.reconciliationId }
  }

  it('confirmed_succeeded → 动作 revoked；证据写补偿 attempt；计划与实例重算', async () => {
    const { intentId, wfId, action, reconId, plans, runtime } = await uncertainAction()
    const r = runtime.manual.resolveCompensationReconciliation(intentId, reconId, operator, {
      resolution: 'confirmed_succeeded',
      evidence: 'ERP 单据状态 CANCELLED（回执号 REV-9）',
      externalRef: 'REV-9',
    })
    expect(r.actionState).toBe('revoked')
    expect(plans.getAction(action.actionId)!.state).toBe('revoked')
    expect(runtime.repositories.reconciliations.listOpen()).toHaveLength(0)
    const attempt = new CompensationAttemptRepository(storage).listByAction(action.actionId).at(-1)!
    expect(attempt.dispatchState).toBe('confirmed_succeeded')
    expect(attempt.externalRef).toBe('REV-9')
    // 取消源全撤销 → 实例 cancelled
    expect(runtime.repositories.engineWorkflows.getWorkflow(wfId)!.status).toBe('cancelled')
  })

  it('confirmed_failed + no-side-effect → 动作 failed_no_side_effect；缺 attestation 即 400', async () => {
    const { intentId, action, reconId, plans, runtime } = await uncertainAction()
    try {
      runtime.manual.resolveCompensationReconciliation(intentId, reconId, operator, {
        resolution: 'confirmed_failed', evidence: '契约 404',
      })
      throw new Error('expected wf-arguments-invalid')
    } catch (e) {
      expect((e as { code?: string }).code).toBe('wf-arguments-invalid')
    }
    expect(plans.getAction(action.actionId)!.state).toBe('uncertain')
    expect(runtime.repositories.reconciliations.listOpen()).toHaveLength(1)

    const r = runtime.manual.resolveCompensationReconciliation(intentId, reconId, operator, {
      resolution: 'confirmed_failed', evidence: '契约 404：单据不存在', sideEffectAttestation: 'no-side-effect',
    })
    expect(r.actionState).toBe('failed_no_side_effect')
    const attempt = new CompensationAttemptRepository(storage).listByAction(action.actionId).at(-1)!
    // 命名空间码决定重试安全（不靠状态名）
    expect(attempt.failureCode).toBe('manual-compensation-resolve:confirmed_failed_no_side_effect')
  })

  it('非法：对账行指向正向尝试 → 409（不跨链改判）', async () => {
    // 正向 uncertain + open 对账（H3-1 形态）
    const svc = service()
    const c = svc.create({ defName: 'h32-manual-write' }, operator)
    svc.start(c.intentId, operator)
    const entry = new ExecutionEntry({
      storage,
      externalCaller: { async call() { return { httpStatus: 503, effect: 'uncertain', failureCode: 'upstream-5xx' } } },
      compensationTools: BOUND,
      authorizer: { authorize: async () => ({ allowed: true }) },
    })
    await entry.advanceFor(c.intentId, systemCaller)
    const open = svc.repositories.reconciliations.listOpen()
    expect(open).toHaveLength(1)
    try {
      svc.manual.resolveCompensationReconciliation(c.intentId, open[0]!.reconciliationId, operator, {
        resolution: 'confirmed_succeeded', evidence: 'x',
      })
      throw new Error('expected wf-step-state-conflict')
    } catch (e) {
      expect((e as { code?: string }).code).toBe('wf-step-state-conflict')
      expect((e as Error).message).toMatch(/正向尝试/)
    }
    // 统一入口按 callId 路由：同一 rid 走正向 resolve 成功
    const r = svc.manual.resolveCompensationOrForward(c.intentId, open[0]!.reconciliationId, operator, {
      resolution: 'confirmed_succeeded', evidence: 'ERP 查询确认已生效',
    })
    expect('stepStatus' in r && r.stepStatus).toBe('completed')
  })

  it('重复决议 → 409（对账行已 resolved）', async () => {
    const { intentId, reconId, runtime } = await uncertainAction()
    runtime.manual.resolveCompensationReconciliation(intentId, reconId, operator, {
      resolution: 'compensated', evidence: '外部已撤销，仅回执丢失',
    })
    try {
      runtime.manual.resolveCompensationReconciliation(intentId, reconId, operator, {
        resolution: 'compensated', evidence: '再来一次',
      })
      throw new Error('expected wf-step-state-conflict')
    } catch (e) {
      expect((e as { code?: string }).code).toBe('wf-step-state-conflict')
    }
  })
})

// ════════════════════════════════════════════════════════════════════════
// 4. 计划级 dismiss（"显式不撤销"唯一出口）
// ════════════════════════════════════════════════════════════════════════
describe('H3-2 提交 3：计划级 dismiss（§4.5-2 步骤 6）', () => {
  it('uncertain 动作可决议为 skipped，计划 revoked，实例收敛 cancelled（取消源）', async () => {
    const seeded = await seedCancellationPlan()
    seeded.runtime.manual.confirmCompensationPlan(seeded.intentId, seeded.plan.planId, operator, { evidence: 'e' })
    const action = seeded.plans.listActions(seeded.plan.planId)[0]!
    await driveAction(action.actionId, 'uncertain')

    const r = seeded.runtime.manual.dismissCompensationPlan(seeded.intentId, seeded.plan.planId, operator, {
      resolution: 'confirmed_failed',
      evidence: '对账确认外部单据从未生效，无需撤销',
      sideEffectAttestation: 'no-side-effect',
    })
    expect(r.skippedActions).toBe(1)
    expect(r.planStatus).toBe('revoked')
    expect(seeded.plans.getAction(action.actionId)!.state).toBe('skipped')
    expect(seeded.runtime.repositories.engineWorkflows.getWorkflow(seeded.wfId)!.status).toBe('cancelled')
    expect(seeded.runtime.repositories.audit.getEvent(`comp-plan-dismiss:${seeded.plan.planId}`)!.kind)
      .toBe('COMPENSATION_PLAN_DISMISSED')
  })

  it('非法：ready 动作（仍可执行）不能被 dismiss 关闭', async () => {
    const seeded = await seedCancellationPlan()
    seeded.runtime.manual.confirmCompensationPlan(seeded.intentId, seeded.plan.planId, operator, { evidence: 'e' })
    try {
      seeded.runtime.manual.dismissCompensationPlan(seeded.intentId, seeded.plan.planId, operator, {
        resolution: 'confirmed_failed', evidence: '不想撤销了', sideEffectAttestation: 'no-side-effect',
      })
      throw new Error('expected wf-compensation-not-awaiting')
    } catch (e) {
      expect((e as { code?: string }).code).toBe('wf-compensation-not-awaiting')
    }
    expect(seeded.plans.listActions(seeded.plan.planId)[0]!.state).toBe('ready')
  })

  it('非法：缺 no-side-effect attestation → 400；无权限 → 403', async () => {
    const seeded = await seedCancellationPlan({ cancelBound: false })
    try {
      seeded.runtime.manual.dismissCompensationPlan(seeded.intentId, seeded.plan.planId, operator, {
        resolution: 'confirmed_failed', evidence: 'e',
      })
      throw new Error('expected wf-arguments-invalid')
    } catch (e) {
      expect((e as { code?: string }).code).toBe('wf-arguments-invalid')
    }
    try {
      seeded.runtime.manual.dismissCompensationPlan(seeded.intentId, seeded.plan.planId, noCompensatePerm, {
        resolution: 'confirmed_failed', evidence: 'e', sideEffectAttestation: 'no-side-effect',
      })
      throw new Error('expected wf-permission-denied')
    } catch (e) {
      expect((e as { code?: string }).code).toBe('wf-permission-denied')
    }
    expect(seeded.plans.getAction(seeded.plans.listActions(seeded.plan.planId)[0]!.actionId)!.state).toBe('blocked')
  })
})

// ════════════════════════════════════════════════════════════════════════
// 5. 调试生成入口（正式 API 不提供）
// ════════════════════════════════════════════════════════════════════════
describe('H3-2 提交 3：调试生成入口', () => {
  it('手动生成幂等：第二次不新建计划、不重复动作', async () => {
    const svc = service()
    const c = svc.create({ defName: 'h32-manual-write' }, operator)
    svc.start(c.intentId, operator)
    const entry = new ExecutionEntry({
      storage, externalCaller: okCaller, compensationTools: BOUND,
      authorizer: { authorize: async () => ({ allowed: true }) },
    })
    await entry.advanceFor(c.intentId, systemCaller)

    const first = svc.manual.generateCompensationPlan(c.intentId, operator)
    expect(first.created).toBe(true)
    expect(first.trigger).toBe('manual')
    expect(first.awaiting).toBe(1)
    const second = svc.manual.generateCompensationPlan(c.intentId, operator)
    expect(second.created).toBe(false)
    expect(second.planId).toBe(first.planId)
    expect(second.actionsAdded).toBe(0)
    const actions = new CompensationRepository(storage).listActions(first.planId)
    expect(actions).toHaveLength(1)
  })

  it('无合格副作用 → wf-compensation-not-awaiting；无权限 → 403', async () => {
    const svc = service()
    const c = svc.create({ defName: 'h32-manual-write' }, operator)
    svc.start(c.intentId, operator)
    try {
      svc.manual.generateCompensationPlan(c.intentId, operator)
      throw new Error('expected wf-compensation-not-awaiting')
    } catch (e) {
      expect((e as { code?: string }).code).toBe('wf-compensation-not-awaiting')
    }
    try {
      svc.manual.generateCompensationPlan(c.intentId, noCompensatePerm)
      throw new Error('expected wf-permission-denied')
    } catch (e) {
      expect((e as { code?: string }).code).toBe('wf-permission-denied')
    }
  })
})

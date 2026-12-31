/**
 * H3-2 提交 1（冻结设计 §4/§5.4/P22/P27/P37）：补偿声明物化、计划生成器、
 * 取消-补偿门与实例状态派生。全部真实 BossAgentStorage；不含执行器/外呼。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { BossAgentStorage } from '@boss-agent/storage'
import { loadMigrations } from '@boss-agent/storage/migrations'
import {
  AttemptRepository,
  CompensationRepository,
  WorkflowRecoveryService,
  WorkflowRepository,
  ReconciliationRepository,
  StepExecutor,
  WorkflowScheduler,
  type CompensationDeclaration,
  type ExternalCaller,
  type LookupResult,
  type StepAuthorizer,
} from '@boss-agent/workflow'
import { CompensationPlanService } from '@boss-agent/workflow-service'

const migrationsDir = fileURLToPath(new URL('../../storage/migrations/', import.meta.url))
const allowAll: StepAuthorizer = { authorize: async () => ({ allowed: true }) }
const okCaller: ExternalCaller = {
  async call(i) {
    return { httpStatus: 200, effect: 'succeeded', externalRef: `PO-${i.callId.slice(-6)}`, result: { ok: true } }
  },
}

interface EngineHarness {
  dir: string
  storage: BossAgentStorage
  workflows: WorkflowRepository
  attempts: AttemptRepository
  recon: ReconciliationRepository
  executor: StepExecutor
  scheduler: WorkflowScheduler
}

function openEngine(): EngineHarness {
  const dir = mkdtempSync(join(tmpdir(), 'h32-plan-'))
  const storage = BossAgentStorage.open(join(dir, 'wf.db'))
  storage.runMigrations(loadMigrations(migrationsDir))
  const workflows = new WorkflowRepository(storage)
  const attempts = new AttemptRepository(storage)
  const recon = new ReconciliationRepository(storage)
  const executor = new StepExecutor(workflows, attempts, okCaller, { storage, repo: recon, externalSystem: 'erp' })
  const scheduler = new WorkflowScheduler(workflows, attempts, recon, { storage, externalCaller: okCaller })
  return { dir, storage, workflows, attempts, recon, executor, scheduler }
}

const REVERSE_TOOL = 'boss_agent_revoke_purchase_order'
const COMP: CompensationDeclaration = { tool: REVERSE_TOOL }

/** 建一个含 N 个 domain-tool 步骤的工作流（默认带补偿声明）。 */
function seedWorkflow(h: EngineHarness, opts: { steps?: number; compensate?: boolean[] } = {}) {
  const now = new Date()
  const w = h.workflows.createWorkflow({ workflowDef: 'd', defVersion: 'v1', subject: 'u', tenant: 't' })
  const n = opts.steps ?? 2
  const steps = []
  for (let i = 1; i <= n; i++) {
    const declare = opts.compensate?.[i - 1] ?? true
    const s = h.workflows.addStep({
      workflowId: w.workflowId,
      seq: i,
      stepType: 'domain-tool',
      toolName: `boss_agent_create_po_${i}`,
      dependsOn: i === 1 ? [] : [steps[i - 2]!.stepId],
      argumentsSnapshot: JSON.stringify({ plant: 'HB01' }),
      argumentsHash: `h${i}`,
      failurePolicy: 'abort',
      compensationJson: declare ? JSON.stringify(COMP) : null,
    })
    steps.push(s)
  }
  void now
  return { workflowId: w.workflowId, steps }
}

/** 认领+外呼+落成功证据（真实执行器合并事务）。 */
async function succeedStep(h: EngineHarness, stepId: string, owner = `runner-${stepId.slice(-4)}`, now = new Date()) {
  h.workflows.markReady(stepId)
  const r = await h.executor.executeOnce(stepId, owner, {
    idempotencyKey: `k:${stepId}`,
    now,
  })
  expect(r.attempt).toBeTruthy()
  const step = h.workflows.getStep(stepId)!
  const attempt = h.attempts.listByStep(stepId).at(-1)!
  return { attempt, step }
}

async function failStep(h: EngineHarness, stepId: string, now = new Date()) {
  const failExec = new StepExecutor(
    h.workflows, h.attempts,
    { async call() { return { httpStatus: 404, effect: 'failed-no-side-effect', failureCode: 'not-found' } } },
    { storage: h.storage, repo: h.recon, externalSystem: 'erp' },
  )
  h.workflows.markReady(stepId)
  await failExec.executeOnce(stepId, 'runner-x', { idempotencyKey: `k:${stepId}`, now })
  return h.attempts.listByStep(stepId).at(-1)!
}

describe('H3-2 提交 1：补偿计划生成与取消门', () => {
  let h: EngineHarness
  beforeEach(() => { h = openEngine() })
  afterEach(() => { h.storage.close(); rmSync(h.dir, { recursive: true, force: true }) })

  it('P22 合格性：仅 confirmed_succeeded+有 ref+声明逆向 的副作用进计划', async () => {
    const bound = new Set([REVERSE_TOOL])
    const svc = new CompensationPlanService(h.storage, bound)
    const { workflowId, steps } = seedWorkflow(h, { compensate: [true, false] })
    await succeedStep(h, steps[0]!.stepId) // 步骤1 成功 + 声明
    await failStep(h, steps[1]!.stepId) // 步骤2 失败且未声明
    h.workflows.recomputeStatus(workflowId)
    const result = svc.ensureForFailure(workflowId, 'intent-x', 't', 'u')
    expect(result).not.toBeNull()
    expect(result!.actionsAdded).toBe(1)
    const plan = new CompensationRepository(h.storage).getPlanByWorkflow(workflowId)!
    const actions = new CompensationRepository(h.storage).listActions(plan.planId)
    expect(actions.map((a) => a.stepId)).toEqual([steps[0]!.stepId])
    expect(actions[0]!.state).toBe('awaiting_confirmation')
    expect(actions[0]!.reverseTool).toBe(REVERSE_TOOL)
    expect(actions[0]!.idempotencyKey).toContain('comp:')
    expect(actions[0]!.planSeq).toBe(1)
  })

  it('P37 单计划：交叠触发复用既有计划并幂等补动作；重复生成 0 新增', async () => {
    const bound = new Set([REVERSE_TOOL])
    const svc = new CompensationPlanService(h.storage, bound)
    const { workflowId, steps } = seedWorkflow(h)
    await succeedStep(h, steps[0]!.stepId)
    const r1 = svc.ensureForFailure(workflowId, 'i', 't', 'u')!
    await succeedStep(h, steps[1]!.stepId)
    const r2 = svc.ensureForFailure(workflowId, 'i', 't', 'u')!
    expect(r1.plan.planId).toBe(r2.plan.planId) // 同一计划
    expect(r2.plan.trigger).toBe('failure') // 首个来源保留
    expect(r2.actionsAdded).toBe(1) // 只补新增的第 2 个
    // 完全重复：0 新增、不抛错
    const r3 = svc.ensureForFailure(workflowId, 'i', 't', 'u')
    expect(r3!.actionsAdded).toBe(0)
    // DB 唯一约束：仍只有一个计划
    const plans = h.storage.prepare<{ c: number }>(
      'SELECT COUNT(*) AS c FROM boss_agent_workflow_compensation_plans WHERE workflow_id=?',
    ).get(workflowId)!.c
    expect(plans).toBe(1)
  })

  it('生产装配（无绑定）：动作直接 blocked(missing-binding)，计划 blocked', async () => {
    const svc = new CompensationPlanService(h.storage, new Set()) // 生产：空绑定
    const { workflowId, steps } = seedWorkflow(h)
    await succeedStep(h, steps[0]!.stepId)
    const r = svc.ensureForFailure(workflowId, 'i', 't', 'u')!
    expect(r.blocked).toBe(1)
    const action = new CompensationRepository(h.storage).listActionsByWorkflow(workflowId)[0]!
    expect(action.state).toBe('blocked')
    expect(action.blockedReason).toBe('missing-binding')
    expect(h.workflows.getWorkflow(workflowId)!.status).toBe('blocked')
  })

  it('无合格副作用（只读全成功）不产生计划；无副作用失败也不产生', async () => {
    const svc = new CompensationPlanService(h.storage, new Set([REVERSE_TOOL]))
    const { workflowId, steps } = seedWorkflow(h, { compensate: [false, false] })
    await succeedStep(h, steps[0]!.stepId)
    await succeedStep(h, steps[1]!.stepId)
    expect(svc.ensureForFailure(workflowId, 'i', 't', 'u')).toBeNull()
    expect(new CompensationRepository(h.storage).getPlanByWorkflow(workflowId)).toBeNull()
  })

  it('P27 取消门步骤2：仍有 dispatched/uncertain 正向尝试时返回 inflight，不生成、不收敛', async () => {
    const svc = new CompensationPlanService(h.storage, new Set([REVERSE_TOOL]))
    const { workflowId, steps } = seedWorkflow(h)
    await succeedStep(h, steps[0]!.stepId)
    // 步骤2 认领后保持 dispatched（外呼在途）：claim + dispatch 后不外呼
    h.workflows.markReady(steps[1]!.stepId)
    const claim2 = h.workflows.claimStep(steps[1]!.stepId, 'runner-inflight')!
    h.attempts.createAndDispatch(
      { workflowId, stepId: steps[1]!.stepId, idempotencyKey: 'k2' },
      claim2.leaseToken,
    )
    h.workflows.requestCancel(workflowId)
    expect(svc.gateCancelConvergence(workflowId)).toBe('inflight')
    expect(new CompensationRepository(h.storage).getPlanByWorkflow(workflowId)).toBeNull()
    expect(h.workflows.getWorkflow(workflowId)!.status).not.toBe('cancelled')
  })

  it('P27 取消门：无在途但有已生效写→生成计划返回 compensating，实例不 cancelled', async () => {
    const svc = new CompensationPlanService(h.storage, new Set([REVERSE_TOOL]))
    const { workflowId, steps } = seedWorkflow(h)
    await succeedStep(h, steps[0]!.stepId)
    await succeedStep(h, steps[1]!.stepId)
    h.workflows.requestCancel(workflowId)
    expect(svc.gateCancelConvergence(workflowId)).toBe('compensating')
    const plan = new CompensationRepository(h.storage).getPlanByWorkflow(workflowId)!
    expect(plan.trigger).toBe('cancellation')
    expect(h.workflows.getWorkflow(workflowId)!.status).toBe('compensating')
  })

  it('P27 只读流程取消：无补偿计划，gate=clear，同步收敛 cancelled（零行为变化）', async () => {
    const svc = new CompensationPlanService(h.storage, new Set([REVERSE_TOOL]))
    const { workflowId, steps } = seedWorkflow(h, { compensate: [false, false] })
    await succeedStep(h, steps[0]!.stepId)
    await succeedStep(h, steps[1]!.stepId)
    h.workflows.requestCancel(workflowId)
    expect(svc.gateCancelConvergence(workflowId)).toBe('clear')
    h.workflows.recomputeStatus(workflowId)
    expect(h.workflows.getWorkflow(workflowId)!.status).toBe('cancelled')
  })

  it('崩溃恢复：取消门在任意点重复执行幂等——副作用集合≡动作集合', async () => {
    const svc = new CompensationPlanService(h.storage, new Set([REVERSE_TOOL]))
    const { workflowId, steps } = seedWorkflow(h, { steps: 3 })
    await succeedStep(h, steps[0]!.stepId)
    await succeedStep(h, steps[1]!.stepId)
    await succeedStep(h, steps[2]!.stepId)
    h.workflows.requestCancel(workflowId)
    // 模拟崩溃后重启：连续重放 5 次
    for (let i = 0; i < 5; i++) {
      expect(svc.gateCancelConvergence(workflowId)).toBe('compensating')
    }
    const actions = new CompensationRepository(h.storage).listActionsByWorkflow(workflowId)
    expect(actions).toHaveLength(3)
    // 一个副作用对应恰好一个动作
    const origCallIds = new Set(actions.map((a) => a.originalAttemptCallId))
    expect(origCallIds.size).toBe(3)
    // 逆序执行所需的 plan_seq 等于正向 seq 且倒序可取
    expect(actions.map((a) => a.planSeq).sort((a, b) => b - a)).toEqual([3, 2, 1])
  })

  it('P37 并发：两个独立连接同时生成，恰好一个计划且动作不重复', async () => {
    const bound = new Set([REVERSE_TOOL])
    const { workflowId, steps } = seedWorkflow(h, { steps: 3 })
    await succeedStep(h, steps[0]!.stepId)
    await succeedStep(h, steps[1]!.stepId)
    await succeedStep(h, steps[2]!.stepId)
    h.workflows.requestCancel(workflowId)

    // 第二个连接（模拟另一进程在崩溃恢复/双 Worker 下并发生成）
    const storage2 = BossAgentStorage.open(join(h.dir, 'wf.db'))
    try {
      const svc1 = new CompensationPlanService(h.storage, bound)
      const svc2 = new CompensationPlanService(storage2, bound)
      await Promise.all([
        Promise.resolve(svc1.gateCancelConvergence(workflowId)),
        Promise.resolve(svc2.gateCancelConvergence(workflowId)),
      ])
      const plans = h.storage
        .prepare<{ c: number }>('SELECT COUNT(*) AS c FROM boss_agent_workflow_compensation_plans WHERE workflow_id=?')
        .get(workflowId)!.c
      expect(plans).toBe(1)
      const actions = new CompensationRepository(h.storage).listActionsByWorkflow(workflowId)
      expect(actions).toHaveLength(3)
      expect(new Set(actions.map((a) => a.originalAttemptCallId)).size).toBe(3)
    } finally {
      storage2.close()
    }
  })

  it('失败触发：全部动作 revoked 后实例 compensated（业务失败但副作用已清）', async () => {
    const repo = new CompensationRepository(h.storage)
    const bound = new Set([REVERSE_TOOL])
    const { workflowId, steps } = seedWorkflow(h)
    await succeedStep(h, steps[0]!.stepId)
    await failStep(h, steps[1]!.stepId) // 步骤2 失败（无补偿动作），实例基线 failed
    const svc = new CompensationPlanService(h.storage, bound)
    svc.ensureForFailure(workflowId, 'i', 't', 'u')
    expect(h.workflows.getWorkflow(workflowId)!.status).toBe('compensating')
    const plan = repo.getPlanByWorkflow(workflowId)!
    for (const act of repo.listActions(plan.planId)) {
      h.storage.prepare("UPDATE boss_agent_workflow_compensation_actions SET state='revoked' WHERE action_id=?").run(act.actionId)
    }
    h.workflows.recomputeStatus(workflowId)
    expect(h.workflows.getWorkflow(workflowId)!.status).toBe('compensated')
  })

  it('取消触发：动作未完结时不 cancelled；全部 revoked 后 gate=clear 且 cancelled', async () => {
    const repo = new CompensationRepository(h.storage)
    const bound = new Set([REVERSE_TOOL])
    const { workflowId, steps } = seedWorkflow(h)
    await succeedStep(h, steps[0]!.stepId)
    await succeedStep(h, steps[1]!.stepId)
    const svc = new CompensationPlanService(h.storage, bound)
    h.workflows.requestCancel(workflowId)
    expect(svc.gateCancelConvergence(workflowId)).toBe('compensating')
    const plan = repo.getPlanByWorkflow(workflowId)!
    const actions = repo.listActions(plan.planId)
    // 撤销一个（逆序先 seq2）：仍 compensating，不 cancelled
    h.storage.prepare("UPDATE boss_agent_workflow_compensation_actions SET state='revoked' WHERE action_id=?").run(actions[0]!.actionId)
    h.workflows.recomputeStatus(workflowId)
    expect(h.workflows.getWorkflow(workflowId)!.status).not.toBe('cancelled')
    expect(svc.gateCancelConvergence(workflowId)).toBe('compensating')
    for (const act of actions) {
      h.storage.prepare("UPDATE boss_agent_workflow_compensation_actions SET state='revoked' WHERE action_id=?").run(act.actionId)
    }
    expect(svc.gateCancelConvergence(workflowId)).toBe('clear')
    h.workflows.recomputeStatus(workflowId)
    expect(h.workflows.getWorkflow(workflowId)!.status).toBe('cancelled')
  })
})

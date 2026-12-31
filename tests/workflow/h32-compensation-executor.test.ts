/**
 * H3-2 提交 2（冻结设计 §6/§7/P24/P25/P26/P34）：补偿执行器、逆序调度、
 * 有界重试、恢复与审计推导。全部真实 BossAgentStorage；外呼用文件屏障/受控 caller。
 */
import { mkdtempSync, rmSync, existsSync, appendFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { CallerContext } from '@boss-agent/contracts'
import { BossAgentStorage } from '@boss-agent/storage'
import { loadMigrations } from '@boss-agent/storage/migrations'
import {
  AttemptRepository,
  CompensationAttemptRepository,
  CompensationExecutor,
  CompensationRepository,
  ReconciliationRepository,
  WorkflowRepository,
  StepExecutor,
  type CompensationCaller,
  type ExternalCaller,
  type LookupResult,
} from '@boss-agent/workflow'
import {
  AuditReconciler,
  deriveStepEvents,
  WorkflowService,
  BUILTIN_PRESETS,
  CompensationSupervisor,
  CompensationRecoveryService,
  RecoveryService,
  WorkflowWorker,
  WorkerLeaseRepository,
} from '@boss-agent/workflow-service'

const migrationsDir = fileURLToPath(new URL('../../storage/migrations/', import.meta.url))
const REV = 'boss_agent_revoke_purchase_order'
const BOUND = new Set([REV])

interface H {
  dir: string
  storage: BossAgentStorage
  wf: WorkflowRepository
  att: AttemptRepository
  plans: CompensationRepository
  cAtt: CompensationAttemptRepository
  recon: ReconciliationRepository
  service: WorkflowService
}

function openH(): H {
  const dir = mkdtempSync(join(tmpdir(), 'h32-exec-'))
  const storage = BossAgentStorage.open(join(dir, 'wf.db'))
  storage.runMigrations(loadMigrations(migrationsDir))
  const wf = new WorkflowRepository(storage)
  const att = new AttemptRepository(storage)
  const plans = new CompensationRepository(storage)
  const cAtt = new CompensationAttemptRepository(storage)
  const recon = new ReconciliationRepository(storage)
  const allTools = new Set(BUILTIN_PRESETS.flatMap((p) => p.steps.map((s) => s.toolName)))
  const service = new WorkflowService({ storage, referenceableTools: allTools, compensationTools: BOUND })
  return { dir, storage, wf, att, plans, cAtt, recon, service }
}

const COMP = { tool: REV, argumentsFromInput: true }

/** 建一个含 N 个写步骤（全部成功、声明补偿）的工作流并生成取消计划，动作 awaiting。 */
async function seedCancelledPlan(h: H, n = 3, bound = true): Promise<{ workflowId: string; planId: string }> {
  const w = h.wf.createWorkflow({ workflowDef: 'w@1#seed0001', defVersion: '1', subject: 'u', tenant: 't' })
  const stepIds: string[] = []
  for (let i = 1; i <= n; i++) {
    const s = h.wf.addStep({
      workflowId: w.workflowId, seq: i, stepType: 'domain-tool', toolName: `boss_agent_create_po_${i}`,
      dependsOn: stepIds.slice(), argumentsSnapshot: JSON.stringify({ plant: 'HB01' }),
      argumentsHash: `h${i}`, failurePolicy: 'abort', compensationJson: JSON.stringify(COMP),
    })
    stepIds.push(s.stepId)
    h.wf.markReady(s.stepId)
  }
  const okCaller: ExternalCaller = {
    async call(c) {
      return { httpStatus: 200, effect: 'succeeded', externalRef: `PO-${c.callId.slice(-6)}` }
    },
  }
  const exec = new StepExecutor(h.wf, h.att, okCaller, { storage: h.storage, repo: h.recon, externalSystem: 'erp' })
  for (const id of stepIds) {
    // eslint-disable-next-line no-await-in-loop
    await exec.executeOnce(id, 'runner', { idempotencyKey: `k:${id}` })
  }
  void bound
  // 直接经仓储生成计划（取消触发；bound=true→awaiting_confirmation）
  h.wf.requestCancel(w.workflowId)
  const candidates = stepIds
    .map((id) => h.wf.getStep(id)!)
    .map((step) => ({ step, attempt: h.att.listByStep(step.stepId).at(-1)! }))
  const r = h.plans.ensurePlan({
    workflowId: w.workflowId, trigger: 'cancellation', createdBy: 'system', candidates,
    bindingAvailable: () => bound,
    resolveArguments: (step) => step.inputJson ?? null,
  })!
  return { workflowId: w.workflowId, planId: r.plan.planId }
}

/** 人工确认：awaiting→ready（提交 3 的 ManualOperations 之前的结构等价路径）。 */
function confirmPlan(h: H, planId: string, now = new Date()): void {
  h.storage.transaction((tx) => {
    h.plans.confirmReadyTx(tx, planId, now)
    h.plans.confirmPlanTx(tx, planId, 'approver', now)
    h.plans.refreshPlanStatusTx(tx, planId, now)
  })
}

function mockCaller(outcome: (callId: string, n: number) => { effect: 'succeeded' | 'failed-no-side-effect' | 'uncertain'; externalRef?: string; failureCode?: string }) {
  const calls: Array<{ callId: string; idempotencyKey: string; reverseTool: string; n: number }> = []
  const caller: CompensationCaller = {
    async compensate(input) {
      const n = calls.length + 1
      calls.push({ callId: input.callId, idempotencyKey: input.idempotencyKey, reverseTool: input.reverseTool, n })
      const o = outcome(input.callId, n)
      return { httpStatus: o.effect === 'succeeded' ? 200 : o.effect === 'uncertain' ? 503 : 404, effect: o.effect, externalRef: o.externalRef ?? null, failureCode: o.failureCode ?? null, result: undefined }
    },
  }
  return { caller, calls }
}

function executor(h: H, caller: CompensationCaller) {
  return new CompensationExecutor(h.storage, caller, {
    plans: h.plans, attempts: h.cAtt, reconciliations: h.recon, workflows: h.wf,
  })
}

let h: H
beforeEach(() => { h = openH() })
afterEach(() => { h.storage.close(); rmSync(h.dir, { recursive: true, force: true }) })

describe('H3-2 提交 2：补偿执行器', () => {
  it('成功撤销：动作 revoked、补偿尝试成功、回执 ref、计划 revoked、实例 cancelled', async () => {
    const { workflowId } = await seedCancelledPlan(h)
    confirmPlan(h, h.plans.getPlanByWorkflow(workflowId)!.planId)
    const { caller, calls } = mockCaller(() => ({ effect: 'succeeded', externalRef: 'REV-1' }))
    const sup = new CompensationSupervisor({ storage: h.storage, caller, compensationTools: BOUND, owner: 'worker-1' })
    const r = await sup.runPass()
    expect(r.revoked).toHaveLength(3)
    expect(calls).toHaveLength(3)
    for (const a of h.plans.listActionsByWorkflow(workflowId)) {
      expect(a.state).toBe('revoked')
      expect(a.externalRef).toBe('REV-1')
      expect(a.attemptCount).toBe(1)
    }
    expect(h.plans.getPlanByWorkflow(workflowId)!.status).toBe('revoked')
    h.wf.recomputeStatus(workflowId)
    expect(h.wf.getWorkflow(workflowId)!.status).toBe('cancelled') // 取消源全 revoked
  })

  it('P25 在途双派发被拦截；终态迟到结果 CAS 0 行（superseded），不覆盖', async () => {
    const { workflowId, planId } = await seedCancelledPlan(h, 2)
    confirmPlan(h, planId)
    const actions = h.plans.listActions(planId)
    const target = actions[0]! // 较大 seq

    // A 正常成功撤销
    const { caller } = mockCaller(() => ({ effect: 'succeeded', externalRef: 'REV-A' }))
    await executor(h, caller).execute(target.actionId, 'A')
    const attA = h.cAtt.listByAction(target.actionId)[0]!
    expect(h.plans.getAction(target.actionId)!.state).toBe('revoked')
    expect(h.plans.getAction(target.actionId)!.externalRef).toBe('REV-A')

    // 迟到/重复结果：attempt 与动作都已终态，CAS 0 行
    const lateAttempt = h.storage.transaction((tx) =>
      h.cAtt.markEvidenceAsExecutorTx(
        tx,
        { attemptId: attA.attemptId, leaseToken: 'A-stale-token', evidence: { state: 'confirmed_succeeded', resultRef: null } },
        'REV-LATE',
        new Date(),
      ),
    )
    expect(lateAttempt.outcome).toBe('superseded')
    const lateAction = h.storage.transaction((tx) =>
      h.plans.settleTx(
        tx,
        { actionId: target.actionId, leaseToken: 'A-stale-token', state: 'revoked', externalRef: 'REV-LATE', incrementAttempt: false },
        new Date(),
      ),
    )
    expect(lateAction.outcome).toBe('superseded')
    expect(h.plans.getAction(target.actionId)!.externalRef).toBe('REV-A')

    // 在途双派发保护：另一个 ready 动作，A 已派发在途时 B 不能再建补偿 attempt
    const other = actions[1]!
    const claimed = h.plans.claimAction(other.actionId, 'A', 60_000)!
    const first = h.storage.transaction((tx) => {
      const a = h.cAtt.createAndDispatchTx(tx, { actionId: other.actionId, leaseToken: claimed.dispatchLeaseToken! })
      h.plans.markDispatchedTx(tx, other.actionId, new Date())
      return a
    })
    expect(first).not.toBeNull()
    const second = h.cAtt.createAndDispatch({ actionId: other.actionId, leaseToken: 'B-token' })
    expect(second).toBeNull()
    void workflowId
  })

  it('uncertain：动作保持 uncertain + 开补偿对账；绝不进入自动重试', async () => {
    const { workflowId, planId } = await seedCancelledPlan(h, 1)
    confirmPlan(h, planId)
    const action = h.plans.listActions(planId)[0]!
    const { caller, calls } = mockCaller(() => ({ effect: 'uncertain', failureCode: 'timeout' }))
    await executor(h, caller).execute(action.actionId, 'worker')
    expect(calls).toHaveLength(1)
    expect(h.plans.getAction(action.actionId)!.state).toBe('uncertain')
    // Supervisor 多轮：uncertain 不被重试，外部只调一次
    const sup = new CompensationSupervisor({ storage: h.storage, caller, compensationTools: BOUND, owner: 'worker' })
    for (let i = 0; i < 3; i++) await sup.runPass()
    expect(calls).toHaveLength(1)
    // 对账责任已开（external_system 带 comp: 前缀）
    const open = h.recon.listOpen().filter((r) => r.workflowId === workflowId)
    expect(open.length).toBeGreaterThan(0)
    expect(open[0]!.externalSystem).toContain('compensation:')
    h.wf.recomputeStatus(workflowId)
    expect(h.wf.getWorkflow(workflowId)!.status).toBe('blocked')
  })

  it('D9 有界重试：仅无副作用失败重试≤3，同幂等键新 callId；超限 blocked(exhausted)', async () => {
    const { workflowId, planId } = await seedCancelledPlan(h, 1)
    confirmPlan(h, planId)
    const action = h.plans.listActions(planId)[0]!
    let n = 0
    const { caller, calls } = mockCaller(() => {
      n++
      return n <= 3 ? { effect: 'failed-no-side-effect', failureCode: 'not-found' } : { effect: 'succeeded', externalRef: 'X' }
    })
    const sup = new CompensationSupervisor({ storage: h.storage, caller, compensationTools: BOUND, owner: 'worker' })
    await sup.runPass() // 第 1 次失败
    expect(h.plans.getAction(action.actionId)!.state).toBe('failed_no_side_effect')
    await sup.runPass() // rearm+第 2 次
    await sup.runPass() // 第 3 次
    // 每次 callId 不同、幂等键相同
    expect(new Set(calls.map((c) => c.idempotencyKey)).size).toBe(1)
    expect(new Set(calls.map((c) => c.callId)).size).toBe(3)
    await sup.runPass() // 第 4 轮：attempt_count 已达 3 → exhausted
    const after = h.plans.getAction(action.actionId)!
    expect(after.state).toBe('blocked')
    expect(after.blockedReason).toBe('exhausted')
    expect(calls).toHaveLength(3)
    h.wf.recomputeStatus(workflowId)
    expect(h.wf.getWorkflow(workflowId)!.status).toBe('blocked')
  })
})

describe('H3-2 提交 2：逆序调度（P24）与多进程竞争', () => {
  it('两个独立连接并发派发同一动作：恰好一次补偿 attempt、恰好一次外呼', async () => {
    const { planId } = await seedCancelledPlan(h, 1)
    confirmPlan(h, planId)
    const action = h.plans.listActions(planId)[0]!
    let httpCalls = 0
    const mkCaller = (): CompensationCaller => ({
      async compensate() {
        httpCalls++
        return { httpStatus: 200, effect: 'succeeded', externalRef: 'REV-1' } as const
      },
    })
    const storage2 = BossAgentStorage.open(join(h.dir, 'wf.db'))
    try {
      const sup1 = new CompensationSupervisor({ storage: h.storage, caller: mkCaller(), compensationTools: BOUND, owner: 'worker-1' })
      const sup2 = new CompensationSupervisor({
        storage: storage2,
        caller: mkCaller(),
        compensationTools: BOUND,
        owner: 'worker-2',
        plans: new CompensationRepository(storage2),
      })
      await Promise.all([sup1.runPass(), sup2.runPass()])
      expect(h.cAtt.listByAction(action.actionId)).toHaveLength(1)
      expect(httpCalls).toBe(1)
      expect(h.plans.getAction(action.actionId)!.state).toBe('revoked')
    } finally {
      storage2.close()
    }
  })

  it('前序（更大 seq）未 revoked 时，后续动作不可派发；严格按 seq DESC', async () => {
    const { planId } = await seedCancelledPlan(h, 3)
    confirmPlan(h, planId)
    const order: number[] = []
    const { caller } = mockCaller(() => ({ effect: 'succeeded', externalRef: 'R' }))
    // 包一层记录 plan_seq，作为 Supervisor 的 caller
    const recordingCaller: CompensationCaller = {
      async compensate(input) {
        const action = h.plans.listActions(planId).find((a) => a.actionId === input.actionId)!
        order.push(action.planSeq)
        return caller.compensate(input)
      },
    }
    const sup = new CompensationSupervisor({ storage: h.storage, caller: recordingCaller, compensationTools: BOUND, owner: 'w' })
    // 链式：一轮内严格 seq DESC（3→2→1），前序未 revoked 时后续不可见
    await sup.runPass()
    expect(order).toEqual([3, 2, 1])
    // 第二轮无新增外呼（全 revoked）
    await sup.runPass()
    expect(order).toEqual([3, 2, 1])
  })
})

describe('H3-2 提交 2：恢复（P34）', () => {
  it('认领后未派发即崩溃：租约过期、无在途尝试 → 孤儿动作回 ready', async () => {
    const { planId } = await seedCancelledPlan(h, 1)
    confirmPlan(h, planId)
    const action = h.plans.listActions(planId)[0]!
    h.plans.claimAction(action.actionId, 'dead-worker', 60_000, new Date())
    // 进程死亡：无 compensation_attempts
    const rec = new CompensationRecoveryService(h.storage, null, { plans: h.plans, attempts: h.cAtt, workflows: h.wf })
    await rec.recoverAll(new Date(Date.now() + 120_000))
    expect(h.plans.getAction(action.actionId)!.state).toBe('ready')
  })

  it('外呼后崩溃（dispatched 无回执）：lookup=null → uncertain+对账，不自动重发', async () => {
    const { workflowId, planId } = await seedCancelledPlan(h, 1)
    confirmPlan(h, planId)
    const action = h.plans.listActions(planId)[0]!
    const claimed = h.plans.claimAction(action.actionId, 'worker', 60_000)!
    h.cAtt.createAndDispatch({ actionId: action.actionId, leaseToken: claimed.dispatchLeaseToken! })
    h.storage.transaction((tx) => h.plans.markDispatchedTx(tx, action.actionId, new Date()))
    const rec = new CompensationRecoveryService(h.storage, null, { plans: h.plans, attempts: h.cAtt, workflows: h.wf, reconciliations: h.recon })
    const report = await rec.recoverAll()
    expect(report.uncertain).toContain(action.actionId)
    expect(report.blockedCombo).toContainEqual({ actionId: action.actionId, combo: 'open' })
    expect(h.plans.getAction(action.actionId)!.state).toBe('uncertain')
    expect(h.recon.listOpen().filter((r) => r.workflowId === workflowId).length).toBeGreaterThan(0)
  })

  it('lookup found-success → revoked；found-failed → failed_no_side_effect', async () => {
    const { planId } = await seedCancelledPlan(h, 2)
    confirmPlan(h, planId)
    const actions = h.plans.listActions(planId)
    async function dispatch(aId: string) {
      const c = h.plans.claimAction(aId, 'worker', 60_000)!
      h.cAtt.createAndDispatch({ actionId: aId, leaseToken: c.dispatchLeaseToken! })
      h.storage.transaction((tx) => h.plans.markDispatchedTx(tx, aId, new Date()))
    }
    await dispatch(actions[0]!.actionId) // seq 大
    await dispatch(actions[1]!.actionId)
    const lookup = {
      async lookup(q: { callId: string }): Promise<LookupResult> {
        // 第一个（先列出的 seq 大）成功，第二个无副作用
        return q.callId === h.cAtt.listByAction(actions[0]!.actionId)[0]!.callId
          ? { kind: 'found-success', externalRef: 'REV-OK' }
          : { kind: 'found-failed-no-side-effect' }
      },
    }
    const rec = new CompensationRecoveryService(h.storage, lookup, { plans: h.plans, attempts: h.cAtt, workflows: h.wf, reconciliations: h.recon })
    const report = await rec.recoverAll()
    expect(report.revoked).toContain(actions[0]!.actionId)
    expect(report.failedRetryable).toContain(actions[1]!.actionId)
    expect(h.plans.getAction(actions[0]!.actionId)!.state).toBe('revoked')
    expect(h.plans.getAction(actions[1]!.actionId)!.state).toBe('failed_no_side_effect')
  })
})

describe('H3-2 提交 2：生产隔离（P35 负向）', () => {
  it('Supervisor 无 caller 时零外呼；blocked(missing-binding) 动作永不 ready', async () => {
    const { workflowId, planId } = await seedCancelledPlan(h, 1, false) // 无绑定→生成即 blocked
    const action = h.plans.listActions(planId)[0]!
    expect(action.state).toBe('blocked')
    expect(action.blockedReason).toBe('missing-binding')
    const sup = new CompensationSupervisor({ storage: h.storage, caller: null, owner: 'worker' })
    const r = await sup.runPass()
    expect(r.revoked).toHaveLength(0)
    expect(r.retried).toHaveLength(0)
    expect(h.plans.getAction(action.actionId)!.state).toBe('blocked')
    // 即使确认也不解锁（confirmReadyTx 的 WHERE 排除 blocked）
    h.storage.transaction((tx) => h.plans.confirmReadyTx(tx, planId, new Date()))
    expect(h.plans.getAction(action.actionId)!.state).toBe('blocked')
    h.wf.recomputeStatus(workflowId)
    expect(h.wf.getWorkflow(workflowId)!.status).toBe('blocked')
  })

  it('Worker 无 compensationCaller 且持锁运行：ready 动作零补偿 attempt、零外呼', async () => {
    const recovery = new RecoveryService({
      storage: h.storage, lookup: null, reconciler: h.service.repositories.reconciler,
    })
    void new WorkerLeaseRepository(h.storage)
    const { workflowId, planId } = await seedCancelledPlan(h, 1, true)
    confirmPlan(h, planId) // 动作 ready
    const worker = new WorkflowWorker({
      storage: h.storage,
      executionEntry: { advanceFor: async () => ({ terminal: false }), setExecutionLeaseGuard: () => {} },
      recovery,
      auditReconciler: new AuditReconciler(h.storage),
      intents: h.service.repositories.intents,
      engineWorkflows: h.wf,
      systemCaller: { subject: 's', tenant: 't', dataScopes: [], permissions: [], source: 'development-config' },
      intervalMs: 5, leaseMs: 60_000,
      sleep: async () => { worker.stop() },
      // 故意不提供 compensationCaller（生产装配）
    })
    await worker.start()
    await new Promise((r) => setTimeout(r, 30))
    const action = h.plans.listActions(planId)[0]!
    expect(action.state).toBe('ready')
    expect(h.cAtt.listByAction(action.actionId)).toHaveLength(0)
    void workflowId
  })
})

describe('H3-2 提交 2：审计推导', () => {
  it('补偿派发/结果/撤销从补偿表重建 B 类事件，幂等不重复', async () => {
    const { workflowId, planId } = await seedCancelledPlan(h, 1)
    confirmPlan(h, planId)
    const { caller } = mockCaller(() => ({ effect: 'succeeded', externalRef: 'REV-1' }))
    await new CompensationSupervisor({ storage: h.storage, caller, compensationTools: BOUND, owner: 'w' }).runPass()
    const count = (kind: string) =>
      (h.storage.prepare<{ c: number }>('SELECT COUNT(*) AS c FROM boss_agent_workflow_audit_events WHERE workflow_id=? AND kind=?').get(workflowId, kind)!).c
    const ref = { intentId: 'intent-x', tenant: 't', subject: 'u' }
    deriveStepEvents(h.storage, h.service.repositories.audit, workflowId, ref, 1)
    expect(count('COMPENSATION_DISPATCHED')).toBe(1)
    expect(count('COMPENSATION_RESULT')).toBe(1)
    expect(count('COMPENSATION_REVOKED')).toBe(1)
    // 重复推导不重复插入
    deriveStepEvents(h.storage, h.service.repositories.audit, workflowId, ref, 1)
    expect(count('COMPENSATION_DISPATCHED')).toBe(1)
  })
})

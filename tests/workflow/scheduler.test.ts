import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { BossAgentStorage } from '@boss-agent/storage'
import { loadMigrations } from '@boss-agent/storage/migrations'
import {
  AttemptRepository,
  ReconciliationRepository,
  StepExecutor,
  WorkflowRepository,
  WorkflowScheduler,
  failClosedAuthorizer,
  type ExternalCaller,
  type StepAuthorizer,
  type WorkflowInstance,
  type StepInstance,
} from '@boss-agent/workflow'
import { fileURLToPath } from 'node:url'
import { executorReport } from '../helpers/evidence.js'

function openDb() {
  const dir = mkdtempSync(join(tmpdir(), 'wf-sched-'))
  const storage = BossAgentStorage.open(join(dir, 'wf.db'))
  storage.runMigrations(loadMigrations(fileURLToPath(new URL('../../storage/migrations/', import.meta.url))))
  return { dir, storage }
}

const allowAll: StepAuthorizer = { authorize: async () => ({ allowed: true }) };
function denyOnce(): StepAuthorizer {
  return { authorize: async () => ({ allowed: false, denyCode: 'revoked' }) }
}

/** 可控外部调用：按顺序返回结论并计数。 */
function scriptedCaller(script: Array<'ok' | 'fail' | 'uncert'> = []) {
  const queue = [...script]
  const state = { httpCount: 0 }
  const caller: ExternalCaller = {
    async call() {
      state.httpCount += 1
      const next = queue.shift() ?? 'ok'
      if (next === 'fail') return { httpStatus: 422, effect: 'failed-no-side-effect', failureCode: 'rejected' }
      if (next === 'uncert') return { httpStatus: 0, effect: 'uncertain', failureCode: 'timeout' }
      return { httpStatus: 200, effect: 'succeeded', externalRef: 'PO-1' }
    },
  }
  return { caller, state }
}

describe('依赖驱动调度器', () => {
  let dir: string
  let storage: BossAgentStorage
  let workflows: WorkflowRepository
  let attempts: AttemptRepository
  let recon: ReconciliationRepository

  beforeEach(() => {
    ;({ dir, storage } = openDb())
    workflows = new WorkflowRepository(storage)
    attempts = new AttemptRepository(storage)
    recon = new ReconciliationRepository(storage)
  })
  afterEach(() => {
    storage.close()
    rmSync(dir, { recursive: true, force: true })
  })

  function scheduler(caller: ExternalCaller) {
    return new WorkflowScheduler(
      workflows,
      attempts,
      recon,
      new StepExecutor(workflows, attempts, caller, {
        storage,
        repo: recon,
        externalSystem: 'test',
        dueInMs: 24 * 60 * 60 * 1000,
      }),
    )
  }

  function makeWorkflow() {
    return workflows.createWorkflow({ workflowDef: 'd', defVersion: 'v1', subject: 'u1', tenant: 't-dev' })
  }
  function addStep(wf: WorkflowInstance, seq: number, dependsOn: string[] = [], failurePolicy: 'retry' | 'abort' = 'retry') {
    // 保持 pending；由调度器按依赖 computeReady 推进（场景1需要验证 pending→ready）
    return workflows.addStep({
      workflowId: wf.workflowId, seq, stepType: 'domain-tool', toolName: 'tool',
      argumentsHash: `h${seq}`, dependsOn, failurePolicy,
    })
  }

  async function runToSettle(id: string, authorizer: StepAuthorizer = allowAll) {
    const s = scheduler(scriptedCaller([]).caller)
    for (let i = 0; i < 10; i++) {
      const r = await s.runTick(id, { runAs: 'runner', authorizer })
      if (!r.progressed || r.terminal) return r
    }
    throw new Error('workflow did not settle')
  }

  it('场景1：依赖顺序——dep 完成后下游才执行', async () => {
    const wf = makeWorkflow()
    const a = addStep(wf, 1)
    const b = addStep(wf, 2, [a.stepId])
    // b 依赖 pending 的 a：初始不应 ready
    workflows.markReady(a.stepId)
    const caller = scriptedCaller(['ok', 'ok']).caller
    const sched = scheduler(caller)

    // 第一次 tick 只执行 A（B 依赖未满足）
    const t1 = await sched.runTick(wf.workflowId, { runAs: 'runner', authorizer: allowAll })
    expect(t1.executed).toEqual([a.stepId])
    expect(workflows.getStep(b.stepId)!.status).toBe('pending')

    // 后续 tick 推进 B
    await sched.runTick(wf.workflowId, { runAs: 'runner', authorizer: allowAll })
    expect(workflows.getStep(b.stepId)!.status).toBe('completed')
  })

  it('场景2：等待/阻塞不影响独立步骤（依赖驱动）', async () => {
    const wf = makeWorkflow()
    const gate = addStep(wf, 1) // 无依赖
    const independent = addStep(wf, 2) // 也无依赖
    // 把 gate 人工置为等待审批
    storage.prepare("UPDATE boss_agent_workflow_steps SET status='waiting', wait_reason='await_approval' WHERE step_id=?").run(gate.stepId)
    const caller = scriptedCaller(['ok']).caller
    const sched = scheduler(caller)
    const r = await sched.runTick(wf.workflowId, { runAs: 'runner', authorizer: allowAll })
    // 等待步骤不阻塞无依赖的独立步骤：本 tick 执行了 independent
    expect(r.executed).toContain(independent.stepId)
    expect(workflows.getStep(gate.stepId)!.status).toBe('waiting')
    expect(workflows.getStep(independent.stepId)!.status).toBe('completed')
    // independent 完成后只剩 gate 等待，工作流派生为 waiting（而非因为 gate 一开始就整体等待）
    expect(workflows.getWorkflow(wf.workflowId)!.status).toBe('waiting')
  })

  it('场景4：confirmed_failed + 重试策略 + 授权 + 幂等键 → 新 attempt 新 callId', async () => {
    const wf = makeWorkflow()
    const a = addStep(wf, 1, [], 'retry')
    const caller = scriptedCaller(['fail', 'ok']).caller
    const sched = scheduler(caller)

    await sched.runTick(wf.workflowId, { runAs: 'runner', authorizer: allowAll }) // fail→confirmed_failed
    expect(attempts.listByStep(a.stepId)).toHaveLength(1)
    const r2 = await sched.runTick(wf.workflowId, { runAs: 'runner', authorizer: allowAll }) // 评估重试→ready→执行成功
    expect(r2.executed).toContain(a.stepId)
    const all = attempts.listByStep(a.stepId)
    expect(all).toHaveLength(2)
    expect(new Set(all.map((x) => x.callId)).size).toBe(2)
    expect(all.every((x) => x.idempotencyKey !== null)).toBe(true)
    expect(workflows.getStep(a.stepId)!.status).toBe('completed')
  })

  it('场景5：重试时授权被撤 → fail-closed，步骤 failed，无新外呼', async () => {
    const wf = makeWorkflow()
    const a = addStep(wf, 1, [], 'retry')
    const calls = scriptedCaller(['fail'])
    const sched = scheduler(calls.caller)
    await sched.runTick(wf.workflowId, { runAs: 'runner', authorizer: allowAll })
    const r2 = await sched.runTick(wf.workflowId, { runAs: 'runner', authorizer: denyOnce() })
    expect(r2.denied[0].denyCode).toBe('revoked')
    expect(workflows.getStep(a.stepId)!.status).toBe('failed')
    expect(attempts.listByStep(a.stepId)).toHaveLength(1) // 无新 attempt/外呼
  })

  it('场景6：abort 策略 → confirmed_failed 不重试，直接 failed', async () => {
    const wf = makeWorkflow()
    const a = addStep(wf, 1, [], 'abort')
    const sched = scheduler(scriptedCaller(['fail']).caller)
    await sched.runTick(wf.workflowId, { runAs: 'runner', authorizer: allowAll })
    const r = await sched.runTick(wf.workflowId, { runAs: 'runner', authorizer: allowAll })
    expect(workflows.getStep(a.stepId)!.status).toBe('failed')
    expect(attempts.listByStep(a.stepId)).toHaveLength(1)
    expect(r.denied).toHaveLength(0)
  })

  it('场景6b：abort 策略不重试时，不再做一次注定无效的重新授权', async () => {
    const wf = makeWorkflow()
    addStep(wf, 1, [], 'abort')
    const sched = scheduler(scriptedCaller(['fail']).caller)
    await sched.runTick(wf.workflowId, { runAs: 'runner', authorizer: allowAll })
    // 撤权发生在确认失败之后：abort 已足以拒绝，不应因这次授权再产生一条 deny 记录
    const r = await sched.runTick(wf.workflowId, { runAs: 'runner', authorizer: denyOnce() })
    expect(r.denied).toHaveLength(0)
  })

  it('场景6c：重试评估用解析后的真实参数授权（模板入参不误判越权）', async () => {
    const wf = makeWorkflow()
    workflows.setWorkflowInput(wf.workflowId, JSON.stringify({ plant: 'HB01' }))
    const a = workflows.addStep({
      workflowId: wf.workflowId, seq: 1, stepType: 'domain-tool', toolName: 'boss_agent_query_stock',
      argumentsHash: 'h1', failurePolicy: 'retry',
      argumentsSnapshot: JSON.stringify({ plant: '${input.plant}' }),
    })
    const seen: Array<Record<string, unknown> | null | undefined> = []
    const scopeAware: StepAuthorizer = {
      authorize: async (input) => {
        seen.push(input.resolvedArguments)
        // 与 GovernanceService 一致：工厂必须落在数据范围内；模板字符串不是合法工厂
        const plant = input.resolvedArguments?.plant
        return typeof plant === 'string' && plant === 'HB01' ? { allowed: true } : { allowed: false, denyCode: 'out-of-scope' }
      },
    }
    const sched = scheduler(scriptedCaller(['fail']).caller)
    await sched.runTick(wf.workflowId, { runAs: 'runner', authorizer: scopeAware })
    const r = await sched.runTick(wf.workflowId, { runAs: 'runner', authorizer: scopeAware })
    expect(r.denied).toHaveLength(0)
    // 每次授权（首次执行 + 重试评估 + 重试执行）都拿到解析后的值，而不是 ${input.plant}
    expect(seen).toEqual([{ plant: 'HB01' }, { plant: 'HB01' }, { plant: 'HB01' }])
    expect(workflows.getStep(a.stepId)!.status).toBe('completed')
  })

  it('场景6d：重试评估时上游输出已不可引用 → 判不可重试，且不外呼、不误记越权', async () => {
    const wf = makeWorkflow()
    const a = addStep(wf, 1, [], 'abort')
    // B 的条件依赖 A 的输出；A 已 failed，输出不再可引用
    const b = workflows.addStep({
      workflowId: wf.workflowId, seq: 2, stepType: 'domain-tool', toolName: 'boss_agent_query_open_purchase_orders',
      argumentsHash: 'h2', dependsOn: [a.stepId], failurePolicy: 'retry',
      argumentsSnapshot: JSON.stringify({ plant: '${steps.1.output.plant}' }),
      conditionExpr: 'steps.1.output.available < 50',
    })
    workflows.settleFailed(a.stepId)
    workflows.markReady(b.stepId)
    const claim = workflows.claimStep(b.stepId, 'runner')!
    const att = attempts.createAndDispatch({ workflowId: wf.workflowId, stepId: b.stepId, idempotencyKey: 'k2' }, claim.leaseToken)!
    executorReport(storage, attempts, att.attemptId, { state: 'confirmed_failed' })

    const calls = scriptedCaller([])
    let authCalls = 0
    const counting: StepAuthorizer = {
      authorize: async () => { authCalls += 1; return { allowed: true } },
    }
    const r = await scheduler(calls.caller).runTick(wf.workflowId, { runAs: 'runner', authorizer: counting })
    expect(workflows.getStep(b.stepId)!.status).toBe('failed')
    expect(attempts.listByStep(b.stepId)).toHaveLength(1) // 无新 attempt
    expect(calls.state.httpCount).toBe(0) // 无外呼
    expect(authCalls).toBe(0) // 解析不出真实参数就不做授权判定
    expect(r.failed.length + r.denied.length).toBe(0)
  })

  it('场景7：uncertain 绝不被调度器重试，工作流 blocked', async () => {
    const wf = makeWorkflow()
    const a = addStep(wf, 1, [], 'retry')
    const sched = scheduler(scriptedCaller(['uncert']).caller)
    await sched.runTick(wf.workflowId, { runAs: 'runner', authorizer: allowAll })
    const r2 = await sched.runTick(wf.workflowId, { runAs: 'runner', authorizer: allowAll })
    expect(workflows.getStep(a.stepId)!.status).toBe('blocked_uncertain')
    expect(attempts.listByStep(a.stepId)).toHaveLength(1)
    expect(workflows.getWorkflow(wf.workflowId)!.status).toBe('blocked')
    expect(r2.executed).toHaveLength(0)
  })

  it('场景8b：某步骤失败但仍有未跑的独立步骤时，工作流不提前 failed', async () => {
    const wf = makeWorkflow()
    const a = addStep(wf, 1, [], 'abort')
    const lateIndependent = addStep(wf, 2, [], 'retry')
    // 让独立步骤本轮不被选中：先把 A 排到唯一执行槽失败（两者都 ready，seq 小者先）
    const sched = scheduler(scriptedCaller(['fail', 'ok']).caller)
    await sched.runTick(wf.workflowId, { runAs: 'runner', authorizer: allowAll })
    // 第一 tick：A 的 attempt confirmed_failed（abort），步骤待下一 tick 评估收敛
    expect(attempts.listByStep(a.stepId)[0].dispatchState).toBe('confirmed_failed')
    // 第二 tick：A 收敛为 failed，但独立步骤仍可推进 → 实例不提前终止
    const r = await sched.runTick(wf.workflowId, { runAs: 'runner', authorizer: allowAll })
    expect(workflows.getStep(a.stepId)!.status).toBe('failed')
    // 同一 tick 串行完成"A 收敛失败 + 独立步骤执行"：独立步骤没有被失败短路
    expect(r.executed).toContain(lateIndependent.stepId)
    expect(workflows.getStep(lateIndependent.stepId)!.status).toBe('completed')
    // 全部结清（一失败一成功）才 failed；失败时独立步骤已先执行，而非整个流程提前停摆
    expect(workflows.getWorkflow(wf.workflowId)!.status).toBe('failed')
  })

  it('场景8b-2：失败后若独立步骤未在同 tick 执行，后续 tick 仍可推进（不提前终态）', async () => {
    const wf = makeWorkflow()
    const a = addStep(wf, 1, [], 'abort')
    const late = addStep(wf, 2, [], 'retry')
    const sched = scheduler(scriptedCaller(['fail']).caller)
    // 第一 tick：A 执行失败（attempt confirmed_failed），late 已就绪待下一 tick
    await sched.runTick(wf.workflowId, { runAs: 'runner', authorizer: allowAll })
    expect(['pending', 'ready']).toContain(workflows.getStep(late.stepId)!.status)
    expect(['running', 'waiting']).toContain(workflows.getWorkflow(wf.workflowId)!.status)
    // 关键：此时实例不是 failed，tick 也不 terminal，独立步骤仍有后续执行机会
  })

  it('场景8c：一个 blocked_uncertain + 一个可运行步骤 → blocked 且独立步骤仍执行', async () => {
    const wf = makeWorkflow()
    const blocked = addStep(wf, 1)
    const independent = addStep(wf, 2)
    // 预置 blocked 步骤
    workflows.claimStep(blocked.stepId, 'A')
    storage.prepare("UPDATE boss_agent_workflow_steps SET status='blocked_uncertain' WHERE step_id=?").run(blocked.stepId)
    const sched = scheduler(scriptedCaller(['ok']).caller)
    await sched.runTick(wf.workflowId, { runAs: 'runner', authorizer: allowAll })
    expect(workflows.getStep(independent.stepId)!.status).toBe('completed')
    expect(workflows.getWorkflow(wf.workflowId)!.status).toBe('blocked')
  })

  it('场景8：失败沿依赖链传播为 dependency-failed，独立分支继续', async () => {
    const wf = makeWorkflow()
    const a = addStep(wf, 1, [], 'abort')
    const downstream = addStep(wf, 2, [a.stepId], 'retry')
    const independent = addStep(wf, 3, [], 'retry')
    const sched = scheduler(scriptedCaller(['fail', 'ok']).caller)
    await sched.runTick(wf.workflowId, { runAs: 'runner', authorizer: allowAll }) // A fail
    await sched.runTick(wf.workflowId, { runAs: 'runner', authorizer: allowAll }) // 传播+独立
    expect(workflows.getStep(downstream.stepId)!.status).toBe('failed')
    expect(workflows.getStep(independent.stepId)!.status).toBe('completed')
    // 有独立分支仍 completed，但有关键失败 → 实例 failed（不提前在第一步 failed）
    expect(workflows.getWorkflow(wf.workflowId)!.status).toBe('failed')
  })

  it('场景9：取消——不调度新步骤；在途未结清保持 cancelling', async () => {
    const wf = makeWorkflow()
    const a = addStep(wf, 1)
    workflows.requestCancel(wf.workflowId)
    const r = await scheduler(scriptedCaller([]).caller).runTick(wf.workflowId, {
      runAs: 'runner', authorizer: allowAll,
    })
    expect(r.executed).toHaveLength(0)
    // a 是 ready，requestCancel 已关闭未派发步骤
    expect(['cancelled', 'cancelling']).toContain(workflows.getStep(a.stepId)!.status)
  })

  it('场景11：无进展 tick 幂等——不产生外呼/状态翻转', async () => {
    const wf = makeWorkflow()
    addStep(wf, 1)
    const sched = scheduler(scriptedCaller(['ok']).caller)
    await sched.runTick(wf.workflowId, { runAs: 'runner', authorizer: allowAll })
    const status1 = workflows.getWorkflow(wf.workflowId)!.status
    const r2 = await sched.runTick(wf.workflowId, { runAs: 'runner', authorizer: allowAll })
    expect(r2.progressed).toBe(false)
    expect(workflows.getWorkflow(wf.workflowId)!.status).toBe(status1)
  })

  it('failClosedAuthorizer：授权器抛异常时拒绝（不静默放行）', async () => {
    const throwing = failClosedAuthorizer(async () => {
      throw new Error('governance down')
    })
    const decision = await throwing.authorize({} as WorkflowInstance, {} as StepInstance)
    expect(decision).toEqual({ allowed: false, denyCode: 'authorizer-unavailable' })
  })

  it('runToSettle：线性两步工作流最终 succeeded', async () => {
    const wf = makeWorkflow()
    const a = addStep(wf, 1)
    addStep(wf, 2, [a.stepId])
    const final = await runToSettle(wf.workflowId)
    expect(final.status).toBe('succeeded')
  })
})

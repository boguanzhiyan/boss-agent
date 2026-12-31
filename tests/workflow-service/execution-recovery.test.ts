import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { CallerContext } from '@boss-agent/contracts'
import { BossAgentStorage } from '@boss-agent/storage'
import { loadMigrations } from '@boss-agent/storage/migrations'
import type { ExternalCaller, OutcomeLookup, StepAuthorizer } from '@boss-agent/workflow'
import {
  BUILTIN_PRESETS,
  ExecutionEntry,
  RecoveryService,
  WorkflowService,
  WorkflowServiceError,
} from '@boss-agent/workflow-service'

const caller: CallerContext = { subject: 'u1', tenant: 't1', dataScopes: [], permissions: ['workflow:start', 'workflow:read'], source: 'development-config' }

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'svc-exec-'))
  const storage = BossAgentStorage.open(join(dir, 'wf.db'))
  storage.runMigrations(loadMigrations(fileURLToPath(new URL('../../storage/migrations/', import.meta.url))))
  const allTools = new Set(BUILTIN_PRESETS.flatMap((p) => p.steps.map((s) => s.toolName)))
  const service = new WorkflowService({ storage, referenceableTools: allTools })
  return { dir, storage, service }
}

function countingCaller(): { caller: ExternalCaller; calls: string[] } {
  const calls: string[] = []
  const caller: ExternalCaller = {
    async call(input) {
      calls.push(input.callId)
      return { httpStatus: 200, effect: 'succeeded', externalRef: `ref-${input.callId.slice(-4)}` }
    },
  }
  return { caller, calls }
}

const allowAuthorizer: StepAuthorizer = { authorize: async () => ({ allowed: true }) }
const denyAuthorizer: StepAuthorizer = { authorize: async () => ({ allowed: false, denyCode: 'test-deny' }) }

function expectCode(code: string, p: Promise<unknown> | (() => unknown)) {
  const run = typeof p === 'function' ? p() : p
  return expect(run).rejects.toMatchObject({ code })
}

describe('ExecutionEntry（序列 4）', () => {
  let ctx: ReturnType<typeof setup>
  beforeEach(() => {
    ctx = setup()
  })
  afterEach(() => {
    ctx.storage.close()
    rmSync(ctx.dir, { recursive: true, force: true })
  })

  it('唯一入口推进：tick1 执行步骤1、tick2 执行步骤2，终态 succeeded；POST 计数=2', async () => {
    const { service, storage } = ctx
    const ext = countingCaller()
    const entry = new ExecutionEntry({ storage, externalCaller: ext.caller, authorizer: allowAuthorizer })
    const created = service.create({ defName: 'linear-readonly' }, caller)
    service.start(created.intentId, caller)

    const t1 = await entry.advance(created.intentId, caller)
    expect(t1.tick.executed).toHaveLength(1) // 首个 tick 即把无依赖 pending 步骤推进并执行
    expect(t1.engineStatus).toBe('running')
    const t2 = await entry.advance(created.intentId, caller)
    expect(t2.tick.executed).toHaveLength(1)
    const t3 = await entry.advance(created.intentId, caller)
    expect(t3.engineStatus).toBe('succeeded')
    expect(t3.terminal).toBe(true)
    expect(ext.calls).toHaveLength(2)

    const detail = service.get(created.intentId, caller)
    expect(detail.steps.map((s) => s.status)).toEqual(['completed', 'completed'])
  })

  it('逐步授权：deny 授权器使步骤 failed、零外呼，写 AUTHORIZATION_DECISION 与 STEP_FAILED 事件', async () => {
    const { service, storage } = ctx
    const ext = countingCaller()
    const entry = new ExecutionEntry({ storage, externalCaller: ext.caller, authorizer: denyAuthorizer })
    const created = service.create({ defName: 'linear-readonly' }, caller)
    service.start(created.intentId, caller)

    const t = await entry.advance(created.intentId, caller) // 首个 tick 即授权拒绝
    expect(t.tick.denied.map((d) => d.denyCode)).toEqual(['test-deny'])
    expect(ext.calls).toHaveLength(0)
    const events = ctx.storage
      .prepare("SELECT kind, deny_code FROM boss_agent_workflow_audit_events WHERE workflow_id=(SELECT engine_workflow_id FROM boss_agent_workflow_intents WHERE intent_id=?) ORDER BY rowid")
      .all(created.intentId) as Array<{ kind: string; deny_code: string | null }>
    expect(events.some((e) => e.kind === 'AUTHORIZATION_DECISION' && e.deny_code === 'test-deny')).toBe(true)
    expect(events.some((e) => e.kind === 'STEP_FAILED')).toBe(true)
    const detail0 = service.get(created.intentId, caller)
    expect(detail0.steps[0].status).toBe('failed')
    // 失败沿依赖传播到下游在下一 tick（既有调度器行为）
    await entry.advance(created.intentId, caller)
    const detail = service.get(created.intentId, caller)
    expect(detail.steps.map((s) => s.status)).toEqual(['failed', 'failed'])
    expect(detail.engineStatus).toBe('failed')
  })

  it('F 失败关闭：授权决策事件写失败时即使内层 allow 也拒绝，零外呼', async () => {
    const { service, storage } = ctx
    const ext = countingCaller()
    const created = service.create({ defName: 'linear-readonly' }, caller)
    service.start(created.intentId, caller)
    // 仅让 AUTHORIZATION_DECISION 写入失败（触发器注入），其余审计正常
    storage.exec(`CREATE TRIGGER inject_authz_write_fail
      BEFORE INSERT ON boss_agent_workflow_audit_events
      WHEN NEW.kind='AUTHORIZATION_DECISION'
      BEGIN SELECT RAISE(ABORT,'injected authz audit failure'); END`)
    const entry = new ExecutionEntry({ storage, externalCaller: ext.caller, authorizer: allowAuthorizer })
    const t = await entry.advance(created.intentId, caller)
    expect(t.tick.denied.map((d) => d.denyCode)).toContain('authz-audit-write-failed')
    expect(ext.calls).toHaveLength(0)
  })

  it('phase 闸：created 不能 tick；cancel_requested 不执行新步骤（走取消收敛）', async () => {
    const { service, storage } = ctx
    const ext = countingCaller()
    const entry = new ExecutionEntry({ storage, externalCaller: ext.caller, authorizer: allowAuthorizer })
    const created = service.create({ defName: 'linear-readonly' }, caller)
    await expectCode('wf-phase-invalid', entry.advance(created.intentId, caller))

    service.start(created.intentId, caller)
    service.cancel(created.intentId, caller) // 无在途 → cancelled
    await expectCode('wf-phase-invalid', entry.advance(created.intentId, caller))
    expect(ext.calls).toHaveLength(0)
  })

  it('per-intent 互斥：第一个 tick 阻塞期间第二个 tick 返回 wf-busy', async () => {
    const { service, storage } = ctx
    let release!: () => void
    const latch = new Promise<void>((r) => { release = r })
    const blocking: ExternalCaller = { async call() { await latch; return { httpStatus: 200, effect: 'succeeded' } } }
    const entry = new ExecutionEntry({ storage, externalCaller: blocking, authorizer: allowAuthorizer })
    const created = service.create({ defName: 'linear-readonly' }, caller)
    service.start(created.intentId, caller)
    // 首个 tick 即执行步骤 1 并阻塞在 caller 上
    const first = entry.advance(created.intentId, caller)
    await new Promise((r) => setTimeout(r, 20))
    await expectCode('wf-busy', entry.advance(created.intentId, caller))
    release()
    const r = await first
    expect(r.tick.executed).toHaveLength(1)
  })
})

describe('RecoveryService（序列 4）', () => {
  let ctx: ReturnType<typeof setup>
  beforeEach(() => {
    ctx = setup()
  })
  afterEach(() => {
    ctx.storage.close()
    rmSync(ctx.dir, { recursive: true, force: true })
  })

  function startedWorkflow(defName = 'linear-readonly') {
    const created = ctx.service.create({ defName }, caller)
    const started = ctx.service.start(created.intentId, caller)
    return { intentId: created.intentId, workflowId: started.engineWorkflowId! }
  }

  function dispatchFirstStep(workflowId: string) {
    const repos = ctx.service.repositories
    const step = repos.engineWorkflows.listSteps(workflowId)[0]
    repos.engineWorkflows.markReady(step.stepId)
    const claim = repos.engineWorkflows.claimStep(step.stepId, 'owner1')
    const attempt = repos.attempts.createAndDispatch({ workflowId, stepId: step.stepId, idempotencyKey: `k-${workflowId.slice(-4)}` }, claim!.leaseToken)
    return { stepId: step.stepId, callId: attempt!.callId }
  }

  function recovery(lookup: OutcomeLookup | null) {
    return new RecoveryService({
      storage: ctx.storage,
      lookup,
      reconciler: ctx.service.repositories.reconciler,
    })
  }

  it('recoverInstance 作用域受限：只恢复该意图的 attempt，其他工作流 dispatched 不动', async () => {
    const a = startedWorkflow()
    const b = startedWorkflow()
    const da = dispatchFirstStep(a.workflowId)
    dispatchFirstStep(b.workflowId)
    const lookupCalls: string[] = []
    const lookup: OutcomeLookup = { async lookup(q) { lookupCalls.push(q.callId); return { kind: 'found-success', externalRef: 'doc' } } }

    const report = await recovery(lookup).recoverInstance(a.intentId, caller)
    expect(report.engineStatus).toBe('running') // 未取消：步骤 completed，剩余 pending → running
    expect(report.phase).toBe('started')
    // a 的 attempt 被回查
    expect(lookupCalls).toEqual([da.callId])
    const aAttempt = ctx.storage.prepare('SELECT dispatch_state, external_ref FROM boss_agent_workflow_attempts WHERE workflow_id=?').get(a.workflowId) as { dispatch_state: string; external_ref: string }
    expect(aAttempt.dispatch_state).toBe('confirmed_succeeded')
    expect(aAttempt.external_ref).toBe('doc')
    // b 仍 dispatched
    const bState = ctx.storage.prepare('SELECT dispatch_state FROM boss_agent_workflow_attempts WHERE workflow_id=?').get(b.workflowId) as { dispatch_state: string }
    expect(bState.dispatch_state).toBe('dispatched')
  })

  it('recoverGlobal 单并发：两个并发调用只有一个拿到锁（wf-recover-busy）', async () => {
    startedWorkflow()
    const svc = recovery(null)
    // 直接持锁模拟另一恢复在跑
    const lease = svc.leaseRepository.acquire('global-recovery', new Date(), 30_000)
    expect(lease).not.toBeNull()
    await expectCode('wf-recover-busy', svc.recoverGlobal(caller))
    svc.leaseRepository.release(lease!)
    // 释放后可跑
    const report = await svc.recoverGlobal(caller)
    expect(report.engine.scanned).toBe(0)
  })

  it('取消收敛 found-success：在途回查成功 → 步骤 completed、实例 cancelled、保留外部事实', async () => {
    const w = startedWorkflow()
    dispatchFirstStep(w.workflowId)
    ctx.service.cancel(w.intentId, caller) // cancelling
    const lookup: OutcomeLookup = { async lookup() { return { kind: 'found-success', externalRef: 'doc-9' } } }
    const report = await recovery(lookup).recoverInstance(w.intentId, caller)
    expect(report.engineStatus).toBe('cancelled')
    expect(report.phase).toBe('cancelled') // T8 已闭环
    const step = ctx.service.repositories.engineWorkflows.listSteps(w.workflowId)[0]
    expect(step.status).toBe('completed')
  })

  it('取消收敛 G11：found-failed-no-side-effect → 步骤 cancelled、意图 cancelled', async () => {
    const w = startedWorkflow()
    dispatchFirstStep(w.workflowId)
    ctx.service.cancel(w.intentId, caller)
    const lookup: OutcomeLookup = { async lookup() { return { kind: 'found-failed-no-side-effect' } } }
    const report = await recovery(lookup).recoverInstance(w.intentId, caller)
    expect(report.engineStatus).toBe('cancelled')
    const step = ctx.service.repositories.engineWorkflows.listSteps(w.workflowId)[0]
    expect(step.status).toBe('cancelled')
    // 审计重建 cancelled-g11
    const ev = ctx.storage.prepare("SELECT event_key FROM boss_agent_workflow_audit_events WHERE event_key LIKE '%cancelled-g11'").all()
    expect(ev).toHaveLength(1)
  })

  it('取消收敛 uncertain：无查询契约 → blocked+对账，保持 cancel_requested/cancelling', async () => {
    const w = startedWorkflow()
    dispatchFirstStep(w.workflowId)
    ctx.service.cancel(w.intentId, caller)
    const report = await recovery(null).recoverInstance(w.intentId, caller)
    expect(report.engineStatus).toBe('cancelling')
    expect(report.phase).toBe('cancel_requested')
    expect(ctx.service.repositories.reconciliations.listOpen()).toHaveLength(1)
  })

  it('非取消实例的 confirmed_failed 不被恢复器置 cancelled（非取消路径不变）', async () => {
    const w = startedWorkflow()
    dispatchFirstStep(w.workflowId)
    // 不取消，回查无副作用失败 → attempt confirmed_failed，步骤仍 running（等调度器）
    const lookup: OutcomeLookup = { async lookup() { return { kind: 'found-failed-no-side-effect' } } }
    const report = await recovery(lookup).recoverInstance(w.intentId, caller)
    expect(report.engineStatus).toBe('running')
    const step = ctx.service.repositories.engineWorkflows.listSteps(w.workflowId)[0]
    expect(step.status).toBe('running')
  })
})

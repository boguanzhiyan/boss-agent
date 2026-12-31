import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { BossAgentStorage } from '@boss-agent/storage'
import { loadMigrations } from '@boss-agent/storage/migrations'
import {
  AttemptRepository,
  ReconciliationRepository,
  WorkflowRepository,
} from '@boss-agent/workflow'
import { executorReport } from '../helpers/evidence.js'

function openDb() {
  const dir = mkdtempSync(join(tmpdir(), 'wf-repo-'))
  const storage = BossAgentStorage.open(join(dir, 'wf.db'))
  storage.runMigrations(loadMigrations(new URL('../../storage/migrations/', import.meta.url).pathname))
  return { dir, storage }
}

describe('工作流 Repository（持久化层，无调度器）', () => {
  let dir: string
  let storage: BossAgentStorage
  let wf: WorkflowRepository
  let attempts: AttemptRepository
  let recon: ReconciliationRepository

  beforeEach(() => {
    ;({ dir, storage } = openDb())
    wf = new WorkflowRepository(storage)
    attempts = new AttemptRepository(storage)
    recon = new ReconciliationRepository(storage)
  })
  afterEach(() => {
    storage.close()
    rmSync(dir, { recursive: true, force: true })
  })

  function seedWorkflowWithReadyStep() {
    const w = wf.createWorkflow({ workflowDef: 'demo', defVersion: 'v1', subject: 'u1', tenant: 't-dev' })
    const step = wf.addStep({
      workflowId: w.workflowId,
      seq: 1,
      stepType: 'domain-tool',
      toolName: 'boss_agent_query_stock',
      argumentsHash: 'h1',
      failurePolicy: 'retry',
    })
    wf.markReady(step.stepId)
    return { w, step }
  }

  it('创建工作流 + 步骤，实例初始为 running', () => {
    const w = wf.createWorkflow({ workflowDef: 'd', defVersion: 'v1', subject: 'u', tenant: 't' })
    expect(w.status).toBe('running')
    const s = wf.addStep({ workflowId: w.workflowId, seq: 1, stepType: 'domain-tool', argumentsHash: 'h' })
    expect(s.status).toBe('pending')
    expect(s.dependsOn).toEqual([])
    expect(wf.listSteps(w.workflowId)).toHaveLength(1)
  })

  it('认领步骤：条件更新成功返回随机 fencing token；重复/过期外不允许', () => {
    const { step } = seedWorkflowWithReadyStep()
    const a = wf.claimStep(step.stepId, 'owner-A', new Date('2026-01-01T00:00:00Z'), 60_000)
    expect(a).not.toBeNull()
    expect(a!.leaseToken).toMatch(/^[0-9a-f-]{36}$/)

    // 不同 owner 在租约内不能抢
    const b = wf.claimStep(step.stepId, 'owner-B', new Date('2026-01-01T00:00:30Z'), 60_000)
    expect(b).toBeNull()

    // 同 owner 可重入（token 更新）
    const a2 = wf.claimStep(step.stepId, 'owner-A', new Date('2026-01-01T00:00:40Z'), 60_000)
    expect(a2).not.toBeNull()
    expect(a2!.leaseToken).not.toBe(a!.leaseToken)

    // 租约过期后他 owner 可接管
    const taken = wf.claimStep(step.stepId, 'owner-B', new Date('2026-01-01T00:02:00Z'), 60_000)
    expect(taken).not.toBeNull()
  })

  it('attempt 创建即原子派发；同一步骤存在在途 attempt 时不能再派发', () => {
    const { step } = seedWorkflowWithReadyStep()
    const claim = wf.claimStep(step.stepId, 'owner-A')!
    const att = attempts.createAndDispatch({ workflowId: step.workflowId, stepId: step.stepId, idempotencyKey: 'KEY-1' }, claim.leaseToken)
    expect(att).not.toBeNull()
    expect(att!.dispatchState).toBe('dispatched')
    expect(att!.idempotencyKey).toBe('KEY-1')
    expect(att!.callId).toMatch(/^[0-9A-Za-z_-]+$/)

    const second = attempts.createAndDispatch({ workflowId: step.workflowId, stepId: step.stepId, idempotencyKey: 'KEY-1' }, claim.leaseToken)
    expect(second).toBeNull()
  })

  it('两次并发派发只有一个成功（同事务竞争）', () => {
    const { step } = seedWorkflowWithReadyStep()
    const claim = wf.claimStep(step.stepId, 'owner-A')!
    const results = [1, 2].map(() =>
      attempts.createAndDispatch({ workflowId: step.workflowId, stepId: step.stepId, idempotencyKey: 'K' }, claim.leaseToken),
    )
    expect(results.filter(Boolean)).toHaveLength(1)
    expect(attempts.listByStep(step.stepId)).toHaveLength(1)
  })

  it('证据态更新：executor origin CAS 可标记 confirmed_*，并按 callId 取回', () => {
    const { step } = seedWorkflowWithReadyStep()
    const claim = wf.claimStep(step.stepId, 'owner-A')!
    const att = attempts.createAndDispatch({ workflowId: step.workflowId, stepId: step.stepId }, claim.leaseToken)!
    const write = executorReport(storage, attempts, att.attemptId, { state: 'confirmed_succeeded', externalRef: 'PO-9' })
    expect(write.outcome).toBe('written')
    const got = attempts.getByCallId(att.callId)
    expect(got!.dispatchState).toBe('confirmed_succeeded')
    expect(got!.externalRef).toBe('PO-9')
  })

  it('恢复扫描列出 dispatched/uncertain 尝试', () => {
    const { step } = seedWorkflowWithReadyStep()
    const claim = wf.claimStep(step.stepId, 'owner-A')!
    const att = attempts.createAndDispatch({ workflowId: step.workflowId, stepId: step.stepId }, claim.leaseToken)!
    expect(attempts.listRecoverable().map((a) => a.callId)).toContain(att.callId)
  })

  it('对账：重复 open 只保留一条；无证据不能 resolved；证据齐全可关闭（CAS）', () => {
    const { step } = seedWorkflowWithReadyStep()
    const claim = wf.claimStep(step.stepId, 'owner-A')!
    const att = attempts.createAndDispatch({ workflowId: step.workflowId, stepId: step.stepId }, claim.leaseToken)!
    const due = Date.now() + 3600_000

    const r1 = recon.open({ workflowId: step.workflowId, stepId: step.stepId, attemptCallId: att.callId, externalSystem: 'erp', owner: 'ops', dueAt: due })
    const r2 = recon.open({ workflowId: step.workflowId, stepId: step.stepId, attemptCallId: att.callId, externalSystem: 'erp', owner: 'ops', dueAt: due })
    expect(r2.reconciliationId).toBe(r1.reconciliationId)

    expect(recon.resolve(r1.reconciliationId, 'confirmed_succeeded', '  ', null)).toBe(false)
    expect(recon.resolve(r1.reconciliationId, 'made-up' as never, 'ev', null)).toBe(false)
    expect(recon.resolve(r1.reconciliationId, 'confirmed_succeeded', 'ext-doc#1', 'PO-9')).toBe(true)
    // 重复关闭
    expect(recon.resolve(r1.reconciliationId, 'confirmed_succeeded', 'ext-doc#1', 'PO-9')).toBe(false)

    const open = recon.listOpen()
    expect(open).toHaveLength(0)
  })

  it('取消：停止未派发/等待步骤，派生 cancelling/cancelled；dispatched 在途不由取消处理', () => {
    const w = wf.createWorkflow({ workflowDef: 'd', defVersion: 'v1', subject: 'u', tenant: 't' })
    const s1 = wf.addStep({ workflowId: w.workflowId, seq: 1, stepType: 'human-input', argumentsHash: 'h1' })
    wf.markReady(s1.stepId)
    // 没有 dispatched 步骤，取消后步骤 cancelled、工作流 cancelled
    const cancelled = wf.requestCancel(w.workflowId)!
    expect(cancelled.status).toBe('cancelled')
    expect(wf.getStep(s1.stepId)!.status).toBe('cancelled')
  })

  it('取消遇在途 dispatched：工作流保持 cancelling（在途待回查）', () => {
    const { w, step } = seedWorkflowWithReadyStep()
    const claim = wf.claimStep(step.stepId, 'owner-A')!
    attempts.createAndDispatch({ workflowId: w.workflowId, stepId: step.stepId }, claim.leaseToken)
    const c = wf.requestCancel(w.workflowId)!
    expect(c.status).toBe('cancelling')
  })

  it('全部步骤 completed 派生 succeeded；blocked_uncertain 派生 blocked', () => {
    const w = wf.createWorkflow({ workflowDef: 'd', defVersion: 'v1', subject: 'u', tenant: 't' })
    const s = wf.addStep({ workflowId: w.workflowId, seq: 1, stepType: 'domain-tool', argumentsHash: 'h' })
    storage.prepare("UPDATE boss_agent_workflow_steps SET status='completed' WHERE step_id=?").run(s.stepId)
    expect(wf.recomputeStatus(w.workflowId)).toBe('succeeded')

    const w2 = wf.createWorkflow({ workflowDef: 'd2', defVersion: 'v1', subject: 'u', tenant: 't' })
    const s2 = wf.addStep({ workflowId: w2.workflowId, seq: 1, stepType: 'domain-tool', argumentsHash: 'h' })
    storage.prepare("UPDATE boss_agent_workflow_steps SET status='blocked_uncertain' WHERE step_id=?").run(s2.stepId)
    expect(wf.recomputeStatus(w2.workflowId)).toBe('blocked')
  })

  it('一个步骤 waiting 但另一个 ready 时仍派生 running（依赖驱动，不整体等待）', () => {
    const w = wf.createWorkflow({ workflowDef: 'd', defVersion: 'v1', subject: 'u', tenant: 't' })
    const waiting = wf.addStep({ workflowId: w.workflowId, seq: 1, stepType: 'approval-gate', argumentsHash: 'h' })
    const runnable = wf.addStep({ workflowId: w.workflowId, seq: 2, stepType: 'domain-tool', argumentsHash: 'h2' })
    storage
      .prepare("UPDATE boss_agent_workflow_steps SET status='waiting', wait_reason='await_approval' WHERE step_id=?")
      .run(waiting.stepId)
    wf.markReady(runnable.stepId)
    expect(wf.recomputeStatus(w.workflowId)).toBe('running')
    // 全部进入等待、无可执行步骤时才 waiting
    storage.prepare("UPDATE boss_agent_workflow_steps SET status='waiting' WHERE step_id=?").run(runnable.stepId)
    expect(wf.recomputeStatus(w.workflowId)).toBe('waiting')
  })

  it('retryFailedStep：failed→ready CAS（集中审查批复通道）；非 failed 返回 null；派生状态同步', () => {
    const w = wf.createWorkflow({ workflowDef: 'd', defVersion: 'v1', subject: 'u', tenant: 't' })
    const s = wf.addStep({ workflowId: w.workflowId, seq: 1, stepType: 'domain-tool', argumentsHash: 'h' })
    storage.prepare("UPDATE boss_agent_workflow_steps SET status='failed', failure_code='upstream-5xx' WHERE step_id=?").run(s.stepId)
    expect(wf.recomputeStatus(w.workflowId)).toBe('failed')

    // happy path：failed→ready，failure_code 保留（终态原因作为历史）
    const moved = wf.retryFailedStep(s.stepId)
    expect(moved?.status).toBe('ready')
    expect(wf.getStep(s.stepId)!.failureCode).toBe('upstream-5xx')
    expect(wf.recomputeStatus(w.workflowId)).toBe('running')

    // 非 failed（ready）→ null，状态零变化
    expect(wf.retryFailedStep(s.stepId)).toBeNull()
    expect(wf.getStep(s.stepId)!.status).toBe('ready')
  })
})

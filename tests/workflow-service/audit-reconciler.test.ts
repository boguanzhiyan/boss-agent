import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { CallerContext } from '@boss-agent/contracts'
import { BossAgentStorage } from '@boss-agent/storage'
import { loadMigrations } from '@boss-agent/storage/migrations'
import { WorkflowRepository, AttemptRepository, ReconciliationRepository } from '@boss-agent/workflow'
import { executorReport } from '../helpers/evidence.js'
import {
  AuditReconciler,
  BUILTIN_PRESETS,
  ExecutionEntry,
  IntentRepository,
  WorkflowAuditRepository,
  WorkflowService,
  type ExternalCaller,
  type StepAuthorizer,
} from '@boss-agent/workflow-service'

const caller: CallerContext = { subject: 'u1', tenant: 't1', dataScopes: [], permissions: ['workflow:start', 'workflow:read'], source: 'development-config' }
const allowAuthorizer: StepAuthorizer = { authorize: async () => ({ allowed: true }) }

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'svc-recon-'))
  const storage = BossAgentStorage.open(join(dir, 'wf.db'))
  storage.runMigrations(loadMigrations(fileURLToPath(new URL('../../storage/migrations/', import.meta.url))))
  const allTools = new Set(BUILTIN_PRESETS.flatMap((p) => p.steps.map((s) => s.toolName)))
  const service = new WorkflowService({ storage, referenceableTools: allTools })
  return {
    dir,
    storage,
    service,
    reconciler: new AuditReconciler(storage),
    engineWorkflows: new WorkflowRepository(storage),
    attempts: new AttemptRepository(storage),
    reconciliations: new ReconciliationRepository(storage),
    intents: new IntentRepository(storage),
    audit: new WorkflowAuditRepository(storage),
  }
}

const okCaller: ExternalCaller = { async call() { return { httpStatus: 200, effect: 'succeeded', externalRef: 'doc' } } }

describe('AuditReconciler（序列 5）', () => {
  let ctx: ReturnType<typeof setup>
  beforeEach(() => {
    ctx = setup()
  })
  afterEach(() => {
    ctx.storage.close()
    rmSync(ctx.dir, { recursive: true, force: true })
  })

  it('实时路径后重复对账幂等：第二次不新增事件、不开缺口', async () => {
    const created = ctx.service.create({ defName: 'linear-readonly' }, caller)
    ctx.service.start(created.intentId, caller)
    const entry = new ExecutionEntry({ storage: ctx.storage, externalCaller: okCaller, authorizer: allowAuthorizer })
    await entry.advance(created.intentId, caller)
    await entry.advance(created.intentId, caller)
    await entry.advance(created.intentId, caller)

    const countEvents = () => (ctx.storage.prepare('SELECT COUNT(*) AS c FROM boss_agent_workflow_audit_events').get() as { c: number }).c
    const countGaps = () => (ctx.storage.prepare('SELECT COUNT(*) AS c FROM boss_agent_workflow_audit_gaps').get() as { c: number }).c
    const before = countEvents()
    const r1 = ctx.reconciler.reconcileAll()
    expect(countGaps()).toBe(0)
    const after1 = countEvents()
    // 实时路径已写全部 B 类事件 → 对账不重建
    expect(r1.flatMap((r) => r.reconstructedEventKeys)).toHaveLength(0)
    const r2 = ctx.reconciler.reconcileAll()
    expect(r2.flatMap((r) => r.reconstructedEventKeys)).toHaveLength(0)
    expect(countEvents()).toBe(after1)
    expect(countEvents()).toBe(before)
  })

  it('终态意图也被扫描：终态后删除步骤事件，对账重建 reconstructed=1', async () => {
    const created = ctx.service.create({ defName: 'linear-readonly' }, caller)
    ctx.service.start(created.intentId, caller)
    const entry = new ExecutionEntry({ storage: ctx.storage, externalCaller: okCaller, authorizer: allowAuthorizer })
    await entry.advance(created.intentId, caller)
    await entry.advance(created.intentId, caller)
    await entry.advance(created.intentId, caller) // succeeded（终态）

    // 故障注入：状态提交后步骤事件丢失（临时关闭 append-only 删除触发器）
    ctx.storage.exec('DROP TRIGGER boss_agent_workflow_audit_no_delete')
    ctx.storage.exec("DELETE FROM boss_agent_workflow_audit_events WHERE kind IN ('STEP_OUTCOME','ATTEMPT_RESULT','ATTEMPT_DISPATCHED')")
    ctx.storage.exec(`CREATE TRIGGER boss_agent_workflow_audit_no_delete BEFORE DELETE ON boss_agent_workflow_audit_events
      BEGIN SELECT RAISE(ABORT,'boss_agent_workflow_audit_events is append-only'); END`)

    const results = ctx.reconciler.reconcileAll()
    const mine = results.find((r) => r.intentId === created.intentId)!
    expect(mine.reconstructedEventKeys.length).toBeGreaterThan(0)
    const rows = ctx.storage
      .prepare("SELECT DISTINCT reconstructed FROM boss_agent_workflow_audit_events WHERE kind IN ('STEP_OUTCOME','ATTEMPT_RESULT','ATTEMPT_DISPATCHED')")
      .all() as Array<{ reconstructed: number }>
    expect(rows.map((r) => r.reconstructed)).toEqual([1])
    expect(mine.openedGaps).toHaveLength(0)
  })

  it('C 类 unexplained-step-terminal：failed 无 attempt、无失败依赖、无 deny 决策 → 缺口', () => {
    const created = ctx.service.create({ defName: 'linear-readonly' }, caller)
    ctx.service.start(created.intentId, caller)
    const wfId = ctx.intents.get(created.intentId)!.engineWorkflowId!
    const step = ctx.engineWorkflows.listSteps(wfId)[0]
    ctx.storage.prepare("UPDATE boss_agent_workflow_steps SET status='failed' WHERE step_id=?").run(step.stepId)

    const r = ctx.reconciler.reconcileAll().find((x) => x.intentId === created.intentId)!
    expect(r.openedGaps.map((g) => g.reason)).toContain('unexplained-step-terminal')
    // 不凭空补 STEP_FAILED 业务事件
    const n = ctx.storage.prepare("SELECT COUNT(*) AS c FROM boss_agent_workflow_audit_events WHERE kind='STEP_FAILED'").get() as { c: number }
    expect(n.c).toBe(0)
  })

  it('有 deny 决策的 failed 可重建 STEP_FAILED，不开 unexplained 缺口', async () => {
    const denyAuth: StepAuthorizer = { authorize: async () => ({ allowed: false, denyCode: 'no-perm' }) }
    const created = ctx.service.create({ defName: 'linear-readonly' }, caller)
    ctx.service.start(created.intentId, caller)
    const entry = new ExecutionEntry({ storage: ctx.storage, externalCaller: okCaller, authorizer: denyAuth })
    await entry.advance(created.intentId, caller)
    await entry.advance(created.intentId, caller) // 传播到下游
    // 删除实时 STEP_FAILED 事件，交由对账重建
    ctx.storage.exec('DROP TRIGGER boss_agent_workflow_audit_no_delete')
    ctx.storage.exec("DELETE FROM boss_agent_workflow_audit_events WHERE kind='STEP_FAILED'")
    ctx.storage.exec(`CREATE TRIGGER boss_agent_workflow_audit_no_delete BEFORE DELETE ON boss_agent_workflow_audit_events
      BEGIN SELECT RAISE(ABORT,'boss_agent_workflow_audit_events is append-only'); END`)

    const r = ctx.reconciler.reconcileAll().find((x) => x.intentId === created.intentId)!
    expect(r.openedGaps.filter((g) => g.reason === 'unexplained-step-terminal')).toHaveLength(0)
    const rebuilt = ctx.storage
      .prepare("SELECT COUNT(*) AS c FROM boss_agent_workflow_audit_events WHERE kind='STEP_FAILED' AND reconstructed=1")
      .get() as { c: number }
    expect(rebuilt.c).toBeGreaterThan(0)
  })

  it('evidence-mismatch：completed 步骤的最新 attempt 仍是 dispatched → 缺口', () => {
    const created = ctx.service.create({ defName: 'linear-readonly' }, caller)
    ctx.service.start(created.intentId, caller)
    const wfId = ctx.intents.get(created.intentId)!.engineWorkflowId!
    const step = ctx.engineWorkflows.listSteps(wfId)[0]
    ctx.engineWorkflows.markReady(step.stepId)
    const claim = ctx.engineWorkflows.claimStep(step.stepId, 'o')
    ctx.attempts.createAndDispatch({ workflowId: wfId, stepId: step.stepId, idempotencyKey: 'k' }, claim!.leaseToken)
    // 错误地把步骤标 completed 而 attempt 仍 dispatched
    ctx.engineWorkflows.settleSucceeded(step.stepId)

    const r = ctx.reconciler.reconcileAll().find((x) => x.intentId === created.intentId)!
    expect(r.openedGaps.map((g) => g.reason)).toContain('evidence-mismatch')
  })

  it('G11 三元组合法（cancelled+confirmed_failed+cancel_requested）重建事件；非三元组报 unexpected-terminal-combo', () => {
    // 合法 G11
    const a = ctx.service.create({ defName: 'linear-readonly' }, caller)
    ctx.service.start(a.intentId, caller)
    const wfA = ctx.intents.get(a.intentId)!.engineWorkflowId!
    const sA = ctx.engineWorkflows.listSteps(wfA)[0]
    ctx.engineWorkflows.markReady(sA.stepId)
    const cA = ctx.engineWorkflows.claimStep(sA.stepId, 'o')
    const attA = ctx.attempts.createAndDispatch({ workflowId: wfA, stepId: sA.stepId, idempotencyKey: 'ka' }, cA!.leaseToken)!
    executorReport(ctx.storage, ctx.attempts, attA.attemptId, { state: 'confirmed_failed' })
    ctx.engineWorkflows.requestCancel(wfA) // G11 同事务收敛为 cancelled

    const rA = ctx.reconciler.reconcileAll().find((x) => x.intentId === a.intentId)!
    expect(rA.openedGaps).toHaveLength(0)
    const g11 = ctx.storage
      .prepare("SELECT COUNT(*) AS c FROM boss_agent_workflow_audit_events WHERE event_key LIKE '%cancelled-g11'")
      .get() as { c: number }
    expect(g11.c).toBe(1)

    // 非法组合：cancelled + attempt 但未取消
    const b = ctx.service.create({ defName: 'linear-readonly' }, caller)
    ctx.service.start(b.intentId, caller)
    const wfB = ctx.intents.get(b.intentId)!.engineWorkflowId!
    const sB = ctx.engineWorkflows.listSteps(wfB)[0]
    ctx.engineWorkflows.markReady(sB.stepId)
    const cB = ctx.engineWorkflows.claimStep(sB.stepId, 'o')
    const attB = ctx.attempts.createAndDispatch({ workflowId: wfB, stepId: sB.stepId, idempotencyKey: 'kb' }, cB!.leaseToken)!
    executorReport(ctx.storage, ctx.attempts, attB.attemptId, { state: 'confirmed_succeeded' })
    ctx.engineWorkflows.settleSucceeded(sB.stepId)
    // 手工制造非 G11 的 cancelled+attempt（绕过引擎正常路径，模拟第二生产者/数据损坏）
    ctx.storage.prepare("UPDATE boss_agent_workflow_steps SET status='cancelled' WHERE step_id=?").run(sB.stepId)

    const rB = ctx.reconciler.reconcileAll().find((x) => x.intentId === b.intentId)!
    expect(rB.openedGaps.map((g) => g.reason)).toContain('unexpected-terminal-combo')
  })

  it('cancellation-stuck：取消中 blocked 步骤对账责任过期 → 缺口；未过期不报', () => {
    const created = ctx.service.create({ defName: 'linear-readonly' }, caller)
    ctx.service.start(created.intentId, caller)
    const wfId = ctx.intents.get(created.intentId)!.engineWorkflowId!
    const step = ctx.engineWorkflows.listSteps(wfId)[0]
    ctx.engineWorkflows.markReady(step.stepId)
    const claim = ctx.engineWorkflows.claimStep(step.stepId, 'o')
    const att = ctx.attempts.createAndDispatch({ workflowId: wfId, stepId: step.stepId, idempotencyKey: 'k' }, claim!.leaseToken)!
    executorReport(ctx.storage, ctx.attempts, att.attemptId, { state: 'uncertain', reason: 'no-lookup' })
    ctx.engineWorkflows.markBlockedUncertain(step.stepId)
    ctx.reconciliations.open({
      workflowId: wfId, stepId: step.stepId, attemptCallId: att.callId,
      externalSystem: 'ext', owner: 'sys', dueAt: Date.now() + 999_999,
    })
    ctx.intents.requestStartedCancel(created.intentId)
    ctx.engineWorkflows.requestCancel(wfId)

    // 未过期：不报
    expect(ctx.reconciler.reconcileAll().flatMap((r) => r.openedGaps).filter((g) => g.reason === 'cancellation-stuck')).toHaveLength(0)
    // 过期：报
    ctx.storage.prepare('UPDATE boss_agent_workflow_reconciliations SET due_at=?').run(Date.now() - 1)
    expect(ctx.reconciler.reconcileAll().flatMap((r) => r.openedGaps).map((g) => g.reason)).toContain('cancellation-stuck')
    // 重复运行不重复开缺口
    const gaps = ctx.storage.prepare("SELECT COUNT(*) AS c FROM boss_agent_workflow_audit_gaps WHERE reason='cancellation-stuck'").get() as { c: number }
    expect(gaps.c).toBe(1)
  })

  it('部分重建后重试：写入失败中断，恢复后再次对账补齐且不重复', async () => {
    const created = ctx.service.create({ defName: 'linear-readonly' }, caller)
    ctx.service.start(created.intentId, caller)
    const entry = new ExecutionEntry({ storage: ctx.storage, externalCaller: okCaller, authorizer: allowAuthorizer })
    await entry.advance(created.intentId, caller)
    await entry.advance(created.intentId, caller)
    await entry.advance(created.intentId, caller)
    ctx.storage.exec('DROP TRIGGER boss_agent_workflow_audit_no_delete')
    ctx.storage.exec("DELETE FROM boss_agent_workflow_audit_events WHERE kind='STEP_OUTCOME'")
    ctx.storage.exec(`CREATE TRIGGER boss_agent_workflow_audit_no_delete BEFORE DELETE ON boss_agent_workflow_audit_events
      BEGIN SELECT RAISE(ABORT,'boss_agent_workflow_audit_events is append-only'); END`)

    // 让 STEP_OUTCOME 重建第一次失败
    ctx.storage.exec(`CREATE TRIGGER inject_step_outcome_fail
      BEFORE INSERT ON boss_agent_workflow_audit_events WHEN NEW.kind='STEP_OUTCOME'
      BEGIN SELECT RAISE(ABORT,'injected'); END`)
    expect(() => ctx.reconciler.reconcileAll()).toThrow(/injected/)
    ctx.storage.exec('DROP TRIGGER inject_step_outcome_fail')

    // 恢复后重试：补齐且总数不重复
    const r = ctx.reconciler.reconcileAll().find((x) => x.intentId === created.intentId)!
    expect(r.reconstructedEventKeys.filter((k) => k.includes(':confirmed_succeeded'))).toHaveLength(2)
    const n = ctx.storage
      .prepare("SELECT COUNT(*) AS c FROM boss_agent_workflow_audit_events WHERE kind='STEP_OUTCOME'")
      .get() as { c: number }
    expect(n.c).toBe(2)
  })

  it('审计写入失败不得被当成功：异常向上抛出，不静默吞掉', async () => {
    const created = ctx.service.create({ defName: 'linear-readonly' }, caller)
    ctx.service.start(created.intentId, caller)
    // 先跑 tick 产生 attempts/步骤事实（重建时需要写事件）
    const entry = new ExecutionEntry({ storage: ctx.storage, externalCaller: okCaller, authorizer: allowAuthorizer })
    await entry.advance(created.intentId, caller)
    // 删除既有事件后让任何审计写入失败，对账必须抛错而非成功
    ctx.storage.exec('DROP TRIGGER boss_agent_workflow_audit_no_delete')
    ctx.storage.exec('DELETE FROM boss_agent_workflow_audit_events')
    ctx.storage.exec(`CREATE TRIGGER boss_agent_workflow_audit_no_delete BEFORE DELETE ON boss_agent_workflow_audit_events
      BEGIN SELECT RAISE(ABORT,'boss_agent_workflow_audit_events is append-only'); END`)
    ctx.storage.exec(`CREATE TRIGGER inject_any_audit_fail
      BEFORE INSERT ON boss_agent_workflow_audit_events
      BEGIN SELECT RAISE(ABORT,'injected audit down'); END`)
    expect(() => ctx.reconciler.reconcileAll()).toThrow(/injected audit down/)
  })
})

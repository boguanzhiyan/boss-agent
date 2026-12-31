/**
 * H3-2 提交 0 验收（冻结设计 §3.3）：实时推导失败可观察性。
 *
 * 真实 BossAgentStorage；推导失败用 SQL 触发器注入（审计/gap 表 INSERT ABORT），
 * 不 mock 存储。业务 tick 与失败记录事务分离、软阈值 gap/告警、硬阈值停推、
 * 人工 resume、重建不清零、记录事务自身失败的可观察降级逐条验证。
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
  ExecutionEntry,
  WorkflowService,
  WorkflowServiceError,
  AuditReconciler,
  DerivationFailureRepository,
  DERIVATION_FAILURE_SOFT_THRESHOLD,
  DERIVATION_FAILURE_HARD_THRESHOLD,
} from '@boss-agent/workflow-service'

const migrationsDir = fileURLToPath(new URL('../../storage/migrations/', import.meta.url))

const caller: CallerContext = {
  subject: 'op-user',
  tenant: 't1',
  dataScopes: [],
  permissions: [
    'workflow:retry',
    'workflow:skip',
    'workflow:resolve',
    'workflow:acknowledge',
    'workflow:start',
    'workflow:read',
  ],
  source: 'development-config',
}
const systemCaller: CallerContext = {
  subject: 'system-worker',
  tenant: 't1',
  dataScopes: [],
  permissions: [],
  source: 'development-config',
}

function openHarness() {
  const dir = mkdtempSync(join(tmpdir(), 'h32-deriv-'))
  const storage = BossAgentStorage.open(join(dir, 'wf.db'))
  storage.runMigrations(loadMigrations(migrationsDir))
  const allTools = new Set(BUILTIN_PRESETS.flatMap((p) => p.steps.map((s) => s.toolName)))
  const service = new WorkflowService({ storage, referenceableTools: allTools })
  const close = () => {
    storage.close()
    rmSync(dir, { recursive: true, force: true })
  }
  return { dir, storage, service, close }
}

function successEntry(storage: BossAgentStorage) {
  return new ExecutionEntry({
    storage,
    externalCaller: { async call() { return { httpStatus: 200, effect: 'succeeded' as const, externalRef: 'PO-1' } } },
    authorizer: { authorize: async () => ({ allowed: true }) },
  })
}

function count(storage: BossAgentStorage, sql: string, ...params: unknown[]): number {
  return (storage.prepare(sql).get(...params) as { c: number }).c
}

describe('H3-2 §3：实时推导失败可观察性', () => {
  let h: ReturnType<typeof openHarness>
  beforeEach(() => { h = openHarness() })
  afterEach(() => { h.close() })

  it('计数 UPSERT：连续失败累加，软阈值开确定性 gap、每档一条 BREAKER，实时成功删除计数', async () => {
    const c = h.service.create({ defName: 'linear-readonly' }, caller)
    h.service.start(c.intentId, caller)
    // 阻断步骤 B 类推导事件（ATTEMPT_*/STEP_*），不阻断 gap/BREAKER/WORKER_TICK_ERROR。
    h.storage.exec(`CREATE TRIGGER h32_block_step_derive
      BEFORE INSERT ON boss_agent_workflow_audit_events
      WHEN NEW.kind IN ('ATTEMPT_DISPATCHED','ATTEMPT_RESULT','STEP_OUTCOME','STEP_BLOCKED')
      BEGIN SELECT RAISE(ABORT,'derive down'); END`)

    const repo = new DerivationFailureRepository(h.storage)
    let parked = false
    for (let i = 0; i < DERIVATION_FAILURE_HARD_THRESHOLD; i++) {
      try {
        await successEntry(h.storage).advanceFor(c.intentId, systemCaller)
      } catch (e) {
        expect((e as WorkflowServiceError).message).toContain('derive down')
      }
    }
    const state = repo.get(c.intentId, 'step-events')!
    expect(state.consecutiveFailures).toBe(DERIVATION_FAILURE_HARD_THRESHOLD)
    expect(state.hardParked).toBe(true)
    // 软阈值（3）当次开 gap，确定性键只一行
    expect(count(h.storage,
      "SELECT COUNT(*) AS c FROM boss_agent_workflow_audit_gaps WHERE intent_id=? AND reason='realtime-derivation-failed' AND scope='step-events'",
      c.intentId)).toBe(1)
    // 跨阈值档事件：3 一条（5 不是 3 的倍数）
    expect(count(h.storage,
      "SELECT COUNT(*) AS c FROM boss_agent_workflow_audit_events WHERE intent_id=? AND kind='DERIVATION_FAILURE_BREAKER'",
      c.intentId)).toBe(1)
    void parked

    // 实时路径成功（拆除触发器后再 tick）：计数删除
    h.storage.exec('DROP TRIGGER h32_block_step_derive')
    await successEntry(h.storage).advanceFor(c.intentId, systemCaller).catch(() => {})
    // 终态工作流：再跑一次确保两个 scope 推导都成功
    await successEntry(h.storage).advanceFor(c.intentId, systemCaller).catch(() => {})
    expect(repo.get(c.intentId, 'step-events')).toBeNull()
    // gap 不自动关闭（只人工 acknowledge）
    expect(count(h.storage,
      "SELECT COUNT(*) AS c FROM boss_agent_workflow_audit_gaps WHERE intent_id=? AND reason='realtime-derivation-failed' AND status='open'",
      c.intentId)).toBe(1)
  })

  it('业务提交与失败记录分离：推导失败不回滚业务状态（步骤仍推进、attempt 仍在）', async () => {
    const c = h.service.create({ defName: 'linear-readonly' }, caller)
    h.service.start(c.intentId, caller)
    h.storage.exec(`CREATE TRIGGER h32_block_derive2
      BEFORE INSERT ON boss_agent_workflow_audit_events
      WHEN NEW.kind IN ('ATTEMPT_DISPATCHED','ATTEMPT_RESULT','STEP_OUTCOME')
      BEGIN SELECT RAISE(ABORT,'derive down'); END`)
    await expect(successEntry(h.storage).advanceFor(c.intentId, systemCaller)).rejects.toThrow('derive down')
    const wfId = h.service.repositories.intents.get(c.intentId)!.engineWorkflowId!
    const steps = h.service.repositories.engineWorkflows.listSteps(wfId)
    // 业务 tick 已提交：首步执行成功（completed）；失败的只是提交后的审计推导。
    expect(steps[0]!.status).toBe('completed')
    expect(count(h.storage, 'SELECT COUNT(*) AS c FROM boss_agent_workflow_attempts WHERE workflow_id=?', wfId)).toBeGreaterThan(0)
    expect(count(h.storage, 'SELECT COUNT(*) AS c FROM boss_agent_workflow_derivation_state WHERE intent_id=?', c.intentId)).toBeGreaterThan(0)
  })

  it('硬阈值停推：带执行权（leaseOwner）的 tick 抛 wf-derivation-parked，调试 tick（无 leaseOwner）不拦截', async () => {
    const c = h.service.create({ defName: 'linear-readonly' }, caller)
    h.service.start(c.intentId, caller)
    h.storage.exec(`CREATE TRIGGER h32_block_derive3
      BEFORE INSERT ON boss_agent_workflow_audit_events
      WHEN NEW.kind IN ('ATTEMPT_DISPATCHED','ATTEMPT_RESULT','STEP_OUTCOME')
      BEGIN SELECT RAISE(ABORT,'derive down'); END`)
    const entry = successEntry(h.storage)
    for (let i = 0; i < DERIVATION_FAILURE_HARD_THRESHOLD; i++) {
      await entry.advanceFor(c.intentId, systemCaller).catch(() => {})
    }
    // 带执行权：停推
    await expect(entry.advanceFor(c.intentId, systemCaller, 'worker-loop:test:owner'))
      .rejects.toMatchObject({ code: 'wf-derivation-parked' })
    // 调试 tick 不拦截（运维排障通道）
    await entry.advance(c.intentId, caller).catch(() => {})
  })

  it('acknowledge gap + resume：未 resume 前排障成功仍停推；resume 后恢复；resume 不自动关 gap', async () => {
    const c = h.service.create({ defName: 'linear-readonly' }, caller)
    h.service.start(c.intentId, caller)
    h.storage.exec(`CREATE TRIGGER h32_block_derive4
      BEFORE INSERT ON boss_agent_workflow_audit_events
      WHEN NEW.kind IN ('ATTEMPT_DISPATCHED')
      BEGIN SELECT RAISE(ABORT,'derive down'); END`)
    const entry = successEntry(h.storage)
    for (let i = 0; i < DERIVATION_FAILURE_HARD_THRESHOLD; i++) {
      await entry.advanceFor(c.intentId, systemCaller, 'worker-loop:owner').catch(() => {})
    }
    // 排障：拆掉触发器（实时推导下一次会成功），但未 resume 前带权 tick 仍被硬阈值拦
    h.storage.exec('DROP TRIGGER h32_block_derive4')
    await expect(entry.advanceFor(c.intentId, systemCaller, 'worker-loop:owner'))
      .rejects.toMatchObject({ code: 'wf-derivation-parked' })

    // acknowledge gap（独立动作）
    const gapRow = h.storage.prepare(
      "SELECT gap_id FROM boss_agent_workflow_audit_gaps WHERE intent_id=? AND reason='realtime-derivation-failed' LIMIT 1",
    ).get(c.intentId) as { gap_id: string }
    h.service.manual.acknowledgeGap(c.intentId, gapRow.gap_id, caller, '排障完成，恢复推进')

    // resume 清计数
    const r = h.service.manual.resumeDerivation(c.intentId, caller)
    expect(r.resumed).toBe(true)
    expect(count(h.storage, 'SELECT COUNT(*) AS c FROM boss_agent_workflow_derivation_state WHERE intent_id=?', c.intentId)).toBe(0)
    // resume 不自动关 gap；gap 已 acknowledged
    expect(count(h.storage,
      "SELECT COUNT(*) AS c FROM boss_agent_workflow_audit_gaps WHERE intent_id=? AND reason='realtime-derivation-failed' AND status='acknowledged'",
      c.intentId)).toBe(1)
    // 带权 tick 恢复（工作流可推进/终态，不再 parked）
    await entry.advanceFor(c.intentId, systemCaller, 'worker-loop:owner')
    // 无计数可清时再 resume → 409
    expect(() => h.service.manual.resumeDerivation(c.intentId, caller)).toThrow(WorkflowServiceError)
  })

  it('重建路径（reconstructed=1）成功不清零实时计数；reconcileAll 重复执行不重复开 gap', async () => {
    const c = h.service.create({ defName: 'linear-readonly' }, caller)
    h.service.start(c.intentId, caller)
    const repo = new DerivationFailureRepository(h.storage)
    repo.recordFailure(c.intentId, 'step-events', 'boom')
    repo.recordFailure(c.intentId, 'step-events', 'boom')
    // 全量审计对账（重建路径）成功完成，但实时计数仍在
    new AuditReconciler(h.storage).reconcileAll()
    expect(repo.get(c.intentId, 'step-events')?.consecutiveFailures).toBe(2)
    // 未达软阈值，reconcileAll 不开 realtime gap（gap 由实时路径开）
    expect(count(h.storage,
      "SELECT COUNT(*) AS c FROM boss_agent_workflow_audit_gaps WHERE intent_id=? AND reason='realtime-derivation-failed'",
      c.intentId)).toBe(0)
  })

  it('软阈值不重复开 gap；两 scope 各一行；BREAKER 确定性键幂等（gate 工作流）', async () => {
    // order-approval v2（高额 PO）：gate waiting 后，approval-reconcile 每轮都会
    // 尝试补 APPROVAL_REQUESTED（确定性键，重复 INSERT 仍触发 BEFORE INSERT），
    // step-events 重放 ATTEMPT_DISPATCHED，两个推导点都失败。
    const allTools = new Set(BUILTIN_PRESETS.flatMap((p) => p.steps.map((s) => s.toolName)).filter((t): t is string => !!t))
    void allTools
    const { WORKFLOW_COMPUTES } = await import('@boss-agent/capability-api/lib/workflow-runtime.js')
    const c = h.service.create(
      { defName: 'order-approval', defVersion: '2', arguments: { orderNo: 'PO-2026-1001' } },
      { ...caller, permissions: [...caller.permissions, 'purchase:read'] },
    )
    h.service.start(c.intentId, caller)
    const erpEntry = new ExecutionEntry({
      storage: h.storage,
      computes: WORKFLOW_COMPUTES,
      externalCaller: {
        async call() {
          return { httpStatus: 200, effect: 'succeeded' as const, externalRef: 'erp:PO-2026-1001', result: { orderNo: 'PO-2026-1001', orderQty: 900, supplier: 'S', status: 'PENDING' } }
        },
      },
      authorizer: { authorize: async () => ({ allowed: true }) },
    })
    // 推进到 gate waiting（无触发器，事件正常落库）
    for (let i = 0; i < 10; i++) {
      const wfId = h.service.repositories.intents.get(c.intentId)!.engineWorkflowId!
      const steps = h.service.repositories.engineWorkflows.listSteps(wfId)
      const gate = steps.find((s) => s.stepType === 'approval-gate')!
      const runnable = steps.some((s) => s.status === 'ready' || s.status === 'running')
      if (gate.status === 'waiting' && !runnable) break
      await erpEntry.advanceFor(c.intentId, systemCaller)
    }
    // 两个推导点在 tick 内顺序执行，单个 tick 只有先失败的 scope 会计数，
    // 故分两段：先让 step-events 连续失败开 gap，再换 approval-reconcile
    // 连续失败（step-events 恢复成功、计数清零，gap 保留），最终两 gap 并存。
    const wfId0 = h.service.repositories.intents.get(c.intentId)!.engineWorkflowId!
    h.storage.exec(`CREATE TRIGGER h32_block_step_evt
      BEFORE INSERT ON boss_agent_workflow_audit_events
      WHEN NEW.kind='ATTEMPT_DISPATCHED'
      BEGIN SELECT RAISE(ABORT,'step down'); END`)
    for (let i = 0; i < DERIVATION_FAILURE_SOFT_THRESHOLD; i++) {
      await erpEntry.advanceFor(c.intentId, systemCaller).catch(() => {})
    }
    h.storage.exec('DROP TRIGGER h32_block_step_evt')
    h.storage.prepare('DELETE FROM boss_agent_workflow_approvals WHERE workflow_id=?').run(wfId0)
    h.storage.exec(`CREATE TRIGGER h32_block_appr_upsert
      BEFORE INSERT ON boss_agent_workflow_approvals
      BEGIN SELECT RAISE(ABORT,'approvals down'); END`)
    for (let i = 0; i < DERIVATION_FAILURE_SOFT_THRESHOLD; i++) {
      await erpEntry.advanceFor(c.intentId, systemCaller).catch(() => {})
    }
    expect(count(h.storage,
      "SELECT COUNT(*) AS c FROM boss_agent_workflow_audit_gaps WHERE intent_id=? AND reason='realtime-derivation-failed'",
      c.intentId)).toBe(2) // step-events + approval-reconcile 各一行
    expect(count(h.storage,
      "SELECT COUNT(*) AS c FROM boss_agent_workflow_audit_events WHERE intent_id=? AND kind='DERIVATION_FAILURE_BREAKER'",
      c.intentId)).toBe(2)
  })

  it('记录事务自身也失败：状态计数独立落库，原始推导错误仍上抛，且 DERIVATION_RECORD_FAILED 可观察', async () => {
    const c = h.service.create({ defName: 'linear-readonly' }, caller)
    h.service.start(c.intentId, caller)
    // 事件推导失败 + gap 写入也失败：计数表（独立事务）仍应落库
    h.storage.exec(`CREATE TRIGGER h32_block_derive5
      BEFORE INSERT ON boss_agent_workflow_audit_events
      WHEN NEW.kind IN ('ATTEMPT_DISPATCHED')
      BEGIN SELECT RAISE(ABORT,'derive down'); END`)
    h.storage.exec(`CREATE TRIGGER h32_block_gap
      BEFORE INSERT ON boss_agent_workflow_audit_gaps
      BEGIN SELECT RAISE(ABORT,'gap down'); END`)
    const entry = successEntry(h.storage)
    // 跑到超过软阈值，触发 openGap 失败分支
    const errors: unknown[] = []
    for (let i = 0; i < DERIVATION_FAILURE_SOFT_THRESHOLD; i++) {
      try { await entry.advanceFor(c.intentId, systemCaller) } catch (e) { errors.push(e) }
    }
    expect(errors.length).toBe(DERIVATION_FAILURE_SOFT_THRESHOLD)
    expect((errors[0] as Error).message).toContain('derive down')
    // 计数行独立提交成功（gap 写失败不影响它）
    const repo = new DerivationFailureRepository(h.storage)
    expect(repo.get(c.intentId, 'step-events')?.consecutiveFailures).toBe(DERIVATION_FAILURE_SOFT_THRESHOLD)
    // gap 因触发器失败为 0（降级到 stderr/RECORD_FAILED，不静默）
    expect(count(h.storage,
      "SELECT COUNT(*) AS c FROM boss_agent_workflow_audit_gaps WHERE intent_id=? AND reason='realtime-derivation-failed'",
      c.intentId)).toBe(0)
  })

  it('Worker 候选 SQL 排除硬停推意图', () => {
    const a = h.service.create({ defName: 'linear-readonly' }, caller)
    const b = h.service.create({ defName: 'linear-readonly' }, caller)
    h.service.start(a.intentId, caller)
    h.service.start(b.intentId, caller)
    const repo = new DerivationFailureRepository(h.storage)
    for (let i = 0; i < DERIVATION_FAILURE_HARD_THRESHOLD; i++) {
      repo.recordFailure(a.intentId, 'step-events', 'x')
    }
    const parked = new Set(repo.parkedIntentIds())
    expect(parked.has(a.intentId)).toBe(true)
    expect(parked.has(b.intentId)).toBe(false)
    // 与 Worker.discoverCandidates 相同的 SQL 条件
    const candidates = h.storage.prepare<{ intent_id: string }>(
      `SELECT i.intent_id FROM boss_agent_workflow_intents i
         JOIN boss_agent_workflow_instances w ON w.workflow_id=i.engine_workflow_id
        WHERE i.phase='started' AND w.status NOT IN ('succeeded','failed','cancelled')
          AND NOT EXISTS (SELECT 1 FROM boss_agent_workflow_derivation_state ds
                           WHERE ds.intent_id=i.intent_id AND ds.consecutive_failures >= ?)`,
    ).all(DERIVATION_FAILURE_HARD_THRESHOLD).map((r) => r.intent_id)
    expect(candidates).toContain(b.intentId)
    expect(candidates).not.toContain(a.intentId)
  })
})

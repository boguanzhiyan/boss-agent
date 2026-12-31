import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { BossAgentStorage } from '@boss-agent/storage'
import { loadMigrations } from '@boss-agent/storage/migrations'
import {
  AttemptRepository,
  EVIDENCE_FAILURE_CODES,
  ReconciliationRepository,
  WorkflowRecoveryService,
  WorkflowRepository,
  retrySafetyOf,
  type LookupResult,
  type OutcomeLookup,
} from '@boss-agent/workflow'
import { fileURLToPath } from 'node:url'

function openDb() {
  const dir = mkdtempSync(join(tmpdir(), 'wf-rec-'))
  const storage = BossAgentStorage.open(join(dir, 'wf.db'))
  storage.runMigrations(loadMigrations(fileURLToPath(new URL('../../storage/migrations/', import.meta.url))))
  return { dir, storage }
}

/** 可编程的只读查询端口（记录调用，绝不 POST）。 */
function fakeLookup(scripted: Array<LookupResult | Error>, calls: string[]): OutcomeLookup {
  return {
    async lookup(q) {
      calls.push(q.callId)
      const next = scripted.shift()
      if (next instanceof Error) throw next
      return next
    },
  }
}

describe('恢复器 Recovery & Reconciliation', () => {
  let dir: string
  let storage: BossAgentStorage
  let workflows: WorkflowRepository
  let attempts: AttemptRepository
  let recon: ReconciliationRepository
  const dueAt = Date.parse('2026-01-02T00:00:00Z')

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

  function seedDispatched(now = new Date('2026-01-01T00:00:00Z')) {
    const w = workflows.createWorkflow({ workflowDef: 'd', defVersion: 'v1', subject: 'u', tenant: 't' }, now)
    const s = workflows.addStep({ workflowId: w.workflowId, seq: 1, stepType: 'domain-tool', argumentsHash: 'h', failurePolicy: 'retry' }, now)
    workflows.markReady(s.stepId, now)
    const claim = workflows.claimStep(s.stepId, 'A', now)!
    const att = attempts.createAndDispatch(
      { workflowId: w.workflowId, stepId: s.stepId, idempotencyKey: 'IDEM-1' },
      claim.leaseToken,
      now,
    )!
    return { w, step: s, attempt: att }
  }

  it('场景3：外部成功、本地未落库 → 只读回查补记 confirmed_succeeded，不重发', async () => {
    const { attempt, step } = seedDispatched()
    const calls: string[] = []
    const recovery = new WorkflowRecoveryService(
      storage, workflows, attempts, recon,
      fakeLookup([{ kind: 'found-success', externalRef: 'PO-EXT-9' }], calls),
    )
    const report = await recovery.recoverAsync({ externalSystem: 'erp', dueAt })
    expect(calls).toEqual([attempt.callId])
    expect(report.recovered[0]).toMatchObject({ result: 'succeeded' })
    expect(attempts.getByCallId(attempt.callId)).toMatchObject({
      dispatchState: 'confirmed_succeeded',
      externalRef: 'PO-EXT-9',
    })
    // 步骤可被派生为完成（恢复器只落证据；这里直接验证 attempt 状态，无重试尝试产生）
    expect(attempts.listByStep(step.stepId)).toHaveLength(1)
    expect(recon.listOpen()).toHaveLength(0)
  })

  it('场景2：not-found-safe（契约保证未执行）→ confirmed_failed 且仅"可进入重试评估"', async () => {
    const { attempt } = seedDispatched()
    const calls: string[] = []
    const recovery = new WorkflowRecoveryService(
      storage, workflows, attempts, recon,
      fakeLookup([{ kind: 'not-found-safe' }], calls),
    )
    const report = await recovery.recoverAsync({ externalSystem: 'erp', dueAt })
    expect(calls).toHaveLength(1)
    // H3-1：恢复器不再自报 retryEligible；安全类别由证据 failure_code 命名空间判定
    expect(report.recovered[0]).toMatchObject({ result: 'failed-retry-eligible' })
    const recoveredAttempt = attempts.getByCallId(attempt.callId)!
    expect(recoveredAttempt.dispatchState).toBe('confirmed_failed')
    expect(recoveredAttempt.failureCode).toBe(EVIDENCE_FAILURE_CODES.recoveryNotFoundSafe)
    expect(retrySafetyOf(recoveredAttempt)).toBe('no-side-effect')
    // 恢复器本身不创建新 attempt（不自动重试）
    expect(attempts.listByStep(attempt.stepId)).toHaveLength(1)
  })

  it('场景4/5：无查询契约 或 查询超时时 → uncertain + 对账 open，绝不重试', async () => {
    // 无 OutcomeLookup
    const seeded1 = seedDispatched(new Date('2026-01-01T00:00:00Z'))
    const noLookup = new WorkflowRecoveryService(storage, workflows, attempts, recon, null)
    const r1 = await noLookup.recoverAsync({ externalSystem: 'erp', dueAt, owner: 'ops-oncall' })
    expect(r1.recovered[0].result).toBe('blocked-flag-opened')
    expect(attempts.getByCallId(seeded1.attempt.callId)!.dispatchState).toBe('uncertain')

    // 查询抛错（超时）
    const seeded2 = seedDispatched(new Date('2026-01-01T00:00:00Z'))
    // 第二个工作流是新 step；为同一恢复器补 lookup
    const calls: string[] = []
    const withFailingLookup = new WorkflowRecoveryService(
      storage, workflows, attempts, recon,
      fakeLookup([new Error('timeout')], calls),
    )
    const r2 = await withFailingLookup.recoverAsync({ externalSystem: 'erp', dueAt, onlyCallIds: [seeded2.attempt.callId] })
    expect(r2.recovered[0].result).toBe('blocked-flag-opened')
    expect(attempts.getByCallId(seeded2.attempt.callId)!.dispatchState).toBe('uncertain')

    // 两条 unknown 各开一条对账责任（owner 取配置；默认 system）
    const open = recon.listOpen()
    expect(open).toHaveLength(2)
    expect(open.map((r) => r.owner).sort()).toEqual(['ops-oncall', 'system'])
    // 没有产生任何新 attempt（无重试）
    expect(attempts.listByStep(seeded1.step.stepId)).toHaveLength(1)
    expect(attempts.listByStep(seeded2.step.stepId)).toHaveLength(1)
  })

  it('场景6：对账闭环——人工线索经系统回查验证后才能 resolve', async () => {
    const { attempt } = seedDispatched()
    const recovery = new WorkflowRecoveryService(
      storage, workflows, attempts, recon, null,
    )
    await recovery.recoverAsync({ externalSystem: 'erp', dueAt })
    const open = recon.listOpen()
    expect(open).toHaveLength(1)
    const r = open[0]
    expect(r).toMatchObject({ attemptCallId: attempt.callId, owner: 'system' })

    // 空证据/非法结论不能关闭
    expect(recon.resolve(r.reconciliationId, 'confirmed_succeeded', '  ', null)).toBe(false)
    // 系统身份回查确认后关闭
    const verified = recon.resolve(r.reconciliationId, 'confirmed_succeeded', 'lookup: PO-EXT-9', 'PO-EXT-9')
    expect(verified).toBe(true)
    expect(recon.listOpen()).toHaveLength(0)
  })

  it('场景7：对账超期可被 listOverdue 发现，工作流保持 blocked 不自动推进', async () => {
    const { w } = seedDispatched()
    const recovery = new WorkflowRecoveryService(storage, workflows, attempts, recon, null)
    await recovery.recoverAsync({ externalSystem: 'erp', dueAt: Date.parse('2026-01-01T01:00:00Z') })
    const overdue = recon.listOverdue(new Date('2026-01-01T02:00:00Z'))
    expect(overdue).toHaveLength(1)
    expect(workflows.getWorkflow(w.workflowId)!.status).toBe('blocked')
  })

  it('场景8：重复恢复幂等——已 confirmed 不再回查、不重复开对账、不重复记账', async () => {
    const { attempt } = seedDispatched()
    const calls: string[] = []
    const recovery = new WorkflowRecoveryService(
      storage, workflows, attempts, recon,
      fakeLookup([{ kind: 'found-success', externalRef: 'PO-1' }, { kind: 'found-success', externalRef: 'PO-1' }], calls),
    )
    await recovery.recoverAsync({ externalSystem: 'erp', dueAt })
    await recovery.recoverAsync({ externalSystem: 'erp', dueAt })
    expect(calls).toHaveLength(1) // 第二次不再扫描已 confirmed 的尝试
    expect(recon.listOpen()).toHaveLength(0)
    expect(attempts.getByCallId(attempt.callId)!.dispatchState).toBe('confirmed_succeeded')
  })

  it('场景1：认领后、派发前崩溃——running 且租约过期、无在途 attempt，重置 ready（确认无其他执行者）', async () => {
    const now = new Date('2026-01-01T00:00:00Z')
    const w = workflows.createWorkflow({ workflowDef: 'd', defVersion: 'v1', subject: 'u', tenant: 't' }, now)
    const s = workflows.addStep({ workflowId: w.workflowId, seq: 1, stepType: 'domain-tool', argumentsHash: 'h' }, now)
    workflows.markReady(s.stepId, now)
    // 模拟已认领（running、有租约）但在 createAndDispatch 前崩溃：无 attempt
    workflows.claimStep(s.stepId, 'A', now)
    expect(workflows.getStep(s.stepId)!.status).toBe('running')

    const recovery = new WorkflowRecoveryService(storage, workflows, attempts, recon, null)
    const later = new Date('2026-01-01T00:02:00Z')
    const report = await recovery.recoverAsync({ externalSystem: 'erp', dueAt, now: later })
    expect(report.orphanedStepsReset).toBe(1)
    expect(workflows.getStep(s.stepId)!.status).toBe('ready')
  })

  it('租约未过期的 running 步骤不被重置（可能仍有活跃执行者）', async () => {
    const now = new Date('2026-01-01T00:00:00Z')
    const w = workflows.createWorkflow({ workflowDef: 'd', defVersion: 'v1', subject: 'u', tenant: 't' }, now)
    const s = workflows.addStep({ workflowId: w.workflowId, seq: 1, stepType: 'domain-tool', argumentsHash: 'h' }, now)
    workflows.markReady(s.stepId, now)
    workflows.claimStep(s.stepId, 'A', now, 60_000)
    const recovery = new WorkflowRecoveryService(storage, workflows, attempts, recon, null)
    const report = await recovery.recoverAsync({ externalSystem: 'erp', dueAt, now: new Date('2026-01-01T00:00:30Z') })
    expect(report.orphanedStepsReset).toBe(0)
    expect(workflows.getStep(s.stepId)!.status).toBe('running')
  })

  it('有在途 attempt 的过期 running 步骤不重置（交给回查/对账）', async () => {
    const { step } = seedDispatched()
    const recovery = new WorkflowRecoveryService(storage, workflows, attempts, recon, null)
    const report = await recovery.recoverAsync({
      externalSystem: 'erp',
      dueAt,
      now: new Date('2026-01-01T00:05:00Z'),
    })
    expect(report.orphanedStepsReset).toBe(0)
    expect(workflows.getStep(step.stepId)!.status).not.toBe('ready')
  })
})

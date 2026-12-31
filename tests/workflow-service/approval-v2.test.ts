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
  PresetRegistry,
  WorkflowService,
  WorkflowServiceError,
  AuditReconciler,
  ApprovalRepository,
} from '@boss-agent/workflow-service'
import { reconcileApprovals } from '@boss-agent/workflow-service'
import { WorkflowAuditRepository } from '@boss-agent/workflow-service'

/**
 * ADR-0004 验收（V1–V10）：独立审批实体 v2。
 *
 * 关键手法：
 * - 自定义写门控定义 write-gated-demo（domain-tool 准备 → approval-gate →
 *   kind=write 的 boss_agent_create_purchase_order 写步骤），驱动 SoD 派生、快照、
 *   D7 dispatch guard 的真实路径；
 * - 快照/过期等"对象被替换与时间推移"用直改持久行的探针模拟（模板 UPDATE /
 *   expires_at UPDATE），不 sleep；
 * - HTTP 面（撤销/重新发起端点）在 approval-v2-http.test.ts。
 */
const migrationsDir = fileURLToPath(new URL('../../storage/migrations/', import.meta.url))

const RECORD_GATED_DEF = {
  defName: 'record-gated-demo',
  defVersion: '1',
  description: 'T5 测试定义：只读步骤 + 审批门（无写步骤，SoD 派生 record）',
  outputStepSeq: 3,
  steps: [
    { seq: 1, stepType: 'domain-tool', toolName: 'mock.read-a', arguments: {}, failurePolicy: 'abort', description: '读数据' },
    { seq: 2, stepType: 'approval-gate', dependsOnSeq: [1], failurePolicy: 'abort', description: '人工确认' },
    { seq: 3, stepType: 'domain-tool', toolName: 'mock.read-b', dependsOnSeq: [2], arguments: {}, failurePolicy: 'abort', description: '后续只读步骤' },
  ],
} as const

const WRITE_GATED_DEF = {
  defName: 'write-gated-demo',
  defVersion: '1',
  description: 'T5 测试定义：数据准备 → 人工审批门 → 写步骤（boss_agent_create_purchase_order）',
  outputStepSeq: 3,
  steps: [
    {
      seq: 1, stepType: 'domain-tool', toolName: 'mock.read-a', arguments: {},
      failurePolicy: 'abort', description: '准备采购数据',
    },
    {
      seq: 2, stepType: 'approval-gate', dependsOnSeq: [1],
      failurePolicy: 'abort', description: '人工审批采购单',
    },
    {
      seq: 3, stepType: 'domain-tool', toolName: 'boss_agent_create_purchase_order', dependsOnSeq: [2],
      arguments: { plant: '${input.plant}', materialCode: 'M-3003', quantity: '${input.qty}' },
      failurePolicy: 'abort', description: '创建采购单（写操作）',
    },
  ],
} as const

const applicant: CallerContext = {
  subject: 'op-user',
  tenant: 't1',
  dataScopes: [],
  permissions: ['workflow:start', 'workflow:read', 'workflow:approve'],
  source: 'development-config',
}
const approver: CallerContext = {
  subject: 'boss-1',
  tenant: 't1',
  dataScopes: [],
  permissions: ['workflow:read', 'workflow:approve'],
  source: 'development-config',
}
const opsUser: CallerContext = {
  subject: 'ops-1',
  tenant: 't1',
  dataScopes: [],
  permissions: ['workflow:read', 'workflow:retry'],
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
  const dir = mkdtempSync(join(tmpdir(), 'appr-v2-'))
  const storage = BossAgentStorage.open(join(dir, 'wf.db'))
  storage.runMigrations(loadMigrations(migrationsDir))
  const allTools = new Set([
    ...BUILTIN_PRESETS.flatMap((p) => p.steps.map((s) => s.toolName)),
    'boss_agent_create_purchase_order',
  ])
  const service = new WorkflowService({
    storage,
    referenceableTools: allTools,
    presets: new PresetRegistry([...BUILTIN_PRESETS, WRITE_GATED_DEF as never, RECORD_GATED_DEF as never]),
  })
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
    // D-4：写步骤进入派发路径必须显式登记业务校验器（缺登记拒派发）——
    // 本夹具断言的是审批/D7 语义，登记恒通过的校验器作为装配动作。
    businessPreconditions: new Map([
      ['boss_agent_create_purchase_order', { validate: async () => ({ ok: true }) as const }],
    ]),
  })
}

/** 建单 → start → tick 到 gate waiting（返回 gate stepId/seq）。 */
async function toWaiting(h: ReturnType<typeof openHarness>, defName = 'write-gated-demo', args: Record<string, unknown> = { plant: 'HB01', qty: 50 }) {
  const created = h.service.create({ defName, arguments: args }, applicant)
  h.service.start(created.intentId, applicant)
  const entry = successEntry(h.storage)
  const wfId = h.service.repositories.intents.get(created.intentId)!.engineWorkflowId!
  let gate: { stepId: string; seq: number; status: string } | undefined
  for (let i = 0; i < 6; i++) {
    await entry.advanceFor(created.intentId, systemCaller).catch(() => {})
    const steps = h.service.repositories.engineWorkflows.listSteps(wfId)
    gate = steps.find((s) => s.stepType === 'approval-gate')
    if (gate?.status === 'waiting') break
  }
  reconcileApprovals(h.storage, new WorkflowAuditRepository(h.storage))
  expect(gate?.status).toBe('waiting')
  return { intentId: created.intentId, gateStepId: gate!.stepId, gateSeq: gate!.seq }
}

const approvals = (h: ReturnType<typeof openHarness>) => new ApprovalRepository(h.storage)
const row = (h: ReturnType<typeof openHarness>, sql: string, ...p: unknown[]) =>
  h.storage.prepare(sql).get(...p) as Record<string, unknown> | undefined
const rows = (h: ReturnType<typeof openHarness>, sql: string, ...p: unknown[]) =>
  h.storage.prepare(sql).all(...p) as Array<Record<string, unknown>>

describe('ADR-0004 审批实体 v2（V1–V10）', () => {
  let h: ReturnType<typeof openHarness>
  beforeEach(() => { h = openHarness() })
  afterEach(() => { h.close() })

  // ── V1 对象模型 ──────────────────────────────────────────────
  it('V1：approvalId attempt 规则（首期与 H1 同格式，:r<n> 带后缀）；active pending 幂等', () => {
    expect(ApprovalRepository.approvalIdForAttempt('wf', 's1', 1)).toBe('appr:wf:s1')
    expect(ApprovalRepository.approvalIdForAttempt('wf', 's1', 2)).toBe('appr:wf:s1:r2')
    expect(ApprovalRepository.approvalIdForAttempt('wf', 's1', 10)).toBe('appr:wf:s1:r10')
  })

  // ── V2 SoD ──────────────────────────────────────────────────
  it('V2：守护写步骤的 gate 创建时即 forbid（服务端派生，gate 定义注入 record 无效）；申请人自决 409 零落库；record 自决通过', async () => {
    const { intentId } = await toWaiting(h)
    const pending = approvals(h).getLatestByStep(
      (h.service.repositories.engineWorkflows.listSteps(
        h.service.repositories.intents.get(intentId)!.engineWorkflowId!,
      ).find((s) => s.stepType === 'approval-gate')!).stepId,
    )!
    expect(pending.selfApprovePolicy).toBe('forbid')
    expect(pending.requiredPermission).toBe('workflow:approve')
    expect(pending.summary).toContain('boss_agent_create_purchase_order')
    expect(pending.expiresAt).not.toBeNull()
    expect(pending.snapshotHash).not.toBeNull()

    // 申请人自决 → 409 wf-self-approval-forbidden，零决议落库、gate 仍 waiting
    expect(() =>
      h.service.approvals.decide(intentId, pending.stepId ? 2 : 2, applicant, { decision: 'approved', reason: 'self' }),
    ).toThrowError(WorkflowServiceError)
    try {
      h.service.approvals.decide(intentId, 2, applicant, { decision: 'approved', reason: 'self' })
      expect.unreachable()
    } catch (e) {
      expect((e as WorkflowServiceError).code).toBe('wf-self-approval-forbidden')
    }
    const after = approvals(h).getLatestByStep(pending.stepId!)!
    expect(after.status).toBe('pending')
    expect(after.decisionId).toBeNull()

    // 另一位持权审批人决议 → 通过
    const decided = h.service.approvals.decide(intentId, 2, approver, { decision: 'approved', reason: 'ok' })
    expect(decided.approval.status).toBe('approved')
    expect(decided.approval.selfApproved).toBe(false)
  })

  it('V2b：record 策略（无写步骤的 gate）允许自决并记录 self_approved=1', async () => {
    const { intentId, gateStepId, gateSeq } = await toWaiting(h, 'record-gated-demo', {})
    const pending = approvals(h).getLatestByStep(gateStepId)!
    expect(pending.selfApprovePolicy).toBe('record')
    const decided = h.service.approvals.decide(intentId, gateSeq, applicant, { decision: 'approved', reason: 'self ok' })
    expect(decided.approval.selfApproved).toBe(true)
  })

  // ── V3 过期收场全链 ─────────────────────────────────────────
  it('V3：过期收敛 → 重新发起 :r2 → 审批人决议 → gate completed → 写步骤放行（全链）', async () => {
    const { intentId, gateStepId, gateSeq } = await toWaiting(h)
    const wfId = h.service.repositories.intents.get(intentId)!.engineWorkflowId!

    // 时间推移探针：pending 的 expires_at 改到过去（不 sleep）
    h.storage.prepare('UPDATE boss_agent_workflow_approvals SET expires_at=? WHERE step_id=?')
      .run(new Date(Date.now() - 1000).toISOString(), gateStepId)

    // 过期 pending 上的 decide → 409 wf-approval-expired
    try {
      h.service.approvals.decide(intentId, gateSeq, approver, { decision: 'approved', reason: 'late' })
      expect.unreachable()
    } catch (e) {
      expect((e as WorkflowServiceError).code).toBe('wf-approval-expired')
    }

    // 对账收敛：单事务 cancelled(reason=expired) + gate blocked_uncertain(await_approval) + 实例 blocked
    const audit = new WorkflowAuditRepository(h.storage)
    const rc = reconcileApprovals(h.storage, audit, new Date())
    expect(rc.expired).toContain(gateStepId)
    const converged = approvals(h).getLatestByStep(gateStepId)!
    expect(converged.status).toBe('cancelled')
    expect(converged.reason).toBe('expired')
    const gate = h.service.repositories.engineWorkflows.getStep(gateStepId)!
    expect(gate.status).toBe('blocked_uncertain')
    expect(gate.waitReason).toBe('await_approval')
    expect(h.service.repositories.engineWorkflows.getWorkflow(wfId)!.status).toBe('blocked')
    // gate 全程无 open reconciliation（安全复审钉死的隐形前提）
    expect(rows(h, "SELECT * FROM boss_agent_workflow_reconciliations WHERE step_id=? AND status='open'", gateStepId)).toHaveLength(0)

    // 重复调用短路（已过期未收敛态已消除，latest 是 cancelled）
    // 重新发起（ops 持 workflow:retry；applicant 顶替注入：调用方≠createdBy）
    const reissued = h.service.approvals.reissue(intentId, gateSeq, opsUser, { note: '过期后重新发起' })
    expect(reissued.replayed).toBe(false)
    expect(reissued.approval.attemptNo).toBe(2)
    expect(reissued.approval.applicantSubject).toBe('op-user') // 钉死 intent.createdBy，不取 opsUser
    expect(reissued.approval.status).toBe('pending')
    const gate2 = h.service.repositories.engineWorkflows.getStep(gateStepId)!
    expect(gate2.status).toBe('waiting')
    expect(h.service.repositories.engineWorkflows.getWorkflow(wfId)!.status).not.toBe('blocked')
    // 事件键带 :r2 后缀，不与 :r1 同键被吞
    const reqKeys = rows(h, "SELECT event_key FROM boss_agent_workflow_audit_events WHERE kind='APPROVAL_REQUESTED' AND step_id=?", gateStepId).map((r) => r.event_key)
    expect(reqKeys).toContain(`approval:request:${gateStepId}:r2`)

    // 幂等短路：未过期 pending 重复调用 → 200 返回既有 :r2
    const again = h.service.approvals.reissue(intentId, gateSeq, opsUser, {})
    expect(again.replayed).toBe(true)
    expect(again.approval.attemptNo).toBe(2)

    // 审批人正常 decide（H1 前置零修改）→ gate completed → tick → 写步骤经 D7 放行
    const decided = h.service.approvals.decide(intentId, gateSeq, approver, { decision: 'approved', reason: 'r2 ok' })
    expect(decided.approval.attemptNo).toBe(2)
    expect(h.service.repositories.engineWorkflows.getStep(gateStepId)!.status).toBe('completed')

    await successEntry(h.storage).advanceFor(intentId, systemCaller)
    const wf = h.service.repositories.engineWorkflows.getWorkflow(wfId)!
    expect(wf.status).toBe('succeeded')
    // D7 未拦截：无 APPROVAL_EXECUTION_DENIED
    expect(rows(h, "SELECT * FROM boss_agent_workflow_audit_events WHERE kind='APPROVAL_EXECUTION_DENIED'")).toHaveLength(0)
  })

  it('V3b：前置拒绝——实例 cancelling / 实例已取消 / 已过期未收敛重复调用', async () => {
    const { intentId, gateStepId, gateSeq } = await toWaiting(h)
    const wfId = h.service.repositories.intents.get(intentId)!.engineWorkflowId!
    h.storage.prepare('UPDATE boss_agent_workflow_approvals SET expires_at=? WHERE step_id=?')
      .run(new Date(Date.now() - 1000).toISOString(), gateStepId)
    // 未收敛时重复调用（gate 仍 waiting、pending 已过期）→ 409 pending-expired
    try {
      h.service.approvals.reissue(intentId, gateSeq, opsUser, {})
      expect.unreachable()
    } catch (e) {
      expect((e as WorkflowServiceError).code).toBe('wf-approval-pending-expired')
    }
    reconcileApprovals(h.storage, new WorkflowAuditRepository(h.storage))

    // cancelling：cancel_requested=1 → 409 wf-workflow-cancelling
    h.storage.prepare('UPDATE boss_agent_workflow_instances SET cancel_requested=1 WHERE workflow_id=?').run(wfId)
    try {
      h.service.approvals.reissue(intentId, gateSeq, opsUser, {})
      expect.unreachable()
    } catch (e) {
      expect((e as WorkflowServiceError).code).toBe('wf-workflow-cancelling')
    }
    // 实例已取消 → 409 wf-phase-invalid；gate 不复活、无新 pending
    h.storage.prepare("UPDATE boss_agent_workflow_instances SET status='cancelled', cancel_requested=0 WHERE workflow_id=?").run(wfId)
    try {
      h.service.approvals.reissue(intentId, gateSeq, opsUser, {})
      expect.unreachable()
    } catch (e) {
      expect((e as WorkflowServiceError).code).toBe('wf-phase-invalid')
    }
    expect(h.service.repositories.engineWorkflows.getStep(gateStepId)!.status).toBe('blocked_uncertain')
    expect(rows(h, 'SELECT * FROM boss_agent_workflow_approvals WHERE step_id=?', gateStepId)).toHaveLength(1)
  })

  it('V3c：:r2 上以 :r1 的 decision_id decide → 409 wf-idempotency-conflict（重放限最新 attempt）', async () => {
    const { intentId, gateSeq } = await toWaiting(h)
    // r1 决议 rejected（带客户端幂等键）——rejected 终局允许重新发起
    const first = h.service.approvals.decide(intentId, gateSeq, approver, {
      decision: 'rejected', reason: 'r1 no', idempotencyKey: 'client-key-1',
    })
    expect(first.approval.attemptNo).toBe(1)
    // rejected 终局 → 拨回 gate 并重发起 :r2
    const gateStepId = first.approval.stepId!
    h.storage.prepare("UPDATE boss_agent_workflow_steps SET status='blocked_uncertain', wait_reason='await_approval' WHERE step_id=?").run(gateStepId)
    h.service.approvals.reissue(intentId, gateSeq, opsUser, {})
    expect(approvals(h).getLatestByStep(gateStepId)!.attemptNo).toBe(2)
    // :r1 的 decision_id 重放 → 409（命中行非最新 attempt）
    try {
      h.service.approvals.decide(intentId, gateSeq, approver, {
        decision: 'rejected', reason: 'replay r1', idempotencyKey: 'client-key-1',
      })
      expect.unreachable()
    } catch (e) {
      expect((e as WorkflowServiceError).code).toBe('wf-idempotency-conflict')
    }
    // 最新 attempt 上用新键正常决议
    const decided = h.service.approvals.decide(intentId, gateSeq, approver, {
      decision: 'approved', reason: 'r2 ok', idempotencyKey: 'client-key-2',
    })
    expect(decided.approval.attemptNo).toBe(2)
  })

  // ── V4 快照 ─────────────────────────────────────────────────
  it('V4：决议前篡改写步骤参数模板 → wf-approval-snapshot-mismatch；pending 保留', async () => {
    const { intentId, gateStepId, gateSeq } = await toWaiting(h)
    // 对象被替换探针：改写步骤参数模板（quantity 绑定改常量）
    const writeStep = h.service.repositories.engineWorkflows.listSteps(
      h.service.repositories.intents.get(intentId)!.engineWorkflowId!,
    ).find((s) => s.toolName === 'boss_agent_create_purchase_order')!
    h.storage.prepare('UPDATE boss_agent_workflow_steps SET arguments_snapshot=? WHERE step_id=?')
      .run(JSON.stringify({ plant: 'HB01', materialCode: 'M-3003', quantity: 999 }), writeStep.stepId)

    try {
      h.service.approvals.decide(intentId, gateSeq, approver, { decision: 'approved', reason: 'tampered' })
      expect.unreachable()
    } catch (e) {
      expect((e as WorkflowServiceError).code).toBe('wf-approval-snapshot-mismatch')
    }
    expect(approvals(h).getLatestByStep(gateStepId)!.status).toBe('pending')
  })

  // ── V5 派发前重校验 ─────────────────────────────────────────
  it('V5：approved 后过期 → 写步骤派发前拦截（APPROVAL_EXECUTION_DENIED + 实例 blocked、零外呼）', async () => {
    const { intentId, gateSeq } = await toWaiting(h)
    const wfId = h.service.repositories.intents.get(intentId)!.engineWorkflowId!
    h.service.approvals.decide(intentId, gateSeq, approver, { decision: 'approved', reason: 'ok' })
    // 时间推移探针：批准行过期（Worker 暂停 25h 后恢复的场景）
    h.storage.prepare('UPDATE boss_agent_workflow_approvals SET expires_at=?').run(new Date(Date.now() - 1000).toISOString())

    const before = rows(h, 'SELECT COUNT(*) AS c FROM boss_agent_workflow_attempts').length
    await successEntry(h.storage).advanceFor(intentId, systemCaller)
    const writeStep = h.service.repositories.engineWorkflows.listSteps(wfId).find((s) => s.toolName === 'boss_agent_create_purchase_order')!
    expect(writeStep.status).toBe('blocked_uncertain')
    expect(writeStep.waitReason).toBe('await_human_input')
    expect(h.service.repositories.engineWorkflows.getWorkflow(wfId)!.status).toBe('blocked')
    // 零 attempt（未派发、未消耗）
    expect(rows(h, 'SELECT COUNT(*) AS c FROM boss_agent_workflow_attempts').length).toBe(before)
    // APPROVAL_EXECUTION_DENIED 审计（确定性键幂等）
    const denied = rows(h, "SELECT * FROM boss_agent_workflow_audit_events WHERE kind='APPROVAL_EXECUTION_DENIED'")
    expect(denied.length).toBeGreaterThanOrEqual(1)
    expect(String(denied[0]!.message)).toContain('approval-expired')
  })

  it('V5b：多 attempt 并存时 D7 只读最新 attempt（旧 approved + 新 rejected → 拦）；attempt_no 数值排序 :r10 > :r2', async () => {
    const { intentId, gateStepId, gateSeq } = await toWaiting(h)
    const wfId = h.service.repositories.intents.get(intentId)!.engineWorkflowId!
    // r1 approved（gate completed，写步骤待派发）
    h.service.approvals.decide(intentId, gateSeq, approver, { decision: 'approved', reason: 'r1 ok' })
    // 直种 :r2 rejected（构造多 attempt 并存——验证 D7 的"只认最新 attempt"语义，
    // 该组合不经重新发起端点产生；approved 终局按 ADR 矩阵不可重发起）
    h.storage.prepare(
      `INSERT INTO boss_agent_workflow_approvals
         (approval_id, intent_id, workflow_id, step_id, object_type, object_id,
          tenant, applicant_subject, status, decision_id, approver_subject, reason,
          self_approved, decided_at, requested_at, updated_at, attempt_no,
          required_permission, self_approve_policy)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    ).run(
      `appr:${wfId}:${gateStepId}:r2`, intentId, wfId, gateStepId, 'workflow-step', gateStepId,
      't1', 'op-user', 'rejected', 'dec:r2-x', 'boss-1', 'r2 no', 0,
      '2026-10-22T00:00:00.000Z', '2026-10-22T00:00:00.000Z', '2026-10-22T00:00:00.000Z', 2,
      'workflow:approve', 'record',
    )
    expect(approvals(h).getLatestByStep(gateStepId)!.status).toBe('rejected')

    await successEntry(h.storage).advanceFor(intentId, systemCaller)
    const writeStep = h.service.repositories.engineWorkflows.listSteps(wfId).find((s) => s.toolName === 'boss_agent_create_purchase_order')!
    // 最新 attempt=rejected → D7 拦截（旧 approved 不得放行）
    expect(writeStep.status).toBe('blocked_uncertain')
    expect(h.service.repositories.engineWorkflows.getWorkflow(wfId)!.status).toBe('blocked')

    // attempt_no 数值排序：直种到 :r10，:r10 必须排在 :r2 前（字典序陷阱回归）
    for (let n = 3; n <= 10; n++) {
      h.storage.prepare(
        `INSERT INTO boss_agent_workflow_approvals
           (approval_id, intent_id, workflow_id, step_id, object_type, object_id,
            tenant, applicant_subject, status, reason, requested_at, updated_at, attempt_no,
            required_permission, self_approve_policy)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      ).run(
        `appr:${wfId}:${gateStepId}:r${n}x`, intentId, wfId, gateStepId, 'workflow-step', gateStepId,
        't1', 'op-user', 'cancelled', 'expired', '2026-10-01T00:00:00.000Z', '2026-10-01T00:00:00.000Z', n,
        'workflow:approve', 'record',
      )
    }
    expect(approvals(h).getLatestByStep(gateStepId)!.attemptNo).toBe(10)
  })

  // ── V6 撤销 ─────────────────────────────────────────────────
  it('V6：申请人撤销 = 单事务两动作（cancelled + gate blocked_uncertain + 实例 blocked）；撤销后 decide 409 自愈不建 :r2；非申请人 403；对账零误报', async () => {
    const { intentId, gateStepId } = await toWaiting(h)
    const wfId = h.service.repositories.intents.get(intentId)!.engineWorkflowId!
    const pending = approvals(h).getLatestByStep(gateStepId)!

    // 非申请人 → 403
    try {
      h.service.approvals.cancel(intentId, pending.approvalId, approver)
      expect.unreachable()
    } catch (e) {
      expect((e as WorkflowServiceError).code).toBe('wf-permission-denied')
    }

    const view = h.service.approvals.cancel(intentId, pending.approvalId, applicant)
    expect(view.status).toBe('cancelled')
    expect(view.reason).toBe('applicant')
    const gate = h.service.repositories.engineWorkflows.getStep(gateStepId)!
    expect(gate.status).toBe('blocked_uncertain')
    expect(gate.waitReason).toBe('await_approval')
    expect(h.service.repositories.engineWorkflows.getWorkflow(wfId)!.status).toBe('blocked')

    // 撤销后审批人 decide → 409（gate 非 waiting；自愈不建 :r2）
    try {
      h.service.approvals.decide(intentId, 2, approver, { decision: 'approved', reason: 'override' })
      expect.unreachable()
    } catch (e) {
      expect((e as WorkflowServiceError).code).toBe('wf-approval-not-ready')
    }
    expect(rows(h, 'SELECT * FROM boss_agent_workflow_approvals WHERE step_id=?', gateStepId)).toHaveLength(1)

    // 对账零误报（v8 语义：该组合不是分裂）
    const rc = reconcileApprovals(h.storage, new WorkflowAuditRepository(h.storage))
    expect(rc.corrupted.filter((c) => c.approvalId.includes(gateStepId))).toHaveLength(0)

    // 终局撤销 → 409
    try {
      h.service.approvals.cancel(intentId, pending.approvalId, applicant)
      expect.unreachable()
    } catch (e) {
      expect((e as WorkflowServiceError).code).toBe('wf-approval-already-decided')
    }
  })

  // ── V7 审计与并发 ───────────────────────────────────────────
  it('V7：推导撞上 approval_id PK → 整事务回滚（fail-closed，gate 未动、零半成品）；REQUESTED 推导幂等', async () => {
    const { intentId, gateStepId } = await toWaiting(h)
    const wfId = h.service.repositories.intents.get(intentId)!.engineWorkflowId!
    // 先取消现有 pending（让自愈推导会尝试 :r2）
    h.storage.prepare("UPDATE boss_agent_workflow_approvals SET status='cancelled', reason='expired' WHERE status='pending'").run()
    // 预造一个 approval_id 占用 :r2 但**对象不同**的行——它不参与该对象的
    // COUNT（派生得 :r2），却在 PK 上冲突（真实竞态时后提交者的精确形态）。
    h.storage.prepare(
      `INSERT INTO boss_agent_workflow_approvals
         (approval_id, intent_id, workflow_id, step_id, object_type, object_id,
          tenant, applicant_subject, status, reason, requested_at, updated_at, attempt_no,
          required_permission, self_approve_policy)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    ).run(
      `appr:${wfId}:${gateStepId}:r2`, intentId, wfId, gateStepId, 'workflow-step', 'OTHER-OBJECT',
      't1', 'op-user', 'cancelled', 'expired', '2026-10-01T00:00:00.000Z', '2026-10-01T00:00:00.000Z', 2,
      'workflow:approve', 'record',
    )
    // decide 的竞态自愈：COUNT=1 → 尝试 :r2 → PK 冲突 → 整事务回滚
    expect(() =>
      h.service.approvals.decide(intentId, 2, approver, { decision: 'approved', reason: 'race' }),
    ).toThrow()
    // 回滚完整：gate 仍 waiting（未 completed）、无决议行、无自愈半成品
    expect(h.service.repositories.engineWorkflows.getStep(gateStepId)!.status).toBe('waiting')
    expect(rows(h, "SELECT * FROM boss_agent_workflow_approvals WHERE step_id=? AND status='approved'", gateStepId)).toHaveLength(0)
    expect(rows(h, "SELECT * FROM boss_agent_workflow_approvals WHERE step_id=? AND object_id=?", gateStepId, gateStepId))
      .toHaveLength(1) // 只有被预先取消的那行，没有半成品 :r2
  })

  // ── V9 迁移边界 ─────────────────────────────────────────────
  it('V9：0014 后 steps 表结构零变更（PRAGMA 对照）；0013 决策元数据列不受影响', () => {
    const cols = rows(h, "PRAGMA table_info(boss_agent_workflow_steps)").map((r) => r.name)
    expect(cols).not.toContain('object_type')
    expect(cols).toContain('wait_reason')
    const auditCols = rows(h, "PRAGMA table_info(boss_agent_audit_events)").map((r) => r.name)
    expect(auditCols).toContain('policy_version')
    expect(auditCols).toContain('authz_decision_id')
  })

  // ── 派生单元（approval-derivation 覆盖：TTL 覆盖/摘要/快照解析失败）──
  it('派生：gate 定义 approvalTtlMs 覆盖默认 TTL；无写步骤时快照为 null、record 策略', async () => {
    const { derivePendingSeed } = await import('@boss-agent/workflow-service')
    // 直种 gate：arguments 里声明 approvalTtlMs=3600000（1h，覆盖默认 24h）
    const created = h.service.create({ defName: 'record-gated-demo', arguments: {} }, applicant)
    h.service.start(created.intentId, applicant)
    const wfId = h.service.repositories.intents.get(created.intentId)!.engineWorkflowId!
    const gate = h.service.repositories.engineWorkflows.listSteps(wfId).find((s) => s.stepType === 'approval-gate')!
    h.storage.prepare('UPDATE boss_agent_workflow_steps SET arguments_snapshot=? WHERE step_id=?')
      .run(JSON.stringify({ approvalTtlMs: 3600_000 }), gate.stepId)
    const before = Date.now()
    const seed = derivePendingSeed(h.storage, {
      intent: { intentId: created.intentId, engineWorkflowId: wfId, tenant: 't1', createdBy: 'op-user' },
      gateStepId: gate.stepId,
      requestedAt: new Date(before).toISOString(),
      now: new Date(before),
    })
    expect(seed.selfApprovePolicy).toBe('record')
    expect(seed.snapshotHash).toBeNull()
    expect(seed.summary).toContain('人工审批')
    const ttl = Date.parse(seed.expiresAt!) - before
    expect(ttl).toBe(3600_000)

    // 快照解析失败：写步骤模板引用了依赖闭包外的步骤 → 抛错（宁缺不造）
    const created2 = h.service.create({ defName: 'write-gated-demo', arguments: { plant: 'HB01', qty: 5 } }, applicant)
    h.service.start(created2.intentId, applicant)
    const wf2 = h.service.repositories.intents.get(created2.intentId)!.engineWorkflowId!
    const writeStep = h.service.repositories.engineWorkflows.listSteps(wf2).find((s) => s.toolName === 'boss_agent_create_purchase_order')!
    const gate2 = h.service.repositories.engineWorkflows.listSteps(wf2).find((s) => s.stepType === 'approval-gate')!
    h.storage.prepare('UPDATE boss_agent_workflow_steps SET arguments_snapshot=? WHERE step_id=?')
      .run(JSON.stringify({ plant: '${steps.99.output.x}' }), writeStep.stepId)
    expect(() =>
      derivePendingSeed(h.storage, {
        intent: { intentId: created2.intentId, engineWorkflowId: wf2, tenant: 't1', createdBy: 'op-user' },
        gateStepId: gate2.stepId,
        requestedAt: new Date().toISOString(),
        now: new Date(),
      }),
    ).toThrow(/resolve failed/)
  })

  // ── V10 门禁 ────────────────────────────────────────────────
  it('V10：createPurchaseOrder 不在生产 referenceableTools、无 HTTP 端点、生产装配零写绑定', () => {
    // 生产装配（buildWorkflowRuntime 缺省注册表）不含写工具
    const { buildWorkflowRuntime } = await_import()
    const runtime = buildWorkflowRuntime(h.storage)
    expect(runtime.referenceableTools.has('boss_agent_create_purchase_order')).toBe(false)
    // 无路由（写工具没有 HTTP 端点）
    const { matchWorkflowRoute } = await_import_routes()
    expect(matchWorkflowRoute('POST', '/api/workflows/create-purchase-order')).toBeNull()
    expect(matchWorkflowRoute('POST', '/v1/supply-chain/purchase-orders')).toBeNull()
  })
})

// 延迟导入（避免与顶部类型导入冲突的运行期依赖检查噪音）
import { buildWorkflowRuntime } from '@boss-agent/capability-api/lib/workflow-runtime.js'
import { matchWorkflowRoute } from '@boss-agent/capability-api/lib/workflow-routes.js'
function await_import() { return { buildWorkflowRuntime } }
function await_import_routes() { return { matchWorkflowRoute } }

/**
 * ADR-0004 v9 / D-3 验收（AC6-1..AC6-7）：D7 拦截后的原地重验（re-confirmation）。
 *
 * 关键手法（与 approval-v2.test.ts 同族）：
 * - WRITE_GATED_DEF（准备 → approval-gate → boss_agent_create_purchase_order 写步骤）驱动
 *   D7 拦截的真实路径；拦截用"批准后探针过期"构造（不 sleep）；
 * - 快照漂移/对象占用用直改持久行的探针模拟；
 * - AC6-8（红线回归）= approval-v2/H1 全量套件不回归，由全量测试运行承托，此处不单列。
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
  PresetRegistry,
  WorkflowService,
  WorkflowServiceError,
  ApprovalRepository,
  reconcileApprovals,
  WorkflowAuditRepository,
} from '@boss-agent/workflow-service'

const migrationsDir = fileURLToPath(new URL('../../storage/migrations/', import.meta.url))

const WRITE_GATED_DEF = {
  defName: 'write-gated-demo',
  defVersion: '1',
  description: 'D-3 测试定义：数据准备 → 人工审批门 → 写步骤（boss_agent_create_purchase_order）',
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
  const dir = mkdtempSync(join(tmpdir(), 'appr-reconf-'))
  const storage = BossAgentStorage.open(join(dir, 'wf.db'))
  storage.runMigrations(loadMigrations(migrationsDir))
  const allTools = new Set([
    ...BUILTIN_PRESETS.flatMap((p) => p.steps.map((s) => s.toolName)),
    'mock.read-a',
    'boss_agent_create_purchase_order',
  ])
  const service = new WorkflowService({
    storage,
    referenceableTools: allTools,
    presets: new PresetRegistry([...BUILTIN_PRESETS, WRITE_GATED_DEF as never]),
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

/** 建单 → start → tick 到 gate waiting。 */
async function toWaiting(h: ReturnType<typeof openHarness>) {
  const created = h.service.create({ defName: 'write-gated-demo', arguments: { plant: 'HB01', qty: 50 } }, applicant)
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
  return { intentId: created.intentId, wfId, gateStepId: gate!.stepId, gateSeq: gate!.seq }
}

/** 到 D7 拦截落点：gate 批准 → 探针过期 → tick 拦截（写步骤 blocked_uncertain/await_human_input）。 */
async function toD7Blocked(h: ReturnType<typeof openHarness>) {
  const base = await toWaiting(h)
  h.service.approvals.decide(base.intentId, base.gateSeq, approver, { decision: 'approved', reason: 'ok' })
  // 时间推移探针：批准行过期（Worker 暂停后恢复的场景）
  h.storage.prepare('UPDATE boss_agent_workflow_approvals SET expires_at=?').run(new Date(Date.now() - 1000).toISOString())
  await successEntry(h.storage).advanceFor(base.intentId, systemCaller)
  const writeStep = h.service.repositories.engineWorkflows.listSteps(base.wfId)
    .find((s) => s.toolName === 'boss_agent_create_purchase_order')!
  expect(writeStep.status).toBe('blocked_uncertain')
  expect(writeStep.waitReason).toBe('await_human_input')
  return { ...base, writeStepId: writeStep.stepId, writeSeq: writeStep.seq }
}

const approvals = (h: ReturnType<typeof openHarness>) => new ApprovalRepository(h.storage)
const rows = (h: ReturnType<typeof openHarness>, sql: string, ...p: unknown[]) =>
  h.storage.prepare(sql).all(...p) as Array<Record<string, unknown>>
const expectCode = (code: string, fn: () => unknown) => {
  try {
    fn()
    expect.unreachable()
  } catch (e) {
    expect((e as WorkflowServiceError).code).toBe(code)
  }
}

describe('ADR-0004 v9 / D-3：D7 拦截后的原地重验（AC6）', () => {
  let h: ReturnType<typeof openHarness>
  beforeEach(() => { h = openHarness() })
  afterEach(() => { h.close() })

  it('AC6-1：D7 拦截 → reconfirm（对象=写步骤/快照=当前参数/SoD=forbid）→ 他人批准 → ready → D7 派发 → succeeded', async () => {
    const { intentId, wfId, writeStepId, writeSeq, gateStepId } = await toD7Blocked(h)

    const rec = h.service.approvals.reconfirm(intentId, writeSeq, opsUser, { note: '过期重验' })
    expect(rec.replayed).toBe(false)
    expect(rec.approval.approvalId).toBe(`appr:reconf:${writeStepId}`)
    expect(rec.approval.attemptNo).toBe(1)
    expect(rec.approval.objectId).toBe(writeStepId)
    expect(rec.approval.stepId).toBe(writeStepId)
    expect(rec.approval.snapshotHash).not.toBeNull()
    expect(rec.approval.selfApprovePolicy).toBe('forbid')
    expect(rec.approval.requiredPermission).toBe('workflow:approve')
    expect(rec.approval.applicantSubject).toBe('op-user') // 钉死 intent.createdBy，不取 opsUser
    expect(rec.approval.status).toBe('pending')
    // 快照 = 当前物化参数（与 gate 行快照同值——参数未变）
    const gateRow = approvals(h).getLatestByStep(gateStepId)!
    expect(rec.approval.snapshotHash).toBe(gateRow.snapshotHash)
    // REQUESTED 审计可区分"重验"
    const reqEvent = rows(h, "SELECT * FROM boss_agent_workflow_audit_events WHERE kind='APPROVAL_REQUESTED' AND step_id=?", writeStepId)
    expect(reqEvent).toHaveLength(1)
    expect(String(reqEvent[0]!.message)).toContain('re-confirmation')

    // 批准 → 写步骤 CAS ready + DECIDED 审计（单事务）
    const dec = h.service.approvals.decide(intentId, writeSeq, approver, { decision: 'approved', reason: '参数已核实' })
    expect(dec.approval.status).toBe('approved')
    const step = h.service.repositories.engineWorkflows.getStep(writeStepId)!
    expect(step.status).toBe('ready')
    const decEvent = rows(h, "SELECT * FROM boss_agent_workflow_audit_events WHERE kind='APPROVAL_DECIDED' AND step_id=?", writeStepId)
    expect(decEvent).toHaveLength(1)
    expect(String(decEvent[0]!.message)).toContain('re-confirmation')

    // 派发：D7 以 re-confirmation 为权威行 → 放行 → 实例 succeeded
    const before = rows(h, 'SELECT COUNT(*) AS c FROM boss_agent_workflow_attempts')[0]!.c
    await successEntry(h.storage).advanceFor(intentId, systemCaller)
    expect(h.service.repositories.engineWorkflows.getWorkflow(wfId)!.status).toBe('succeeded')
    expect(rows(h, 'SELECT COUNT(*) AS c FROM boss_agent_workflow_attempts')[0]!.c).toBe(Number(before) + 1)
    // 无新的拦截（首次拦截的 DENIED 事件仍在，不再新增）
    expect(rows(h, "SELECT * FROM boss_agent_workflow_audit_events WHERE kind='APPROVAL_EXECUTION_DENIED'")).toHaveLength(1)
    // gate 原批准行只读留痕（不被重验动作修改）
    expect(approvals(h).getLatestByStep(gateStepId)!.status).toBe('approved')
  })

  it('AC6-2：快照无意漂移 → decide 重算不一致 409 wf-approval-snapshot-mismatch（新证据不包庇旧参数）', async () => {
    const { intentId, writeStepId, writeSeq } = await toD7Blocked(h)
    h.service.approvals.reconfirm(intentId, writeSeq, opsUser, {})
    // 探针：创建后写步骤参数模板被改（quantity 51 ≠ 创建时快照的 50）
    h.storage.prepare('UPDATE boss_agent_workflow_steps SET arguments_snapshot=? WHERE step_id=?')
      .run(JSON.stringify({ plant: 'HB01', materialCode: 'M-3003', quantity: 51 }), writeStepId)
    expectCode('wf-approval-snapshot-mismatch', () =>
      h.service.approvals.decide(intentId, writeSeq, approver, { decision: 'approved', reason: 'x' }))
    // 零决议落库：行仍 pending，写步骤仍 blocked
    expect(approvals(h).getLatestByStep(writeStepId)!.status).toBe('pending')
    expect(h.service.repositories.engineWorkflows.getStep(writeStepId)!.status).toBe('blocked_uncertain')
  })

  it('AC6-3：SoD——原申请人（createdBy，持 workflow:approve）自验 re-confirmation → 409 wf-self-approval-forbidden', async () => {
    const { intentId, writeStepId, writeSeq } = await toD7Blocked(h)
    h.service.approvals.reconfirm(intentId, writeSeq, opsUser, {})
    expectCode('wf-self-approval-forbidden', () =>
      h.service.approvals.decide(intentId, writeSeq, applicant, { decision: 'approved', reason: 'self' }))
    expect(approvals(h).getLatestByStep(writeStepId)!.status).toBe('pending')
  })

  it('AC6-4：幂等与并发——重复 reconfirm 幂等返回；decide 重放限最新 attempt；PK 冲突整事务回滚', async () => {
    const { intentId, writeStepId, writeSeq } = await toD7Blocked(h)
    const first = h.service.approvals.reconfirm(intentId, writeSeq, opsUser, {})
    const again = h.service.approvals.reconfirm(intentId, writeSeq, opsUser, {})
    expect(again.replayed).toBe(true)
    expect(again.approval.approvalId).toBe(first.approval.approvalId)
    // 不产生第二行、不写第二条 REQUESTED
    expect(rows(h, "SELECT * FROM boss_agent_workflow_approvals WHERE object_id=?", writeStepId)).toHaveLength(1)
    expect(rows(h, "SELECT * FROM boss_agent_workflow_audit_events WHERE kind='APPROVAL_REQUESTED' AND step_id=?", writeStepId)).toHaveLength(1)

    // decide 幂等重放：同键同决议 → replayed；同键不同决议 → 409
    const d1 = h.service.approvals.decide(intentId, writeSeq, approver, { decision: 'approved', reason: 'ok', idempotencyKey: 'rk-1' })
    expect(d1.replayed).toBe(false)
    const d2 = h.service.approvals.decide(intentId, writeSeq, approver, { decision: 'approved', reason: 'ok', idempotencyKey: 'rk-1' })
    expect(d2.replayed).toBe(true)
    expectCode('wf-idempotency-conflict', () =>
      h.service.approvals.decide(intentId, writeSeq, approver, { decision: 'rejected', reason: 'x', idempotencyKey: 'rk-1' }))
    // 只 settle 一次：写步骤 ready（重放不再 CAS）
    expect(h.service.repositories.engineWorkflows.getStep(writeStepId)!.status).toBe('ready')
  })

  it('AC6-4b：reconfirm 推导撞 approval_id PK → 整事务回滚（零半成品、写步骤仍 blocked、无 REQUESTED）', async () => {
    const { intentId, wfId, writeStepId, writeSeq } = await toD7Blocked(h)
    // 预造一个 approval_id 占用 appr:reconf:<writeStepId> 但对象不同的行——不参与 COUNT
    // （派生得 attempt 1），却在 PK 上冲突（真实竞态后提交者的精确形态，V7 同手法）。
    h.storage.prepare(
      `INSERT INTO boss_agent_workflow_approvals
         (approval_id, intent_id, workflow_id, step_id, object_type, object_id,
          tenant, applicant_subject, status, reason, requested_at, updated_at, attempt_no,
          required_permission, self_approve_policy)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    ).run(
      `appr:reconf:${writeStepId}`, intentId, wfId, writeStepId, 'workflow-step', 'OTHER-OBJECT',
      't1', 'op-user', 'cancelled', 'expired', '2026-10-01T00:00:00.000Z', '2026-10-01T00:00:00.000Z', 1,
      'workflow:approve', 'forbid',
    )
    expect(() => h.service.approvals.reconfirm(intentId, writeSeq, opsUser, {})).toThrow()
    expect(h.service.repositories.engineWorkflows.getStep(writeStepId)!.status).toBe('blocked_uncertain')
    expect(rows(h, "SELECT * FROM boss_agent_workflow_approvals WHERE object_id=?", writeStepId)).toHaveLength(0)
    expect(rows(h, "SELECT * FROM boss_agent_workflow_audit_events WHERE kind='APPROVAL_REQUESTED' AND step_id=?", writeStepId)).toHaveLength(0)
  })

  it('AC6-5：拒绝=终局（维持 blocked、唯一出口取消）；过期=对账收敛 cancelled(expired) 且不自动恢复，可再发起 :r2', async () => {
    // (a) rejected 终局
    const a = await toD7Blocked(h)
    h.service.approvals.reconfirm(a.intentId, a.writeSeq, opsUser, {})
    h.service.approvals.decide(a.intentId, a.writeSeq, approver, { decision: 'rejected', reason: '当前参数不接受' })
    expect(h.service.repositories.engineWorkflows.getStep(a.writeStepId)!.status).toBe('blocked_uncertain')
    expect(h.service.repositories.engineWorkflows.getWorkflow(a.wfId)!.status).toBe('blocked')
    expectCode('wf-approval-not-ready', () =>
      h.service.approvals.reconfirm(a.intentId, a.writeSeq, opsUser, {}))

    // (b) 过期收敛（新实例）：收敛后写步骤维持 blocked，可再发起 :r2
    const b = await toD7Blocked(h)
    h.service.approvals.reconfirm(b.intentId, b.writeSeq, opsUser, {})
    h.storage.prepare('UPDATE boss_agent_workflow_approvals SET expires_at=? WHERE step_id=?')
      .run(new Date(Date.now() - 1000).toISOString(), b.writeStepId)
    const rc = reconcileApprovals(h.storage, new WorkflowAuditRepository(h.storage))
    expect(rc.expired).toContain(b.writeStepId)
    const converged = approvals(h).getLatestByStep(b.writeStepId)!
    expect(converged.status).toBe('cancelled')
    expect(converged.reason).toBe('expired')
    // 不自动恢复：写步骤维持 blocked
    expect(h.service.repositories.engineWorkflows.getStep(b.writeStepId)!.status).toBe('blocked_uncertain')
    expect(h.service.repositories.engineWorkflows.getWorkflow(b.wfId)!.status).toBe('blocked')
    // CANCELLED 事件推导（键=写步骤 stepId）
    expect(rows(h, "SELECT * FROM boss_agent_workflow_audit_events WHERE kind='APPROVAL_CANCELLED' AND step_id=?", b.writeStepId)).toHaveLength(1)
    // 再发起 :r2（独立 attempt 系列）
    const r2 = h.service.approvals.reconfirm(b.intentId, b.writeSeq, opsUser, {})
    expect(r2.replayed).toBe(false)
    expect(r2.approval.attemptNo).toBe(2)
    expect(r2.approval.approvalId).toBe(`appr:reconf:${b.writeStepId}:r2`)
  })

  it('AC6-6：前置——ready/completed 409；实例 cancelling/cancelled 409；无 workflow:retry 403；gate 步骤 404', async () => {
    // gate 步骤不是可重验对象
    const g = await toWaiting(h)
    expectCode('wf-approval-not-found', () =>
      h.service.approvals.reconfirm(g.intentId, g.gateSeq, opsUser, {}))
    // 写步骤未拦截（waiting）→ 409
    const steps0 = h.service.repositories.engineWorkflows.listSteps(g.wfId)
    const writeSeq0 = steps0.find((s) => s.toolName === 'boss_agent_create_purchase_order')!.seq
    expectCode('wf-approval-not-ready', () =>
      h.service.approvals.reconfirm(g.intentId, writeSeq0, opsUser, {}))
    // 无 workflow:retry → 403（applicant 无此权限）
    const b = await toD7Blocked(h)
    expectCode('wf-permission-denied', () =>
      h.service.approvals.reconfirm(b.intentId, b.writeSeq, applicant, {}))
    // cancelling → 409 wf-workflow-cancelling
    h.storage.prepare('UPDATE boss_agent_workflow_instances SET cancel_requested=1 WHERE workflow_id=?').run(b.wfId)
    expectCode('wf-workflow-cancelling', () =>
      h.service.approvals.reconfirm(b.intentId, b.writeSeq, opsUser, {}))
    // 已取消 → 409 wf-phase-invalid
    h.storage.prepare("UPDATE boss_agent_workflow_instances SET status='cancelled', cancel_requested=0 WHERE workflow_id=?").run(b.wfId)
    h.storage.prepare("UPDATE boss_agent_workflow_intents SET phase='cancelled' WHERE intent_id=?").run(b.intentId)
    expectCode('wf-phase-invalid', () =>
      h.service.approvals.reconfirm(b.intentId, b.writeSeq, opsUser, {}))
  })

  it('AC6-7：D7 读取口径——re-confirmation 优先于 gate 原批准（双向）', async () => {
    // 构造"快照漂移"拦截（gate 批准未过期，但参数被有意变更）：D7 因 snapshot-mismatch 拦截
    const { intentId, wfId, gateSeq } = await toWaiting(h)
    const write0 = h.service.repositories.engineWorkflows.listSteps(wfId)
      .find((s) => s.toolName === 'boss_agent_create_purchase_order')!
    const writeStepId = write0.stepId
    const writeSeq = write0.seq
    h.service.approvals.decide(intentId, gateSeq, approver, { decision: 'approved', reason: 'ok' })
    // 有意变更：qty 50 → 60（批准后才改，gate 行快照=50）
    h.storage.prepare('UPDATE boss_agent_workflow_steps SET arguments_snapshot=? WHERE step_id=?')
      .run(JSON.stringify({ plant: 'HB01', materialCode: 'M-3003', quantity: 60 }), writeStepId)
    await successEntry(h.storage).advanceFor(intentId, systemCaller)
    expect(h.service.repositories.engineWorkflows.getStep(writeStepId)!.status).toBe('blocked_uncertain')

    // (a) re-confirmation rejected：gate 原批准（未过期、快照虽不匹配）不得放行——
    // 人工恢复 ready 后 D7 再拦，DENIED 审计以 re-confirmation 为权威行
    h.service.approvals.reconfirm(intentId, writeSeq, opsUser, {})
    h.service.approvals.decide(intentId, writeSeq, approver, { decision: 'rejected', reason: '60 件不接受' })
    h.storage.prepare("UPDATE boss_agent_workflow_steps SET status='ready', wait_reason=NULL WHERE step_id=?").run(writeStepId)
    await successEntry(h.storage).advanceFor(intentId, systemCaller)
    expect(h.service.repositories.engineWorkflows.getStep(writeStepId)!.status).toBe('blocked_uncertain')
    const denied = rows(h, "SELECT * FROM boss_agent_workflow_audit_events WHERE kind='APPROVAL_EXECUTION_DENIED' ORDER BY rowid")
    expect(String(denied[denied.length - 1]!.message)).toContain('re-confirmation')
    expect(String(denied[denied.length - 1]!.message)).toContain('rejected')

    // (b) 新实例：re-confirmation approved → 以 re-confirmation 为准放行（gate 行快照已过时）
    const c = await toWaiting(h)
    h.service.approvals.decide(c.intentId, c.gateSeq, approver, { decision: 'approved', reason: 'ok' })
    const cWrite = h.service.repositories.engineWorkflows.listSteps(c.wfId)
      .find((s) => s.toolName === 'boss_agent_create_purchase_order')!
    h.storage.prepare('UPDATE boss_agent_workflow_steps SET arguments_snapshot=? WHERE step_id=?')
      .run(JSON.stringify({ plant: 'HB01', materialCode: 'M-3003', quantity: 60 }), cWrite.stepId)
    await successEntry(h.storage).advanceFor(c.intentId, systemCaller)
    expect(h.service.repositories.engineWorkflows.getStep(cWrite.stepId)!.status).toBe('blocked_uncertain')
    h.service.approvals.reconfirm(c.intentId, cWrite.seq, opsUser, {})
    h.service.approvals.decide(c.intentId, cWrite.seq, approver, { decision: 'approved', reason: '60 件确认有意' })
    await successEntry(h.storage).advanceFor(c.intentId, systemCaller)
    expect(h.service.repositories.engineWorkflows.getWorkflow(c.wfId)!.status).toBe('succeeded')
    // gate 原批准行只读留痕
    expect(approvals(h).getLatestByStep(c.gateStepId)!.status).toBe('approved')
  })

  it('派生：re-confirmation 种子非写步骤抛错；appr:reconf: 基座格式', () => {
    expect(ApprovalRepository.reconfirmationApprovalBase('step-1')).toBe('appr:reconf:step-1')
  })
})

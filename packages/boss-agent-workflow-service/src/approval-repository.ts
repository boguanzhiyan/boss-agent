import type { BossAgentStorage } from '@boss-agent/storage'
import type { Tx } from '@boss-agent/audit'

/** 审批实体状态。 */
export type ApprovalStatus = 'pending' | 'approved' | 'cancelled' | 'rejected'

/** 审批对象类型（ADR-0004 §3.1；tool-call 为预留，本期不接线）。 */
export type ApprovalObjectType = 'workflow-step' | 'tool-call'

/** 自审策略（ADR-0004 §5.2）：forbid = 高风险写操作禁止自审；record = 允许但记录。 */
export type SelfApprovePolicy = 'forbid' | 'record'

export interface ApprovalRow {
  approvalId: string
  intentId: string
  workflowId: string
  stepId: string | null
  /** ADR-0004 v2 对象模型（迁移 0014 起）。 */
  objectType: ApprovalObjectType
  objectId: string | null
  /** 人读业务摘要（≤200 字）。 */
  summary: string | null
  /** 被守护写步骤的运行期物化参数哈希（canonicalHash）；NULL = 首次触及补算。 */
  snapshotHash: string | null
  /** 过期时刻（ISO）；NULL = 终局行或遗留。 */
  expiresAt: string | null
  requiredPermission: string
  selfApprovePolicy: SelfApprovePolicy
  /** attempt 序号（首期 1；重新发起 :r<n>）。 */
  attemptNo: number
  /** ADR-0002 撤权校验预留（本期恒 NULL）。 */
  authzVersion: number | null
  tenant: string
  applicantSubject: string
  status: ApprovalStatus
  decisionId: string | null
  approverSubject: string | null
  reason: string | null
  selfApproved: boolean | null
  decidedAt: string | null
  requestedAt: string
  updatedAt: string
}

interface ApprovalRowDb {
  approval_id: string
  intent_id: string
  workflow_id: string
  step_id: string | null
  object_type: ApprovalObjectType
  object_id: string | null
  summary: string | null
  snapshot_hash: string | null
  expires_at: string | null
  required_permission: string
  self_approve_policy: SelfApprovePolicy
  attempt_no: number
  authz_version: number | null
  tenant: string
  applicant_subject: string
  status: ApprovalStatus
  decision_id: string | null
  approver_subject: string | null
  reason: string | null
  self_approved: number | null
  decided_at: string | null
  requested_at: string
  updated_at: string
}

function mapRow(r: ApprovalRowDb): ApprovalRow {
  return {
    approvalId: r.approval_id,
    intentId: r.intent_id,
    workflowId: r.workflow_id,
    stepId: r.step_id,
    objectType: r.object_type,
    objectId: r.object_id,
    summary: r.summary,
    snapshotHash: r.snapshot_hash,
    expiresAt: r.expires_at,
    requiredPermission: r.required_permission,
    selfApprovePolicy: r.self_approve_policy,
    attemptNo: r.attempt_no,
    authzVersion: r.authz_version,
    tenant: r.tenant,
    applicantSubject: r.applicant_subject,
    status: r.status,
    decisionId: r.decision_id,
    approverSubject: r.approver_subject,
    reason: r.reason,
    selfApproved: r.self_approved === null ? null : r.self_approved === 1,
    decidedAt: r.decided_at,
    requestedAt: r.requested_at,
    updatedAt: r.updated_at,
  }
}

export interface GateRef {
  intentId: string
  workflowId: string
  stepId: string
  tenant: string
  applicantSubject: string
}

export interface DecideInput extends GateRef {
  approvalId: string
  decision: 'approved' | 'rejected'
  decisionId: string
  approverSubject: string
  reason: string
  selfApproved: boolean
}

/** pending 种子的派生字段（approval-derivation 产出；不由客户端/定义侧传入）。 */
export interface PendingSeed extends GateRef {
  requestedAt: string
  summary: string | null
  snapshotHash: string | null
  expiresAt: string | null
  requiredPermission: string
  selfApprovePolicy: SelfApprovePolicy
  /**
   * approval_id 系列基座覆盖（re-confirmation 用 `appr:reconf:<writeStepId>`）；
   * 缺省按 gate 系列 approvalIdForAttempt(workflowId, stepId, attemptNo) 推导。
   * 只传基座不传全 ID：attempt 序号在事务内派生，调用方无法预知，外传全 ID
   * 会与并发派生脱节（后缀由本类统一追加）。
   */
  approvalIdBase?: string
}

/**
 * 审批实体仓储（H1 → ADR-0004 v2）。
 * - pending 由步骤事实推导（upsertPending，幂等；attempt 序号事务内派生）；
 * - 终局只由 decideTx 写入（与步骤 CAS、DECIDED 审计同事务）；
 * - cancelPendingTx 只改 pending 行（携带 reason），终局行零影响；
 * - 读取一律 getLatestByStep（attempt_no 数值排序）——多 attempt 并存时
 *   旧行只读留痕，"最新 attempt" 是唯一权威（ADR §7）。
 */
export class ApprovalRepository {
  constructor(private readonly storage: BossAgentStorage) {}

  /** attempt-1 的确定性 ID（与 H1 完全一致，审计键跨迁移连续）。 */
  static approvalId(workflowId: string, stepId: string): string {
    return `appr:${workflowId}:${stepId}`
  }

  /** 第 n 次请求的确定性 ID：n=1 与 H1 同格式；n>1 带 :r<n> 后缀。 */
  static approvalIdForAttempt(workflowId: string, stepId: string, attemptNo: number): string {
    return ApprovalRepository.idForAttempt(ApprovalRepository.approvalId(workflowId, stepId), attemptNo)
  }

  /** 基座 + attempt 后缀（n=1 无后缀；gate 与 re-confirmation 共用）。 */
  private static idForAttempt(base: string, attemptNo: number): string {
    return attemptNo <= 1 ? base : `${base}:r${attemptNo}`
  }

  /**
   * re-confirmation 系列基座（ADR-0004 v9/D-3）：以被拦截写步骤本身为对象，
   * 前缀 `appr:reconf:` 与 gate 审批系列（appr:<wf>:<step>）命名空间隔离。
   * 完整 ID 由 upsertPendingTx 按事务内派生的 attemptNo 追加 :r<n> 后缀。
   */
  static reconfirmationApprovalBase(writeStepId: string): string {
    return `appr:reconf:${writeStepId}`
  }

  /**
   * 由 waiting gate 步骤事实 upsert pending；已是终局/取消时不改。
   * attempt 序号在事务内按同对象既有行数派生（COUNT+1）；active pending 唯一
   * 由部分唯一索引兜底（并发推导同序号时后提交者撞 approval_id PK →
   * 事务回滚，由调用方下一轮重试——不静默降级、不跳号伪装，ADR §4.2）。
   */
  upsertPendingTx(tx: Tx, ref: PendingSeed): ApprovalRow | null {
    // attempt 序号按（object_type, object_id）事务内派生——gate 与 re-confirmation
    // 的 object_id 不同（gate stepId vs 写步骤 stepId），系列天然隔离。
    const count = (
      tx
        .prepare('SELECT COUNT(*) AS c FROM boss_agent_workflow_approvals WHERE object_type=? AND object_id=?')
        .get('workflow-step', ref.stepId) as { c: number }
    ).c
    const attemptNo = count + 1
    const approvalId = ref.approvalIdBase !== undefined
      ? ApprovalRepository.idForAttempt(ref.approvalIdBase, attemptNo)
      : ApprovalRepository.approvalIdForAttempt(ref.workflowId, ref.stepId, attemptNo)
    tx.prepare(
      `INSERT INTO boss_agent_workflow_approvals
        (approval_id,intent_id,workflow_id,step_id,object_type,object_id,summary,
         snapshot_hash,expires_at,required_permission,self_approve_policy,attempt_no,
         tenant,applicant_subject,status,requested_at,updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,'pending',?,?)
       ON CONFLICT(object_type, object_id) WHERE status='pending' DO NOTHING`,
    ).run(
      approvalId, ref.intentId, ref.workflowId, ref.stepId, 'workflow-step', ref.stepId,
      ref.summary, ref.snapshotHash, ref.expiresAt, ref.requiredPermission,
      ref.selfApprovePolicy, attemptNo, ref.tenant, ref.applicantSubject,
      ref.requestedAt, ref.requestedAt,
    )
    return this.getLatestByStepTx(tx, ref.stepId)
  }

  /** 取消收敛：仅把 pending 审批行置 cancelled 并写 reason；终局行影响 0 行。 */
  cancelPendingTx(tx: Tx, approvalId: string, reason: string, nowIso: string): boolean {
    const changed = tx.prepare(
      `UPDATE boss_agent_workflow_approvals
         SET status='cancelled', reason=?, updated_at=?
       WHERE approval_id=? AND status='pending'`,
    ).run(reason, nowIso, approvalId)
    return changed.changes === 1
  }

  /**
   * 决议终局写入（CAS）。仅在 pending 时生效；返回终局行，状态非 pending
   * （已决议/已取消）时返回 null，由调用方映射 409。
   * 租户内 decision_id 冲突由唯一索引抛错，调用方映射 wf-idempotency-conflict。
   * v2 起按 approval_id 定位（同一步骤多 attempt 并存时不再误伤）。
   */
  decideTx(tx: Tx, input: DecideInput, nowIso: string): ApprovalRow | null {
    const changed = tx.prepare(
      `UPDATE boss_agent_workflow_approvals
         SET status=?, decision_id=?, approver_subject=?, reason=?,
             self_approved=?, decided_at=?, updated_at=?
       WHERE approval_id=? AND status='pending'`,
    ).run(
      input.decision, input.decisionId, input.approverSubject, input.reason,
      input.selfApproved ? 1 : 0, nowIso, nowIso, input.approvalId,
    )
    if (changed.changes !== 1) return null
    return this.getByApprovalIdTx(tx, input.approvalId)
  }

  /** 快照懒补算（0014 前既有行首次触及）：只填 NULL 的快照，不改其他字段。 */
  backfillSnapshotTx(tx: Tx, approvalId: string, snapshotHash: string, nowIso: string): void {
    tx.prepare(
      `UPDATE boss_agent_workflow_approvals SET snapshot_hash=?, updated_at=?
       WHERE approval_id=? AND snapshot_hash IS NULL`,
    ).run(snapshotHash, nowIso, approvalId)
  }

  getByApprovalIdTx(tx: Tx, approvalId: string): ApprovalRow | null {
    const row = tx
      .prepare<ApprovalRowDb>('SELECT * FROM boss_agent_workflow_approvals WHERE approval_id=?')
      .get(approvalId) as ApprovalRowDb | undefined
    return row ? mapRow(row) : null
  }

  /**
   * 最新 attempt（ADR §7：多行并存时唯一权威）。
   * attempt_no 数值排序——杜绝 `:r10` 字典序小于 `:r2` 的误读（安全复审建议）。
   */
  getLatestByStep(stepId: string): ApprovalRow | null {
    const row = this.storage
      .prepare<ApprovalRowDb>(
        `SELECT * FROM boss_agent_workflow_approvals WHERE step_id=?
         ORDER BY attempt_no DESC, approval_id DESC LIMIT 1`,
      )
      .get(stepId) as ApprovalRowDb | undefined
    return row ? mapRow(row) : null
  }

  getLatestByStepTx(tx: Tx, stepId: string): ApprovalRow | null {
    const row = tx
      .prepare<ApprovalRowDb>(
        `SELECT * FROM boss_agent_workflow_approvals WHERE step_id=?
         ORDER BY attempt_no DESC, approval_id DESC LIMIT 1`,
      )
      .get(stepId) as ApprovalRowDb | undefined
    return row ? mapRow(row) : null
  }

  /** 幂等重放查询：租户内按 decision_id 取终局决议。 */
  getByDecisionIdTx(tx: Tx, tenant: string, decisionId: string): ApprovalRow | null {
    const row = tx
      .prepare<ApprovalRowDb>('SELECT * FROM boss_agent_workflow_approvals WHERE tenant=? AND decision_id=?')
      .get(tenant, decisionId) as ApprovalRowDb | undefined
    return row ? mapRow(row) : null
  }

  listByIntentTx(tx: Tx, intentId: string, tenant: string): ApprovalRow[] {
    return tx
      .prepare<ApprovalRowDb>('SELECT * FROM boss_agent_workflow_approvals WHERE intent_id=? AND tenant=? ORDER BY attempt_no, requested_at')
      .all(intentId, tenant)
      .map(mapRow)
  }

  /** 恢复对账用：全部 waiting/await_approval gate 步骤（JOIN intents 取归属）。 */
  listWaitingGates(): Array<GateRef & { stepStatus: string; instanceCancelled: boolean; updatedAt: string }> {
    return this.storage
      .prepare<{
        intent_id: string
        engine_workflow_id: string
        step_id: string
        tenant: string
        created_by: string
        step_status: string
        cancel_requested: number
        updated_at: string
      }>(
        `SELECT i.intent_id, i.engine_workflow_id, s.step_id, i.tenant, i.created_by,
                s.status AS step_status, w.cancel_requested, s.updated_at
           FROM boss_agent_workflow_steps s
           JOIN boss_agent_workflow_intents i ON i.engine_workflow_id = s.workflow_id
           JOIN boss_agent_workflow_instances w ON w.workflow_id = s.workflow_id
          WHERE s.wait_reason='await_approval'`,
      )
      .all()
      .map((r) => ({
        intentId: r.intent_id,
        workflowId: r.engine_workflow_id,
        stepId: r.step_id,
        tenant: r.tenant,
        applicantSubject: r.created_by,
        stepStatus: r.step_status,
        instanceCancelled: r.cancel_requested === 1,
        updatedAt: r.updated_at,
      }))
  }

  /** 恢复对账：全部审批行（用于与步骤事实交叉核对分裂状态）。 */
  listAll(): ApprovalRow[] {
    return this.storage
      .prepare<ApprovalRowDb>('SELECT * FROM boss_agent_workflow_approvals')
      .all()
      .map(mapRow)
  }
}

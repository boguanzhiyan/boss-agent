/**
 * 服务层工作流意图（boss_agent_workflow_intents，迁移 0004）。
 *
 * phase 是"入场资格/取消收敛"状态，与引擎实例的派生状态分离（阶段 A 04 §1）。
 * 全部迁移用条件 UPDATE（CAS）；materializing 租约 owner+token fencing 状态写
 * （T3/T4），但不 fencing 引擎结构写（见 04 §3.2.1 竞态边界）。
 */

export type IntentPhase =
  | 'created'
  | 'materializing'
  | 'started'
  | 'start_failed'
  | 'cancel_requested'
  | 'cancelled'

export interface IntentRow {
  intentId: string
  defName: string
  defVersion: string
  tenant: string
  subject: string
  createdBy: string
  sessionId: string | null
  argumentsHash: string
  /** 规范化后的原始入参 JSON（仅只读查询白名单字段）；0005 起持久化。 */
  argumentsJson: string | null
  /** 发起者上下文快照（tenant/subject/permissions/dataScopes）；0006 起，供 Worker 以发起者范围执行。 */
  callerContextJson: string | null
  idempotencyKey: string | null
  toolBindingsJson: string | null
  phase: IntentPhase
  engineWorkflowId: string | null
  failureCode: string | null
  conflictDetail: string | null
  materializingOwner: string | null
  materializingToken: string | null
  materializingUntil: number | null
  createdAuditId: string | null
  createdAt: string
  startedAt: string | null
}

export interface CreateIntentInput {
  intentId: string
  defName: string
  defVersion: string
  tenant: string
  subject: string
  createdBy: string
  sessionId?: string | null
  argumentsHash: string
  /** 规范化原始入参 JSON（0005）。 */
  argumentsJson?: string | null
  /** 发起者上下文快照 JSON（0006，Worker 执行用）。 */
  callerContextJson?: string | null
  idempotencyKey?: string | null
  toolBindingsJson?: string | null
  createdAuditId?: string | null
}

/** create 的判别结果：新建 / 同键同参数幂等命中 / 同键异参冲突。 */
export type CreateResult =
  | { outcome: 'created'; intent: IntentRow }
  | { outcome: 'idempotent-replay'; intent: IntentRow }
  | { outcome: 'idempotency-conflict'; existingIntentId: string; existingArgumentsHash: string }

/** materializing 租约凭证（T2/T5 获得，T3/T4 必须出示）。 */
export interface MaterializationLease {
  owner: string
  token: string
  leaseUntil: number
}

/** CAS 迁移结果。 */
export type CasResult =
  | { changed: true; intent: IntentRow }
  | { changed: false; reason: 'phase-mismatch' | 'lease-mismatch' | 'not-found' }

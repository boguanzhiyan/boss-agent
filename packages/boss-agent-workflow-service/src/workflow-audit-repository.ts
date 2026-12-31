import type { BossAgentStorage } from '@boss-agent/storage'
import type { Tx } from '@boss-agent/audit'

/**
 * 工作流审计事件与缺口（boss_agent_workflow_audit_events / _audit_gaps，迁移 0004）。
 *
 * 事件表 append-only（DDL 触发器禁止 UPDATE/DELETE），event_key 为稳定业务键：
 * - A 类（生命周期）与服务表同事务写入，结构上不可能缺；
 * - B 类可由引擎持久化事实确定性重建（reconstructed=1）；
 * - C 类不可重建，只开缺口（04b §3）。
 */

/**
 * 工作流审计 kind 集中词表（H3-1 §7.1-10，唯一事实源）。
 * 新增 kind 必须登记于此：appendEvent/appendEventTx 的 kind 由派生联合
 * WorkflowAuditKind 约束，漏登记/拼写错误在 tsc 即失败。读模型（AuditEventRow）
 * 仍为 string，以容纳历史行。词表不得含重复字面量（测试断言）。
 */
export const WORKFLOW_AUDIT_KINDS = [
  // 审批实体（H1）
  'APPROVAL_REQUESTED',
  'APPROVAL_DECIDED',
  'APPROVAL_CANCELLED',
  // ADR-0004 D7：审批有效性派发前拦截
  'APPROVAL_EXECUTION_DENIED',
  // 尝试/步骤 B 类（可由引擎事实重建）
  'ATTEMPT_DISPATCHED',
  'ATTEMPT_RESULT',
  'AUTHORIZATION_DECISION',
  'STEP_OUTCOME',
  'STEP_BLOCKED',
  'STEP_FAILED',
  'STEP_CANCELLED',
  'STEP_CANCELLED_AFTER_FAILED_DISPATCH',
  // 对账
  'RECONCILIATION_OPENED',
  'RECONCILIATION_RESOLVED',
  // H3-1 §3.3/§3.4：终态证据对账的人工解除与旧库修复（C 类，不可重建）
  'WORKFLOW_RECONCILIATION_DISMISSED',
  'WORKFLOW_RECONCILIATION_REOPENED',
  'WORKFLOW_RECONCILIATION_REPLAYED',
  // 人工处置
  'MANUAL_RETRY',
  'MANUAL_SKIP',
  'MANUAL_RESOLVE',
  // 实例生命周期
  'WORKFLOW_CREATED',
  'WORKFLOW_STARTED',
  'WORKFLOW_START_FAILED',
  'WORKFLOW_CANCEL_REQUESTED',
  'WORKFLOW_CANCELLED',
  // Worker 诊断（C 类）
  'WORKER_TICK_ERROR',
  'WORKER_RECONCILE_ERROR',
  // H3-1 §4：迟到证据被接管状态围栏拦截（C 类诊断，不从状态重建）
  'EVIDENCE_SUPERSEDED',
  // H3-2 §3：实时推导连续失败跨阈值告警（C 类，确定性键，不每轮刷屏）
  'DERIVATION_FAILURE_BREAKER',
  // H3-2 §3.2-①：连失败计数/gap 记录事务自身也失败（best-effort 诊断）
  'DERIVATION_RECORD_FAILED',
  // H3-2 §7：补偿计划事实（B 类，可由补偿表重建）；人工确认/决议为 C 类（后续提交）
  'COMPENSATION_PLANNED',
  // H3-2 §7：补偿派发/结果/撤销/阻塞（B 类，从补偿两表确定性推导）
  'COMPENSATION_DISPATCHED',
  'COMPENSATION_RESULT',
  'COMPENSATION_REVOKED',
  'COMPENSATION_BLOCKED',
  // H3-2 §6.4：补偿人工操作（C 类，不可重建；键稳定保证重复操作不重复留痕）
  'COMPENSATION_PLAN_CONFIRMED',
  'COMPENSATION_ACTION_RETRIED',
  'COMPENSATION_ACTION_RESOLVED',
  'COMPENSATION_PLAN_DISMISSED',
] as const

export type WorkflowAuditKind = (typeof WORKFLOW_AUDIT_KINDS)[number]

export interface AuditEventInput {
  eventKey: string
  intentId?: string | null
  workflowId?: string | null
  stepId?: string | null
  callId?: string | null
  tenant: string
  subject: string
  kind: WorkflowAuditKind
  occurredAt: Date
  reconstructed?: 0 | 1
  denyCode?: string | null
  message?: string | null
  argumentsHash?: string | null
}

export interface AuditEventRow {
  eventKey: string
  intentId: string | null
  workflowId: string | null
  stepId: string | null
  callId: string | null
  tenant: string
  subject: string
  kind: string
  occurredAt: string
  reconstructed: 0 | 1
  denyCode: string | null
  message: string | null
  argumentsHash: string | null
}

export type GapStatus = 'open' | 'acknowledged'

export interface AuditGapRow {
  gapId: string
  intentId: string
  expectedEventKey: string | null
  scope: string | null
  reason: string
  detectedAt: string
  status: GapStatus
  acknowledgedBy: string | null
  acknowledgedAt: string | null
  acknowledgeReason: string | null
}

export interface OpenGapInput {
  gapId: string
  intentId: string
  expectedEventKey?: string | null
  scope?: string | null
  reason: string
  detectedAt?: Date
}

interface EventDb {
  event_key: string
  intent_id: string | null
  workflow_id: string | null
  step_id: string | null
  call_id: string | null
  tenant: string
  subject: string
  kind: string
  occurred_at: string
  reconstructed: 0 | 1
  deny_code: string | null
  message: string | null
  arguments_hash: string | null
}

interface GapDb {
  gap_id: string
  intent_id: string
  expected_event_key: string | null
  scope: string | null
  reason: string
  detected_at: string
  status: GapStatus
  acknowledged_by: string | null
  acknowledged_at: string | null
  acknowledge_reason: string | null
}

export class WorkflowAuditRepository {
  constructor(private readonly storage: BossAgentStorage) {}

  /**
   * 追加事件（event_key 主键）。返回是否新建：false 表示同键已存在（幂等重建/重放不重复）。
   * 表 append-only，本方法只 INSERT。
   */
  appendEvent(input: AuditEventInput, now: Date = input.occurredAt): boolean {
    return this.storage.transaction((tx) => this.appendEventTx(tx, input, now))
  }

  /** 事务内追加（A 类事件与服务表同事务，G7）；同键幂等返回 false。 */
  appendEventTx(tx: Tx, input: AuditEventInput, now: Date = input.occurredAt): boolean {
    const changed = tx
      .prepare(
        `INSERT INTO boss_agent_workflow_audit_events
           (event_key,intent_id,workflow_id,step_id,call_id,tenant,subject,kind,
            occurred_at,reconstructed,deny_code,message,arguments_hash)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)
         ON CONFLICT(event_key) DO NOTHING`,
      )
      .run(
        input.eventKey,
        input.intentId ?? null,
        input.workflowId ?? null,
        input.stepId ?? null,
        input.callId ?? null,
        input.tenant,
        input.subject,
        input.kind,
        now.toISOString(),
        input.reconstructed ?? 0,
        input.denyCode ?? null,
        input.message ?? null,
        input.argumentsHash ?? null,
      )
    return changed.changes === 1
  }

  getEvent(eventKey: string): AuditEventRow | null {
    const row = this.storage.prepare<EventDb>('SELECT * FROM boss_agent_workflow_audit_events WHERE event_key=?').get(eventKey)
    return row ? mapEvent(row) : null
  }

  listByIntent(intentId: string): AuditEventRow[] {
    return this.storage
      .prepare<EventDb>(
        'SELECT * FROM boss_agent_workflow_audit_events WHERE intent_id=? ORDER BY occurred_at',
      )
      .all(intentId)
      .map(mapEvent)
  }

  openGap(input: OpenGapInput, now: Date = new Date()): boolean {
    return this.storage.transaction((tx) => this.openGapTx(tx, input, now))
  }

  /** 事务内开缺口（恢复/对账在锁事务内使用）。 */
  openGapTx(tx: Tx, input: OpenGapInput, now: Date = new Date()): boolean {
    const existing = tx
      .prepare<GapDb>(
        'SELECT * FROM boss_agent_workflow_audit_gaps WHERE intent_id=? AND COALESCE(expected_event_key,\'\')=COALESCE(?,\'\') AND reason=?',
      )
      .get(input.intentId, input.expectedEventKey ?? null, input.reason)
    if (existing) return false
    tx
      .prepare(
        `INSERT INTO boss_agent_workflow_audit_gaps
           (gap_id,intent_id,expected_event_key,scope,reason,detected_at,status)
         VALUES (?,?,?,?,?,?,'open')`,
      )
      .run(
        input.gapId,
        input.intentId,
        input.expectedEventKey ?? null,
        input.scope ?? null,
        input.reason,
        (input.detectedAt ?? now).toISOString(),
      )
    return true
  }

  /** CAS 确认缺口；重复确认/空理由返回 false。 */
  acknowledgeGap(
    gapId: string,
    acknowledgedBy: string,
    reason: string,
    now: Date = new Date(),
  ): boolean {
    if (!reason || !reason.trim()) return false
    const changed = this.storage
      .prepare(
        `UPDATE boss_agent_workflow_audit_gaps
           SET status='acknowledged', acknowledged_by=?, acknowledged_at=?, acknowledge_reason=?
         WHERE gap_id=? AND status='open'`,
      )
      .run(acknowledgedBy, now.toISOString(), reason.trim(), gapId)
    return changed.changes === 1
  }

  listOpenGaps(): AuditGapRow[] {
    return this.storage
      .prepare<GapDb>('SELECT * FROM boss_agent_workflow_audit_gaps WHERE status=? ORDER BY detected_at')
      .all('open')
      .map(mapGap)
  }

  listGapsByIntent(intentId: string): AuditGapRow[] {
    return this.storage
      .prepare<GapDb>('SELECT * FROM boss_agent_workflow_audit_gaps WHERE intent_id=? ORDER BY detected_at')
      .all(intentId)
      .map(mapGap)
  }
}

function mapEvent(r: EventDb): AuditEventRow {
  return {
    eventKey: r.event_key,
    intentId: r.intent_id,
    workflowId: r.workflow_id,
    stepId: r.step_id,
    callId: r.call_id,
    tenant: r.tenant,
    subject: r.subject,
    kind: r.kind,
    occurredAt: r.occurred_at,
    reconstructed: r.reconstructed,
    denyCode: r.deny_code,
    message: r.message,
    argumentsHash: r.arguments_hash,
  }
}

function mapGap(r: GapDb): AuditGapRow {
  return {
    gapId: r.gap_id,
    intentId: r.intent_id,
    expectedEventKey: r.expected_event_key,
    scope: r.scope,
    reason: r.reason,
    detectedAt: r.detected_at,
    status: r.status,
    acknowledgedBy: r.acknowledged_by,
    acknowledgedAt: r.acknowledged_at,
    acknowledgeReason: r.acknowledge_reason,
  }
}

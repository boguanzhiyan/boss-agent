import type { IntentRow } from './types.js'

export interface CreateView {
  intentId: string
  phase: IntentRow['phase']
  idempotentReplay: boolean
}

export interface StartView {
  intentId: string
  phase: IntentRow['phase']
  engineWorkflowId: string | null
  conflictDetail?: string | null
  failureCode?: string | null
}

export interface AttemptView {
  callId: string
  attemptNo: number
  dispatchState: string
  externalRef: string | null
  failureCode: string | null
  idempotencyKey: string | null
}

export interface StepView {
  seq: number
  stepId: string
  stepType: string
  toolName: string | null
  status: string
  dependsOn: string[]
  waitReason: string | null
  /** 条件守卫源表达式（阶段 D）。 */
  conditionExpr: string | null
  /** 守卫求值结果：true=进入、false=跳过、null=无守卫/未求值。 */
  conditionResult: boolean | null
  /** 实际入参（引用解析后）与结构化输出（阶段 D；JSON 原文）。 */
  input: unknown
  output: unknown
  /** 本地失败原因（参数解析/compute 异常等）。 */
  failureCode: string | null
  attempts: AttemptView[]
}

/** 审计时间线条目（阶段 3 C2）：视图收敛，不直接暴露审计行全字段。 */
export interface AuditTimelineEntryView {
  eventKey: string
  kind: string
  subject: string
  occurredAt: string
  /** 1=事后重建（对账器）；0=实时写入。 */
  reconstructed: 0 | 1
  stepId: string | null
  denyCode: string | null
  message: string | null
}

export interface AuditGapView {
  gapId: string
  reason: string
  scope: string | null
  status: 'open' | 'acknowledged'
  detectedAt: string
  acknowledgedBy: string | null
  acknowledgedAt: string | null
  acknowledgeReason: string | null
}

export interface WorkflowDetailView {
  intentId: string
  defName: string
  defVersion: string
  tenant: string
  subject: string
  /** 服务层 phase。 */
  phase: IntentRow['phase']
  failureCode: string | null
  conflictDetail: string | null
  /** 引擎派生状态（与 phase 分字段）；未物化时为 null。 */
  engineStatus: string | null
  engineWorkflowId: string | null
  /**
   * 工作流最终业务产出（阶段 D）：预设 outputStepSeq 指定的步骤输出，
   * 缺省取 seq 最大的已完成步骤。未产出（未启动/失败）为 null。
   */
  result: unknown
  steps: StepView[]
  /** 审计时间线（全部事件含已确认的，按 occurred_at 升序；阶段 3 C2）。 */
  auditTimeline: AuditTimelineEntryView[]
  /** 审计缺口（含已确认，工作台过滤展示 open；阶段 3 C2）。 */
  auditGaps: AuditGapView[]
  openReconciliations: Array<{ reconciliationId: string; stepId: string | null; externalSystem: string; dueAt: number; reason?: string | null }>
  openAuditGaps: Array<{ gapId: string; reason: string; scope: string | null }>
}

export interface WorkflowSummaryView {
  intentId: string
  defName: string
  defVersion: string
  phase: IntentRow['phase']
  engineStatus: string | null
  createdAt: string
  startedAt: string | null
}

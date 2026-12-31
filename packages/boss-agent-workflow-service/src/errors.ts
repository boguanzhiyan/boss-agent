/** 服务层错误码（06 §3.2），HTTP 映射在序列 6。 */
export type WorkflowServiceErrorCode =
  | 'wf-not-found'
  | 'wf-definition-unknown'
  | 'wf-definition-invalid'
  | 'wf-arguments-invalid'
  | 'wf-tool-not-referenceable'
  | 'wf-phase-invalid'
  | 'wf-start-in-progress'
  | 'wf-start-failed-retry-required'
  | 'wf-idempotency-conflict'
  | 'wf-materialization-conflict'
  | 'wf-busy'
  | 'wf-recover-busy'
  // H2：执行权（worker-loop 租约）已丢失/被接管，不得再推进新步骤
  | 'wf-lease-lost'
  // H3-1 §4：迟到执行者证据被接管状态围栏拦截（CAS 0 行），未覆盖 uncertain 新状态
  | 'wf-evidence-superseded'
  // H3-2 §3：实时推导连续失败达硬阈值，意图被停推，等待人工 acknowledge+resume
  | 'wf-derivation-parked'
  // H3-2 §3：对无失败计数的意图调用 resume（无可清状态）
  | 'wf-derivation-not-parked'
  | 'wf-step-state-conflict'
  | 'wf-permission-denied'
  | 'wf-manual-operation-failed'
  // H1 审批
  | 'wf-approval-not-found'
  | 'wf-approval-not-ready'
  | 'wf-approval-already-decided'
  | 'wf-approval-cancelled'
  /** ADR-0004 v2：审批已过期（pending 上 decide）。 */
  | 'wf-approval-expired'
  /** ADR-0004 v2：审批快照与当前物化参数不一致（对象被替换）。 */
  | 'wf-approval-snapshot-mismatch'
  /** ADR-0004 v2：高风险操作禁止自审（self_approve_policy=forbid）。 */
  | 'wf-self-approval-forbidden'
  /** ADR-0004 v2：重新发起时上一个 pending 已过期但未被对账收敛。 */
  | 'wf-approval-pending-expired'
  | 'wf-workflow-cancelling'
  // H3-2 §6.4：补偿计划/动作的人工操作错误码
  // 计划不存在或不属于调用方租户（跨租户与不存在同形，不泄露存在性）
  | 'wf-compensation-plan-not-found'
  // 计划状态不允许该操作（已确认/已决议/无可决议动作/重复确认）
  | 'wf-compensation-not-awaiting'
  // 动作处于结构性阻塞态（missing-binding/exhausted/manual），人工操作不得放行
  | 'wf-compensation-action-blocked'
  // 动作的逆向工具不在当前装配的绑定注册表内（三入口共用门禁）
  | 'wf-compensation-unbound'

export class WorkflowServiceError extends Error {
  constructor(
    readonly code: WorkflowServiceErrorCode,
    message: string,
    readonly detail?: unknown,
  ) {
    super(message)
    this.name = 'WorkflowServiceError'
  }
}

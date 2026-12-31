/**
 * 工作流编排持久化类型（与 0003 迁移一一对应）。
 *
 * 标识三层分离：workflowId（业务流程）/ stepId（步骤）/ callId（一次外呼尝试）。
 * 本包只做状态读写、CAS、租约；不决定调度、不发起 HTTP（那是调度器/执行器职责）。
 */

export type WorkflowStatus =
  | 'running'
  | 'waiting'
  | 'blocked'
  | 'cancelling'
  | 'cancelled'
  | 'succeeded'
  | 'failed'
  /** H3-2：补偿进行中（有未 revoked 的补偿动作）。 */
  | 'compensating'
  /** H3-2：失败触发的补偿全部完成（业务失败但副作用已清）。 */
  | 'compensated'

export type StepType = 'domain-tool' | 'human-input' | 'approval-gate' | 'subflow' | 'compute'

export type StepStatus =
  | 'pending'
  | 'ready'
  | 'running'
  | 'waiting'
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'blocked_uncertain'
  /** 条件网关未选中的分支：终态、非失败、不执行、不计入"全部完成"。 */
  | 'skipped'

export type WaitReason = 'await_human_input' | 'await_approval' | 'await_external'

export type FailurePolicy = 'retry' | 'abort' | 'compensate'

/**
 * 步骤的补偿（逆向动作）声明（H3-2 §4.1）。仅 domain-tool 可声明。
 * 物化时原样存入 boss_agent_workflow_steps.compensation_json；NULL 表示不可补偿。
 */
export interface CompensationDeclaration {
  /** 逆向工具名（必须在装配注入的补偿绑定注册表内；H3-2 仅测试装配提供）。 */
  tool: string
  /** 静态/模板参数，支持 ${input.x}/${steps.N.*} 引用；与 arguments 同义解析。 */
  arguments?: unknown
  /** 以该步骤正向入参作为撤销入参（与 arguments 二选一）。 */
  argumentsFromInput?: boolean
}

export type DispatchState =
  | 'not_dispatched'
  | 'dispatched'
  | 'confirmed_succeeded'
  | 'confirmed_failed'
  | 'uncertain'

export type ReconciliationStatus = 'open' | 'resolved'
export type Resolution = 'confirmed_succeeded' | 'confirmed_failed' | 'compensated'

export interface WorkflowInstance {
  workflowId: string
  workflowDef: string
  defVersion: string
  subject: string
  tenant: string
  sessionId: string | null
  status: WorkflowStatus
  cancelRequested: boolean
  leaseOwner: string | null
  leaseUntil: number | null
  /** 工作流级业务入参（input.<field> 引用的来源；0008）。 */
  inputJson: string | null
  createdAt: string
  updatedAt: string
}

export interface StepInstance {
  stepId: string
  workflowId: string
  seq: number
  stepType: StepType
  dependsOn: string[]
  toolName: string | null
  argumentsSnapshot: string | null
  argumentsHash: string
  status: StepStatus
  waitReason: WaitReason | null
  failurePolicy: FailurePolicy
  leaseOwner: string | null
  leaseUntil: number | null
  leaseToken: string | null
  /** 本步骤实际入参快照（参数引用解析后的最终值；0007）。 */
  inputJson: string | null
  /** 本步骤结构化业务结果（domain-tool 外部回传 / compute 计算产出；0007）。 */
  outputJson: string | null
  /** 条件守卫源表达式（0008）；null 表示无条件进入。 */
  conditionExpr: string | null
  /** 守卫最近一次求值：true=进入，false=跳过，null=无守卫/未求值。 */
  conditionResult: boolean | null
  /** 非外呼类失败的本地原因（参数解析失败、compute 异常等；0008）。 */
  failureCode: string | null
  /** H3-2 0012：逆向动作声明（解析后的对象；NULL=不可补偿）。 */
  compensation: CompensationDeclaration | null
  createdAt: string
  updatedAt: string
}

export interface CallAttempt {
  attemptId: string
  workflowId: string
  stepId: string
  callId: string
  attemptNo: number
  dispatchState: DispatchState
  idempotencyKey: string | null
  dispatchLeaseToken: string | null
  externalRef: string | null
  resultRef: string | null
  failureCode: string | null
  createdAt: string
  updatedAt: string
}

export interface Reconciliation {
  reconciliationId: string
  workflowId: string
  stepId: string
  attemptCallId: string
  externalSystem: string
  externalRef: string | null
  status: ReconciliationStatus
  resolution: Resolution | null
  evidence: string | null
  owner: string
  dueAt: number
  createdAt: string
  resolvedAt: string | null
}

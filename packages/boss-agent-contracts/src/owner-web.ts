// ADR-0012 决策 2：平台角色由单值 'owner' 演进为 admin | member（OMU-1/迁移 0057）。
// 存量 owner 行在迁移中回填 admin；业务角色层见 ADR-0012 决策 7（批次 2）。
export type OwnerRole = 'admin' | 'member'

export interface OwnerPrincipal {
  readonly tenantId: string
  readonly userId: string
  readonly role: OwnerRole
}

export interface HumanOwnerActor {
  readonly kind: 'human-owner'
  readonly channel: 'owner-ui'
  readonly sessionId: string
}

export type OwnerConnectionType = 'http' | 'sqlite' | 'mysql' | 'postgres'
export type OwnerConnectionStatus = 'draft' | 'enabled' | 'disabled'

export type OwnerConnectionSummaryStatus = 'missing' | 'pending' | 'ready' | 'failed'

export interface OwnerConnectionSummary {
  readonly status: OwnerConnectionSummaryStatus
  /** 已生成的说明；重新生成失败时保留上一版，避免卡片突然变空白。 */
  readonly text: string
  readonly generatedAt: string | null
  readonly tableCount: number | null
  readonly errorCode: string | null
}

export interface OwnerConnection {
  readonly tenantId: string
  readonly connectionId: string
  readonly type: OwnerConnectionType
  readonly config: Readonly<Record<string, unknown>>
  readonly credentialRef: string
  readonly status: OwnerConnectionStatus
  readonly version: number
  readonly createdAt: string
  readonly updatedAt: string
  /** 管理列表附带的 AI 业务说明；内部 requireConnection 投影可省略。 */
  readonly aiSummary?: OwnerConnectionSummary
}

export type EmployeeDefinitionStatus = 'draft' | 'published'

export interface EmployeeDefinition {
  readonly tenantId: string
  readonly employeeId: string
  readonly version: number
  readonly name: string
  /** 展示层一句话简介（总览 AI 团队、专家卡、角色管理）；不进运行时投影。 */
  readonly description: string
  /** 运行时人格（soul.md：角色设定与约束）；不在主用户端直接展示。 */
  readonly persona: string
  readonly avatar: string
  readonly skills: readonly string[]
  readonly connectionIds: readonly string[]
  readonly tools: readonly string[]
  readonly scopes: readonly string[]
  readonly status: EmployeeDefinitionStatus
  readonly createdAt: string
}

export const OWNER_CONFIRMATION_ACTION = {
  enableConnection: 'connection.enable',
  publishEmployee: 'employee.publish',
  bindEmployeeConnection: 'employee.connection.bind',
  /** EIP P5：本体发布确认卡（Owner 在面板逐连接确认发布候选本体）。 */
  publishOntology: 'ontology.publish',
  /** 连接级本体关系判定门槛（目前只有 minSampleRows 1..20 可调）。 */
  rateThresholds: 'connection.rate-thresholds',
  /** 技能多来源导入确认卡（本地目录 / GitHub 仓库 / 命令模板）。 */
  importSkill: 'skill.import',
  /** Owner 行级数据范围配置确认卡（草案 → 确认 → 生效）。 */
  dataScopePublish: 'data.scope.publish',
  /** Owner 撤销行级数据范围配置确认卡。 */
  dataScopeRevoke: 'data.scope.revoke',
  pluginInstall: 'plugin.install',
  pluginEnable: 'plugin.enable',
  pluginDisable: 'plugin.disable',
  pluginRemove: 'plugin.remove',
} as const

export type OwnerConfirmationAction =
  (typeof OWNER_CONFIRMATION_ACTION)[keyof typeof OWNER_CONFIRMATION_ACTION]

export type ButlerDraftKind = OwnerConfirmationAction
export type ButlerDraftStatus = 'draft' | 'approved' | 'rejected'

export interface ButlerDraft {
  readonly draftId: string
  readonly tenantId: string
  readonly userId: string
  readonly kind: ButlerDraftKind
  readonly resourceId: string
  readonly resourceVersion: number
  readonly payload: Readonly<Record<string, unknown>>
  readonly status: ButlerDraftStatus
  readonly approvalId: string | null
  readonly createdByButler: true
  readonly createdAt: string
  readonly updatedAt: string
}

export interface ButlerDelegation {
  readonly delegationId: string
  readonly tenantId: string
  readonly userId: string
  readonly employeeId: string
  readonly employeeDefinitionVersion: number
  readonly status: 'active'
  readonly delegatedByButler: true
  readonly delegatedAt: string
}

export type ButlerTaskStatus =
  | 'open'
  | 'assigned'
  | 'running'
  | 'reported_done'
  | 'blocked'
  | 'done'
  | 'failed'
  | 'cancelled'

export interface ButlerTask {
  readonly taskId: string
  readonly tenantId: string
  readonly userId: string
  readonly title: string
  readonly brief: string
  readonly deliverable: string
  readonly acceptanceCriteria: readonly string[]
  readonly priority: number
  readonly status: ButlerTaskStatus
  readonly assignedEmployeeId: string | null
  readonly assignedEmployeeSessionId: string | null
  readonly createdByButler: true
  readonly result: Readonly<Record<string, unknown>> | null
  readonly createdAt: string
  readonly updatedAt: string
}

export type ButlerTaskTransition =
  | 'created'
  | 'assigned'
  | 'reported_done'
  | 'blocked'
  | 'done'
  | 'failed'
  | 'cancelled'
  | 'reopened'

export interface ButlerTaskEvent {
  readonly eventId: string
  readonly taskId: string
  readonly tenantId: string
  readonly transition: ButlerTaskTransition
  readonly actor: string
  readonly reason: string | null
  readonly payload: Readonly<Record<string, unknown>> | null
  readonly createdAt: string
}

export interface ButlerState {
  readonly employeeId: 'ai-butler'
  readonly employeeDefinitionVersion: number
  readonly surface: 'ai-butler'
  readonly mode: 'draft-only'
  readonly drafts: readonly ButlerDraft[]
  readonly delegations: readonly ButlerDelegation[]
  readonly tasks: readonly ButlerTask[]
}

export type OwnerConfirmationStatus =
  | 'pending'
  | 'approved'
  | 'used'
  | 'revoked'

export interface OwnerConfirmation {
  readonly confirmationId: string
  readonly tenantId: string
  readonly userId: string
  readonly action: OwnerConfirmationAction
  readonly resourceId: string
  readonly resourceVersion: number
  readonly parameterHash: string
  readonly actorSessionId: string
  readonly expiresAt: string
  readonly status: OwnerConfirmationStatus
  readonly createdAt: string
  readonly approvedAt: string | null
  readonly usedAt: string | null
}

export interface OwnerConfirmationChallenge {
  readonly confirmation: OwnerConfirmation
  readonly nonce: string
  /**
   * 出卡时必须让人看到的披露（R14）：例如「本次发布依据的结构发现只覆盖部分表」。
   * 缺省表示没有需要额外披露的事实——不是「未检查」；检查过而不完整时这里必有条目。
   */
  readonly disclosures?: readonly string[]
}

/** Owner 只读确认卡展示投影；只含业务字段，不含 nonce、会话或原始参数。 */
export interface OwnerConfirmationCard {
  readonly confirmationId: string
  readonly action: OwnerConfirmationAction
  readonly resourceId: string
  readonly resourceVersion: number
  readonly status: OwnerConfirmationStatus
  readonly expiresAt: string
  readonly display: Readonly<Record<string, string | number | readonly string[]>>
}

export type OwnerOperationStatus =
  | 'pending'
  | 'succeeded'
  | 'unknown'
  | 'failed_no_side_effect'

export interface OwnerOperation<TResult = unknown> {
  readonly tenantId: string
  readonly userId: string
  readonly action: string
  readonly key: string
  readonly parameterHash: string
  readonly status: OwnerOperationStatus
  readonly response: TResult | null
  readonly reason: string | null
  readonly createdAt: string
  readonly updatedAt: string
}

export interface OwnerLoginResult {
  readonly principal: OwnerPrincipal
  readonly passwordChangeRequired: boolean
}

/* ============================================================================
 * Boss Agent 受控插件中心（ADR-0011 / REQ-PLG-001～016）
 * 业务域：插件中心；合并步骤：发现 → 预览 → 确认 → 安装 → 启停/卸载；
 * 成功返回：人话 summary + facts + next；失败返回：稳定错误码 + 可操作 next。
 * ==========================================================================*/

/** 插件中心统一错误码（人话错误信封的机器可读部分）。 */
export type PluginCenterErrorCode =
  | 'permission-denied'
  | 'plugin-not-found'
  | 'plugin-incompatible'
  | 'installation-failed'
  | 'version-conflict'
  | 'confirmation-required'
  | 'confirmation-expired'
  | 'page-conflict'
  | 'uncertain-install-state'
  | 'plugin-capability-denied'
  | 'plugin-data-gateway-required'

export interface PluginCenterError {
  readonly code: PluginCenterErrorCode
  readonly summary: string
  readonly reason: string
  readonly next: string
  readonly retry: boolean
}

export interface PluginCenterFailure {
  readonly ok: false
  readonly error: PluginCenterError
}

export interface PluginCenterSuccess<T> {
  readonly ok: true
  readonly summary: string
  readonly facts: T
  readonly next: readonly string[]
  readonly idempotentReplay?: boolean
  readonly audit?: Readonly<Record<string, string | number>>
}

export type PluginCenterEnvelope<T> = PluginCenterSuccess<T> | PluginCenterFailure

export interface PluginRowView {
  readonly id: string
  readonly title: string
  readonly enabled: boolean
  readonly phase: string
  readonly configurable: boolean
}

export interface PluginBundleView {
  readonly packageName: string
  readonly version?: string
  readonly description?: string
  readonly enabled: boolean
  readonly problem?: string
  readonly rows: readonly PluginRowView[]
}

/** 当前登录用户的插件实例视图（启停/卸载操作以 instanceId 为目标）。 */
export interface PluginInstanceView {
  readonly instanceId: string
  readonly packageName: string
  readonly version: string
  readonly source: string
  readonly enabled: boolean
  readonly status: UserPluginInstanceStatus
  readonly installedAt: string
}

export interface PluginListFacts {
  readonly profileId: string
  readonly bundles: readonly PluginBundleView[]
  /** 仅当前登录用户自己的实例；跨用户实例不出现（REQ-PLG-006）。 */
  readonly instances: readonly PluginInstanceView[]
}

export interface PluginInspectFacts {
  readonly source: string
  readonly name: string
  readonly version: string
  readonly description: string
  readonly isBundle: boolean
  readonly registry: string | null
  readonly problems: readonly string[]
  readonly capabilities: readonly PluginDataCapability[]
}

export interface PluginInstallFacts {
  readonly packageName: string
  readonly version: string
  readonly requestId: string
  readonly status: PluginInstallStatus
}

export interface PluginInstallStatusFacts {
  readonly requestId: string
  readonly status: PluginInstallStatus
  readonly summary: string
}

export type PluginInstallStatus =
  | 'installing'
  | 'installed-disabled'
  | 'failed'
  | 'cancelled'
  | 'uncertain'

export interface PluginSetEnabledFacts {
  readonly instanceId: string
  readonly enabled: boolean
  readonly status: 'enabled' | 'disabled'
}

export interface PluginRemoveFacts {
  readonly instanceId: string
  readonly removed: true
}

/**
 * 插件数据能力只描述“需要什么”，禁止承载身份、范围或凭据事实。
 * 禁止字段：tenantId、userId、principal、permissions、dataScopes、credential、password、token。
 */
export interface PluginDataCapability {
  readonly id: string
  readonly kind: 'read' | 'write' | 'destructive'
  readonly resource: 'business-row' | 'knowledge' | 'connection-catalog' | 'task'
  readonly connectionRef?: string
  readonly explanation: string
}

export type PluginDataCapabilityKind = PluginDataCapability['kind']

export interface PluginDataRequest {
  readonly capabilityId: string
  readonly arguments: Readonly<Record<string, unknown>>
  readonly reason?: string
  readonly idempotencyKey?: string
}

export interface PluginDataGrant {
  readonly tenantId: string
  readonly userId: string
  readonly instanceId: string
  readonly capabilityId: string
  readonly kind: PluginDataCapabilityKind
  readonly resource: PluginDataCapability['resource']
  readonly connectionRef: string | null
  readonly grantedAt: string
}

export type UserPluginInstanceStatus =
  | 'installed'
  | 'enabled'
  | 'disabled'
  | 'failed'
  | 'uncertain'
  | 'removed'

/** 用户级插件实例真相源；唯一键 (tenantId, userId, instanceId)。 */
export interface UserPluginInstance {
  readonly tenantId: string
  readonly userId: string
  readonly instanceId: string
  readonly packageName: string
  readonly version: string
  readonly source: string
  readonly enabled: boolean
  readonly configRef: string | null
  readonly credentialRef: string | null
  readonly status: UserPluginInstanceStatus
  readonly installedAt: string
  readonly updatedAt: string
}

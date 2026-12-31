/**
 * Boss Agent 稳定业务契约。领域无关，禁止依赖任何 @deepseek-ai/* 包。
 */

export { canonicalHash, canonicalize, timeOrderedId } from './ids.js'
export { AUDIT_TEXT_MAX_BYTES, sanitizeAuditText, truncateBytes } from './sanitize.js'
export {
  metaFromSuccessText,
  metaFromErrorMessage,
  metaFromAuditMessage,
  metaToAuditMessage,
  type ConnectorCallMeta,
} from './envelope.js'
export * from './owner-web.js'
export {
  CONNECT_CREDENTIAL_DOMAIN,
  CONNECT_TOOL_ENDPOINTS,
  GatewayContractError,
  validateConnectVersion,
  validateGatewayEnvelope,
  validateConnectState,
  type ConnectErrorCode,
  type ConnectError,
  type ConnectGatewayEnvelope,
  type ConnectInstanceCredentialRef,
  type ConnectStateExpectation,
  type ConnectUserContext,
  type ConnectVersionRange,
  type TrustedUserContextInput,
  type ConnectWorkbenchState,
} from './gateway-connect.js'
export {
  ConnectorQueryError,
  DIALECTS,
  STATUS_TRANSITIONS,
  assertRegisteredIdent,
  assertResultCompleteness,
  assertSingleSelect,
  canTransition,
  compileSelect,
  extractRows,
  inScope,
  isReadOnlyProven,
  requiresScopePushdownOrFallback,
  validateNetworkTarget,
  verifyReadOnly,
  withScopePath,
  type CompiledQuery,
  type DataSourceStatus,
  type NetworkPolicy,
  type QueryEntitySpec,
  type QueryFieldSpec,
  type ReadOnlyProof,
  type ReadOnlyProbe,
  type SqlDialect,
} from './connector-query.js'
export {
  BUSINESS_RESULT_KEYS,
  BUSINESS_RESULT_SOURCE,
  BusinessResultError,
  DEMONSTRATION_DATA_LABEL,
  DEMONSTRATION_RESULT_SOURCE,
  businessResultContext,
  createBusinessAuditRecord,
  deriveTurnOutcome,
  isAuditedBusinessResult,
  parseBusinessResult,
  parseDemonstrationResult,
  type BusinessAuditRecord,
  type BusinessResult,
  type BusinessResultContext,
  type BusinessResultEvidence,
  type BusinessResultKind,
  type BusinessResultOutcome,
  type BusinessResultStatement,
  type BusinessResultStatus,
} from './business-result.js'
export {
  AuthorizationRecomputeError,
  isSameAuthorizationBinding,
  recomputeAuthorization,
  type AuthorizationBinding,
  type AuthorizationEvidence,
  type AuthorizationPolicyResolver,
  type AuthorizationVerdict,
  type RecomputeAuthorizationInput,
  type RecomputeAuthorizationResult,
} from './authorization-recompute.js'
export {
  assertStepDependencies,
  canManualRetryStep,
  initialTurnRaceState,
  replayTurnRace,
  type TurnEventKind,
  type TurnRaceEvent,
  type TurnRaceFixture,
  type TurnRaceResult,
  type TurnRaceState,
  type TurnRaceStatus,
  type TurnTerminalStatus,
  type WorkflowStepSpec,
} from './turn-race.js'

/** 身份来源：可信入口建立的真实身份，或仅用于开发验证的注入身份。 */
export type CallerSource = 'trusted-entry' | 'development-config'

/** 主体类型：企业人员或服务/工作负载账号。 */
export type SubjectType = 'user' | 'service'

/** 调用入口事实：经哪个认证客户端、以何种认证方式进入。 */
export interface CallerOrigin {
  /** 受控词表：workbench-jwt | oidc | saml | gateway-mtls | development-config。 */
  readonly type: string
  /** 认证客户端标识（如工作台后端 clientId）。 */
  readonly clientId: string
}

/** 认证事件事实：票据发行者、验票时刻与认证方式。 */
export interface CallerAuthContext {
  readonly issuer: string
  /** ISO-8601，适配器验票时刻。 */
  readonly authenticatedAt: string
  /** 认证方式，取值与 IdentityProvider.id 一致。 */
  readonly authMethod: string
}

/** on-behalf-of 责任链：服务账号代自然人执行时记录（一期仅占契约位）。 */
export interface CallerDelegation {
  readonly actorSubject: string
  readonly actorTenant: string
  readonly authMethod: string
}

/** 一次调用的可信主体上下文。不由模型参数或用户可控请求字段构造。 */
export interface CallerContext {
  /** 调用主体标识（企业用户/系统账号）。 */
  subject: string
  /** 租户标识。 */
  tenant: string
  /** 授权的数据范围（如区域代码集合）。 */
  dataScopes: readonly string[]
  /** 主体持有的操作权限标识。 */
  permissions: readonly string[]
  /** 身份来源。生产环境只接受 trusted-entry。 */
  source: CallerSource
  /** ── 以下为可信入口扩展字段，缺省语义等同阶段二开发态 ── */
  readonly subjectType?: SubjectType
  readonly roles?: readonly string[]
  /** 调用入口；development-config 身份缺省。 */
  readonly caller?: CallerOrigin
  readonly authContext?: CallerAuthContext
  readonly delegation?: CallerDelegation
}

/** 授权请求：主体对某工具（携带参数）发起调用。 */
export interface AuthorizationRequest {
  caller: CallerContext | undefined
  toolName: string
  /** 已解析、将传入业务执行的深冻参数。 */
  arguments: Record<string, unknown>
}

/**
 * 确定性授权结果。
 *
 * **决策元数据（development-plan 2.1，审计重放关联键）**：
 * - `authzDecisionId`：本次治理判定行为的唯一标识——同一请求重判会产生不同
 *   id，审计事件借此精确关联到"哪一次判定"。命名刻意区别于 H1 审批体系的
 *   `decisionId`（审批决议幂等键，approval-service），两者命名空间不同；
 * - `policyVersion`：产出该判定的策略集版本——规则集演进后可回答
 *   "这条拒绝是按哪版策略判的"（为审计重放/重放差异分析做准备）。
 * 两字段由治理服务在每次判定时填充，属判定行为的元数据，不影响
 * permit/deny 本身的确定性（同一输入的 permit/deny 结论不变）。
 */
export type AuthorizationDecision =
  | { permitted: true; authzDecisionId: string; policyVersion: string }
  | { permitted: false; reason: string; code: AuthorizationDenyCode; authzDecisionId: string; policyVersion: string }

export type AuthorizationDenyCode =
  | 'missing-identity'
  | 'unauthorized-tool'
  | 'out-of-scope'
  | 'governance-unavailable'
  | 'untrusted-source'
  /**
   * 租户不匹配（development-plan 2.3 / identity-and-authorization §2 示例码）：
   * 调用方在参数中声明了与可信上下文不同的租户。tenant 只能来自可信上下文，
   * 声明不同租户一律拒绝（不静默忽略——忽略会让调用方误以为已按声明租户执行）。
   */
  | 'tenant-mismatch'

/** 治理动作标识。 */
export const BOSS_AGENT_ACTION = {
  regionList: 'region:read',
  regionDescribe: 'region:read',
  stockQuery: 'stock:read',
  purchaseQuery: 'purchase:read',
  ownerConnectionQuery: 'owner:connection:query',
  ownerDataAnalyze: 'owner:data:analyze',
  ownerDataQuery: 'owner:data:analyze',
  /** 阶段 2：人工重试失败/解除不确定的步骤（workflow-manual-ops 契约 §2.2）。 */
  workflowRetry: 'workflow:retry',
  /** 阶段 2：人工跳过步骤（契约 §2.3）。 */
  workflowSkip: 'workflow:skip',
  /** 阶段 2：人工关闭对账（契约 §2.4）。 */
  workflowResolve: 'workflow:resolve',
  /** 阶段 2：人工确认审计缺口（契约 §2.5）。 */
  workflowAcknowledge: 'workflow:acknowledge',
  /** H1 人工审批决议（approve/reject waiting approval-gate）。 */
  workflowApprove: 'workflow:approve',
  /**
   * H3-2 D8：补偿计划的唯一执行授权（确认计划 / 人工重试补偿动作 /
   * 计划级"显式不撤销"决议）。不存在自动确认或配置开关。
   */
  workflowCompensate: 'workflow:compensate',
  /** Agent 接入：创建/启动工作流（stage-A/08 §四缺口 1；原 create/start 仅有租户隔离、无权限门）。 */
  workflowStart: 'workflow:start',
  /** Agent 接入：查询工作流实例与结果（同上）。 */
  workflowRead: 'workflow:read',
  /** K1 知识库：检索（docs/specs/knowledge-base/ 契约 §四）。 */
  knowledgeSearch: 'knowledge:search',
  /** K1 知识库：读取文档元数据。 */
  knowledgeRead: 'knowledge:read',
  /** K1 知识库：导入/删除（管理操作）。 */
  knowledgeIngest: 'knowledge:ingest',
  /**
   * K2 知识空间：创建空间（v0.2 §七）。创建者自动成为该空间 writer，
   * 本 permission 只 gate "创建"这一治理动作。
   */
  knowledgeSpaceCreate: 'knowledge:space:create',
  /**
   * K2 知识空间：成员管理（增删成员/改角色，v0.2 §七裁决）。
   * gate 在工具级 permission，空间角色不参与——writer 只表达"能写空间内知识"，
   * 不表达"能管人"；空间内角色自授权会绕过治理面，故独立于角色。
   */
  knowledgeSpaceAdmin: 'knowledge:space:admin',
  /**
   * K2 知识空间：删除空间（2026-11-22 卡片「删除空间」）。与成员管理同 gate
   * （v0.2 §七：工具级 permission，空间角色不参与）；文档不物理删除，
   * 归入租户公共文档库，事务内审计 fail-closed。
   */
  knowledgeSpaceDelete: 'knowledge:space:admin',
  /** EIP P4：语义查询执行（受控查询计划，Ontology 驱动，只读）。 */
  semanticQuery: 'integration:semantic-query',
  /**
   * H3-3 段 4：正向采购订单写入（C-4：仅契约与治理注册，
   * 本阶段不加入任何 referenceableTools、不开放真实正向写入）。
   */
  purchaseWrite: 'purchase:write',
  /** 阶段六：管理面读取权限（逐方法，独立于业务权限）。 */
  adminHealthRead: 'admin:health:read',
  adminAuditRead: 'admin:audit:read',
  adminTasksRead: 'admin:tasks:read',
  adminWorkflowsRead: 'admin:workflows:read',
  adminTraceRead: 'admin:trace:read',
  adminCapabilitiesRead: 'admin:capabilities:read',
  adminAlertsRead: 'admin:alerts:read',
  /**
   * 跨租户管理读取。常量保留但本期不映射任何路由、不授予任何身份
   * （Spec stage-6 BR4：无跨租户入口）。
   */
  adminCrossTenantRead: 'admin:cross-tenant:read',
} as const

/** 受治理的工具名。 */
export const BOSS_AGENT_TOOL = {
  listReadableRegions: 'boss_agent_list_readable_regions',
  describeRegion: 'boss_agent_describe_region',
  queryStock: 'boss_agent_query_stock',
  queryPurchaseOrder: 'boss_agent_query_purchase_order',
  /** 阶段 D：按工厂+物料查未结采购单（在途量计算的数据前提；只读）。 */
  queryOpenPurchaseOrders: 'boss_agent_query_open_purchase_orders',
  ownerConnectionQuery: 'boss_agent_owner_connection_query',
  ownerDataAnalyze: 'boss_agent_owner_data_analyze',
  ownerDataQuery: 'boss_agent_owner_data_query',
  /** K1 知识库：关键词检索（只读，租户过滤 + 来源引用）。 */
  searchKnowledge: 'boss_agent_search_knowledge',
  /** K1 知识库：读取文档元数据（不回吐全文）。 */
  getKnowledgeDocument: 'boss_agent_get_document',
  /** K1 知识库：HTTP 管理路径的导入/删除工具名（评审 §审计字段；Agent 路径不暴露）。 */
  ingestKnowledgeDocument: 'boss_agent_ingest_document',
  removeKnowledgeDocument: 'boss_agent_remove_document',
  /**
   * K2（v0.2 §八）：对 failed 文档重提处理（= 新 job）。需 knowledge:ingest +
   * 目标空间 writer，与入口授权同口径（领域服务二次判定）。
   */
  retryKnowledgeJob: 'boss_agent_retry_knowledge_job',
  /**
   * K2 知识空间管理（HTTP 管理路径；v0.2 §八）。创建与成员授权是治理动作，
   * 不作为 Agent 工具暴露。
   */
  createKnowledgeSpace: 'boss_agent_create_knowledge_space',
  adminKnowledgeSpaceMembers: 'boss_agent_admin_knowledge_space_members',
  /** K2（2026-11-22）：空间删除（HTTP DELETE /v1/knowledge/spaces/:id；治理动作，不作 Agent 工具暴露）。 */
  deleteKnowledgeSpace: 'boss_agent_delete_knowledge_space',
  /** K2 W4 阶段 2：空间列表（HTTP GET /v1/knowledge/spaces；按成员资格过滤的只读）。 */
  listKnowledgeSpaces: 'boss_agent_list_knowledge_spaces',
  /** Agent 接入：创建并启动工作流（薄 HTTP 客户端，调正式 /api/workflows）。 */
  startWorkflow: 'boss_agent_start_workflow',
  /** Agent 接入：查询工作流实例状态与结果。 */
  getWorkflow: 'boss_agent_get_workflow',
  /**
   * EIP P4：语义查询（Ontology 驱动的受控查询计划执行，只读）。
   * 计划由 SemanticQueryPlanner 模板化生成；模型只选实体/关系路径与参数，
   * SQL 不来自自由生成。工具目录可见 ≠ 可调用，执行时治理现判。
   */
  semanticQuery: 'boss_agent_semantic_query',
  /**
   * H3-3 段 4：正向采购订单创建（kind: write）。契约与治理分支就绪；
   * C-4 裁决：本阶段不进入 referenceableTools，不装配真实正向写绑定。
   */
  createPurchaseOrder: 'boss_agent_create_purchase_order',
  /**
   * H3-3 段 4：采购订单撤销（kind: write，补偿逆向工具）。
   * 供补偿绑定注册表引用；D4 人工确认为唯一执行出口。
   */
  revokePurchaseOrder: 'boss_agent_revoke_purchase_order',
  /** 阶段六：管理面工具（治理判定名，仅 HTTP 管理路由使用）。 */
  adminHealth: 'boss_agent_admin_health',
  adminAuditRead: 'boss_agent_admin_audit_read',
  adminTasksRead: 'boss_agent_admin_tasks_read',
  adminWorkflowsRead: 'boss_agent_admin_workflows_read',
  adminTraceRead: 'boss_agent_admin_trace_read',
  adminCapabilitiesRead: 'boss_agent_admin_capabilities_read',
  adminAlertsRead: 'boss_agent_admin_alerts_read',
} as const

/**
 * 工具副作用分级（H3-3 §3.2：kind 元数据最小面）。
 * read：无副作用；write：产生外部副作用，启用须过三道门
 * （治理注册 + 绑定登记表契约实证 + 装配显式绑定）。
 */
export type ToolKind = 'read' | 'write'

/** 工具名 → kind 的确定性分级表（治理/登记表共用，避免两处漂移）。 */
export const BOSS_AGENT_TOOL_KIND: Readonly<Record<string, ToolKind>> = Object.freeze({
  [BOSS_AGENT_TOOL.listReadableRegions]: 'read',
  [BOSS_AGENT_TOOL.describeRegion]: 'read',
  [BOSS_AGENT_TOOL.queryStock]: 'read',
  [BOSS_AGENT_TOOL.queryPurchaseOrder]: 'read',
  [BOSS_AGENT_TOOL.queryOpenPurchaseOrders]: 'read',
  [BOSS_AGENT_TOOL.ownerConnectionQuery]: 'read',
  [BOSS_AGENT_TOOL.ownerDataAnalyze]: 'read',
  [BOSS_AGENT_TOOL.ownerDataQuery]: 'read',
  [BOSS_AGENT_TOOL.searchKnowledge]: 'read',
  [BOSS_AGENT_TOOL.getKnowledgeDocument]: 'read',
  [BOSS_AGENT_TOOL.listKnowledgeSpaces]: 'read',
  [BOSS_AGENT_TOOL.ingestKnowledgeDocument]: 'write',
  [BOSS_AGENT_TOOL.removeKnowledgeDocument]: 'write',
  [BOSS_AGENT_TOOL.retryKnowledgeJob]: 'write',
  [BOSS_AGENT_TOOL.createKnowledgeSpace]: 'write',
  [BOSS_AGENT_TOOL.adminKnowledgeSpaceMembers]: 'write',
  [BOSS_AGENT_TOOL.startWorkflow]: 'read',
  [BOSS_AGENT_TOOL.getWorkflow]: 'read',
  [BOSS_AGENT_TOOL.semanticQuery]: 'read',
  [BOSS_AGENT_TOOL.createPurchaseOrder]: 'write',
  [BOSS_AGENT_TOOL.revokePurchaseOrder]: 'write',
  // 阶段六：管理面只读
  [BOSS_AGENT_TOOL.adminHealth]: 'read',
  [BOSS_AGENT_TOOL.adminAuditRead]: 'read',
  [BOSS_AGENT_TOOL.adminTasksRead]: 'read',
  [BOSS_AGENT_TOOL.adminWorkflowsRead]: 'read',
  [BOSS_AGENT_TOOL.adminTraceRead]: 'read',
  [BOSS_AGENT_TOOL.adminCapabilitiesRead]: 'read',
  [BOSS_AGENT_TOOL.adminAlertsRead]: 'read',
})

/** 工厂代码参数允许格式（防止注入/越界参数）。 */
export const PLANT_PATTERN = /^[A-Za-z0-9_-]{1,16}$/

/** cordis 服务键：Boss Agent 调用主体注册表，由 boss-agent-context-plugin 提供。 */
export const BOSS_AGENT_SERVICE_KEY = {
  callerContext: 'bossAgentCallerContext',
} as const

// ── 阶段三：审计事件与业务任务契约 ──

export type AuditEventKind =
  | 'AUTHORIZED'
  | 'AUTH_DENIED'
  | 'TASK_RUNNING'
  | 'TOOL_SUCCEEDED'
  | 'TOOL_FAILED'
  | 'TOOL_CANCELLED'
  | 'TASK_INTERRUPTED'
  | 'ORPHAN_RESULT'
  /**
   * 阶段六：管理面读取留痕（02 BR8）。只记"谁在什么时候读了哪个管理端点、
   * 归一化后的过滤条件"，不记结果数据、不记自由文本参数原值。
   */
  | 'ADMIN_READ'

/** 业务任务状态。waiting_approval 属阶段五，本阶段 CHECK 不含该值。 */
export type TaskStatus = 'running' | 'succeeded' | 'failed' | 'cancelled'

export interface AuditEvent {
  eventId: string
  taskId: string | null
  seq: number
  kind: AuditEventKind
  at: string
  subject: string
  tenant: string
  toolName: string
  callId: string
  rootCallId: string
  sessionId: string | null
  denyCode: string | null
  message: string | null
  argumentsSnapshot: string | null
  argumentsHash: string | null
  /** 端到端请求 ID（HTTP 路径 X-Request-Id）；harness 路径为 null。 */
  requestId?: string | null
  /**
   * 治理决策元数据（development-plan 2.1；迁移 0013 起）。
   * 仅经治理判定产生的授权类事件（AUTHORIZED/AUTH_DENIED/ADMIN_READ）填充；
   * 存量行与其他事件为 null。与 H1 审批 decision_id 命名空间不同。
   */
  policyVersion?: string | null
  authzDecisionId?: string | null
}

export interface BusinessTask {
  taskId: string
  callId: string
  rootCallId: string
  sessionId: string | null
  subject: string
  tenant: string
  toolName: string
  status: TaskStatus
  idempotencyKey: string | null
  failureReason: string | null
  createdAt: string
  endedAt: string | null
}

export class IllegalTaskTransitionError extends Error {
  constructor(readonly from: string, readonly to: string) {
    super(`非法任务状态迁移：${from} -> ${to}`)
    this.name = 'IllegalTaskTransitionError'
  }
}

export class TaskNotFoundError extends Error {
  constructor(readonly callId: string) {
    super(`找不到 callId 对应的业务任务：${callId}`)
    this.name = 'TaskNotFoundError'
  }
}

export const ANONYMOUS_SUBJECT = '<anonymous>'
export const TRUNCATION_MARKER = '…<truncated>'
export const SNAPSHOT_MAX_BYTES = 4096


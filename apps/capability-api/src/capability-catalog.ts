/**
 * 阶段六 T5：路由能力目录（`/api/admin/capabilities` 的 routes 部分）。
 *
 * 契约（Spec 02 BR15 / US-24）：返回"运行中实际注册的路由 → toolName → 所需权限"。
 *
 * **为什么是静态表而不是反射 4 个 matcher**：
 *   仓库里没有统一的 capability 注册表——路由散在四处：
 *     · `pipeline.ts: matchRoute`        —— 私有 if 分支（T5 已加性导出）
 *     · `workflow-routes.ts`             —— matcher + **服务层**权限现判，无 toolName
 *     · `knowledge-routes.ts: ROUTE_TOOL` —— 显式表
 *     · `admin-routes.ts: KIND_TO_TOOL`   —— 显式表
 *   反射调用需要构造请求、还会把"匹配失败"与"无权限"混在一起。静态表 + 测试
 *   逐条与各 matcher 交叉断言，是更可控的做法（与 US-24「抽 3 条断言」一致）。
 *
 * **诚实反映架构差异**（用户裁决 2026-10-23）：
 *   workflow 与 debug 路由**没有治理工具名**——它们的权限由服务层
 *   `caller.permissions.includes(...)` 现判（`workflow-service.ts:100` 等），
 *   debug 路由甚至无治理、仅租户校验。这些条目 `toolName: null`，并用
 *   `governedBy` 说明权限落点，**不编造仓库中不存在的标识符**。
 */
import { BOSS_AGENT_TOOL } from '@boss-agent/contracts'

/** 权限判定落点。 */
export type GovernedBy =
  /** `GovernanceService.authorize` 的 switch 分支（有 toolName）。 */
  | 'governance'
  /** 服务层 `permissions.includes(...)` 现判（无 toolName）。 */
  | 'service-layer'
  /** 无治理判定（仅租户校验）。 */
  | 'none'

/** 装配条件。 */
export type RegisteredWhen =
  /** 恒装配。 */
  | 'always'
  /** 仅 development + BOSS_AGENT_DEBUG_WORKFLOWS=on。 */
  | 'debug'

export interface RouteCatalogEntry {
  method: 'GET' | 'POST' | 'DELETE'
  /** 路径模式；`:param` 为路径参数占位。 */
  path: string
  /** 治理工具名；无 toolName 的组为 null。 */
  toolName: string | null
  /** 所需权限；无权限门的路由为 null。 */
  permission: string | null
  governedBy: GovernedBy
  registeredWhen: RegisteredWhen
}

/** capability 主管道（`pipeline.ts: matchRoute`，走 GovernanceService）。 */
const CAPABILITY_ROUTES: RouteCatalogEntry[] = [
  {
    method: 'GET',
    path: '/v1/supply-chain/plants/:plant/materials/:materialCode/stock',
    toolName: BOSS_AGENT_TOOL.queryStock,
    permission: 'stock:read',
    governedBy: 'governance',
    registeredWhen: 'always',
  },
  {
    method: 'GET',
    path: '/v1/supply-chain/purchase-orders/:orderNo',
    toolName: BOSS_AGENT_TOOL.queryPurchaseOrder,
    permission: 'purchase:read',
    governedBy: 'governance',
    registeredWhen: 'always',
  },
]

/** 知识库（`knowledge-routes.ts: ROUTE_TOOL`，走 GovernanceService）。 */
const KNOWLEDGE_ROUTES: RouteCatalogEntry[] = [
  {
    method: 'POST',
    path: '/v1/knowledge/documents',
    toolName: BOSS_AGENT_TOOL.ingestKnowledgeDocument,
    permission: 'knowledge:ingest',
    governedBy: 'governance',
    registeredWhen: 'always',
  },
  {
    method: 'POST',
    path: '/v1/knowledge/search',
    toolName: BOSS_AGENT_TOOL.searchKnowledge,
    permission: 'knowledge:search',
    governedBy: 'governance',
    registeredWhen: 'always',
  },
  {
    method: 'GET',
    path: '/v1/knowledge/documents/:id',
    toolName: BOSS_AGENT_TOOL.getKnowledgeDocument,
    permission: 'knowledge:read',
    governedBy: 'governance',
    registeredWhen: 'always',
  },
  {
    method: 'DELETE',
    path: '/v1/knowledge/documents/:id',
    toolName: BOSS_AGENT_TOOL.removeKnowledgeDocument,
    permission: 'knowledge:ingest',
    governedBy: 'governance',
    registeredWhen: 'always',
  },
  {
    method: 'GET',
    path: '/v1/knowledge/documents/:id/jobs',
    toolName: BOSS_AGENT_TOOL.getKnowledgeDocument,
    // P2.2（W4 阶段 2 提交 4）：GET 类端点口径统一 read（与治理层 getKnowledgeDocument 分支同口径）
    permission: 'knowledge:read',
    governedBy: 'governance',
    registeredWhen: 'always',
  },
  {
    method: 'GET',
    path: '/v1/knowledge/documents',
    toolName: BOSS_AGENT_TOOL.searchKnowledge,
    permission: 'knowledge:search',
    governedBy: 'governance',
    registeredWhen: 'always',
  },
  {
    method: 'GET',
    path: '/v1/knowledge/documents/:id/chunks',
    toolName: BOSS_AGENT_TOOL.getKnowledgeDocument,
    // P2.2：GET 类端点口径统一 read（与治理层 getKnowledgeDocument 分支同口径）
    permission: 'knowledge:read',
    governedBy: 'governance',
    registeredWhen: 'always',
  },
  {
    method: 'GET',
    path: '/v1/knowledge/documents/:id/content',
    toolName: BOSS_AGENT_TOOL.getKnowledgeDocument,
    permission: 'knowledge:read',
    governedBy: 'governance',
    registeredWhen: 'always',
  },
  {
    method: 'POST',
    path: '/v1/knowledge/documents/:id/retry',
    toolName: BOSS_AGENT_TOOL.retryKnowledgeJob,
    permission: 'knowledge:ingest',
    governedBy: 'governance',
    registeredWhen: 'always',
  },
  // W4 阶段 2：知识空间端点（spaces/members；授权 gate 见 KNOWLEDGE_SPACE_PERMISSION_RULES）
  {
    method: 'POST',
    path: '/v1/knowledge/spaces',
    toolName: BOSS_AGENT_TOOL.createKnowledgeSpace,
    permission: 'knowledge:space:create',
    governedBy: 'governance',
    registeredWhen: 'always',
  },
  {
    method: 'GET',
    path: '/v1/knowledge/spaces',
    toolName: BOSS_AGENT_TOOL.listKnowledgeSpaces,
    permission: 'knowledge:search',
    governedBy: 'governance',
    registeredWhen: 'always',
  },
  {
    method: 'GET',
    path: '/v1/knowledge/spaces/:id/members',
    toolName: BOSS_AGENT_TOOL.listKnowledgeSpaces,
    permission: 'knowledge:search',
    governedBy: 'governance',
    registeredWhen: 'always',
  },
  {
    method: 'POST',
    path: '/v1/knowledge/spaces/:id/members',
    toolName: BOSS_AGENT_TOOL.adminKnowledgeSpaceMembers,
    permission: 'knowledge:space:admin',
    governedBy: 'governance',
    registeredWhen: 'always',
  },
  {
    method: 'DELETE',
    path: '/v1/knowledge/spaces/:id',
    toolName: BOSS_AGENT_TOOL.deleteKnowledgeSpace,
    permission: 'knowledge:space:admin',
    governedBy: 'governance',
    registeredWhen: 'always',
  },
]

/** EIP 语义查询（`semantic-query-routes.ts: ROUTE_TOOL`，走 GovernanceService；装配受控连接后注册）。 */
const SEMANTIC_ROUTES: RouteCatalogEntry[] = [
  {
    method: 'POST',
    path: '/v1/integration/semantic-query',
    toolName: BOSS_AGENT_TOOL.semanticQuery,
    permission: 'integration:semantic-query',
    governedBy: 'governance',
    registeredWhen: 'always',
  },
  {
    method: 'POST',
    path: '/v1/integration/semantic-metric',
    toolName: BOSS_AGENT_TOOL.semanticQuery,
    permission: 'integration:semantic-query',
    governedBy: 'governance',
    registeredWhen: 'always',
  },
]

/** 管理面（`admin-routes.ts: KIND_TO_TOOL`，走 GovernanceService）。 */
const ADMIN_ROUTES: RouteCatalogEntry[] = [
  {
    method: 'GET',
    path: '/api/admin/health',
    toolName: BOSS_AGENT_TOOL.adminHealth,
    permission: 'admin:health:read',
    governedBy: 'governance',
    registeredWhen: 'always',
  },
  {
    method: 'GET',
    path: '/api/admin/audit/events',
    toolName: BOSS_AGENT_TOOL.adminAuditRead,
    permission: 'admin:audit:read',
    governedBy: 'governance',
    registeredWhen: 'always',
  },
  {
    method: 'GET',
    path: '/api/admin/tasks',
    toolName: BOSS_AGENT_TOOL.adminTasksRead,
    permission: 'admin:tasks:read',
    governedBy: 'governance',
    registeredWhen: 'always',
  },
  {
    method: 'GET',
    path: '/api/admin/workflows',
    toolName: BOSS_AGENT_TOOL.adminWorkflowsRead,
    permission: 'admin:workflows:read',
    governedBy: 'governance',
    registeredWhen: 'always',
  },
  {
    method: 'GET',
    path: '/api/admin/traces/:requestId',
    toolName: BOSS_AGENT_TOOL.adminTraceRead,
    permission: 'admin:trace:read',
    governedBy: 'governance',
    registeredWhen: 'always',
  },
  {
    method: 'GET',
    path: '/api/admin/capabilities',
    toolName: BOSS_AGENT_TOOL.adminCapabilitiesRead,
    permission: 'admin:capabilities:read',
    governedBy: 'governance',
    registeredWhen: 'always',
  },
  {
    method: 'GET',
    path: '/api/admin/alerts',
    toolName: BOSS_AGENT_TOOL.adminAlertsRead,
    permission: 'admin:alerts:read',
    governedBy: 'governance',
    registeredWhen: 'always',
  },
]

/**
 * 工作流路由（`workflow-routes.ts`）。
 *
 * **无 toolName**：该文件不调用 GovernanceService，权限由服务层
 * `permissions.includes(...)` 现判。`governedBy: 'service-layer'` 明示这一点，
 * 避免运维误读为"没有权限门"。
 */
const WORKFLOW_ROUTES: RouteCatalogEntry[] = [
  { method: 'POST', path: '/api/workflows', toolName: null, permission: 'workflow:start', governedBy: 'service-layer', registeredWhen: 'always' },
  { method: 'GET', path: '/api/workflows', toolName: null, permission: 'workflow:read', governedBy: 'service-layer', registeredWhen: 'always' },
  { method: 'GET', path: '/api/workflows/:id', toolName: null, permission: 'workflow:read', governedBy: 'service-layer', registeredWhen: 'always' },
  { method: 'POST', path: '/api/workflows/:id/start', toolName: null, permission: 'workflow:start', governedBy: 'service-layer', registeredWhen: 'always' },
  { method: 'POST', path: '/api/workflows/:id/cancel', toolName: null, permission: 'workflow:start', governedBy: 'service-layer', registeredWhen: 'always' },
  { method: 'GET', path: '/api/workflows/:id/approvals', toolName: null, permission: 'workflow:read', governedBy: 'service-layer', registeredWhen: 'always' },
  { method: 'POST', path: '/api/workflows/:id/steps/:seq/decision', toolName: null, permission: 'workflow:approve', governedBy: 'service-layer', registeredWhen: 'always' },
  { method: 'POST', path: '/api/workflows/:id/steps/:seq/retry', toolName: null, permission: 'workflow:retry', governedBy: 'service-layer', registeredWhen: 'always' },
  { method: 'POST', path: '/api/workflows/:id/steps/:seq/skip', toolName: null, permission: 'workflow:skip', governedBy: 'service-layer', registeredWhen: 'always' },
  { method: 'POST', path: '/api/workflows/:id/reconciliations/:rid/resolve', toolName: null, permission: 'workflow:resolve', governedBy: 'service-layer', registeredWhen: 'always' },
  { method: 'POST', path: '/api/workflows/:id/audit-gaps/:gid/acknowledge', toolName: null, permission: 'workflow:acknowledge', governedBy: 'service-layer', registeredWhen: 'always' },
  { method: 'POST', path: '/api/workflows/:id/compensation-plans/:pid/confirm', toolName: null, permission: 'workflow:compensate', governedBy: 'service-layer', registeredWhen: 'always' },
  { method: 'POST', path: '/api/workflows/:id/compensation-plans/:pid/dismiss', toolName: null, permission: 'workflow:compensate', governedBy: 'service-layer', registeredWhen: 'always' },
  { method: 'POST', path: '/api/workflows/:id/compensation-actions/:aid/retry', toolName: null, permission: 'workflow:compensate', governedBy: 'service-layer', registeredWhen: 'always' },
  // ADR-0004：申请人撤销（服务层判定申请人身份，粗粒度 workflow:read 门）
  { method: 'POST', path: '/api/workflows/:id/approvals/:approvalId/cancel', toolName: null, permission: 'workflow:read', governedBy: 'service-layer', registeredWhen: 'always' },
  // ADR-0004：重新发起（运维/交付触点）
  { method: 'POST', path: '/api/workflows/:id/steps/:seq/approval-requests', toolName: null, permission: 'workflow:retry', governedBy: 'service-layer', registeredWhen: 'always' },
  // ADR-0004 v9/D-3：D7 拦截写步骤的原地重验（仅人工，不自动恢复）
  { method: 'POST', path: '/api/workflows/:id/steps/:seq/reconfirm', toolName: null, permission: 'workflow:retry', governedBy: 'service-layer', registeredWhen: 'always' },
  // 集成契约：已注册流程定义清单（最小暴露：名称/版本/描述）
  { method: 'GET', path: '/api/workflows/definitions', toolName: null, permission: 'workflow:read', governedBy: 'service-layer', registeredWhen: 'always' },
]

/** 公共探针（`server.ts` 前置路由，无认证、零业务数据）。 */
const PUBLIC_ROUTES: RouteCatalogEntry[] = [
  { method: 'GET', path: '/api/health', toolName: null, permission: null, governedBy: 'none', registeredWhen: 'always' },
]

/**
 * 调试路由（`debug-workflow-routes.ts`）。
 *
 * **无治理**：该文件不调用 GovernanceService，部分动作仅做租户校验。
 * `governedBy: 'none'` 是事实陈述，也是安全提示——这些路由靠
 * `BOSS_AGENT_DEBUG_WORKFLOWS=on` + development 的装配开关限制可达性，
 * 而非权限门（见 Spec 03 §2.3 与 T3 的 dev-token 收口）。
 */
const DEBUG_ROUTES: RouteCatalogEntry[] = [
  { method: 'POST', path: '/api/debug/dev-token', toolName: null, permission: null, governedBy: 'none', registeredWhen: 'debug' },
  { method: 'GET', path: '/api/debug/definitions', toolName: null, permission: null, governedBy: 'none', registeredWhen: 'debug' },
  { method: 'POST', path: '/api/debug/workflows/:id/tick', toolName: null, permission: null, governedBy: 'none', registeredWhen: 'debug' },
  { method: 'POST', path: '/api/debug/workflows/:id/recover', toolName: null, permission: null, governedBy: 'none', registeredWhen: 'debug' },
  { method: 'POST', path: '/api/debug/recovery/run', toolName: null, permission: null, governedBy: 'none', registeredWhen: 'debug' },
]

/**
 * 构造路由目录。
 *
 * @param debugEnabled 本装配是否注册调试路由（`config.debugWorkflows`）。
 *   debug 条目**始终列出**但用 `registeredWhen: 'debug'` 标注装配条件——
 *   运维需要知道"这个能力存在但当前未装配"，而不是完全看不见。
 */
export function buildRouteCatalog(debugEnabled: boolean): {
  routes: RouteCatalogEntry[]
  debugRegistered: boolean
} {
  return {
    routes: [...PUBLIC_ROUTES, ...CAPABILITY_ROUTES, ...KNOWLEDGE_ROUTES, ...SEMANTIC_ROUTES, ...ADMIN_ROUTES, ...WORKFLOW_ROUTES, ...DEBUG_ROUTES],
    debugRegistered: debugEnabled,
  }
}

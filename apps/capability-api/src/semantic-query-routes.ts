/**
 * EIP P4 语义查询路由（契约 docs/integration/eip-architecture-design.md §5.2、
 * eip-development-plan.md P4）。
 *
 * 分发模式照抄 knowledge-routes（matcher + handler）；认证与治理复用既有链：
 * 验票 → 强制点①（GovernanceService.authorize，boss_agent_semantic_query：权限
 * integration:semantic-query + DataScope 现判，deny 写审计 fail-closed）→
 * AUTHORIZED 落库 → ALS（withCaller）内构造可信 Ontology 上下文 →
 * Planner 生成受控计划（版本绑定 / sensitivity 拒算 / JOIN 模板校验 /
 * DataScope 下推）→ Connector adapter 执行 → 结果白名单过滤 → 审计终态。
 *
 * 语义查询执行器在 ALS 回调内触达 connector（与 executeDomain 同一机制）。
 *
 * 端点（均为 POST，只读）：
 *   POST /v1/integration/semantic-query  JSON {entityName, properties, relationPath?,
 *                                        filters?, maxRows?, ontologyVersion}
 *   POST /v1/integration/semantic-metric JSON {metricName, ontologyVersion}
 */
import type { CapabilityHttpResponse, CapabilityHttpRequest } from './pipeline.js'
import { principalToCallerContext, type IdentityProvider } from '@boss-agent/authn'
import {
  BOSS_AGENT_TOOL,
  type CallerContext,
  type AuthorizationDenyCode,
} from '@boss-agent/contracts'
import { GovernanceService } from '@boss-agent/governance'
import type { ConnectorRegistryReader } from '@boss-agent/connector-core'
import { OntologyService, createOntologyContext, type ContextResolverToken, type TrustedOntologyContext } from '@boss-agent/ontology'
import {
  SemanticQueryError,
  SemanticQueryPlanner,
  executeSemanticPlan,
  type SemanticQueryResult,
} from '@boss-agent/semantic-query'
import { randomUUID } from 'node:crypto'

/** 语义查询路由审计口（与 capability 管道同一 CapabilityAuditSink 形状，fail-closed 由调用方执行）。 */
export interface SemanticQueryAuditSink {
  denied(input: { caller: CallerContext; toolName: string; arguments: Record<string, unknown>; callId: string; requestId: string; denyCode: AuthorizationDenyCode; reason: string }): unknown
  authorized(input: { caller: CallerContext; toolName: string; arguments: Record<string, unknown>; callId: string; requestId: string }): unknown
  succeededText(input: { caller: CallerContext; toolName: string; arguments: Record<string, unknown>; callId: string; requestId: string; message: string }): unknown
  failed(input: { caller: CallerContext; toolName: string; arguments: Record<string, unknown>; callId: string; requestId: string; reason: string }): unknown
}

export interface SemanticQueryRouteDeps {
  provider: IdentityProvider
  /** Planner + 执行（composition 装配：OntologyService / ConnectorRegistry / scopeColumn）。 */
  service: SemanticQueryService
  /** ALS 主体通道（composition 的 CallerContextRegistry）。 */
  registry: { withCaller<T>(caller: CallerContext, fn: () => Promise<T>): Promise<T>; resolve(sessionId?: string): CallerContext | undefined }
  /** 强制点①：与 capability 管道同一个 GovernanceService 实例。 */
  governance: Pick<GovernanceService, 'authorize'>
  /** 审计（boss_agent_audit_events 三态；查询参数不入审计——只记形状）。 */
  audit: SemanticQueryAuditSink
  /** callId 生成（与任务 ID 同源）。 */
  newCallId: () => string
  requestId?: string
}

export interface SemanticQueryService {
  /**
   * 按 ALS 主体构造 Planner（TrustedOntologyContext 每请求现构造——
   * OntologyService assertTrusted 只接受可信令牌产出的上下文）。
   */
  plannerFor(trusted: TrustedOntologyContext, allowedScopes: readonly string[]): SemanticQueryPlanner
  execute(deps: { connectionId: string; connectorKind: 'mysql' | 'postgres' | 'http' | 'sqlite' }, plan: import('@boss-agent/semantic-query').SemanticPlan, caller: { tenant: string; subject: string }): Promise<SemanticQueryResult>
  /** 首期装配的受控连接清单（entity_mapping 的 connection_id 必须落在清单内）。 */
  connections: readonly { readonly connectionId: string; readonly connectorKind: 'mysql' | 'postgres' | 'http' | 'sqlite' }[]
  /** 可信 Ontology 上下文解析令牌（composition 的 bindContextResolver 产物）。 */
  resolverToken: ContextResolverToken
}

export interface MatchedSemanticRoute {
  kind: 'query' | 'metric'
}

const ROUTE_TOOL: Record<MatchedSemanticRoute['kind'], string> = {
  query: BOSS_AGENT_TOOL.semanticQuery,
  metric: BOSS_AGENT_TOOL.semanticQuery,
}

const PREFIX_SEGMENTS = ['v1', 'integration']
const MAX_BODY_BYTES = 64 * 1024

export function matchSemanticQueryRoute(method: string, path: string): MatchedSemanticRoute | null {
  let url: URL
  try {
    url = new URL(path, 'http://capability-api.invalid')
  } catch {
    return null
  }
  const segments = url.pathname.split('/').filter(Boolean)
  if (segments.length !== 3) return null
  if (segments[0] !== PREFIX_SEGMENTS[0] || segments[1] !== PREFIX_SEGMENTS[1]) return null
  if (method !== 'POST') return null
  if (segments[2] === 'semantic-query') return { kind: 'query' }
  if (segments[2] === 'semantic-metric') return { kind: 'metric' }
  return null
}

export async function handleSemanticQueryRoute(
  deps: SemanticQueryRouteDeps,
  req: CapabilityHttpRequest,
  matched: MatchedSemanticRoute,
): Promise<CapabilityHttpResponse> {
  const requestId = deps.requestId ?? req.requestIdHeader ?? randomUUID()
  const headers = { 'X-Request-Id': requestId, 'Cache-Control': 'no-store', 'content-type': 'application/json; charset=utf-8' }
  const fail = (status: number, code: string, message: string): CapabilityHttpResponse => ({
    status,
    headers,
    body: { error: { code, message, requestId } },
    requestId,
  })
  const ok = (status: number, data: unknown, callId?: string): CapabilityHttpResponse => ({
    status,
    headers: callId ? { ...headers, 'X-BossAgent-Call-Id': callId } : headers,
    body: { data, meta: { requestId } },
    requestId,
    callId,
  })

  const toolName = ROUTE_TOOL[matched.kind]
  // 审计参数快照不含查询正文：只记请求形状（plan kind + 正文长度）
  const auditArguments = { plan: matched.kind, bodyLength: typeof req.body === 'string' ? req.body.length : 0 }

  // 1. 认证：身份只来自 JWT（失败不写审计——主体尚不可信）
  let caller: CallerContext
  try {
    const principal = await deps.provider.authenticate({ authorizationHeader: req.authorizationHeader })
    caller = principalToCallerContext(principal)
  } catch {
    return fail(401, 'authentication-failed', '认证失败')
  }

  const callId = deps.newCallId()
  const traceHeaders = { 'X-BossAgent-Call-Id': callId }

  // 2. 强制点①：与 capability 管道同一 GovernanceService（deny → audit.denied → fail-closed）
  let decision: { permitted: boolean; code?: AuthorizationDenyCode; reason?: string }
  try {
    decision = deps.governance.authorize({ caller, toolName, arguments: auditArguments })
  } catch {
    return { status: 503, headers: { ...headers, ...traceHeaders }, body: { error: { code: 'governance-unavailable', message: '治理服务不可用，拒绝执行', requestId } }, requestId, callId }
  }
  if (!decision.permitted) {
    try {
      deps.audit.denied({ caller, toolName, arguments: auditArguments, callId, requestId, denyCode: decision.code ?? 'unauthorized-tool', reason: decision.reason ?? 'denied' })
    } catch {
      return { status: 503, headers: { ...headers, ...traceHeaders }, body: { error: { code: 'audit-unavailable', message: '审计不可用，拒绝执行', requestId } }, requestId, callId }
    }
    return { status: 403, headers: { ...headers, ...traceHeaders }, body: { error: { code: 'permission-denied', message: decision.reason ?? '无权执行该操作', requestId } }, requestId, callId }
  }

  // 3. 触达领域前落 AUTHORIZED；写失败 → 503 零执行
  try {
    deps.audit.authorized({ caller, toolName, arguments: auditArguments, callId, requestId })
  } catch {
    return { status: 503, headers: { ...headers, ...traceHeaders }, body: { error: { code: 'audit-unavailable', message: '审计不可用，拒绝执行', requestId } }, requestId, callId }
  }

  // 4. 请求体：JSON（大小限制防滥用；错误体不回显原文）
  const body = typeof req.body === 'string' && req.body.length > 0 ? req.body : null
  if (!body) return fail(400, 'semantic-body-required', '缺少 JSON 请求体')
  if (body.length > MAX_BODY_BYTES) return fail(413, 'semantic-payload-too-large', `请求体超过 ${MAX_BODY_BYTES} 字节上限`)
  let parsed: Record<string, unknown>
  try {
    parsed = JSON.parse(body) as Record<string, unknown>
  } catch {
    return fail(400, 'semantic-body-invalid', '请求体必须是合法 JSON')
  }

  // 5. ALS 请求级身份：可信 Ontology 上下文在 withCaller 回调内构造（与 executeDomain 同一机制）
  return deps.registry.withCaller(caller, async () => {
    try {
      const trusted = createOntologyContext(deps.service.resolverToken, null)
      const planner = deps.service.plannerFor(trusted, caller.dataScopes)
      const response = matched.kind === 'query'
        ? await handleQuery(deps, planner, caller, parsed, callId, ok, fail)
        : await handleMetric(deps, planner, caller, parsed, callId, ok, fail)
      deps.audit.succeededText({
        caller, toolName, arguments: auditArguments, callId, requestId,
        // 审计消息只含计划锚点（行数/连接/版本），不含查询参数与数据
        message: response.status === 200
          ? planAnchorOf(response)
          : `error:${response.status}`,
      })
      return response
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      try {
        deps.audit.failed({ caller, toolName, arguments: auditArguments, callId, requestId, reason: message })
      } catch {
        return { status: 503, headers: { ...headers, ...traceHeaders }, body: { error: { code: 'audit-unavailable', message: '审计不可用，拒绝执行', requestId } }, requestId, callId }
      }
      if (error instanceof SemanticQueryError) return fail(400, error.code, error.message)
      throw error
    }
  })
}

/** 审计成功消息锚点：rowCount/connectionId/ontologyVersion（无业务数据）。 */
function planAnchorOf(response: CapabilityHttpResponse): string {
  const data = (response.body as { data?: { provenance?: { connectionId: string; ontologyVersion: number }; rows?: unknown[] } }).data
  return `plan-rows:${data?.rows?.length ?? 0};conn:${data?.provenance?.connectionId ?? 'n/a'};ontology:v${data?.provenance?.ontologyVersion ?? 'n/a'}`
}

async function handleQuery(
  deps: SemanticQueryRouteDeps,
  planner: SemanticQueryPlanner,
  caller: CallerContext,
  body: Record<string, unknown>,
  callId: string,
  ok: (status: number, data: unknown, callId?: string) => CapabilityHttpResponse,
  fail: (status: number, code: string, message: string) => CapabilityHttpResponse,
): Promise<CapabilityHttpResponse> {
  const ontologyVersion = body['ontologyVersion']
  if (typeof ontologyVersion !== 'number' || !Number.isSafeInteger(ontologyVersion) || ontologyVersion < 1) {
    return fail(400, 'semantic-plan-invalid', 'ontologyVersion 必须是已发布版本号（正整数）')
  }
  const entityName = body['entityName']
  if (typeof entityName !== 'string' || entityName.length === 0) {
    return fail(400, 'semantic-plan-invalid', 'entityName 必须是非空字符串')
  }
  const properties = body['properties']
  if (!Array.isArray(properties) || properties.length === 0 || properties.some((p) => typeof p !== 'string')) {
    return fail(400, 'semantic-plan-invalid', 'properties 必须是非空字符串数组')
  }
  const relationPath = body['relationPath']
  if (relationPath !== undefined && (!Array.isArray(relationPath) || relationPath.some((r) => typeof r !== 'string'))) {
    return fail(400, 'semantic-plan-invalid', 'relationPath 必须是字符串数组')
  }
  const filters = body['filters']
  if (filters !== undefined) {
    if (!Array.isArray(filters)) return fail(400, 'semantic-plan-invalid', 'filters 必须是数组')
    for (const filter of filters) {
      const f = filter as Record<string, unknown> | null
      if (!f || typeof f !== 'object'
        || typeof f['property'] !== 'string'
        || !['eq', 'gt', 'lt', 'gte', 'lte'].includes(String(f['operator']))
        || !(['string', 'number', 'boolean'].includes(typeof f['value']) || f['value'] === null)) {
        return fail(400, 'semantic-plan-invalid', 'filters 每项必须是 {property, operator(eq|gt|lt|gte|lte), value(标量)}')
      }
    }
  }
  const maxRows = body['maxRows']
  if (maxRows !== undefined && (typeof maxRows !== 'number' || !Number.isSafeInteger(maxRows))) {
    return fail(400, 'semantic-plan-invalid', 'maxRows 必须是正整数')
  }

  // 计划生成（Planner 全链 fail-closed 校验）→ 执行（ALS 内触达 connector）
  const plan = planner.buildQueryPlan(
    {
      entityName,
      properties: properties as readonly string[],
      relationPath: relationPath as readonly string[] | undefined,
      filters: (filters ?? []) as readonly { property: string; operator: 'eq' | 'gt' | 'lt' | 'gte' | 'lte'; value: string | number | boolean | null }[],
      maxRows: maxRows as number | undefined,
    },
    ontologyVersion,
  )
  const connection = resolveConnection(deps.service)
  const result = await deps.service.execute(
    { connectionId: connection.connectionId, connectorKind: connection.connectorKind },
    plan,
    { tenant: caller.tenant, subject: caller.subject },
  )
  return ok(200, result, callId)
}

async function handleMetric(
  deps: SemanticQueryRouteDeps,
  planner: SemanticQueryPlanner,
  caller: CallerContext,
  body: Record<string, unknown>,
  callId: string,
  ok: (status: number, data: unknown, callId?: string) => CapabilityHttpResponse,
  fail: (status: number, code: string, message: string) => CapabilityHttpResponse,
): Promise<CapabilityHttpResponse> {
  const ontologyVersion = body['ontologyVersion']
  if (typeof ontologyVersion !== 'number' || !Number.isSafeInteger(ontologyVersion) || ontologyVersion < 1) {
    return fail(400, 'semantic-plan-invalid', 'ontologyVersion 必须是已发布版本号（正整数）')
  }
  const metricName = body['metricName']
  if (typeof metricName !== 'string' || metricName.length === 0) {
    return fail(400, 'semantic-plan-invalid', 'metricName 必须是非空字符串')
  }
  const plan = planner.buildMetricPlan(metricName, ontologyVersion)
  const connection = resolveConnection(deps.service)
  const result = await deps.service.execute(
    { connectionId: connection.connectionId, connectorKind: connection.connectorKind },
    plan,
    { tenant: caller.tenant, subject: caller.subject },
  )
  return ok(200, result, callId)
}

/** 连接解析（首期收窄）：装配清单内单连接；entity_mapping 的 connection_id 必须落在清单内。 */
function resolveConnection(service: SemanticQueryService): { connectionId: string; connectorKind: 'mysql' | 'postgres' | 'http' | 'sqlite' } {
  const connection = service.connections[0]
  if (!connection) {
    throw new SemanticQueryError('semantic-mapping-invalid', '装配未提供可用的语义查询连接')
  }
  return connection
}

// ---------------------------------------------------------------------------
// composition 装配件
// ---------------------------------------------------------------------------

export interface ComposeSemanticQueryServiceOptions {
  ontology: OntologyService
  /** 连接器注册表（装配期收编，冻结后只读）。 */
  connectorRegistry: ConnectorRegistryReader
  /** Ontology 可信上下文解析令牌（同一 CallerContextRegistry 的 bindContextResolver 产物）。 */
  resolverToken: ContextResolverToken
  /** DataScope 下推列（首期装配级配置；P6 扩展为实体/属性级规则）。 */
  scopeColumn?: string
  /** 受控连接清单（首期单连接）。 */
  connections: readonly { readonly connectionId: string; readonly connectorKind: 'mysql' | 'postgres' | 'http' | 'sqlite' }[]
  /**
   * EIP P7：执行前连接预备（凭证解引用 + mysql 探活建池）。MysqlAdapter 是
   * fail-closed 设计——executeQuery 前必须先建立已校验连接，否则抛
   * mysql-connection-not-established。缺省 undefined = 不预备（仅 sqlite 等无池
   * 连接器适用）。生产装配经 semantic-credential.ts 走 Vault 解引用链。
   */
  prepareConnection?: (connectionId: string, tenantId: string) => Promise<void>
}

/**
 * 装配语义查询服务：Planner 每请求在 ALS 内构造（可信上下文现造现用），
 * 执行走 ConnectorRegistry 只读视图 + 结果白名单/脱敏。
 */
export function composeSemanticQueryService(
  options: ComposeSemanticQueryServiceOptions,
): SemanticQueryService {
  return {
    resolverToken: options.resolverToken,
    connections: options.connections,
    plannerFor(trusted, allowedScopes) {
      return new SemanticQueryPlanner({
        ontology: options.ontology,
        trusted,
        allowedScopes,
        scopeColumn: options.scopeColumn,
        // P8 审查修复：映射 connectionId 必须落在声明清单内（治理旁路封堵）
        declaredConnections: options.connections,
      })
    },
    async execute(deps, plan, caller) {
      // P7：执行前固定预备步骤（每调用现查连接治理状态 + 探活建池）。
      // P8 审查问题一修复：tenantId 来自治理链判定后的 caller（ALS 主体），
      // 连接记录按 (tenant, connection) 双条件定位——租户隔离不依赖 ID 全局唯一。
      if (options.prepareConnection) {
        await options.prepareConnection(deps.connectionId, caller.tenant)
      }
      return executeSemanticPlan(
        {
          registry: options.connectorRegistry,
          connectionId: deps.connectionId,
          connectorKind: deps.connectorKind,
          caller,
        },
        plan,
      )
    },
  }
}

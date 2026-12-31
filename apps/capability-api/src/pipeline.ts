import { randomUUID } from 'node:crypto'
import {
  BOSS_AGENT_TOOL,
  PLANT_PATTERN,
  type AuthorizationDenyCode,
  type CallerContext,
} from '@boss-agent/contracts'
import type { IdentityProvider } from '@boss-agent/authn'
import { principalToCallerContext } from '@boss-agent/authn'
import type { CallerContextRegistry } from '@boss-agent/identity'
import { GovernanceService } from '@boss-agent/governance'
import type { HttpCallMeta } from '@boss-agent/connector-http'
import {
  createConnectorContext,
  InventoryService,
  type ContextResolverToken,
  type ToolEnvelope,
} from '@boss-agent/domain-supply-chain'
import type { PurchaseOrderDto, StockLevelDto } from '@boss-agent/domain-supply-chain'
import { CapabilityAuditSink, newCallId } from './audit-sink.js'
import {
  AuditUnavailableError,
  denyToHttp,
  errorBody,
  errorToHttp,
  idHeaders,
  InvalidArgumentsError,
} from './error-map.js'

export interface CapabilityHttpRequest {
  readonly method: string
  readonly path: string
  readonly authorizationHeader: string | undefined
  /** 入站 X-Request-Id（工作台端到端追踪 ID）；非法或缺省由底座生成。 */
  readonly requestIdHeader?: string
  readonly signal?: AbortSignal
  /** 原始请求头（工作流路由读取 Idempotency-Key 等；capability 管道不使用）。 */
  readonly headers?: Record<string, string | string[] | undefined>
  /** 请求体（工作流 POST 路由使用；capability 管道为 GET 语义，不读取）。 */
  readonly body?: unknown
}

/** 对外成功响应元信息。 */
export interface CapabilityMeta {
  readonly requestId: string
  /** 底座审计 callId；一次请求未来可能产生多个调用，当前与请求 1:1。 */
  readonly callId: string
  /** 连接器执行记录（底座侧测量值，白名单字段，不含 url/凭证/上游原文）。 */
  readonly connector?: Pick<
    HttpCallMeta,
    'connector' | 'outcome' | 'httpStatus' | 'attempts' | 'retried' | 'durationMs' | 'attemptsLog'
  >
}

export interface CapabilityHttpResponse {
  readonly status: number
  readonly headers?: Record<string, string>
  readonly body: unknown
  /** 认证失败（主体尚不可信）：只供 stderr 安全日志，不含 token。 */
  readonly securityLog?: { event: string; code: string; path: string }
  /** 响应关联 ID（server 据此统一设置响应头）。 */
  readonly requestId: string
  readonly callId?: string
}

export interface CapabilityServerDeps {
  readonly provider: IdentityProvider
  readonly governance: GovernanceService
  readonly registry: CallerContextRegistry
  readonly resolverToken: ContextResolverToken
  readonly inventory: InventoryService
  readonly audit: Pick<
    CapabilityAuditSink,
    'authorized' | 'denied' | 'succeeded' | 'succeededText' | 'failed'
  >
  /**
   * 阶段六 T7（加性可选）：审计写失败的即时告警通道。四个 audit catch 点
   * （denied/authorized/succeeded/failed）在返回 503 前 emit——caller 在
   * 作用域内直接取 tenant。不注入则行为与 T7 前一致。
   */
  readonly alerts?: Pick<import('./admin-alerts.js').AlertCollector, 'emitAuditSinkFailed'>
  /** v2.1 提交 1（方案 B）：桥票据 lsid 撤权校验存储（= audit 库的 BossAgentStorage）。 */
  readonly storage?: Pick<import('@boss-agent/storage').BossAgentStorage, 'prepare'>
}

const ARG_PATTERN = /^[A-Za-z0-9_-]{1,32}$/
const REQUEST_ID_PATTERN = /^[A-Za-z0-9:_-]{1,128}$/

interface MatchedRoute {
  toolName: string
  arguments: Record<string, string>
  kind: 'stock' | 'purchase-order'
}

/**
 * 强制点①的全部逻辑（不碰 HTTP 套接字）：
 * 验票 → 映射身份 → 同一治理关判定 → AUTHORIZED 落库 → ALS 内执行域服务 → 终态落库。
 * 连接器只可能在 withCaller 回调内被触达。
 */
export async function invokeCapability(
  deps: CapabilityServerDeps,
  req: CapabilityHttpRequest,
): Promise<CapabilityHttpResponse> {
  const requestId = resolveRequestId(req.requestIdHeader)
  if (req.method === 'GET' && req.path.split('?')[0] === '/__health') {
    return { status: 200, body: { status: 'up' }, requestId }
  }

  let route: MatchedRoute | null = null
  try {
    route = matchRoute(req.method, req.path)
  } catch (error) {
    return errorResponse(error, requestId)
  }
  if (route === null) {
    return {
      status: 404,
      headers: idHeaders(requestId),
      body: errorBody('not_found', '未知路由', requestId),
      requestId,
    }
  }

  // 1. 验票（认证失败不写审计——主体尚不可信；调用方记 stderr 安全日志）
  let caller: CallerContext
  try {
    const principal = await deps.provider.authenticate({
      authorizationHeader: req.authorizationHeader,
    })
    caller = principalToCallerContext(principal)
  } catch (error) {
    const mapped = errorToHttp(error)
    const code = mapped.code === 'internal-error' ? 'authentication-failed' : mapped.code
    return {
      status: mapped.status,
      headers: { ...mapped.headers, ...idHeaders(requestId) },
      body: errorBody(code, '认证失败', requestId),
      requestId,
      securityLog: { event: 'authentication-failed', code, path: pathnameOf(req.path) },
    }
  }

  const callId = newCallId()
  const traceH = tracingHeaders(requestId, callId)

  // 2. 强制点①：与 pre-execute 同一个 GovernanceService.authorize
  let denyCode: AuthorizationDenyCode | undefined
  let denyReason: string | undefined
  // 2.1 决策元数据：授权类审计事件关联本次判定
  let authzDecisionId: string | undefined
  let policyVersion: string | undefined
  try {
    const decision = deps.governance.authorize({
      caller,
      toolName: route.toolName,
      arguments: route.arguments,
    })
    authzDecisionId = decision.authzDecisionId
    policyVersion = decision.policyVersion
    if (!decision.permitted) {
      denyCode = decision.code
      denyReason = decision.reason
    }
  } catch {
    // 治理判定自身故障：fail-closed，不触达连接器
    return {
      status: 503,
      headers: traceH,
      body: errorBody('governance-unavailable', '治理服务不可用，拒绝执行', requestId),
      requestId,
      callId,
    }
  }
  if (denyCode !== undefined) {
    try {
      deps.audit.denied({
        caller,
        toolName: route.toolName,
        arguments: route.arguments,
        callId,
        denyCode,
        reason: denyReason!,
        requestId,
        // 2.1 决策元数据：AUTH_DENIED 关联本次治理判定
        decision: { authzDecisionId: authzDecisionId!, policyVersion: policyVersion! },
      })
    } catch {
      // T7：审计写失败即时告警（caller 在作用域，tenant 直接取；emit 失败不影响 503）
      try {
        deps.alerts?.emitAuditSinkFailed({ tenant: caller.tenant, requestId, at: new Date().toISOString() })
      } catch { /* 告警通道静默降级 */ }
      return {
        status: 503,
        headers: traceH,
        body: errorBody('audit-unavailable', '审计不可用，拒绝执行', requestId),
        requestId,
        callId,
      }
    }
    const mapped = denyToHttp(denyCode)
    return {
      status: mapped.status,
      headers: { ...mapped.headers, ...idHeaders },
      body: errorBody(mapped.code, denyReason!, requestId),
      requestId,
      callId,
      ...(mapped.status === 401
        ? { securityLog: { event: 'authorization-anonymous', code: denyCode, path: pathnameOf(req.path) } }
        : {}),
    }
  }

  // 3. 触达连接器前落 AUTHORIZED；写失败 → 503，零业务请求
  try {
    deps.audit.authorized({
      caller,
      toolName: route.toolName,
      arguments: route.arguments,
      callId,
      requestId,
      decision: { authzDecisionId: authzDecisionId!, policyVersion: policyVersion! },
    })
  } catch {
    try {
      deps.alerts?.emitAuditSinkFailed({ tenant: caller.tenant, requestId, at: new Date().toISOString() })
    } catch { /* 告警通道静默降级 */ }
    return {
      status: 503,
      headers: traceH,
      body: errorBody('audit-unavailable', '审计不可用，拒绝执行', requestId),
      requestId,
      callId,
    }
  }

  // 4. ALS 请求级身份：回调内凭 WeakSet 可信令牌构造连接器上下文
  try {
    const envelope = await deps.registry.withCaller(caller, () => executeDomain(deps, route!, req.signal))
    try {
      deps.audit.succeeded({
        caller,
        toolName: route.toolName,
        arguments: route.arguments,
        callId,
        requestId,
        connectorCall: envelope.connectorCall,
      })
    } catch {
      // 业务已完成（只读）却无法落终态：不返回数据，按"成功不可无记录"处理
      try {
        deps.alerts?.emitAuditSinkFailed({ tenant: caller.tenant, requestId, at: new Date().toISOString() })
      } catch { /* 告警通道静默降级 */ }
      throw new AuditUnavailableError('终态审计写入失败')
    }
    if (envelope.kind === 'not_found') {
      // 异租户与真不存在同形：统一错误体，不泄露资源存在性
      return {
        status: 404,
        headers: traceH,
        body: errorBody('not_found', '资源不存在', requestId),
        requestId,
        callId,
      }
    }
    return {
      status: 200,
      headers: traceH,
      body: successBody(envelope, requestId, callId),
      requestId,
      callId,
    }
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    try {
      deps.audit.failed({
        caller,
        toolName: route.toolName,
        arguments: route.arguments,
        callId,
        requestId,
        reason,
      })
    } catch {
      try {
        deps.alerts?.emitAuditSinkFailed({ tenant: caller.tenant, requestId, at: new Date().toISOString() })
      } catch { /* 告警通道静默降级 */ }
      return {
        status: 503,
        headers: traceH,
        body: errorBody('audit-unavailable', '审计不可用，拒绝执行', requestId),
        requestId,
        callId,
      }
    }
    return errorResponse(error, requestId, callId)
  }
}

async function executeDomain(
  deps: CapabilityServerDeps,
  route: MatchedRoute,
  signal: AbortSignal | undefined,
): Promise<ToolEnvelope<StockLevelDto | PurchaseOrderDto>> {
  const tc = createConnectorContext(deps.resolverToken, null)
  if (route.kind === 'stock') {
    return deps.inventory.queryStock(
      tc,
      { plant: route.arguments.plant!, materialCode: route.arguments.materialCode! },
      signal,
    )
  }
  return deps.inventory.queryPurchaseOrder(tc, route.arguments.orderNo!, signal)
}

function successBody(
  envelope: ToolEnvelope<StockLevelDto | PurchaseOrderDto>,
  requestId: string,
  callId: string,
): { data: unknown; meta: CapabilityMeta } {
  if (envelope.kind !== 'data') {
    return { data: null, meta: { requestId, callId } }
  }
  return {
    data: envelope.data,
    meta: { requestId, callId, connector: publicConnectorMeta(envelope.connectorCall) },
  }
}

/** 连接器元信息白名单：只暴露底座测量字段，绝不透传上游原文/URL/凭证。 */
function publicConnectorMeta(meta: HttpCallMeta): CapabilityMeta['connector'] {
  return {
    connector: meta.connector,
    outcome: meta.outcome,
    httpStatus: meta.httpStatus,
    attempts: meta.attempts,
    retried: meta.retried,
    durationMs: meta.durationMs,
    attemptsLog: meta.attemptsLog.map((a) => ({ ...a })),
  }
}

// 阶段六批次 A（I-22）：加性导出，供管理面复用同一 requestId 口径
// （此前管理面用 `admin-${Date.now().toString(36)}`：并发撞 ID 且不校验客户端值）。
function resolveRequestId(header: string | undefined): string {
  const value = (header ?? '').trim()
  return REQUEST_ID_PATTERN.test(value) ? value : randomUUID()
}
export { resolveRequestId }

function tracingHeaders(requestId: string, callId: string): Record<string, string> {
  return { 'X-Request-Id': requestId, 'X-BossAgent-Call-Id': callId }
}

/**
 * 业务路由形态匹配。
 *
 * 导出供阶段六管理面的能力目录（`/api/admin/capabilities`）做一致性断言：
 * US-24 要求"能力端点返回的路由表与运行 matchRoute 结果一致"，测试需要直接
 * 调用它比对，而不是只看目录里手写的字符串。**加性导出，行为未变。**
 */
export function matchRoute(method: string, path: string): MatchedRoute | null {
  if (method !== 'GET') return null
  const url = new URL(path, 'http://capability-api.invalid')
  const segments = url.pathname.split('/').filter(Boolean)

  if (
    segments.length === 7 &&
    segments[0] === 'v1' &&
    segments[1] === 'supply-chain' &&
    segments[2] === 'plants' &&
    segments[4] === 'materials' &&
    segments[6] === 'stock'
  ) {
    const plant = segments[3]!
    const materialCode = segments[5]!
    if (!PLANT_PATTERN.test(plant) || !ARG_PATTERN.test(materialCode)) {
      throw new InvalidArgumentsError('plant/materialCode 格式非法')
    }
    return { toolName: BOSS_AGENT_TOOL.queryStock, arguments: { plant, materialCode }, kind: 'stock' }
  }

  if (segments.length === 4 && segments[0] === 'v1' && segments[1] === 'supply-chain' && segments[2] === 'purchase-orders') {
    const orderNo = segments[3]!
    if (!ARG_PATTERN.test(orderNo)) throw new InvalidArgumentsError('orderNo 格式非法')
    return { toolName: BOSS_AGENT_TOOL.queryPurchaseOrder, arguments: { orderNo }, kind: 'purchase-order' }
  }

  return null
}

function pathnameOf(path: string): string {
  try {
    return new URL(path, 'http://capability-api.invalid').pathname
  } catch {
    return '/'
  }
}

function errorResponse(error: unknown, requestId: string, callId?: string): CapabilityHttpResponse {
  const mapped = errorToHttp(error)
  const message =
    mapped.status >= 500 ? '服务内部错误' : error instanceof Error ? error.message : '请求失败'
  return {
    status: mapped.status,
    headers: { ...mapped.headers, ...(callId ? tracingHeaders(requestId, callId) : idHeaders(requestId)) },
    body: errorBody(mapped.code, message, requestId),
    requestId,
    callId,
  }
}

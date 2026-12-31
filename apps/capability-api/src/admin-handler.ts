/**
 * 阶段六：管理面处理器（authenticate → authorize → tenant 强制 → 只读查询 → 留痕）。
 *
 * 安全边界（Spec stage-6 V1.2 / 02 BR2–BR8 / 03 §6）：
 *
 * 1. **认证复用主管线同一端口**：`deps.provider.authenticate`，失败 401，
 *    不写审计（主体尚不可信），只出 securityLog。
 * 2. **逐方法授权复用同一治理实例**：`deps.governance.authorize`，工具名由
 *    `adminToolName(kind)` 唯一决定（七个 `boss_agent_admin_*`），权限是七个独立
 *    `admin:*`——**不复用** `workflow:read` 等业务权限（BR2）。治理先于任何
 *    数据访问：403 时存储根本不被触达（03 §6 断言 prepare 调用数为 0）。
 * 3. **租户强制**：tenant 只取自 `caller.tenant`；请求 query/body/path 中的
 *    任何 tenant 参数一律忽略（BR4）。查询在 SQL 层绑定租户
 *    （`AdminStore` 每个方法首参即 tenant，`WHERE ... AND tenant=?`），
 *    **不是先查后判**。
 * 4. **留痕**：成功查询写一条 `ADMIN_READ`（BR8），只含主体/端点/归一化
 *    过滤，不含结果数据；写失败 fail-open + securityLog。
 * 5. **拒绝不留业务痕迹**：403 不写 `AUTH_DENIED`（那会污染业务审计语义），
 *    也不写 `ADMIN_READ`（02 §6 越权矩阵明确"无 ADMIN_READ"）。
 *
 * 与主管线的关系见 ISSUES I-12：不走 `invokeCapability`，但复用同一
 * provider 与 governance 实例——Spec 要求的是"统一闸口"，不是同一函数。
 */
import type { IdentityProvider } from '@boss-agent/authn'
import { principalToCallerContext } from '@boss-agent/authn'
import type { GovernanceService } from '@boss-agent/governance'
import type { AuthorizationDenyCode, CallerContext } from '@boss-agent/contracts'
import type { CapabilityHttpRequest, CapabilityHttpResponse } from './pipeline.js'
import { resolveRequestId } from './pipeline.js'
import { denyToHttp, errorBody, errorToHttp, idHeaders } from './error-map.js'
import { adminToolName, parseAdminQuery, type AdminQuery, type MatchedAdminRoute } from './admin-routes.js'
import { encodeCursor } from './admin-cursor.js'
import { AdminStore, type AdminWorkflowFilter } from './admin-store.js'
import { computeHealth, type AdminHealthComponent, type AdminInfraProbe } from './admin-health.js'
import { buildAlertsView, type AlertCollector, type AlertKind } from './admin-alerts.js'
import type { CapabilityAuditSink } from './audit-sink.js'
import { newCallId } from './audit-sink.js'
import type { RouteCatalogEntry } from './capability-catalog.js'
import type { ConfigSnapshot } from './config-snapshot.js'

export interface AdminHandlerDeps {
  readonly provider: IdentityProvider
  readonly governance: GovernanceService
  readonly audit: Pick<CapabilityAuditSink, 'adminRead'>
  /** 只读仓储工厂（tenant-scoped）。每次请求现造，不跨请求复用语句。 */
  readonly newStore: () => AdminStore
  /**
   * 能力与配置来源（T5）。装配期构造一次、请求期只读——不随请求重算，
   * 保证同一进程内的响应稳定且无额外 I/O。**不含任何配置值/密钥**，
   * 构造逻辑见 `capability-catalog.ts` 与 `config-snapshot.ts`。
   */
  readonly capabilities: {
    routes: RouteCatalogEntry[]
    debugRegistered: boolean
    config: ConfigSnapshot
    /** D-4：业务前提校验登记的写工具名列表（缺登记的写步骤派发即拒，登记状态须可观测）。 */
    businessPreconditions?: string[]
  }
  /**
   * 注入时钟（单一时钟原则，Spec 03 §3.2）。缺省窗的"近 24h"、T6 健康判定
   * 与 T7 告警的 stuck/租约判定都以此为准——一次请求计算一次向下传递，
   * 禁止各处 `new Date()`。缺省为真实时钟；测试注入固定值。
   */
  readonly now?: () => Date
  /**
   * 五级健康（T6）。L1 复用 capabilities.config 快照；L2 组件表与 L3/L4
   * 基础设施探针（全局信号，无租户谓词——与 AdminStore 显式分类，见
   * admin-health.ts 文件头）；L5 经 newStore 的租户化查询。
   */
  readonly health: {
    infra: AdminInfraProbe
    components: AdminHealthComponent[]
    stuckMs?: number
    windowMs?: number
  }
  /**
   * 告警收集器（T7；app 层单例）。内存信号按租户隔离（唯一例外：
   * worker-lease-stale 全局同形）；持久源经 store 实时合成。
   */
  readonly alerts: AlertCollector
}

/** 解析后的管理查询参数（已过 BR7 校验）。 */
type ResolvedAdminQuery = AdminQuery

export async function handleAdminRoute(
  deps: AdminHandlerDeps,
  req: CapabilityHttpRequest,
  matched: MatchedAdminRoute,
): Promise<CapabilityHttpResponse> {
  // I-22 修复：复用主管线 resolveRequestId 同口径（合法则用、否则 randomUUID()），
  // 不再用 `admin-${Date.now().toString(36)}`（并发撞 ID）也不原样回显非法客户端值。
  const requestId = resolveRequestId(req.requestIdHeader)
  const headers = { ...idHeaders(requestId), 'Cache-Control': 'no-store' }
  const ok = (data: unknown): CapabilityHttpResponse => ({
    status: 200,
    headers,
    body: { data, meta: { requestId } },
    requestId,
  })
  const fail = (
    status: number,
    code: string,
    message: string,
    securityLog?: CapabilityHttpResponse['securityLog'],
  ): CapabilityHttpResponse => ({
    status,
    headers,
    body: errorBody(code, message, requestId),
    requestId,
    ...(securityLog ? { securityLog } : {}),
  })

  // ── 1. 认证（拒绝不写审计：主体尚不可信）──
  let caller: CallerContext
  try {
    const principal = await deps.provider.authenticate({
      authorizationHeader: req.authorizationHeader,
    })
    caller = principalToCallerContext(principal)
  } catch (error) {
    const mapped = errorToHttp(error)
    const code = mapped.status >= 500 ? 'authentication-failed' : mapped.code
    const status = mapped.status >= 500 ? 401 : mapped.status
    return fail(status, code, '认证失败', {
      event: 'admin-authentication-failed',
      code,
      path: pathnameOf(req.path),
    })
  }

  // ── 2. 逐方法授权（治理先于一切数据访问）──
  const toolName = adminToolName(matched.kind)
  let permitted: boolean
  let denyReason = ''
  let denyCode: AuthorizationDenyCode = 'unauthorized-tool'
  // 2.1 决策元数据：ADMIN_READ 关联本次治理判定
  let authzDecisionId: string | undefined
  let policyVersion: string | undefined
  try {
    const decision = deps.governance.authorize({ caller, toolName, arguments: {} })
    authzDecisionId = decision.authzDecisionId
    policyVersion = decision.policyVersion
    permitted = decision.permitted
    if (!decision.permitted) {
      denyReason = decision.reason
      denyCode = decision.code
    }
  } catch {
    // 治理自身故障：fail-closed，不触达存储
    return fail(503, 'governance-unavailable', '治理服务不可用，拒绝执行')
  }
  if (!permitted) {
    // 状态码由治理 code 决定（missing-identity → 401，其余 → 403），但**对外错误码
    // 固定为 `permission-denied`**——Spec 02 BR2 / US-2 / 03 §2.4 规定管理端点无权限
    // 一律 403 `permission-denied`（"单一错误码，不新增同义码"）。治理的内部判定码
    // （unauthorized-tool / untrusted-source / out-of-scope）只进 securityLog 与审计，
    // 不对外暴露——它会把"缺哪个权限"和"来源不受信"区分开，属信息泄露面。
    // 与 knowledge-routes.ts:154 同一口径。
    const mapped = denyToHttp(denyCode)
    return fail(mapped.status, mapped.status === 403 ? 'permission-denied' : mapped.code, denyReason, {
      event: 'admin-authorization-denied',
      code: denyCode,
      path: pathnameOf(req.path),
    })
  }

  // ── 3. 参数校验（400 先于查询；tenant 参数在此被显式忽略）──
  // 端点感知解析（kind）+ 注入时钟（缺省近 24h 窗的计算基准）
  const clock = deps.now ?? (() => new Date())
  const parsed = parseAdminQuery(toUrl(req.path), matched.kind, clock())
  if ('error' in parsed) {
    return { status: parsed.error.status, headers, body: parsed.error.body, requestId }
  }
  const query = parsed.query as ResolvedAdminQuery

  // ── 4. 只读查询（tenant 一律取 caller.tenant，SQL 层绑定）──
  let data: unknown
  try {
    data = readAdminData(deps, matched, query, caller)
  } catch (error) {
    if (error instanceof AdminNotFoundError) {
      // 异租户与不存在同形（BR4）：404，不回显任何区别
      return fail(404, 'not_found', '资源不存在')
    }
    if (error instanceof AdminNotImplementedError) {
      return fail(503, 'not-implemented', '管理端点尚未实现')
    }
    // 管理面故障不泄露内部细节，也不影响业务路由（BR18）
    console.error(
      JSON.stringify({
        at: new Date().toISOString(),
        event: 'admin-handler-error',
        kind: matched.kind,
        message: error instanceof Error ? error.message : String(error),
      }),
    )
    // US-21 尾部：查询失败必须有 securityLog（响应通道，与 stderr 双写）
    return fail(500, 'internal-error', '管理查询失败', {
      event: 'admin-handler-error',
      code: matched.kind,
      path: pathnameOf(req.path),
    })
  }

  // ── 5. 留痕（fail-open：写失败不阻断查询，只记 securityLog）──
  try {
    deps.audit.adminRead({
      caller,
      toolName,
      callId: newCallId(),
      requestId,
      scope: normalizeScope(matched, query),
      decision: { authzDecisionId: authzDecisionId!, policyVersion: policyVersion! },
    })
  } catch (error) {
    // T7（I-14 既定决策）：ADMIN_READ 写失败除 securityLog 外同步 emit
    // audit-sink-failed——避免静默期无感知（fail-open 取舍不变：响应照常成功）。
    try {
      deps.alerts.emitAuditSinkFailed({ tenant: caller.tenant, requestId, at: new Date().toISOString() })
    } catch { /* 告警通道静默降级 */ }
    console.warn(
      JSON.stringify({
        at: new Date().toISOString(),
        event: 'admin-read-audit-failed',
        kind: matched.kind,
        message: error instanceof Error ? error.message : String(error),
      }),
    )
  }

  return ok(data)
}

/** 把请求 path 补成可解析的绝对 URL（parseAdminQuery 只吃完整 URL）。 */
function toUrl(path: string): string {
  return path.startsWith('http') ? path : `http://capability-api.invalid${path}`
}

function pathnameOf(path: string): string {
  try {
    return new URL(toUrl(path)).pathname
  } catch {
    return '/'
  }
}

/**
 * keyset 分页裁剪（I-21③）：查询方按 limit+1 取行，多出来的一行只用于
 * 探测"还有下一页"，不下发。有下一页时产出 nextCursor（携带有效时间窗，
 * 翻页期间窗口不随真实时钟漂移，见 admin-cursor.ts）。
 */
function page<T>(
  rows: T[],
  limit: number,
  cursorOf: (last: T) => { from: string; to: string; key: [number | string, string] },
): { items: T[]; nextCursor: string | null } {
  if (rows.length <= limit) return { items: rows, nextCursor: null }
  const items = rows.slice(0, limit)
  return { items, nextCursor: encodeCursor(cursorOf(items[items.length - 1]!)) }
}

/**
 * 各端点只读查询。
 *
 * `caller.tenant` 是唯一租户来源——函数签名不接受任何外部 tenant 参数，
 * 从结构上排除"调用方传错租户"的可能。
 */
function readAdminData(
  deps: AdminHandlerDeps,
  matched: MatchedAdminRoute,
  query: ResolvedAdminQuery,
  caller: CallerContext,
): unknown {
  const tenant = caller.tenant
  const store = deps.newStore()
  const limit = query.limit

  switch (matched.kind) {
    case 'audit-events': {
      const window = query.window!
      const rows = store.listAuditEvents(
        tenant,
        {
          taskId: query.taskId,
          callId: query.callId,
          requestId: query.requestId,
          kind: query.kind,
          from: window.from,
          to: window.to,
        },
        limit + 1,
        query.cursor ? { seq: query.cursor.key[0] as number, eventId: query.cursor.key[1] } : null,
      )
      return page(rows, limit, (last) => ({ from: window.from, to: window.to, key: [last.seq, last.eventId] }))
    }
    case 'tasks': {
      const window = query.window!
      const rows = store.listTasks(
        tenant,
        { status: query.status, from: window.from, to: window.to },
        limit + 1,
        query.cursor ? { createdAt: query.cursor.key[0] as string, taskId: query.cursor.key[1] } : null,
      )
      return page(rows, limit, (last) => ({ from: window.from, to: window.to, key: [last.createdAt, last.taskId] }))
    }
    case 'workflows': {
      const window = query.window!
      const filter: AdminWorkflowFilter = {
        defName: query.defName,
        // I-24 修复：phase 来自 `?phase=`（parseAdminQuery 已做值域校验），
        // 不再把 `?status=` 误当 phase——status 回归 tasks 专用参数。
        phase: query.phase,
        engineStatus: query.engineStatus,
        // I-27：intentId 精确过滤（告警 resourceKey 的跟进入口）
        intentId: query.intentId,
        from: window.from,
        to: window.to,
      }
      const rows = store.listWorkflowsForTenant(
        tenant,
        filter,
        limit + 1,
        query.cursor ? { createdAt: query.cursor.key[0] as string, intentId: query.cursor.key[1] } : null,
      )
      return page(rows, limit, (last) => ({ from: window.from, to: window.to, key: [last.createdAt, last.intentId] }))
    }
    case 'traces': {
      const requestId = matched.requestId!
      const events = store.findAuditEventsByRequestId(tenant, requestId, limit)
      if (events.length === 0) throw new AdminNotFoundError('trace-not-found')
      const taskIds = [...new Set(events.map((e) => e.taskId).filter((t): t is string => t !== null))]
      const tasks = taskIds.map((id) => store.findTaskById(tenant, id)).filter((t) => t !== null)
      const workflowAudit = tasks.flatMap((t) => store.listWorkflowAuditByCallId(tenant, t.callId, 50))
      return { request: { requestId, tenant }, audit: events, tasks, workflowAudit }
    }
    case 'capabilities':
      // T5：路由目录 + 配置来源快照。两者都在装配期构造一次（不可变），
      // 本端点**不查数据库**——因此没有租户谓词，但仍受治理授权与 ADMIN_READ 留痕。
      return deps.capabilities
    case 'health': {
      // T6：五级健康聚合。L1 快照与 L2 组件表来自装配（不含值/密钥）；
      // L3/L4 全局探针；L5 经 store 的租户化查询。单一时钟贯穿（Spec §3.2）。
      const health = computeHealth(
        {
          store,
          infra: deps.health.infra,
          config: deps.capabilities.config,
          components: deps.health.components,
          now: deps.now ?? (() => new Date()),
          stuckMs: deps.health.stuckMs,
          windowMs: deps.health.windowMs,
        },
        tenant,
      )
      // T7：worker-lease-stale 内存信号由健康计算驱动（Spec §4.1）——
      // L3 degraded 时 upsert、恢复 ok 时 resolved。基础设施信号无业务对象，
      // tenant='' 全局同形（对所有持 admin:alerts:read 者可见，等同 L3 本身）。
      const at = (deps.now ?? (() => new Date()))().toISOString()
      if (health.levels.L3.status === 'degraded') {
        deps.alerts.emit({
          kind: 'worker-lease-stale',
          tenant: '',
          resourceKey: 'worker-loop',
          detail: health.levels.L3.detail ?? 'worker-loop 租约过期',
          at,
        })
      } else if (health.levels.L3.status === 'ok') {
        deps.alerts.resolve('worker-lease-stale', '', 'worker-loop')
      }
      return health
    }
    case 'alerts': {
      // T7：持久源实时合成 + 内存信号。status 缺省 open（parseAdminQuery
      // 已做 open/resolved 与六种 kind 的值域校验）；与 T6 共用同一时钟源。
      const now = (deps.now ?? (() => new Date()))()
      return {
        items: buildAlertsView({
          store,
          collector: deps.alerts,
          tenant,
          status: (query.status as 'open' | 'resolved' | undefined) ?? 'open',
          kind: query.kind as AlertKind | undefined,
          now,
          stuckMs: deps.health.stuckMs,
          windowMs: deps.health.windowMs,
        }),
      }
    }
  }
}

/** 管理面"资源不存在"（含异租户同形）——转为 404，不回显区别。 */
export class AdminNotFoundError extends Error {
  constructor(readonly code: string) {
    super('资源不存在')
    this.name = 'AdminNotFoundError'
  }
}

/** 端点已授权但尚未实现（T6/T7）——503 而非 404，避免与"不存在"混淆。 */
export class AdminNotImplementedError extends Error {
  constructor(readonly kind: string) {
    super('管理端点尚未实现')
    this.name = 'AdminNotImplementedError'
  }
}

/**
 * 归一化过滤条件（BR8：只存白名单参数名与枚举/时间窗/标识符，
 * 不存自由文本原值、不存结果数据）。
 */
function normalizeScope(matched: MatchedAdminRoute, query: ResolvedAdminQuery): string {
  const scope: Record<string, unknown> = { endpoint: matched.kind, limit: query.limit }
  // 记录**有效**窗口与来源（default/explicit/cursor）——排障"为什么查不到老数据"
  // 时需要知道缺省近 24h 窗是否生效（I-21①）。
  if (query.window !== undefined) {
    scope.from = query.window.from
    scope.to = query.window.to
    scope.window = query.windowSource
  }
  // identifier 类：本身是排障必需标识，非敏感（BR8 明示可留）
  for (const key of ['taskId', 'callId', 'kind', 'status', 'defName', 'engineStatus', 'phase', 'requestId', 'intentId'] as const) {
    const value = query[key]
    if (value !== undefined) scope[key] = value
  }
  // 游标本身不透明且无业务含义，只记录"本次是翻页请求"
  if (query.cursor !== undefined) scope.paged = true
  return JSON.stringify(scope)
}

/**
 * 阶段六：管理路由匹配（/api/admin/*）。
 *
 * 安全边界（Spec stage-6 V1.2）：
 * - 路由仅在 config.adminApiEnabled（development + BOSS_AGENT_ADMIN_API=on）时接线；
 *   本模块只提供匹配与占位分发，注册与否由 composition 决定（未注册 → 404）。
 * - 每个 kind 映射唯一 boss_agent_admin_* 治理工具名，由 pipeline 的 authenticate →
 *   governance.authorize 统一闸口执行；handler 自身不再做信任判断。
 * - 只读，不提供任何写操作。
 */
import { BOSS_AGENT_TOOL } from '@boss-agent/contracts'
import type { CapabilityHttpRequest, CapabilityHttpResponse } from './pipeline.js'
import { errorBody, idHeaders } from './error-map.js'
import { WORKFLOW_STATUS_SET, WORKFLOW_STATUSES_TEXT } from './workflow-status.js'
import { WORKFLOW_INTENT_PHASE_SET, WORKFLOW_INTENT_PHASES_TEXT } from './workflow-status.js'
import { decodeCursor, type AdminCursor } from './admin-cursor.js'
import { ALERT_KIND_SET, ALERT_KINDS_TEXT } from './admin-alerts.js'

export type AdminRouteKind =
  | 'health'
  | 'audit-events'
  | 'tasks'
  | 'workflows'
  | 'traces'
  | 'capabilities'
  | 'alerts'

export interface MatchedAdminRoute {
  kind: AdminRouteKind
  /** traces/:requestId 的路径参数。 */
  requestId: string | null
}

const KIND_TO_TOOL: Record<AdminRouteKind, string> = {
  health: BOSS_AGENT_TOOL.adminHealth,
  'audit-events': BOSS_AGENT_TOOL.adminAuditRead,
  tasks: BOSS_AGENT_TOOL.adminTasksRead,
  workflows: BOSS_AGENT_TOOL.adminWorkflowsRead,
  traces: BOSS_AGENT_TOOL.adminTraceRead,
  capabilities: BOSS_AGENT_TOOL.adminCapabilitiesRead,
  alerts: BOSS_AGENT_TOOL.adminAlertsRead,
}

export function adminToolName(kind: AdminRouteKind): string {
  return KIND_TO_TOOL[kind]
}

/**
 * 管理面路由开关（模块级，**缺省关闭**）。
 *
 * 按 Spec stage-6 `03 §6`：`BOSS_AGENT_ADMIN_API` 未开启时 `matchAdminRoute` 必须恒
 * 返回 null——"不只是 HTTP 404"，而是形态层就不可见。默认关闭意味着：即使
 * 有人将来把管理路由误接到 server 上，只要没显式开此开关，路径依然不可达。
 *
 * 只有 `composition` 在 `config.adminApiEnabled === true` 时才调用
 * {@link setAdminRoutingEnabled}。T4 接线时启用；在那之前管理面整体不注册。
 */
let adminRoutingEnabled = false

/** 开/关管理面形态匹配。仅 composition 按 config.adminApiEnabled 调用。 */
export function setAdminRoutingEnabled(enabled: boolean): void {
  adminRoutingEnabled = enabled
}

/** 当前管理面形态匹配是否启用（供测试与诊断断言，不参与路由判定）。 */
export function isAdminRoutingEnabled(): boolean {
  return adminRoutingEnabled
}

/** 仅做形态匹配；调用方负责租户/参数/分页校验。返回 null 表示不是管理路径。 */
export function matchAdminRoute(method: string, path: string): MatchedAdminRoute | null {
  // 开关关：管理路径在形态层即不可见（Spec US-4：断言 matchAdminRoute=null）
  if (!adminRoutingEnabled) return null
  let url: URL
  try {
    url = new URL(path, 'http://capability-api.invalid')
  } catch {
    return null
  }
  const segments = url.pathname.split('/').filter(Boolean)
  if (segments[0] !== 'api' || segments[1] !== 'admin') return null
  if (method !== 'GET') return null

  if (segments.length === 3) {
    const kind = segments[2]
    switch (kind) {
      case 'health':
      case 'tasks':
      case 'workflows':
      case 'capabilities':
      case 'alerts': {
        return { kind: kind as AdminRouteKind, requestId: null }
      }
      default:
        return null
    }
  }
  // /api/admin/audit/events（Spec 03 §三 契约表：4 段，kind=audit-events）
  if (segments.length === 4 && segments[2] === 'audit' && segments[3] === 'events') {
    return { kind: 'audit-events', requestId: null }
  }
  // /api/admin/traces/:requestId
  if (segments.length === 4 && segments[2] === 'traces') {
    const requestId = decodeAdminSegment(segments[3] ?? '')
    if (!requestId) return null
    return { kind: 'traces', requestId }
  }
  return null
}

/** 标识符白名单：requestId 只允许保守字符集，杜绝路径注入。 */
function decodeAdminSegment(raw: string): string | null {
  const decoded = decodeURIComponent(raw)
  return /^[A-Za-z0-9_.:-]{1,64}$/.test(decoded) ? decoded : null
}

export interface AdminQuery {
  limit: number
  /** 显式传入的原始 from/to（未解析缺省）；仅 scope 记录用。 */
  from?: string
  to?: string
  /**
   * 解析后的有效时间窗（**分页端点必有**）：显式窗口、缺省近 24h、
   * 或游标携带的窗口（翻页期间不漂移）。来源见 windowSource。
   */
  window?: { from: string; to: string }
  windowSource?: 'explicit' | 'default' | 'cursor'
  kind?: string
  status?: string
  defName?: string
  engineStatus?: string
  /** workflows 端点的意图阶段过滤（I-24 修复；值域 = 0004 CHECK 六值）。 */
  phase?: string
  /** workflows 端点的 intentId 精确过滤（I-27：告警 resourceKey 的跟进入口）。 */
  intentId?: string
  /** audit-events 端点的 requestId 过滤（I-21② 修复）。 */
  requestId?: string
  taskId?: string
  callId?: string
  /** keyset 游标（I-21③）；带窗口与 keyset 位置，已严格校验。 */
  cursor?: AdminCursor
}

/** 有分页语义（时间窗 + cursor）的端点。 */
const PAGINATED_KINDS: ReadonlySet<AdminRouteKind> = new Set(['audit-events', 'tasks', 'workflows'])

const DAY_MS = 24 * 3600_000
const MAX_SPAN_MS = 31 * DAY_MS

/**
 * 解析并校验通用查询参数（分页/时间窗/过滤）。
 *
 * 口径（Spec BR7 / 03 §2.4）：limit 默认 50，>200 → 400 invalid-query；
 * 时间窗缺省近 24h，跨度 >31 天 → 400；cursor 非法 → 400（不静默忽略）。
 *
 * **端点感知**（批次 A 起）：`phase` 只对 workflows 解析、`requestId` 只对
 * audit-events 解析——参数名与值域按 Spec §2.4 的端点表各自生效，避免
 * 一个端点的合法值被另一个端点的值域校验卡死（alerts 的 status/kind
 * 枚举与 tasks/audit-events 冲突的教训，见勘查报告坑 3）。
 *
 * @param now 注入时钟（单一时钟原则；缺省窗以此计算，测试可控）。
 */
export function parseAdminQuery(
  url: string,
  kind: AdminRouteKind,
  now: Date,
): { query: AdminQuery } | { error: CapabilityHttpResponse } {
  const parsed = new URL(url, 'http://capability-api.invalid')
  const sp = parsed.searchParams
  const limitRaw = sp.get('limit')
  const limit = limitRaw === null ? 50 : Number(limitRaw)
  if (!Number.isInteger(limit) || limit < 1 || limit > 200) {
    return {
      error: {
        status: 400,
        headers: idHeaders(''),
        body: errorBody('invalid-query', 'limit 必须是 1–200 的整数', ''),
        requestId: '',
      },
    }
  }
  const clean = (v: string | null): string | undefined =>
    v === null ? undefined : /^[A-Za-z0-9_.:-]{1,64}$/.test(v) ? v : undefined

  const query: AdminQuery = {
    limit,
    kind: clean(sp.get('kind')),
    status: clean(sp.get('status')),
    defName: clean(sp.get('defName')),
    taskId: clean(sp.get('taskId')),
    callId: clean(sp.get('callId')),
  }

  // engineStatus 是**枚举**而非自由标识符：必须做值域校验，非法值 400 而不是
  // 静默丢弃。静默丢弃会让调用方无法区分"过滤生效"与"参数被忽略"——这正是
  // ISSUES I-20 记录的缺陷（传 `?engineStatus=definitely-not-a-status` 曾返回 200）。
  // 与同函数内 limit=201 → 400 的口径一致（不静默钳制）。
  const engineStatusRaw = sp.get('engineStatus')
  if (engineStatusRaw !== null && !WORKFLOW_STATUS_SET.has(engineStatusRaw)) {
    return { error: invalidParam(`engineStatus 必须是 ${WORKFLOW_STATUSES_TEXT} 之一`) }
  }
  query.engineStatus = engineStatusRaw ?? undefined

  // phase（I-24 修复）：只对 workflows 端点解析，值域 = intents phase CHECK 六值。
  // 此前 handler 把 `?status=` 当 phase 用、`?phase=` 被忽略——与 Spec §2.4 的
  // 参数名（defName/phase/engineStatus/from/to）不符。`status` 回归 tasks 专用。
  if (kind === 'workflows') {
    const phaseRaw = sp.get('phase')
    if (phaseRaw !== null && !WORKFLOW_INTENT_PHASE_SET.has(phaseRaw)) {
      return { error: invalidParam(`phase 必须是 ${WORKFLOW_INTENT_PHASES_TEXT} 之一`) }
    }
    query.phase = phaseRaw ?? undefined
    // intentId 精确过滤（I-27，产品复审阻断修复）：derivation/gap/tick-error
    // 三类告警的 resourceKey 是 intentId，运维需要按它跟进——没有该参数时
    // 告警指针不可达（实测 ?intentId= 曾被静默忽略返回全量）。非法值 400。
    const intentIdRaw = sp.get('intentId')
    if (intentIdRaw !== null) {
      if (!/^[A-Za-z0-9_.:-]{1,64}$/.test(intentIdRaw)) {
        return { error: invalidParam('intentId 必须是 1–64 位的标识符字符') }
      }
      query.intentId = intentIdRaw
    }
  }

  // requestId（I-21② 修复）：只对 audit-events 端点解析。标识符合法性
  // 不满足 → 400 而非静默丢弃（静默丢弃会退化为"返回全部行"，比报错更糟）。
  if (kind === 'audit-events') {
    const requestIdRaw = sp.get('requestId')
    if (requestIdRaw !== null) {
      if (!/^[A-Za-z0-9_.:-]{1,128}$/.test(requestIdRaw)) {
        return { error: invalidParam('requestId 必须是 1–128 位的标识符字符') }
      }
      query.requestId = requestIdRaw
    }
  }

  // alerts（T7）：status 与 kind 是**告警语义**的枚举（open/resolved 与六种
  // 告警类型），与 tasks 的 status、audit-events 的 kind 值域完全不同——
  // 端点感知解析的意义正在于此（各自校验，互不卡死）。非法值 400。
  if (kind === 'alerts') {
    const statusRaw = sp.get('status')
    if (statusRaw !== null && statusRaw !== 'open' && statusRaw !== 'resolved') {
      return { error: invalidParam('status 必须是 open/resolved 之一') }
    }
    query.status = statusRaw ?? undefined
    const kindRaw = sp.get('kind')
    if (kindRaw !== null && !ALERT_KIND_SET.has(kindRaw)) {
      return { error: invalidParam(`kind 必须是 ${ALERT_KINDS_TEXT} 之一`) }
    }
    query.kind = kindRaw ?? undefined
  }

  // ── 分页端点：cursor + 时间窗解析（I-21①③）──
  if (PAGINATED_KINDS.has(kind)) {
    // cursor 先解析：合法游标携带窗口与 keyset 位置，显式 from/to 让位。
    const cursorRaw = sp.get('cursor')
    let cursor: AdminCursor | undefined
    if (cursorRaw !== null) {
      const decoded = decodeCursor(cursorRaw)
      if (decoded === null) return { error: invalidParam('cursor 非法') }
      // keyset 首元类型按端点全序键校验：审计是 (seq:number, event_id)，
      // 任务/工作流是 (created_at, id)。客户端可任意构造游标，类型不符即 400。
      if (kind === 'audit-events' && typeof decoded.key[0] !== 'number') {
        return { error: invalidParam('cursor 非法') }
      }
      if (kind !== 'audit-events' && typeof decoded.key[0] !== 'string') {
        return { error: invalidParam('cursor 非法') }
      }
      cursor = decoded
      query.cursor = cursor
    }

    if (cursor !== undefined) {
      // 游标携带的窗口同样过跨度校验（安全复审建议②：自造 30 年窗游标曾被接受）
      const cursorSpanMs = Date.parse(cursor.to) - Date.parse(cursor.from)
      if (!(cursorSpanMs > 0) || cursorSpanMs > MAX_SPAN_MS) {
        return { error: invalidParam('cursor 非法') }
      }
      query.window = { from: cursor.from, to: cursor.to }
      query.windowSource = 'cursor'
    } else {
      const fromRaw = sp.get('from') ?? undefined
      const toRaw = sp.get('to') ?? undefined
      if (fromRaw !== undefined && !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(fromRaw)) {
        return { error: invalidParam('from 必须是 ISO 8601 时间') }
      }
      if (toRaw !== undefined && !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(toRaw)) {
        return { error: invalidParam('to 必须是 ISO 8601 时间') }
      }
      // 安全复审建议①：前缀正则可过的脏值（如 `0000-01-01T00:00!`）会让
      // Date.parse 得 NaN、比较恒 false 从而绕过跨度/先后校验——显式拒绝。
      if (fromRaw !== undefined && !Number.isFinite(Date.parse(fromRaw))) {
        return { error: invalidParam('from 必须是 ISO 8601 时间') }
      }
      if (toRaw !== undefined && !Number.isFinite(Date.parse(toRaw))) {
        return { error: invalidParam('to 必须是 ISO 8601 时间') }
      }
      // 缺省近 24h（Spec 02 §7 / 03 §2.4）：to 缺省=now，from 缺省=to-24h。
      const to = toRaw ?? now.toISOString()
      const from = fromRaw ?? new Date(Date.parse(to) - DAY_MS).toISOString()
      const spanMs = Date.parse(to) - Date.parse(from)
      if (spanMs <= 0) return { error: invalidParam('时间窗 to 必须晚于 from') }
      if (spanMs > MAX_SPAN_MS) return { error: invalidParam('时间窗跨度不得超过 31 天') }
      query.from = fromRaw
      query.to = toRaw
      query.window = { from, to }
      query.windowSource = fromRaw !== undefined || toRaw !== undefined ? 'explicit' : 'default'
    }
  }

  return { query }
}

function invalidParam(message: string): CapabilityHttpResponse {
  return {
    status: 400,
    headers: idHeaders(''),
    body: errorBody('invalid-query', message, ''),
    requestId: '',
  }
}

/**
 * 说明：处理器在 `admin-handler.ts`（T4 起）。本模块只负责**形态匹配**
 * 与查询参数校验——两者都是无 I/O 的纯函数，便于单独做安全断言
 * （US-4 的 `matchAdminRoute=null`、US-6 的未映射 404 vs 已映射 403）。
 */

/**
 * 阶段六 T7：告警端点与收集器（`GET /api/admin/alerts`）。
 *
 * 契约（Spec 03 §4 / 02 US-10/18b/18c/25/26/27/28）：
 *
 * **两类来源合成**（GET 实时计算，不新增表）：
 *   持久源（状态以表为准，重启自然存活）：
 *   - workflow-realtime-derivation：derivation_state 非零行（join intents 限租户）
 *   - workflow-gap-open：本租户 open gaps（既有 acknowledge 关闭）
 *   - task-stuck-running：超阈值 running 任务（终态后自然消失=resolved 语义）
 *   - worker-tick-error（持久合成，见下方 I-25 偏离说明）
 *   内存源（进程态，resolved 只用于此类）：
 *   - worker-tick-error：worker-factory 在 WORKER_TICK_ERROR 既有审计点 emit
 *   - worker-lease-stale：健康计算 L3 degraded 时 upsert、恢复 resolved
 *   - audit-sink-failed：audit-sink catch 点 emit（capability 路径 503 不留行，
 *     故仅内存；detail 说明持久事实=请求失败本身）
 *
 * **I-25 偏离说明（Spec §4.1 的单进程假设与真实拓扑冲突）**：Spec 把
 * worker-tick-error 设计为纯内存信号（"进程重启后由 task-stuck/gap 补水"）。
 * 但 `buildWorkflowWorker` 只在 `apps/capability-api/src/worker.ts`（独立 worker
 * 进程）被调用——管理 API 进程里没有 Worker，内存 emit 跨进程不可见，
 * 照字面实现会让该告警类别在生产拓扑下**永远为空**（虚假实现）。
 * 处置：保留内存通道（同进程装配的即时性 + Spec 字面）**并增加持久化合成源**
 * ——`boss_agent_workflow_audit_events` 按 kind+时间窗+intent join 查 WORKER_TICK_ERROR
 * （不改表/不改阈值/不改控制流；记录行的 tenant 是 systemCaller 服务账号会错标，
 * 故经 intent 行取真实租户）。同 key 两源合并，计数取 max 不重复计。
 *
 * **租户隔离（安全边界，三轮评审实证）**：
 * - 持久源全部经 AdminStore（SQL 层 tenant 谓词）；
 * - 内存信号 emit 时**必须带 tenant**（worker tick 错误的 tenant 从 intent 行取，
 *   不用 systemCaller.tenant——那是开发服务账号 dev-tenant，多租户会错标；
 *   audit-sink-failed 用当次请求 caller.tenant）；
 * - 读取时按 caller.tenant 过滤；唯一例外是 worker-lease-stale——基础设施信号
 *   无业务对象，对所有持 admin:alerts:read 者同形可见（等同健康端点 L3）。
 *
 * **配额与卫生**：内存 Map 按租户配额（默认 200 open/租户），单租户噪声
 * 不能驱逐他租户信号；所有 detail 在 **collector 入口集中** sanitize
 * （去控制字符）并截断 300 字，不依赖各 emit 点自觉；workflow audit 表
 * 既有的 500 字 message 原文不经过管理面投影（BR6）。
 */
import type { AdminStore } from './admin-store.js'
import { DERIVATION_FAILURE_HARD_THRESHOLD } from '@boss-agent/workflow-service'

export const ALERT_KINDS = [
  'workflow-realtime-derivation',
  'workflow-gap-open',
  'task-stuck-running',
  'worker-tick-error',
  'worker-lease-stale',
  'audit-sink-failed',
] as const

export type AlertKind = (typeof ALERT_KINDS)[number]

export const ALERT_KIND_SET: ReadonlySet<string> = new Set(ALERT_KINDS)
export const ALERT_KINDS_TEXT = ALERT_KINDS.join('/')

export interface AdminAlert {
  kind: AlertKind
  /** 空串 = 全局基础设施信号（当前仅 worker-lease-stale）。 */
  tenant: string
  resourceKey: string
  status: 'open' | 'resolved'
  count: number
  firstSeenAt: string
  lastSeenAt: string
  /** 已 sanitize + ≤300 字。 */
  detail: string
}

/** 入口集中 sanitize：去控制字符（防日志/终端注入）+ 截断 300 字。 */
export function sanitizeDetail(raw: string): string {
  // eslint-disable-next-line no-control-regex
  const cleaned = raw.replace(/[\r\n\t]+/g, ' ').replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g, '')
  return cleaned.length > 300 ? `${cleaned.slice(0, 300)}…` : cleaned
}

interface MemorySignal {
  kind: AlertKind
  tenant: string
  resourceKey: string
  status: 'open' | 'resolved'
  count: number
  firstSeenAt: string
  lastSeenAt: string
  detail: string
}

/**
 * 内存信号收集器（app 层单例；package 不 import app，经 WorkerDeps.onTickError
 * 与 CapabilityServerDeps.alerts 两个加性接缝注入）。
 */
export class AlertCollector {
  private readonly signals = new Map<string, MemorySignal>()
  private readonly quotaPerTenant: number

  constructor(opts?: { quotaPerTenant?: number }) {
    this.quotaPerTenant = opts?.quotaPerTenant ?? 200
  }

  /**
   * 记录一条信号。同 (kind, tenant, resourceKey) 去重计数；resolved 后再发
   * 重新 open（新一轮计数）。detail 在此集中 sanitize——emit 点不需要自觉。
   */
  emit(input: {
    kind: AlertKind
    tenant: string
    resourceKey: string
    detail: string
    at: string
  }): void {
    const detail = sanitizeDetail(input.detail)
    const key = `${input.kind}:${input.tenant}:${input.resourceKey}`
    const prev = this.signals.get(key)
    if (prev !== undefined) {
      if (prev.status === 'resolved') {
        prev.status = 'open'
        prev.count = 1
        prev.firstSeenAt = input.at
      } else {
        prev.count += 1
      }
      prev.lastSeenAt = input.at
      prev.detail = detail
      return
    }
    // 按租户配额（只统计 open）：防单租户噪声驱逐他租户信号
    let openForTenant = 0
    for (const s of this.signals.values()) {
      if (s.tenant === input.tenant && s.status === 'open') openForTenant += 1
    }
    if (openForTenant >= this.quotaPerTenant) return
    this.signals.set(key, {
      kind: input.kind,
      tenant: input.tenant,
      resourceKey: input.resourceKey,
      status: 'open',
      count: 1,
      firstSeenAt: input.at,
      lastSeenAt: input.at,
      detail,
    })
  }

  /** 标记 resolved（仅内存型；持久型状态以表为准，不经此通道）。 */
  resolve(kind: AlertKind, tenant: string, resourceKey: string): void {
    const s = this.signals.get(`${kind}:${tenant}:${resourceKey}`)
    if (s !== undefined && s.status === 'open') s.status = 'resolved'
  }

  /** audit-sink 失败的便捷 emit（pipeline 与 admin-handler 的 catch 点共用）。 */
  emitAuditSinkFailed(input: { tenant: string; requestId: string; at: string }): void {
    this.emit({
      kind: 'audit-sink-failed',
      tenant: input.tenant,
      resourceKey: input.requestId,
      // capability 路径审计写失败返回 503、不落任何行——detail 如实说明
      // 持久事实就是请求失败本身（Spec §4.1）。
      detail: '审计写入失败：当次请求已按 fail-closed 返回 503（持久事实=请求失败本身）',
      at: input.at,
    })
  }

  /**
   * caller 可见的内存信号：本租户 + 全局 worker-lease-stale（无业务对象的
   * 基础设施信号，对所有持权者同形；其余信号一律租户隔离，tenant='' 的
   * 非 lease 信号等价于只进 stderr——本期不授予空租户管理员）。
   */
  snapshot(tenant: string): MemorySignal[] {
    return [...this.signals.values()].filter(
      (s) => s.tenant === tenant || s.kind === 'worker-lease-stale',
    )
  }
}

export interface AlertsViewDeps {
  store: AdminStore
  collector: AlertCollector
  /** caller.tenant（唯一租户来源）。 */
  tenant: string
  /** open = 持久源 + open 内存信号；resolved = 仅 resolved 内存信号。 */
  status: 'open' | 'resolved'
  kind?: AlertKind
  /** 注入时钟（与 T6 健康同一时钟源；stuck/窗口判定用）。 */
  now: Date
  stuckMs?: number
  windowMs?: number
}

const DEFAULT_STUCK_MS = 300_000
const DEFAULT_WINDOW_MS = 24 * 3600_000

/**
 * 合成 alerts 视图：持久源实时计算 + 内存信号快照，同 (kind,tenant,resourceKey)
 * 合并（计数取 max，避免同进程的内存+持久双通道重复计数）。
 */
export function buildAlertsView(deps: AlertsViewDeps): AdminAlert[] {
  const { now } = deps
  const stuckMs = deps.stuckMs ?? DEFAULT_STUCK_MS
  const windowMs = deps.windowMs ?? DEFAULT_WINDOW_MS
  const from = new Date(now.getTime() - windowMs).toISOString()
  const to = now.toISOString()
  const merged = new Map<string, AdminAlert>()

  const put = (a: AdminAlert): void => {
    const key = `${a.kind}:${a.tenant}:${a.resourceKey}`
    const prev = merged.get(key)
    if (prev === undefined) {
      merged.set(key, a)
      return
    }
    merged.set(key, {
      ...prev,
      count: Math.max(prev.count, a.count),
      firstSeenAt: prev.firstSeenAt < a.firstSeenAt ? prev.firstSeenAt : a.firstSeenAt,
      lastSeenAt: prev.lastSeenAt > a.lastSeenAt ? prev.lastSeenAt : a.lastSeenAt,
      detail: a.detail.length >= prev.detail.length ? a.detail : prev.detail,
    })
  }

  if (deps.status === 'open') {
    // 持久源（全部经 AdminStore，SQL 层 tenant 谓词）
    for (const d of deps.store.listDerivationFailuresForTenant(deps.tenant, 50)) {
      put({
        kind: 'workflow-realtime-derivation',
        tenant: deps.tenant,
        resourceKey: `${d.intentId}:${d.scope}`,
        status: 'open',
        count: d.consecutiveFailures,
        firstSeenAt: d.firstFailedAt,
        lastSeenAt: d.lastFailedAt,
        detail:
          `实时推导连续失败 ${d.consecutiveFailures} 次（scope=${d.scope}）`
          + (d.consecutiveFailures >= DERIVATION_FAILURE_HARD_THRESHOLD ? '；已达硬阈值停推' : '')
          + `；按 intentId=${d.intentId} 经 workflows?intentId= 跟进`,
      })
    }
    for (const g of deps.store.listOpenGapsForTenant(deps.tenant, 50)) {
      put({
        kind: 'workflow-gap-open',
        tenant: deps.tenant,
        resourceKey: g.gapId,
        status: 'open',
        count: 1,
        firstSeenAt: g.detectedAt,
        lastSeenAt: g.detectedAt,
        detail: `审计缺口 open（reason=${g.reason}）；按 intentId=${g.intentId} 经 workflows?intentId= 跟进`,
      })
    }
    for (const t of deps.store.findStuckRunningTasks(
      deps.tenant,
      new Date(now.getTime() - stuckMs).toISOString(),
      50,
    )) {
      put({
        kind: 'task-stuck-running',
        tenant: deps.tenant,
        resourceKey: t.taskId,
        status: 'open',
        count: 1,
        firstSeenAt: t.createdAt,
        lastSeenAt: to,
        detail: `任务 running 超 ${Math.floor(stuckMs / 1000)}s（tool=${t.toolName}）`,
      })
    }
    // worker-tick-error 持久合成（I-25：跨进程唯一可靠通道；intent join 取真实租户）
    for (const e of deps.store.listTickErrorsInWindow(deps.tenant, from, to, 50)) {
      put({
        kind: 'worker-tick-error',
        tenant: deps.tenant,
        resourceKey: e.intentId,
        status: 'open',
        count: e.count,
        firstSeenAt: e.firstAt,
        lastSeenAt: e.lastAt,
        detail: `worker tick 异常窗内 ${e.count} 次（持久记录；message 原文不经管理面投影）；按 resourceKey 经 workflows?intentId= 跟进`,
      })
    }
  }

  // 内存信号（snapshot 已按租户 + 全局 lease 过滤）
  for (const s of deps.collector.snapshot(deps.tenant)) {
    if (s.status !== deps.status) continue
    put({
      kind: s.kind,
      tenant: s.tenant,
      resourceKey: s.resourceKey,
      status: s.status,
      count: s.count,
      firstSeenAt: s.firstSeenAt,
      lastSeenAt: s.lastSeenAt,
      detail: s.detail,
    })
  }

  let items = [...merged.values()]
  if (deps.kind !== undefined) items = items.filter((a) => a.kind === deps.kind)
  items.sort(
    (a, b) =>
      b.lastSeenAt.localeCompare(a.lastSeenAt)
      || a.kind.localeCompare(b.kind)
      || a.resourceKey.localeCompare(b.resourceKey),
  )
  return items
}

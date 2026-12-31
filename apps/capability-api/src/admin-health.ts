/**
 * 阶段六 T6：五级健康聚合（`GET /api/admin/health`）。
 *
 * 契约（Spec 03 §3.1 schema / §3.2 判定 / 02 US-11~18）：
 *
 * 五级模型（development-plan 阶段六主线 2，原样保留不得合并）：
 *   L1 配置是否正确——必需键缺失或存在配置警告 → degraded（不读值不泄密）
 *   L2 插件/组件是否装配——本进程组件表；dsh 插件实时态跨进程不可知，
 *      恒在 detail 标注 unknown（见 --dump-config 与 L5），不伪造
 *   L3 进程是否存活——worker-loop 租约：新鲜 ok / 过期 degraded / 无行 unknown
 *   L4 是否可接收请求——内部自探（SELECT 1），异常 → degraded
 *   L5 业务调用是否真实成功——窗内终态三态 + 卡住任务 + deny 参考计数
 *
 * summary：任一 degraded → degraded；unknown 不拉低（全 unknown 时 L4 可探测仍 ok）。
 *
 * **单一时钟**（§3.2 硬性要求）：所有判定共用注入的 `now()`（一次请求计算
 * 一次并向下传递），禁止各自 `new Date()`——与 T7 alerts 的 stuck/租约
 * 判定同一时钟源。
 *
 * **租户边界**：L5 的所有 SQL 显式 `AND tenant=?`（经 AdminStore，detail 的
 * 样本 id 限本租户）。L1/L2/L3/L4 是基础设施信号，无业务数据，对所有持
 * `admin:health:read` 者同形（与 §4.1 worker-lease-stale 告警同一口径）。
 *
 * **L3/L4 与 AdminStore 的显式分类**（勘查坑 2）：worker_lease 表无 tenant
 * 列、SELECT 1 无租户概念——它们是**全局基础设施探针**，不走 AdminStore
 * （其不变量是"每个公开方法首参 tenant"）。`AdminInfraProbe` 独立成接口，
 * 命名与 AdminStore 区分，spy 断言体系按"租户化查询"适用范围理解。
 */
import type { BossAgentStorage } from '@boss-agent/storage'
import type { AdminStore } from './admin-store.js'
import type { ConfigSnapshot } from './config-snapshot.js'

export type HealthStatus = 'ok' | 'degraded' | 'unknown'

export interface HealthLevel {
  status: HealthStatus
  source: string
  checkedAt: string
  detail?: string
}

export interface AdminHealth {
  levels: {
    L1: HealthLevel
    L2: HealthLevel
    L3: HealthLevel
    L4: HealthLevel
    L5: HealthLevel
  }
  summary: 'ok' | 'degraded'
}

/** L2 组件表条目（本进程装配事实，装配期给出）。 */
export interface AdminHealthComponent {
  name: string
  status: 'ok' | 'degraded'
  detail?: string
}

/**
 * 基础设施探针（全局信号，**无租户谓词**——与 AdminStore 显式分类）。
 * 实现持有 BossAgentStorage，但只暴露语义化方法，SQL 不出本模块。
 */
export interface AdminInfraProbe {
  /** worker-loop 租约到期时刻（epoch ms）；无行返回 null（worker 未运行/已停机）。 */
  readWorkerLoopLeaseUntil(): number | null
  /** 自探：SELECT 1。抛异常即 L4 degraded。 */
  ping(): void
}

/** BossAgentStorage 背书的探针实现（组合根注入，与 AdminStore 同一个库）。 */
export class AdminInfraProbeImpl implements AdminInfraProbe {
  constructor(private readonly storage: BossAgentStorage) {}

  readWorkerLoopLeaseUntil(): number | null {
    const row = this.storage
      .prepare<{ lease_until: number }>(
        `SELECT lease_until FROM boss_agent_workflow_worker_lease WHERE lock_key='worker-loop'`,
      )
      .get()
    return row?.lease_until ?? null
  }

  ping(): void {
    this.storage.prepare<{ one: number }>('SELECT 1 AS one').get()
  }
}

export interface HealthDeps {
  /** 租户化只读查询（L5）。 */
  store: AdminStore
  /** 基础设施探针（L3/L4）。 */
  infra: AdminInfraProbe
  /** 配置快照（L1；装配期构造，不含任何值/密钥）。 */
  config: ConfigSnapshot
  /** 本进程组件表（L2；装配期给出）。 */
  components: AdminHealthComponent[]
  /** 注入时钟（单一时钟原则）。 */
  now: () => Date
  /** 卡住任务阈值（默认 300000ms，Spec §3.2）。 */
  stuckMs?: number
  /** L5 观察窗（默认近 24h，与只读面缺省窗一致）。 */
  windowMs?: number
}

const DEFAULT_STUCK_MS = 300_000
const DEFAULT_WINDOW_MS = 24 * 3600_000

/**
 * 计算五级健康。纯函数（除注入的 store/infra 只读查询外无 I/O），
 * 同一 now 贯穿全部判定。
 */
export function computeHealth(deps: HealthDeps, tenant: string): AdminHealth {
  const now = deps.now()
  const nowMs = now.getTime()
  const checkedAt = now.toISOString()
  const stuckMs = deps.stuckMs ?? DEFAULT_STUCK_MS
  const windowMs = deps.windowMs ?? DEFAULT_WINDOW_MS

  // ── L1 配置：必需键缺失（非 optional 的 unset）或存在警告 → degraded ──
  const missingRequired = deps.config.entries.filter((e) => e.status === 'unset' && e.optional !== true)
  const l1: HealthLevel = {
    status: missingRequired.length > 0 || deps.config.warningCount > 0 ? 'degraded' : 'ok',
    source: 'startup-config',
    checkedAt,
    detail:
      missingRequired.length > 0 || deps.config.warningCount > 0
        ? `缺失必需键=[${missingRequired.map((e) => e.key).join(',')}]; 配置警告 ${deps.config.warningCount} 条（见启动日志）`
        : `${deps.config.entries.length} 键已解析（不读值不泄密）`,
  }

  // ── L2 组件：本进程装配事实；dsh 插件实时态恒 unknown（不伪造跨进程态）──
  const l2Bad = deps.components.filter((c) => c.status !== 'ok')
  const l2: HealthLevel = {
    status: l2Bad.length > 0 ? 'degraded' : 'ok',
    source: 'capability-components',
    checkedAt,
    detail: `${deps.components.map((c) => `${c.name}=${c.status}`).join(', ')}; dsh-plugins=unknown（实时态见 --dump-config 与 L5）`,
  }

  // ── L3 worker 租约：新鲜 ok / 过期 degraded / 无行 unknown ──
  let l3: HealthLevel
  try {
    const leaseUntil = deps.infra.readWorkerLoopLeaseUntil()
    if (leaseUntil === null) {
      l3 = { status: 'unknown', source: 'worker-lease', checkedAt, detail: 'worker-loop 租约行不存在（worker 未运行或已停机）' }
    } else if (leaseUntil >= nowMs) {
      l3 = { status: 'ok', source: 'worker-lease', checkedAt, detail: `租约剩余 ${leaseUntil - nowMs}ms` }
    } else {
      l3 = { status: 'degraded', source: 'worker-lease', checkedAt, detail: `租约已过期 ${nowMs - leaseUntil}ms` }
    }
  } catch {
    // 安全复审建议④：不回显 error.message（内部细节不经管理面），运维查服务日志
    l3 = { status: 'unknown', source: 'worker-lease', checkedAt, detail: '租约读取失败（详见服务日志）' }
  }

  // ── L4 自探：SELECT 1（不发真实 HTTP）──
  let l4: HealthLevel
  try {
    deps.infra.ping()
    l4 = { status: 'ok', source: 'self-probe', checkedAt, detail: '自探 SELECT 1 通过（探测对象：审计库连接）' }
  } catch {
    l4 = { status: 'degraded', source: 'self-probe', checkedAt, detail: '自探失败（探测对象：审计库连接；详见服务日志）' }
  }

  // ── L5 业务事实（全部 SQL 经 AdminStore 显式 AND tenant=?）──
  const from = new Date(nowMs - windowMs).toISOString()
  const to = checkedAt
  const tasks = deps.store.countTaskTerminalInWindow(tenant, from, to)
  const workflows = deps.store.countWorkflowTerminalInWindow(tenant, from, to)
  const succeeded = tasks.succeeded + workflows.succeeded
  const failed = tasks.failed + workflows.failed
  const stuck = deps.store.findStuckRunningTasks(tenant, new Date(nowMs - stuckMs).toISOString(), 5)
  // deny 仅作运营参考、不单独降级（Spec §3.2：纯 403 拒绝不产生任务行，
  // 与"无流量"不可区分属正确语义；只有 worker 路径 deny 形成终态才计入 f/c）
  const denied = deps.store.countAuditEvents(tenant, { kind: 'AUTH_DENIED', from, to })
  const l5Base = { source: 'recent-business-facts', checkedAt }
  let l5: HealthLevel
  if (succeeded > 0) {
    l5 = { ...l5Base, status: 'ok', detail: l5Detail(succeeded, failed, stuck.length, denied, []) }
  } else if (failed > 0 || stuck.length > 0) {
    // detail 指向工具与样本 id（US-16/US-18；样本限本租户，SQL 已限定）
    const failedSamples = deps.store.listFailedTasksInWindow(tenant, from, to, 5)
    const samples = [
      ...stuck.map((t) => `stuck:${t.taskId}(${t.toolName})`),
      ...failedSamples.map((t) => `failed:${t.taskId}(${t.toolName})`),
    ]
    l5 = { ...l5Base, status: 'degraded', detail: l5Detail(succeeded, failed, stuck.length, denied, samples) }
  } else {
    l5 = { ...l5Base, status: 'unknown', detail: l5Detail(succeeded, failed, stuck.length, denied, []) }
  }

  const levels = { L1: l1, L2: l2, L3: l3, L4: l4, L5: l5 }
  const summary = Object.values(levels).some((l) => l.status === 'degraded') ? 'degraded' : 'ok'
  return { levels, summary }
}

function l5Detail(succeeded: number, failed: number, stuck: number, denied: number, samples: string[]): string {
  const base = `window=24h succeeded=${succeeded} failed=${failed} stuck=${stuck} denied=${denied}`
  return samples.length > 0 ? `${base} samples=[${samples.join(', ')}]` : base
}

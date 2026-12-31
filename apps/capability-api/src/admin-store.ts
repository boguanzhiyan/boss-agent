/**
 * 阶段六：管理面只读仓储（tenant-scoped）。
 *
 * 安全边界（Spec stage-6 V1.2 / 02 BR4 BR5 BR6）：
 * - **每个公开方法的第一个参数都是 tenant**，且 SQL 一律 `AND tenant=?` 绑定
 *   `caller.tenant`——不是"查出来再过滤"，而是查询本身带租户谓词。这样
 *   即使调用方漏判权，异租户行也到不了应用层。
 * - 固定列白名单：不用 `SELECT *`，返回结构由代码钉死，杜绝新增列意外外泄
 *   （BR6：不回显 message / arguments_snapshot / session_id / subject）。
 * - 全部参数化，无字符串拼接值；条件列表只拼列名（白名单常量）。
 * - 只读：本文件不产生任何 INSERT/UPDATE/DELETE。
 *
 * 明确不复用（BR5 红线）：`AuditService.listByTask/findByCallId/listBySession`
 * 与 `WorkflowAuditRepository.listByIntent/listOpenGaps` 均无 tenant 谓词，
 * 不得服务管理面。
 *
 * 工作流意图侧（T5 修订 I-20）：T4 曾复用 `IntentRepository.listByTenant`
 * （其自带 `AND tenant=?`），但该方法的 opts 只能过滤意图表自身列，**无法 join
 * `boss_agent_workflow_instances`**，导致 `engineStatus` 参数声明了却从未生效。T5 改为
 * 在本文件内写只读 join SQL——与 `listOpenGapsForTenant`/`listDerivationFailuresForTenant`
 * 的既有 join 模式一致，仍不修改 `@boss-agent/workflow-service` 任何签名（BR5 红线未破）。
 */
import type { BossAgentStorage } from '@boss-agent/storage'

/** 审计事件投影列（BR6 白名单，顺序即对外字段顺序）。 */
const AUDIT_COLUMNS = [
  'event_id',
  'seq',
  'kind',
  'at',
  'tool_name',
  'call_id',
  'task_id',
  'deny_code',
  'request_id',
] as const

/** 业务任务投影列（BR6 白名单；该表无 request_id 列）。 */
const TASK_COLUMNS = [
  'task_id',
  'call_id',
  'root_call_id',
  'tool_name',
  'status',
  'created_at',
  'ended_at',
  'failure_reason',
] as const

/** 工作流审计事件投影列（BR6 白名单；不含 message）。 */
const WORKFLOW_AUDIT_COLUMNS = [
  'event_key',
  'kind',
  'occurred_at',
  'step_id',
  'call_id',
] as const

/**
 * 工作流意图投影列（BR6 白名单：意图与引擎的状态/时间/def_name 等排障字段，
 * 不含 arguments）。`w.status AS engine_status` 是 join 出来的派生状态，
 * 未物化时为 NULL。
 */
const WORKFLOW_INTENT_COLUMNS = `i.intent_id, i.def_name, i.def_version, i.phase,
       i.engine_workflow_id, i.failure_code, i.created_at, i.started_at,
       w.status AS engine_status`

export interface AdminAuditEventRow {
  eventId: string
  seq: number
  kind: string
  at: string
  toolName: string
  callId: string
  taskId: string | null
  denyCode: string | null
  requestId: string | null
}

export interface AdminTaskRow {
  taskId: string
  callId: string
  rootCallId: string
  toolName: string
  status: string
  createdAt: string
  endedAt: string | null
  failureReason: string | null
}

export interface AdminWorkflowAuditRow {
  eventKey: string
  kind: string
  occurredAt: string
  stepId: string | null
  callId: string | null
}

export interface AdminWorkflowRow {
  intentId: string
  defName: string
  defVersion: string
  phase: string
  engineWorkflowId: string | null
  failureCode: string | null
  createdAt: string
  startedAt: string | null
  /**
   * 引擎派生状态（join `boss_agent_workflow_instances.status`）。
   * **未物化意图为 `null`**——与 `views.ts:80-81` 的服务层语义一致，
   * 且 `null` 不匹配任何 `engineStatus` 过滤值。
   */
  engineStatus: string | null
}

/** 时间窗边界（ISO 字符串）；两端均可缺省，由调用方按 BR7 补默认窗。 */
export interface AdminTimeWindow {
  from?: string
  to?: string
}

export interface AdminAuditFilter extends AdminTimeWindow {
  taskId?: string
  callId?: string
  requestId?: string
  kind?: string
}

export interface AdminTaskFilter extends AdminTimeWindow {
  status?: string
}

export interface AdminWorkflowFilter extends AdminTimeWindow {
  defName?: string
  phase?: string
  engineStatus?: string
  /** intentId 精确过滤（I-27：告警 resourceKey 的跟进入口）。 */
  intentId?: string
}

/**
 * 管理面只读查询集合。
 *
 * 构造时**不**持有任何跨租户可复用的语句对象：所有 SQL 在此处现备现执行，
 * tenant 永远是第一个绑定参数。这样 `prepare` spy 才能逐条看到
 * "SQL 文本含 tenant 谓词 + 第一个参数是 caller.tenant" 的证据。
 */
export class AdminStore {
  constructor(private readonly storage: BossAgentStorage) {}

  /**
   * 审计事件分页查询（boss_agent_audit_events，本租户）。
   *
   * 排序用 `(seq DESC, event_id DESC)` 而非 `at DESC`：`at` 是 ISO 字符串，
   * 同一毫秒内多条的相对顺序不稳定，游标分页会漏行或重行。seq 单调自增，
   * 配 event_id 兜底构成全序。
   *
   * 游标（批次 A，I-21③）：keyset 条件 `seq < ? OR (seq = ? AND event_id < ?)`，
   * 与上面的全序对应。调用方传 limit+1 以探测是否还有下一页。
   */
  listAuditEvents(
    tenant: string,
    filter: AdminAuditFilter,
    limit: number,
    cursor: { seq: number; eventId: string } | null = null,
  ): AdminAuditEventRow[] {
    const conds = ['tenant=?']
    const params: unknown[] = [tenant]
    addEq(conds, params, 'task_id', filter.taskId)
    addEq(conds, params, 'call_id', filter.callId)
    addEq(conds, params, 'request_id', filter.requestId)
    addEq(conds, params, 'kind', filter.kind)
    addRange(conds, params, 'at', filter)
    if (cursor !== null) {
      conds.push('(seq < ? OR (seq = ? AND event_id < ?))')
      params.push(cursor.seq, cursor.seq, cursor.eventId)
    }
    params.push(limit)
    return this.storage
      .prepare<AuditEventDb>(
        `SELECT ${AUDIT_COLUMNS.join(', ')} FROM boss_agent_audit_events
         WHERE ${conds.join(' AND ')} ORDER BY seq DESC, event_id DESC LIMIT ?`,
      )
      .all(...(params as [string, ...unknown[]]))
      .map(mapAuditEvent)
  }

  /** 审计事件总数（同谓词；供 meta 回带 total，避免客户端再翻一页探测）。 */
  countAuditEvents(tenant: string, filter: AdminAuditFilter): number {
    const conds = ['tenant=?']
    const params: unknown[] = [tenant]
    addEq(conds, params, 'task_id', filter.taskId)
    addEq(conds, params, 'call_id', filter.callId)
    addEq(conds, params, 'request_id', filter.requestId)
    addEq(conds, params, 'kind', filter.kind)
    addRange(conds, params, 'at', filter)
    const row = this.storage
      .prepare<{ n: number }>(
        `SELECT COUNT(*) AS n FROM boss_agent_audit_events WHERE ${conds.join(' AND ')}`,
      )
      .get(...(params as [string, ...unknown[]]))
    return row?.n ?? 0
  }

  /** 业务任务分页查询（boss_agent_tasks，本租户；该表无 request_id 列）。 */
  listTasks(
    tenant: string,
    filter: AdminTaskFilter,
    limit: number,
    cursor: { createdAt: string; taskId: string } | null = null,
  ): AdminTaskRow[] {
    const conds = ['tenant=?']
    const params: unknown[] = [tenant]
    addEq(conds, params, 'status', filter.status)
    addRange(conds, params, 'created_at', filter)
    if (cursor !== null) {
      conds.push('(created_at < ? OR (created_at = ? AND task_id < ?))')
      params.push(cursor.createdAt, cursor.createdAt, cursor.taskId)
    }
    params.push(limit)
    return this.storage
      .prepare<TaskDb>(
        `SELECT ${TASK_COLUMNS.join(', ')} FROM boss_agent_tasks
         WHERE ${conds.join(' AND ')} ORDER BY created_at DESC, task_id DESC LIMIT ?`,
      )
      .all(...(params as [string, ...unknown[]]))
      .map(mapTask)
  }

  /** 超过阈值仍 running 的卡住任务（L5 degraded 判据之一；BR10）。 */
  findStuckRunningTasks(tenant: string, createdAtBeforeIso: string, limit: number): AdminTaskRow[] {
    return this.storage
      .prepare<TaskDb>(
        `SELECT ${TASK_COLUMNS.join(', ')} FROM boss_agent_tasks
         WHERE tenant=? AND status='running' AND created_at < ? ORDER BY created_at ASC LIMIT ?`,
      )
      .all(tenant, createdAtBeforeIso, limit)
      .map(mapTask)
  }

  /** 窗内终态计数（L5 三态判据；单条聚合查询，避免逐行拉取）。 */
  countTaskTerminalInWindow(tenant: string, from: string, to: string): { succeeded: number; failed: number } {
    const row = this.storage
      .prepare<{ succeeded: number; failed: number }>(
        `SELECT
           COALESCE(SUM(CASE WHEN status='succeeded' THEN 1 ELSE 0 END), 0) AS succeeded,
           COALESCE(SUM(CASE WHEN status='failed'    THEN 1 ELSE 0 END), 0) AS failed
         FROM boss_agent_tasks
         WHERE tenant=? AND status IN ('succeeded','failed','cancelled')
           AND created_at >= ? AND created_at <= ?`,
      )
      .get(tenant, from, to)
    return { succeeded: row?.succeeded ?? 0, failed: row?.failed ?? 0 }
  }

  /**
   * 窗内工作流实例终态计数（L5「任务/工作流终态数」的工作流半边，T6 新增）。
   * `boss_agent_workflow_instances` 自带 tenant 列，直接绑定，无需 join。
   * 终态时刻取 `updated_at`（deriveWorkflowStatus 同事务重算状态时的落库时间）。
   */
  countWorkflowTerminalInWindow(tenant: string, from: string, to: string): { succeeded: number; failed: number } {
    const row = this.storage
      .prepare<{ succeeded: number; failed: number }>(
        `SELECT
           COALESCE(SUM(CASE WHEN status='succeeded' THEN 1 ELSE 0 END), 0) AS succeeded,
           COALESCE(SUM(CASE WHEN status IN ('failed','cancelled','compensated') THEN 1 ELSE 0 END), 0) AS failed
         FROM boss_agent_workflow_instances
         WHERE tenant=? AND status IN ('succeeded','failed','cancelled','compensated')
           AND updated_at >= ? AND updated_at <= ?`,
      )
      .get(tenant, from, to)
    return { succeeded: row?.succeeded ?? 0, failed: row?.failed ?? 0 }
  }

  /**
   * 窗内失败任务样本（L5 detail 的工具名指向，US-18；只取少量行做 detail，
   * 不做全量拉取）。BR6 列白名单与 listTasks 一致。
   */
  listFailedTasksInWindow(tenant: string, from: string, to: string, limit: number): AdminTaskRow[] {
    return this.storage
      .prepare<TaskDb>(
        `SELECT ${TASK_COLUMNS.join(', ')} FROM boss_agent_tasks
         WHERE tenant=? AND status='failed' AND created_at >= ? AND created_at <= ?
         ORDER BY created_at DESC LIMIT ?`,
      )
      .all(tenant, from, to, limit)
      .map(mapTask)
  }

  /**
   * requestId 反查审计事件（BR14：request_id 仅 boss_agent_audit_events 有）。
   * 零命中返回 []——调用方据此产出同形 404，不区分"不存在"与"异租户"。
   */
  findAuditEventsByRequestId(tenant: string, requestId: string, limit: number): AdminAuditEventRow[] {
    return this.storage
      .prepare<AuditEventDb>(
        `SELECT ${AUDIT_COLUMNS.join(', ')} FROM boss_agent_audit_events
         WHERE tenant=? AND request_id=? ORDER BY seq ASC LIMIT ?`,
      )
      .all(tenant, requestId, limit)
      .map(mapAuditEvent)
  }

  /** 经审计事件 task_id 关联取任务行（traces 链路第二跳；仍带租户谓词）。 */
  findTaskById(tenant: string, taskId: string): AdminTaskRow | null {
    const row = this.storage
      .prepare<TaskDb>(
        `SELECT ${TASK_COLUMNS.join(', ')} FROM boss_agent_tasks WHERE task_id=? AND tenant=?`,
      )
      .get(taskId, tenant)
    return row === undefined ? null : mapTask(row)
  }

  /**
   * 工作流审计事件按 callId 查询（traces 链路第三跳）。
   *
   * **join intents 取真实租户，不用本表 tenant 列**（I-26，架构复审疑问处置）：
   * `boss_agent_workflow_audit_events.tenant` 对系统事件会错标——`recordTickError`
   * 等写入方用 `systemCaller.tenant`（开发服务账号 dev-tenant）。直绑本表
   * tenant 列的后果：真实租户查不到自己工作流的系统事件（fail-safe 但不完整），
   * dev-tenant 持票者却能看到全部租户的系统事件键（投影无 payload，BR6 不泄密，
   * 但口径与 gaps/derivation/tick 的 join 模式不一致）。统一为 join 模式后
   * 两个方向都更优。intent_id 为 NULL 的事件行（无业务意图归属）不参与投影——
   * traces 是业务排障视图，系统级孤立事件经 alerts 的 lease/infra 通道呈现。
   */
  listWorkflowAuditByCallId(tenant: string, callId: string, limit: number): AdminWorkflowAuditRow[] {
    return this.storage
      .prepare<WorkflowAuditDb>(
        `SELECT ${WORKFLOW_AUDIT_COLUMNS.map((c) => `w.${c}`).join(', ')}
           FROM boss_agent_workflow_audit_events w
           JOIN boss_agent_workflow_intents i ON i.intent_id = w.intent_id
          WHERE i.tenant=? AND w.call_id=? ORDER BY w.occurred_at ASC LIMIT ?`,
      )
      .all(tenant, callId, limit)
      .map(mapWorkflowAudit)
  }

  /**
   * 本租户 open 审计缺口（gaps 表**无 tenant 列**，必须 join intents 取租户；
   * BR5 明令不得复用无租户谓词的 `WorkflowAuditRepository.listOpenGaps`）。
   */
  listOpenGapsForTenant(tenant: string, limit: number): AdminGapRow[] {
    return this.storage
      .prepare<GapDb>(
        `SELECT g.gap_id, g.intent_id, g.expected_event_key, g.scope, g.reason,
                g.detected_at, g.status, i.tenant AS intent_tenant
         FROM boss_agent_workflow_audit_gaps g
         JOIN boss_agent_workflow_intents i ON i.intent_id = g.intent_id
         WHERE i.tenant=? AND g.status='open'
         ORDER BY g.detected_at ASC LIMIT ?`,
      )
      .all(tenant, limit)
      .map(mapGap)
  }

  /**
   * 本租户工作流意图 + 引擎状态（Spec 03 §2.4「意图 join 引擎状态」）。
   *
   * **为什么必须 join 而不能复用 `IntentRepository.listByTenant`**：
   * `engineStatus` 是实例派生状态（`boss_agent_workflow_instances.status`），意图表
   * 只有 `engine_workflow_id` 外键。`listByTenant` 只查意图表，无法按引擎状态
   * 过滤——这正是 ISSUES I-20 的成因（该参数曾被声明但从未生效）。
   *
   * **LEFT JOIN 而非 INNER**：未物化意图（`engine_workflow_id IS NULL`）在不传
   * `engineStatus` 时必须照常返回，`engineStatus` 为 `null`（与
   * `views.ts:80-81`「未物化时为 null」的语义一致）。传了 `engineStatus` 时
   * `w.status=?` 天然排除未物化行——语义正确，无需额外的 IS NOT NULL 条件。
   *
   * **租户谓词只有 `i.tenant=?`**：以 intents 为驱动表。探查已证明
   * `instances.tenant` 恒等于 `intents.tenant`（`materialization.ts:75-83` 用
   * `intent.tenant` 创建实例，无任何代码改写）。不加冗余的 `w.tenant=?`——
   * 它只会在未来出现孤儿实例复用时静默丢行，不增加任何安全性。
   *
   * 排序补 `intent_id DESC`：`created_at` 非唯一，同毫秒下相对顺序不稳定，
   * 分页会漏行/重行（与审计表 `seq DESC, event_id DESC` 同一处理）。
   */
  listWorkflowsForTenant(
    tenant: string,
    filter: AdminWorkflowFilter,
    limit: number,
    cursor: { createdAt: string; intentId: string } | null = null,
  ): AdminWorkflowRow[] {
    const conds = ['i.tenant=?']
    const params: unknown[] = [tenant]
    if (filter.intentId !== undefined) {
      conds.push('i.intent_id=?')
      params.push(filter.intentId)
    }
    if (filter.defName !== undefined) {
      conds.push('i.def_name=?')
      params.push(filter.defName)
    }
    if (filter.phase !== undefined) {
      conds.push('i.phase=?')
      params.push(filter.phase)
    }
    if (filter.engineStatus !== undefined) {
      conds.push('w.status=?')
      params.push(filter.engineStatus)
    }
    if (filter.from !== undefined) {
      conds.push('i.created_at>=?')
      params.push(filter.from)
    }
    if (filter.to !== undefined) {
      conds.push('i.created_at<=?')
      params.push(filter.to)
    }
    if (cursor !== null) {
      conds.push('(i.created_at < ? OR (i.created_at = ? AND i.intent_id < ?))')
      params.push(cursor.createdAt, cursor.createdAt, cursor.intentId)
    }
    params.push(limit)
    return this.storage
      .prepare<WorkflowIntentDb>(
        `SELECT ${WORKFLOW_INTENT_COLUMNS}
           FROM boss_agent_workflow_intents i
           LEFT JOIN boss_agent_workflow_instances w ON w.workflow_id = i.engine_workflow_id
          WHERE ${conds.join(' AND ')}
          ORDER BY i.created_at DESC, i.intent_id DESC
          LIMIT ?`,
      )
      .all(...(params as [string, ...unknown[]]))
      .map(mapWorkflowIntent)
  }

  /**
   * 本租户非零实时推导失败计数（join intents 取租户）。
   * 只读 H3-2 既有表，不新增 reason/表/阈值（03 §4.2）。
   */
  listDerivationFailuresForTenant(tenant: string, limit: number): AdminDerivationRow[] {
    return this.storage
      .prepare<DerivationDb>(
        `SELECT d.intent_id, d.scope, d.consecutive_failures, d.first_failed_at,
                d.last_failed_at, d.gap_opened, i.tenant AS intent_tenant
         FROM boss_agent_workflow_derivation_state d
         JOIN boss_agent_workflow_intents i ON i.intent_id = d.intent_id
         WHERE i.tenant=? AND d.consecutive_failures > 0
         ORDER BY d.last_failed_at DESC LIMIT ?`,
      )
      .all(tenant, limit)
      .map(mapDerivation)
  }

  /**
   * 窗内 worker tick 错误按意图聚合（T7 告警持久合成源；I-25）。
   *
   * **为什么 join intents 取租户而不直接用本表 tenant 列**：`recordTickError`
   * 写事件时用 `systemCaller.tenant`（开发服务账号，如 dev-tenant）——多租户
   * 下该列会错标。intent 行才是真实业务租户（与 gaps/derivation 同一模式：
   * 凡事件表 tenant 不可信的，一律 join intents 取）。
   *
   * **不投影 message**（BR6：workflow audit 的 500 字原文不经管理面）。
   */
  listTickErrorsInWindow(tenant: string, from: string, to: string, limit: number): AdminTickErrorRow[] {
    return this.storage
      .prepare<TickErrorDb>(
        `SELECT w.intent_id AS intent_id, COUNT(*) AS n,
                MIN(w.occurred_at) AS first_at, MAX(w.occurred_at) AS last_at
           FROM boss_agent_workflow_audit_events w
           JOIN boss_agent_workflow_intents i ON i.intent_id = w.intent_id
          WHERE i.tenant=? AND w.kind='WORKER_TICK_ERROR'
            AND w.occurred_at >= ? AND w.occurred_at <= ?
          GROUP BY w.intent_id
          ORDER BY last_at DESC
          LIMIT ?`,
      )
      .all(tenant, from, to, limit)
      .map((r) => ({ intentId: r.intent_id, count: r.n, firstAt: r.first_at, lastAt: r.last_at }))
  }
}

export interface AdminGapRow {
  gapId: string
  intentId: string
  expectedEventKey: string | null
  scope: string | null
  reason: string
  detectedAt: string
  status: string
}

export interface AdminDerivationRow {
  intentId: string
  scope: string
  consecutiveFailures: number
  firstFailedAt: string
  lastFailedAt: string
  gapOpened: boolean
}

/** tick 错误按意图聚合行（T7；不含 message——BR6 不投影原文）。 */
export interface AdminTickErrorRow {
  intentId: string
  count: number
  firstAt: string
  lastAt: string
}

// ── 行映射与条件拼接（列名全部来自上方白名单常量，不来自调用方）──

interface AuditEventDb {
  event_id: string
  seq: number
  kind: string
  at: string
  tool_name: string
  call_id: string
  task_id: string | null
  deny_code: string | null
  request_id: string | null
}

interface TaskDb {
  task_id: string
  call_id: string
  root_call_id: string
  tool_name: string
  status: string
  created_at: string
  ended_at: string | null
  failure_reason: string | null
}

interface WorkflowAuditDb {
  event_key: string
  kind: string
  occurred_at: string
  step_id: string | null
  call_id: string | null
}

interface WorkflowIntentDb {
  intent_id: string
  def_name: string
  def_version: string
  phase: string
  engine_workflow_id: string | null
  failure_code: string | null
  created_at: string
  started_at: string | null
  engine_status: string | null
}

interface GapDb {
  gap_id: string
  intent_id: string
  expected_event_key: string | null
  scope: string | null
  reason: string
  detected_at: string
  status: string
}

interface DerivationDb {
  intent_id: string
  scope: string
  consecutive_failures: number
  first_failed_at: string
  last_failed_at: string
  gap_opened: number
}

interface TickErrorDb {
  intent_id: string
  n: number
  first_at: string
  last_at: string
}

function mapAuditEvent(r: AuditEventDb): AdminAuditEventRow {
  return {
    eventId: r.event_id,
    seq: r.seq,
    kind: r.kind,
    at: r.at,
    toolName: r.tool_name,
    callId: r.call_id,
    taskId: r.task_id,
    denyCode: r.deny_code,
    requestId: r.request_id,
  }
}

function mapTask(r: TaskDb): AdminTaskRow {
  return {
    taskId: r.task_id,
    callId: r.call_id,
    rootCallId: r.root_call_id,
    toolName: r.tool_name,
    status: r.status,
    createdAt: r.created_at,
    endedAt: r.ended_at,
    failureReason: r.failure_reason,
  }
}

function mapWorkflowAudit(r: WorkflowAuditDb): AdminWorkflowAuditRow {
  return {
    eventKey: r.event_key,
    kind: r.kind,
    occurredAt: r.occurred_at,
    stepId: r.step_id,
    callId: r.call_id,
  }
}

function mapWorkflowIntent(r: WorkflowIntentDb): AdminWorkflowRow {
  return {
    intentId: r.intent_id,
    defName: r.def_name,
    defVersion: r.def_version,
    phase: r.phase,
    engineWorkflowId: r.engine_workflow_id,
    failureCode: r.failure_code,
    createdAt: r.created_at,
    startedAt: r.started_at,
    engineStatus: r.engine_status,
  }
}

function mapGap(r: GapDb): AdminGapRow {
  return {
    gapId: r.gap_id,
    intentId: r.intent_id,
    expectedEventKey: r.expected_event_key,
    scope: r.scope,
    reason: r.reason,
    detectedAt: r.detected_at,
    status: r.status,
  }
}

function mapDerivation(r: DerivationDb): AdminDerivationRow {
  return {
    intentId: r.intent_id,
    scope: r.scope,
    consecutiveFailures: r.consecutive_failures,
    firstFailedAt: r.first_failed_at,
    lastFailedAt: r.last_failed_at,
    gapOpened: r.gap_opened === 1,
  }
}

/** 等值条件：列名在此函数内写死，值一律参数化。 */
function addEq(conds: string[], params: unknown[], column: string, value: string | undefined): void {
  if (value === undefined) return
  conds.push(`${column}=?`)
  params.push(value)
}

/** 时间窗条件：半开区间，两端均可缺省。 */
function addRange(conds: string[], params: unknown[], column: string, w: AdminTimeWindow): void {
  if (w.from !== undefined) {
    conds.push(`${column}>=?`)
    params.push(w.from)
  }
  if (w.to !== undefined) {
    conds.push(`${column}<=?`)
    params.push(w.to)
  }
}

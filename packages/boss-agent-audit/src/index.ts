import { Buffer } from 'node:buffer'
import {
  ANONYMOUS_SUBJECT,
  SNAPSHOT_MAX_BYTES,
  canonicalHash,
  canonicalize,
  metaFromAuditMessage,
  metaFromErrorMessage,
  metaFromSuccessText,
  metaToAuditMessage,
  sanitizeAuditText,
  timeOrderedId,
  truncateBytes,
  type AuditEvent,
  type AuditEventKind,
  type BusinessTask,
  type CallerContext,
  type ConnectorCallMeta,
} from '@boss-agent/contracts'
import type { BossAgentStorage, Statement } from '@boss-agent/storage'

/** 事务句柄：AuditService 不自行开关事务，由调用方保证原子性。 */
export type Tx = Pick<BossAgentStorage, 'prepare'>

export interface AuditAppendInput {
  taskId?: string | null
  kind: AuditEventKind
  subject?: string | null
  tenant?: string | null
  toolName: string
  callId: string
  rootCallId: string
  sessionId?: string | null
  denyCode?: string | null
  message?: string | null
  arguments?: unknown
  /** 允许写入快照的参数字段白名单；未登记工具/字段默认不记录。 */
  snapshotAllowlist?: Record<string, readonly string[]>
  /** 端到端请求 ID（HTTP 路径的 X-Request-Id）；harness 路径无 HTTP 请求时省略。 */
  requestId?: string | null
  /**
   * 治理决策元数据（development-plan 2.1；迁移 0013 起）。
   * 仅授权类事件（AUTHORIZED/AUTH_DENIED/ADMIN_READ）由调用方透传；
   * 其他事件省略（落 NULL）。
   */
  policyVersion?: string | null
  authzDecisionId?: string | null
}

interface SeqRow {
  nextSeq: number | null
}

/**
 * 审计事件追加服务（追加式，禁止更新/删除；表级触发器双保险）。
 */
export class AuditService {
  private readonly insert: Statement<unknown>
  private readonly seqStatement: Statement<SeqRow>

  constructor(private readonly storage: BossAgentStorage) {
    this.insert = storage.prepare(
      `INSERT INTO boss_agent_audit_events
        (event_id, task_id, seq, kind, at, subject, tenant, tool_name, call_id,
         root_call_id, session_id, deny_code, message, arguments_snapshot, arguments_hash,
         request_id, policy_version, authz_decision_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    this.seqStatement = storage.prepare(
      'SELECT COALESCE(MAX(seq), 0) + 1 AS nextSeq FROM boss_agent_audit_events',
    )
  }

  append(tx: Tx, input: AuditAppendInput, now: Date = new Date()): AuditEvent {
    void tx
    const nextSeq = this.seqStatement.get()?.nextSeq ?? 1

    const { snapshot, hash } = materializeArguments(
      input.toolName,
      input.arguments,
      input.snapshotAllowlist ?? {},
    )

    const event: AuditEvent = {
      eventId: timeOrderedId(now.getTime()),
      taskId: input.taskId ?? null,
      seq: nextSeq,
      kind: input.kind,
      at: now.toISOString(),
      subject: input.subject ?? ANONYMOUS_SUBJECT,
      tenant: input.tenant ?? '',
      toolName: input.toolName ?? '',
      callId: input.callId,
      rootCallId: input.rootCallId ?? input.callId,
      sessionId: input.sessionId ?? null,
      denyCode: input.denyCode ?? null,
      message: sanitizeAuditText(input.message),
      argumentsSnapshot: snapshot,
      argumentsHash: hash,
      requestId: input.requestId ?? null,
      policyVersion: input.policyVersion ?? null,
      authzDecisionId: input.authzDecisionId ?? null,
    }

    this.insert.run(
      event.eventId, event.taskId, event.seq, event.kind, event.at,
      event.subject, event.tenant, event.toolName, event.callId,
      event.rootCallId, event.sessionId, event.denyCode, event.message,
      event.argumentsSnapshot, event.argumentsHash,
      event.requestId ?? null, event.policyVersion ?? null, event.authzDecisionId ?? null,
    )
    return event
  }

  listByTask(taskId: string): AuditEvent[] {
    return this.storage
      .prepare<AuditRow>('SELECT * FROM boss_agent_audit_events WHERE task_id = ? ORDER BY seq ASC')
      .all(taskId)
      .map(rowToEvent)
  }

  /** 按会话查询任务及事件（tenant 由调用方从可信上下文派生，不接受自报）。 */
  listBySession(sessionId: string): Array<{ task: BusinessTask; events: AuditEvent[] }> {
    const tasks = this.storage
      .prepare<TaskRow>('SELECT * FROM boss_agent_tasks WHERE session_id = ? ORDER BY created_at ASC')
      .all(sessionId)
      .map(rowToTask)
    return tasks.map((task) => ({
      task,
      events: this.listByTask(task.taskId),
    }))
  }

  findByCallId(callId: string): { task: BusinessTask | null; events: AuditEvent[] } {
    const task = this.storage
      .prepare<TaskRow>('SELECT * FROM boss_agent_tasks WHERE call_id = ?')
      .get(callId)
    const events = this.storage
      .prepare<AuditRow>('SELECT * FROM boss_agent_audit_events WHERE call_id = ? ORDER BY seq ASC')
      .all(callId)
      .map(rowToEvent)
    return { task: task === undefined ? null : rowToTask(task), events }
  }

  subjectOf(caller: CallerContext | undefined): { subject: string; tenant: string } {
    return {
      subject: caller?.subject ?? ANONYMOUS_SUBJECT,
      tenant: caller?.tenant ?? '',
    }
  }

  /**
   * 按 callId 定位终态事件中的连接器调用元数据（阶段四）。
   * 成功查 content 信封，失败查 error.message 信封；非连接器工具返回 null。
   */
  findCallMetaByCallId(callId: string): ConnectorCallMeta | null {
    const terminalKinds = new Set(['TOOL_SUCCEEDED', 'TOOL_FAILED', 'TOOL_CANCELLED', 'TASK_INTERRUPTED'])
    const rows = this.storage
      .prepare<AuditRow>('SELECT * FROM boss_agent_audit_events WHERE call_id = ? ORDER BY seq DESC')
      .all(callId)
    for (const row of rows) {
      if (!terminalKinds.has(row.kind) || !row.message) continue
      const parsed = safeParseMeta(row.message)
      if (parsed) return parsed
    }
    return null
  }

  /**
   * Answer Review 降级统计（K2-EVAL-02 任务 5 S4，D7 口径）：本租户
   * `boss_agent_owner_answer.review` 事件的 outcome 分布。窗口（ISO 时间下/上界，
   * SQLite datetime 空格格式与 ISO `T` 字典序兼容处需统一规格化——此处
   * `at` 列写入即 `toISOString()`，直接 ISO 比较）与最小样本量由调用方
   * （owner-gateway `answer-review-stats` RPC）套用 D7 判定规则。
   */
  answerReviewOutcomeCounts(tenant: string, window: { from?: string; to?: string } = {}): Record<string, number> {
    const conds = ['tenant=?', 'tool_name=?']
    const params: unknown[] = [tenant, 'boss_agent_owner_answer.review']
    if (window.from !== undefined) { conds.push('at>=?'); params.push(window.from) }
    if (window.to !== undefined) { conds.push('at<?'); params.push(window.to) }
    const rows = this.storage
      .prepare<{ event: string | null; n: number }>(
        `SELECT json_extract(arguments_snapshot, '$.event') AS event, COUNT(*) AS n
         FROM boss_agent_audit_events WHERE ${conds.join(' AND ')} GROUP BY event`,
      )
      .all(...(params as [string, ...unknown[]]))
    const counts: Record<string, number> = {}
    for (const row of rows) {
      if (row.event === null) continue
      counts[row.event] = row.n
    }
    return counts
  }

  /**
   * D7 统计同族：未复核标记呈现读路径——按 harness 会话 + turn 取最近一条
   * `boss_agent_owner_answer.review` 事件的治理判定（outcome/degraded）。高风险档
   * 由 outcome `unavailable_high_risk` 直接承载。标记是审计的呈现投影，
   * 不进会话日志（session.append 无法携带 ignorable 信封字段，自定义事件
   * 类型会被持久化读路径拒收）。
   */
  answerReviewVerdicts(tenant: string, requests: readonly { readonly sessionId: string; readonly turn: number }[]): Map<string, { outcome: string; degraded: boolean; reason: string; steered: number; lastRejectReason: string }> {
    const stmt = this.storage.prepare<{ event: string | null; degraded: number | null; reason: string | null }>(
      `SELECT json_extract(arguments_snapshot, '$.event') AS event,
              json_extract(arguments_snapshot, '$.reason') AS reason,
              json_extract(arguments_snapshot, '$.answerReviewDegraded') AS degraded
       FROM boss_agent_audit_events
       WHERE tenant=? AND tool_name='boss_agent_owner_answer.review'
         AND json_extract(arguments_snapshot, '$.harnessSessionId')=?
         AND json_extract(arguments_snapshot, '$.method')=?
       ORDER BY seq DESC LIMIT 1`,
    )
    // 呈现折叠投影（2026-12-11 主用户反馈）：steered = 本 turn 被 reject 纠偏的
    // 回答稿数量；lastRejectReason = 最近一条 reject 的复核原因（折叠卡说明）。
    const steerCount = this.storage.prepare<{ n: number }>(
      `SELECT COUNT(*) AS n FROM boss_agent_audit_events
       WHERE tenant=? AND tool_name='boss_agent_owner_answer.review'
         AND json_extract(arguments_snapshot, '$.harnessSessionId')=?
         AND json_extract(arguments_snapshot, '$.method')=?
         AND json_extract(arguments_snapshot, '$.event')='reject'`,
    )
    const steerReason = this.storage.prepare<{ reason: string | null }>(
      `SELECT json_extract(arguments_snapshot, '$.reason') AS reason
       FROM boss_agent_audit_events
       WHERE tenant=? AND tool_name='boss_agent_owner_answer.review'
         AND json_extract(arguments_snapshot, '$.harnessSessionId')=?
         AND json_extract(arguments_snapshot, '$.method')=?
         AND json_extract(arguments_snapshot, '$.event')='reject'
       ORDER BY seq DESC LIMIT 1`,
    )
    const verdicts = new Map<string, { outcome: string; degraded: boolean; reason: string; steered: number; lastRejectReason: string }>()
    for (const request of requests) {
      const row = stmt.get(tenant, request.sessionId, `turn:${String(request.turn)}`)
      if (row === undefined || row.event === null) continue
      const steered = steerCount.get(tenant, request.sessionId, `turn:${String(request.turn)}`)?.n ?? 0
      const lastRejectReason = steered > 0
        ? steerReason.get(tenant, request.sessionId, `turn:${String(request.turn)}`)?.reason ?? ''
        : ''
      verdicts.set(`${request.sessionId}#${request.turn}`, {
        outcome: row.event,
        degraded: row.degraded === 1,
        reason: row.reason ?? '',
        steered,
        lastRejectReason,
      })
    }
    return verdicts
  }
}

function safeParseMeta(message: string): ConnectorCallMeta | null {
  return metaFromAuditMessage(message) ?? metaFromSuccessText(message) ?? metaFromErrorMessage(message)
}

/** 供审计插件把连接器元数据写入 message 列（统一序列化/截断）。 */
export function connectorCallMessage(meta: ConnectorCallMeta): string {
  return metaToAuditMessage(meta)
}

export { metaFromSuccessText, metaFromErrorMessage, metaFromAuditMessage }

function materializeArguments(
  toolName: string,
  args: unknown,
  allowlist: Record<string, readonly string[]>,
): { snapshot: string | null; hash: string } {
  const hash = canonicalHash(args ?? {})
  const allowed = Object.prototype.hasOwnProperty.call(allowlist, toolName)
    ? allowlist[toolName]
    : undefined
  if (allowed === undefined || allowed.length === 0 || typeof args !== 'object' || args === null) {
    return { snapshot: null, hash }
  }
  const source = args as Record<string, unknown>
  const picked = Object.fromEntries(
    allowed
      .filter((key) => Object.prototype.hasOwnProperty.call(source, key))
      .filter((key) => {
        const value = source[key]
        return value === null || ['string', 'number', 'boolean'].includes(typeof value)
      })
      .map((key) => [key, source[key]]),
  )
  let snapshot = canonicalize(picked)
  if (Buffer.byteLength(snapshot, 'utf8') > SNAPSHOT_MAX_BYTES) {
    snapshot = truncateBytes(snapshot, SNAPSHOT_MAX_BYTES)
  }
  return { snapshot, hash }
}

interface AuditRow {
  event_id: string; task_id: string | null; seq: number; kind: AuditEventKind
  at: string; subject: string; tenant: string; tool_name: string; call_id: string
  root_call_id: string; session_id: string | null; deny_code: string | null
  message: string | null; arguments_snapshot: string | null; arguments_hash: string | null
  request_id?: string | null
  policy_version?: string | null
  authz_decision_id?: string | null
}
interface TaskRow {
  task_id: string; call_id: string; root_call_id: string; session_id: string | null
  subject: string; tenant: string; tool_name: string; status: string
  idempotency_key: string | null; failure_reason: string | null
  created_at: string; ended_at: string | null
}

function rowToEvent(row: AuditRow): AuditEvent {
  return {
    eventId: row.event_id, taskId: row.task_id, seq: row.seq, kind: row.kind,
    at: row.at, subject: row.subject, tenant: row.tenant, toolName: row.tool_name,
    callId: row.call_id, rootCallId: row.root_call_id, sessionId: row.session_id,
    denyCode: row.deny_code, message: row.message,
    argumentsSnapshot: row.arguments_snapshot, argumentsHash: row.arguments_hash,
    requestId: 'request_id' in row ? ((row as AuditRow).request_id ?? null) : null,
    policyVersion: 'policy_version' in row ? (row.policy_version ?? null) : null,
    authzDecisionId: 'authz_decision_id' in row ? (row.authz_decision_id ?? null) : null,
  }
}

function rowToTask(row: TaskRow): BusinessTask {
  return {
    taskId: row.task_id, callId: row.call_id, rootCallId: row.root_call_id,
    sessionId: row.session_id, subject: row.subject, tenant: row.tenant,
    toolName: row.tool_name, status: row.status as BusinessTask['status'],
    idempotencyKey: row.idempotency_key, failureReason: row.failure_reason,
    createdAt: row.created_at, endedAt: row.ended_at,
  }
}

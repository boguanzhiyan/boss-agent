import {
  sanitizeAuditText,
  timeOrderedId,
  type BusinessTask,
  type TaskStatus,
} from '@boss-agent/contracts'
import type { AuditService, Tx } from '@boss-agent/audit'
import type { BossAgentStorage } from '@boss-agent/storage'

export { canTransition, isTerminal } from './state-machine.js'

// 阶段五：多步骤工作流持久化（Repository 层，不含调度器/执行器）
export * from './workflow-repositories.js'

export interface TaskStartInput {
  callId: string
  rootCallId: string
  sessionId: string | null
  subject: string
  tenant: string
  toolName: string
  arguments?: unknown
  requestId?: string | null
  authorizationDecision?: { authzDecisionId: string; policyVersion: string }
  idempotencyKey?: string | null
}

const INTERRUPTED_REASON = 'interrupted-on-restart'

/**
 * 业务任务服务。所有状态变更与对应审计事件在同一事务提交，
 * 保证任务状态与审计事实一致。
 */
export class TaskService {
  constructor(
    private readonly storage: BossAgentStorage,
    private readonly audit: AuditService,
    private readonly snapshotAllowlist: Record<string, readonly string[]> = {},
  ) {}

  /** 建 running 任务 + AUTHORIZED + TASK_RUNNING，单一事务。 */
  start(input: TaskStartInput, now: Date = new Date()): BusinessTask {
    return this.storage.transaction((tx) => {
      const taskId = timeOrderedId(now.getTime())
      const timestamp = now.toISOString()
      const task: BusinessTask = {
        taskId,
        callId: input.callId,
        rootCallId: input.rootCallId,
        sessionId: input.sessionId,
        subject: input.subject,
        tenant: input.tenant,
        toolName: input.toolName,
        status: 'running',
        idempotencyKey: input.idempotencyKey ?? null,
        failureReason: null,
        createdAt: timestamp,
        endedAt: null,
      }
      tx.prepare(
        `INSERT INTO boss_agent_tasks
          (task_id, call_id, root_call_id, session_id, subject, tenant, tool_name,
           status, idempotency_key, failure_reason, created_at, ended_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'running', ?, NULL, ?, NULL)`,
      ).run(
        task.taskId, task.callId, task.rootCallId, task.sessionId,
        task.subject, task.tenant, task.toolName, task.idempotencyKey, task.createdAt,
      )
      const eventBase = {
        taskId,
        toolName: task.toolName,
        callId: task.callId,
        rootCallId: task.rootCallId,
        sessionId: task.sessionId,
        subject: task.subject,
        tenant: task.tenant,
        arguments: input.arguments,
        requestId: input.requestId,
        policyVersion: input.authorizationDecision?.policyVersion,
        authzDecisionId: input.authorizationDecision?.authzDecisionId,
        snapshotAllowlist: this.snapshotAllowlist,
      }
      this.audit.append(tx, { ...eventBase, kind: 'AUTHORIZED' }, now)
      this.audit.append(tx, { ...eventBase, kind: 'TASK_RUNNING' }, now)
      return task
    })
  }

  finishSuccess(
    callId: string,
    message?: string,
    now: Date = new Date(),
    requestId?: string | null,
    guard?: (tx: Tx) => void,
  ): BusinessTask | null {
    return this.terminal(callId, 'succeeded', 'TOOL_SUCCEEDED', null, now, null, message, requestId, guard)
  }

  finishFailure(
    callId: string,
    reason: string,
    code: string | null,
    now: Date = new Date(),
    requestId?: string | null,
    guard?: (tx: Tx) => void,
    /** 可选失败归因（打磨 1c）：结构化进审计 message，只允许白名单字段。 */
    trace?: { stage?: string; entity?: string; fields?: readonly string[] },
  ): BusinessTask | null {
    const message = trace && (trace.stage || trace.entity || (trace.fields?.length ?? 0) > 0)
      ? JSON.stringify({
        kind: 'query-failure-trace',
        ...(trace.stage ? { stage: trace.stage } : {}),
        ...(trace.entity ? { entity: trace.entity } : {}),
        ...(trace.fields?.length ? { fields: trace.fields } : {}),
        reason: sanitizeAuditText(reason)?.slice(0, 200) ?? 'query-failed',
      })
      : reason
    return this.terminal(callId, 'failed', 'TOOL_FAILED', message, now, code, undefined, requestId, guard)
  }

  cancel(callId: string, now: Date = new Date(), requestId?: string | null): BusinessTask | null {
    return this.terminal(
      callId, 'cancelled', 'TOOL_CANCELLED', 'tool call aborted', now, 'ABORTED', undefined, requestId,
    )
  }

  /**
   * 终态迁移：仅当任务处于 running 时更新并写事件（单一事务）。
   * 已终态（重复 result）返回 null，调用方按幂等跳过处理。
   */
  private terminal(
    callId: string,
    status: TaskStatus,
    eventKind: 'TOOL_SUCCEEDED' | 'TOOL_FAILED' | 'TOOL_CANCELLED',
    reason: string | null,
    now: Date,
    denyCode: string | null = null,
    successMessage?: string,
    requestId?: string | null,
    guard?: (tx: Tx) => void,
  ): BusinessTask | null {
    return this.storage.transaction((tx) => {
      guard?.(tx)
      const existing = tx.prepare<TaskRow>('SELECT * FROM boss_agent_tasks WHERE call_id = ?').get(callId)
      // 不存在或已终态（重复 result）一律返回 null，由调用方按幂等处理。
      if (existing === undefined || existing.status !== 'running') return null
      const timestamp = now.toISOString()
      const safeReason = sanitizeAuditText(reason)
      const result = tx
        .prepare("UPDATE boss_agent_tasks SET status = ?, failure_reason = ?, ended_at = ? WHERE call_id = ? AND status = 'running'")
        .run(status, safeReason, timestamp, callId)
      if (result.changes !== 1) return null
      this.audit.append(
        tx,
        {
          taskId: existing.task_id,
          kind: eventKind,
          subject: existing.subject,
          tenant: existing.tenant,
          toolName: existing.tool_name,
          callId: existing.call_id,
          rootCallId: existing.root_call_id,
          sessionId: existing.session_id,
          requestId,
          denyCode,
          message: reason ?? successMessage ?? null,
        },
        now,
      )
      return {
        taskId: existing.task_id, callId: existing.call_id, rootCallId: existing.root_call_id,
        sessionId: existing.session_id, subject: existing.subject, tenant: existing.tenant,
        toolName: existing.tool_name, status, idempotencyKey: existing.idempotency_key,
        failureReason: reason, createdAt: existing.created_at, endedAt: timestamp,
      }
    })
  }

  /**
   * 启动恢复：遗留 running 任务逐任务条件更新为 failed + TASK_INTERRUPTED。
   * 幂等：第二次执行没有 running 行，改动 0。
   */
  recoverInterrupted(now: Date = new Date()): number {
    const running = this.storage
      .prepare<{ call_id: string }>("SELECT call_id FROM boss_agent_tasks WHERE status = 'running'")
      .all()
    let count = 0
    for (const row of running) {
      if (this.recoverOne(row.call_id, now)) count++
    }
    return count
  }

  /** 单个 running 任务标记中断；不存在/已终态返回 false。 */
  recoverOne(callId: string, now: Date = new Date()): boolean {
    return this.storage.transaction((tx) => {
      const timestamp = now.toISOString()
      const updated = tx
        .prepare("UPDATE boss_agent_tasks SET status = 'failed', failure_reason = ?, ended_at = ? WHERE call_id = ? AND status = 'running'")
        .run(INTERRUPTED_REASON, timestamp, callId)
      if (updated.changes !== 1) return false
      const existing = tx.prepare<TaskRow>('SELECT * FROM boss_agent_tasks WHERE call_id = ?').get(callId)
      if (existing !== undefined) {
        this.audit.append(tx, {
          taskId: existing.task_id,
          kind: 'TASK_INTERRUPTED',
          subject: existing.subject,
          tenant: existing.tenant,
          toolName: existing.tool_name,
          callId: existing.call_id,
          rootCallId: existing.root_call_id,
          sessionId: existing.session_id,
          denyCode: 'INTERRUPTED',
          message: INTERRUPTED_REASON,
        }, now)
      }
      return true
    })
  }

  /** result 找不到任务：写 task_id 为空的孤儿事件。 */
  recordOrphan(input: {
    callId: string; rootCallId: string; sessionId: string | null
    toolName: string; message: string
  }): void {
    this.storage.transaction((tx: Tx) => {
      this.audit.append(tx, {
        taskId: null,
        kind: 'ORPHAN_RESULT',
        toolName: input.toolName,
        callId: input.callId,
        rootCallId: input.rootCallId,
        sessionId: input.sessionId,
        message: input.message,
      })
    })
  }
}

interface TaskRow {
  task_id: string; call_id: string; root_call_id: string; session_id: string | null
  subject: string; tenant: string; tool_name: string; status: TaskStatus
  idempotency_key: string | null; failure_reason: string | null
  created_at: string; ended_at: string | null
}

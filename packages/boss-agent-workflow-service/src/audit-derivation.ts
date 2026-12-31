import type { BossAgentStorage } from '@boss-agent/storage'
import type { WorkflowAuditKind, WorkflowAuditRepository } from './workflow-audit-repository.js'

interface StepRow {
  step_id: string
  seq: number
  status: string
  updated_at: string
}
interface AttemptRow {
  call_id: string
  attempt_no: number
  dispatch_state: string
  failure_code: string | null
  external_ref: string | null
}
interface IntentRef {
  intentId: string
  tenant: string
  subject: string
}

/**
 * 由引擎持久化事实推导 B 类审计事件（04b §3 判定表）。
 * 实时 tick（reconstructed=0）与序列 5 的 AuditReconciler（reconstructed=1）
 * 共用同一推导，保证键与内容唯一确定。
 *
 * 返回写入的事件键数（同键 ON CONFLICT DO NOTHING，天然幂等）。
 */
export function deriveStepEvents(
  storage: BossAgentStorage,
  audit: WorkflowAuditRepository,
  workflowId: string,
  ref: IntentRef,
  reconstructed: 0 | 1,
): { writtenKeys: string[] } {
  const steps = storage
    .prepare<StepRow>('SELECT step_id, seq, status, updated_at FROM boss_agent_workflow_steps WHERE workflow_id=? ORDER BY seq')
    .all(workflowId)
  const writtenKeys: string[] = []

  const put = (eventKey: string, kind: WorkflowAuditKind, stepId: string | null, callId: string | null, occurredAt: string, denyCode?: string | null) => {
    const created = audit.appendEvent({
      eventKey,
      intentId: ref.intentId,
      workflowId,
      stepId,
      callId,
      tenant: ref.tenant,
      subject: ref.subject,
      kind,
      occurredAt: new Date(occurredAt),
      reconstructed,
      denyCode: denyCode ?? null,
    })
    if (created) writtenKeys.push(eventKey)
  }

  for (const step of steps) {
    const attempts = storage
      .prepare<AttemptRow>(
        'SELECT call_id, attempt_no, dispatch_state, failure_code, external_ref FROM boss_agent_workflow_attempts WHERE step_id=? ORDER BY attempt_no',
      )
      .all(step.step_id)

    // 每个尝试一行派发/结果（不被终态事件覆盖）
    for (const a of attempts) {
      put(`dispatch:${a.call_id}`, 'ATTEMPT_DISPATCHED', step.step_id, a.call_id, step.updated_at)
      if (a.dispatch_state !== 'dispatched' && a.dispatch_state !== 'not_dispatched') {
        put(`attempt:${a.call_id}:${a.dispatch_state}`, 'ATTEMPT_RESULT', step.step_id, a.call_id, step.updated_at, a.failure_code)
      }
    }

    const latest = attempts.at(-1)
    switch (step.status) {
      case 'completed':
        if (latest?.dispatch_state === 'confirmed_succeeded') {
          put(`step:${step.step_id}:${latest.call_id}:confirmed_succeeded`, 'STEP_OUTCOME', step.step_id, latest.call_id, step.updated_at)
        }
        break
      case 'failed':
        if (latest?.dispatch_state === 'confirmed_failed') {
          put(`step:${step.step_id}:${latest.call_id}:confirmed_failed`, 'STEP_OUTCOME', step.step_id, latest.call_id, step.updated_at, latest.failure_code)
        } else {
          // 无 confirmed_failed 证据的 failed：依赖传播或授权拒绝（04b 判定表）
          const depFailed = stepDependsOnFailed(storage, step.step_id)
          if (depFailed) {
            put(`step:${step.step_id}:failed:dependency`, 'STEP_FAILED', step.step_id, null, step.updated_at)
          } else {
            const deny = latestDenyDecision(storage, step.step_id)
            if (deny) {
              put(`step:${step.step_id}:failed:authz:${deny.seq}`, 'STEP_FAILED', step.step_id, deny.callId, step.updated_at, deny.code)
            }
            // 两者都没有：unexplained-step-terminal 缺口由序列 5 AuditReconciler 报告
          }
        }
        break
      case 'blocked_uncertain':
        if (latest?.dispatch_state === 'uncertain') {
          put(`step:${step.step_id}:${latest.call_id}:uncertain`, 'STEP_BLOCKED', step.step_id, latest.call_id, step.updated_at)
        }
        break
      case 'cancelled':
        if (!latest) {
          put(`step:${step.step_id}:cancelled`, 'STEP_CANCELLED', step.step_id, null, step.updated_at)
        } else if (latest.dispatch_state === 'confirmed_failed') {
          // G11 三元组：cancel_requested=1 + cancelled + 最终 attempt confirmed_failed
          const wf = storage
            .prepare<{ cancel_requested: number }>('SELECT cancel_requested FROM boss_agent_workflow_instances WHERE workflow_id=?')
            .get(workflowId)
          if (wf?.cancel_requested === 1) {
            put(`step:${step.step_id}:${latest.call_id}:cancelled-g11`, 'STEP_CANCELLED_AFTER_FAILED_DISPATCH', step.step_id, latest.call_id, step.updated_at, latest.failure_code)
          }
        }
        break
      default:
        break
    }
  }

  // H3-2 §7：补偿动作/尝试的 B 类事件，从补偿表确定性重建（与正向事件同键不冲突）。
  deriveCompensationEvents(storage, workflowId, put)

  return { writtenKeys }
}

interface CompActionRow {
  action_id: string
  step_id: string
  state: string
  updated_at: string
}
interface CompAttemptRow {
  call_id: string
  attempt_no: number
  dispatch_state: string
  failure_code: string | null
}

/**
 * 补偿审计推导：
 *  - 每次补偿尝试一行 COMPENSATION_DISPATCHED / COMPENSATION_RESULT；
 *  - 动作 revoked → COMPENSATION_REVOKED；uncertain/blocked → COMPENSATION_BLOCKED。
 * 事件键 comp-* 前缀与正向区分；同一补偿对账键可被实时/重建两条路径幂等写入。
 */
function deriveCompensationEvents(
  storage: BossAgentStorage,
  workflowId: string,
  put: (eventKey: string, kind: WorkflowAuditKind, stepId: string | null, callId: string | null, occurredAt: string, denyCode?: string | null) => void,
): void {
  const actions = storage
    .prepare<CompActionRow>(
      'SELECT action_id, step_id, state, updated_at FROM boss_agent_workflow_compensation_actions WHERE workflow_id=?',
    )
    .all(workflowId)
  for (const action of actions) {
    const attempts = storage
      .prepare<CompAttemptRow>(
        'SELECT call_id, attempt_no, dispatch_state, failure_code FROM boss_agent_workflow_compensation_attempts WHERE action_id=? ORDER BY attempt_no',
      )
      .all(action.action_id)
    for (const a of attempts) {
      put(`comp-dispatch:${a.call_id}`, 'COMPENSATION_DISPATCHED', action.step_id, a.call_id, action.updated_at)
      if (a.dispatch_state !== 'dispatched' && a.dispatch_state !== 'not_dispatched') {
        put(`comp-attempt:${a.call_id}:${a.dispatch_state}`, 'COMPENSATION_RESULT', action.step_id, a.call_id, action.updated_at, a.failure_code)
      }
    }
    if (action.state === 'revoked') {
      put(`comp-revoked:${action.action_id}`, 'COMPENSATION_REVOKED', action.step_id, null, action.updated_at)
    } else if (action.state === 'uncertain' || action.state === 'blocked') {
      put(`comp-blocked:${action.action_id}:${action.state}`, 'COMPENSATION_BLOCKED', action.step_id, null, action.updated_at)
    }
  }
}

/** 依赖步骤是否有 failed（depends_on 是步骤 id 的 JSON 数组）。 */
function stepDependsOnFailed(storage: BossAgentStorage, stepId: string): boolean {
  const row = storage
    .prepare<{ depends_on: string }>('SELECT depends_on FROM boss_agent_workflow_steps WHERE step_id=?')
    .get(stepId)
  if (!row) return false
  let deps: string[] = []
  try {
    deps = JSON.parse(row.depends_on ?? '[]') as string[]
  } catch {
    return false
  }
  if (deps.length === 0) return false
  const placeholders = deps.map(() => '?').join(',')
  const hit = storage
    .prepare<{ c: number }>(
      `SELECT COUNT(*) AS c FROM boss_agent_workflow_steps WHERE step_id IN (${placeholders}) AND status='failed'`,
    )
    .get(...deps)
  return (hit?.c ?? 0) > 0
}

/** 最近一次 AUTHORIZATION_DECISION(deny) 的序号与 denyCode（无则 null）。 */
function latestDenyDecision(
  storage: BossAgentStorage,
  stepId: string,
): { seq: number; code: string | null; callId: string | null } | null {
  const row = storage
    .prepare<{ event_key: string; deny_code: string | null; call_id: string | null }>(
      `SELECT event_key, deny_code, call_id FROM boss_agent_workflow_audit_events
        WHERE step_id=? AND kind='AUTHORIZATION_DECISION' AND deny_code IS NOT NULL
        ORDER BY occurred_at DESC, rowid DESC LIMIT 1`,
    )
    .get(stepId)
  if (!row) return null
  const seq = Number(row.event_key.split(':').pop())
  return Number.isFinite(seq) ? { seq, code: row.deny_code, callId: row.call_id } : null
}

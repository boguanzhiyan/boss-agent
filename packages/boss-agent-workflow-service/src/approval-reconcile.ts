import type { BossAgentStorage } from '@boss-agent/storage'
import type { Tx } from '@boss-agent/audit'
import { WorkflowRepository } from '@boss-agent/workflow'
import type { WorkflowAuditKind, WorkflowAuditRepository } from './workflow-audit-repository.js'
import { ApprovalRepository, type ApprovalRow } from './approval-repository.js'
import { derivePendingSeed } from './approval-derivation.js'

export interface ApprovalReconcileResult {
  /** 新 upsert 的 pending 实体 stepId。 */
  pendingUpserted: string[]
  /** 置 cancelled 的实体 stepId（取消收敛 + 过期收敛）。 */
  cancelled: string[]
  /** 过期收敛的实体 stepId（ADR §6 子集，单独可观测）。 */
  expired: string[]
  /** 完整性缺口（不可自动修复，需人工核查；同时已落 boss_agent_workflow_audit_gaps）。 */
  corrupted: Array<{ approvalId: string; reason: string }>
  /** 本次推导写入的审计事件键。 */
  auditKeys: string[]
  /**
   * 对账路径（reconstructed=1）下推导写失败的事件（契约 §8 检查 1 / §8.1-B.3）：
   * 已按 data-integrity 开缺口，下一次对账会重试；不向上抛出以免单个 gate 的
   * 审计故障阻断全量恢复，但绝不计入成功——缺口与返回值同时可见。
   */
  derivationFailures: Array<{ stepId: string; eventKey: string; message: string }>
}

export interface ReconcileApprovalsOptions {
  /** 只处理该引擎实例（单意图 tick 路径）；缺省全量（启动恢复路径）。 */
  workflowId?: string
  /**
   * 推导事件的 reconstructed 标记：实时 tick 路径 0，对账/恢复重建 1（契约 §8 表）。
   */
  reconstructed?: 0 | 1
}

interface StepFact {
  workflow_id: string
  step_id: string
  step_status: string
  wait_reason: string | null
  updated_at: string
  cancel_requested: number
  intent_id: string
  tenant: string
  created_by: string
}

/** attempt 感知的确定性事件键（ADR §8：attempt-1 与 H1 完全一致，迁移连续）。 */
const REQUESTED_KEY = (stepId: string, attemptNo: number) =>
  attemptNo <= 1 ? `approval:request:${stepId}` : `approval:request:${stepId}:r${attemptNo}`
const DECIDED_KEY = (stepId: string, attemptNo: number) =>
  attemptNo <= 1 ? `approval:decide:${stepId}` : `approval:decide:${stepId}:r${attemptNo}`
const CANCELLED_KEY = (stepId: string, attemptNo: number) =>
  attemptNo <= 1 ? `approval:cancel:${stepId}` : `approval:cancel:${stepId}:r${attemptNo}`

/**
 * H1 → ADR-0004 v2 审批实体对账与可推导审计（REQUESTED / CANCELLED）。
 *
 * 只修复**可由持久步骤事实推导**的状态；人工终局（approved/rejected）永不覆盖、
 * 永不补造。检查项（在 H1 三项之上新增过期收敛）：
 *  0. 过期收敛（ADR §6）：pending 且已过 expires_at → **单事务两动作**：
 *     cancelled(reason=expired) + gate waiting → blocked_uncertain(await_approval)
 *     + 实例重算（v8：撤销/过期同落点，补救统一走重新发起端点）；
 *  1. REQUESTED 缺失（gate 曾进入等待）→ 推导补齐（attempt 感知键）；
 *  2. DECIDED 与 CANCELLED 同时存在 → data-integrity 缺口；
 *  3. 两个终局事件都缺失 → 依持久事实判定（同 H1）。
 *
 * 多 attempt 语义：一切读取经 getLatestByStep（最新 attempt 唯一权威）；
 * "gate waiting + 旧 cancelled 行"不再误报（v4 架构复审附带发现）。
 * 本函数幂等：事件键确定性，重复运行只补缺失。
 */
export function reconcileApprovals(
  storage: BossAgentStorage,
  audit: WorkflowAuditRepository,
  now: Date = new Date(),
  options: ReconcileApprovalsOptions = {},
): ApprovalReconcileResult {
  const approvals = new ApprovalRepository(storage)
  const engineWorkflows = new WorkflowRepository(storage)
  const reconstructed = options.reconstructed ?? 0
  const result: ApprovalReconcileResult = {
    pendingUpserted: [],
    cancelled: [],
    expired: [],
    corrupted: [],
    auditKeys: [],
    derivationFailures: [],
  }

  const facts = storage
    .prepare<StepFact>(
      `SELECT s.workflow_id, s.step_id, s.status AS step_status, s.wait_reason, s.updated_at,
              w.cancel_requested, i.intent_id, i.tenant, i.created_by
         FROM boss_agent_workflow_steps s
         JOIN boss_agent_workflow_instances w ON w.workflow_id = s.workflow_id
         JOIN boss_agent_workflow_intents i ON i.engine_workflow_id = s.workflow_id
        WHERE s.step_type='approval-gate'${options.workflowId ? ' AND s.workflow_id = ?' : ''}`,
    )
    .all(...(options.workflowId ? [options.workflowId] : []))

  for (const fact of facts) {
    const approvalId = ApprovalRepository.approvalId(fact.workflow_id, fact.step_id)
    const existing = approvals.getLatestByStep(fact.step_id)
    const events = presentEvents(storage, fact.step_id)

    // 检查 2（先于任何推导）：人工终局与取消终局互斥
    if (events.decided && events.cancelled) {
      recordCorrupted(storage, audit, fact, approvalId, 'decided-and-cancelled-coexist', now, result)
      continue
    }

    // 检查 0（ADR §6 过期收敛）：pending 已过期 → 单事务两动作收敛。
    // 与申请人撤销（approval-service.cancel）同落点：gate 转 blocked_uncertain，
    // 实例派生 blocked，补救统一走重新发起端点（v8 冻结语义）。
    if (existing?.status === 'pending'
        && existing.expiresAt !== null
        && now.getTime() > Date.parse(existing.expiresAt)) {
      storage.transaction((tx) => {
        approvals.cancelPendingTx(tx, existing.approvalId, 'expired', now.toISOString())
        if (fact.step_status === 'waiting' && fact.wait_reason === 'await_approval') {
          engineWorkflows.blockApprovalGateTx(tx, fact.step_id, now)
        }
        engineWorkflows.recomputeStatusTx(tx, fact.workflow_id, now)
      })
      result.cancelled.push(fact.step_id)
      result.expired.push(fact.step_id)
      if (!events.cancelled) {
        deriveEvent(storage, audit, fact, CANCELLED_KEY(fact.step_id, existing.attemptNo), 'APPROVAL_CANCELLED',
          now.toISOString(), reconstructed, result, approvalId, now)
      }
      continue
    }

    // 检查 1：REQUESTED 缺失可推导补齐。判据：gate 曾进入等待——存在实体，或
    // 步骤当前就是 waiting。（条件未选中的 skipped gate 从未进入，不补。）
    const everWaited = existing !== null || (fact.step_status === 'waiting' && fact.wait_reason === 'await_approval')
    if (everWaited && !events.requested) {
      deriveEvent(storage, audit, fact, REQUESTED_KEY(fact.step_id, existing?.attemptNo ?? 1), 'APPROVAL_REQUESTED',
        existing?.requestedAt ?? fact.updated_at, reconstructed, result, approvalId, now)
    }

    if (fact.step_status === 'waiting' && fact.wait_reason === 'await_approval' && fact.cancel_requested === 0) {
      if (!existing) {
        storage.transaction((tx) => {
          approvals.upsertPendingTx(tx, derivePendingSeed(tx, {
            intent: {
              intentId: fact.intent_id,
              engineWorkflowId: fact.workflow_id,
              tenant: fact.tenant,
              createdBy: fact.created_by,
            },
            gateStepId: fact.step_id,
            requestedAt: fact.updated_at,
            now,
          }))
        })
        result.pendingUpserted.push(fact.step_id)
      } else if (existing.status === 'approved' || existing.status === 'rejected') {
        // waiting 却已有终局决议（最新 attempt）：与 decide 同事务 CAS 不变量矛盾
        recordCorrupted(storage, audit, fact, approvalId, 'gate-waiting-with-decision', now, result)
      }
      // 最新 attempt 为 cancelled 而 gate 仍 waiting：v8 起撤销/过期收敛都同步转
      // gate，该组合只剩真分裂（旧库残留或绕过服务层直写）
      else if (existing.status === 'cancelled') {
        recordCorrupted(storage, audit, fact, approvalId, 'gate-waiting-with-cancelled-entity', now, result)
      }
      continue
    }

    if (fact.step_status === 'cancelled' && fact.cancel_requested === 1) {
      if (!existing) {
        // 取消先于推导：无实体是正常终态，仅补可推导事件
        deriveEvent(storage, audit, fact, CANCELLED_KEY(fact.step_id, 1), 'APPROVAL_CANCELLED',
          fact.updated_at, reconstructed, result, approvalId, now)
        continue
      }
      if (existing.status === 'pending') {
        storage.transaction((tx) => {
          approvals.cancelPendingTx(tx, existing.approvalId, 'workflow-cancel', now.toISOString())
        })
        result.cancelled.push(fact.step_id)
        // 检查 3：取消终局缺 CANCELLED 可重建
        if (!events.cancelled) {
          deriveEvent(storage, audit, fact, CANCELLED_KEY(fact.step_id, existing.attemptNo), 'APPROVAL_CANCELLED',
            fact.updated_at, reconstructed, result, approvalId, now)
        }
      } else if (existing.status === 'approved' || existing.status === 'rejected') {
        // 决议先于取消时 gate 保留 completed（§7.2 时序 B），事实却是 cancelled → 分裂
        recordCorrupted(storage, audit, fact, approvalId, 'gate-cancelled-after-decision', now, result)
      } else if (!events.cancelled) {
        // existing.status==='cancelled'：幂等实体，仅补事件
        deriveEvent(storage, audit, fact, CANCELLED_KEY(fact.step_id, existing.attemptNo), 'APPROVAL_CANCELLED',
          fact.updated_at, reconstructed, result, approvalId, now)
      }
      continue
    }

    if (fact.step_status === 'completed') {
      if (!existing || existing.status === 'pending' || existing.status === 'cancelled') {
        // gate 完成必须有终局人工决议；人工事实不可补造
        recordCorrupted(storage, audit, fact, approvalId, 'gate-completed-without-decision', now, result)
        continue
      }
      // 检查 3：有决议却无 DECIDED → 人工事实缺失，不可自动重建
      if (!events.decided) {
        recordCorrupted(storage, audit, fact, approvalId, 'decision-without-decided-event', now, result)
      }
    }
  }

  // D-3：re-confirmation 收敛（对象=写步骤，不在上面的 gate 驱动查询内，按审批行直接驱动）。
  // 与 gate 同语义的两条收敛：实例取消 → cancelled(workflow-cancel)；过期 → cancelled(expired)。
  // 写步骤状态不动（维持 blocked_uncertain——裁决：不允许后台自动重验后自行恢复写入）。
  {
    const reconfPending = storage
      .prepare<{
        approval_id: string
        step_id: string | null
        attempt_no: number
        expires_at: string | null
        workflow_id: string
        intent_id: string
        tenant: string
        created_by: string
        cancel_requested: number
        updated_at: string
      }>(
        `SELECT a.approval_id, a.step_id, a.attempt_no, a.expires_at, a.workflow_id,
                i.intent_id, i.tenant, i.created_by, w.cancel_requested, a.updated_at
           FROM boss_agent_workflow_approvals a
           JOIN boss_agent_workflow_intents i ON i.engine_workflow_id = a.workflow_id
           JOIN boss_agent_workflow_instances w ON w.workflow_id = a.workflow_id
          WHERE a.status='pending' AND a.approval_id LIKE 'appr:reconf:%'
            ${options.workflowId ? 'AND a.workflow_id=?' : ''}`,
      )
      .all(...(options.workflowId ? [options.workflowId] : []))
    for (const row of reconfPending) {
      if (row.step_id === null) continue
      const cancelling = row.cancel_requested === 1
      const expired = row.expires_at !== null && now.getTime() > Date.parse(row.expires_at)
      if (!cancelling && !expired) continue
      const reason = cancelling ? 'workflow-cancel' : 'expired'
      storage.transaction((tx) => {
        approvals.cancelPendingTx(tx, row.approval_id, reason, now.toISOString())
      })
      result.cancelled.push(row.step_id)
      if (expired) result.expired.push(row.step_id)
      const events = presentEvents(storage, row.step_id)
      if (!events.cancelled) {
        deriveEvent(storage, audit, {
          workflow_id: row.workflow_id,
          step_id: row.step_id,
          step_status: 'blocked_uncertain',
          wait_reason: 'await_human_input',
          updated_at: row.updated_at,
          cancel_requested: row.cancel_requested,
          intent_id: row.intent_id,
          tenant: row.tenant,
          created_by: row.created_by,
        }, CANCELLED_KEY(row.step_id, row.attempt_no), 'APPROVAL_CANCELLED',
          now.toISOString(), reconstructed, result, row.approval_id, now)
      }
    }
  }

  // 反向：最新 attempt 是终局决议但 gate 仍 waiting（防御性扫描）。
  // 多 attempt 语义：只按各 gate 的最新 attempt 判定——旧 approved 行 +
  // gate waiting（:r2 挂起中）是合法状态，不再误报（v4 架构复审附带发现）。
  if (!options.workflowId) {
    const latestByStep = new Map<string, ApprovalRow>()
    for (const approval of approvals.listAll()) {
      if (approval.stepId === null) continue
      const prev = latestByStep.get(approval.stepId)
      if (!prev || approval.attemptNo > prev.attemptNo) latestByStep.set(approval.stepId, approval)
    }
    for (const approval of latestByStep.values()) {
      if (approval.status !== 'approved' && approval.status !== 'rejected') continue
      const step = storage
        .prepare<{ status: string; wait_reason: string | null }>(
          'SELECT status, wait_reason FROM boss_agent_workflow_steps WHERE step_id=?',
        )
        .get(approval.stepId!)
      if (step && step.status === 'waiting' && step.wait_reason === 'await_approval') {
        result.corrupted.push({ approvalId: approval.approvalId, reason: 'decision-without-gate-completion' })
      }
    }
  }

  return result
}

function presentEvents(storage: BossAgentStorage, stepId: string): {
  requested: boolean
  decided: boolean
  cancelled: boolean
} {
  const rows = storage
    .prepare<{ kind: string }>(
      `SELECT kind FROM boss_agent_workflow_audit_events
        WHERE step_id=? AND kind IN ('APPROVAL_REQUESTED','APPROVAL_DECIDED','APPROVAL_CANCELLED')`,
    )
    .all(stepId)
  const kinds = new Set(rows.map((r) => r.kind))
  return {
    requested: kinds.has('APPROVAL_REQUESTED'),
    decided: kinds.has('APPROVAL_DECIDED'),
    cancelled: kinds.has('APPROVAL_CANCELLED'),
  }
}

/**
 * 写入可推导事件（确定性键；同键幂等）。
 *
 * 写入失败的处理按路径区分（契约 §8.1-B 的三条要求）：
 * - 实时推导（reconstructed=0，runTick 提交后）：向上抛出，由调用方按既有
 *   WORKER_TICK_ERROR 口径记录并重试——业务状态已提交，不受影响；
 * - 对账重建（reconstructed=1）：**不抛出**，改为按 data-integrity 开缺口并记入
 *   derivationFailures。理由：recoverGlobal 的单个 gate 审计故障不应让全量恢复
 *   失败（否则每次启动都卡死、缺口永远无法被观察到）；但失败必须留痕，
 *   下一次对账（事件键仍缺失）会重试，成功后缺口按既有语义由人工 acknowledge。
 */
function deriveEvent(
  storage: BossAgentStorage,
  audit: WorkflowAuditRepository,
  fact: StepFact,
  eventKey: string,
  kind: WorkflowAuditKind,
  occurredAt: string,
  reconstructed: 0 | 1,
  result: ApprovalReconcileResult,
  approvalId: string,
  now: Date,
): void {
  try {
    storage.transaction((tx) => {
      const created = audit.appendEventTx(tx as Tx, {
        eventKey,
        intentId: fact.intent_id,
        workflowId: fact.workflow_id,
        stepId: fact.step_id,
        callId: null,
        tenant: fact.tenant,
        subject: fact.created_by,
        kind,
        occurredAt: new Date(occurredAt),
        reconstructed,
        denyCode: null,
      })
      if (created) result.auditKeys.push(eventKey)
    })
  } catch (error) {
    if (reconstructed === 0) throw error
    const message = error instanceof Error ? error.message.slice(0, 300) : String(error).slice(0, 300)
    result.derivationFailures.push({ stepId: fact.step_id, eventKey, message })
    recordCorrupted(storage, audit, fact, approvalId, 'derivation-write-failed', now, result)
  }
}

/**
 * 记录不可自动修复的完整性缺口：既进返回值（调用方可观测），也落
 * boss_agent_workflow_audit_gaps（工作台/告警可见）。确定性 gap 键保证重复对账幂等。
 */
function recordCorrupted(
  storage: BossAgentStorage,
  audit: WorkflowAuditRepository,
  fact: StepFact,
  approvalId: string,
  reason: string,
  now: Date,
  result: ApprovalReconcileResult,
): void {
  result.corrupted.push({ approvalId, reason })
  storage.transaction((tx) => {
    audit.openGapTx(tx as Tx, {
      gapId: `gap:${fact.intent_id}:${fact.step_id}:data-integrity:${reason}`,
      intentId: fact.intent_id,
      expectedEventKey: `${approvalId}:${reason}`,
      scope: 'step',
      reason: 'data-integrity',
      detectedAt: now,
    }, now)
  })
}

export type { ApprovalRow }

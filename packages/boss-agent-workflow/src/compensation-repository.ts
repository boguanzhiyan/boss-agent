import type { BossAgentStorage } from '@boss-agent/storage'
import type { Tx } from '@boss-agent/audit'
import { timeOrderedId } from '@boss-agent/contracts'
import { randomUUID } from 'node:crypto'
import type { CallAttempt, StepInstance, WorkflowInstance } from './workflow-types.js'

/**
 * H3-2 补偿状态机持久化（提交 1：计划与动作生成；执行器在后续提交接入）。
 * 表结构见 storage/migrations/0012。
 *
 * 不变量：
 *  - 每个工作流至多一个补偿计划（UNIQUE(workflow_id)）；交叠触发复用并补动作；
 *  - 一个正向 attempt 至多一个补偿动作（UNIQUE(workflow,step,origCallId)）；
 *  - 计划生成（plan + 全部动作）在单个事务内，崩溃不留"判了要补但计划缺失"。
 */

/**
 * D9 有界重试上限（冻结设计 §2.1-D9 / §6.3）：仅 failed_no_side_effect 且
 * attempt_count < 3 可再 ready；超限 → blocked(exhausted)。
 * 单一事实源放在仓储层，调度器/服务层/人工重试共用同一常量。
 */
export const COMPENSATION_MAX_ATTEMPTS = 3

export type CompensationTrigger = 'failure' | 'cancellation' | 'manual'
export type CompensationPlanStatus = 'awaiting_confirmation' | 'compensating' | 'blocked' | 'revoked'
export type CompensationActionState =
  | 'planned'
  | 'awaiting_confirmation'
  | 'ready'
  | 'dispatched'
  | 'revoked'
  | 'failed_no_side_effect'
  | 'uncertain'
  | 'blocked'
  | 'skipped'
export type CompensationBlockedReason = 'missing-binding' | 'contract-unsupported' | 'exhausted' | 'manual'

export interface CompensationPlan {
  planId: string
  workflowId: string
  trigger: CompensationTrigger
  status: CompensationPlanStatus
  createdBy: string | null
  confirmedBy: string | null
  confirmedAt: string | null
  createdAt: string
  updatedAt: string
}

export interface CompensationAction {
  actionId: string
  planId: string
  workflowId: string
  stepId: string
  originalAttemptCallId: string
  originalExternalRef: string
  planSeq: number
  reverseTool: string
  argumentsJson: string | null
  idempotencyKey: string
  state: CompensationActionState
  blockedReason: CompensationBlockedReason | null
  dispatchLeaseOwner: string | null
  dispatchLeaseToken: string | null
  leaseUntil: number | null
  externalRef: string | null
  failureCode: string | null
  attemptCount: number
  createdAt: string
  updatedAt: string
}

interface PlanRow {
  plan_id: string
  workflow_id: string
  trigger: CompensationTrigger
  status: CompensationPlanStatus
  created_by: string | null
  confirmed_by: string | null
  confirmed_at: string | null
  created_at: string
  updated_at: string
}
interface ActionRow {
  action_id: string
  plan_id: string
  workflow_id: string
  step_id: string
  original_attempt_call_id: string
  original_external_ref: string
  plan_seq: number
  reverse_tool: string
  arguments_json: string | null
  idempotency_key: string
  state: CompensationActionState
  blocked_reason: CompensationBlockedReason | null
  dispatch_lease_owner: string | null
  dispatch_lease_token: string | null
  lease_until: number | null
  external_ref: string | null
  failure_code: string | null
  attempt_count: number
  created_at: string
  updated_at: string
}

function toPlan(r: PlanRow): CompensationPlan {
  return {
    planId: r.plan_id,
    workflowId: r.workflow_id,
    trigger: r.trigger,
    status: r.status,
    createdBy: r.created_by,
    confirmedBy: r.confirmed_by,
    confirmedAt: r.confirmed_at,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  }
}
function toAction(r: ActionRow): CompensationAction {
  return {
    actionId: r.action_id,
    planId: r.plan_id,
    workflowId: r.workflow_id,
    stepId: r.step_id,
    originalAttemptCallId: r.original_attempt_call_id,
    originalExternalRef: r.original_external_ref,
    planSeq: r.plan_seq,
    reverseTool: r.reverse_tool,
    argumentsJson: r.arguments_json,
    idempotencyKey: r.idempotency_key,
    state: r.state,
    blockedReason: r.blocked_reason,
    dispatchLeaseOwner: r.dispatch_lease_owner,
    dispatchLeaseToken: r.dispatch_lease_token,
    leaseUntil: r.lease_until,
    externalRef: r.external_ref,
    failureCode: r.failure_code,
    attemptCount: r.attempt_count,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  }
}

/** 计划生成候选：已确认生效、有外部单据、声明了逆向动作的正向副作用。 */
export interface CompensationCandidate {
  step: StepInstance
  attempt: CallAttempt
}

export interface EnsurePlanInput {
  workflowId: string
  trigger: CompensationTrigger
  createdBy: string
  /** 合格副作用候选；调用方负责按 §4.2 三条件枚举。 */
  candidates: CompensationCandidate[]
  /**
   * 本期生产装配没有逆向绑定：true 时动作直接 blocked(missing-binding)，
   * 不经过 awaiting_confirmation→ready。测试装配传 false 走正常确认路径。
   */
  bindingAvailable: (reverseTool: string) => boolean
  /** 撤销入参（模板解析后）；null 表示用正向入参（argumentsFromInput）。 */
  resolveArguments: (step: StepInstance) => string | null
}

export interface EnsurePlanResult {
  plan: CompensationPlan
  created: boolean
  /** 本次新插入的动作数（已存在的幂等跳过）。 */
  actionsAdded: number
  blocked: number
  awaiting: number
}

export class CompensationRepository {
  constructor(private readonly storage: BossAgentStorage) {}

  getPlanByWorkflow(workflowId: string): CompensationPlan | null {
    const row = this.storage
      .prepare<PlanRow>('SELECT * FROM boss_agent_workflow_compensation_plans WHERE workflow_id=?')
      .get(workflowId)
    return row ? toPlan(row) : null
  }

  getPlan(planId: string): CompensationPlan | null {
    const row = this.storage
      .prepare<PlanRow>('SELECT * FROM boss_agent_workflow_compensation_plans WHERE plan_id=?')
      .get(planId)
    return row ? toPlan(row) : null
  }

  listActions(planId: string): CompensationAction[] {
    return this.storage
      .prepare<ActionRow>('SELECT * FROM boss_agent_workflow_compensation_actions WHERE plan_id=? ORDER BY plan_seq DESC')
      .all(planId)
      .map(toAction)
  }

  listActionsByWorkflow(workflowId: string): CompensationAction[] {
    return this.storage
      .prepare<ActionRow>(
        `SELECT a.* FROM boss_agent_workflow_compensation_actions a
           JOIN boss_agent_workflow_compensation_plans p ON p.plan_id=a.plan_id
          WHERE a.workflow_id=? ORDER BY a.plan_seq DESC`,
      )
      .all(workflowId)
      .map(toAction)
  }

  /**
   * 幂等保证计划存在并把候选补为动作（单事务）。
   * 已存在计划时 trigger 不变（保留首个来源），只补缺失动作；重复候选 0 行。
   * 无候选且无既有计划：返回 null（调用方不产生空计划）。
   */
  ensurePlan(input: EnsurePlanInput, now: Date = new Date()): EnsurePlanResult | null {
    return this.storage.transaction((tx) => {
      let planRow = tx
        .prepare<PlanRow>('SELECT * FROM boss_agent_workflow_compensation_plans WHERE workflow_id=?')
        .get(input.workflowId)
      const existing = planRow
        ? tx
            .prepare<{ original_attempt_call_id: string }>(
              'SELECT original_attempt_call_id FROM boss_agent_workflow_compensation_actions WHERE plan_id=?',
            )
            .all(planRow.plan_id)
            .map((r) => r.original_attempt_call_id)
        : []
      const fresh = input.candidates.filter((c) => !existing.includes(c.attempt.callId))

      if (!planRow && fresh.length === 0) return null

      const ts = now.toISOString()
      if (!planRow) {
        const planId = timeOrderedId(now.getTime())
        tx.prepare(
          `INSERT INTO boss_agent_workflow_compensation_plans
             (plan_id,workflow_id,trigger,status,created_by,confirmed_by,confirmed_at,created_at,updated_at)
           VALUES (?,?,?, 'awaiting_confirmation', ?,NULL,NULL,?,?)`,
        ).run(planId, input.workflowId, input.trigger, input.createdBy, ts, ts)
        planRow = tx
          .prepare<PlanRow>('SELECT * FROM boss_agent_workflow_compensation_plans WHERE plan_id=?')
          .get(planId)!
      }
      const plan = toPlan(planRow)

      let actionsAdded = 0
      let blocked = 0
      let awaiting = 0
      for (const c of fresh) {
        const decl = c.step.compensation
        if (!decl) continue // 防御：候选必须带声明
        const actionId = timeOrderedId(now.getTime() + actionsAdded + 1)
        const key = `comp:${input.workflowId}:${c.step.stepId}:${c.attempt.callId}`
        const hasBinding = input.bindingAvailable(decl.tool)
        const state: CompensationActionState = hasBinding ? 'awaiting_confirmation' : 'blocked'
        tx.prepare(
          `INSERT INTO boss_agent_workflow_compensation_actions
             (action_id,plan_id,workflow_id,step_id,original_attempt_call_id,original_external_ref,
              plan_seq,reverse_tool,arguments_json,idempotency_key,state,blocked_reason,
              dispatch_lease_owner,dispatch_lease_token,lease_until,external_ref,failure_code,
              attempt_count,created_at,updated_at)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,NULL,NULL,NULL,NULL,NULL,0,?,?)
           ON CONFLICT(workflow_id, step_id, original_attempt_call_id) DO NOTHING`,
        ).run(
          actionId, plan.planId, input.workflowId, c.step.stepId, c.attempt.callId,
          c.attempt.externalRef, c.step.seq, decl.tool, input.resolveArguments(c.step), key,
          state, hasBinding ? null : 'missing-binding', ts, ts,
        )
        actionsAdded++
        if (hasBinding) awaiting++
        else blocked++
      }
      // 重新统计计划当前构成，刷新派生状态
      const rows = tx
        .prepare<{ state: CompensationActionState }>(
          'SELECT state FROM boss_agent_workflow_compensation_actions WHERE plan_id=?',
        )
        .all(plan.planId)
      const newStatus = derivePlanStatus(rows.map((r) => r.state))
      if (newStatus !== plan.status) {
        tx.prepare('UPDATE boss_agent_workflow_compensation_plans SET status=?, updated_at=? WHERE plan_id=?')
          .run(newStatus, ts, plan.planId)
      }
      return {
        plan: { ...plan, status: newStatus },
        created: !existing.length && actionsAdded > 0 && planRow.created_at === ts,
        actionsAdded,
        blocked: rows.filter((r) => r.state === 'blocked').length,
        awaiting: rows.filter((r) => r.state === 'awaiting_confirmation').length,
      }
    })
  }

  // ── 事务内只读（人工操作，提交 3）────────────────────────────────────

  /** 事务内重读计划（人工操作必须在宿主事务内重 SELECT，不用事务外快照）。 */
  getPlanTx(tx: TxLike, planId: string): CompensationPlan | null {
    const row = tx.prepare<PlanRow>('SELECT * FROM boss_agent_workflow_compensation_plans WHERE plan_id=?').get(planId)
    return row ? toPlan(row) : null
  }

  getActionTx(tx: TxLike, actionId: string): CompensationAction | null {
    const row = tx.prepare<ActionRow>('SELECT * FROM boss_agent_workflow_compensation_actions WHERE action_id=?').get(actionId)
    return row ? toAction(row) : null
  }

  listActionsTx(tx: TxLike, planId: string): CompensationAction[] {
    return tx
      .prepare<ActionRow>('SELECT * FROM boss_agent_workflow_compensation_actions WHERE plan_id=? ORDER BY plan_seq DESC')
      .all(planId)
      .map(toAction)
  }

  /** 计划内是否仍有在途动作（人工决议前置：无在途才允许放弃补偿）。 */
  hasInflightTx(tx: TxLike, planId: string): boolean {
    const row = tx
      .prepare<{ c: number }>(
        `SELECT COUNT(*) AS c FROM boss_agent_workflow_compensation_actions
          WHERE plan_id=? AND state='dispatched'`,
      )
      .get(planId)
    return (row?.c ?? 0) > 0
  }

  // ── 动作认领/状态 CAS（执行器，提交 2）──────────────────────────────

  getAction(actionId: string): CompensationAction | null {
    const row = this.storage
      .prepare<ActionRow>('SELECT * FROM boss_agent_workflow_compensation_actions WHERE action_id=?')
      .get(actionId)
    return row ? toAction(row) : null
  }

  /** 可派发（ready）的动作：同计划内更大 plan_seq 全部 revoked 才可派发（严格逆序）。 */
  listDispatchable(now: Date = new Date()): CompensationAction[] {
    void now
    return this.storage
      .prepare<ActionRow>(
        `SELECT a.* FROM boss_agent_workflow_compensation_actions a
          WHERE a.state='ready'
            AND NOT EXISTS (
              SELECT 1 FROM boss_agent_workflow_compensation_actions p
                WHERE p.plan_id=a.plan_id AND p.plan_seq > a.plan_seq
                  AND p.state <> 'revoked'
            )
          ORDER BY a.plan_seq DESC`,
      )
      .all()
      .map(toAction)
  }

  /** 失败无副作用、未超重试上限的动作（供有界重试）。 */
  listRetryable(maxAttempts: number): CompensationAction[] {
    return this.storage
      .prepare<ActionRow>(
        `SELECT * FROM boss_agent_workflow_compensation_actions
          WHERE state='failed_no_side_effect' AND attempt_count < ?
          ORDER BY plan_seq DESC`,
      )
      .all(maxAttempts)
      .map(toAction)
  }

  /**
   * 原子认领 ready/failed_no_side_effect(自持) → running 租约（动作级 fencing token）。
   * 仅当前 ready、或本 owner 自持且在租约内时成功；返回 null=未抢到。
   */
  claimAction(actionId: string, owner: string, leaseMs: number, now: Date = new Date()): CompensationAction | null {
    const token = newActionToken()
    const ts = now.toISOString()
    const until = now.getTime() + leaseMs
    return this.storage.transaction((tx) => {
      const changed = tx
        .prepare(
          `UPDATE boss_agent_workflow_compensation_actions
              SET dispatch_lease_owner=?, dispatch_lease_token=?, lease_until=?, updated_at=?
            WHERE action_id=?
              AND (state='ready'
                   OR (state='failed_no_side_effect'
                       AND dispatch_lease_owner=? AND lease_until > ?))`,
        )
        .run(owner, token, until, ts, actionId, owner, now.getTime())
      if (changed.changes !== 1) return null
      const row = tx.prepare<ActionRow>('SELECT * FROM boss_agent_workflow_compensation_actions WHERE action_id=?').get(actionId)
      return row ? toAction(row) : null
    })
  }

  /** 认领失败（未派发出补偿 attempt）：动作回 ready，清租约。 */
  releaseClaimTx(tx: TxLike, actionId: string, now: Date): void {
    tx.prepare(
      `UPDATE boss_agent_workflow_compensation_actions
          SET state='ready', dispatch_lease_owner=NULL, dispatch_lease_token=NULL, lease_until=NULL, updated_at=?
        WHERE action_id=? AND dispatch_lease_token IS NOT NULL AND state NOT IN ('revoked','skipped')`,
    ).run(now.toISOString(), actionId)
  }

  /** 派发后把动作置 dispatched（与补偿 attempt 派发同事务）。 */
  markDispatchedTx(tx: TxLike, actionId: string, now: Date): void {
    tx.prepare(
      `UPDATE boss_agent_workflow_compensation_actions
          SET state='dispatched', updated_at=?
        WHERE action_id=?`,
    ).run(now.toISOString(), actionId)
  }

  /** 外呼后合并写：动作终态 + attempt_count + 回执。仅接受持令牌的 dispatched 动作。 */
  settleTx(
    tx: TxLike,
    input: {
      actionId: string
      leaseToken: string
      state: Extract<CompensationActionState, 'revoked' | 'failed_no_side_effect' | 'uncertain'>
      externalRef?: string | null
      failureCode?: string | null
      incrementAttempt?: boolean
    },
    now: Date,
  ): { outcome: 'written' | 'superseded'; currentState: string } {
    const ts = now.toISOString()
    const changed = tx
      .prepare(
        `UPDATE boss_agent_workflow_compensation_actions
            SET state=?,
                external_ref=COALESCE(?,external_ref),
                failure_code=?,
                attempt_count=attempt_count + ?,
                updated_at=?
          WHERE action_id=? AND state='dispatched' AND dispatch_lease_token=?`,
      )
      .run(
        input.state,
        input.externalRef ?? null,
        input.failureCode ?? null,
        input.incrementAttempt ? 1 : 0,
        ts,
        input.actionId,
        input.leaseToken,
      )
    if (changed.changes === 1) return { outcome: 'written', currentState: input.state }
    const cur = tx
      .prepare<{ state: string }>('SELECT state FROM boss_agent_workflow_compensation_actions WHERE action_id=?')
      .get(input.actionId)
    return { outcome: 'superseded', currentState: cur?.state ?? 'missing' }
  }

  /** 恢复器（无动作令牌）：dispatched 动作按只读回查结论落终态。 */
  settleFromRecoveryTx(
    tx: TxLike,
    input: {
      actionId: string
      state: Extract<CompensationActionState, 'revoked' | 'failed_no_side_effect'>
      externalRef?: string | null
      failureCode?: string | null
      incrementAttempt?: boolean
    },
    now: Date,
  ): { outcome: 'written' | 'superseded'; currentState: string } {
    const changed = tx
      .prepare(
        `UPDATE boss_agent_workflow_compensation_actions
            SET state=?, external_ref=COALESCE(?,external_ref), failure_code=COALESCE(?,failure_code),
                attempt_count=attempt_count + ?, updated_at=?
          WHERE action_id=? AND state='dispatched'`,
      )
      .run(
        input.state,
        input.externalRef ?? null,
        input.failureCode ?? null,
        input.incrementAttempt ? 1 : 0,
        now.toISOString(),
        input.actionId,
      )
    if (changed.changes === 1) return { outcome: 'written', currentState: input.state }
    const cur = tx
      .prepare<{ state: string }>('SELECT state FROM boss_agent_workflow_compensation_actions WHERE action_id=?')
      .get(input.actionId)
    return { outcome: 'superseded', currentState: cur?.state ?? 'missing' }
  }

  /** 重试器：无副作用失败且未超限 → ready（CAS；不动 attempt 证据）。 */
  rearmForRetryTx(tx: TxLike, actionId: string, maxAttempts: number, now: Date): boolean {
    const changed = tx
      .prepare(
        `UPDATE boss_agent_workflow_compensation_actions
            SET state='ready', dispatch_lease_owner=NULL, dispatch_lease_token=NULL, lease_until=NULL,
                blocked_reason=NULL, updated_at=?
          WHERE action_id=? AND state='failed_no_side_effect' AND attempt_count < ?`,
      )
      .run(now.toISOString(), actionId, maxAttempts)
    return changed.changes === 1
  }

  /**
   * 派发门禁（H3-2 §6.3/§6.5，评审问题 4/5）：把尚未执行的 ready/awaiting 动作
   * 因结构性原因置 blocked。仅动未派发过的动作——已 dispatched/终态的动作一律不碰
   * （0 行返回 false），避免门禁误改在途结论。
   */
  blockActionTx(
    tx: TxLike,
    actionId: string,
    reason: CompensationBlockedReason,
    now: Date,
  ): boolean {
    const changed = tx
      .prepare(
        `UPDATE boss_agent_workflow_compensation_actions
            SET state='blocked', blocked_reason=?,
                dispatch_lease_owner=NULL, dispatch_lease_token=NULL, lease_until=NULL, updated_at=?
          WHERE action_id=? AND state IN ('planned','awaiting_confirmation','ready','failed_no_side_effect')`,
      )
      .run(reason, now.toISOString(), actionId)
    return changed.changes === 1
  }

  /** 重试耗尽 → blocked(exhausted)。 */
  markExhaustedTx(tx: TxLike, actionId: string, now: Date): void {
    tx.prepare(
      `UPDATE boss_agent_workflow_compensation_actions
          SET state='blocked', blocked_reason='exhausted',
              dispatch_lease_owner=NULL, dispatch_lease_token=NULL, lease_until=NULL, updated_at=?
        WHERE action_id=? AND state='failed_no_side_effect'`,
    ).run(now.toISOString(), actionId)
  }

  /** 恢复器（无动作令牌）：dispatched 动作回查未知 → uncertain（保持动作态，不开自动重试）。 */
  markUncertainFromRecoveryTx(tx: TxLike, actionId: string, now: Date): boolean {
    const changed = tx
      .prepare(
        `UPDATE boss_agent_workflow_compensation_actions
            SET state='uncertain', updated_at=?
          WHERE action_id=? AND state='dispatched'`,
      )
      .run(now.toISOString(), actionId)
    return changed.changes === 1
  }

  /** 人工决议/恢复：uncertain → 目标态（必须带证据，由调用方保证）。 */
  resolveFromUncertainTx(
    tx: TxLike,
    actionId: string,
    target: 'revoked' | 'failed_no_side_effect' | 'blocked',
    reason: CompensationBlockedReason | null,
    now: Date,
  ): boolean {
    const changed = tx
      .prepare(
        `UPDATE boss_agent_workflow_compensation_actions
            SET state=?, blocked_reason=?, updated_at=?
          WHERE action_id=? AND state='uncertain'`,
      )
      .run(target, reason, now.toISOString(), actionId)
    return changed.changes === 1
  }

  /** 计划级 dismiss：全部动作 → skipped（人工显式不撤销的唯一出口）。 */
  skipAllTx(tx: TxLike, planId: string, now: Date): number {
    const r = tx
      .prepare(
        `UPDATE boss_agent_workflow_compensation_actions
            SET state='skipped', dispatch_lease_owner=NULL, dispatch_lease_token=NULL, lease_until=NULL,
                updated_at=?
          WHERE plan_id=? AND state NOT IN ('revoked','skipped')`,
      )
      .run(now.toISOString(), planId)
    return r.changes
  }

  /** 人工确认：仅把"有有效绑定的 awaiting_confirmation"动作 CAS→ready；blocked 不动。 */
  confirmReadyTx(tx: TxLike, planId: string, now: Date): { ready: number; stillBlocked: number } {
    const ready = tx
      .prepare(
        `UPDATE boss_agent_workflow_compensation_actions
            SET state='ready', updated_at=?
          WHERE plan_id=? AND state='awaiting_confirmation'`,
      )
      .run(now.toISOString(), planId).changes
    const stillBlocked = tx
      .prepare<{ c: number }>(
        `SELECT COUNT(*) AS c FROM boss_agent_workflow_compensation_actions
          WHERE plan_id=? AND state='blocked'`,
      )
      .get(planId)!.c
    return { ready, stillBlocked }
  }

  confirmPlanTx(tx: TxLike, planId: string, confirmer: string, now: Date): boolean {
    const r = tx
      .prepare(
        `UPDATE boss_agent_workflow_compensation_plans
            SET confirmed_by=?, confirmed_at=?, updated_at=?
          WHERE plan_id=? AND confirmed_by IS NULL`,
      )
      .run(confirmer, now.toISOString(), now.toISOString(), planId)
    return r.changes === 1
  }

  /**
   * 人工确认的**单动作** CAS（H3-2 §6.4 / 评审问题 5）：只把
   * awaiting_confirmation → ready。调用方逐个动作判定绑定注册表，
   * 无绑定的动作走 blockActionTx(missing-binding)，绝不因确认放行。
   */
  confirmActionReadyTx(tx: TxLike, actionId: string, now: Date): boolean {
    const changed = tx
      .prepare(
        `UPDATE boss_agent_workflow_compensation_actions
            SET state='ready', updated_at=?
          WHERE action_id=? AND state='awaiting_confirmation'`,
      )
      .run(now.toISOString(), actionId)
    return changed.changes === 1
  }

  /**
   * 计划级 dismiss 的单动作迁移（§4.5-2 步骤 6）：uncertain/blocked → skipped。
   * 只接受这两个"不会再自动执行"的状态——ready/awaiting/dispatched/
   * failed_no_side_effect 仍有执行或自动重试路径，必须由调用方先拒绝。
   * 来自 blocked 的动作保留 blocked_reason='manual'（人工决议留痕）。
   */
  skipActionTx(tx: TxLike, actionId: string, now: Date): boolean {
    const changed = tx
      .prepare(
        `UPDATE boss_agent_workflow_compensation_actions
            SET state='skipped',
                blocked_reason=CASE WHEN state='blocked' THEN 'manual' ELSE blocked_reason END,
                dispatch_lease_owner=NULL, dispatch_lease_token=NULL, lease_until=NULL, updated_at=?
          WHERE action_id=? AND state IN ('uncertain','blocked')`,
      )
      .run(now.toISOString(), actionId)
    return changed.changes === 1
  }

  /** 重算并写回计划派生状态。 */
  refreshPlanStatusTx(tx: TxLike, planId: string, now: Date): CompensationPlanStatus {
    const rows = tx
      .prepare<{ state: CompensationActionState }>(
        'SELECT state FROM boss_agent_workflow_compensation_actions WHERE plan_id=?',
      )
      .all(planId)
    const status = derivePlanStatus(rows.map((r) => r.state))
    tx.prepare('UPDATE boss_agent_workflow_compensation_plans SET status=?, updated_at=? WHERE plan_id=?')
      .run(status, now.toISOString(), planId)
    return status
  }
}

let actionTokenCounter = 0
function newActionToken(): string {
  actionTokenCounter = (actionTokenCounter + 1) % 1_000_000
  return `${randomUUID()}-${actionTokenCounter}`
}

type TxLike = Tx

export function derivePlanStatus(states: CompensationActionState[]): CompensationPlanStatus {
  if (states.length === 0) return 'awaiting_confirmation'
  if (states.every((s) => s === 'revoked' || s === 'skipped')) return 'revoked'
  if (states.some((s) => s === 'blocked' || s === 'uncertain')) return 'blocked'
  if (states.some((s) => ['ready', 'dispatched', 'failed_no_side_effect', 'compensating'].includes(s))) {
    return 'compensating'
  }
  return 'awaiting_confirmation'
}

/** §4.2 合格副作用判定：成功+有 ref+声明逆向+尚无对应动作。 */
export function compensationCandidates(
  workflow: WorkflowInstance,
  steps: StepInstance[],
  latestAttempts: Map<string, CallAttempt | null>,
  existingActionCallIds: Set<string>,
): CompensationCandidate[] {
  void workflow
  const out: CompensationCandidate[] = []
  for (const step of steps) {
    if (!step.compensation) continue
    if (step.stepType !== 'domain-tool') continue
    const attempt = latestAttempts.get(step.stepId)
    if (!attempt) continue
    if (attempt.dispatchState !== 'confirmed_succeeded') continue
    if (!attempt.externalRef) continue
    if (existingActionCallIds.has(attempt.callId)) continue
    out.push({ step, attempt })
  }
  return out
}

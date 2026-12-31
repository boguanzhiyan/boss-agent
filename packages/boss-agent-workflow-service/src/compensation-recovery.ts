import type { BossAgentStorage } from '@boss-agent/storage'
import type { OutcomeLookup, LookupResult } from '@boss-agent/workflow'
import {
  CompensationRepository,
  CompensationAttemptRepository,
  WorkflowRepository,
  ReconciliationRepository,
  EVIDENCE_FAILURE_CODES,
  type CompensationAction,
} from '@boss-agent/workflow'
import { compensationCombo, type CompensationCombo } from './compensation-combo.js'

/**
 * 补偿恢复（H3-2 §7）。与正向 WorkflowRecoveryService 同构，但作用于
 * 补偿动作/补偿尝试表，**只读回查、绝不发起撤销 HTTP**：
 *
 *  - dispatched 补偿尝试 → 经 CompensatableOutcomeLookup 回查：
 *      confirmed_succeeded  → 动作 revoked（成功收敛）
 *      found-failed-no-side-effect → failed_no_side_effect（交有界重试）
 *      not-found-safe       → failed_no_side_effect
 *      unknown              → 动作 uncertain + 对账（lookup=null 生产的必然归宿）
 *  - 动作认领后、派发前崩溃：租约过期且无在途补偿尝试 → ready（孤儿回收）。
 */
export class CompensationRecoveryService {
  private readonly plans: CompensationRepository
  private readonly attempts: CompensationAttemptRepository
  private readonly workflows: WorkflowRepository
  private readonly reconciliations: ReconciliationRepository

  constructor(
    private readonly storage: BossAgentStorage,
    private readonly lookup: { lookup(query: Parameters<OutcomeLookup['lookup']>[0]): Promise<LookupResult> } | null,
    deps: {
      plans?: CompensationRepository
      attempts?: CompensationAttemptRepository
      workflows?: WorkflowRepository
      reconciliations?: ReconciliationRepository
      externalSystem?: string
      owner?: string
      dueInMs?: number
    } = {},
  ) {
    this.plans = deps.plans ?? new CompensationRepository(storage)
    this.attempts = deps.attempts ?? new CompensationAttemptRepository(storage)
    this.workflows = deps.workflows ?? new WorkflowRepository(storage)
    this.reconciliations = deps.reconciliations ?? new ReconciliationRepository(storage)
    this.externalSystem = deps.externalSystem ?? 'compensation'
    this.owner = deps.owner ?? 'compensation-recovery'
    this.dueInMs = deps.dueInMs ?? 24 * 60 * 60 * 1000
  }

  private externalSystem: string
  private owner: string
  private dueInMs: number

  /** 全量恢复（启动 recoverGlobal 补偿段调用）。 */
  async recoverAll(now: Date = new Date(), onlyActionIds?: string[]): Promise<CompensationRecoveryReport> {
    this.resetOrphanedActions(now)
    const recoverable = this.attempts.listRecoverable()
    const scoped = onlyActionIds
      ? recoverable.filter((a) => onlyActionIds.includes(a.actionId))
      : recoverable
    const report = this.emptyReport()
    for (const attempt of scoped) {
      // 读归属动作（仅处理仍在途的）
      const actionIds = this.storage
        .prepare<{ action_id: string }>(
          'SELECT action_id FROM boss_agent_workflow_compensation_actions WHERE action_id=(SELECT action_id FROM boss_agent_workflow_compensation_attempts WHERE attempt_id=?) AND state=?',
        )
        .all(attempt.attemptId, 'dispatched')
      if (actionIds.length === 0) {
        report.skippedTerminal++
        continue
      }
      const actionId = actionIds[0]!.action_id
      // eslint-disable-next-line no-await-in-loop
      await this.recoverOne(actionId, attempt, report, now)
    }
    return report
  }

  private async recoverOne(
    actionId: string,
    attempt: { attemptId: string; callId: string },
    report: CompensationRecoveryReport,
    now: Date,
  ): Promise<void> {
    let result: LookupResult
    const action = this.plans.getAction(actionId)
    if (!action) {
      report.skippedTerminal++
      return
    }
    if (!this.lookup) {
      result = { kind: 'unknown', reason: 'no-compensation-lookup' }
    } else {
      try {
        // eslint-disable-next-line no-await-in-loop
        result = await this.lookup.lookup({
          externalSystem: this.externalSystem,
          // C-1（H3-3 §4.4，2026-10-22 批复修复）：恢复查询必须携带动作的
          // 真实服务端去重键（comp: 前缀），而非 actionId——真实 lookup
          // 按 idempotencyKey 回查时才能命中外部系统事实。lookup=null 时
          // 本分支不执行，H3-2 冻结行为不变。
          idempotencyKey: action.idempotencyKey,
          callId: attempt.callId,
          externalRef: null,
          // H3-3：外部系统按租户隔离，恢复查询携带工作流租户（实现可忽略）
          tenant: this.workflows.getWorkflow(action.workflowId)?.tenant,
        })
      } catch (error) {
        result = { kind: 'unknown', reason: error instanceof Error ? error.message.slice(0, 200) : 'lookup-threw' }
      }
    }

    this.storage.transaction((tx) => {
      const verdict = this.terminalVerdictOf(result)
      const evidenceWrite = this.attempts.markEvidenceAsRecoveryTx(
        tx,
        {
          attemptId: attempt.attemptId,
          evidence:
            verdict.success !== undefined
              ? { state: 'confirmed_succeeded', externalRef: verdict.success }
              : verdict.failure
                ? { state: 'confirmed_failed', kind: verdict.failure }
                : { state: 'uncertain', reason: verdict.unknownReason ?? 'unknown' },
        },
        now,
      )
      if (evidenceWrite.outcome !== 'written') {
        report.skippedTerminal++
        return
      }

      if (verdict.success !== undefined) {
        this.plans.settleFromRecoveryTx(
          tx,
          { actionId, state: 'revoked', externalRef: verdict.success, incrementAttempt: true },
          now,
        )
        report.revoked.push(actionId)
      } else if (verdict.failure) {
        const exhausted = action.attemptCount + 1 >= 3
        this.plans.settleFromRecoveryTx(
          tx,
          {
            actionId,
            state: 'failed_no_side_effect',
            failureCode:
              verdict.failure === 'found-failed-no-side-effect'
                ? EVIDENCE_FAILURE_CODES.compensationRecoveryFoundFailed
                : EVIDENCE_FAILURE_CODES.compensationRecoveryNotFoundSafe,
            incrementAttempt: true,
          },
          now,
        )
        if (exhausted) this.plans.markExhaustedTx(tx, actionId, now)
        report.failedRetryable.push(actionId)
      } else {
        this.plans.markUncertainFromRecoveryTx(tx, actionId, now)
        this.reconciliations.openWithFlagTx(tx, {
          workflowId: action.workflowId,
          stepId: action.stepId,
          attemptCallId: attempt.callId,
          externalSystem: `${this.externalSystem}:${action.reverseTool}`,
          externalRef: action.originalExternalRef,
          owner: this.owner,
          dueAt: Date.now() + this.dueInMs,
        }, now)
        report.uncertain.push(actionId)
        // 组合分类与审计对账器同一判定（§7）：恢复后该动作的缺口出口由它决定
        report.blockedCombo.push({ actionId, combo: compensationCombo(this.storage, actionId) })
      }
      this.plans.refreshPlanStatusTx(tx, action.planId, now)
      this.workflows.recomputeStatusTx(tx, action.workflowId, now)
    })
  }

  /** 认领后、补偿 attempt 派发前崩溃：租约过期且无在途尝试 → 回 ready。 */
  private resetOrphanedActions(now: Date): void {
    const expired = this.storage
      .prepare<{ action_id: string; plan_id: string; workflow_id: string }>(
        `SELECT action_id, plan_id, workflow_id FROM boss_agent_workflow_compensation_actions
          WHERE state='failed_no_side_effect' OR (state <> 'ready' AND lease_until IS NOT NULL AND lease_until < ?)`,
      )
      .all(now.getTime())
    for (const row of expired) {
      const action = this.plans.getAction(row.action_id)
      if (!action) continue
      const inflight = this.attempts.listByAction(row.action_id).some((a) =>
        ['dispatched', 'uncertain'].includes(a.dispatchState),
      )
      if (inflight) continue
      this.storage.transaction((tx) => {
        // 仅回收"未产生终态尝试"的孤儿：成功/已 revoked 不动
        const hasTerminal = this.attempts.listByAction(row.action_id).some((a) =>
          ['confirmed_succeeded', 'confirmed_failed'].includes(a.dispatchState),
        )
        if (hasTerminal) return
        tx.prepare(
          `UPDATE boss_agent_workflow_compensation_actions
              SET state='ready', dispatch_lease_owner=NULL, dispatch_lease_token=NULL, lease_until=NULL,
                  blocked_reason=NULL, updated_at=?
            WHERE action_id=? AND state NOT IN ('revoked','skipped','uncertain','blocked')`,
        ).run(now.toISOString(), row.action_id)
        this.plans.refreshPlanStatusTx(tx, row.plan_id, now)
        this.workflows.recomputeStatusTx(tx, row.workflow_id, now)
      })
    }
  }

  private terminalVerdictOf(l: LookupResult): {
    success?: string | null
    failure?: 'found-failed-no-side-effect' | 'not-found-safe'
    unknownReason?: string
  } {
    if (l.kind === 'found-success') return { success: l.externalRef }
    if (l.kind === 'found-failed-no-side-effect') return { failure: 'found-failed-no-side-effect' }
    if (l.kind === 'not-found-safe') return { failure: 'not-found-safe' }
    return { unknownReason: l.reason }
  }

  private emptyReport(): CompensationRecoveryReport {
    return { revoked: [], failedRetryable: [], uncertain: [], blockedCombo: [], skippedTerminal: 0 }
  }
}

export interface CompensationRecoveryReport {
  revoked: string[]
  failedRetryable: string[]
  uncertain: string[]
  /** 转 uncertain 的动作 × 对账组合分类（与审计对账器同一判定）。 */
  blockedCombo: Array<{ actionId: string; combo: CompensationCombo }>
  skippedTerminal: number
}

export type { CompensationAction }

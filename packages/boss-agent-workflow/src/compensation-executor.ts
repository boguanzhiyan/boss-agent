import type { BossAgentStorage } from '@boss-agent/storage'
import type { Tx } from '@boss-agent/audit'
import { EVIDENCE_FAILURE_CODES } from './retry-safety.js'
import type { CompensationAction } from './compensation-repository.js'
import { CompensationRepository } from './compensation-repository.js'
import { CompensationAttemptRepository } from './compensation-attempt-repository.js'
import { ReconciliationRepository } from './reconciliation-repository.js'
import { WorkflowRepository } from './workflow-repository.js'
import type { CompensationCaller } from './compensation-caller.js'
import type { ExternalOutcome } from './step-executor.js'

/**
 * 补偿执行器（H3-2 §6.2）。严格镜像正向 StepExecutor 的合并事务形状：
 *
 *  1) 动作认领（claimAction，动作级 fencing token）；
 *  2) 创建补偿 attempt（not_dispatched→dispatched CAS，在途保护）；
 *  3) 本地门禁（动作状态/owner/token/未过期）；
 *  4) HTTP await，**不持事务/锁**；
 *  5) await 后唯一合并事务：补偿证据 origin CAS（状态+令牌同一条 UPDATE，
 *     只接受 dispatched）→ 动作 revoked/failed_no_side_effect/uncertain +
 *     计划与实例重算（各恰好一次）。
 *
 * CAS 0 行 = compensationEvidenceSuperseded：迟到结果不覆盖接管态，
 * 零状态/计划写，独立信号贯穿调度器。
 */

const DEFAULT_LEASE_MS = 60_000
const DEFAULT_DUE_MS = 24 * 60 * 60 * 1000

export interface CompensationExecuteOptions {
  now?: Date
}

export type CompensationOutcome = 'revoked' | 'failed_no_side_effect' | 'uncertain'

export interface CompensationExecuteResult {
  /** 是否实际发起了补偿外呼（false=门禁失败，未派发出补偿 attempt）。 */
  attempted: boolean
  gateDenied?: string
  /** 补偿尝试；门禁通过即存在。 */
  attempt?: { attemptId: string; callId: string; attemptNo: number }
  action?: Pick<CompensationAction, 'actionId' | 'state' | 'planId'>
  /** 迟到补偿结果被接管围栏拦截（§6.2-5）。 */
  compensationEvidenceSuperseded?: {
    actionId: string
    callId: string
    targetState: string
    currentState: string
  }
  outcome?: CompensationOutcome
}

export class CompensationExecutor {
  constructor(
    private readonly storage: BossAgentStorage,
    private readonly caller: CompensationCaller,
    private readonly deps: {
      plans?: CompensationRepository
      attempts?: CompensationAttemptRepository
      reconciliations?: ReconciliationRepository
      /** 必须提供事务内重算（recomputeStatusTx）；settle 已在事务中，不能开嵌套事务。 */
      workflows?: Pick<WorkflowRepository, 'recomputeStatusTx'>
      externalSystem?: string
      reconcileDueInMs?: number
      leaseMs?: number
    } = {},
  ) {}

  private get plans(): CompensationRepository {
    return this.deps.plans ?? (this._plans ??= new CompensationRepository(this.storage))
  }
  private _plans?: CompensationRepository
  private get attempts(): CompensationAttemptRepository {
    return this.deps.attempts ?? (this._attempts ??= new CompensationAttemptRepository(this.storage))
  }
  private _attempts?: CompensationAttemptRepository
  private get reconciliations(): ReconciliationRepository {
    return this.deps.reconciliations ?? (this._recon ??= new ReconciliationRepository(this.storage))
  }
  private _recon?: ReconciliationRepository
  private get leaseMs(): number {
    return this.deps.leaseMs ?? DEFAULT_LEASE_MS
  }
  private get dueInMs(): number {
    return this.deps.reconcileDueInMs ?? DEFAULT_DUE_MS
  }
  private get externalSystem(): string {
    return this.deps.externalSystem ?? 'compensation'
  }

  async execute(actionId: string, owner: string, options: CompensationExecuteOptions = {}): Promise<CompensationExecuteResult> {
    const now = options.now ?? new Date()

    // 1. 动作认领
    const claimed = this.plans.claimAction(actionId, owner, this.leaseMs, now)
    if (!claimed) return { attempted: false, gateDenied: 'claim-failed' }

    // 2. 创建补偿 attempt（在途保护），并把动作置 dispatched（同事务）
    const attempt = this.storage.transaction((tx) => {
      const a = this.attempts.createAndDispatchTx(
        tx,
        { actionId, leaseToken: claimed.dispatchLeaseToken! },
        now,
      )
      if (a) this.plans.markDispatchedTx(tx, actionId, now)
      return a
    })
    if (!attempt) {
      this.releaseClaim(claimed.actionId, now)
      return { attempted: false, gateDenied: 'dispatch-already-exists' }
    }

    // 3. 本地派发门禁
    if (!this.assertGate(claimed, now)) {
      this.releaseClaim(claimed.actionId, now)
      return {
        attempted: false,
        gateDenied: 'gate-invalid',
        attempt: { attemptId: attempt.attemptId, callId: attempt.callId, attemptNo: attempt.attemptNo },
      }
    }

    // 4. 外呼（不持事务/锁）
    const args = parseArgs(claimed.argumentsJson)
    const outcome = await this.caller.compensate({
      workflowId: claimed.workflowId,
      stepId: claimed.stepId,
      actionId: claimed.actionId,
      originalCallId: claimed.originalAttemptCallId,
      originalExternalRef: claimed.originalExternalRef,
      reverseTool: claimed.reverseTool,
      arguments: args,
      callId: attempt.callId,
      idempotencyKey: claimed.idempotencyKey,
    })

    // 5. 唯一合并事务
    const target: CompensationOutcome =
      outcome.effect === 'succeeded'
        ? 'revoked'
        : outcome.effect === 'failed-no-side-effect'
          ? 'failed_no_side_effect'
          : 'uncertain'

    const evidence =
      target === 'revoked'
        ? ({ state: 'confirmed_succeeded' as const, resultRef: null })
        : target === 'failed_no_side_effect'
          ? ({ state: 'confirmed_failed' as const, failureCode: EVIDENCE_FAILURE_CODES.compensationExecutorFailed(outcome.failureCode) })
          : ({ state: 'uncertain' as const, reason: outcome.failureCode ?? 'compensation-uncertain' })

    return this.settle(claimed, attempt, target, evidence, outcome, now)
  }

  private settle(
    action: CompensationAction,
    attempt: { attemptId: string; callId: string; attemptNo: number },
    target: CompensationOutcome,
    evidence:
      | { state: 'confirmed_succeeded'; resultRef: null }
      | { state: 'confirmed_failed'; failureCode: string }
      | { state: 'uncertain'; reason: string },
    outcome: ExternalOutcome,
    now: Date,
  ): CompensationExecuteResult {
    let superseded: CompensationExecuteResult['compensationEvidenceSuperseded'] | undefined
    let settledTarget: CompensationOutcome | undefined
    this.storage.transaction((tx) => {
      const ev = this.attempts.markEvidenceAsExecutorTx(
        tx,
        { attemptId: attempt.attemptId, leaseToken: action.dispatchLeaseToken!, evidence },
        outcome.externalRef ?? null,
        now,
      )
      if (ev.outcome === 'superseded') {
        superseded = { actionId: action.actionId, callId: attempt.callId, targetState: target, currentState: ev.currentState }
        return
      }
      const s = this.plans.settleTx(
        tx,
        {
          actionId: action.actionId,
          leaseToken: action.dispatchLeaseToken!,
          state: target,
          externalRef: outcome.externalRef ?? null,
          failureCode: evidence.state === 'confirmed_failed' ? evidence.failureCode : null,
          incrementAttempt: true,
        },
        now,
      )
      if (s.outcome === 'superseded') {
        superseded = { actionId: action.actionId, callId: attempt.callId, targetState: target, currentState: s.currentState }
        return
      }
      settledTarget = target
      // uncertain：同事务开补偿对账责任（交人工所有权）
      if (target === 'uncertain') {
        this.reconciliations.openWithFlagTx(tx, {
          workflowId: action.workflowId,
          stepId: action.stepId,
          attemptCallId: attempt.callId,
          externalSystem: `${this.externalSystem}:${action.reverseTool}`,
          externalRef: action.originalExternalRef,
          owner: 'system',
          dueAt: Date.now() + this.dueInMs,
        }, now)
      }
      this.plans.refreshPlanStatusTx(tx, action.planId, now)
      this.deps.workflows?.recomputeStatusTx(tx, action.workflowId, now)
    })

    if (superseded) {
      return { attempted: true, attempt, compensationEvidenceSuperseded: superseded }
    }
    return {
      attempted: true,
      attempt,
      action: { actionId: action.actionId, state: target, planId: action.planId },
      outcome: settledTarget,
    }
  }

  private assertGate(action: CompensationAction, now: Date): boolean {
    if (action.leaseUntil !== null && action.leaseUntil <= now.getTime()) return false
    if (['revoked', 'skipped'].includes(action.state)) return false
    return true
  }

  private releaseClaim(actionId: string, now: Date): void {
    this.storage.transaction((tx: Tx) => this.plans.releaseClaimTx(tx, actionId, now))
  }
}

function parseArgs(json: string | null): Record<string, unknown> | null {
  if (!json) return null
  try {
    const v = JSON.parse(json) as unknown
    return v && typeof v === 'object' ? (v as Record<string, unknown>) : null
  } catch {
    return null
  }
}

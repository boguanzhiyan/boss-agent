/**
 * 人工处置操作（阶段 2，契约见 docs/specs/workflow-stage2-runtime-and-manual-ops.md）。
 *
 * 四类操作：retry-step / skip-step / resolve-reconciliation / acknowledge-gap。
 * H3-1 §3.3/§3.4 追加旧库修复链（仅调试/运维 API 暴露，权限仍为 workflow:resolve）：
 * dismiss-reconciliation / reopen-legacy / reopen-resolved / replay-resolved。
 * H3-2 §6.4 追加补偿人工操作（新权限 workflow:compensate 仅用于确认/重试/计划决议；
 * 补偿对账决议沿用 workflow:resolve）：confirm-compensation-plan /
 * retry-compensation-action / resolve-compensation-reconciliation /
 * dismiss-compensation-plan。人工入口一律不直接外呼，只做 CAS 到 ready。
 * 统一结构（每类操作都在本文件注明的小节）：
 *   1. 权限现判（操作者 permissions 必须含对应 workflow:* 权限）；
 *   2. 状态契约检查（合法前置状态，拒绝表见契约）；
 *   3. CAS 状态迁移（复用引擎公开方法，与调度器/Worker 天然互斥）；
 *   4. 审计 fail-closed：C 类人工操作事件写入失败 → 整个操作回滚并抛
 *      wf-manual-operation-failed。人工操作不是引擎事实，不能事后重建，
 *      所以"先迁移后补审计"不成立——审计写失败必须让迁移也不生效。
 *
 * 边界：不引入任何新的引擎状态或迁移通道；只组合既有公开方法
 * （retryFailedStep / settleReadyForRetry / skipStep / origin 化 markEvidence*Tx /
 * convergeBlockedSucceededTx / resolveTx / acknowledgeGap）。H3-1 起 resolve
 * 改为证据+对账+步骤+审计的单宿主事务（§3.2），引擎新增 Tx 变体在 boss-agent-workflow 内。
 */
import type { CallerContext } from '@boss-agent/contracts'
import { BOSS_AGENT_ACTION } from '@boss-agent/contracts'
import type { BossAgentStorage } from '@boss-agent/storage'
import {
  AttemptRepository,
  COMPENSATION_MAX_ATTEMPTS,
  CompensationAttemptRepository,
  CompensationRepository,
  ReconciliationRepository,
  WorkflowRepository,
  retrySafetyOf,
} from '@boss-agent/workflow'
import type {
  CallAttempt,
  CompensationAction,
  CompensationActionState,
  CompensationPlan,
  Resolution,
} from '@boss-agent/workflow'
import { WorkflowAuditRepository } from './workflow-audit-repository.js'
import { DerivationFailureRepository } from './derivation-failure.js'
import { openCompensationUnboundGap } from './compensation-gaps.js'
import { CompensationPlanService } from './compensation-plan-service.js'
import { WorkflowServiceError } from './errors.js'
import type { IntentRepository } from './intent-repository.js'
import type { IntentRow } from './types.js'

export interface ManualStepOperationResult {
  intentId: string
  stepId: string
  seq: number
  /** 迁移后的步骤状态。 */
  status: string
  /** 事件键（审计写入成功才返回）。 */
  eventKey: string
}

/** H3-1 §3.3 dismiss 结果（对账已解除；attempt 证据字节不变）。 */
export interface DismissReconciliationResult {
  intentId: string
  reconciliationId: string
  resolution: Resolution
  stepStatus: string
  eventKey: string
}

/** H3-1 §3.4 C1：补开的 open 对账行，操作员随后对它 dismiss。 */
export interface ReopenLegacyResult {
  intentId: string
  seq: number
  reconciliationId: string
  stepId: string
  eventKey: string
}

/** H3-1 §3.4 C2b：resolved 翻案回 open 的结果。 */
export interface ReopenResolvedResult {
  intentId: string
  reconciliationId: string
  eventKey: string
}

/** H3-1 §3.4：按已记录决议 replay（补证据 / 仅收敛）的结果。 */
export interface ReplayResolvedResult {
  intentId: string
  reconciliationId: string
  resolution: Resolution
  variant: 'evidence-backfill' | 'converge-only'
  stepStatus: string
  eventKey: string
}

/** H3-2 §6.4 计划确认结果：区分"已放行外呼"与"仍被结构阻塞"的动作。 */
export interface ConfirmCompensationPlanResult {
  intentId: string
  planId: string
  confirmedBy: string
  /** 本次 CAS 到 ready 的动作数（一次确认只授权一次外呼）。 */
  ready: number
  /** 确认后仍不可执行的动作数（blocked/uncertain/无绑定）。 */
  stillBlocked: number
  /** 因无有效绑定而在确认中被置 blocked(missing-binding) 的动作。 */
  unboundActionIds: string[]
  planStatus: string
  eventKey: string
}

/** H3-2 §6.4 人工重试结果：只到 ready，不外呼。 */
export interface RetryCompensationActiontResult {
  intentId: string
  actionId: string
  state: 'ready'
  planStatus: string
  /** 重试前的 attempt_count（新一次外呼将 +1）。 */
  attemptCount: number
  eventKey: string
}

/** H3-2 §6.4 补偿对账决议结果：动作态由写入的证据决定。 */
export interface ResolveCompensationReconciliationResult {
  intentId: string
  reconciliationId: string
  resolution: Resolution
  actionId: string
  actionState: 'revoked' | 'failed_no_side_effect'
  planStatus: string
  eventKey: string
}

/** H3-2 §4.5-2 步骤 6：计划级"显式不撤销"决议结果。 */
export interface DismissCompensationPlanResult {
  intentId: string
  planId: string
  skippedActions: number
  planStatus: string
  eventKey: string
}

/** legacy 补开责任的默认期限（与全服务 reconcileDueInMs 默认值一致，24h）。 */
const LEGACY_RECONCILE_DUE_IN_MS = 24 * 60 * 60 * 1000

/**
 * 失败来源判定（契约 §2.2）：自身失败才可人工 retry。
 * H3-1 §3.5：confirmed_failed 状态名不编码副作用安全，外呼确认失败必须经
 * retrySafetyOf 白名单（executor-failed:/recovery:/人工显式无副作用码）；
 * compensated/unknown 一律不是"可重试的自身失败"。
 */
function isSelfFailed(
  storage: BossAgentStorage,
  attempts: AttemptRepository,
  stepId: string,
  failureCode: string | null,
): boolean {
  if (failureCode) return true // 本地失败（参数解析/compute/守卫），未外呼，必然自身
  const latest = attempts.listByStep(stepId).at(-1)
  if (latest && retrySafetyOf(latest) === 'no-side-effect') return true // 契约断言无副作用的自身外呼失败
  // 无 attempt 证据但有 deny 决策：授权拒绝也是自身失败
  const deny = storage
    .prepare<{ c: number }>(
      `SELECT COUNT(*) AS c FROM boss_agent_workflow_audit_events
        WHERE step_id=? AND kind='AUTHORIZATION_DECISION' AND deny_code IS NOT NULL`,
    )
    .get(stepId)
  return (deny?.c ?? 0) > 0
}

/**
 * H3-1 §3.5：最新证据不允许普通重试时的 409 消息（compensated/unknown/成功证据）。
 */
function retrySafetyConflictMessage(latest: CallAttempt | undefined): string {
  if (latest?.dispatchState === 'confirmed_succeeded') {
    return '最新证据已确认成功：唯一合法出口是完成收敛（dismiss/replay），禁止重新派发（H3-1 安全底线②）'
  }
  if (latest && retrySafetyOf(latest) === 'compensated') {
    return '原始副作用已发生且已补偿；普通重试被禁止，补偿后重执行决议见 H3-2'
  }
  return '缺少无副作用证据（failure_code 不属白名单或证据未确认失败）；H3-1 保持 blocked/failed，受控证据更正见 H3-2'
}

/** 依赖传播失败判定：有直接依赖处于 failed 且自身无失败证据。 */
function isDependencyFailed(storage: BossAgentStorage, stepId: string): boolean {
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

export class ManualOperations {
  private readonly engineWorkflows: WorkflowRepository
  private readonly attempts: AttemptRepository
  private readonly reconciliations: ReconciliationRepository
  private readonly audit: WorkflowAuditRepository
  private readonly plans: CompensationRepository
  private readonly compensationAttempts: CompensationAttemptRepository
  /**
   * H3-2 §6.5-3：人工入口与 Supervisor/恢复器共用**同一张**逆向绑定注册表。
   * 缺省空集=生产装配（确认不解锁 missing-binding 动作、人工 retry 一律 409）。
   */
  private readonly compensationTools: ReadonlySet<string>

  constructor(
    private readonly storage: BossAgentStorage,
    private readonly intents: IntentRepository,
    compensationTools: ReadonlySet<string> = new Set(),
  ) {
    this.engineWorkflows = new WorkflowRepository(storage)
    this.attempts = new AttemptRepository(storage)
    this.reconciliations = new ReconciliationRepository(storage)
    this.audit = new WorkflowAuditRepository(storage)
    this.plans = new CompensationRepository(storage)
    this.compensationAttempts = new CompensationAttemptRepository(storage)
    this.compensationTools = compensationTools
  }

  // ── 公共前置 ─────────────────────────────────────────────────────────

  /** 权限现判 + 意图可达 + 已物化；返回意图行。 */
  private requireOperation(
    intentId: string,
    caller: CallerContext,
    action: string,
    permission: string,
  ): IntentRow {
    if (!caller.permissions.includes(permission)) {
      throw new WorkflowServiceError('wf-permission-denied', `操作需要权限 ${permission}`)
    }
    const intent = this.intents.getInTenant(intentId, caller.tenant)
    if (!intent) throw new WorkflowServiceError('wf-not-found', 'workflow not found')
    if (!intent.engineWorkflowId || intent.phase !== 'started') {
      throw new WorkflowServiceError('wf-phase-invalid', `manual ${action} requires a started, materialized workflow; got ${intent.phase}`)
    }
    return intent
  }

  /**
   * 补偿人工操作的前置（H3-2 §6.4）。与 requireOperation 的唯一差别是**阶段**：
   * 取消触发的补偿计划在补偿完成前意图保持 `cancel_requested`（§4.5-2 步骤 4），
   * 若沿用"必须 started"会把取消场景的全部人工出口关死（P33 无出口格）。
   * 其余（权限现判、租户隔离、已物化）与正向完全一致，不新增旁路。
   */
  private requireCompensationOperation(
    intentId: string,
    caller: CallerContext,
    action: string,
    permission: string,
  ): IntentRow {
    if (!caller.permissions.includes(permission)) {
      throw new WorkflowServiceError('wf-permission-denied', `操作需要权限 ${permission}`)
    }
    const intent = this.intents.getInTenant(intentId, caller.tenant)
    if (!intent) throw new WorkflowServiceError('wf-not-found', 'workflow not found')
    if (!intent.engineWorkflowId || (intent.phase !== 'started' && intent.phase !== 'cancel_requested')) {
      throw new WorkflowServiceError(
        'wf-phase-invalid',
        `compensation ${action} requires a started/cancel_requested, materialized workflow; got ${intent.phase}`,
      )
    }
    return intent
  }

  /** 按 seq 取步骤；不存在抛 wf-not-found。 */
  private requireStep(workflowId: string, seq: number) {
    const step = this.engineWorkflows.listSteps(workflowId).find((s) => s.seq === seq)
    if (!step) throw new WorkflowServiceError('wf-not-found', `step seq=${seq} not found`)
    return step
  }

  /**
   * C 类人工操作审计 + fail-closed。
   *
   * 迁移与审计不同事务（G7 冻结：引擎迁移方法自带事务，无法并入外层），
   * "先迁移后补审计"在审计写失败时会产生无审计的状态变化（04b 禁止），
   * "迁移后失败即回滚"无逆向引擎方法。因此采用**审计先行**：
   * 先写事件（记录操作者发起与目标状态），成功后才做 CAS 迁移；
   * 迁移并发输掉时事件如实留痕（事件是"人工发起"这个事实，状态未变）。
   * 审计写失败 → 抛 wf-manual-operation-failed，迁移尚未发生，零副作用。
   */
  private appendManualEvent(input: {
    intent: IntentRow
    stepId: string | null
    action: 'retry' | 'skip'
    caller: CallerContext
    message: string
    now: Date
  }): string {
    // 序号按"该步骤该动作"计数，保证同一动作可重复执行（每次一条事件）
    const stepSeqRow = input.stepId
      ? this.storage
          .prepare<{ c: number }>(
            `SELECT COUNT(*) AS c FROM boss_agent_workflow_audit_events
              WHERE event_key LIKE 'manual:${input.action}:${input.stepId}:%'`,
          )
          .get()
      : null
    const eventKey = input.stepId
      ? `manual:${input.action}:${input.stepId}:${(stepSeqRow?.c ?? 0) + 1}`
      : `manual:${input.action}:${(this.storage
          .prepare<{ c: number }>(
            `SELECT COUNT(*) AS c FROM boss_agent_workflow_audit_events WHERE event_key LIKE 'manual:${input.action}:%'`,
          )
          .get()?.c ?? 0) + 1}`
    try {
      this.audit.appendEvent({
        eventKey,
        intentId: input.intent.intentId,
        workflowId: input.intent.engineWorkflowId,
        stepId: input.stepId,
        tenant: input.intent.tenant,
        subject: input.caller.subject,
        kind: input.action === 'retry' ? 'MANUAL_RETRY' : 'MANUAL_SKIP',
        occurredAt: input.now,
        message: `${input.caller.subject}: ${input.message}`,
      })
    } catch (error) {
      throw new WorkflowServiceError(
        'wf-manual-operation-failed',
        'manual operation audit write failed; operation not applied (fail-closed)',
        { cause: error instanceof Error ? error.message : String(error) },
      )
    }
    return eventKey
  }

  // ── §2.2 retry-step ──────────────────────────────────────────────────

  retryStep(
    intentId: string,
    seq: number,
    caller: CallerContext,
    reason: string | undefined,
    now: Date = new Date(),
  ): ManualStepOperationResult {
    const intent = this.requireOperation(intentId, caller, 'retry', BOSS_AGENT_ACTION.workflowRetry)
    if (!Number.isInteger(seq) || seq <= 0) {
      throw new WorkflowServiceError('wf-arguments-invalid', 'seq 必须是正整数')
    }
    const step = this.requireStep(intent.engineWorkflowId!, seq)

    if (step.status === 'blocked_uncertain') {
      // 契约红线：uncertain 不是普通失败。对账未关闭、或最新 attempt 证据仍是
      // uncertain（外部结果未确认——tick 路径的 uncertain 不开对账行，证据判定
      // 兜底），都必须先经 resolve 确认外部结果。
      const open = this.reconciliations.listOpen().filter((r) => r.stepId === step.stepId)
      const latest = this.attempts.listByStep(step.stepId).at(-1)
      if (open.length > 0 || latest?.dispatchState === 'uncertain') {
        throw new WorkflowServiceError(
          'wf-step-state-conflict',
          `blocked_uncertain with ${open.length} open reconciliation(s), latest attempt evidence '${latest?.dispatchState ?? 'none'}'; resolve them first (uncertain is not a plain failure — confirm the external result first)`,
          { openReconciliationIds: open.map((r) => r.reconciliationId) },
        )
      }
      // H3-1 §3.5/§3.2 双闸：blocked 上的人工重试只接受"无副作用确认失败"最新证据。
      // confirmed_succeeded 只能经 dismiss/replay 收敛 completed，绝不回 ready 再派发。
      if (
        !latest
        || latest.dispatchState !== 'confirmed_failed'
        || retrySafetyOf(latest) !== 'no-side-effect'
      ) {
        throw new WorkflowServiceError('wf-step-state-conflict', retrySafetyConflictMessage(latest))
      }
    } else if (step.status === 'failed') {
      // 依赖传播失败不可重试：失败源头在上游，先修/重试上游步骤
      if (isDependencyFailed(this.storage, step.stepId)) {
        throw new WorkflowServiceError(
          'wf-step-state-conflict',
          'failure was propagated from a failed dependency; fix/retry the upstream step first',
        )
      }
      // H3-1 §3.5：已补偿/不可判定的确认失败不是"可重试的自身失败"，两分支同口径
      const latest = this.attempts.listByStep(step.stepId).at(-1)
      if (latest?.dispatchState === 'confirmed_failed' && retrySafetyOf(latest) !== 'no-side-effect') {
        throw new WorkflowServiceError('wf-step-state-conflict', retrySafetyConflictMessage(latest))
      }
      // 自身失败才可人工 retry（契约 §2.2）：本地失败/白名单外呼确认失败/授权拒绝
      if (!isSelfFailed(this.storage, this.attempts, step.stepId, step.failureCode)) {
        throw new WorkflowServiceError('wf-step-state-conflict', 'failed step has no self-failure evidence')
      }
      // 引擎 failed→ready 通道（最终集中审查批复，2026-10-19）：retryFailedStep
      // 显式迁移。此后调度器按既有重试语义接管：幂等键复用、attempt 追加、
      // 失败策略/max-attempts 照常收敛。
    } else {
      throw new WorkflowServiceError(
        'wf-step-state-conflict',
        `retry requires step status failed or blocked_uncertain (no open reconciliation); got ${step.status}`,
      )
    }

    const eventKey = this.appendManualEvent({
      intent,
      stepId: step.stepId,
      action: 'retry',
      caller,
      message: `retry step seq=${seq}${reason ? `: ${reason}` : ''}`,
      now,
    })
    // 状态分流迁移：failed → retryFailedStep（显式人工通道）；blocked_uncertain →
    // settleReadyForRetry（既有方法，前置已确认无 open 对账且证据非 uncertain）。
    const moved = step.status === 'failed'
      ? this.engineWorkflows.retryFailedStep(step.stepId, now)
      : this.engineWorkflows.settleReadyForRetry(step.stepId, now)
    if (!moved || moved.status !== 'ready') {
      throw new WorkflowServiceError(
        'wf-step-state-conflict',
        `concurrent state change: step is now ${moved?.status ?? 'unknown'}`,
      )
    }
    return { intentId, stepId: step.stepId, seq, status: moved.status, eventKey }
  }

  // ── §2.3 skip-step ───────────────────────────────────────────────────

  skipStep(
    intentId: string,
    seq: number,
    caller: CallerContext,
    reason: string | undefined,
    now: Date = new Date(),
  ): ManualStepOperationResult {
    const intent = this.requireOperation(intentId, caller, 'skip', BOSS_AGENT_ACTION.workflowSkip)
    if (!Number.isInteger(seq) || seq <= 0) {
      throw new WorkflowServiceError('wf-arguments-invalid', 'seq 必须是正整数')
    }
    const step = this.requireStep(intent.engineWorkflowId!, seq)

    if (step.status === 'ready') {
      throw new WorkflowServiceError(
        'wf-step-state-conflict',
        'ready steps are normal pending work; skip requires pending (engine skipStep accepts only pending/ready/running-confirmed_failed — failed/blocked_uncertain are terminal or evidence-held and cannot be skipped, recorded as engine capability gap)',
      )
    }
    if (step.status === 'blocked_uncertain') {
      const open = this.reconciliations.listOpen().filter((r) => r.stepId === step.stepId)
      const latest = this.attempts.listByStep(step.stepId).at(-1)
      if (open.length > 0 || latest?.dispatchState === 'uncertain') {
        throw new WorkflowServiceError(
          'wf-step-state-conflict',
          'blocked_uncertain with unresolved external result; resolve them first',
        )
      }
    }
    // 引擎 skipStep CAS 只接受 pending/ready/running(confirmed_failed)；契约收窄为
    // pending / blocked_uncertain(resolved)（后者的解除主通道是 retry，skip 仅在
    // 证据已确认时可用，引擎仍会拒绝 blocked_uncertain → 409 如实上抛）。
    if (!['pending', 'blocked_uncertain'].includes(step.status)) {
      throw new WorkflowServiceError(
        'wf-step-state-conflict',
        `skip requires step status pending/blocked_uncertain(resolved); got ${step.status} (engine skipStep accepts pending/ready/running-confirmed_failed only; failed steps cannot be skipped — engine capability gap)`,
      )
    }

    const eventKey = this.appendManualEvent({
      intent,
      stepId: step.stepId,
      action: 'skip',
      caller,
      message: `skip step seq=${seq}${reason ? `: ${reason}` : ''}`,
      now,
    })
    const skipped = this.engineWorkflows.skipStep(step.stepId, now)
    if (!skipped || skipped.status !== 'skipped') {
      throw new WorkflowServiceError(
        'wf-step-state-conflict',
        `concurrent state change: step is now ${skipped?.status ?? 'unknown'} and cannot be skipped`,
      )
    }
    return { intentId, stepId: step.stepId, seq, status: skipped.status, eventKey }
  }

  // ── §2.4 resolve-reconciliation ──────────────────────────────────────

  resolveReconciliation(
    intentId: string,
    reconciliationId: string,
    caller: CallerContext,
    input: {
      resolution: string
      evidence: string
      externalRef?: string | null
      note?: string
      /**
       * H3-1 §3.5：resolution=confirmed_failed 时必填且只接受 'no-side-effect'。
       * 自由文本 evidence 不能推出无副作用；compensated 语义即已补偿、不需要该字段。
       */
      sideEffectAttestation?: 'no-side-effect'
    },
    now: Date = new Date(),
  ): { intentId: string; reconciliationId: string; resolution: Resolution; stepStatus: string; eventKey: string } {
    const intent = this.requireOperation(intentId, caller, 'resolve', BOSS_AGENT_ACTION.workflowResolve)
    const allowed: Resolution[] = ['confirmed_succeeded', 'confirmed_failed', 'compensated']
    if (!allowed.includes(input.resolution as Resolution)) {
      throw new WorkflowServiceError('wf-arguments-invalid', `resolution 必须是 ${allowed.join('/')}`)
    }
    if (typeof input.evidence !== 'string' || input.evidence.trim() === '') {
      throw new WorkflowServiceError('wf-arguments-invalid', 'evidence 必填（外部结果依据）')
    }
    if (input.resolution === 'confirmed_failed' && input.sideEffectAttestation !== 'no-side-effect') {
      throw new WorkflowServiceError(
        'wf-arguments-invalid',
        'resolution=confirmed_failed 必须显式附带 sideEffectAttestation:"no-side-effect"（H3-1 §3.5：自由文本 evidence 不能推出无副作用；副作用不明请保持 open，受控证据更正见 H3-2）',
      )
    }
    const wfId = intent.engineWorkflowId!
    const evidenceText = input.evidence.trim()

    // H3-1 §3.2：证据 CAS + 对账关闭 + 步骤收敛 + 人工事件合并为单个事务，
    // 事件在事务内最后一步，同生共死（消除旧实现四段分裂的崩溃裂缝）。
    const txOutcome = this.storage.transaction((tx) => {
      // 1) 事务内重 SELECT 对账行（不用事务外 listOpen 快照）：不存在/不属本
      //    工作流/非 open → 此刻零写入，ROLLBACK 后调用方可安全重试。
      const recon = this.reconciliations.getByIdTx(tx, reconciliationId)
      if (!recon || recon.workflowId !== wfId) {
        throw new WorkflowServiceError('wf-not-found', 'open reconciliation not found for this workflow')
      }
      if (recon.status !== 'open') {
        throw new WorkflowServiceError(
          'wf-step-state-conflict',
          `reconciliation is ${recon.status}, not open`,
        )
      }

      // 2) 事务内重 SELECT attempt：resolve 只接受 uncertain；终态证据请走
      //    dismiss（§3.3，提交 4），resolve 不是终态证据的第二裁决通道。
      const attempt = this.attempts.getByCallIdTx(tx, recon.attemptCallId)
      if (!attempt || attempt.dispatchState !== 'uncertain') {
        throw new WorkflowServiceError(
          'wf-step-state-conflict',
          `manual resolve requires the latest attempt to be uncertain; got ${attempt?.dispatchState ?? 'missing'}`,
        )
      }

      // 3) 证据 CAS（origin=manual, basis=resolve；失败族命名空间码由仓库按
      //    basis+resolution 绑定，调用方传不进自由码）
      const resolution = input.resolution as Resolution
      const write = this.attempts.markEvidenceAsManualTx(
        tx,
        {
          attemptId: attempt.attemptId,
          basis: 'resolve',
          evidence:
            resolution === 'confirmed_succeeded'
              ? { state: 'confirmed_succeeded' }
              : {
                  state: 'confirmed_failed',
                  resolution: input.resolution as 'confirmed_failed' | 'compensated',
                },
          externalRef: input.externalRef ?? attempt.externalRef ?? null,
        },
        now,
      )
      if (write.outcome === 'superseded') {
        throw new WorkflowServiceError(
          'wf-step-state-conflict',
          `evidence CAS superseded: attempt is now ${write.currentState}`,
        )
      }

      // 4) 对账 open→resolved CAS
      const resolved = this.reconciliations.resolveTx(
        tx,
        reconciliationId,
        resolution,
        evidenceText,
        input.externalRef ?? null,
        now,
      )
      if (!resolved) {
        throw new WorkflowServiceError(
          'wf-step-state-conflict',
          'concurrent state change: reconciliation is no longer open',
        )
      }

      // 5) 步骤收敛（成功与重试分离）：成功→blocked_uncertain→completed 证据守卫
      //    迁移，0 行属不变量违反、整事务回滚，绝不降级 ready；失败族保持
      //    blocked_uncertain，不自动 ready（no-side-effect 可经 retryStep 重试，
      //    compensated 被硬挡至 H3-2）。
      if (resolution === 'confirmed_succeeded') {
        const converged = this.engineWorkflows.convergeBlockedSucceededTx(tx, recon.stepId, now)
        if (!converged) {
          throw new WorkflowServiceError(
            'wf-step-state-conflict',
            '成功决议要求 blocked_uncertain 步骤由最新 confirmed_succeeded 证据守卫收敛；converge 0 行（不变量违反，整事务回滚）',
          )
        }
      }

      // 6) 写入路径末尾恰好一次实例状态重算
      this.engineWorkflows.recomputeStatusTx(tx, wfId, now)

      // 7) 人工审计事件：事务内最后一步，写失败随事务回滚（fail-closed）
      const stepRow = tx
        .prepare<{ status: string }>('SELECT status FROM boss_agent_workflow_steps WHERE step_id=?')
        .get(recon.stepId)
      const seqRow = tx
        .prepare<{ c: number }>(
          `SELECT COUNT(*) AS c FROM boss_agent_workflow_audit_events
            WHERE event_key LIKE ?`,
        )
        .get(`manual:resolve:${recon.stepId}:%`)
      const eventKey = `manual:resolve:${recon.stepId}:${(seqRow?.c ?? 0) + 1}`
      const attestNote =
        resolution === 'confirmed_failed'
          ? '; sideEffectAttestation=no-side-effect'
          : resolution === 'compensated'
            ? '; sideEffect=compensated'
            : ''
      const created = this.audit.appendEventTx(
        tx,
        {
          eventKey,
          intentId: intent.intentId,
          workflowId: wfId,
          stepId: recon.stepId,
          tenant: intent.tenant,
          subject: caller.subject,
          kind: 'MANUAL_RESOLVE',
          occurredAt: now,
          message: `${caller.subject}: resolve ${reconciliationId} → ${resolution}${attestNote}; evidence: ${evidenceText.slice(0, 200)}`,
        },
        now,
      )
      if (!created) {
        throw new WorkflowServiceError(
          'wf-manual-operation-failed',
          'manual resolve audit event key conflict; operation rolled back (fail-closed)',
        )
      }
      return { resolution, stepStatus: stepRow?.status ?? 'unknown', eventKey }
    })

    return {
      intentId,
      reconciliationId,
      resolution: txOutcome.resolution,
      stepStatus: txOutcome.stepStatus,
      eventKey: txOutcome.eventKey,
    }
  }

  // ── H3-1 §3.3 dismiss：终态证据 + open 对账的唯一合法解除 ─────────────

  /**
   * 终态证据 + open 对账只可能来自旧库残留或 §3.4 修复链有意补开的行。
   * dismiss 完全不写 attempt 证据（证据行字节不变），只把对账 open→resolved，
   * 成功决议收敛 blocked_uncertain→completed，失败决议保持 blocked（不自动 ready）。
   * 不是第二条人工裁决通道：attempt 仍 uncertain 时 409，指向正常 resolve。
   */
  dismissReconciliation(
    intentId: string,
    reconciliationId: string,
    caller: CallerContext,
    input: {
      /** 只允许 confirmed_succeeded / confirmed_failed，且必须与终态证据一致；不允许 compensated。 */
      resolution: string
      evidence: string
      /** resolution=confirmed_failed 时必填且只接受 'no-side-effect'（仅留痕，不放行谓词）。 */
      sideEffectAttestation?: 'no-side-effect'
    },
    now: Date = new Date(),
  ): DismissReconciliationResult {
    const intent = this.requireOperation(intentId, caller, 'dismiss', BOSS_AGENT_ACTION.workflowResolve)
    if (input.resolution !== 'confirmed_succeeded' && input.resolution !== 'confirmed_failed') {
      throw new WorkflowServiceError(
        'wf-arguments-invalid',
        'dismiss resolution 必须是 confirmed_succeeded/confirmed_failed 且与终态证据一致（不接受 compensated）',
      )
    }
    if (typeof input.evidence !== 'string' || input.evidence.trim() === '') {
      throw new WorkflowServiceError('wf-arguments-invalid', 'evidence 必填（引用终态证据与接受理由）')
    }
    if (input.resolution === 'confirmed_failed' && input.sideEffectAttestation !== 'no-side-effect') {
      throw new WorkflowServiceError(
        'wf-arguments-invalid',
        '失败 dismiss 必填 sideEffectAttestation:"no-side-effect"（H3-1 §3.5：attestation 只留痕，机器判定以 attempt 的 failure_code 命名空间为准）',
      )
    }
    const wfId = intent.engineWorkflowId!
    const evidenceText = input.evidence.trim()
    // 上方已限定为二选一终态决议（不接受 compensated）；闭包内 TS 不保留属性收窄，显式收窄
    const resolution = input.resolution as 'confirmed_succeeded' | 'confirmed_failed'

    const txOutcome = this.storage.transaction((tx) => {
      const recon = this.reconciliations.getByIdTx(tx, reconciliationId)
      if (!recon || recon.workflowId !== wfId) {
        throw new WorkflowServiceError('wf-not-found', 'open reconciliation not found for this workflow')
      }
      if (recon.status !== 'open') {
        // 重复点击：目标态已达成，客户端应把该 409 视为成功
        throw new WorkflowServiceError(
          'wf-step-state-conflict',
          `reconciliation is already ${recon.status} (already-dismissed)`,
        )
      }
      const attempt = this.attempts.getByCallIdTx(tx, recon.attemptCallId)
      if (
        !attempt
        || (attempt.dispatchState !== 'confirmed_succeeded' && attempt.dispatchState !== 'confirmed_failed')
      ) {
        throw new WorkflowServiceError(
          'wf-step-state-conflict',
          `dismiss 要求 attempt 已是终态证据；got ${attempt?.dispatchState ?? 'missing'}（uncertain 请走正常 resolve，dismiss 不是第二条裁决通道）`,
        )
      }
      if (resolution === 'confirmed_succeeded') {
        if (attempt.dispatchState !== 'confirmed_succeeded') {
          throw new WorkflowServiceError(
            'wf-step-state-conflict',
            `dismiss resolution 与终态证据冲突：提交 confirmed_succeeded，attempt 为 ${attempt.dispatchState}（冲突翻案走 reopen-resolved，H3-2 证据更正）`,
          )
        }
      } else {
        if (attempt.dispatchState !== 'confirmed_failed') {
          throw new WorkflowServiceError(
            'wf-step-state-conflict',
            `dismiss resolution 与终态证据冲突：提交 confirmed_failed，attempt 为 ${attempt.dispatchState}（冲突翻案走 reopen-resolved）`,
          )
        }
        // 机器谓词以 failure_code 命名空间为准；attestation 不能把 compensated/unknown 判成可重试
        const safety = retrySafetyOf(attempt)
        if (safety === 'compensated') {
          throw new WorkflowServiceError(
            'wf-step-state-conflict',
            'attempt 的 failure_code 表明原始副作用已发生且已补偿；H3-1 无出口把已补偿改判成无副作用，补偿后重执行决议见 H3-2',
          )
        }
        if (safety === 'unknown') {
          throw new WorkflowServiceError(
            'wf-step-state-conflict',
            'dismiss 不追加副作用判定：该 attempt 缺少无副作用证据（failure_code 不属白名单）；步骤保持 blocked，由 gap 指向 H3-2 受控证据更正',
          )
        }
      }

      // 不写任何 attempt 证据；externalRef 传 null 经 COALESCE 保留对账行原值
      const resolved = this.reconciliations.resolveTx(tx, reconciliationId, resolution, evidenceText, null, now)
      if (!resolved) {
        throw new WorkflowServiceError(
          'wf-step-state-conflict',
          'concurrent state change: reconciliation is no longer open',
        )
      }

      let stepStatus = this.getStepStatusTx(tx, recon.stepId) ?? 'unknown'
      if (resolution === 'confirmed_succeeded') {
        // 成功唯一出口是完成，绝不建 attempt/不外呼/绝不 ready
        if (stepStatus === 'blocked_uncertain') {
          const converged = this.engineWorkflows.convergeBlockedSucceededTx(tx, recon.stepId, now)
          if (!converged) {
            throw new WorkflowServiceError(
              'wf-manual-operation-failed',
              'dismiss 成功收敛不变量违反：blocked_uncertain 步骤无 latest confirmed_succeeded 证据守卫（整事务回滚）',
            )
          }
          stepStatus = 'completed'
        } else if (stepStatus !== 'completed') {
          throw new WorkflowServiceError(
            'wf-step-state-conflict',
            `终态成功证据的 dismiss 要求步骤 blocked_uncertain/completed；got ${stepStatus}`,
          )
        }
      }

      this.engineWorkflows.recomputeStatusTx(tx, wfId, now)

      const eventKey = `manual-dismiss:${reconciliationId}`
      const attestNote = resolution === 'confirmed_failed' ? '; sideEffectAttestation=no-side-effect' : ''
      const created = this.audit.appendEventTx(
        tx,
        {
          eventKey,
          intentId: intent.intentId,
          workflowId: wfId,
          stepId: recon.stepId,
          callId: recon.attemptCallId,
          tenant: intent.tenant,
          subject: caller.subject,
          kind: 'WORKFLOW_RECONCILIATION_DISMISSED',
          occurredAt: now,
          message: `${caller.subject}: dismiss ${reconciliationId} → ${resolution}`
            + `（终态证据来源：attempt ${attempt.dispatchState}，failure_code=${attempt.failureCode ?? '∅'}）`
            + `${attestNote}; evidence: ${evidenceText.slice(0, 200)}`,
        },
        now,
      )
      if (!created) {
        // 稳定键已存在而对账行此前仍 open 属不变量违反（重复解除应在上方 409 挡住）
        throw new WorkflowServiceError(
          'wf-manual-operation-failed',
          'dismiss audit event key conflict; operation rolled back (fail-closed)',
        )
      }
      return { resolution, stepStatus, eventKey }
    })

    return {
      intentId,
      reconciliationId,
      resolution: txOutcome.resolution,
      stepStatus: txOutcome.stepStatus,
      eventKey: txOutcome.eventKey,
    }
  }

  // ── H3-1 §3.4 C1：无对账行的旧库残留，先补开再 dismiss ───────────────

  /**
   * C1 特征：latest attempt 已终态 + step blocked_uncertain + 该 attempt 无任何对账行。
   * 单事务校验特征后补开一条 open 责任（owner 带 legacy-reopen 标记），不碰证据/步骤；
   * 随后操作员对返回的 open 行执行 dismiss（resolve 的 uncertain-only CAS 必拒）。
   */
  reopenLegacyReconciliation(
    intentId: string,
    seq: number,
    caller: CallerContext,
    now: Date = new Date(),
  ): ReopenLegacyResult {
    const intent = this.requireOperation(intentId, caller, 'reopen-legacy', BOSS_AGENT_ACTION.workflowResolve)
    if (!Number.isInteger(seq) || seq <= 0) {
      throw new WorkflowServiceError('wf-arguments-invalid', 'seq 必须是正整数')
    }
    const wfId = intent.engineWorkflowId!

    const txOutcome = this.storage.transaction((tx) => {
      const step = this.getStepBySeqTx(tx, wfId, seq)
      if (!step) throw new WorkflowServiceError('wf-not-found', `step seq=${seq} not found`)
      if (step.status !== 'blocked_uncertain') {
        throw new WorkflowServiceError(
          'wf-step-state-conflict',
          `reopen-legacy 仅适用于 blocked_uncertain + 终态证据 + 无对账行；step 为 ${step.status}`,
        )
      }
      const latest = this.getLatestAttemptTx(tx, step.stepId)
      if (
        !latest
        || (latest.dispatchState !== 'confirmed_succeeded' && latest.dispatchState !== 'confirmed_failed')
      ) {
        throw new WorkflowServiceError(
          'wf-step-state-conflict',
          `reopen-legacy 要求 latest attempt 已终态；got ${latest?.dispatchState ?? 'missing'}`,
        )
      }
      const key = { workflowId: wfId, stepId: step.stepId, attemptCallId: latest.callId }
      const existing = this.reconciliations.findByKeyTx(tx, key)
      if (existing) {
        throw new WorkflowServiceError(
          'wf-step-state-conflict',
          existing.status === 'open'
            ? '该终态证据已存在 open 对账行：直接 dismiss（P6c），无需 reopen-legacy'
            : '该终态证据已存在 resolved 对账行：一致走 replay，冲突走 reopen-resolved，无需 reopen-legacy',
        )
      }

      const { record, created } = this.reconciliations.openWithFlagTx(
        tx,
        {
          workflowId: wfId,
          stepId: step.stepId,
          attemptCallId: latest.callId,
          externalSystem: 'legacy',
          externalRef: latest.externalRef,
          owner: `legacy-reopen:${caller.subject}`,
          dueAt: now.getTime() + LEGACY_RECONCILE_DUE_IN_MS,
        },
        now,
      )
      if (!created) {
        throw new WorkflowServiceError(
          'wf-manual-operation-failed',
          'reopen-legacy 特征校验后 upsert 未新建（不变量违反，整事务回滚）',
        )
      }

      const eventKey = `manual-reopen-legacy:${record.reconciliationId}`
      const eventCreated = this.audit.appendEventTx(
        tx,
        {
          eventKey,
          intentId: intent.intentId,
          workflowId: wfId,
          stepId: step.stepId,
          callId: latest.callId,
          tenant: intent.tenant,
          subject: caller.subject,
          kind: 'WORKFLOW_RECONCILIATION_REOPENED',
          occurredAt: now,
          message: `${caller.subject}: legacy reopen（C1 无对账行）step seq=${seq}`
            + `，latest attempt=${latest.dispatchState}（failure_code=${latest.failureCode ?? '∅'}）；`
            + '下一步对该 open 行 dismiss（成功→完成收敛，失败保持 blocked）',
        },
        now,
      )
      if (!eventCreated) {
        throw new WorkflowServiceError(
          'wf-manual-operation-failed',
          'reopen-legacy audit event key conflict; operation rolled back (fail-closed)',
        )
      }
      return { reconciliationId: record.reconciliationId, stepId: step.stepId, eventKey }
    })

    return { intentId, seq, ...txOutcome }
  }

  // ── H3-1 §3.4 C2b：resolved 行翻案回 open ───────────────────────────

  /**
   * resolved 决议与终态证据冲突（或旧 resolved 缺少 H3-1 副作用判定）时翻回 open。
   * resolution/resolved_at/evidence 置 NULL（0003 CHECK 要求），external_ref 保留，
   * 旧值随 REOPENED 事件留痕；不碰证据/步骤。翻回后只能 dismiss（接受终态证据），
   * 坚持旧决议的受控证据更正属 H3-2。
   */
  reopenResolvedReconciliation(
    intentId: string,
    reconciliationId: string,
    caller: CallerContext,
    input: { note?: string } = {},
    now: Date = new Date(),
  ): ReopenResolvedResult {
    const intent = this.requireOperation(intentId, caller, 'reopen-resolved', BOSS_AGENT_ACTION.workflowResolve)
    const wfId = intent.engineWorkflowId!

    const txOutcome = this.storage.transaction((tx) => {
      const recon = this.reconciliations.getByIdTx(tx, reconciliationId)
      if (!recon || recon.workflowId !== wfId) {
        throw new WorkflowServiceError('wf-not-found', 'resolved reconciliation not found for this workflow')
      }
      if (recon.status !== 'resolved') {
        throw new WorkflowServiceError(
          'wf-step-state-conflict',
          `reopen-resolved 要求行状态为 resolved；got ${recon.status}（已 open 无需翻案）`,
        )
      }
      const step = this.getStepStatusTx(tx, recon.stepId)
      if (step !== 'blocked_uncertain') {
        throw new WorkflowServiceError(
          'wf-step-state-conflict',
          `reopen-resolved 前置要求步骤仍为 blocked_uncertain；got ${step ?? 'missing'}`,
        )
      }
      const attempt = this.attempts.getByCallIdTx(tx, recon.attemptCallId)
      if (
        !attempt
        || (attempt.dispatchState !== 'confirmed_succeeded' && attempt.dispatchState !== 'confirmed_failed')
      ) {
        throw new WorkflowServiceError(
          'wf-step-state-conflict',
          `reopen-resolved 要求 attempt 已终态；got ${attempt?.dispatchState ?? 'missing'}`,
        )
      }

      // 旧值在 UPDATE 前取自事务内重读行，随事件留痕
      const prior = {
        resolution: recon.resolution,
        evidence: recon.evidence,
        resolvedAt: recon.resolvedAt,
        externalRef: recon.externalRef,
      }
      const flipped = this.reconciliations.reopenResolvedTx(
        tx,
        reconciliationId,
        `legacy-reopen-resolved:${caller.subject}`,
      )
      if (!flipped) {
        throw new WorkflowServiceError(
          'wf-step-state-conflict',
          'concurrent state change: reconciliation is no longer resolved',
        )
      }

      const eventKey = `manual-reopen-resolved:${reconciliationId}`
      const created = this.audit.appendEventTx(
        tx,
        {
          eventKey,
          intentId: intent.intentId,
          workflowId: wfId,
          stepId: recon.stepId,
          callId: recon.attemptCallId,
          tenant: intent.tenant,
          subject: caller.subject,
          kind: 'WORKFLOW_RECONCILIATION_REOPENED',
          occurredAt: now,
          message: `${caller.subject}: resolved→open 翻案 ${reconciliationId}`
            + `；旧 resolution=${prior.resolution ?? '∅'}，resolved_at=${prior.resolvedAt ?? '∅'}，`
            + `external_ref=${prior.externalRef ?? '∅'}，旧 evidence: ${(prior.evidence ?? '').slice(0, 200)}`
            + '；翻回后接受终态证据请 dismiss，坚持旧决议的证据更正见 H3-2'
            + (input.note ? `；note: ${input.note.slice(0, 200)}` : ''),
        },
        now,
      )
      if (!created) {
        throw new WorkflowServiceError(
          'wf-manual-operation-failed',
          'reopen-resolved audit event key conflict; operation rolled back (fail-closed)',
        )
      }
      return { eventKey }
    })

    return { intentId, reconciliationId, eventKey: txOutcome.eventKey }
  }

  // ── H3-1 §3.4：replay 已记录决议（残留 b 补证据 / C2a 仅收敛）───────

  /**
   * 按**已记录**的 resolved 决议确定性收敛，不产生任何新判断：
   * - 残留 (b)：attempt 仍 uncertain → manual-origin CAS 补写终态证据
   *   （failure_code=manual-replay:<resolution>，不在重试安全白名单）后收敛；
   * - C2a：attempt 已终态且记录与证据一致 → 不写证据，仅收敛步骤。
   * 成功→completed，失败保持 blocked（不自动 ready）；重复调用幂等。
   */
  replayResolvedReconciliation(
    intentId: string,
    reconciliationId: string,
    caller: CallerContext,
    now: Date = new Date(),
  ): ReplayResolvedResult {
    const intent = this.requireOperation(intentId, caller, 'replay', BOSS_AGENT_ACTION.workflowResolve)
    const wfId = intent.engineWorkflowId!

    const txOutcome = this.storage.transaction((tx) => {
      const recon = this.reconciliations.getByIdTx(tx, reconciliationId)
      if (!recon || recon.workflowId !== wfId) {
        throw new WorkflowServiceError('wf-not-found', 'resolved reconciliation not found for this workflow')
      }
      if (recon.status !== 'resolved') {
        throw new WorkflowServiceError(
          'wf-step-state-conflict',
          `replay 要求对账行为 resolved；got ${recon.status}（uncertain+open 走 resolve，终态+open 走 dismiss）`,
        )
      }
      // DB CHECK 保证 resolved 行 resolution/evidence 齐备；读不到即数据完整性问题
      if (!recon.resolution || !recon.evidence) {
        throw new WorkflowServiceError(
          'wf-manual-operation-failed',
          'resolved 对账行缺少 resolution/evidence（违反 0003 CHECK，数据完整性问题）',
        )
      }
      const resolution = recon.resolution
      const attempt = this.attempts.getByCallIdTx(tx, recon.attemptCallId)
      const stepStatusBefore = this.getStepStatusTx(tx, recon.stepId) ?? 'unknown'

      let variant: 'evidence-backfill' | 'converge-only'
      if (attempt?.dispatchState === 'uncertain') {
        // 残留 (b)：补写已记录决议为终态证据（manual-replay 命名空间，非白名单）
        variant = 'evidence-backfill'
        const write = this.attempts.markEvidenceAsManualTx(
          tx,
          {
            attemptId: attempt.attemptId,
            basis: 'replay',
            evidence:
              resolution === 'confirmed_succeeded'
                ? { state: 'confirmed_succeeded' }
                : { state: 'confirmed_failed', resolution },
            // 成功：记录 ref 经 COALESCE 补入；失败：不杜撰 ref（null 由 COALESCE 保留原值）
            externalRef: resolution === 'confirmed_succeeded' ? recon.externalRef : null,
          },
          now,
        )
        if (write.outcome === 'superseded') {
          throw new WorkflowServiceError(
            'wf-step-state-conflict',
            `evidence CAS superseded: attempt is now ${write.currentState}（已终态请按 C2a/C2b 重新分类）`,
          )
        }
        if (resolution === 'confirmed_succeeded') {
          const converged = this.engineWorkflows.convergeBlockedSucceededTx(tx, recon.stepId, now)
          if (!converged) {
            throw new WorkflowServiceError(
              'wf-manual-operation-failed',
              'replay 补证据后成功收敛不变量违反（整事务回滚）',
            )
          }
        }
      } else if (
        attempt?.dispatchState === 'confirmed_succeeded'
        || attempt?.dispatchState === 'confirmed_failed'
      ) {
        // C2a：仅收敛。先校验记录与终态证据一致，冲突必须走 reopen-resolved
        variant = 'converge-only'
        const consistent =
          attempt.dispatchState === 'confirmed_succeeded'
            ? resolution === 'confirmed_succeeded'
            : resolution === 'confirmed_failed' || resolution === 'compensated'
        if (!consistent) {
          throw new WorkflowServiceError(
            'wf-step-state-conflict',
            `已记录决议 ${resolution} 与终态证据 ${attempt.dispatchState} 冲突：C2b 组合，请 reopen-resolved 翻案后重新裁决`,
          )
        }
        if (attempt.dispatchState === 'confirmed_succeeded') {
          if (stepStatusBefore === 'blocked_uncertain') {
            const converged = this.engineWorkflows.convergeBlockedSucceededTx(tx, recon.stepId, now)
            if (!converged) {
              throw new WorkflowServiceError(
                'wf-manual-operation-failed',
                'replay 仅收敛不变量违反：blocked_uncertain 无 latest confirmed_succeeded 守卫（整事务回滚）',
              )
            }
          } else if (stepStatusBefore !== 'completed') {
            // 重复调用且步骤已 completed → 只读确认、幂等成功
            throw new WorkflowServiceError(
              'wf-step-state-conflict',
              `replay 仅收敛要求步骤 blocked_uncertain/completed；got ${stepStatusBefore}`,
            )
          }
        }
      } else {
        throw new WorkflowServiceError(
          'wf-step-state-conflict',
          `replay 要求 attempt 为 uncertain（补证据）或终态（仅收敛）；got ${attempt?.dispatchState ?? 'missing'}`,
        )
      }

      this.engineWorkflows.recomputeStatusTx(tx, wfId, now)
      const stepStatus = this.getStepStatusTx(tx, recon.stepId) ?? 'unknown'

      // 稳定事件键：重复 replay 不产生第二条事件（DO NOTHING 幂等，非失败）
      const eventKey = `manual-replay:${reconciliationId}`
      this.audit.appendEventTx(
        tx,
        {
          eventKey,
          intentId: intent.intentId,
          workflowId: wfId,
          stepId: recon.stepId,
          callId: recon.attemptCallId,
          tenant: intent.tenant,
          subject: caller.subject,
          kind: 'WORKFLOW_RECONCILIATION_REPLAYED',
          occurredAt: now,
          message: `${caller.subject}: replay 已记录决议 ${reconciliationId} → ${resolution}`
            + `（${variant === 'evidence-backfill' ? '残留 b：补写终态证据' : 'C2a：仅收敛步骤'}）`
            + '；不产生新判断，失败族 manual-replay 码不属重试安全白名单',
        },
        now,
      )
      return { resolution, variant, stepStatus, eventKey }
    })

    return { intentId, reconciliationId, ...txOutcome }
  }

  // ── H3-2 §6.4：补偿人工操作 ─────────────────────────────────────────
  //
  // 三条红线（与正向同构，不新开旁路）：
  //   1. 权限 workflow:compensate 现判 + 租户隔离（跨租户与不存在同形 404）；
  //   2. 人工入口**一律不直接外呼**：只做 CAS 到 ready，由补偿 Worker 经同一
  //      绑定门禁派发（§6.5-3）。确认/重试都查**同一张** compensationTools；
  //   3. 状态迁移只走证据 CAS 或明确的状态谓词，不接受"人工选择"直接伪造外部结果。

  /**
   * 计划确认（D8 首次补偿的唯一入口）。
   *
   * - 仅计划 awaiting_confirmation 且未被确认过（重复确认 → wf-compensation-not-awaiting，
   *   客户端可视为成功）；
   * - 同事务内逐个动作判定绑定注册表：**有绑定的 awaiting_confirmation → ready**，
   *   无绑定/已 blocked/uncertain 一律不动（评审问题 5：确认绝不放行无绑定动作）；
   * - 写 confirmed_by/confirmed_at，末尾一条 COMPENSATION_PLAN_CONFIRMED（C 类，
   *   事务内最后写，失败整事务回滚）；
   * - 一次确认只授权一次外呼：ready 被 Worker 领取即 dispatched，不重复授权。
   */
  confirmCompensationPlan(
    intentId: string,
    planId: string,
    caller: CallerContext,
    input: { evidence: string; note?: string },
    now: Date = new Date(),
  ): ConfirmCompensationPlanResult {
    const intent = this.requireCompensationOperation(intentId, caller, 'confirm-compensation', BOSS_AGENT_ACTION.workflowCompensate)
    const evidenceText = this.requireEvidence(input.evidence, '计划确认必须附证据（依据什么认定这些副作用应当撤销）')
    const wfId = intent.engineWorkflowId!

    const outcome = this.storage.transaction((tx) => {
      const plan = this.requirePlanTx(tx, planId, wfId)
      if (plan.confirmedBy !== null) {
        throw new WorkflowServiceError(
          'wf-compensation-not-awaiting',
          `补偿计划已由 ${plan.confirmedBy} 确认（一次确认只授权一次外呼，重复确认不再放行任何动作）`,
          { planId, confirmedBy: plan.confirmedBy, confirmedAt: plan.confirmedAt },
        )
      }
      // 计划派生状态 blocked 同样可确认：混合计划（部分动作有绑定、部分
      // missing-binding/uncertain）由 derivePlanStatus 派生为 blocked，但其中
      // 有绑定的 awaiting_confirmation 动作仍必须可经人工确认放行（§6.4）。
      // 真正的闸门在动作级——逐个动作查绑定注册表，且只迁移 awaiting_confirmation。
      // 已终结（revoked=全部 revoked/skipped）的计划不再接受确认。
      if (plan.status === 'revoked') {
        throw new WorkflowServiceError(
          'wf-compensation-not-awaiting',
          '计划已终结（全部 revoked/skipped），无可确认内容',
          { planId, status: plan.status },
        )
      }
      const actions = this.plans.listActionsTx(tx, plan.planId)
      if (actions.length === 0) {
        throw new WorkflowServiceError('wf-compensation-not-awaiting', '计划内没有动作，无可确认内容', { planId })
      }

      let ready = 0
      let stillBlocked = 0
      const unbound: string[] = []
      for (const action of actions) {
        if (action.state !== 'awaiting_confirmation') {
          if (action.state === 'blocked' || action.state === 'uncertain') stillBlocked++
          continue
        }
        // 绑定门禁：与 Supervisor/恢复器同一张注册表。无绑定 → 结构阻塞，不因确认放行。
        if (!this.compensationTools.has(action.reverseTool)) {
          this.plans.blockActionTx(tx, action.actionId, 'missing-binding', now)
          stillBlocked++
          unbound.push(action.actionId)
          continue
        }
        if (this.plans.confirmActionReadyTx(tx, action.actionId, now)) ready++
      }

      const confirmed = this.plans.confirmPlanTx(tx, plan.planId, caller.subject, now)
      if (!confirmed) {
        // 上方已在事务内重读 confirmed_by，这里 0 行只可能是不变量违反
        throw new WorkflowServiceError('wf-manual-operation-failed', '计划确认 CAS 0 行（不变量违反，整事务回滚）')
      }
      const status = this.plans.refreshPlanStatusTx(tx, plan.planId, now)
      this.engineWorkflows.recomputeStatusTx(tx, wfId, now)

      const eventKey = `comp-plan-confirm:${plan.planId}`
      const created = this.audit.appendEventTx(tx, {
        eventKey,
        intentId,
        workflowId: wfId,
        tenant: intent.tenant,
        subject: caller.subject,
        kind: 'COMPENSATION_PLAN_CONFIRMED',
        occurredAt: now,
        message: `${caller.subject}: confirm compensation plan ${plan.planId}`
          + `（ready=${ready}，未放行=${stillBlocked}${unbound.length ? `，无绑定=${unbound.length}` : ''}）；`
          + `evidence: ${evidenceText.slice(0, 200)}`
          + (input.note ? `；note: ${input.note.slice(0, 200)}` : ''),
      }, now)
      if (!created) {
        throw new WorkflowServiceError(
          'wf-manual-operation-failed',
          '补偿计划确认审计键冲突；操作已回滚（fail-closed）',
        )
      }
      return { ready, stillBlocked, unbound, status, eventKey }
    })

    // 确认后为仍 blocked(missing-binding) 的动作开确定性缺口（事务外，幂等键统一）
    for (const actionId of outcome.unbound) {
      openCompensationUnboundGap(this.storage, this.audit, wfId, actionId, now)
    }
    return {
      intentId,
      planId,
      confirmedBy: caller.subject,
      ready: outcome.ready,
      stillBlocked: outcome.stillBlocked,
      unboundActionIds: outcome.unbound,
      planStatus: outcome.status,
      eventKey: outcome.eventKey,
    }
  }

  /**
   * 补偿动作人工重试（D9 的**人工**出口，不是新的自动策略）。
   *
   * 前置全满足才 → ready（CAS，不直接外呼；派发仍走 Worker 的同一门禁）：
   *   - 绑定注册表有该逆向工具（无绑定 → wf-compensation-unbound）；
   *   - 动作当前 failed_no_side_effect（uncertain/blocked/revoked/其它一律 409：
   *     uncertain 必须走对账证据决议，blocked(missing-binding) 需先恢复绑定）；
   *   - 最新补偿尝试的证据属无副作用白名单（retrySafetyOf）；
   *   - attempt_count < 3（超限 → wf-compensation-action-blocked，指向计划级决议）。
   */
  retryCompensationAction(
    intentId: string,
    actionId: string,
    caller: CallerContext,
    reason: string | undefined,
    now: Date = new Date(),
  ): RetryCompensationActiontResult {
    const intent = this.requireCompensationOperation(intentId, caller, 'retry-compensation', BOSS_AGENT_ACTION.workflowCompensate)
    const wfId = intent.engineWorkflowId!

    const outcome = this.storage.transaction((tx) => {
      const action = this.requireActionTx(tx, actionId, wfId)
      if (!this.compensationTools.has(action.reverseTool)) {
        throw new WorkflowServiceError(
          'wf-compensation-unbound',
          `逆向工具 ${action.reverseTool} 不在当前装配的绑定注册表内；人工重试不得绕过绑定门禁（H3-3 交付绑定后另提授权）`,
          { actionId, reverseTool: action.reverseTool },
        )
      }
      if (action.state === 'uncertain') {
        throw new WorkflowServiceError(
          'wf-compensation-action-blocked',
          '动作结果为 uncertain（外部撤销结果未知）：不得重置为 ready，必须先经对账凭证据决议（resolve-compensation-reconciliation）',
          { actionId, state: action.state },
        )
      }
      if (action.state === 'blocked') {
        throw new WorkflowServiceError(
          'wf-compensation-action-blocked',
          `动作处于结构性阻塞（${action.blockedReason ?? 'unknown'}），人工重试不解除：补绑定属 H3-3 单独授权，`
            + '重试穷尽/人工阻塞请走计划级决议（dismiss-compensation-plan）',
          { actionId, state: action.state, blockedReason: action.blockedReason },
        )
      }
      if (action.state !== 'failed_no_side_effect') {
        throw new WorkflowServiceError(
          'wf-step-state-conflict',
          `人工重试只接受 failed_no_side_effect；动作当前为 ${action.state}`,
          { actionId, state: action.state },
        )
      }
      if (action.attemptCount >= COMPENSATION_MAX_ATTEMPTS) {
        throw new WorkflowServiceError(
          'wf-compensation-action-blocked',
          `无副作用重试已用尽（attempt_count=${action.attemptCount} ≥ ${COMPENSATION_MAX_ATTEMPTS}）；`
            + '继续重试属策略变更，请走计划级决议',
          { actionId, attemptCount: action.attemptCount },
        )
      }
      // 证据白名单：状态名不编码副作用安全，必须凭 failure_code 命名空间判定
      const latest = this.compensationAttempts.listByAction(actionId).at(-1)
      if (!latest || latest.dispatchState !== 'confirmed_failed') {
        throw new WorkflowServiceError(
          'wf-step-state-conflict',
          `缺少无副作用失败证据：最新补偿尝试为 ${latest?.dispatchState ?? 'missing'}`,
          { actionId },
        )
      }
      if (retrySafetyOf(latest) !== 'no-side-effect') {
        throw new WorkflowServiceError(
          'wf-compensation-action-blocked',
          `最新补偿证据 failure_code=${latest.failureCode ?? '∅'} 不属无副作用白名单；`
            + '人工重试不得把"可能已生效"的失败改判为可重试',
          { actionId, failureCode: latest.failureCode },
        )
      }
      if (!this.plans.rearmForRetryTx(tx, actionId, COMPENSATION_MAX_ATTEMPTS, now)) {
        throw new WorkflowServiceError(
          'wf-step-state-conflict',
          '并发状态变化：动作已不满足重试前置（CAS 0 行，整事务回滚）',
          { actionId },
        )
      }
      const status = this.plans.refreshPlanStatusTx(tx, action.planId, now)
      this.engineWorkflows.recomputeStatusTx(tx, wfId, now)

      const eventKey = `comp-action-retry:${actionId}:${action.attemptCount + 1}`
      const created = this.audit.appendEventTx(tx, {
        eventKey,
        intentId,
        workflowId: wfId,
        stepId: action.stepId,
        tenant: intent.tenant,
        subject: caller.subject,
        kind: 'COMPENSATION_ACTION_RETRIED',
        occurredAt: now,
        message: `${caller.subject}: 人工重试补偿动作 ${actionId}`
          + `（attempt_count=${action.attemptCount}/${COMPENSATION_MAX_ATTEMPTS}，`
          + `failure_code=${latest.failureCode ?? '∅'}）→ ready；派发仍经绑定门禁`
          + (reason ? `；reason: ${reason.slice(0, 200)}` : ''),
      }, now)
      if (!created) {
        throw new WorkflowServiceError(
          'wf-manual-operation-failed',
          '补偿重试审计键冲突；操作已回滚（fail-closed）',
        )
      }
      return { status, eventKey, attemptCount: action.attemptCount }
    })

    return {
      intentId,
      actionId,
      state: 'ready' as const,
      planStatus: outcome.status,
      attemptCount: outcome.attemptCount,
      eventKey: outcome.eventKey,
    }
  }

  /**
   * 对账决议的**统一入口**（HTTP resolve 端点用，冻结设计 §6.4"路由不区分
   * 正向/补偿，服务层按 callId 路由"）：attempt_call_id 命中补偿尝试表 → 补偿
   * 决议链（证据写补偿 attempt、动作只按证据迁移）；否则走 H3-1 正向 resolve。
   * 只读一次判定，两条链的权限/租户/事务边界各自完整。
   */
  resolveCompensationOrForward(
    intentId: string,
    reconciliationId: string,
    caller: CallerContext,
    input: {
      resolution: string
      evidence: string
      externalRef?: string | null
      note?: string
      sideEffectAttestation?: 'no-side-effect'
    },
    now: Date = new Date(),
  ): ResolveCompensationReconciliationResult | (ReturnType<ManualOperations['resolveReconciliation']>) {
    // 判定只看"对账行指向哪张尝试表"，不做任何状态判断（状态由各链自己校验）
    const intent = this.intents.getInTenant(intentId, caller.tenant)
    if (!intent || !intent.engineWorkflowId) {
      throw new WorkflowServiceError('wf-not-found', 'workflow not found')
    }
    const recon = this.reconciliations.getByIdTx(this.storage, reconciliationId)
    if (!recon || recon.workflowId !== intent.engineWorkflowId) {
      throw new WorkflowServiceError('wf-not-found', 'open reconciliation not found for this workflow')
    }
    if (this.compensationAttempts.getByCallId(recon.attemptCallId)) {
      return this.resolveCompensationReconciliation(intentId, reconciliationId, caller, input, now)
    }
    return this.resolveReconciliation(intentId, reconciliationId, caller, input, now)
  }

  /**
   * 补偿对账决议（与 H3-1 resolve 同构、同规则）：**只接受 uncertain 的补偿尝试**。
   *
   * 证据先写（origin CAS 只接受 uncertain），再按证据迁移动作：
   *   - confirmed_succeeded → 动作 revoked（撤销确认成功，成功终态）；
   *   - confirmed_failed + no-side-effect attestation → 动作 failed_no_side_effect
   *     （交有界重试/人工重试）；attestation 缺失即 400，自由文本推不出无副作用；
   *   - compensated → 动作 revoked（外部已撤销，只是回执丢失）。
   * 决议不能"凭人工选择"把 uncertain 直接判成功：证据写入本身是 CAS，且
   * 动作迁移只由写入的证据状态决定（不接受调用方另传目标态）。
   */
  resolveCompensationReconciliation(
    intentId: string,
    reconciliationId: string,
    caller: CallerContext,
    input: {
      resolution: string
      evidence: string
      externalRef?: string | null
      note?: string
      sideEffectAttestation?: 'no-side-effect'
    },
    now: Date = new Date(),
  ): ResolveCompensationReconciliationResult {
    const intent = this.requireCompensationOperation(intentId, caller, 'resolve-compensation', BOSS_AGENT_ACTION.workflowResolve)
    const allowed: Resolution[] = ['confirmed_succeeded', 'confirmed_failed', 'compensated']
    if (!allowed.includes(input.resolution as Resolution)) {
      throw new WorkflowServiceError('wf-arguments-invalid', `resolution 必须是 ${allowed.join('/')}`)
    }
    const evidenceText = this.requireEvidence(input.evidence, 'evidence 必填（外部结果依据）')
    if (input.resolution === 'confirmed_failed' && input.sideEffectAttestation !== 'no-side-effect') {
      throw new WorkflowServiceError(
        'wf-arguments-invalid',
        'resolution=confirmed_failed 必须显式附带 sideEffectAttestation:"no-side-effect"'
          + '（自由文本 evidence 不能推出无副作用；结果不明请保持 open）',
      )
    }
    const wfId = intent.engineWorkflowId!
    const resolution = input.resolution as Resolution

    const outcome = this.storage.transaction((tx) => {
      const recon = this.reconciliations.getByIdTx(tx, reconciliationId)
      if (!recon || recon.workflowId !== wfId) {
        throw new WorkflowServiceError('wf-not-found', 'open reconciliation not found for this workflow')
      }
      if (recon.status !== 'open') {
        throw new WorkflowServiceError('wf-step-state-conflict', `reconciliation is ${recon.status}, not open`)
      }
      // 补偿对账：attempt_call_id 必须指向**补偿**尝试（正向对账走 resolveReconciliation）
      const compAttempt = this.compensationAttempts.getByCallId(recon.attemptCallId)
      if (!compAttempt) {
        throw new WorkflowServiceError(
          'wf-step-state-conflict',
          '该对账行指向正向尝试：请用 resolve-reconciliation（正向）而非补偿决议',
          { reconciliationId },
        )
      }
      if (compAttempt.dispatchState !== 'uncertain') {
        throw new WorkflowServiceError(
          'wf-step-state-conflict',
          `补偿决议要求补偿尝试为 uncertain；got ${compAttempt.dispatchState}`,
          { reconciliationId, state: compAttempt.dispatchState },
        )
      }
      const action = this.requireActionTx(tx, compAttempt.actionId, wfId)
      if (action.state !== 'uncertain') {
        throw new WorkflowServiceError(
          'wf-step-state-conflict',
          `补偿决议要求动作处于 uncertain；got ${action.state}（dispatched 由执行器/恢复器持令牌收敛）`,
          { actionId: action.actionId, state: action.state },
        )
      }

      const write = this.compensationAttempts.markEvidenceAsManualTx(
        tx,
        {
          attemptId: compAttempt.attemptId,
          basis: 'resolve',
          evidence:
            resolution === 'confirmed_succeeded'
              ? { state: 'confirmed_succeeded' }
              : {
                  state: 'confirmed_failed',
                  resolution: resolution === 'compensated' ? 'compensated' : 'confirmed_failed',
                },
          externalRef: input.externalRef ?? compAttempt.externalRef ?? null,
        },
        now,
      )
      if (write.outcome === 'superseded') {
        throw new WorkflowServiceError(
          'wf-step-state-conflict',
          `证据 CAS 被接管：补偿尝试当前为 ${write.currentState}`,
        )
      }

      const resolved = this.reconciliations.resolveTx(
        tx,
        reconciliationId,
        resolution,
        evidenceText,
        input.externalRef ?? null,
        now,
      )
      if (!resolved) {
        throw new WorkflowServiceError('wf-step-state-conflict', '并发状态变化：对账行已不再 open')
      }

      // 动作迁移只由写入的证据决定：成功/已撤销 → revoked；无副作用失败 → failed_no_side_effect
      const target: 'revoked' | 'failed_no_side_effect' =
        resolution === 'confirmed_failed' ? 'failed_no_side_effect' : 'revoked'
      if (!this.plans.resolveFromUncertainTx(tx, action.actionId, target, null, now)) {
        throw new WorkflowServiceError(
          'wf-step-state-conflict',
          '并发状态变化：动作已不处于 uncertain（CAS 0 行，整事务回滚）',
        )
      }
      const status = this.plans.refreshPlanStatusTx(tx, action.planId, now)
      this.engineWorkflows.recomputeStatusTx(tx, wfId, now)

      const eventKey = `manual-comp-resolve:${reconciliationId}`
      const attestNote = resolution === 'confirmed_failed' ? '; sideEffectAttestation=no-side-effect' : ''
      const created = this.audit.appendEventTx(tx, {
        eventKey,
        intentId,
        workflowId: wfId,
        stepId: action.stepId,
        callId: compAttempt.callId,
        tenant: intent.tenant,
        subject: caller.subject,
        kind: 'COMPENSATION_ACTION_RESOLVED',
        occurredAt: now,
        message: `${caller.subject}: 补偿对账决议 ${reconciliationId} → ${resolution}`
          + `（动作 ${action.actionId} → ${target}${attestNote}）`
          + (input.note ? `；note: ${input.note.slice(0, 200)}` : '')
          + `；evidence: ${evidenceText.slice(0, 200)}`,
      }, now)
      if (!created) {
        throw new WorkflowServiceError(
          'wf-manual-operation-failed',
          '补偿决议审计键冲突；操作已回滚（fail-closed）',
        )
      }
      return { actionId: action.actionId, actionState: target, planStatus: status, eventKey }
    })

    return {
      intentId,
      reconciliationId,
      resolution,
      actionId: outcome.actionId,
      actionState: outcome.actionState,
      planStatus: outcome.planStatus,
      eventKey: outcome.eventKey,
    }
  }

  /**
   * 计划级 dismiss（§4.5-2 步骤 6）：人工依据对账决定"不撤销"的**唯一**合法出口。
   *
   * 前置（全部满足才可决议）：
   *   - 计划内**无 dispatched 动作**（在途结果未回，任何决议都是在猜）；
   *   - 每个动作处于 uncertain 或 blocked（ready/awaiting/failed_no_side_effect
   *     仍有执行或自动重试路径，不能靠 dismiss 关掉）；
   *   - 证据必填；resolution=confirmed_failed 需 no-side-effect attestation
   *     （表示"确认撤销未生效，因此无需再撤销"）。
   * 效果：动作 → skipped（blocked 的动作保留 blocked_reason=manual 留痕），
   * 计划派生为 revoked，实例重算（取消源→cancelled；失败源→blocked，不自动 compensated）。
   */
  dismissCompensationPlan(
    intentId: string,
    planId: string,
    caller: CallerContext,
    input: {
      resolution: string
      evidence: string
      sideEffectAttestation?: 'no-side-effect'
      note?: string
    },
    now: Date = new Date(),
  ): DismissCompensationPlanResult {
    const intent = this.requireCompensationOperation(intentId, caller, 'dismiss-compensation', BOSS_AGENT_ACTION.workflowCompensate)
    if (input.resolution !== 'confirmed_failed') {
      throw new WorkflowServiceError(
        'wf-arguments-invalid',
        '计划级 dismiss 只接受 resolution=confirmed_failed（"确认撤销未生效/不再需要撤销"）；'
          + '撤销成功请走补偿对账决议（resolve-compensation-reconciliation）',
      )
    }
    if (input.sideEffectAttestation !== 'no-side-effect') {
      throw new WorkflowServiceError(
        'wf-arguments-invalid',
        '计划级 dismiss 必须显式附带 sideEffectAttestation:"no-side-effect"'
          + '（放弃撤销意味着承担"外部副作用仍在"的业务后果，不能靠自由文本 evidence 推出）',
      )
    }
    const evidenceText = this.requireEvidence(input.evidence, 'evidence 必填（依据什么认定无需撤销）')
    const wfId = intent.engineWorkflowId!

    const outcome = this.storage.transaction((tx) => {
      const plan = this.requirePlanTx(tx, planId, wfId)
      if (plan.status === 'revoked') {
        throw new WorkflowServiceError(
          'wf-compensation-not-awaiting',
          '计划已终结（全部 revoked/skipped），无可决议动作',
          { planId, status: plan.status },
        )
      }
      if (this.plans.hasInflightTx(tx, plan.planId)) {
        throw new WorkflowServiceError(
          'wf-compensation-not-awaiting',
          '计划内仍有 dispatched（在途）动作：撤销结果未回，不得据未决状态决议',
          { planId },
        )
      }
      const actions = this.plans.listActionsTx(tx, plan.planId)
      const pending = actions.filter((a) => a.state !== 'revoked' && a.state !== 'skipped')
      if (pending.length === 0) {
        throw new WorkflowServiceError(
          'wf-compensation-not-awaiting',
          '计划内没有待决议动作（全部已 revoked/skipped）',
          { planId },
        )
      }
      const undecidable = pending.filter((a) => a.state !== 'uncertain' && a.state !== 'blocked')
      if (undecidable.length > 0) {
        throw new WorkflowServiceError(
          'wf-compensation-not-awaiting',
          'dismiss 只适用于 uncertain/blocked 动作：仍可执行或待确认的动作不能被人工决议关闭'
            + '（ready/awaiting_confirmation 需先确认并执行或撤回，failed_no_side_effect 走重试/穷尽）',
          { planId, undecidable: undecidable.map((a) => ({ actionId: a.actionId, state: a.state })) },
        )
      }

      let skipped = 0
      for (const action of pending) {
        if (this.plans.skipActionTx(tx, action.actionId, now)) skipped++
      }
      if (skipped !== pending.length) {
        throw new WorkflowServiceError(
          'wf-step-state-conflict',
          '并发状态变化：部分动作已不处于 uncertain/blocked（整事务回滚）',
        )
      }
      const status = this.plans.refreshPlanStatusTx(tx, plan.planId, now)
      this.engineWorkflows.recomputeStatusTx(tx, wfId, now)

      const eventKey = `comp-plan-dismiss:${plan.planId}`
      const created = this.audit.appendEventTx(tx, {
        eventKey,
        intentId,
        workflowId: wfId,
        tenant: intent.tenant,
        subject: caller.subject,
        kind: 'COMPENSATION_PLAN_DISMISSED',
        occurredAt: now,
        message: `${caller.subject}: 计划级放弃补偿 ${plan.planId}（${skipped} 个动作 → skipped；`
          + `sideEffectAttestation=no-side-effect）；evidence: ${evidenceText.slice(0, 200)}`
          + (input.note ? `；note: ${input.note.slice(0, 200)}` : ''),
      }, now)
      if (!created) {
        throw new WorkflowServiceError(
          'wf-manual-operation-failed',
          '计划决议审计键冲突；操作已回滚（fail-closed）',
        )
      }
      return { skipped, status, eventKey }
    })

    return {
      intentId,
      planId,
      skippedActions: outcome.skipped,
      planStatus: outcome.status,
      eventKey: outcome.eventKey,
    }
  }

  /**
   * 调试/运维手动生成补偿计划（§4.5-3）。**正式 API 不暴露**：正式环境的计划只来自
   * 失败终止与取消两个真实触发点。仍走同一生成器（幂等、绑定门禁、缺口一致），
   * 权限为 workflow:compensate（会直接导致动作可执行，不是只读排障）。
   */
  generateCompensationPlan(
    intentId: string,
    caller: CallerContext,
    now: Date = new Date(),
  ): {
    intentId: string
    created: boolean
    planId: string
    trigger: string
    status: string
    actionsAdded: number
    blocked: number
    awaiting: number
  } {
    const intent = this.requireCompensationOperation(intentId, caller, 'generate-compensation', BOSS_AGENT_ACTION.workflowCompensate)
    const wfId = intent.engineWorkflowId!
    const result = new CompensationPlanService(this.storage, this.compensationTools)
      .ensureManual(wfId, intentId, intent.tenant, caller.subject, now)
    if (!result) {
      throw new WorkflowServiceError(
        'wf-compensation-not-awaiting',
        '没有合格的已生效副作用（confirmed_succeeded + external_ref + 补偿声明）可入计划',
      )
    }
    return {
      intentId,
      created: result.created,
      planId: result.plan.planId,
      trigger: result.plan.trigger,
      status: result.plan.status,
      actionsAdded: result.actionsAdded,
      blocked: result.blocked,
      awaiting: result.awaiting,
    }
  }

  // ── H3-2 补偿操作共享的事务内前置 ───────────────────────────────────

  /** 事务内重读计划：不存在/不属本工作流一律 404（跨租户同形）。 */
  private requirePlanTx(
    tx: Pick<BossAgentStorage, 'prepare'>,
    planId: string,
    workflowId: string,
  ): CompensationPlan {
    const plan = this.plans.getPlanTx(tx, planId)
    if (!plan || plan.workflowId !== workflowId) {
      throw new WorkflowServiceError('wf-compensation-plan-not-found', '补偿计划不存在或不属于该工作流')
    }
    return plan
  }

  /** 事务内重读动作：不存在/不属本工作流一律 404。 */
  private requireActionTx(
    tx: Pick<BossAgentStorage, 'prepare'>,
    actionId: string,
    workflowId: string,
  ): CompensationAction {
    const action = this.plans.getActionTx(tx, actionId)
    if (!action || action.workflowId !== workflowId) {
      throw new WorkflowServiceError('wf-not-found', '补偿动作不存在或不属于该工作流')
    }
    return action
  }

  private requireEvidence(value: unknown, message: string): string {
    if (typeof value !== 'string' || value.trim() === '') {
      throw new WorkflowServiceError('wf-arguments-invalid', message)
    }
    return value.trim()
  }

  // ── H3-1 修复链共享的事务内只读 ─────────────────────────────────────

  private getStepBySeqTx(
    tx: Pick<BossAgentStorage, 'prepare'>,
    workflowId: string,
    seq: number,
  ): { stepId: string; status: string } | null {
    return (
      tx
        .prepare<{ stepId: string; status: string }>(
          'SELECT step_id AS stepId, status FROM boss_agent_workflow_steps WHERE workflow_id=? AND seq=?',
        )
        .get(workflowId, seq) ?? null
    )
  }

  private getStepStatusTx(tx: Pick<BossAgentStorage, 'prepare'>, stepId: string): string | null {
    return tx.prepare<{ status: string }>('SELECT status FROM boss_agent_workflow_steps WHERE step_id=?').get(stepId)?.status ?? null
  }

  private getLatestAttemptTx(
    tx: Pick<BossAgentStorage, 'prepare'>,
    stepId: string,
  ): Pick<CallAttempt, 'attemptId' | 'callId' | 'dispatchState' | 'failureCode' | 'externalRef'> | null {
    return (
      tx
        .prepare<{
          attemptId: string
          callId: string
          dispatchState: CallAttempt['dispatchState']
          failureCode: string | null
          externalRef: string | null
        }>(
          `SELECT attempt_id AS attemptId, call_id AS callId, dispatch_state AS dispatchState,
                  failure_code AS failureCode, external_ref AS externalRef
             FROM boss_agent_workflow_attempts WHERE step_id=? ORDER BY attempt_no DESC LIMIT 1`,
        )
        .get(stepId) ?? null
    )
  }

  // ── H3-2 §3：实时推导熔断恢复 ─────────────────────────────────────────

  /**
   * 人工 resume：排障后清除该意图的实时推导失败计数，使其重回 Worker 候选。
   * 要求 workflow:acknowledge；不自动关闭 realtime-derivation-failed gap
   * （操作员须另行 acknowledgeGap，留下处理人/理由）。无可清状态返回 409。
   */
  resumeDerivation(
    intentId: string,
    caller: CallerContext,
    now: Date = new Date(),
  ): { resumed: boolean; scopes: string[] } {
    const intent = this.requireOperation(intentId, caller, 'resume-derivation', BOSS_AGENT_ACTION.workflowAcknowledge)
    const failures = new DerivationFailureRepository(this.storage)
    const scopes = (['step-events', 'approval-reconcile'] as const).filter(
      (scope) => failures.get(intentId, scope) !== null,
    )
    const changed = failures.resumeAll(intentId)
    if (!changed) {
      throw new WorkflowServiceError('wf-derivation-not-parked', '该意图无实时推导失败计数，无需 resume')
    }
    this.audit.appendEvent({
      eventKey: `derivation-resume:${intentId}:${now.getTime()}`,
      intentId,
      workflowId: intent.engineWorkflowId,
      tenant: intent.tenant,
      subject: caller.subject,
      kind: 'DERIVATION_FAILURE_BREAKER',
      occurredAt: now,
      message: `人工 resume 实时推导（清除 ${scopes.join('+') || '全部'} 计数）；realtime-derivation-failed gap 仍须单独 acknowledge`,
    })
    return { resumed: true, scopes }
  }

  // ── §2.5 acknowledge-gap ─────────────────────────────────────────────

  acknowledgeGap(
    intentId: string,
    gapId: string,
    caller: CallerContext,
    reason: string | undefined,
    now: Date = new Date(),
  ): { intentId: string; gapId: string; status: 'acknowledged' } {
    const intent = this.requireOperation(intentId, caller, 'acknowledge', BOSS_AGENT_ACTION.workflowAcknowledge)
    if (typeof reason !== 'string' || reason.trim() === '') {
      throw new WorkflowServiceError('wf-arguments-invalid', 'reason 必填（确认缺口必须留下为什么接受）')
    }
    const gap = this.audit.listGapsByIntent(intentId).find((g) => g.gapId === gapId)
    if (!gap) throw new WorkflowServiceError('wf-not-found', 'audit gap not found for this workflow')
    if (gap.status !== 'open') {
      throw new WorkflowServiceError('wf-step-state-conflict', `gap is ${gap.status}, not open`)
    }
    const ok = this.audit.acknowledgeGap(gapId, caller.subject, reason, now)
    if (!ok) {
      throw new WorkflowServiceError('wf-step-state-conflict', 'concurrent state change: gap is no longer open')
    }
    // acknowledge 本身写入 gap 行（by/at/reason），即审计行为，不再重复写事件。
    return { intentId, gapId, status: 'acknowledged' }
  }
}

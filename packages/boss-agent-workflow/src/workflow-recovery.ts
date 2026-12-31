import type { BossAgentStorage } from '@boss-agent/storage'
import type { AttemptRepository } from './attempt-repository.js'
import type { ReconciliationRepository } from './reconciliation-repository.js'
import type { WorkflowRepository } from './workflow-repository.js'
import type { OutcomeLookup, LookupResult } from './outcome-lookup.js'
import type { CallAttempt } from './workflow-types.js'

export interface RecoveryOptions {
  /** 外部系统标识（写入对账责任与回查） */
  externalSystem: string
  /** 对账责任人标识；默认 system（仅系统责任标识，非真实值班人员） */
  owner?: string
  /** 对账截止时间（epoch ms） */
  dueAt: number
  /** 注入时钟（测试用） */
  now?: Date
  /** 只处理指定尝试（测试/定点恢复）；默认扫描全部 recoverable */
  onlyCallIds?: string[]
}

/**
 * H3-1 §5.1 恢复报告结果分类：
 * - succeeded / failed-retry-eligible：5a，仅 current=dispatched；后者成立是因为失败
 *   结论只能来自两个 no-side-effect 契约 kind 且证据带 recovery: 命名空间码，
 *   §3.5 retrySafetyOf 必然放行；恢复器本身不做重试授权、不置 ready；
 * - blocked-flag-opened：(ii) dispatched+unknown → uncertain CAS + blocked + open 对账；
 * - repaired-open-flag：(iv) uncertain+unknown 旧库/缺陷形态，不做证据 UPDATE，
 *   幂等补 blocked 标记与 open 对账；
 * - terminal-evidence-blocked-step：(iii) uncertain+终态结论，只写证据、步骤保持
 *   blocked_uncertain（5b 人类所有权边界），附 blockedCombo 的 C1/C2a/C2b 分类；
 * - skipped-terminal / skipped-human-owned：零写入出口；
 * - deferred-busy：单候选 BEGIN IMMEDIATE 等待 busy_timeout 后仍 SQLITE_BUSY。
 */
export type AttemptRecoveryResult =
  | 'succeeded'
  | 'failed-retry-eligible'
  | 'blocked-flag-opened'
  | 'repaired-open-flag'
  | 'terminal-evidence-blocked-step'
  | 'skipped-terminal'
  | 'skipped-human-owned'
  | 'deferred-busy'

export type BlockedCombo = 'no-row' | 'resolved-consistent' | 'resolved-conflict'

export interface AttemptRecovery {
  attempt: CallAttempt
  result: AttemptRecoveryResult
  /** 仅 result='terminal-evidence-blocked-step' 时存在：对账行组合分类（§3.4 C1/C2a/C2b）。 */
  blockedCombo?: BlockedCombo
  /** 本次是否新开对账责任（(ii)/(iv) created=true 才置位）。 */
  reconciliationOpened: boolean
}

export interface RecoveryReport {
  scanned: number
  recovered: AttemptRecovery[]
  /** 认领后、派发前崩溃、确认无其他执行者后重置为 ready 的步骤数 */
  orphanedStepsReset: number
}

/** 经 §5.2 规则校验后的终态结论；null 表示降级 unknown（附 reason）。 */
type TerminalVerdict =
  | { terminal: true; success: true; externalRef: string }
  | {
      terminal: true
      success: false
      failureKind: 'found-failed-no-side-effect' | 'not-found-safe'
    }
  | { terminal: false; reason: string }

/**
 * §5.2 查询结果有效性条件（对所有终态迁移统一）：
 * - found-success：两边 ref 双非空且不等 → 降级 unknown；一边空 → 以非空值收敛；
 * - found-failed-no-side-effect：契约不携带 externalRef；运行时防御性校验，
 *   携带非空 ref 即按 unknown（防实现方私塞字段绕过比对）；
 * - not-found-safe：豁免 ref 比对（无外部操作即无外部单据）。
 * 纯函数；currentExternalRef 必须从事务内重读行取，不用事务外快照。
 */
function terminalVerdictOf(lookup: LookupResult, currentExternalRef: string | null): TerminalVerdict {
  if (lookup.kind === 'found-success') {
    if (currentExternalRef !== null && currentExternalRef !== lookup.externalRef) {
      return { terminal: false, reason: 'external-ref-mismatch' }
    }
    return { terminal: true, success: true, externalRef: lookup.externalRef }
  }
  if (lookup.kind === 'found-failed-no-side-effect') {
    const carried = (lookup as { externalRef?: unknown }).externalRef
    if (carried !== undefined && carried !== null) {
      return { terminal: false, reason: 'failed-conclusion-carried-external-ref' }
    }
    return { terminal: true, success: false, failureKind: 'found-failed-no-side-effect' }
  }
  if (lookup.kind === 'not-found-safe') {
    return { terminal: true, success: false, failureKind: 'not-found-safe' }
  }
  return { terminal: false, reason: lookup.reason }
}

function isSqliteBusy(error: unknown): boolean {
  return !!error && typeof error === 'object' && 'code' in error
    && (error as { code?: string }).code === 'SQLITE_BUSY'
}

/**
 * 启动/按需恢复器：只读回查 + 写本地证据 + 开对账责任。
 *
 * 严格边界：
 * - 不发起业务写、不重试外呼；重试资格只产出事实，交调度器重新授权后执行。
 * - 本地 callId/dispatched 不是外部结果证据；无可靠查询契约时一律 unknown→blocked。
 * - 回查使用系统级只读身份（OutcomeLookup 实现负责），不是发起员工身份。
 */
export class WorkflowRecoveryService {
  constructor(
    private readonly storage: BossAgentStorage,
    private readonly workflows: WorkflowRepository,
    private readonly attempts: AttemptRepository,
    private readonly reconciliations: ReconciliationRepository,
    private readonly lookup: OutcomeLookup | null,
  ) {}

  /**
   * 恢复主流程：扫描遗留尝试 → 系统身份只读回查 → 写证据/开对账。
   * 可重入：已 confirmed 的尝试不重复处理（listRecoverable 只含 dispatched/uncertain）。
   *
   * H3-1 §5.1 两段式：await lookup 在事务外（网络 await 不持 IMMEDIATE 锁）；
   * 每个 candidate 开一个事务，事务内重读 attempt 所有权、查 open 对账，再按
   * 重读当前态（非快照）分支。
   */
  async recoverAsync(options: RecoveryOptions): Promise<RecoveryReport> {
    const now = options.now ?? new Date()
    const owner = options.owner ?? process.env.BOSS_AGENT_RECONCILIATION_OWNER ?? 'system'
    const report: RecoveryReport = { scanned: 0, recovered: [], orphanedStepsReset: 0 }
    report.orphanedStepsReset = this.resetOrphanedRunningSteps(now)

    const candidates = this.attempts
      .listRecoverable()
      .filter((a) => !options.onlyCallIds || options.onlyCallIds.includes(a.callId))
    report.scanned = candidates.length

    for (const candidate of candidates) {
      // A. 事务外只读回查（lookup=null / 抛错 / 超时 → unknown，现状规则不变）
      let lookupResult: LookupResult
      if (!this.lookup) {
        lookupResult = { kind: 'unknown', reason: 'no-outcome-lookup' }
      } else {
        try {
          lookupResult = await this.lookup.lookup({
            externalSystem: options.externalSystem,
            idempotencyKey: candidate.idempotencyKey,
            callId: candidate.callId,
            externalRef: candidate.externalRef,
            // H3-3：外部系统按租户隔离，恢复查询携带工作流租户（实现可忽略）
            tenant: this.workflows.getWorkflow(candidate.workflowId)?.tenant,
          })
        } catch {
          // 回查自身失败/超时不能当作无副作用
          lookupResult = { kind: 'unknown', reason: 'lookup-failed' }
        }
      }

      // B. 单候选一个写事务；SQLITE_BUSY 只延迟本候选，绝不解释成证据结论
      try {
        const txOutcome = this.storage.transaction((tx) => {
          // 1. 事务内重读 attempt：行消失/已终态 → 丢弃事务外 lookup 结论，零写入
          const current = this.attempts.getByIdTx(tx, candidate.attemptId)
          if (!current || (current.dispatchState !== 'dispatched' && current.dispatchState !== 'uncertain')) {
            return { result: 'skipped-terminal', reconciliationOpened: false } as const
          }
          // 2. 事务内查 open 对账：存在人工所有权 → 不写证据/步骤/对账，零查询性写入
          const key = {
            workflowId: current.workflowId,
            stepId: current.stepId,
            attemptCallId: current.callId,
          }
          if (this.reconciliations.findOpenTx(tx, key)) {
            return { result: 'skipped-human-owned', reconciliationOpened: false } as const
          }

          // 3. 按"重读当前态 + lookup 结论（§5.2 校验，ref 取重读数）"分支
          const verdict = terminalVerdictOf(lookupResult, current.externalRef)
          const openInput = {
            workflowId: current.workflowId,
            stepId: current.stepId,
            attemptCallId: current.callId,
            externalSystem: options.externalSystem,
            externalRef: current.externalRef,
            owner,
            dueAt: options.dueAt,
          }

          if (current.dispatchState === 'dispatched') {
            if (!verdict.terminal) {
              // (ii) dispatched + unknown：uncertain CAS + blocked + open 同事务
              const written = this.attempts.markEvidenceAsRecoveryTx(
                tx,
                { attemptId: current.attemptId, evidence: { state: 'uncertain', reason: verdict.reason } },
                now,
              )
              this.assertEvidenceWritten(written, current.attemptId, current.dispatchState, 'uncertain')
              this.workflows.markBlockedUncertainTx(tx, current.stepId, now)
              const opened = this.reconciliations.openWithFlagTx(tx, openInput, now)
              this.workflows.recomputeStatusTx(tx, current.workflowId, now)
              return {
                result: 'blocked-flag-opened',
                reconciliationOpened: opened.created,
              } as const
            }
            if (verdict.success) {
              // (i) 5a 成功：终态 CAS + 既有步骤收敛（running/ready → completed）
              const written = this.attempts.markEvidenceAsRecoveryTx(
                tx,
                {
                  attemptId: current.attemptId,
                  evidence: { state: 'confirmed_succeeded' },
                  externalRef: verdict.externalRef,
                },
                now,
              )
              this.assertEvidenceWritten(written, current.attemptId, current.dispatchState, 'confirmed_succeeded')
              this.workflows.settleSucceededTx(tx, current.stepId, now)
              this.workflows.recomputeStatusTx(tx, current.workflowId, now)
              return { result: 'succeeded', reconciliationOpened: false } as const
            }
            // (i) 5a 失败无副作用：证据写 recovery:<kind> 命名空间码（§3.5 机器可读依据），
            // G11 取消中步骤 → cancelled；非取消实例保持 running。恢复器不自报 retryEligible。
            const written = this.attempts.markEvidenceAsRecoveryTx(
              tx,
              {
                attemptId: current.attemptId,
                evidence: { state: 'confirmed_failed', kind: verdict.failureKind },
                externalRef: null,
              },
              now,
            )
            this.assertEvidenceWritten(written, current.attemptId, current.dispatchState, 'confirmed_failed')
            this.workflows.cancelConfirmedFailedStepsTx(tx, current.workflowId, now)
            this.workflows.recomputeStatusTx(tx, current.workflowId, now)
            return { result: 'failed-retry-eligible', reconciliationOpened: false } as const
          }

          // current === 'uncertain'
          if (!verdict.terminal) {
            // (iv) repair-open-flag：当前态已 uncertain，绝不复用终态 CAS
            // （uncertain→uncertain 必然 0 行，不是冲突方）；无证据 UPDATE，
            // 幂等补 blocked 标记与对账责任。重跑第二轮步骤 2 见 open → skipped-human-owned。
            this.workflows.markBlockedUncertainTx(tx, current.stepId, now)
            const opened = this.reconciliations.openWithFlagTx(tx, openInput, now)
            this.workflows.recomputeStatusTx(tx, current.workflowId, now)
            return {
              result: 'repaired-open-flag',
              reconciliationOpened: opened.created,
            } as const
          }

          // (iii) 5b：uncertain + 终态结论——只写证据 CAS，步骤保持 blocked_uncertain，
          // 不 settle/converge、不置重试、不开对账（lookup 是只读旁证，不是人工授权）。
          const targetState = verdict.success ? 'confirmed_succeeded' : 'confirmed_failed'
          const written = verdict.success
            ? this.attempts.markEvidenceAsRecoveryTx(
                tx,
                {
                  attemptId: current.attemptId,
                  evidence: { state: 'confirmed_succeeded' },
                  externalRef: verdict.externalRef,
                },
                now,
              )
            : this.attempts.markEvidenceAsRecoveryTx(
                tx,
                {
                  attemptId: current.attemptId,
                  evidence: { state: 'confirmed_failed', kind: verdict.failureKind },
                  externalRef: null,
                },
                now,
              )
          this.assertEvidenceWritten(written, current.attemptId, current.dispatchState, targetState)
          // 再读任意状态对账行做报告分类（open 不可能：步骤 2 已让路）
          const existing = this.reconciliations.findByKeyTx(tx, key)
          const blockedCombo: BlockedCombo = !existing
            ? 'no-row'
            : existing.resolution === targetState
              ? 'resolved-consistent'
              : 'resolved-conflict'
          this.workflows.recomputeStatusTx(tx, current.workflowId, now)
          return {
            result: 'terminal-evidence-blocked-step',
            reconciliationOpened: false,
            blockedCombo,
          } as const
        })

        report.recovered.push({
          attempt: candidate,
          result: txOutcome.result,
          reconciliationOpened: txOutcome.reconciliationOpened,
          ...(txOutcome.result === 'terminal-evidence-blocked-step'
            ? { blockedCombo: txOutcome.blockedCombo }
            : {}),
        })
      } catch (error) {
        if (isSqliteBusy(error)) {
          // §5.3：单候选隔离，本候选未留任何写入（BEGIN 失败或已 ROLLBACK），下轮重跑
          report.recovered.push({
            attempt: candidate,
            result: 'deferred-busy',
            reconciliationOpened: false,
          })
          continue
        }
        throw error
      }
    }
    return report
  }

  /**
   * §5.1 步骤 4：终态 CAS 在持 IMMEDIATE 锁、步骤 1 已重读匹配的前提下仍 0 行，
   * 等于不变量被违反（同连接无嵌套事务、无其他写者）。按内部错误抛出触发整事务
   * ROLLBACK，不静默、不计 skipped-conflict。
   */
  private assertEvidenceWritten(
    written: { outcome: 'written' } | { outcome: 'superseded'; currentState: string },
    attemptId: string,
    fromState: string,
    targetState: string,
  ): void {
    if (written.outcome === 'written') return
    throw new Error(
      `recovery 证据 CAS 不变量违反：attempt=${attemptId} 事务内重读态=${fromState}，`
      + `终态写入 ${targetState} 仍 0 行（superseded 当前态=${written.currentState}）`,
    )
  }

  /**
   * 认领后、派发前崩溃的步骤：running 但该工作流不存在任何 dispatched/uncertain attempt。
   * 只有在确认"没有其他可能的执行者/在途尝试"时才重置 ready（评审修正点）：
   * - 该步骤在租约上已过期（旧持有者不可能仍在其租约窗口内执行）；
   * - 该步骤下没有任何非终态尝试（无外呼证据）。
   */
  private resetOrphanedRunningSteps(now: Date): number {
    let count = 0
    interface OrphanRow {
      step_id: string
      workflow_id: string
      lease_until: number | null
    }
    // 租约已过期、仍 running 的步骤（原始行；是否无在途尝试需逐个查 attempt）
    const expired = this.storage
      .prepare<OrphanRow>(
        `SELECT step_id, workflow_id, lease_until FROM boss_agent_workflow_steps
          WHERE status='running' AND (lease_until IS NULL OR lease_until < ?)`,
      )
      .all(now.getTime())

    for (const row of expired) {
      const attempts = this.attempts.listByStep(row.step_id)
      const hasInFlight = attempts.some((a) =>
        ['dispatched', 'uncertain'].includes(a.dispatchState),
      )
      if (hasInFlight) continue // 有潜在外呼，交给回查，不可重置

      const changed = this.storage
        .prepare(
          `UPDATE boss_agent_workflow_steps
             SET status='ready', lease_owner=NULL, lease_until=NULL, lease_token=NULL, updated_at=?
           WHERE step_id=? AND status='running'
             AND (lease_until IS NULL OR lease_until < ?)`,
        )
        .run(now.toISOString(), row.step_id, now.getTime())
      if (changed.changes === 1) {
        count++
        this.workflows.recomputeStatus(row.workflow_id, now)
      }
    }
    return count
  }
}

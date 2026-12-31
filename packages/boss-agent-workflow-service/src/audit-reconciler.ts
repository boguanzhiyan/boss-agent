import type { BossAgentStorage } from '@boss-agent/storage'
import type { IntentRow } from './types.js'
import { IntentRepository } from './intent-repository.js'
import { WorkflowAuditRepository } from './workflow-audit-repository.js'
import { deriveStepEvents } from './audit-derivation.js'
import { compensationCombo } from './compensation-combo.js'
import { compensationUnboundGapId, openCompensationUnboundGap } from './compensation-gaps.js'

/** 04b 缺口原因词表（C 类：只报告，不凭空补造）。 */
export type AuditGapReason =
  | 'unexplained-step-terminal'
  | 'unexpected-terminal-combo'
  | 'evidence-mismatch'
  | 'data-integrity'
  | 'cancellation-stuck'
  // H3-1 §3.5：confirmed_failed 重试安全拦截（compensated/unknown 不 ready，
  // 由 evaluateRetries 拦截时实时派生，状态名不编码副作用安全）。
  | 'retry-safety-denied'
  // H3-1 §3.4：终态证据 + blocked_uncertain 步骤（行无关，不依赖对账行是否存在；
  // 组合分类 no-row/open/resolved-consistent/resolved-conflict 随 scope 留痕）
  | 'terminal-evidence-blocked-step'
  // H3-1 §3.4 C2b：已记录 resolved 决议与终态证据冲突，必须人工翻案裁决
  | 'resolved-reconciliation-evidence-conflict'
  // H3-1 §3.4 残留 (b)：对账行 resolved 但 latest attempt 仍 uncertain
  | 'resolved-reconciliation-pending-evidence'
  // H3-2 §3：实时推导（reconstructed=0）连续失败熔断；持久 gap 由
  // ExecutionEntry 在计数跨软阈值时开启，对账器不重复开（scope 区分两个推导点）。
  | 'realtime-derivation-failed'
  // H3-2 §4.5：补偿计划派生（提交后本地写）失败
  | 'compensation-plan-derivation-failed'
  // H3-2 §4.4：补偿动作结构性阻塞（无逆向绑定/契约不支持）
  | 'compensation-unbound'
  // H3-2 §7：补偿动作 blocked/uncertain 的行无关缺口（四组合扫描）
  | 'compensation-action-blocked'

export interface IntentReconcileResult {
  intentId: string
  /** 本次新写入（重建）的事件键；重复运行时为空。 */
  reconstructedEventKeys: string[]
  openedGaps: Array<{ gapId: string; reason: AuditGapReason; stepId?: string | null }>
}

interface StepFact {
  step_id: string
  status: string
}
interface AttemptFact {
  call_id: string | null
  dispatch_state: string | null
}

/**
 * 审计对账器（04b §4）：
 * - 扫描**所有已物化意图（含终态）**，终态剪枝被明确禁止；
 * - B 类事件复用 audit-derivation（与实时 tick 同一推导），reconstructed=1，
 *   event_key 唯一约束保证重复对账幂等；
 * - C 类不可重建事实只开缺口（人工 acknowledge），绝不补造业务事件；
 * - 任何写入失败向上抛出（在 recoverGlobal 的 global-recovery 租约内运行），
 *   不得把审计失败当成功。
 */
export class AuditReconciler {
  private readonly intents: IntentRepository
  private readonly audit: WorkflowAuditRepository

  constructor(private readonly storage: BossAgentStorage) {
    this.intents = new IntentRepository(storage)
    this.audit = new WorkflowAuditRepository(storage)
  }

  /** 全量对账（由持 global-recovery 租约者调用；分批参数预留）。 */
  reconcileAll(now: Date = new Date(), opts: { limit?: number } = {}): IntentReconcileResult[] {
    const out: IntentReconcileResult[] = []
    const limit = opts.limit ?? 500
    let offset = 0
    for (;;) {
      const batch = this.intents.listMaterialized({ limit, offset })
      if (batch.length === 0) break
      for (const intent of batch) out.push(this.reconcileIntent(intent, now))
      if (batch.length < limit) break
      offset += limit
    }
    return out
  }

  /** 单意图对账（实例级恢复后可调用）。 */
  reconcileIntent(intent: IntentRow, now: Date = new Date()): IntentReconcileResult {
    if (!intent.engineWorkflowId) {
      return { intentId: intent.intentId, reconstructedEventKeys: [], openedGaps: [] }
    }
    const workflowId = intent.engineWorkflowId

    // 1) B 类步骤/尝试事件重建（与实时路径同一推导；已存在的事件不重复）
    const reconstructedEventKeys = deriveStepEvents(this.storage, this.audit, workflowId, {
      intentId: intent.intentId,
      tenant: intent.tenant,
      subject: intent.subject,
    }, 1).writtenKeys

    // 1b) 对账责任事件（确定性：open/resolved 行各一键）
    const reconciliations = this.listReconciliations(workflowId)
    // H3-1 §3.4：组合分类只认 latest attempt 键的对账行，按步骤索引
    const reconsByStep = new Map<string, ReconRowForGap[]>()
    for (const recon of reconciliations) {
      const list = reconsByStep.get(recon.stepId)
      if (list) list.push(recon)
      else reconsByStep.set(recon.stepId, [recon])
    }
    for (const recon of reconciliations) {
      const created = this.audit.appendEvent({
        eventKey: `recon:${recon.reconciliationId}:${recon.status}`,
        intentId: intent.intentId,
        workflowId,
        tenant: intent.tenant,
        subject: intent.subject,
        kind: recon.status === 'resolved' ? 'RECONCILIATION_RESOLVED' : 'RECONCILIATION_OPENED',
        occurredAt: new Date(recon.status === 'resolved' ? recon.resolvedAt ?? recon.createdAt : recon.createdAt),
        reconstructed: 1,
      })
      if (created) reconstructedEventKeys.push(`recon:${recon.reconciliationId}:${recon.status}`)
    }

    // 2) C 类缺口检测（纯事实判定，不依赖事件是否已补）
    const openedGaps: IntentReconcileResult['openedGaps'] = []
    const wf = this.storage
      .prepare<{ cancel_requested: number; status: string }>(
        'SELECT cancel_requested, status FROM boss_agent_workflow_instances WHERE workflow_id=?',
      )
      .get(workflowId)
    const steps = this.storage
      .prepare<StepFact>('SELECT step_id, status FROM boss_agent_workflow_steps WHERE workflow_id=? ORDER BY seq')
      .all(workflowId)

    for (const step of steps) {
      const attempts = this.storage
        .prepare<AttemptFact>(
          'SELECT call_id, dispatch_state FROM boss_agent_workflow_attempts WHERE step_id=? ORDER BY attempt_no',
        )
        .all(step.step_id)
      const latest = attempts.at(-1)

      // data-integrity：NOT NULL/CHECK 下理论不可达，仍显式检测
      if (attempts.some((a) => a.call_id == null || a.dispatch_state == null)) {
        this.openGap(intent, step.step_id, 'data-integrity', now, openedGaps)
        continue
      }

      if (step.status === 'completed' || step.status === 'failed') {
        if (latest && ['dispatched', 'uncertain', 'not_dispatched'].includes(latest.dispatch_state!)) {
          this.openGap(intent, step.step_id, 'evidence-mismatch', now, openedGaps)
        }
      }

      if (step.status === 'failed' && (!latest || latest.dispatch_state !== 'confirmed_failed')) {
        const depFailed = this.hasFailedDependency(step.step_id)
        const deny = this.hasDenyDecision(step.step_id)
        if (!depFailed && !deny) {
          this.openGap(intent, step.step_id, 'unexplained-step-terminal', now, openedGaps)
        }
      }

      if (step.status === 'cancelled' && latest) {
        // 合法组合仅限 G11 三元组
        const g11 = wf?.cancel_requested === 1 && latest.dispatch_state === 'confirmed_failed'
        if (!g11) {
          this.openGap(intent, step.step_id, 'unexpected-terminal-combo', now, openedGaps)
        }
      }

      // H3-1 §3.4 行无关主 gap：latest attempt 已是终态证据而步骤仍 blocked_uncertain。
      // 是否存在对账行/行状态如何都不影响 gap 成立，只决定 scope 中的组合分类与
      // 修复出口（C1 no-row→reopen-legacy+dismiss；open→dismiss；
      // resolved 一致→replay；resolved 冲突→reopen-resolved）。
      if (latest) {
        const keyedRow = latest.call_id
          ? (reconsByStep.get(step.step_id) ?? []).find((r) => r.attemptCallId === latest.call_id)
          : undefined
        if (
          step.status === 'blocked_uncertain'
          && (latest.dispatch_state === 'confirmed_succeeded' || latest.dispatch_state === 'confirmed_failed')
        ) {
          const combo: BlockedComboClass = !keyedRow
            ? 'no-row'
            : keyedRow.status === 'open'
              ? 'open'
              : resolutionMatchesEvidence(keyedRow.resolution, latest.dispatch_state)
                ? 'resolved-consistent'
                : 'resolved-conflict'
          this.openGap(intent, step.step_id, 'terminal-evidence-blocked-step', now, openedGaps, `step:${combo}`)
          if (combo === 'resolved-conflict') {
            this.openGap(intent, step.step_id, 'resolved-reconciliation-evidence-conflict', now, openedGaps)
          }
        }

        // H3-1 §3.4 残留 (b)：latest attempt 仍 uncertain，但对账行已 resolved
        // （旧四段分裂提交崩溃残留）→ replay 补证据出口
        if (latest.dispatch_state === 'uncertain' && keyedRow?.status === 'resolved') {
          this.openGap(intent, step.step_id, 'resolved-reconciliation-pending-evidence', now, openedGaps)
        }
      }
    }

    // H3-2 §7：补偿动作行无关检测（blocked/uncertain 与对账四组合的并集）。
    // blocked(missing-binding) 复用生成期已开的 compensation-unbound 键（同一
    // expected_event_key，重复对账不产生新行）；其余 blocked/uncertain 开
    // compensation-action-blocked，组合分类同时进 scope 与去重键——对账行状态
    // 迁移（open→resolved-consistent/resolved-conflict）意味着人工出口改变，
    // 必须作为新缺口可见，而不是被"该动作已开过缺口"吞掉。
    for (const action of this.listCompensationActions(workflowId)) {
      if (action.state !== 'blocked' && action.state !== 'uncertain') continue
      // blocked(missing-binding) 与生成期/派发门禁同一键（compensation-gaps.ts）
      if (action.state === 'blocked' && action.blockedReason === 'missing-binding') {
        const gapId = compensationUnboundGapId(intent.intentId, action.actionId)
        if (openCompensationUnboundGap(this.storage, this.audit, workflowId, action.actionId, now)) {
          openedGaps.push({ gapId, reason: 'compensation-unbound', stepId: action.stepId })
        }
        continue
      }
      const combo = compensationCombo(this.storage, action.actionId)
      const gapId = `gap:${intent.intentId}:${action.actionId}:compensation-action-blocked:${combo}`
      const created = this.audit.openGap({
        gapId,
        intentId: intent.intentId,
        expectedEventKey: `compensation-action-blocked:${action.actionId}:${combo}`,
        scope: `compensation:${combo}`,
        reason: 'compensation-action-blocked',
        detectedAt: now,
      }, now)
      if (created) openedGaps.push({ gapId, reason: 'compensation-action-blocked', stepId: action.stepId })
    }

    // cancellation-stuck：取消中且有 blocked 步骤的对账责任已过期
    if (intent.phase === 'cancel_requested' && wf?.status === 'cancelling') {
      const overdue = this.storage
        .prepare<{ c: number }>(
          `SELECT COUNT(*) AS c FROM boss_agent_workflow_reconciliations r
             JOIN boss_agent_workflow_steps s ON s.workflow_id=r.workflow_id AND s.status='blocked_uncertain'
            WHERE r.workflow_id=? AND r.status='open' AND r.due_at < ?`,
        )
        .get(workflowId, now.getTime())
      if ((overdue?.c ?? 0) > 0) {
        this.openGap(intent, null, 'cancellation-stuck', now, openedGaps)
      }
    }

    return { intentId: intent.intentId, reconstructedEventKeys, openedGaps }
  }

  private openGap(
    intent: IntentRow,
    stepId: string | null,
    reason: AuditGapReason,
    now: Date,
    acc: IntentReconcileResult['openedGaps'],
    scopeOverride?: string,
  ): void {
    // 确定性 gap_id：与 (intent, step, reason) 三元组去重一致，重复对账不产生新行
    const gapId = `gap:${intent.intentId}:${stepId ?? 'wf'}:${reason}`
    const created = this.audit.openGap({
      gapId,
      intentId: intent.intentId,
      expectedEventKey: stepId ? `step:${stepId}:${reason}` : null,
      scope: scopeOverride ?? (stepId ? 'step' : 'workflow'),
      reason,
      detectedAt: now,
    }, now)
    if (created) acc.push({ gapId, reason, stepId })
  }

  private hasFailedDependency(stepId: string): boolean {
    const row = this.storage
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
    const hit = this.storage
      .prepare<{ c: number }>(
        `SELECT COUNT(*) AS c FROM boss_agent_workflow_steps WHERE step_id IN (${placeholders}) AND status='failed'`,
      )
      .get(...deps)
    return (hit?.c ?? 0) > 0
  }

  private hasDenyDecision(stepId: string): boolean {
    const row = this.storage
      .prepare<{ c: number }>(
        `SELECT COUNT(*) AS c FROM boss_agent_workflow_audit_events
          WHERE step_id=? AND kind='AUTHORIZATION_DECISION' AND deny_code IS NOT NULL`,
      )
      .get(stepId)
    return (row?.c ?? 0) > 0
  }

  private listCompensationActions(workflowId: string): CompensationActionFact[] {
    return this.storage
      .prepare<CompensationActionFact>(
        `SELECT action_id AS actionId, step_id AS stepId, state, blocked_reason AS blockedReason
           FROM boss_agent_workflow_compensation_actions WHERE workflow_id=? ORDER BY plan_seq DESC`,
      )
      .all(workflowId)
  }

  private listReconciliations(workflowId: string): ReconRowForGap[] {
    return this.storage
      .prepare<ReconDbForGap>(
        `SELECT reconciliation_id AS reconciliationId, status, created_at AS createdAt,
                resolved_at AS resolvedAt, step_id AS stepId, attempt_call_id AS attemptCallId,
                resolution, evidence, external_ref AS externalRef
           FROM boss_agent_workflow_reconciliations WHERE workflow_id=? ORDER BY created_at`,
      )
      .all(workflowId)
  }
}

/** §3.4 终态证据 + blocked 组合分类（随 gap scope 留痕，决定人工出口）。 */
type BlockedComboClass = 'no-row' | 'open' | 'resolved-consistent' | 'resolved-conflict'

/** H3-2 §7：补偿动作行无关检测所需的动作事实。 */
interface CompensationActionFact {
  actionId: string
  stepId: string
  state: string
  blockedReason: string | null
}

interface ReconRowForGap {
  reconciliationId: string
  status: 'open' | 'resolved'
  createdAt: string
  resolvedAt: string | null
  stepId: string
  attemptCallId: string
  resolution: string | null
  evidence: string | null
  externalRef: string | null
}

interface ReconDbForGap {
  reconciliationId: string
  status: 'open' | 'resolved'
  createdAt: string
  resolvedAt: string | null
  stepId: string
  attemptCallId: string
  resolution: string | null
  evidence: string | null
  externalRef: string | null
}

/** 已记录决议是否与终态证据一致（§3.4 C2a/C2b）。 */
function resolutionMatchesEvidence(resolution: string | null, evidenceState: string): boolean {
  if (evidenceState === 'confirmed_succeeded') return resolution === 'confirmed_succeeded'
  return resolution === 'confirmed_failed' || resolution === 'compensated'
}

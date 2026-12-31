import type { BossAgentStorage } from '@boss-agent/storage'
import {
  AttemptRepository,
  CompensationRepository,
  compensationCandidates,
  WorkflowRepository,
  type CompensationTrigger,
  type EnsurePlanResult,
} from '@boss-agent/workflow'
import { WorkflowAuditRepository } from './workflow-audit-repository.js'
import { openCompensationUnboundGap } from './compensation-gaps.js'

/**
 * H3-2 提交 1：补偿计划生成器（不含执行器、不发起任何外呼）。
 *
 * 两个触发点（冻结设计 §4.5）：
 *  - 工作流失败终止（ensureForFailure）：在 tick 提交后由 ExecutionEntry 调用；
 *  - 取消（gateCancelConvergence）：在取消收敛只读回查之后、convergeCancel 之前，
 *    执行六步门的本地部分（在途闸门 / 幂等生成 / 等待补偿）。
 *
 * 计划与全部动作在 CompensationRepository.ensurePlan 的单事务内生成，
 * 崩溃不留"判了要补但计划缺失"。
 */
export class CompensationPlanService {
  private readonly engineWorkflows: WorkflowRepository
  private readonly attempts: AttemptRepository
  private readonly plans: CompensationRepository
  private readonly audit: WorkflowAuditRepository

  constructor(
    private readonly storage: BossAgentStorage,
    /** 已绑定逆向工具集合；生产装配本期为空（动作 blocked/missing-binding）。 */
    private readonly compensationTools: ReadonlySet<string> = new Set(),
  ) {
    this.engineWorkflows = new WorkflowRepository(storage)
    this.attempts = new AttemptRepository(storage)
    this.plans = new CompensationRepository(storage)
    this.audit = new WorkflowAuditRepository(storage)
  }

  /** 枚举一个工作流当前合格、且尚无补偿动作的副作用（§4.2）。 */
  pendingCandidates(workflowId: string) {
    const wf = this.engineWorkflows.getWorkflow(workflowId)
    if (!wf) return []
    const steps = this.engineWorkflows.listSteps(workflowId)
    const latest = new Map(
      steps.map((s) => {
        const list = this.attempts.listByStep(s.stepId)
        return [s.stepId, list.at(-1) ?? null]
      }),
    )
    const existing = new Set(
      this.plans.getPlanByWorkflow(workflowId)
        ? this.plans.listActionsByWorkflow(workflowId).map((a) => a.originalAttemptCallId)
        : [],
    )
    return compensationCandidates(wf, steps, latest, existing)
  }

  /**
   * 失败终止后幂等生成计划。无合格副作用→null（只读流程失败行为不变）。
   * 生成成功补一条可重建的 COMPENSATION_PLANNED 事件（best-effort，失败不阻断）。
   */
  ensureForFailure(
    workflowId: string,
    intentId: string,
    tenant: string,
    subject: string,
    now: Date = new Date(),
  ): EnsurePlanResult | null {
    return this.ensureWithTrigger(workflowId, intentId, tenant, subject, 'failure', 'system', '失败终止后', now)
  }

  /**
   * 调试/运维手动生成（§4.5-3，仅调试装配可达，权限 workflow:compensate 在服务层现判）。
   * 正式 API 不提供凭空生成——正式环境的计划只来自失败终止与取消两个真实触发点。
   * 幂等：已有计划时只补缺失动作（§5.1 每工作流至多一个计划）。
   */
  ensureManual(
    workflowId: string,
    intentId: string,
    tenant: string,
    subject: string,
    now: Date = new Date(),
  ): EnsurePlanResult | null {
    return this.ensureWithTrigger(workflowId, intentId, tenant, subject, 'manual', subject, '人工触发', now)
  }

  private ensureWithTrigger(
    workflowId: string,
    intentId: string,
    tenant: string,
    subject: string,
    trigger: CompensationTrigger,
    createdBy: string,
    reasonLabel: string,
    now: Date,
  ): EnsurePlanResult | null {
    const candidates = this.pendingCandidates(workflowId)
    const result = this.ensure(workflowId, trigger, createdBy, candidates, now)
    if (result) {
      this.engineWorkflows.recomputeStatus(workflowId, now)
      this.openUnboundGaps(workflowId, result, now)
    }
    if (result?.created) {
      try {
        this.audit.appendEvent({
          eventKey: `comp-plan:${result.plan.planId}`,
          intentId,
          workflowId,
          tenant,
          subject,
          kind: 'COMPENSATION_PLANNED',
          occurredAt: now,
          message: `${reasonLabel}生成补偿计划（${result.actionsAdded} 个动作；blocked=${result.blocked}）`,
        })
      } catch {
        // 可由下轮审计对账重建（B 类），不阻断状态机
      }
    }
    return result
  }

  /**
   * 取消-补偿门（§4.5-2 步骤 1–4 的本地判定）：
   *  返回 'inflight'  仍有 dispatched/uncertain 正向尝试 → 本轮不收敛、不生成；
   *  返回 'compensating' 已幂等生成计划，存在待补偿动作 → 不允许到 cancelled；
   *  返回 'clear'      无在途、无待补偿副作用（可能无副作用，或计划已全 revoked/skipped）。
   */
  gateCancelConvergence(workflowId: string, now: Date = new Date()): 'inflight' | 'compensating' | 'clear' {
    const inflight = this.storage
      .prepare<{ c: number }>(
        `SELECT COUNT(*) AS c FROM boss_agent_workflow_attempts
          WHERE workflow_id=? AND dispatch_state IN ('dispatched','uncertain')`,
      )
      .get(workflowId)?.c ?? 0
    if (inflight > 0) return 'inflight'

    const candidates = this.pendingCandidates(workflowId)
    let generated = false
    let result: ReturnType<CompensationRepository['ensurePlan']> = null
    if (candidates.length > 0) {
      result = this.ensure(workflowId, 'cancellation', 'system', candidates, now)
      generated = result !== null
    }
    const plan = this.plans.getPlanByWorkflow(workflowId)
    if (!plan) return 'clear'
    if (generated && result) {
      this.engineWorkflows.recomputeStatus(workflowId, now)
      this.openUnboundGaps(workflowId, result, now)
    }
    const actions = this.plans.listActions(plan.planId)
    const allDone = actions.every((a) => a.state === 'revoked' || a.state === 'skipped')
    return allDone ? 'clear' : 'compensating'
  }

  private ensure(
    workflowId: string,
    trigger: CompensationTrigger,
    createdBy: string,
    candidates: ReturnType<CompensationPlanService['pendingCandidates']>,
    now: Date,
  ): EnsurePlanResult | null {
    return this.plans.ensurePlan({
      workflowId,
      trigger,
      createdBy,
      candidates,
      bindingAvailable: (tool) => this.compensationTools.has(tool),
      resolveArguments: (step) => {
        const decl = step.compensation
        if (!decl) return null
        if (decl.argumentsFromInput) return step.inputJson ?? null
        return decl.arguments === undefined ? null : JSON.stringify(decl.arguments)
      },
    }, now)
  }

  /**
   * 为本次生成的 blocked(missing-binding) 动作开确定性 compensation-unbound gap。
   * 幂等键含 actionId，重复生成不重复开；找不到意图（纯引擎夹具）时跳过。
   */
  private openUnboundGaps(workflowId: string, result: EnsurePlanResult, now: Date): void {
    if (!result.created) return
    for (const action of this.plans.listActionsByWorkflow(workflowId)) {
      if (action.state !== 'blocked' || action.blockedReason !== 'missing-binding') continue
      // 键与派发门禁/对账器同一事实源（compensation-gaps.ts），不重复开。
      openCompensationUnboundGap(this.storage, this.audit, workflowId, action.actionId, now)
    }
  }
}

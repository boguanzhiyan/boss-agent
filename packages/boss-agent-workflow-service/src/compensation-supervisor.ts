import type { BossAgentStorage } from '@boss-agent/storage'
import {
  CompensationRepository,
  CompensationExecutor,
  COMPENSATION_MAX_ATTEMPTS,
  type CompensationCaller,
  type CompensationAction,
} from '@boss-agent/workflow'
import { WorkflowRepository } from '@boss-agent/workflow'
import { WorkflowAuditRepository } from './workflow-audit-repository.js'
import { openCompensationUnboundGap } from './compensation-gaps.js'

/**
 * 补偿调度通道（H3-2 §6.3）。Worker.tickAll 在取消收敛之后、普通候选之前
 * 调一次 runPass：
 *
 *  - 派发前绑定门禁（评审问题 4/5）：每个待执行动作在产生任何外呼之前查同一张
 *    逆向绑定注册表；无绑定 → 不发起 HTTP，动作 blocked(missing-binding) + gap。
 *    与计划生成期门禁、恢复器、人工 retry 共用一张表，无一可绕过；
 *  - 严格逆序：listDispatchable 的 SQL 保证"同计划内更大 plan_seq 未 revoked
 *    时不派发本动作"；
 *  - 一次确认只授权一次外呼：ready 动作被领取即 dispatched，不会重复授权；
 *  - 有界自动重试：仅 failed_no_side_effect 且 attempt_count<3 重新 ready，
 *    uncertain/blocked 绝不自动重试；
 *  - 无 caller（生产装配）：不构造执行器，零外呼（动作在生成期已 blocked）。
 *
 * 重试上限常量 COMPENSATION_MAX_ATTEMPTS 定义在 @boss-agent/workflow 仓储层（与人工重试
 * 共用同一事实源），此处仅转出以保持既有导入路径。
 */
export { COMPENSATION_MAX_ATTEMPTS }

export interface CompensationSupervisorDeps {
  storage: BossAgentStorage
  /** 补偿外呼绑定；缺省=生产装配，无任何逆向调用。 */
  caller?: CompensationCaller | null
  /**
   * 逆向工具绑定注册表。注入 caller 时必须同时提供（否则构造期抛错）：
   * 没有"静默回退到某个 caller"的路径，绑定门禁是外呼前的必经代码。
   */
  compensationTools?: ReadonlySet<string>
  plans?: CompensationRepository
  audit?: WorkflowAuditRepository
  /** 动作租约 owner（worker-loop lease owner）。 */
  owner: string
  leaseMs?: number
}

export interface CompensationPassResult {
  revoked: string[]
  retried: string[]
  uncertain: string[]
  blocked: string[]
  superseded: string[]
  failed: Array<{ actionId: string; error: string }>
}

export class CompensationSupervisor {
  private readonly plans: CompensationRepository
  private readonly audit: WorkflowAuditRepository
  private readonly bindings: ReadonlySet<string>
  private readonly executor: CompensationExecutor | null

  constructor(private readonly deps: CompensationSupervisorDeps) {
    this.plans = deps.plans ?? new CompensationRepository(deps.storage)
    this.audit = deps.audit ?? new WorkflowAuditRepository(deps.storage)
    this.bindings = deps.compensationTools ?? new Set()
    if (deps.caller && deps.compensationTools === undefined) {
      // fail-closed：装配方必须显式声明绑定表，不允许"有 caller 但没注册表"的
      // 隐式全放行，也不允许静默退化成零外呼却看不出原因。
      throw new Error('CompensationSupervisor: 注入 compensationCaller 时必须同时提供 compensationTools 绑定注册表')
    }
    this.executor = deps.caller
      ? new CompensationExecutor(deps.storage, deps.caller, {
          plans: this.plans,
          workflows: new WorkflowRepository(deps.storage),
          leaseMs: deps.leaseMs,
        })
      : null
  }

  /** 一轮补偿派发（同步推进到本轮可终结的动作；每动作至多一次外呼）。 */
  async runPass(now: Date = new Date()): Promise<CompensationPassResult> {
    const out: CompensationPassResult = { revoked: [], retried: [], uncertain: [], blocked: [], superseded: [], failed: [] }
    if (!this.executor) return out // 生产无绑定：零外呼

    // 先处理上一轮无副作用失败的有界重试：CAS→ready（不重复确认、同幂等键）
    for (const action of this.plans.listRetryable(COMPENSATION_MAX_ATTEMPTS)) {
      this.storageTx((tx) => this.plans.rearmForRetryTx(tx, action.actionId, COMPENSATION_MAX_ATTEMPTS, now))
      out.retried.push(action.actionId)
    }

    // 逆序派发：每次完成后重新查询，使"前序 revoked 后立即可派发下一动作"
    // 在同一轮内链式推进（与正向 scheduler 的多步 tick 同理），但每动作至多一次外呼。
    let guard = 0
    while (guard++ < 128) {
      const [action] = this.plans.listDispatchable(now)
      if (!action) break
      // 派发门禁：无有效逆向绑定 → blocked + gap，绝不外呼（§6.3/§6.5）。
      if (!this.bindings.has(action.reverseTool)) {
        this.blockUnbound(action, now)
        out.blocked.push(action.actionId)
        continue
      }
      // eslint-disable-next-line no-await-in-loop
      await this.dispatchOne(action, now, out)
    }

    // 无副作用失败但已超限：blocked(exhausted)
    this.markExhausted(now)
    return out
  }

  /** 派发门禁：动作置 blocked(missing-binding)、重算计划、开补偿缺口（幂等）。 */
  private blockUnbound(action: CompensationAction, now: Date): void {
    this.storageTx((tx) => {
      if (!this.plans.blockActionTx(tx, action.actionId, 'missing-binding', now)) return
      this.plans.refreshPlanStatusTx(tx, action.planId, now)
      new WorkflowRepository(this.deps.storage).recomputeStatusTx(tx, action.workflowId, now)
    })
    openCompensationUnboundGap(this.deps.storage, this.audit, action.workflowId, action.actionId, now)
  }

  private async dispatchOne(action: CompensationAction, now: Date, out: CompensationPassResult): Promise<void> {
    try {
      const r = await this.executor!.execute(action.actionId, this.deps.owner, { now })
      if (r.compensationEvidenceSuperseded) {
        out.superseded.push(action.actionId)
        return
      }
      if (r.outcome === 'revoked') out.revoked.push(action.actionId)
      else if (r.outcome === 'uncertain') out.uncertain.push(action.actionId)
      // failed_no_side_effect：本轮不外呼；下一轮由 listRetryable 决定是否 rearm
      // （有界重试 D9），超限则 markExhausted→blocked(exhausted)。
    } catch (error) {
      out.failed.push({ actionId: action.actionId, error: error instanceof Error ? error.message : String(error) })
    }
  }

  /** 无副作用失败且 attempt_count 已达上限的动作→blocked(exhausted)。 */
  private markExhausted(now: Date): void {
    const exhausted = this.deps.storage
      .prepare<{ action_id: string }>(
        `SELECT action_id FROM boss_agent_workflow_compensation_actions
          WHERE state='failed_no_side_effect' AND attempt_count >= ?`,
      )
      .all(COMPENSATION_MAX_ATTEMPTS)
    if (exhausted.length === 0) return
    this.storageTx((tx) => {
      for (const row of exhausted) this.plans.markExhaustedTx(tx, row.action_id, now)
    })
  }

  private storageTx(fn: (tx: import('@boss-agent/audit').Tx) => void): void {
    this.deps.storage.transaction((tx) => fn(tx as import('@boss-agent/audit').Tx))
  }
}

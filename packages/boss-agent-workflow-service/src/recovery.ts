import { randomUUID } from 'node:crypto'
import type { CallerContext } from '@boss-agent/contracts'
import type { BossAgentStorage } from '@boss-agent/storage'
import {
  AttemptRepository,
  ReconciliationRepository,
  WorkflowRecoveryService,
  WorkflowRepository,
  type OutcomeLookup,
  type RecoveryReport,
} from '@boss-agent/workflow'
import { WorkflowServiceError } from './errors.js'
import { IntentRepository } from './intent-repository.js'
import { WorkflowAuditRepository } from './workflow-audit-repository.js'
import { WorkerLeaseRepository, type AcquiredLease } from './lease-repository.js'
import { MaterializationReconciler } from './materialization.js'
import { AuditReconciler, type IntentReconcileResult } from './audit-reconciler.js'
import { CompensationPlanService } from './compensation-plan-service.js'
import { CompensationRecoveryService } from './compensation-recovery.js'
import { reconcileApprovals, type ApprovalReconcileResult } from './approval-reconcile.js'

export interface InstanceRecoveryReport {
  intentId: string
  engineWorkflowId: string | null
  phase: string
  engineStatus: string | null
  engine: RecoveryReport | null
  audit: IntentReconcileResult | null
}

export interface GlobalRecoveryReport {
  leaseOwner: string
  engine: RecoveryReport
  materialized: Array<{ intentId: string; phase: string }>
  cancelConverged: string[]
  approvals: ApprovalReconcileResult
  audit: IntentReconcileResult[]
  /** H3-2：补偿动作恢复结果（孤儿回收 + 在途补偿尝试回查）。 */
  compensation?: unknown
}

export interface RecoveryDeps {
  storage: BossAgentStorage
  /** 按外部系统提供只读回查；阶段 B 无契约时传 null（uncertain+对账）。 */
  lookup: OutcomeLookup | null
  externalSystem?: string
  reconcileDueInMs?: number
  reconciler: MaterializationReconciler
  /** H3-2：逆向工具绑定集合（缺省空集=生产装配，补偿动作 blocked）。 */
  compensationTools?: ReadonlySet<string>
}

/**
 * 两级恢复（06 §2/§3.2）：
 * - recoverInstance：仅处理一个意图。引擎恢复用 onlyCallIds 限定该实例全部 callId，
 *   绝不全库扫描；含该意图的物化对账与取消收敛。
 * - recoverGlobal：启动钩子/运维入口；global-recovery 租约单并发；全量引擎恢复 +
 *   滞留物化接管 + 所有 cancel_requested 的取消收敛。
 */
export class RecoveryService {
  private readonly storage: BossAgentStorage
  private readonly intents: IntentRepository
  private readonly audit: WorkflowAuditRepository
  private readonly engineWorkflows: WorkflowRepository
  private readonly attempts: AttemptRepository
  private readonly reconciliations: ReconciliationRepository
  private readonly leases: WorkerLeaseRepository
  private readonly lookup: OutcomeLookup | null
  private readonly externalSystem: string
  private readonly dueInMs: number
  private readonly materializationReconciler: MaterializationReconciler
  private readonly auditReconciler: AuditReconciler
  private readonly compensationPlans: CompensationPlanService

  constructor(deps: RecoveryDeps) {
    this.storage = deps.storage
    this.intents = new IntentRepository(deps.storage)
    this.audit = new WorkflowAuditRepository(deps.storage)
    this.engineWorkflows = new WorkflowRepository(deps.storage)
    this.attempts = new AttemptRepository(deps.storage)
    this.reconciliations = new ReconciliationRepository(deps.storage)
    this.leases = new WorkerLeaseRepository(deps.storage)
    this.lookup = deps.lookup
    this.externalSystem = deps.externalSystem ?? 'default'
    this.dueInMs = deps.reconcileDueInMs ?? 24 * 60 * 60 * 1000
    this.materializationReconciler = deps.reconciler
    this.auditReconciler = new AuditReconciler(deps.storage)
    this.compensationPlans = new CompensationPlanService(deps.storage, deps.compensationTools ?? new Set())
  }

  // ── 实例级（调试 :id/recover；禁止全库扫描）────────────────────────────

  async recoverInstance(intentId: string, caller: CallerContext, now: Date = new Date()): Promise<InstanceRecoveryReport> {
    const intent = this.intents.getInTenant(intentId, caller.tenant)
    if (!intent) throw new WorkflowServiceError('wf-not-found', 'workflow not found')

    // 1. 滞留物化（仅过期才接管；未过期跳过）
    if (intent.phase === 'materializing') {
      this.materializationReconciler.reconcileStale(now)
    }

    let engine: RecoveryReport | null = null
    const reloaded = this.intents.get(intentId)!
    if (reloaded.engineWorkflowId) {
      // 2. 引擎恢复：onlyCallIds 限定为本实例全部 callId（禁止全库扫描）
      const scopedCallIds = this.storage
        .prepare<{ call_id: string }>('SELECT call_id FROM boss_agent_workflow_attempts WHERE workflow_id=?')
        .all(reloaded.engineWorkflowId)
        .map((r) => r.call_id)
      const engineRecovery = new WorkflowRecoveryService(
        this.storage,
        this.engineWorkflows,
        this.attempts,
        this.reconciliations,
        this.lookup,
      )
      engine = await engineRecovery.recoverAsync({
        externalSystem: this.externalSystem,
        dueAt: now.getTime() + this.dueInMs,
        now,
        onlyCallIds: scopedCallIds,
      })

      // 3. 取消收敛
      if (reloaded.phase === 'cancel_requested') {
        this.convergeCancel(reloaded.engineWorkflowId, now)
      }
    }

    const finalIntent2 = this.intents.get(intentId)!
    let audit: IntentReconcileResult | null = null
    if (finalIntent2.engineWorkflowId) {
      // H1：审批实体/事件对账（限定本实例；重建路径 reconstructed=1）
      reconcileApprovals(this.storage, this.audit, now, {
        workflowId: finalIntent2.engineWorkflowId,
        reconstructed: 1,
      })
      audit = this.auditReconciler.reconcileIntent(finalIntent2, now)
    }

    return {
      intentId,
      engineWorkflowId: finalIntent2.engineWorkflowId,
      phase: finalIntent2.phase,
      engineStatus: finalIntent2.engineWorkflowId
        ? this.engineWorkflows.getWorkflow(finalIntent2.engineWorkflowId)?.status ?? null
        : null,
      engine,
      audit,
    }
  }

  /**
   * 系统身份的单意图取消收敛（Worker 稳态轮询用）：
   * 不做租户过滤（Worker 已持 worker-loop 租约、按系统职责运行），对该实例
   * 的全部 callId 做只读回查后 convergeCancel。无在途/证据可达时到 cancelled；
   * 无查询契约或结果不确定时保持 cancel_requested（不伪造成功）。
   */
  async convergeCancelRequested(intentId: string, now: Date = new Date()): Promise<'cancelled' | 'pending'> {
    const intent = this.intents.get(intentId)
    if (!intent || intent.phase !== 'cancel_requested' || !intent.engineWorkflowId) return 'pending'

    const scopedCallIds = this.storage
      .prepare<{ call_id: string }>('SELECT call_id FROM boss_agent_workflow_attempts WHERE workflow_id=?')
      .all(intent.engineWorkflowId)
      .map((r) => r.call_id)

    const engineRecovery = new WorkflowRecoveryService(
      this.storage,
      this.engineWorkflows,
      this.attempts,
      this.reconciliations,
      this.lookup,
    )
    await engineRecovery.recoverAsync({
      externalSystem: this.externalSystem,
      dueAt: now.getTime() + this.dueInMs,
      now,
      onlyCallIds: scopedCallIds,
    })

    // H3-2 §4.5-2 取消-补偿门：有在途/未决尝试时本轮不收敛；已生效写副作用
    // 幂等生成补偿计划，计划未全部 revoked/skipped 前不允许到 cancelled。
    const gate = this.compensationPlans.gateCancelConvergence(intent.engineWorkflowId, now)
    if (gate !== 'clear') return 'pending'

    this.convergeCancel(intent.engineWorkflowId, now)

    const after = this.intents.get(intentId)
    return after?.phase === 'cancelled' ? 'cancelled' : 'pending'
  }

  /**
   * 系统身份的全量取消收敛（启动恢复 recoverGlobal 已覆盖；此方法供需要
   * 在 worker-loop 租约内显式重跑的场景，不另开 global-recovery 锁）。
   */
  async convergeAllCancelRequested(now: Date = new Date()): Promise<string[]> {
    const converged: string[] = []
    for (const intent of this.intents.listByPhase('cancel_requested')) {
      const outcome = await this.convergeCancelRequested(intent.intentId, now)
      if (outcome === 'cancelled') converged.push(intent.intentId)
    }
    return converged
  }

  // ── 全局（启动钩子/运维入口；租约单并发）──────────────────────────────

  async recoverGlobal(caller: CallerContext, now: Date = new Date()): Promise<GlobalRecoveryReport> {
    const lease = this.leases.acquire('global-recovery', now, 30_000, 'global-recovery')
    if (!lease) throw new WorkflowServiceError('wf-recover-busy', 'global recovery already running')
    try {
      // 1. 全量引擎恢复（启动身份；无查询契约→uncertain+对账）
      const engineRecovery = new WorkflowRecoveryService(
        this.storage,
        this.engineWorkflows,
        this.attempts,
        this.reconciliations,
        this.lookup,
      )
      this.leases.renew(lease, now, 30_000)
      const engine = await engineRecovery.recoverAsync({
        externalSystem: this.externalSystem,
        dueAt: now.getTime() + this.dueInMs,
        now,
      })

      // 2. 滞留物化接管
      this.leases.renew(lease, now, 30_000)
      const materialized = this.materializationReconciler.reconcileStale(now)

      // 3. cancel_requested 收敛（审计事件统一由第 4 步对账重建）。
      //    H3-2：取消-补偿门——有在途/已生效写副作用时不收敛到 cancelled。
      this.leases.renew(lease, now, 30_000)
      const cancelConverged: string[] = []
      for (const intent of this.intents.listByPhase('cancel_requested')) {
        if (!intent.engineWorkflowId) continue
        const gate = this.compensationPlans.gateCancelConvergence(intent.engineWorkflowId, now)
        if (gate !== 'clear') continue
        const before = this.engineWorkflows.getWorkflow(intent.engineWorkflowId)?.status
        this.convergeCancel(intent.engineWorkflowId, now)
        const after = this.engineWorkflows.getWorkflow(intent.engineWorkflowId)?.status
        if (before !== 'cancelled' && after === 'cancelled') cancelConverged.push(intent.intentId)
      }

      // 3.5 H3-2：补偿恢复（孤儿动作回收 + dispatched 补偿尝试只读回查；
      //     生产无 lookup 时只能到 uncertain+对账，绝不发起撤销 HTTP）。
      this.leases.renew(lease, now, 30_000)
      const compensation = await new CompensationRecoveryService(this.storage, null, {
        workflows: this.engineWorkflows,
      }).recoverAll(now)

      // 4. H1 审批实体对账：pending 重建、取消的 gate 置 cancelled、
      //    REQUESTED/CANCELLED 推导与三类缺口检查（重建路径 reconstructed=1）
      this.leases.renew(lease, now, 30_000)
      const approvals = reconcileApprovals(this.storage, this.audit, now, { reconstructed: 1 })

      // 5. 全量审计对账：所有已物化意图（含终态），B 类重建 + C 类缺口
      this.leases.renew(lease, now, 30_000)
      const audit = this.auditReconciler.reconcileAll(now)
      void caller

      return { leaseOwner: lease.owner, engine, materialized, cancelConverged, approvals, audit, compensation }
    } finally {
      this.leases.release(lease)
    }
  }

  /**
   * 取消收敛：requestCancel（幂等；含 G11 对 confirmed_failed 的同事务收敛）
   * 后由调用方先跑引擎恢复；引擎到达 cancelled 则 T8 + CANCELLED 审计。
   * 本方法只做 requestCancel 与 T8，证据回查在调用前完成。
   */
  convergeCancel(engineWorkflowId: string, now: Date): void {
    this.engineWorkflows.requestCancel(engineWorkflowId, now)
    const wf = this.engineWorkflows.getWorkflow(engineWorkflowId)
    if (wf?.status !== 'cancelled') return
    // H1：gate 已随 requestCancel 置 cancelled，审批行与 APPROVAL_CANCELLED 是
    // 提交后推导（契约 §8.1-B），此处补一次，避免收敛后实体长期停在 pending。
    reconcileApprovals(this.storage, this.audit, now, { workflowId: engineWorkflowId, reconstructed: 1 })
    const intent = this.intents.getByEngineWorkflowId(engineWorkflowId)
    if (!intent || intent.phase !== 'cancel_requested') return
    this.storage.transaction((tx) => {
      const cas = this.intents.casPhaseTx(tx, intent.intentId, 'cancel_requested', 'cancelled')
      if (cas.changed) {
        this.audit.appendEventTx(tx, {
          eventKey: `lifecycle:${intent.intentId}:cancelled`,
          intentId: intent.intentId,
          workflowId: engineWorkflowId,
          tenant: intent.tenant,
          subject: intent.subject,
          kind: 'WORKFLOW_CANCELLED',
          occurredAt: now,
        })
      }
    })
  }

  /** 供启动钩子/测试显式使用的租约仓储。 */
  get leaseRepository(): WorkerLeaseRepository {
    return this.leases
  }
}

export function recoveryLeaseOwner(): string {
  return `startup:${process.pid ?? 0}:${randomUUID()}`
}
export type { AcquiredLease }

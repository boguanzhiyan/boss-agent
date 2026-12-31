import type { CallerContext } from '@boss-agent/contracts'
import { canonicalHash, BOSS_AGENT_TOOL_KIND } from '@boss-agent/contracts'
import type { BossAgentStorage } from '@boss-agent/storage'
import {
  AttemptRepository,
  ReconciliationRepository,
  StepExecutor,
  WorkflowRepository,
  WorkflowScheduler,
  type ComputeRegistry,
  type ExternalCaller,
  type StepAuthorizer,
  type TickResult,
} from '@boss-agent/workflow'
import { WorkflowServiceError } from './errors.js'
import { IntentRepository } from './intent-repository.js'
import { WorkflowAuditRepository } from './workflow-audit-repository.js'
import {
  DerivationFailureRepository,
  type DerivationScope,
} from './derivation-failure.js'
import { CompensationPlanService } from './compensation-plan-service.js'
import { ApprovalRepository, type ApprovalRow } from './approval-repository.js'
import type { BusinessPreconditionValidator } from './business-precondition.js'
import { AuditingStepAuthorizer } from './auditing-authorizer.js'
import { deriveStepEvents } from './audit-derivation.js'
import { reconcileApprovals } from './approval-reconcile.js'

export type ExecutionMode = 'debug-tick' | 'worker'

export interface ExecutionEntryDeps {
  storage: BossAgentStorage
  externalCaller: ExternalCaller
  /**
   * 逐步授权器：可为固定实例（调试显式放行），或按每次 tick 的 CallerContext
   * 现构造的工厂（阶段 E 治理授权，确保用该次 JWT 身份逐步现判）。
   */
  authorizer: StepAuthorizer | ((caller: CallerContext) => StepAuthorizer)
  leaseMs?: number
  /** 纯计算节点注册表（compute 步骤按 toolName 查 handler）；缺省为空。 */
  computes?: ComputeRegistry
  /**
   * H3-1：executor uncertain 证据同事务开启的对账责任配置。
   * 缺省 externalSystem='default'、期限 24h（与 RecoveryService 同款默认）。
   */
  reconciliation?: { externalSystem?: string; reconcileDueInMs?: number }
  /**
   * H3-2：已绑定逆向（补偿）工具集合。缺省空集（生产装配）：计划仍生成，
   * 但动作直接 blocked(missing-binding)，不经过确认通道；测试装配可注入。
   */
  compensationTools?: ReadonlySet<string>
  /**
   * H2：步骤租约的执行者标识（写入 boss_agent_workflow_steps.lease_owner）。
   *
   * 必须是**执行权持有者**（Worker 租约 owner），不能是业务主体。此前用
   * `caller.subject`，导致同一发起人的两次 claim 在租约未过期时即可互相抢占
   * （claimStep 的 `OR lease_owner=?` 分支），跨进程时把在途 attempt 变成孤儿。
   *
   * 缺省（调试 tick）回退到 caller.subject，保持既有单进程行为与测试兼容；
   * Worker 必须显式注入自己的 lease owner。
   */
  executionOwner?: string | ((caller: CallerContext) => string)
  /**
   * H2：执行权自检（生产装配传 `WorkerLeaseRepository.isOwnerHeld`）。
   *
   * 为什么步骤租约不够：`claimStep` 只在**认领那一刻**校验步骤租约，挡得住
   * "两个执行者抢同一步骤"，挡不住"一个已经失去 worker-loop 租约的执行者
   * 继续认领并派发新步骤"。注入后每个 tick 与每个步骤派发前都会校验，
   * 失租即原地停止，不产生状态迁移与外部副作用。
   *
   * 缺省（调试 tick / 单进程测试）不校验，保持既有语义。
   */
  executionLeaseGuard?: (owner: string, now: Date) => boolean
  /**
   * D-4：业务前提复核登记表（toolName → validator，装配期显式登记）。
   * 裁决 fail-closed：进入派发路径的 kind=write 步骤缺登记/校验器不可用/
   * 结果不确定一律拒派发；读步骤不校验。缺省空表仅在"无获准写派发能力"时合法。
   */
  businessPreconditions?: ReadonlyMap<string, BusinessPreconditionValidator>
}

export interface TickView {
  intentId: string
  phase: string
  engineStatus: string | null
  terminal: boolean
  tick: TickResult
  auditKeys: string[]
}

const ENGINE_TERMINAL = new Set(['succeeded', 'failed', 'cancelled'])

/**
 * 唯一 runTick 入口（06 §2.1）。调试 tick、未来 Worker 只允许经此推进：
 *  1. 行级授权（租户）；
 *  2. phase 闸（仅 started 正常推进；cancel_requested/cancelled 不执行新步骤）；
 *  3. per-intent 进程内互斥（单实例部署；跨进程正确性属阶段 G）；
 *  4. 每步经 AuditingStepAuthorizer 现判（内层默认 deny；判定先落审计，写失败即拒）；
 *  5. runTick 后推导 B 类审计事件。
 * 终态只以 engineStatus ∈ {succeeded,failed,cancelled} 判定，不信 TickResult.terminal
 * （引擎对 cancelRequested 也返回 terminal=true，04c §3）。
 */
export class ExecutionEntry {
  private readonly storage: BossAgentStorage
  private readonly intents: IntentRepository
  private readonly audit: WorkflowAuditRepository
  private readonly engineWorkflows: WorkflowRepository
  private readonly attempts: AttemptRepository
  private readonly scheduler: WorkflowScheduler
  private readonly authorizerSpec: StepAuthorizer | ((caller: CallerContext) => StepAuthorizer)
  private readonly ownerSpec: string | ((caller: CallerContext) => string) | undefined
  /** H2：可撤销的执行权自检（Worker 持锁期间安装、失租/停机时撤销）。 */
  private leaseGuardRef: ((owner: string, now: Date) => boolean) | undefined
  /** H3-2：实时推导连续失败计数（独立事务记录，见 derivation-failure.ts）。 */
  private readonly derivationFailures: DerivationFailureRepository
  /** ADR-0004 D7：审批有效性 guard 的审批仓储。 */
  private readonly approvals: ApprovalRepository
  /** D-4：业务前提复核登记表（缺省空表=无获准写派发能力之外的写步骤一律拒派发）。 */
  private readonly businessPreconditions: ReadonlyMap<string, BusinessPreconditionValidator>
  /** H3-2：补偿计划生成器（提交后派生；本期无执行器、无外呼）。 */
  private readonly compensationPlans: CompensationPlanService
  private readonly busy = new Set<string>()

  constructor(deps: ExecutionEntryDeps) {
    this.storage = deps.storage
    this.intents = new IntentRepository(deps.storage)
    this.audit = new WorkflowAuditRepository(deps.storage)
    this.derivationFailures = new DerivationFailureRepository(deps.storage)
    this.approvals = new ApprovalRepository(deps.storage)
    this.businessPreconditions = deps.businessPreconditions ?? new Map()
    this.compensationPlans = new CompensationPlanService(deps.storage, deps.compensationTools ?? new Set())
    const engineWorkflows = new WorkflowRepository(deps.storage)
    this.engineWorkflows = engineWorkflows
    this.attempts = new AttemptRepository(deps.storage)
    const reconciliations = new ReconciliationRepository(deps.storage)
    const executor = new StepExecutor(
      engineWorkflows,
      this.attempts,
      deps.externalCaller,
      {
        storage: deps.storage,
        repo: reconciliations,
        externalSystem: deps.reconciliation?.externalSystem ?? 'default',
        dueInMs: deps.reconciliation?.reconcileDueInMs ?? 24 * 60 * 60 * 1000,
      },
      deps.leaseMs ?? 60_000,
      deps.computes ?? new Map(),
    )
    this.authorizerSpec = deps.authorizer
    this.ownerSpec = deps.executionOwner
    this.leaseGuardRef = deps.executionLeaseGuard
    // 授权器在 runTick 选项按调用方现传（guardedForCaller）；构造器不固定身份
    this.scheduler = new WorkflowScheduler(engineWorkflows, this.attempts, reconciliations, executor)
  }

  /**
   * 步骤租约 owner：H2 起为执行权持有者（Worker lease owner）；
   * 未注入时回退 caller.subject（调试 tick / 既有单进程测试）。
   */
  private executionOwner(caller: CallerContext): string {
    if (typeof this.ownerSpec === 'function') return this.ownerSpec(caller)
    return this.ownerSpec ?? caller.subject
  }

  /**
   * H2：安装执行权自检（Worker 在拿到 worker-loop 租约后调用）。
   *
   * 不放在构造器里是因为执行权在运行时才存在：Worker 先构造 ExecutionEntry、
   * 启动后才抢到租约。传 null 表示撤销（失租/停机），此后 Worker 路径一律拒绝推进。
   */
  setExecutionLeaseGuard(guard: ((owner: string, now: Date) => boolean) | null): void {
    this.leaseGuardRef = guard ?? undefined
  }

  /**
   * ADR-0004 D7：审批有效性派发前校验（被 approval-gate 守护的写步骤）。
   * 四点：最新 attempt 决议=approved、未过期、快照一致、实例未终态（ADR §7）。
   * 快照比对直接用调度器刚解析出的物化参数（canonicalHash 同源），不需要二次解析。
   * D-3 读取口径：写步骤存在 re-confirmation 行时以其最新 attempt 为准
   * （新参数对应新审批证据），gate 原批准行只读留痕不再参与判定。
   */
  private async approvalGuard(input: {
    workflow: { status: string }
    step: { stepId: string; toolName: string | null }
    gateStep: { stepId: string }
    resolvedArguments: Record<string, unknown> | null
    tenant: string
    now: Date
  }): Promise<{ allowed: true } | { allowed: false; code: string; detail: string }> {
    const effective = this.d7EffectiveRow(input.step.stepId, input.gateStep.stepId)
    if ('unexpected' in effective) {
      return {
        allowed: false,
        code: 'approval-object-unexpected',
        detail: '写步骤上存在非 re-confirmation 审批行，对象模型异常（fail-closed）',
      }
    }
    const { row: latest, objectLabel } = effective
    if (latest === null || latest.status !== 'approved') {
      return {
        allowed: false,
        code: 'approval-not-approved',
        detail: `${objectLabel}最新 attempt 状态=${latest?.status ?? '无审批实体'}（须为 approved）`,
      }
    }
    if (latest.expiresAt !== null && input.now.getTime() > Date.parse(latest.expiresAt)) {
      return {
        allowed: false,
        code: 'approval-expired',
        detail: `审批已于 ${latest.expiresAt} 过期（${objectLabel}attempt=${latest.attemptNo}）`,
      }
    }
    if (latest.snapshotHash !== null) {
      const current = canonicalHash(input.resolvedArguments ?? {})
      if (current !== latest.snapshotHash) {
        return {
          allowed: false,
          code: 'approval-snapshot-mismatch',
          detail: '被审批操作的物化参数与审批时快照不一致（对象被替换）',
        }
      }
    }
    if (['succeeded', 'failed', 'cancelled'].includes(input.workflow.status)) {
      return {
        allowed: false,
        code: 'instance-terminal',
        detail: `实例已终态（${input.workflow.status}）`,
      }
    }
    // D-4：业务前提复核（审批四点之后、派发之前；仅 kind=write）。
    // 裁决 fail-closed：缺登记 / 校验器异常 / 结果不确定 → 一律拒派发。
    const toolName = input.step.toolName
    if (toolName !== null && BOSS_AGENT_TOOL_KIND[toolName] === 'write') {
      const validator = this.businessPreconditions.get(toolName)
      if (validator === undefined) {
        return {
          allowed: false,
          code: 'business-precondition-unregistered',
          detail: `写工具 ${toolName} 未登记业务前提校验器（缺登记拒派发；装配期登记表是唯一开关）`,
        }
      }
      try {
        const verdict = await validator.validate({
          toolName,
          resolvedArguments: input.resolvedArguments ?? {},
          tenant: input.tenant,
          now: input.now,
        })
        if (!verdict.ok) return { allowed: false, code: verdict.code, detail: verdict.detail }
      } catch (error) {
        return {
          allowed: false,
          code: 'business-precondition-unavailable',
          detail: `业务前提复核不可用（异常不放行）：${error instanceof Error ? error.message.slice(0, 200) : String(error).slice(0, 200)}`,
        }
      }
    }
    return { allowed: true }
  }

  /**
   * D7 判定取行的统一口径（D-3 AC-3）：写步骤的 re-confirmation 最新行优先；
   * 无 re-confirmation 时取 gate 最新行。写步骤 stepId 上存在非 appr:reconf:
   * 前缀的审批行 = 对象模型异常（fail-closed 拦截）。
   */
  private d7EffectiveRow(writeStepId: string, gateStepId: string | null):
    | { row: ApprovalRow | null; objectLabel: string }
    | { unexpected: true } {
    const atWriteStep = this.approvals.getLatestByStep(writeStepId)
    if (atWriteStep !== null) {
      if (!atWriteStep.approvalId.startsWith('appr:reconf:')) return { unexpected: true }
      return { row: atWriteStep, objectLabel: 're-confirmation ' }
    }
    if (gateStepId === null) return { row: null, objectLabel: 'gate ' }
    return { row: this.approvals.getLatestByStep(gateStepId), objectLabel: 'gate ' }
  }

  /** 写步骤直接依赖的 approval-gate 的 stepId（D7 审计键用；无则 null）。 */
  private gateStepIdOf(workflowId: string, writeStepId: string): string | null {
    const steps = this.engineWorkflows.listSteps(workflowId)
    const byId = new Map(steps.map((s) => [s.stepId, s] as const))
    const write = byId.get(writeStepId)
    if (!write) return null
    for (const depId of write.dependsOn ?? []) {
      const dep = byId.get(depId)
      if (dep?.stepType === 'approval-gate') return dep.stepId
    }
    return null
  }

  private guardedForCaller(caller: CallerContext): StepAuthorizer {
    const inner = typeof this.authorizerSpec === 'function' ? this.authorizerSpec(caller) : this.authorizerSpec
    return new AuditingStepAuthorizer(this.storage, this.audit, inner)
  }

  /** 推进一个 started 意图（调试/Worker 同一入口；模式不改变门禁）。 */
  async advance(intentId: string, caller: CallerContext, _mode: ExecutionMode = 'debug-tick'): Promise<TickView> {
    const intent = this.intents.getInTenant(intentId, caller.tenant)
    if (!intent) throw new WorkflowServiceError('wf-not-found', 'workflow not found')
    return this.runTick(intentId, intent, caller, 'debug-tick')
  }

  /**
   * Worker 推进：以意图发起者上下文快照执行（系统驱动、不提升权限）。
   * 不按请求 tenant 过滤；调用方（Worker）须已持有 worker-loop 租约。
   */
  async advanceFor(intentId: string, systemCaller: CallerContext, leaseOwner?: string): Promise<TickView> {
    const intent = this.intents.get(intentId)
    if (!intent) throw new WorkflowServiceError('wf-not-found', 'workflow not found')
    // H2：Worker 必须证明自己仍持有执行权才允许推进（见 executionLeaseGuard）。
    if (leaseOwner && this.leaseGuardRef && !this.leaseGuardRef(leaseOwner, new Date())) {
      throw new WorkflowServiceError('wf-lease-lost', 'worker-loop lease is no longer held; refusing to advance')
    }
    const effective = effectiveCaller(intent, systemCaller)
    return this.runTick(intentId, intent, effective, 'worker', leaseOwner)
  }

  private async runTick(
    intentId: string,
    intent: Awaited<ReturnType<IntentRepository['get']>>,
    caller: CallerContext,
    mode: ExecutionMode,
    leaseOwner?: string,
  ): Promise<TickView> {
    void mode
    if (intent!.phase === 'cancel_requested' || intent!.phase === 'cancelled') {
      throw new WorkflowServiceError(
        'wf-phase-invalid',
        `no new steps in phase ${intent!.phase}; use cancel convergence (recoverInstance)`,
      )
    }
    if (intent!.phase !== 'started' || !intent!.engineWorkflowId) {
      throw new WorkflowServiceError('wf-phase-invalid', `tick requires a started, materialized workflow; got ${intent!.phase}`)
    }
    if (this.busy.has(intentId)) throw new WorkflowServiceError('wf-busy', 'another tick/recovery is in progress')

    // H3-2 §3.2-③硬阈值：已停推的意图在实时路径上不再推进（不跑调度器、不外呼）。
    // 恢复只能经人工 acknowledge gap + resume（ManualOperations）。调试 tick（无
    // leaseOwner）不受停推约束，供运维排障时使用。
    if (leaseOwner) {
      for (const scope of ['step-events', 'approval-reconcile'] as DerivationScope[]) {
        const st = this.derivationFailures.get(intentId, scope)
        if (st?.hardParked) {
          throw new WorkflowServiceError(
            'wf-derivation-parked',
            `实时推导连续失败 ${st.consecutiveFailures} 次已停推（scope=${scope}）；排障后 acknowledge gap 并 resume`,
            { scope, consecutiveFailures: st.consecutiveFailures },
          )
        }
      }
    }

    this.busy.add(intentId)
    const intentRow = intent!
    const engineWorkflowId = intentRow.engineWorkflowId!
    try {
      const owner = leaseOwner ?? this.executionOwner(caller)
      const tick = await this.scheduler.runTick(intent!.engineWorkflowId, {
        // runAs 是业务主体（授权上下文）；owner 是执行权持有者（步骤租约 fencing）。
        // 两者此前被混为 caller.subject，跨进程时同一发起人的执行者会互相抢占。
        runAs: owner,
        authorizer: this.guardedForCaller(caller),
        // 步骤派发前的执行权自检：只对 Worker 路径启用（leaseOwner 由 Worker 传入），
        // 调试 tick 没有执行权概念，保持不校验。
        executionRight:
          leaseOwner && this.leaseGuardRef ? () => this.leaseGuardRef!(owner, new Date()) : undefined,
        // ADR-0004 D7：审批有效性派发前校验（被 approval-gate 守护的写步骤）。
        // D-4：同一注入点组合业务前提复核；tenant 取自意图行（连接器按租户分区）。
        approvalGuard: (input) => this.approvalGuard({ ...input, tenant: intentRow.tenant }),
      })
      if (tick.executionRightLost) {
        // 失租：本 tick 未产生任何状态迁移，向上如实报错让 Worker 停止。
        throw new WorkflowServiceError('wf-lease-lost', 'worker-loop lease lost during tick; no state committed')
      }
      // ADR-0004 D7：审批有效性拦截的审计（步骤已转 blocked_uncertain，实例 blocked；
      // 事件确定性键幂等——同一步骤同一 attempt 重复拦截只记一条）。
      for (const denied of tick.approvalDenied ?? []) {
        // 审计键的 attempt 后缀取自 D7 判定的同一权威行（re-confirmation 优先，D-3）。
        // re-confirmation 系列的拦截键加 `:reconf` 段——否则与 gate 系列的首次拦截
        // 撞确定性键（同一步骤同一 attempt），第二次拦截的原因会丢审计。
        const effective = this.d7EffectiveRow(denied.stepId, this.gateStepIdOf(engineWorkflowId, denied.stepId))
        const gateApproval = 'unexpected' in effective ? null : effective.row
        const isReconf = gateApproval?.approvalId.startsWith('appr:reconf:') ?? false
        const suffix = gateApproval === null
          ? ''
          : isReconf
            ? `:reconf${gateApproval.attemptNo > 1 ? `:r${gateApproval.attemptNo}` : ''}`
            : gateApproval.attemptNo > 1 ? `:r${gateApproval.attemptNo}` : ''
        this.audit.appendEvent({
          eventKey: `approval:exec-denied:${denied.stepId}${suffix}`,
          intentId,
          workflowId: engineWorkflowId,
          stepId: denied.stepId,
          callId: null,
          tenant: caller.tenant,
          subject: caller.subject,
          kind: 'APPROVAL_EXECUTION_DENIED',
          occurredAt: new Date(),
          message: `派发前校验未通过（${denied.code}）：${denied.detail}；写步骤未派发，实例已转 blocked`,
        })
      }
      // H3-1 §3.5：evaluateRetries 拦截 compensated/unknown 后，步骤已安全收住为
      // failed；这里把 retry-safety-denied 缺口落审计（确定性 gapId，openGap 幂等）。
      // 引擎层不持有审计仓库，信号经 TickResult 上抛，与实时 B 类推导同为提交后派生。
      for (const denied of tick.retrySafetyDenied ?? []) {
        this.audit.openGap({
          gapId: `gap:${intentId}:${denied.stepId}:retry-safety-denied`,
          intentId,
          expectedEventKey: `step:${denied.stepId}:retry-safety-denied`,
          scope: 'step',
          reason: 'retry-safety-denied',
        }, new Date())
      }
      // H3-1 §4.2-3 / §4.4：迟到执行结果已被接管状态围栏拦截（CAS 0 行，未覆盖
      // uncertain）。在常规 B 类推导之前：先 best-effort 记一条 C 类诊断事件，
      // 再抛独立 code 的异常让 Worker 只让出本意图。事件写失败不得反噬主路径——
      // 拦截动作是已提交的条件 UPDATE，安全不依赖该事件，缺它只缺一条安保画面。
      const superseded = tick.evidenceSuperseded
      if (superseded) {
        try {
          this.audit.appendEvent({
            eventKey: `evidence-superseded:${superseded.callId}`,
            intentId,
            workflowId: intent!.engineWorkflowId,
            callId: superseded.callId,
            tenant: caller.tenant,
            subject: caller.subject,
            kind: 'EVIDENCE_SUPERSEDED',
            occurredAt: new Date(),
            message: `迟到执行者证据被 fencing 拦截：attempt=${superseded.attemptId} 目标态=${superseded.targetState} 当前态=${superseded.currentState} externalRef=${superseded.externalRef ?? 'null'}（不覆盖新状态）`,
          })
        } catch (auditError) {
          console.error(
            `[execution-entry] EVIDENCE_SUPERSEDED 审计写入失败（不影响拦截，仍抛 wf-evidence-superseded）intent=${intentId} call=${superseded.callId}:`,
            auditError,
          )
        }
        throw new WorkflowServiceError(
          'wf-evidence-superseded',
          `迟到执行者证据已被接管状态围栏拦截：attempt=${superseded.attemptId} 试图写 ${superseded.targetState}，当前证据态=${superseded.currentState}；未覆盖新状态，本意图交由人工/恢复决议`,
        )
      }
      const auditKeys: string[] = []
      // H3-2 §3：实时推导失败计数/退避/停推。两个推导点各记一个 scope；
      // 成功即清零。业务 tick 已提交，计数在独立事务，不回滚业务。
      this.recordRealtimeDerivation(intentId, intentRow, caller, 'step-events', () => {
        auditKeys.push(
          ...deriveStepEvents(this.storage, this.audit, engineWorkflowId, {
            intentId,
            tenant: caller.tenant,
            subject: caller.subject,
          }, 0).writtenKeys,
        )
      })
      // H1：审批实体对账与 REQUESTED/CANCELLED 推导（业务状态已提交，独立推导失败
      // 不回滚 gate；缺口由 AuditReconciler/启动恢复补齐）。
      this.recordRealtimeDerivation(intentId, intentRow, caller, 'approval-reconcile', () => {
        const approvalAudit = reconcileApprovals(this.storage, this.audit, new Date(), {
          workflowId: engineWorkflowId,
          // 实时推导（reconstructed=0）；对账/启动恢复路径才标 1。
          reconstructed: 0,
        })
        auditKeys.push(...approvalAudit.auditKeys)
      })
      const engineStatus = this.engineWorkflows.getWorkflow(engineWorkflowId)?.status ?? null
      // H3-2 §4.5：失败终止后提交后派生补偿计划（仅生成，无执行器/外呼）。
      // 生成失败不回滚业务 tick（同 B 类推导语义），落 compensation-plan-derivation-failed gap。
      if (engineStatus === 'failed') {
        try {
          this.compensationPlans.ensureForFailure(engineWorkflowId, intentId, caller.tenant, caller.subject)
        } catch (planError) {
          this.recordPlanDerivationFailure(intentId, engineWorkflowId, caller, planError)
        }
      }
      return {
        intentId,
        phase: intent!.phase,
        engineStatus,
        terminal: ENGINE_TERMINAL.has(engineStatus ?? ''),
        tick,
        auditKeys,
      }
    } finally {
      this.busy.delete(intentId)
    }
  }

  /**
   * H3-2 §3：执行一个实时（reconstructed=0）推导点并维护失败可观察性。
   *
   * - 成功：删除该 scope 的连续失败计数（只认真时路径成功，重建路径不清零）；
   * - 失败：独立事务 UPSERT 计数；跨软阈值开确定性 gap + 跨阈值档告警事件；
   *   连计数/gap 记录事务本身也失败（存储持续不可写）时，best-effort 记一条
   *   DERIVATION_RECORD_FAILED + stderr，绝不静默；
   * - 原始推导错误始终向上抛（Worker 记 WORKER_TICK_ERROR 并按退避重试），
   *   业务 tick 已提交的状态不回滚。
   */
  private recordRealtimeDerivation(
    intentId: string,
    intent: NonNullable<ReturnType<IntentRepository['get']>>,
    caller: CallerContext,
    scope: DerivationScope,
    derive: () => void,
  ): void {
    try {
      derive()
    } catch (error) {
      const message = error instanceof Error ? error.message.slice(0, 300) : String(error)
      let recorded: ReturnType<DerivationFailureRepository['recordFailure']> | null = null
      try {
        recorded = this.derivationFailures.recordFailure(intentId, scope, message)
        if (recorded.gapShouldOpen) {
          this.audit.openGap({
            gapId: `gap:${intentId}:wf:realtime-derivation-failed:${scope}`,
            intentId,
            expectedEventKey: `realtime-derivation:${scope}`,
            scope,
            reason: 'realtime-derivation-failed',
          }, new Date())
        }
        if (recorded.crossedBreakerAt !== null) {
          this.audit.appendEvent({
            eventKey: `derivation-breaker:${intentId}:${scope}:${recorded.crossedBreakerAt}`,
            intentId,
            workflowId: intent.engineWorkflowId,
            tenant: caller.tenant,
            subject: caller.subject,
            kind: 'DERIVATION_FAILURE_BREAKER',
            occurredAt: new Date(),
            message: `实时推导连续失败 ${recorded.crossedBreakerAt} 次（scope=${scope}）：${message}`,
          })
        }
      } catch (recordError) {
        // 记录事务也失败：存储持续不可写，无法保证持久计数——best-effort 事件 + stderr。
        console.error(
          `[execution-entry] 实时推导失败记录也失败（业务状态已提交，不回滚）intent=${intentId} scope=${scope}:`,
          recordError,
        )
        try {
          this.audit.appendEvent({
            eventKey: `derivation-record-failed:${intentId}:${scope}:${Date.now()}`,
            intentId,
            workflowId: intent.engineWorkflowId,
            tenant: caller.tenant,
            subject: caller.subject,
            kind: 'DERIVATION_RECORD_FAILED',
            occurredAt: new Date(),
            message: `推导失败且计数记录失败 scope=${scope}: ${recordError instanceof Error ? recordError.message.slice(0, 200) : 'unknown'}`,
          })
        } catch (eventError) {
          console.error('[execution-entry] DERIVATION_RECORD_FAILED 事件写入同样失败：', eventError)
        }
      }
      throw error
    }
    // 成功才清零；放在 derive 之后，确保推导真正成功。
    this.derivationFailures.clearOnRealtimeSuccess(intentId, scope)
  }

  /**
   * H3-2 §4.5：补偿计划派生（提交后本地写）失败的可观察降级。
   * 不回滚业务 tick；开确定性 gap，下一轮/启动恢复幂等重试；不自动关 gap。
   */
  private recordPlanDerivationFailure(
    intentId: string,
    workflowId: string,
    caller: CallerContext,
    error: unknown,
  ): void {
    const message = error instanceof Error ? error.message.slice(0, 300) : String(error)
    console.error(`[execution-entry] 补偿计划生成失败 intent=${intentId}:`, error)
    try {
      this.audit.openGap({
        gapId: `gap:${intentId}:wf:compensation-plan-derivation`,
        intentId,
        expectedEventKey: 'compensation-plan-derivation',
        scope: 'workflow',
        reason: 'compensation-plan-derivation-failed',
      }, new Date())
      this.audit.appendEvent({
        eventKey: `comp-plan-derivation-failed:${intentId}`,
        intentId,
        workflowId,
        tenant: caller.tenant,
        subject: caller.subject,
        kind: 'WORKER_TICK_ERROR',
        occurredAt: new Date(),
        message: `补偿计划生成失败（下一轮重试）：${message}`,
      })
    } catch (recordError) {
      console.error('[execution-entry] 补偿计划失败记录也写不进：', recordError)
    }
  }
}

/**
 * Worker 执行身份：系统进程驱动，但 tenant/subject/permissions/dataScopes
 * 取自 create 时持久化的发起者快照（不做权限提升）；source 标记为系统驱动。
 */
function effectiveCaller(intent: NonNullable<ReturnType<IntentRepository['get']>>, system: CallerContext): CallerContext {
  let snapshot: { tenant?: string; subject?: string; permissions?: string[]; dataScopes?: string[] } = {}
  if (intent.callerContextJson) {
    try {
      snapshot = JSON.parse(intent.callerContextJson) as typeof snapshot
    } catch {
      snapshot = {}
    }
  }
  return {
    ...system,
    tenant: snapshot.tenant ?? intent.tenant,
    subject: snapshot.subject ?? intent.subject,
    permissions: Object.freeze([...(snapshot.permissions ?? [])]),
    dataScopes: Object.freeze([...(snapshot.dataScopes ?? [])]),
  }
}

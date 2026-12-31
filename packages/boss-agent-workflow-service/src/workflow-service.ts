import type { CallerContext } from '@boss-agent/contracts'
import { canonicalHash, canonicalize, timeOrderedId } from '@boss-agent/contracts'
import type { BossAgentStorage } from '@boss-agent/storage'
import {
  AttemptRepository,
  ReconciliationRepository,
  WorkflowRepository,
} from '@boss-agent/workflow'
import { WorkflowServiceError } from './errors.js'
import { validateDefinition } from './definition-validation.js'
import { ManualOperations } from './manual-operations.js'
import { ApprovalService } from './approval-service.js'
import { reconcileApprovals } from './approval-reconcile.js'
import { IntentRepository } from './intent-repository.js'
import { WorkflowAuditRepository } from './workflow-audit-repository.js'
import { EngineMaterializer, MaterializationReconciler } from './materialization.js'
import { CompensationPlanService } from './compensation-plan-service.js'
import { PresetRegistry } from './presets.js'
import type { IntentRow } from './types.js'
import type {
  CreateView,
  StartView,
  StepView,
  WorkflowDetailView,
  WorkflowSummaryView,
} from './views.js'

function parseJsonOrNull(raw: string | null): unknown {
  if (raw === null) return null
  try {
    return JSON.parse(raw) as unknown
  } catch {
    return null
  }
}

export interface WorkflowServiceDeps {
  storage: BossAgentStorage
  /** 可被流程引用的工具白名单（03：创建查引用，执行每步现判）。 */
  referenceableTools?: ReadonlySet<string>
  /** H3-2：逆向（补偿）工具绑定集合；缺省空集=生产装配，补偿声明一律拒绝。 */
  compensationTools?: ReadonlySet<string>
  presets?: PresetRegistry
  now?: () => Date
}

export class WorkflowService {
  private readonly storage: BossAgentStorage
  private readonly intents: IntentRepository
  private readonly audit: WorkflowAuditRepository
  private readonly engineWorkflows: WorkflowRepository
  private readonly attempts: AttemptRepository
  private readonly reconciliations: ReconciliationRepository
  private readonly presets: PresetRegistry
  private readonly referenceableTools: ReadonlySet<string>
  private readonly reconciler: MaterializationReconciler
  private readonly compensationPlans: CompensationPlanService
  private readonly clock: () => Date
  /**
   * H3-2：已绑定的逆向（补偿）工具集合。生产装配本期不提供（空集）：
   * 任何声明 compensation 的定义在创建期即被拒绝。测试/开发装配可注入。
   */
  private readonly compensationTools: ReadonlySet<string>

  constructor(deps: WorkflowServiceDeps) {
    this.storage = deps.storage
    this.clock = deps.now ?? (() => new Date())
    this.intents = new IntentRepository(deps.storage)
    this.audit = new WorkflowAuditRepository(deps.storage)
    this.engineWorkflows = new WorkflowRepository(deps.storage)
    this.attempts = new AttemptRepository(deps.storage)
    this.reconciliations = new ReconciliationRepository(deps.storage)
    this.presets = deps.presets ?? new PresetRegistry()
    this.referenceableTools = deps.referenceableTools ?? new Set()
    this.compensationTools = deps.compensationTools ?? new Set()
    this.compensationPlans = new CompensationPlanService(deps.storage, this.compensationTools)
    const materializer = new EngineMaterializer(deps.storage, this.engineWorkflows)
    this.reconciler = new MaterializationReconciler(
      deps.storage,
      this.intents,
      this.audit,
      materializer,
      (name, version) => this.presets.get(name, version),
    )
  }

  // ── create ──────────────────────────────────────────────────────────

  /**
   * 工作流生命周期权限门（Agent 接入，stage-A/08 §四缺口 1）。
   *
   * 背景：create/start/get/list/cancel 原本只校验租户隔离，任何通过 JWT 认证的
   * 主体都能启动工作流；而工作流每步以**发起者权限快照**执行外呼（迁移 0006
   * caller_context_json）。Agent 拿到启动工具后，缺口就等于把"任意认证主体可
   * 启动工作流"暴露到 LLM 可触发面，故补此门。
   *
   * 与 manual-operations.ts 的 requireOperation 同一判定风格（permissions 现判），
   * 不改 GovernanceService——它的职责是工具级授权，不是工作流生命周期。
   */
  private requireWorkflowPermission(caller: CallerContext, action: 'workflow:start' | 'workflow:read'): void {
    if (!caller.permissions.includes(action)) {
      throw new WorkflowServiceError('wf-permission-denied', `操作需要权限 ${action}`)
    }
  }

  create(
    input: { defName: string; defVersion?: string; arguments?: unknown; sessionId?: string | null },
    caller: CallerContext,
    idempotencyKey?: string,
  ): CreateView {
    this.requireWorkflowPermission(caller, 'workflow:start')
    const now = this.clock()
    const preset = this.resolvePreset(input.defName, input.defVersion)
    if (input.arguments !== undefined && (typeof input.arguments !== 'object' || input.arguments === null)) {
      throw new WorkflowServiceError('wf-arguments-invalid', 'arguments must be an object')
    }
    for (const step of preset.steps) {
      // compute 是纯函数节点（无外呼、无副作用），不参与外部工具白名单；
      // handler 是否存在由执行期 compute 注册表判定（缺失即本地失败）。
      // approval-gate 是纯人工等待节点（H1）：无 toolName、不派 attempt、不外呼，
      // 同样不参与工具白名单；它的唯一出口是人工 decide。
      if (step.stepType === 'compute' || step.stepType === 'approval-gate') continue
      if (!this.referenceableTools.has(step.toolName!)) {
        throw new WorkflowServiceError('wf-tool-not-referenceable', `tool ${step.toolName} is not referenceable`)
      }
    }
    // 定义期守门（阶段 1）：与 PresetRegistry 构造期同一套规则，加工具白名单。
    // 内置预设已在构造期过检，这里主要拦截绕过构造期注入的自定义注册表；
    // 必须在写意图行与 WORKFLOW_CREATED 审计之前——非法定义不能留下任何痕迹。
    const issues = validateDefinition(preset, {
      referenceableTools: this.referenceableTools,
      compensationTools: this.compensationTools,
    })
    if (issues.length > 0) {
      throw new WorkflowServiceError('wf-definition-invalid', `definition ${preset.defName}@${preset.defVersion} is invalid`, {
        issues,
      })
    }

    const intentId = timeOrderedId(now.getTime())
    const normalizedArguments = canonicalize(input.arguments ?? null)
    const createInput = {
      intentId,
      defName: preset.defName,
      defVersion: preset.defVersion,
      tenant: caller.tenant,
      subject: caller.subject,
      createdBy: caller.subject,
      sessionId: input.sessionId ?? null,
      argumentsHash: canonicalHash(input.arguments ?? null),
      argumentsJson: normalizedArguments,
      callerContextJson: JSON.stringify({
        tenant: caller.tenant,
        subject: caller.subject,
        permissions: [...caller.permissions],
        dataScopes: [...caller.dataScopes],
      }),
      idempotencyKey: idempotencyKey ?? null,
      toolBindingsJson: JSON.stringify(preset.steps.map((s) => ({ seq: s.seq, tool: s.toolName }))),
    }

    const result = this.storage.transaction((tx) => {
      const r = this.intents.createTx(tx, createInput, now)
      if (r.outcome === 'created') {
        this.audit.appendEventTx(tx, {
          eventKey: `lifecycle:${intentId}:created`,
          intentId,
          tenant: caller.tenant,
          subject: caller.subject,
          kind: 'WORKFLOW_CREATED',
          occurredAt: now,
          argumentsHash: createInput.argumentsHash,
        })
      }
      return r
    })

    if (result.outcome === 'idempotency-conflict') {
      throw new WorkflowServiceError(
        'wf-idempotency-conflict',
        'same idempotency key with different arguments',
        { existingIntentId: result.existingIntentId },
      )
    }
    return {
      intentId: result.intent.intentId,
      phase: result.intent.phase,
      idempotentReplay: result.outcome === 'idempotent-replay',
    }
  }

  // ── start ───────────────────────────────────────────────────────────

  start(
    intentId: string,
    caller: CallerContext,
    opts: { retryStartFailed?: boolean } = {},
  ): StartView {
    // 先租户后权限：跨租户一律 wf-not-found，不用权限差异向调用方泄露实例存在性。
    const intent = this.requireAccessible(intentId, caller)
    this.requireWorkflowPermission(caller, 'workflow:start')
    const now = this.clock()

    if (intent.phase === 'started') {
      return this.startView(intent) // 幂等
    }
    if (intent.phase === 'materializing') {
      throw new WorkflowServiceError('wf-start-in-progress', 'workflow is being materialized')
    }
    if (intent.phase === 'cancel_requested' || intent.phase === 'cancelled') {
      throw new WorkflowServiceError('wf-phase-invalid', `cannot start a ${intent.phase} workflow`)
    }
    if (intent.phase === 'start_failed' && !opts.retryStartFailed) {
      throw new WorkflowServiceError(
        'wf-start-failed-retry-required',
        'previous materialization failed; retry requires explicit retryStartFailed',
      )
    }
    if (intent.phase !== 'created' && intent.phase !== 'start_failed') {
      throw new WorkflowServiceError('wf-phase-invalid', `cannot start from phase ${intent.phase}`)
    }

    const begin = this.intents.beginMaterialization(intentId, intent.phase === 'start_failed' ? false : true, now)
    if (!begin.changed || !begin.lease) {
      throw new WorkflowServiceError('wf-start-in-progress', 'materialization CAS lost')
    }
    const lease = begin.lease
    const reloaded = this.intents.get(intentId)!

    let done: IntentRow
    try {
      done = this.reconciler.finishWithLease(reloaded, lease, now)
    } catch (error) {
      if ((error as { name?: string })?.name === 'LeaseLostError') {
        throw new WorkflowServiceError('wf-start-in-progress', 'materialization lease lost during start')
      }
      throw error
    }
    return this.startView(done)
  }

  // ── get / list ────────────────────────────────────────────────────────

  get(intentId: string, caller: CallerContext): WorkflowDetailView {
    const intent = this.requireAccessible(intentId, caller)
    this.requireWorkflowPermission(caller, 'workflow:read')
    return this.detailView(intent)
  }

  list(caller: CallerContext, opts: { limit?: number; offset?: number; phase?: string; defName?: string } = {}): WorkflowSummaryView[] {
    this.requireWorkflowPermission(caller, 'workflow:read')
    // 筛选/分页（阶段 3 C1）：服务层先取全量再在内存过滤会破坏分页语义，
    // 因此下推到仓储查询；phase/defName 是精确匹配（工作台下拉取值即来自数据）
    return this.intents.listByTenant(caller.tenant, {
      limit: opts.limit,
      offset: opts.offset,
      phase: opts.phase,
      defName: opts.defName,
    }).map((i) => ({
      intentId: i.intentId,
      defName: i.defName,
      defVersion: i.defVersion,
      phase: i.phase,
      engineStatus: i.engineWorkflowId ? this.engineWorkflows.getWorkflow(i.engineWorkflowId)?.status ?? null : null,
      createdAt: i.createdAt,
      startedAt: i.startedAt,
    }))
  }

  /**
   * 对外集成契约：已注册流程定义清单（GET /api/workflows/definitions）。
   * 最小暴露——只给名称/版本/描述（外部系统据此选 defName/defVersion 创建实例）；
   * 步骤结构/条件表达式属业务逻辑内部细节，不经本端点暴露（调试面另有定义展示）。
   */
  listDefinitions(caller: CallerContext): Array<{ defName: string; defVersion: string; description: string }> {
    this.requireWorkflowPermission(caller, 'workflow:read')
    return this.presets.list().map((p) => ({
      defName: p.defName,
      defVersion: p.defVersion,
      description: p.description ?? '',
    }))
  }

  // ── cancel ──────────────────────────────────────────────────────────

  cancel(intentId: string, caller: CallerContext): StartView {
    // 先租户后权限（同 start）：跨租户同形 not-found。
    const intent = this.requireAccessible(intentId, caller)
    this.requireWorkflowPermission(caller, 'workflow:start')
    const now = this.clock()

    switch (intent.phase) {
      case 'cancelled':
        return this.startView(intent)
      case 'cancel_requested':
        return this.startView(intent) // 取消进行中，幂等返回
      case 'materializing':
        throw new WorkflowServiceError('wf-start-in-progress', 'cannot cancel while materializing')
      case 'start_failed':
        throw new WorkflowServiceError('wf-phase-invalid', 'cannot cancel start_failed; resolve conflict first')
      case 'created': {
        this.storage.transaction((tx) => {
          const cas = this.intents.casPhaseTx(tx, intentId, 'created', 'cancelled')
          if (!cas.changed) throw new WorkflowServiceError('wf-phase-invalid', 'cancel CAS lost')
          this.audit.appendEventTx(tx, {
            eventKey: `lifecycle:${intentId}:cancelled`,
            intentId,
            tenant: caller.tenant,
            subject: caller.subject,
            kind: 'WORKFLOW_CANCELLED',
            occurredAt: now,
          })
        })
        return this.startView(this.intents.get(intentId)!)
      }
      case 'started': {
        if (!intent.engineWorkflowId) {
          throw new WorkflowServiceError('wf-phase-invalid', 'started intent missing engine workflow id')
        }
        // T7 服务侧先行（含审计），再调引擎 requestCancel（04 §2：两阶段）
        this.storage.transaction((tx) => {
          const cas = this.intents.casPhaseTx(tx, intentId, 'started', 'cancel_requested')
          if (!cas.changed) throw new WorkflowServiceError('wf-phase-invalid', 'cancel CAS lost')
          this.audit.appendEventTx(tx, {
            eventKey: `lifecycle:${intentId}:cancel-requested`,
            intentId,
            workflowId: intent.engineWorkflowId,
            tenant: caller.tenant,
            subject: caller.subject,
            kind: 'WORKFLOW_CANCEL_REQUESTED',
            occurredAt: now,
          })
        })
        // 引擎取消（幂等 CAS）。
        this.engineWorkflows.requestCancel(intent.engineWorkflowId, now)
        // H3-2 §4.5-2 取消-补偿门：无在途尝试时盘点已生效副作用并幂等生成计划。
        // 有未补偿动作时引擎实例派生为 compensating/blocked（非 cancelled），
        // 意图保持 cancel_requested，等待人工确认与补偿；只读/无副作用流程 gate=clear。
        const cancelGate = this.compensationPlans.gateCancelConvergence(intent.engineWorkflowId, now)
        if (cancelGate !== 'clear') {
          return this.startView(this.intents.get(intentId)!)
        }
        // 无补偿计划/计划已完结：重算后引擎应为 cancelled，同步收敛意图。
        this.engineWorkflows.recomputeStatus(intent.engineWorkflowId, now)
        const afterEngine = this.engineWorkflows.getWorkflow(intent.engineWorkflowId)
        if (afterEngine?.status === 'cancelled') {
          this.storage.transaction((tx) => {
            const cas = this.intents.casPhaseTx(tx, intentId, 'cancel_requested', 'cancelled')
            if (cas.changed) {
              this.audit.appendEventTx(tx, {
                eventKey: `lifecycle:${intentId}:cancelled`,
                intentId,
                workflowId: intent.engineWorkflowId,
                tenant: caller.tenant,
                subject: caller.subject,
                kind: 'WORKFLOW_CANCELLED',
                occurredAt: now,
              })
            }
          })
        }
        // H1：审批实体/可推导事件随取消收敛。requestCancel 已把 waiting gate 置
        // cancelled（同事务），但审批行与 APPROVAL_CANCELLED 的推导不在引擎事务内
        // （契约 §8.1-B 禁止塞回业务事务）。取消在此处已是 HTTP 路径的终点——
        // Worker 只在 tick 后对账、启动恢复只在进程启动时跑——所以必须在这里补一次，
        // 否则审批列表会长期显示"待审批"的僵尸实体，直到下次重启。
        // 推导失败不影响已提交的取消（reconstructed=1 路径不抛，只开缺口）。
        reconcileApprovals(this.storage, this.audit, now, {
          workflowId: intent.engineWorkflowId,
          reconstructed: 1,
        })
        // 在途未结清时保持 cancel_requested，由序列 4 的实例级恢复收敛（04 §6）
        return this.startView(this.intents.get(intentId)!)
      }
      default:
        throw new WorkflowServiceError('wf-phase-invalid', `cannot cancel from phase ${intent.phase}`)
    }
  }

  /** 供序列 4/5 的恢复/对账复用。 */
  get repositories() {
    return {
      storage: this.storage,
      intents: this.intents,
      audit: this.audit,
      engineWorkflows: this.engineWorkflows,
      attempts: this.attempts,
      reconciliations: this.reconciliations,
      presets: this.presets,
      reconciler: this.reconciler,
      clock: this.clock,
      /** H3-2：补偿计划读取（取消/失败生成的计划查询，与写入端同一仓储）。 */
      compensationPlans: this.compensationPlans,
      /** H3-2：本服务持有的逆向绑定注册表（人工入口与调度共用）。 */
      compensationTools: this.compensationTools,
    }
  }

  /**
   * 人工处置（阶段 2，契约 docs/specs/workflow-stage2-runtime-and-manual-ops.md）。
   * 每次访问现建（无状态），每次调用现判权限、CAS 迁移、审计 fail-closed；
   * 与 tick/恢复共用引擎行，不引入新状态或新执行路径。
   * H3-2 §6.5-3：补偿确认/重试与 Supervisor/恢复器共用本服务持有的同一张
   * 绑定注册表（生产装配为空集 → 确认不解锁 missing-binding、重试一律 409）。
   */
  get manual(): ManualOperations {
    return new ManualOperations(this.storage, this.intents, this.compensationTools)
  }

  /** H1 人工审批（无状态，每次现建；decide 单事务编排审批行+gate CAS+审计）。 */
  get approvals(): ApprovalService {
    return new ApprovalService(this.storage, this.intents, this.audit, this.engineWorkflows)
  }

  // ── internals ─────────────────────────────────────────────────────────

  private resolvePreset(defName: string, defVersion?: string) {
    const preset = defVersion
      ? this.presets.get(defName, defVersion)
      : this.presets.latest(defName)
    if (!preset) throw new WorkflowServiceError('wf-definition-unknown', `unknown definition ${defName}@${defVersion ?? 'latest'}`)
    return preset
  }

  private requireAccessible(intentId: string, caller: CallerContext): IntentRow {
    const intent = this.intents.getInTenant(intentId, caller.tenant)
    if (!intent) throw new WorkflowServiceError('wf-not-found', 'workflow not found')
    return intent
  }

  private startView(intent: IntentRow): StartView {
    return {
      intentId: intent.intentId,
      phase: intent.phase,
      engineWorkflowId: intent.engineWorkflowId,
      failureCode: intent.failureCode,
      conflictDetail: intent.conflictDetail,
    }
  }

  private detailView(intent: IntentRow): WorkflowDetailView {
    let steps: StepView[] = []
    let openReconciliations: WorkflowDetailView['openReconciliations'] = []
    let engineStatus: string | null = null
    let result: unknown = null
    if (intent.engineWorkflowId) {
      const wf = this.engineWorkflows.getWorkflow(intent.engineWorkflowId)
      engineStatus = wf?.status ?? null
      const engineSteps = this.engineWorkflows.listSteps(intent.engineWorkflowId)
      // 阶段 D：最终产出 = 预设指定步骤，否则 seq 最大的已完成且有输出的步骤
      const preset = this.presets.get(intent.defName, intent.defVersion)
      const outputStep = preset?.outputStepSeq !== undefined
        ? engineSteps.find((s) => s.seq === preset.outputStepSeq)
        : [...engineSteps].reverse().find((s) => s.status === 'completed' && s.outputJson)
      result = parseJsonOrNull(outputStep?.outputJson ?? null)
      steps = engineSteps.map((s) => ({
        seq: s.seq,
        stepId: s.stepId,
        stepType: s.stepType,
        toolName: s.toolName,
        status: s.status,
        dependsOn: s.dependsOn,
        waitReason: s.waitReason,
        conditionExpr: s.conditionExpr,
        conditionResult: s.conditionResult,
        input: parseJsonOrNull(s.inputJson),
        output: parseJsonOrNull(s.outputJson),
        failureCode: s.failureCode,
        attempts: this.attempts.listByStep(s.stepId).map((a) => ({
          callId: a.callId,
          attemptNo: a.attemptNo,
          dispatchState: a.dispatchState,
          externalRef: a.externalRef,
          failureCode: a.failureCode,
          idempotencyKey: a.idempotencyKey,
        })),
      }))
      openReconciliations = this.reconciliations.listOpen()
        .filter((r) => r.workflowId === intent.engineWorkflowId)
        .map((r) => ({
          reconciliationId: r.reconciliationId,
          stepId: r.stepId,
          externalSystem: r.externalSystem,
          dueAt: r.dueAt,
        }))
    }
    return {
      intentId: intent.intentId,
      defName: intent.defName,
      defVersion: intent.defVersion,
      tenant: intent.tenant,
      subject: intent.subject,
      phase: intent.phase,
      failureCode: intent.failureCode,
      conflictDetail: intent.conflictDetail,
      engineStatus,
      engineWorkflowId: intent.engineWorkflowId,
      result,
      steps,
      // 审计时间线（阶段 3 C2）：读模型直出，不新建执行路径
      auditTimeline: this.audit.listByIntent(intent.intentId).map((e) => ({
        eventKey: e.eventKey,
        kind: e.kind,
        subject: e.subject,
        occurredAt: e.occurredAt,
        reconstructed: e.reconstructed,
        stepId: e.stepId,
        denyCode: e.denyCode,
        message: e.message,
      })),
      auditGaps: this.audit.listGapsByIntent(intent.intentId).map((g) => ({
        gapId: g.gapId,
        reason: g.reason,
        scope: g.scope,
        status: g.status,
        detectedAt: g.detectedAt,
        acknowledgedBy: g.acknowledgedBy,
        acknowledgedAt: g.acknowledgedAt,
        acknowledgeReason: g.acknowledgeReason,
      })),
      openReconciliations,
      openAuditGaps: this.audit.listGapsByIntent(intent.intentId)
        .filter((g) => g.status === 'open')
        .map((g) => ({ gapId: g.gapId, reason: g.reason, scope: g.scope })),
    }
  }
}

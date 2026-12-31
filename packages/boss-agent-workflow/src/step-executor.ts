import type { BossAgentStorage } from '@boss-agent/storage'
import type { AttemptRepository } from './attempt-repository.js'
import type { WorkflowRepository } from './workflow-repository.js'
import type { ReconciliationRepository } from './reconciliation-repository.js'
import { EVIDENCE_FAILURE_CODES } from './retry-safety.js'
import { DispatchGate, GateDeniedError } from './dispatch-gate.js'
import { evaluateExpression, type EvalContext } from './expression.js'
import { resolveReferences } from './references.js'
import type { CallAttempt, StepInstance } from './workflow-types.js'

/**
 * 外部外呼客户端（由执行/连接器层实现）。
 * 返回外部系统的确定结论；执行器不自行假设副作用。
 */
export interface ExternalCaller {
  call(input: {
    workflowId: string
    stepId: string
    callId: string
    idempotencyKey: string | null
  }): Promise<ExternalOutcome>
}

export interface ExternalOutcome {
  /** 外部调用的传输结果 */
  httpStatus: number
  /**
   * 外部系统对副作用的结论（来自外部响应/契约，不由调用方声明）：
   * - succeeded：业务成功，有外部单据
   * - failed-no-side-effect：外部明确拒绝且契约保证未生效（可重试的前提）
   * - uncertain：超时/中断/语义不明，禁止自动重试
   */
  effect: 'succeeded' | 'failed-no-side-effect' | 'uncertain'
  externalRef?: string | null
  failureCode?: string | null
  /** 结构化业务结果（阶段 D：持久化到 steps.output_json 供下游引用）。 */
  result?: unknown
}

/**
 * 纯计算节点（阶段 D）：不外呼、不产生 attempt、不占用幂等键。
 * 入参是引用解析后的实际值 + 依赖闭包内的上游输出；返回值写入 output_json。
 * 实现必须是确定性的纯函数，不得产生副作用。
 */
export interface ComputeHandler {
  (input: { args: unknown; stepOutputs: ReadonlyMap<number, unknown>; workflowInput: unknown }): unknown
}

export type ComputeRegistry = ReadonlyMap<string, ComputeHandler>

/**
 * H3-1 §3.2 executor 证据事务依赖（必填；TS 必填参数不能位于可选参数之后，
 * 故构造器中排在 leaseMs/computes 之前）。storage 在外呼 await 之后开启唯一
 * 合并事务；uncertain 时同事务开对账行。owner 缺省 'system'。
 */
export interface StepExecutorReconciliationDeps {
  storage: BossAgentStorage
  repo: ReconciliationRepository
  externalSystem: string
  owner?: string
  dueInMs: number
}

/**
 * 执行前准备结果（调度器在授权前调用 prepare）：
 *  - skip：条件守卫不成立，步骤应置 skipped
 *  - failureCode：守卫求值/引用解析失败，步骤应置 failed（fail-closed，不外呼）
 *  - resolvedArguments：解析后的实际入参，供授权器判定
 */
export interface PrepareResult {
  skip?: boolean
  failureCode?: string
  resolvedArguments: Record<string, unknown> | null
  /** 已求值的守卫表达式与结论（写入步骤，供审计解释分支依据）。 */
  condition?: { expr: string; entered: boolean }
}

export interface ExecuteOnceResult {
  attempted: boolean
  gateDenied?: string
  attempt?: CallAttempt
  outcome?: ExternalOutcome
  /** compute 步骤的结果（无 attempt）。 */
  computed?: unknown
  /** 步骤已被跳过（守卫不成立），未执行。 */
  skipped?: boolean
  /** approval-gate 已挂起为 waiting/await_approval（H1），未派发、未外呼。 */
  heldForApproval?: boolean
  /** 引用解析后的实际入参（供调度器在授权时使用）。 */
  resolvedArguments?: Record<string, unknown> | null
  /** 本地失败原因（参数解析失败、compute 抛错等），步骤已置 failed。 */
  failureCode?: string
  /**
   * H3-1 §3.2/§4：证据 CAS 0 行——本次迟到回报的目标态已被恢复器/人工决议取代。
   * 携带本次想写的目标态与库中当前态；出现时事务内无任何步骤写/对账写/重算。
   */
  evidenceSuperseded?: {
    attemptId: string
    callId: string
    targetState: 'confirmed_succeeded' | 'confirmed_failed' | 'uncertain'
    currentState: string
    externalRef: string | null
  }
}

/**
 * 最小执行单元：认领步骤 → (条件守卫) → (compute | 创建并派发 attempt → 本地门禁 → 外呼)
 * → 证据落库。
 *
 * 不是调度器：不推进依赖、不循环重试、不恢复。重试资格（failed-no-side-effect
 * 是否真的允许新 attempt）由上层恢复/失败策略在外部结论基础上决定。
 *
 * 阶段 D 的执行顺序（对 domain-tool 与 compute 一致）：
 *   1. 认领（fencing）
 *   2. 求值条件守卫；不成立 → skipped（不派发、不外呼）
 *   3. 解析参数引用并写入 input_json（失败 → failed，fail-closed，不外呼）
 *   4. domain-tool：创建 attempt → 门禁 → 外呼 → 证据；
 *      compute：直接调用纯函数 → 写 output_json
 */
export class StepExecutor {
  private readonly gate: DispatchGate

  constructor(
    private readonly workflows: WorkflowRepository,
    private readonly attempts: AttemptRepository,
    private readonly caller: ExternalCaller,
    private readonly reconciliation: StepExecutorReconciliationDeps,
    private readonly leaseMs: number = 60_000,
    private readonly computes: ComputeRegistry = new Map(),
  ) {
    this.gate = new DispatchGate(workflows, attempts)
  }

  /**
   * 执行前准备（不认领、不写状态）：求值条件守卫 + 解析参数引用。
   * 调度器在授权前调用，使治理基于真实参数判定；executeOnce 复用同一结果。
   * 幂等：纯读，重复调用结果一致（表达式与上游输出在此刻是确定的）。
   */
  prepare(step: StepInstance, now: Date = new Date()): PrepareResult {
    void now
    let condition: { expr: string; entered: boolean } | undefined
    if (step.conditionExpr) {
      const guard = evaluateExpression(step.conditionExpr, this.evalContext(step))
      if (!guard.ok) {
        return { failureCode: `condition-error:${guard.error}`, resolvedArguments: null }
      }
      const entered = guard.value === true
      condition = { expr: step.conditionExpr, entered }
      if (!entered) return { skip: true, resolvedArguments: null, condition }
    }

    const resolved = resolveReferences(parseArgs(step.argumentsSnapshot), {
      ...this.evalContext(step),
      allowedStepSeqs: this.dependencySeqs(step),
    })
    if (!resolved.ok) {
      return { failureCode: `argument-resolve-failed:${resolved.error}`, resolvedArguments: null, condition }
    }
    const resolvedArgs =
      resolved.value !== null && typeof resolved.value === 'object' && !Array.isArray(resolved.value)
        ? (resolved.value as Record<string, unknown>)
        : null
    return { resolvedArguments: resolvedArgs, condition }
  }

  async executeOnce(
    stepId: string,
    owner: string,
    options: {
      idempotencyKey?: string | null
      now?: Date
      /** 调度器已调用 prepare 的结果；缺省时在认领后自行准备。 */
      prepared?: PrepareResult
    } = {},
  ): Promise<ExecuteOnceResult> {
    const now = options.now ?? new Date()

    // 1. 原子认领（拿 fencing token）
    const claim = this.workflows.claimStep(stepId, owner, now, this.leaseMs)
    if (!claim) return { attempted: false, gateDenied: 'claim-failed' }
    const step = claim.step

    // 2/3. 条件守卫 + 参数引用解析（使用调度器传入的结果；独立调用时现算）
    const prepared = options.prepared ?? this.prepare(step, now)
    if (prepared.condition) {
      this.workflows.setConditionVerdict(stepId, prepared.condition.expr, prepared.condition.entered, now)
    }
    if (prepared.failureCode) {
      this.workflows.settleFailedWithCode(stepId, prepared.failureCode, now)
      this.workflows.recomputeStatus(step.workflowId, now)
      return { attempted: false, failureCode: prepared.failureCode, resolvedArguments: null }
    }
    if (prepared.skip) {
      this.workflows.skipStep(stepId, now)
      return { attempted: false, skipped: true, resolvedArguments: null }
    }
    const resolvedArgs = prepared.resolvedArguments
    this.workflows.setStepIO(stepId, { inputJson: safeStringify(resolvedArgs) }, now)

    // 4a0. approval-gate（H1）：认领后挂起为 waiting/await_approval，不派 attempt、
    // 不外呼、不产业务结论；唯一恢复出口是 WorkflowRepository.settleApprovalGateTx
    // （人工 decide 事务）。authorizer 在 scheduler 层已先放行（与 compute 同路径）。
    if (step.stepType === 'approval-gate') {
      const held = this.workflows.holdForApproval(stepId, now)
      if (held?.status !== 'waiting') {
        // 并发状态变化（已被决议/取消）：不算失败，交回调度器重算
        this.workflows.recomputeStatus(step.workflowId, now)
        return { attempted: false, resolvedArguments: resolvedArgs }
      }
      return { attempted: true, heldForApproval: true, resolvedArguments: resolvedArgs }
    }

    // 4a. compute：纯函数，无 attempt、无外呼
    if (step.stepType === 'compute') {
      const handler = step.toolName ? this.computes.get(step.toolName) : undefined
      if (!handler) {
        const code = `compute-handler-missing:${step.toolName ?? 'null'}`
        this.workflows.settleFailedWithCode(stepId, code, now)
        this.workflows.recomputeStatus(step.workflowId, now)
        return { attempted: false, failureCode: code, resolvedArguments: resolvedArgs }
      }
      try {
        const ctx = this.evalContext(step)
        const computed = handler({
          args: resolvedArgs,
          stepOutputs: ctx.stepOutputs,
          workflowInput: ctx.input,
        })
        this.workflows.setStepIO(stepId, { outputJson: safeStringify(computed) }, now)
        this.workflows.settleSucceeded(stepId, now)
        this.workflows.recomputeStatus(step.workflowId, now)
        return { attempted: true, computed, resolvedArguments: resolvedArgs }
      } catch (error) {
        const code = `compute-failed:${error instanceof Error ? error.message : String(error)}`
        this.workflows.settleFailedWithCode(stepId, code, now)
        this.workflows.recomputeStatus(step.workflowId, now)
        return { attempted: false, failureCode: code, resolvedArguments: resolvedArgs }
      }
    }

    // 4b. domain-tool：创建 attempt 并完成派发 CAS；已存在在途则不外呼
    const attempt = this.attempts.createAndDispatch(
      {
        workflowId: step.workflowId,
        stepId,
        idempotencyKey: options.idempotencyKey ?? null,
      },
      claim.leaseToken,
      now,
    )
    if (!attempt) {
      this.workflows.recomputeStatus(step.workflowId, now)
      return { attempted: false, gateDenied: 'dispatch-already-exists' }
    }

    // 5. 本地派发门禁（HTTP 前最后一道本地检查）
    try {
      this.gate.assertDispatchStillValid({
        stepId,
        owner,
        leaseToken: claim.leaseToken,
        now,
      })
    } catch (error) {
      if (error instanceof GateDeniedError) {
        return { attempted: false, gateDenied: error.code, attempt }
      }
      throw error
    }

    // 6. 外呼（外部幂等/fencing 是重复副作用的最终防线）
    const outcome = await this.caller.call({
      workflowId: step.workflowId,
      stepId,
      callId: attempt.callId,
      idempotencyKey: attempt.idempotencyKey,
    })

    // 7. 外呼 await 之后才开启唯一一个合并事务（HTTP 不持事务、不跨 await 持锁）。
    // 证据条件 UPDATE（状态 CAS + 派发令牌同一条 SQL）+ 步骤收敛 + 对账同生共死，
    // 末尾恰好重算一次；CAS 0 行 = superseded，零步骤写/零对账/零重算（§3.2）。
    const targetState =
      outcome.effect === 'succeeded'
        ? 'confirmed_succeeded'
        : outcome.effect === 'failed-no-side-effect'
          ? 'confirmed_failed'
          : 'uncertain'
    const evidenceWrite = this.reconciliation.storage.transaction((tx) => {
      const write =
        outcome.effect === 'succeeded'
          ? this.attempts.markEvidenceAsExecutorTx(
              tx,
              {
                attemptId: attempt.attemptId,
                leaseToken: claim.leaseToken,
                evidence: { state: 'confirmed_succeeded', resultRef: null },
                externalRef: outcome.externalRef ?? null,
              },
              now,
            )
          : outcome.effect === 'failed-no-side-effect'
            ? this.attempts.markEvidenceAsExecutorTx(
                tx,
                {
                  attemptId: attempt.attemptId,
                  leaseToken: claim.leaseToken,
                  evidence: {
                    state: 'confirmed_failed',
                    failureCode: EVIDENCE_FAILURE_CODES.executorFailed(outcome.failureCode),
                  },
                  externalRef: null,
                },
                now,
              )
            : this.attempts.markEvidenceAsExecutorTx(
                tx,
                {
                  attemptId: attempt.attemptId,
                  leaseToken: claim.leaseToken,
                  evidence: { state: 'uncertain', reason: outcome.failureCode ?? 'uncertain' },
                  externalRef: outcome.externalRef ?? null,
                },
                now,
              )
      if (write.outcome === 'superseded') return write

      if (outcome.effect === 'succeeded') {
        // 结构化业务结果持久化到步骤（阶段 D 数据传递基础）
        if (outcome.result !== undefined) {
          this.workflows.setStepIOTx(tx, stepId, { outputJson: safeStringify(outcome.result) }, now)
        }
        this.workflows.settleSucceededTx(tx, stepId, now)
      } else if (outcome.effect === 'failed-no-side-effect') {
        // G11：取消与外呼竞争时，若已请求取消且确认失败无副作用，收敛为 cancelled；
        // 非取消实例 0 行，步骤保持 running，重试由调度器按 §3.5 谓词/授权判定。
        this.workflows.cancelConfirmedFailedStepsTx(tx, step.workflowId, now)
      } else {
        // uncertain：步骤 blocked + 对账责任同事务开启，不自动重试
        this.workflows.markBlockedUncertainTx(tx, stepId, now)
        this.reconciliation.repo.openWithFlagTx(
          tx,
          {
            workflowId: step.workflowId,
            stepId,
            attemptCallId: attempt.callId,
            externalSystem: this.reconciliation.externalSystem,
            externalRef: outcome.externalRef ?? null,
            owner: this.reconciliation.owner ?? 'system',
            dueAt: now.getTime() + this.reconciliation.dueInMs,
          },
          now,
        )
      }
      this.workflows.recomputeStatusTx(tx, step.workflowId, now)
      return write
    })

    if (evidenceWrite.outcome === 'superseded') {
      return {
        attempted: true,
        evidenceSuperseded: {
          attemptId: attempt.attemptId,
          callId: attempt.callId,
          targetState,
          currentState: evidenceWrite.currentState,
          externalRef: evidenceWrite.currentExternalRef,
        },
        resolvedArguments: resolvedArgs,
      }
    }

    return { attempted: true, attempt, outcome, resolvedArguments: resolvedArgs }
  }

  /** 依赖闭包内的步骤输出（按 seq）。不在闭包内的步骤不可被引用。 */
  private dependencySeqs(step: StepInstance): Set<number> {
    const all = this.workflows.listSteps(step.workflowId)
    const byId = new Map(all.map((s) => [s.stepId, s]))
    const seqs = new Set<number>()
    const stack = [...step.dependsOn]
    while (stack.length > 0) {
      const id = stack.pop()!
      const dep = byId.get(id)
      if (!dep || seqs.has(dep.seq)) continue
      seqs.add(dep.seq)
      stack.push(...dep.dependsOn)
    }
    return seqs
  }

  /**
   * 表达式/引用上下文：工作流入参 + 依赖闭包内已完成步骤的输出。
   * 只暴露 completed 且有 output_json 的步骤，避免读到未终结分支的半成品。
   */
  private evalContext(step: StepInstance): EvalContext {
    const allowed = this.dependencySeqs(step)
    const outputs = new Map<number, unknown>()
    for (const s of this.workflows.listSteps(step.workflowId)) {
      if (!allowed.has(s.seq) || s.status !== 'completed' || !s.outputJson) continue
      try {
        outputs.set(s.seq, JSON.parse(s.outputJson) as unknown)
      } catch {
        // 输出损坏：不纳入引用空间，引用到它时会报"不可引用"，而不是静默给错值
      }
    }
    const wf = this.workflows.getWorkflow(step.workflowId)
    let input: unknown = {}
    if (wf?.inputJson) {
      try {
        input = JSON.parse(wf.inputJson) as unknown
      } catch {
        input = {}
      }
    }
    return { input, stepOutputs: outputs }
  }
}

function parseArgs(snapshot: string | null): unknown {
  if (!snapshot) return null
  try {
    return JSON.parse(snapshot) as unknown
  } catch {
    return null
  }
}

function safeStringify(value: unknown): string {
  try {
    return JSON.stringify(value) ?? 'null'
  } catch {
    return 'null'
  }
}

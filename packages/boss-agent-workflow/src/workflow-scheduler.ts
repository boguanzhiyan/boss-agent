import type { AttemptRepository } from './attempt-repository.js'
import type { ReconciliationRepository } from './reconciliation-repository.js'
import type { WorkflowRepository } from './workflow-repository.js'
import { retrySafetyOf, type RetrySafety } from './retry-safety.js'
import { computeReady, computeSkipped, type StepAuthorizer } from './scheduler-support.js'
import type { StepExecutor } from './step-executor.js'
import type { StepInstance, WorkflowInstance } from './workflow-types.js'

export const DEFAULT_MAX_ATTEMPTS = 3

export interface TickOptions {
  /**
   * 执行者标识（写入步骤 lease_owner，用于 claimStep/DispatchGate 的 fencing）。
   * 必须是**执行权持有者**（Worker 租约 owner），不能是业务主体——否则同一发起人的
   * 两次 claim 会在租约未过期时互相抢占（H2 修复）。授权身份仍由 authorizer 决定。
   */
  runAs: string
  authorizer: StepAuthorizer
  now?: Date
  /** 单 tick 最多执行几个 ready 步骤（本期串行默认 1） */
  maxStepsPerTick?: number
  /**
   * H2：执行权自检。在**每个步骤派发前**调用；返回 false 表示执行者已失去
   * 执行权（Worker 租约被过期接管），调度器必须原地停止：
   * 不认领、不外呼、不改任何状态——把步骤完整留给新持有者。
   *
   * 为什么需要这一层：`claimStep` 只在认领那一刻校验步骤租约，挡得住"两个
   * 执行者抢同一步骤"，挡不住"一个已经失租的执行者继续认领并派发新步骤"。
   * 单 tick 可能跨越租约到期（tickAll 处理多个意图），只在轮次之间检查不够。
   *
   * 缺省（调试 tick / 单进程测试）不校验，保持既有语义。
   */
  executionRight?: () => boolean
  /**
   * ADR-0004 D7：审批有效性派发前校验。对被 approval-gate 守护的写步骤
   * （直接依赖 approval-gate 的 domain-tool）在授权通过后、认领派发前调用；
   * 返回 allowed=false 时调度器**不派发**（不消耗 attempt、不外呼），步骤转
   * `blocked_uncertain(await_human_input)`（实例按既有派生转 blocked），判定码
   * 进入 `TickResult.approvalDenied` 供调用方写 APPROVAL_EXECUTION_DENIED 审计。
   *
   * 引擎不持有审批仓储——判定逻辑由调用方（ExecutionEntry）注入；
   * 缺省不校验（与 executionRight 同型加性端口）。
   * D-4 起返回值允许 Promise（业务前提复核等只读查询是异步 I/O）；
   * 调度器一律 await（同步实现对调用方透明）。
   */
  approvalGuard?: (input: {
    workflow: WorkflowInstance
    step: StepInstance
    gateStep: StepInstance
    resolvedArguments: Record<string, unknown> | null
    now: Date
  }) => { allowed: true } | { allowed: false; code: string; detail: string }
    | Promise<{ allowed: true } | { allowed: false; code: string; detail: string }>
}

export interface TickResult {
  progressed: boolean
  executed: string[] // stepId（含 compute：执行了但无 attempt）
  denied: Array<{ stepId: string; denyCode: string }>
  /** 条件未选中而被跳过的步骤。 */
  skipped: string[]
  /** 本地失败（参数解析/compute 异常），步骤已 failed。 */
  failed: Array<{ stepId: string; failureCode: string }>
  terminal: boolean
  status: WorkflowInstance['status'] | null
  /**
   * H2：本 tick 因执行权丢失而提前停止（`TickOptions.executionRight` 返回 false）。
   * 调用方（Worker）必须停止推进，而不是当作"没有进展"继续下一轮。
   */
  executionRightLost?: boolean
  /**
   * H3-1 §3.5：本 tick evaluateRetries 命中重试安全拒绝的 confirmed_failed 步骤。
   * 步骤已 settleFailed 安全收住、绝不 ready；Entry 据此派生 `retry-safety-denied`
   * 审计 gap。引擎不直接写 gap 表（审计仓库在服务层），信号随 tick 结果上抛。
   */
  retrySafetyDenied?: Array<{
    stepId: string
    callId: string | null
    safety: Exclude<RetrySafety, 'no-side-effect'>
    failureCode: string | null
  }>
  /**
   * ADR-0004 D7：本 tick 被审批有效性 guard 拦截的写步骤（未派发、未消耗
   * attempt；步骤已转 blocked_uncertain(await_human_input)，实例派生 blocked）。
   * 调用方（ExecutionEntry）据此写 APPROVAL_EXECUTION_DENIED 审计事件。
   */
  approvalDenied?: Array<{ stepId: string; code: string; detail: string }>
  /**
   * H3-1 §4：执行器某次迟到回报的证据 CAS 0 行（attempt 已被恢复器/人工接管）。
   * 命中后 runTick 立即结束本 tick（不进 attempted/skipped/failed 分支、跳过结尾
   * recomputeStatus——步骤状态已由接管方事务确定），ExecutionEntry 据此转
   * wf-evidence-superseded 信号。本 tick 常规 B 类事件交下轮 reconcileAll 幂等补齐。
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
 * 依赖驱动调度器：单次 tick 推进工作流。非常驻、可重入，靠 Repository CAS 保证幂等。
 *
 * 边界：
 * - 只推进一个工作流；不并行执行、不补偿、不接真实 ERP。
 * - 不自己外呼（经 StepExecutor）；不做恢复回查（经 WorkflowRecoveryService，启动时先跑）。
 * - uncertain 步骤绝不重试；confirmed_failed 仅在"无副作用证据 + 失败策略 + 重新授权 +
 *   未超 maxAttempts + 幂等契约"全部满足时回 ready，由后续 tick 执行（新 attempt/新 callId）。
 */
export class WorkflowScheduler {
  constructor(
    private readonly workflows: WorkflowRepository,
    private readonly attempts: AttemptRepository,
    private readonly reconciliations: ReconciliationRepository,
    private readonly executor: StepExecutor,
  ) {}

  async runTick(workflowId: string, options: TickOptions): Promise<TickResult> {
    const now = options.now ?? new Date()
    const result: TickResult = {
      progressed: false,
      executed: [],
      denied: [],
      skipped: [],
      failed: [],
      terminal: false,
      status: null,
    }

    const workflow = this.workflows.getWorkflow(workflowId)
    if (!workflow) throw new Error(`workflow not found: ${workflowId}`)
    if (workflow.cancelRequested || ['succeeded', 'failed', 'cancelled'].includes(workflow.status)) {
      return { ...result, terminal: true, status: workflow.status }
    }

    // H2：进入 tick 就先确认执行权。tick 内部的失败传播/重试评估/ready 迁移都是
    // 状态写入，失租的执行者一条都不能提交——整轮原地返回，不读不写。
    if (options.executionRight && !options.executionRight()) {
      return { ...result, status: workflow.status, executionRightLost: true }
    }

    // 1) 先收敛 confirmed_failed：按失败策略回 ready（重试）或置 failed（abort/超限/撤权）
    await this.evaluateRetries(workflow, this.workflows.listSteps(workflowId), options, result, now)

    // 2) 失败传播：终态 failed 步骤的 pending/ready 下游置 failed（dependency-failed）
    result.progressed = this.propagateFailures(this.workflows.listSteps(workflowId), now) || result.progressed

    // 2b) 跳过传播：条件未选中分支的下游链 → skipped（多趟，沿依赖链扩散）
    result.progressed = this.propagateSkips(workflowId, now) || result.progressed

    // 3) 依赖满足的 pending → ready
    const fresh = this.workflows.listSteps(workflowId)
    for (const step of computeReady(fresh)) {
      this.workflows.markReady(step.stepId, now)
      result.progressed = true
    }

    // 4) 串行执行：取一个 ready，重新授权后执行
    const allSteps = this.workflows.listSteps(workflowId)
    const byId = new Map(allSteps.map((s) => [s.stepId, s] as const))
    const ready = allSteps
      .filter((s) => s.status === 'ready')
      .sort((a, b) => a.seq - b.seq)
      .slice(0, options.maxStepsPerTick ?? 1)

    for (const step of ready) {
      // H2：派发前校验执行权。失租的执行者必须原地停止，不能认领/外呼/改状态，
      // 把该步骤完整留给接管者（否则旧执行者会在失租后继续产生新的外部副作用）。
      if (options.executionRight && !options.executionRight()) {
        result.executionRightLost = true
        break
      }
      // 阶段 D：先解析引用再授权。治理必须看到真实参数（plant/materialCode），
      // 而不是定义期模板 ${input.plant}；否则合法请求会被误判 out-of-scope。
      const pre = this.executor.prepare(step, now)
      // 分支依据必须先落库：跳过/拒绝的步骤同样要能解释"为什么没走这条分支"
      if (pre.condition) {
        this.workflows.setConditionVerdict(step.stepId, pre.condition.expr, pre.condition.entered, now)
      }
      if (pre.skip) {
        this.workflows.skipStep(step.stepId, now)
        result.skipped.push(step.stepId)
        result.progressed = true
        continue
      }
      if (pre.failureCode) {
        this.workflows.settleFailedWithCode(step.stepId, pre.failureCode, now)
        result.failed.push({ stepId: step.stepId, failureCode: pre.failureCode })
        result.progressed = true
        continue
      }

      const decision = await options.authorizer.authorize({
        workflow,
        step,
        resolvedArguments: pre.resolvedArguments,
      })
      if (!decision.allowed) {
        // 身份缺失/撤权/治理异常：fail-closed，步骤失败
        this.workflows.settleFailed(step.stepId, now)
        result.denied.push({ stepId: step.stepId, denyCode: decision.denyCode ?? 'denied' })
        result.progressed = true
        continue
      }
      // ADR-0004 D7：审批有效性派发前校验（被 approval-gate 守护的写步骤）。
      // 拦截 ≠ 授权拒绝：授权过了不代表审批仍有效（过期/快照漂移/实例态变化）。
      // 注意 dependsOn 存的是引擎 step_id（materialization 写入），不是 seq。
      if (options.approvalGuard && step.stepType === 'domain-tool') {
        const gateStep = (step.dependsOn ?? [])
          .map((id) => byId.get(id))
          .find((s) => s?.stepType === 'approval-gate')
        if (gateStep !== undefined) {
          const verdict = await options.approvalGuard({
            workflow,
            step,
            gateStep,
            resolvedArguments: pre.resolvedArguments,
            now,
          })
          if (!verdict.allowed) {
            // 不派发（不消耗 attempt、不外呼）；步骤 blocked_uncertain(await_human_input)，
            // 实例派生 blocked——人工处置（取消实例 + 新实例，ADR §7 fail-closed 口径）。
            this.workflows.blockStepForApprovalDenied(step.stepId, now)
            ;(result.approvalDenied ??= []).push({ stepId: step.stepId, code: verdict.code, detail: verdict.detail })
            result.progressed = true
            continue
          }
        }
      }
      // compute 步骤不外呼、不产生 attempt，也就没有幂等键
      const idempotencyKey = step.stepType === 'compute' ? null : this.pickIdempotencyKey(step)
      const exec = await this.executor.executeOnce(step.stepId, options.runAs, {
        idempotencyKey,
        now,
        prepared: pre,
      })
      // H3-1 §4.2-2：迟到回报被围栏拦截。立即结束本 tick：不进任何既有
      // executed/skipped/failed 分支，跳过结尾 recomputeStatus（接管方事务已定
      // 步骤状态），把 superseded 信号随 TickResult 交给 Entry 转异常。
      if (exec.evidenceSuperseded) {
        return { ...result, evidenceSuperseded: exec.evidenceSuperseded }
      }
      if (exec.attempted) {
        result.executed.push(step.stepId)
        result.progressed = true
      } else if (exec.skipped) {
        // 条件未选中：步骤已 skipped，分支推进本身也是进展
        result.skipped.push(step.stepId)
        result.progressed = true
      } else if (exec.failureCode) {
        // 参数解析/compute 本地失败：步骤已 failed，需让 tick 继续收敛
        result.failed.push({ stepId: step.stepId, failureCode: exec.failureCode })
        result.progressed = true
      }
    }

    const finalStatus = this.workflows.recomputeStatus(workflowId, now)
    result.status = finalStatus
    result.terminal = ['succeeded', 'failed', 'cancelled'].includes(finalStatus)
    return result
  }

  /**
   * confirmed_failed 重试评估。retry-eligible 不能只看状态名（评审规范第 27 条），
   * 必须先过 §3.5 集中谓词 retrySafetyOf：只有白名单命名空间 failure_code 的
   * confirmed_failed 才属 no-side-effect；compensated/unknown 一律不 ready、
   * settleFailed 安全收住并派生 retry-safety-denied 告警。白名单通过后仍需：
   * failure_policy=retry + 未超 maxAttempts + 重新授权通过 + 幂等键存在，
   * 任一不满足 → failed。
   */
  private async evaluateRetries(
    workflow: WorkflowInstance,
    steps: StepInstance[],
    options: TickOptions,
    result: TickResult,
    now: Date,
  ): Promise<void> {
    for (const step of steps.filter((s) => s.status === 'running')) {
      const attempts = this.attempts.listByStep(step.stepId)
      const latest = attempts[attempts.length - 1]
      if (!latest || latest.dispatchState !== 'confirmed_failed') continue

      // H3-1 §3.5 防御性前置闸：状态名不编码副作用安全。命中 compensated/unknown
      // （旧库造数、人工已补偿决议等异常组合）时绝不进入 policy/授权/ready 路径，
      // 直接 failed 收住并随 TickResult 上报告警信号。
      const safety = retrySafetyOf(latest)
      if (safety !== 'no-side-effect') {
        this.workflows.settleFailed(step.stepId, now)
        result.retrySafetyDenied ??= []
        result.retrySafetyDenied.push({
          stepId: step.stepId,
          callId: latest.callId,
          safety,
          failureCode: latest.failureCode,
        })
        result.progressed = true
        continue
      }

      const reasons: string[] = []
      if (step.failurePolicy !== 'retry') reasons.push('policy')
      if (attempts.length >= DEFAULT_MAX_ATTEMPTS) reasons.push('max-attempts')
      if (!latest.idempotencyKey) reasons.push('no-idempotency-key')

      // 只有"其余条件都已满足、可能真的重试"时才重新授权。abort/超限/无幂等键
      // 已经足以拒绝，再授权一次既无意义，又会写出一条误导性的 deny 审计
      // （例如 E 用例：真实失败原因是 not-found，审计里却出现 out-of-scope）。
      if (reasons.length === 0) {
        // 重授权必须基于解析后的真实参数：定义期快照仍是 ${input.plant} 模板，
        // 治理会把模板当作工厂编码而误判 out-of-scope，使合法重试被永久拒绝。
        // 守卫求值依赖上游输出，而确认失败的上游此时是 failed、输出已不可引用，
        // 因此解析失败/守卫不再成立都应视为"不可重试"，而不是升级成新的本地失败。
        const pre = this.executor.prepare(step, now)
        if (pre.failureCode) {
          reasons.push(pre.failureCode)
        } else if (pre.skip) {
          // 守卫已不再进入该分支：终态应为 skipped（非失败），与执行路径一致
          this.workflows.skipStep(step.stepId, now)
          result.skipped.push(step.stepId)
          result.progressed = true
          continue
        }
        if (reasons.length === 0) {
          const auth = await options.authorizer.authorize({
            workflow,
            step,
            resolvedArguments: pre.resolvedArguments,
          })
          if (!auth.allowed) {
            reasons.push(auth.denyCode ?? 'denied')
            result.denied.push({ stepId: step.stepId, denyCode: auth.denyCode ?? 'denied' })
          }
        }
      }

      if (reasons.length > 0) {
        this.workflows.settleFailed(step.stepId, now)
      } else {
        // 回到 ready；新 attempt/新 callId/复用 idempotencyKey 由下一次 executeOnce 完成
        this.workflows.settleReadyForRetry(step.stepId, now)
      }
      result.progressed = true
    }
  }

  /**
   * 失败传播：终态 failed 步骤的未完成下游 → failed（reason=dependency-failed）。
   * 独立分支（不依赖失败步骤）不受影响；blocked_uncertain 不触发失败传播。
   */
  private propagateFailures(steps: StepInstance[], now: Date): boolean {
    const byId = new Map(steps.map((s) => [s.stepId, s]))
    let changed = false
    let changedInPass = true
    // 多趟传播（失败沿依赖链向下扩散）
    while (changedInPass) {
      changedInPass = false
      for (const step of steps) {
        if (!['pending', 'ready', 'waiting'].includes(step.status)) continue
        const failedDep = step.dependsOn.find((d) => byId.get(d)?.status === 'failed')
        if (failedDep) {
          const settled = this.workflows.settleFailed(step.stepId, now)
          if (settled && settled.status === 'failed') {
            step.status = 'failed'
            changed = changedInPass = true
          }
        }
      }
    }
    return changed
  }

  /**
   * 跳过传播：任一依赖已 skipped 的 pending 步骤置 skipped，沿依赖链多趟扩散。
   * skipped 是"分支未选中"的正常终态，不触发失败传播、不产生审计缺口。
   */
  private propagateSkips(workflowId: string, now: Date): boolean {
    let changed = false
    for (let pass = 0; pass < 64; pass++) {
      const candidates = computeSkipped(this.workflows.listSteps(workflowId))
      if (candidates.length === 0) break
      for (const step of candidates) {
        if (this.workflows.skipStep(step.stepId, now)) changed = true
      }
    }
    return changed
  }

  /**
   * 确定步骤的稳定幂等键：
   * - 已有 attempt 带键（重试）：复用原键（新 attempt 同键、新 callId）；
   * - 首次执行：由 workflow+step 标识确定性生成，保证同一逻辑操作键稳定、
   *   不同步骤键不同。真实连接器也可用此外部键做服务端去重。
   */
  private pickIdempotencyKey(step: StepInstance): string {
    const attempts = this.attempts.listByStep(step.stepId)
    const existing = attempts.filter((a) => a.idempotencyKey)
    if (existing.length) return existing[existing.length - 1].idempotencyKey as string
    return `wf:${step.workflowId}:step:${step.stepId}`
  }
}

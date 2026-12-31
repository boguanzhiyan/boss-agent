import type { AttemptRepository } from './attempt-repository.js'
import type { WorkflowRepository } from './workflow-repository.js'

/**
 * 本地派发门禁（派发提交之后、HTTP 外呼之前的最后一道本地检查）。
 *
 * 无副作用：只读 step/attempt，不认领、不重试、不外呼、不改状态。
 *
 * 边界（重要）：门禁通过只表示"检查这一刻"执行权有效，不保证 HTTP 物理上只发一次。
 * 已经越过门禁、随后暂停再恢复的旧执行者无法被本地门禁阻止——该窗口的重复副作用
 * 只能由外部系统的幂等/fencing 契约防止；无契约时结果必须阻塞、不得自动重试。
 */
export class DispatchGate {
  constructor(
    private readonly workflows: WorkflowRepository,
    private readonly attempts: AttemptRepository,
  ) {}

  /**
   * 校验当前执行者仍持有派发资格。
   * @throws GateDeniedError 任一条件不满足；调用方必须停止外呼
   */
  assertDispatchStillValid(input: {
    stepId: string
    owner: string
    leaseToken: string
    now?: Date
  }): void {
    const now = (input.now ?? new Date()).getTime()

    const step = this.workflows.getStep(input.stepId)
    if (!step) throw new GateDeniedError('step-not-found', '步骤不存在')

    if (step.leaseOwner !== input.owner) {
      throw new GateDeniedError('lease-owner-changed', '派发租约已被其他执行者接管')
    }
    if (step.leaseToken !== input.leaseToken) {
      throw new GateDeniedError('lease-token-changed', '租约令牌已失效（被重新认领）')
    }
    if (step.leaseUntil === null || step.leaseUntil <= now) {
      throw new GateDeniedError('lease-expired', '派发租约已过期')
    }
    if (step.status !== 'running') {
      throw new GateDeniedError('step-not-running', `步骤当前状态 ${step.status} 不允许外呼`)
    }

    // 该步骤当前在途、且令牌匹配的 attempt 必须仍是 dispatched
    const active = this.attempts
      .listByStep(input.stepId)
      .find((a) => a.dispatchLeaseToken === input.leaseToken)
    if (!active) {
      throw new GateDeniedError('attempt-token-mismatch', '找不到与当前租约令牌匹配的尝试')
    }
    if (active.dispatchState !== 'dispatched') {
      throw new GateDeniedError('attempt-not-dispatched', `尝试状态 ${active.dispatchState} 不允许外呼`)
    }
  }
}

export class GateDeniedError extends Error {
  constructor(
    readonly code:
      | 'step-not-found'
      | 'lease-owner-changed'
      | 'lease-token-changed'
      | 'lease-expired'
      | 'step-not-running'
      | 'attempt-token-mismatch'
      | 'attempt-not-dispatched',
    message: string,
  ) {
    super(message)
    this.name = 'GateDeniedError'
  }
}

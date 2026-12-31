import type { CallAttempt, DispatchState } from './workflow-types.js'

/**
 * 重试安全三分类（H3-1 设计 §3.5；评审规范第 27 条）。
 *
 * dispatch_state 的状态名不编码副作用安全：同一个 confirmed_failed 可能来自
 * 契约断言无副作用的执行器/恢复器，也可能来自人工"已补偿"决议。是否允许重试
 * 必须凭 failure_code 命名空间显式分类，白名单之外一律 unknown（fail-closed）。
 */
export type RetrySafety = 'no-side-effect' | 'compensated' | 'unknown'

/**
 * failure_code 命名空间集中登记表（设计 §3.5 机制 4，单一事实源）：
 * 各 origin 的证据写入只准使用本表的码；uncertain 的 reason 透传不在此表。
 */
export const EVIDENCE_FAILURE_CODES = {
  executorFailed: (code?: string | null): string => `executor-failed:${code ?? 'unspecified'}`,
  /** H3-2：补偿执行器持令牌回报的无副作用失败码。 */
  compensationExecutorFailed: (code?: string | null): string =>
    `compensation-executor-failed:${code ?? 'unspecified'}`,
  recoveryFoundFailedNoSideEffect: 'recovery:found-failed-no-side-effect',
  recoveryNotFoundSafe: 'recovery:not-found-safe',
  manualConfirmedFailedNoSideEffect: 'manual-resolve:confirmed_failed:no-side-effect',
  manualCompensated: 'manual-resolve:compensated',
  manualReplay: (resolution: string): string => `manual-replay:${resolution}`,
  /** H3-2：人工对补偿动作的决议（与正向同构、同规则）。 */
  manualCompensationResolveConfirmedFailed: 'manual-compensation-resolve:confirmed_failed_no_side_effect',
  manualCompensationResolveCompensated: 'manual-compensation-resolve:compensated',
  manualCompensationReplayConfirmedFailed: 'manual-compensation-replay:confirmed_failed_no_side_effect',
  /** H3-2：补偿恢复器只读回查的无副作用码（不持动作令牌）。 */
  compensationRecoveryFoundFailed: 'compensation-recovery:found-failed-no-side-effect',
  compensationRecoveryNotFoundSafe: 'compensation-recovery:not-found-safe',
} as const

const RECOVERY_NO_SIDE_EFFECT: ReadonlySet<string> = new Set([
  EVIDENCE_FAILURE_CODES.recoveryFoundFailedNoSideEffect,
  EVIDENCE_FAILURE_CODES.recoveryNotFoundSafe,
])

/**
 * 判定一个已派发尝试的终态证据属于哪类重试安全类别。纯函数、无 IO。
 * 非 confirmed_failed（含 uncertain/终态成功/未派发）一律 unknown。
 */
export function retrySafetyOf(
  attempt: Pick<CallAttempt, 'dispatchState' | 'failureCode'>,
): RetrySafety {
  if (attempt.dispatchState !== 'confirmed_failed') return 'unknown'
  const code = attempt.failureCode
  if (!code) return 'unknown'
  if (code.startsWith('executor-failed:')) return 'no-side-effect'
  if (code.startsWith('compensation-executor-failed:')) return 'no-side-effect'
  if (RECOVERY_NO_SIDE_EFFECT.has(code)) return 'no-side-effect'
  if (code.startsWith('compensation-recovery:')) return 'no-side-effect'
  if (code === EVIDENCE_FAILURE_CODES.manualConfirmedFailedNoSideEffect) return 'no-side-effect'
  if (code === EVIDENCE_FAILURE_CODES.manualCompensationResolveConfirmedFailed) return 'no-side-effect'
  if (code === EVIDENCE_FAILURE_CODES.manualCompensationReplayConfirmedFailed) return 'no-side-effect'
  if (code === EVIDENCE_FAILURE_CODES.manualCompensated) return 'compensated'
  if (code === EVIDENCE_FAILURE_CODES.manualCompensationResolveCompensated) return 'compensated'
  return 'unknown'
}

/** 仅用于类型约束：origin 化证据写入的目标态。 */
export type EvidenceTargetState = Extract<
  DispatchState,
  'confirmed_succeeded' | 'confirmed_failed' | 'uncertain'
>

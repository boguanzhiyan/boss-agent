/**
 * 请求/回合竞态纯状态机。
 *
 * 从演示 Turn 生命周期与 main 工作流竞态语义抽取：单一终态、撤销/超时优先于
 * 晚到成功、成功不重派、不确定结果不自动转换、零外呼负向验收。无 sleep、
 * 无 Worker、无数据库、无 HTTP；夹具显式给出交错顺序并断言唯一终态。
 */

import type { ConnectError, ConnectErrorCode } from './gateway-connect.js'

export type TurnTerminalStatus = 'succeeded' | 'failed' | 'denied' | 'cancelled' | 'blocked_uncertain'
export type TurnRaceStatus = 'running' | TurnTerminalStatus
export type TurnEventKind =
  | 'start' | 'authorize' | 'dispatch' | 'succeed' | 'fail'
  | 'cancel' | 'logout' | 'timeout' | 'revoke' | 'late-success'
  | 'duplicate-dispatch' | 'retry' | 'reconcile-unknown'

export interface TurnRaceEvent {
  readonly kind: TurnEventKind
  readonly callId?: string
  readonly requestId?: string
  readonly userId?: string
  readonly evidence?: 'succeeded' | 'failed' | 'no-side-effect' | 'unknown' | 'none'
}

export interface TurnRaceState {
  readonly status: TurnRaceStatus
  readonly callIds: readonly string[]
  readonly outboundCalls: number
  readonly auditEvents: readonly string[]
  readonly terminalReason: string | null
  readonly reconciliationOpen: boolean
}

export interface TurnRaceFixture {
  readonly turnRequestId: string
  readonly requestId: string
  readonly userId: string
  readonly deadlineAt: number
  /** 只用可解析毫秒数比较，SQLite datetime 空格格式不做字符串字典序比较。 */
  readonly now: number
  readonly events: readonly TurnRaceEvent[]
}

export interface TurnRaceResult {
  readonly state: TurnRaceState
  readonly errors: readonly ConnectError[]
}

export function initialTurnRaceState(): TurnRaceState {
  return Object.freeze({ status: 'running', callIds: Object.freeze([]), outboundCalls: 0, auditEvents: Object.freeze([]), terminalReason: null, reconciliationOpen: false })
}

function transition(state: TurnRaceState, patch: Partial<TurnRaceState>): TurnRaceState {
  return Object.freeze({ ...state, ...patch })
}

function failClosed(state: TurnRaceState, status: TurnTerminalStatus, reason: string, audit: string): TurnRaceState {
  return transition(state, {
    status, terminalReason: reason,
    auditEvents: Object.freeze([...state.auditEvents, audit]),
  })
}

function error(code: ConnectErrorCode, message: string): ConnectError {
  return Object.freeze({ error: Object.freeze({ code, message }) })
}

/**
 * 按显式事件序列折叠状态，不依赖墙钟或并发调度。
 * 终态不可逆；撤销/取消/登出/超时优先于晚到成功；每个 callId 最多一次外呼。
 */
export function replayTurnRace(fixture: TurnRaceFixture): TurnRaceResult {
  const errors: ConnectError[] = []
  let state = initialTurnRaceState()
  let authorized = false
  let dispatched = false
  const seenCallIds = new Set<string>()
  const terminal = (): boolean => state.status !== 'running'

  for (const event of fixture.events) {
    const bindingMismatch = (event.requestId !== undefined && event.requestId !== fixture.requestId)
      || (event.userId !== undefined && event.userId !== fixture.userId)
    if (bindingMismatch && !terminal()) {
      errors.push(error('invalid-gateway-envelope', '跨请求/跨用户的晚到结果拒绝'))
      state = failClosed(state, 'failed', 'binding-mismatch', 'ORPHAN_RESULT')
      continue
    }
    if (fixture.now >= fixture.deadlineAt && !terminal() && event.kind !== 'timeout') {
      state = failClosed(state, 'failed', 'turn-timeout', 'TASK_INTERRUPTED')
      continue
    }
    if (terminal()) {
      if (event.kind === 'late-success' || event.kind === 'succeed' || event.kind === 'dispatch' || event.kind === 'retry') {
        errors.push(error('evidence-insufficient', '终态之后的结果/重派拒绝'))
        state = transition(state, { auditEvents: Object.freeze([...state.auditEvents, 'ORPHAN_RESULT']) })
      }
      continue
    }
    switch (event.kind) {
      case 'start':
        state = transition(state, { auditEvents: Object.freeze([...state.auditEvents, 'TASK_RUNNING']) })
        break
      case 'authorize':
        authorized = true
        state = transition(state, { auditEvents: Object.freeze([...state.auditEvents, 'AUTHORIZED']) })
        break
      case 'dispatch':
      case 'duplicate-dispatch': {
        const callId = event.callId
        if (!authorized || !callId || seenCallIds.has(callId) || dispatched) {
          errors.push(error('authorization-unavailable', '未授权、无效 callId 或重复派发拒绝'))
          state = failClosed(state, 'failed', 'dispatch-gate-denied', 'AUTH_DENIED')
          break
        }
        seenCallIds.add(callId)
        dispatched = true
        state = transition(state, {
          callIds: Object.freeze([...state.callIds, callId]),
          outboundCalls: state.outboundCalls + 1,
          auditEvents: Object.freeze([...state.auditEvents, 'TOOL_DISPATCHED']),
        })
        break
      }
      case 'succeed':
        if (!dispatched || event.evidence !== 'succeeded' || event.callId === undefined
          || !state.callIds.includes(event.callId)) {
          errors.push(error('evidence-insufficient', '缺成功证据不得宣称成功'))
          state = failClosed(state, 'failed', 'evidence-incomplete', 'TOOL_FAILED')
        } else {
          state = transition(state, {
            status: 'succeeded', terminalReason: 'tool-succeeded',
            auditEvents: Object.freeze([...state.auditEvents, 'TOOL_SUCCEEDED']),
          })
        }
        break
      case 'fail':
        state = transition(state, {
          status: event.evidence === 'unknown' ? 'blocked_uncertain' : 'failed',
          terminalReason: event.evidence === 'unknown' ? 'external-result-unknown' : 'tool-failed',
          reconciliationOpen: event.evidence === 'unknown',
          auditEvents: Object.freeze([...state.auditEvents, event.evidence === 'unknown' ? 'TASK_INTERRUPTED' : 'TOOL_FAILED']),
        })
        break
      case 'cancel':
      case 'logout':
      case 'revoke':
        state = failClosed(state, 'cancelled', event.kind, 'TOOL_CANCELLED')
        break
      case 'timeout':
        state = failClosed(state, 'failed', 'turn-timeout', 'TASK_INTERRUPTED')
        break
      case 'late-success':
        errors.push(error('evidence-insufficient', '晚到成功不得覆盖已发生事实'))
        state = failClosed(state, 'blocked_uncertain', 'late-result', 'ORPHAN_RESULT')
        break
      case 'retry':
        if (event.evidence !== 'no-side-effect') {
          errors.push(error('authorization-unavailable', '重试证据不确定时 fail-closed，零新外呼'))
          state = failClosed(state, 'blocked_uncertain', 'retry-fail-closed', 'AUTH_DENIED')
        }
        break
      case 'reconcile-unknown':
        state = failClosed(state, 'blocked_uncertain', 'reconciliation-required', 'TASK_INTERRUPTED')
        state = transition(state, { reconciliationOpen: true })
        break
    }
  }
  return Object.freeze({ state, errors: Object.freeze(errors) })
}

/** 工作流步骤依赖引用引擎 step_id，不使用展示用 seq。 */
export interface WorkflowStepSpec {
  readonly stepId: string
  readonly seq: number
  readonly dependsOn: readonly string[]
}

export function assertStepDependencies(steps: readonly WorkflowStepSpec[]): void {
  const ids = new Set(steps.map(step => step.stepId))
  for (const step of steps) {
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(step.stepId)) throw new Error('invalid-step-id')
    for (const dependency of step.dependsOn) {
      if (!ids.has(dependency) || dependency === step.stepId) throw new Error('depends_on-must-reference-engine-step-id')
    }
  }
}

/** 零 attempt 的 blocked_uncertain 步骤不得由人工 retryStep 自动转换。 */
export function canManualRetryStep(input: {
  readonly status: 'blocked_uncertain' | 'failed' | 'completed'
  readonly attemptCount: number
  readonly evidence?: 'no-side-effect' | 'succeeded' | 'unknown'
}): { readonly allowed: boolean; readonly httpStatus: 200 | 409; readonly reason: string } {
  if (input.status === 'completed' || input.evidence === 'succeeded') return { allowed: false, httpStatus: 409, reason: '成功不重派' }
  if (input.status === 'blocked_uncertain' || input.attemptCount === 0 || input.evidence === 'unknown' || input.evidence === undefined) {
    return { allowed: false, httpStatus: 409, reason: 'uncertain 不自动转换且零 attempt 步骤必须经证据回查' }
  }
  if (input.evidence !== 'no-side-effect') return { allowed: false, httpStatus: 409, reason: '重试证据不足' }
  return { allowed: true, httpStatus: 200, reason: '确认无副作用后可重试，仍须重新授权' }
}

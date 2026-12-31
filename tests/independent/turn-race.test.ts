import { describe, expect, it } from 'vitest'
import {
  assertStepDependencies,
  canManualRetryStep,
  replayTurnRace,
  type TurnEventKind,
  type TurnRaceFixture,
} from '@boss-agent/contracts'

const base = { turnRequestId: 'turn_request_0001', requestId: 'request_00000001', userId: 'employee-a', deadlineAt: 2000, now: 1000 }
const reorder = (...kinds: TurnEventKind[]): TurnRaceFixture => ({
  ...base,
  events: kinds.map(kind => ({
    kind,
    ...(kind === 'dispatch' || kind === 'duplicate-dispatch' ? { callId: 'call_00000001' } : {}),
    ...(kind === 'succeed' ? { evidence: 'succeeded' as const, callId: 'call_00000001' } : {}),
    ...(kind === 'retry' ? { evidence: 'no-side-effect' as const } : {}),
  })),
})

describe('竞态与负向用例纯状态机', () => {
  it('所有交错顺序只产生唯一终态，晚到成功不得覆盖取消/登出/超时/撤权', () => {
    const orders: TurnEventKind[][] = [
      ['cancel', 'start', 'authorize', 'dispatch', 'succeed'],
      ['start', 'authorize', 'dispatch', 'cancel', 'late-success'],
      ['start', 'authorize', 'dispatch', 'succeed', 'logout'],
      ['start', 'authorize', 'dispatch', 'revoke', 'succeed'],
      ['start', 'authorize', 'dispatch', 'timeout', 'late-success'],
      ['start', 'authorize', 'dispatch', 'late-success', 'cancel'],
    ]
    for (const kinds of orders) {
      const result = replayTurnRace(reorder(...kinds))
      expect(result.state.status).not.toBe('running')
      expect(result.state.auditEvents.filter(event => ['TOOL_SUCCEEDED', 'TOOL_FAILED', 'TOOL_CANCELLED', 'TASK_INTERRUPTED'].includes(event)).length).toBeLessThanOrEqual(1)
      expect(result.state.terminalReason).toBeTruthy()
      expect(Object.isFrozen(result.state)).toBe(true)
    }
  })

  it('成功事件必须绑定已派发 callId，跨 callId 或省略 callId 均为孤儿结果', () => {
    for (const callId of [undefined, 'call_00000002']) {
      const orphan = replayTurnRace({
        ...base,
        events: [
          { kind: 'start' }, { kind: 'authorize' }, { kind: 'dispatch', callId: 'call_00000001' },
          { kind: 'succeed', callId, evidence: 'succeeded' },
        ],
      })
      expect(orphan.state.status).toBe('failed')
      expect(orphan.state.outboundCalls).toBe(1)
      expect(orphan.state.auditEvents).toContain('TOOL_FAILED')
    }
  })

  it('撤销先于晚到成功时仍保留已发生外呼事实，且晚到结果进审计', () => {
    const result = replayTurnRace({
      ...base,
      events: [
        { kind: 'start' }, { kind: 'authorize' }, { kind: 'dispatch', callId: 'call_00000001' },
        { kind: 'revoke' }, { kind: 'late-success', callId: 'call_00000001', evidence: 'succeeded' },
      ],
    })
    expect(result.state.status).toBe('cancelled')
    expect(result.state.outboundCalls).toBe(1)
    expect(result.state.callIds).toEqual(['call_00000001'])
    expect(result.state.auditEvents).toContain('ORPHAN_RESULT')
    expect(result.errors.length).toBeGreaterThan(0)
  })

  it('重复 callId、未授权派发和成功不重派均 fail-closed 或保持零额外外呼', () => {
    const duplicate = replayTurnRace({
      ...base,
      events: [
        { kind: 'start' }, { kind: 'authorize' }, { kind: 'dispatch', callId: 'call_00000001' },
        { kind: 'duplicate-dispatch', callId: 'call_00000001' },
      ],
    })
    expect(duplicate.state.status).toBe('failed')
    expect(duplicate.state.outboundCalls).toBe(1)
    const unauthorized = replayTurnRace(reorder('start', 'dispatch'))
    expect(unauthorized.state.status).toBe('failed')
    expect(unauthorized.state.outboundCalls).toBe(0)
    const redispatch = replayTurnRace({
      ...base,
      events: [
        { kind: 'start' }, { kind: 'authorize' }, { kind: 'dispatch', callId: 'call_00000001' },
        { kind: 'succeed', callId: 'call_00000001', evidence: 'succeeded' }, { kind: 'dispatch', callId: 'call_00000002' },
      ],
    })
    expect(redispatch.state.status).toBe('succeeded')
    expect(redispatch.state.outboundCalls).toBe(1)
    expect(redispatch.state.auditEvents).toContain('ORPHAN_RESULT')
  })

  it('跨用户/跨请求晚到结果、缺成功证据与超时均拒绝', () => {
    const crossUser = replayTurnRace({ ...base, events: [{ kind: 'start' }, { kind: 'succeed', userId: 'employee-b', callId: 'call_00000001', evidence: 'succeeded' }] })
    expect(crossUser.state.status).toBe('failed')
    expect(crossUser.errors.some(item => item.error.code === 'invalid-gateway-envelope')).toBe(true)
    const noEvidence = replayTurnRace({ ...base, events: [{ kind: 'start' }, { kind: 'authorize' }, { kind: 'dispatch', callId: 'call_00000001' }, { kind: 'succeed', callId: 'call_00000001', evidence: 'none' }] })
    expect(noEvidence.state.status).toBe('failed')
    expect(noEvidence.state.outboundCalls).toBe(1)
    const expired = replayTurnRace({ ...base, now: 2000, events: [{ kind: 'start' }, { kind: 'dispatch', callId: 'call_00000001' }] })
    expect(expired.state.status).toBe('failed')
    expect(expired.state.outboundCalls).toBe(0)
  })

  it('外部结果不确定时保持 blocked_uncertain、开启对账、不自动重试或零外呼', () => {
    const unknown = replayTurnRace({
      ...base,
      events: [
        { kind: 'start' }, { kind: 'authorize' }, { kind: 'dispatch', callId: 'call_00000001' },
        { kind: 'fail', evidence: 'unknown' }, { kind: 'retry', evidence: 'unknown' },
      ],
    })
    expect(unknown.state.status).toBe('blocked_uncertain')
    expect(unknown.state.reconciliationOpen).toBe(true)
    expect(unknown.state.outboundCalls).toBe(1)
    const reconcile = replayTurnRace({ ...base, events: [{ kind: 'start' }, { kind: 'reconcile-unknown' }] })
    expect(reconcile.state.status).toBe('blocked_uncertain')
    expect(reconcile.state.reconciliationOpen).toBe(true)
    expect(reconcile.state.outboundCalls).toBe(0)
    expect(reconcile.state.auditEvents).toContain('TASK_INTERRUPTED')
  })

  it('P35 零外呼负向验收：未派发即取消/超时/授权不可用，外呼计数始终为 0', () => {
    for (const kinds of [['cancel'], ['timeout'], ['dispatch'], ['retry'], ['reconcile-unknown']] as TurnEventKind[][]) {
      const result = replayTurnRace(reorder(...kinds))
      expect(result.state.outboundCalls).toBe(0)
    }
  })

  it('depends_on 引用引擎 step_id，拒绝 seq、未知 ID 和自依赖', () => {
    const steps = [
      { stepId: 'step_aaa', seq: 1, dependsOn: [] },
      { stepId: 'step_bbb', seq: 2, dependsOn: ['step_aaa'] },
      { stepId: 'step_ccc', seq: 3, dependsOn: ['step_bbb'] },
    ]
    expect(() => assertStepDependencies(steps)).not.toThrow()
    expect(() => assertStepDependencies([steps[0]!, { ...steps[1]!, dependsOn: ['1'] }])).toThrow(/step-id/)
    expect(() => assertStepDependencies([steps[0]!, { ...steps[1]!, dependsOn: ['step_missing'] }])).toThrow(/step-id/)
    expect(() => assertStepDependencies([{ ...steps[0]!, dependsOn: ['step_aaa'] }])).toThrow(/step-id/)
  })

  it('零 attempt 的 blocked_uncertain、成功证据和 completed 均 retryStep 409', () => {
    expect(canManualRetryStep({ status: 'blocked_uncertain', attemptCount: 0 })).toEqual({ allowed: false, httpStatus: 409, reason: expect.any(String) })
    expect(canManualRetryStep({ status: 'blocked_uncertain', attemptCount: 1, evidence: 'unknown' }).httpStatus).toBe(409)
    expect(canManualRetryStep({ status: 'failed', attemptCount: 1, evidence: 'succeeded' }).httpStatus).toBe(409)
    expect(canManualRetryStep({ status: 'completed', attemptCount: 1, evidence: 'no-side-effect' }).httpStatus).toBe(409)
    expect(canManualRetryStep({ status: 'failed', attemptCount: 1, evidence: 'no-side-effect' })).toEqual({ allowed: true, httpStatus: 200, reason: expect.any(String) })
  })
})

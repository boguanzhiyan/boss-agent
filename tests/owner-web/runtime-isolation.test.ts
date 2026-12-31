/**
 * OMU TASK-OMU-09 前端运行时隔离（TEST-OMU-029/030）。
 *
 * 029：退出/重登边界清空 product-store 缓存，401 reason code 统一清缓存+
 * 重登引导+重定向，且不吞掉原错误；
 * 030：answer-review 运行时按 sessionId 隔离证据/纠偏轮次/兜底/unavailable
 * 计数，两个会话用同一 turn 号与同一 callId 不串扰。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createFencedOwnerApi } from '../../plugins/boss-agent-web-ui/src/client/generation-fence.js'
import {
  handleOwnerReauth, ownerReauthReason, ownerReauthRedirected, resetOwnerReauthRedirect,
} from '../../plugins/boss-agent-web-ui/src/client/auth-boundary.js'
import {
  getOwnerProduct, ownerProductInit, resetOwnerProduct, setOwnerError, setOwnerStatus,
} from '../../plugins/boss-agent-web-ui/src/client/product-store.js'
import type { OwnerApi } from '../../plugins/boss-agent-web-ui/src/client/api.js'
import {
  answerReviewSessionState, createAnswerReviewState,
} from '../../plugins/boss-agent-web-ui/lib/index.js'

const cleanups: Array<() => void> = []
afterEach(() => {
  while (cleanups.length) cleanups.pop()!()
})

describe('TEST-OMU-029 product store Principal 边界', () => {
  const apiFor = (connectionId: string): OwnerApi => ({
    request: async <T>(method: string): Promise<T> => {
      if (method === 'connection/list') return [{ connectionId }] as T
      if (method === 'butler/session') return { sessionId: `butler-${connectionId}` } as T
      if (method === 'butler/state') return { drafts: [], delegations: [] } as T
      if (method === 'session/list' || method === 'session/archived' || method === 'integration/flows') return [] as T
      if (method === 'employee/list') return [] as T
      throw new Error(`unexpected-rpc-${method}`)
    },
  })

  it('reset 清掉全部缓存数据与 status/error/busy，重新 init 后再填充', async () => {
    await ownerProductInit(apiFor('u1-erp'))
    expect(getOwnerProduct().data?.connections).toEqual([{ connectionId: 'u1-erp' }])
    setOwnerStatus('previous-status')
    setOwnerError('previous-error')

    resetOwnerProduct()
    expect(getOwnerProduct()).toEqual({ data: null, busy: false, status: '', error: '' })

    await ownerProductInit(apiFor('u2-crm'))
    expect(getOwnerProduct().data?.connections).toEqual([{ connectionId: 'u2-crm' }])
    expect(getOwnerProduct().error).toBe('')
  })

  it('401 reason code 收敛到统一登出引导，清缓存、重定向一次且原错误继续抛出', async () => {
    const assign = vi.fn()
    const previousWindow = globalThis.window
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: { location: { assign } },
    })
    cleanups.push(() => {
      Object.defineProperty(globalThis, 'window', {
        configurable: true,
        value: previousWindow,
      })
      resetOwnerReauthRedirect()
    })
    resetOwnerReauthRedirect()

    await ownerProductInit(apiFor('stale'))
    expect(getOwnerProduct().data).not.toBeNull()

    const fenced = createFencedOwnerApi({
      request: async () => { throw new Error('principal-disabled') },
    }, () => undefined)
    const failure = await fenced.request('employee/list').catch((cause: unknown) => cause)
    expect(failure).toBeInstanceOf(Error)
    expect((failure as Error).message).toBe('principal-disabled')
    expect(ownerReauthReason(failure)).toBe('principal-disabled')
    expect(ownerReauthReason({ reasonCode: 'principal-role-changed' })).toBe('principal-role-changed')
    expect(ownerReauthRedirected()).toBe(true)
    expect(getOwnerProduct().data).toBeNull()
    expect(assign).toHaveBeenCalledTimes(1)
    expect(assign).toHaveBeenCalledWith('/login')

    // 后续 401（其他 reason code）不再重复导航，但错误依旧可见。
    handleOwnerReauth('principal-role-changed')
    expect(assign).toHaveBeenCalledTimes(1)
  })
})

describe('TEST-OMU-030 answer-review sessionId 隔离', () => {
  it('相同 turn/callId 在两个会话里拥有独立证据、纠偏轮次与 rejected/fallback 状态', () => {
    const state = createAnswerReviewState()
    const a = answerReviewSessionState(state, 'session-a')
    const b = answerReviewSessionState(state, 'session-b')

    a.pendingSearchCalls.set('same-call', true)
    a.evidence.set(1, { hits: [{ citationRef: 'a#v1:c1', content: 'A 的证据' }], reportedHits: 1, searchCalls: 1, answer: 'A 的回答', question: 'A 的问题' })
    a.steerRounds.set(1, 2)
    a.rejectedTurns.add(1)
    a.pendingFallback = true
    a.unavailableStreak = 3
    a.lastQuestion = 'A 的问题'

    expect(b.pendingSearchCalls.has('same-call')).toBe(false)
    expect(b.evidence.has(1)).toBe(false)
    expect(b.steerRounds.get(1)).toBeUndefined()
    expect(b.rejectedTurns.has(1)).toBe(false)
    expect(b.pendingFallback).toBe(false)
    expect(b.unavailableStreak).toBe(0)
    expect(b.lastQuestion).toBe('')

    // B 独立累积 unavailable 后才降级；A 的连续计数不参与。
    b.unavailableStreak = 2
    expect(a.unavailableStreak).toBe(3)
    expect(b.unavailableStreak).toBe(2)
    expect(answerReviewSessionState(state, 'session-b')).toBe(b)
  })
})

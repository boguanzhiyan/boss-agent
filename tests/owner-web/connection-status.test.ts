import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ownerConnectionPhase, watchOwnerConnection } from '../../plugins/boss-agent-web-ui/src/client/connection-status.js'
import type { OwnerApi } from '../../plugins/boss-agent-web-ui/src/client/api.js'
import type { Context } from '@deepseek-ai/cordis'

// The banner surface is a DOM channel; the state machine under test publishes
// through these two functions, so the targeted spec asserts the channel calls.
vi.mock('../../plugins/boss-agent-web-ui/src/client/surface-state.js', () => ({
  publishOwnerStatus: vi.fn(),
  clearOwnerStatus: vi.fn(),
  publishOwnerSurface: vi.fn(),
  setOwnerSurfaceState: vi.fn(),
  ownerSurface: { getSnapshot: () => ({ role: 'butler', status: '' }), subscribe: () => () => {} },
}))
import { clearOwnerStatus, publishOwnerStatus } from '../../plugins/boss-agent-web-ui/src/client/surface-state.js'

/** Node lacks ErrorEvent; the production code reads `event.error ?? event.message`. */
class FakeErrorEvent extends Event {
  error: unknown
  message: string
  constructor(init: { error?: unknown; message?: string } = {}) {
    super('error')
    this.error = init.error
    this.message = init.message ?? ''
  }
}

/** Generation/state face mirroring the harness Connection service. */
interface FakeConnection {
  gen: number | undefined
  stateValue: 'connected' | 'disconnected' | 'connecting' | undefined
  reconnectCalls: number
  readonly generationListeners: Set<() => void>
  readonly stateListeners: Set<() => void>
  readonly generation: {
    getSnapshot(): { readonly id: number } | undefined
    subscribe(listener: () => void): () => void
  }
  readonly state: {
    getSnapshot(): 'connected' | 'disconnected' | 'connecting' | undefined
    subscribe(listener: () => void): () => void
  }
  readonly reconnect: () => void
}

function fakeConnection(): FakeConnection {
  const connection = {
    gen: 1,
    stateValue: 'connected',
    reconnectCalls: 0,
    generationListeners: new Set<() => void>(),
    stateListeners: new Set<() => void>(),
  } as FakeConnection
  connection.generation = {
    getSnapshot: () => connection.gen === undefined ? undefined : { id: connection.gen, host: { home: '/tmp' } },
    subscribe: (listener: () => void) => {
      connection.generationListeners.add(listener)
      return () => { connection.generationListeners.delete(listener) }
    },
  }
  connection.state = {
    getSnapshot: () => connection.stateValue,
    subscribe: (listener: () => void) => {
      connection.stateListeners.add(listener)
      return () => { connection.stateListeners.delete(listener) }
    },
  }
  connection.reconnect = (): void => { connection.reconnectCalls++ }
  return connection
}

const emitGeneration = (connection: FakeConnection): void => {
  for (const listener of [...connection.generationListeners]) listener()
}
const emitState = (connection: FakeConnection): void => {
  for (const listener of [...connection.stateListeners]) listener()
}

const ctxOf = (connection: FakeConnection): Context => ({ connection }) as unknown as Context

function fakeApi(handoff: () => Promise<{ sessionId?: string }>): OwnerApi & { calls(): string[] } {
  const calls: string[] = []
  return Object.assign({
    request: async <T>(method: string): Promise<T> => {
      calls.push(method)
      return await handoff() as T
    },
  }, { calls: (): string[] => calls })
}

const published = (): string[] => vi.mocked(publishOwnerStatus).mock.calls
  .filter(([channel]) => channel === 'connection')
  .map(([, text]) => text as string)

// User-facing copy: degraded banners open with the plain-language lead-in
// (「网络连接暂时不稳定…」), never the removed technical 「降级：」 prefix.
const degradeCount = (): number => published().filter(text => text.startsWith('网络连接暂时不稳定')).length

describe('watchOwnerConnection F1 connection state machine', () => {
  let stop: (() => void) | undefined

  beforeEach(() => {
    vi.useFakeTimers()
    // connection-status attaches browser-global listeners; Node tests supply
    // a bare EventTarget as the `window` stand-in.
    globalThis.window = new EventTarget() as unknown as Window & typeof globalThis
    globalThis.ErrorEvent = FakeErrorEvent as unknown as typeof ErrorEvent
  })

  afterEach(() => {
    stop?.()
    stop = undefined
    delete (globalThis as { window?: unknown }).window
    delete (globalThis as { ErrorEvent?: unknown }).ErrorEvent
    vi.useRealTimers()
    vi.mocked(publishOwnerStatus).mockClear()
    vi.mocked(clearOwnerStatus).mockClear()
  })

  it('keeps the degraded banner up from a generation loss through reconnect attempts (no flap)', async () => {
    const connection = fakeConnection()
    const api = fakeApi(async () => ({ sessionId: 'native-butler' }))
    stop = watchOwnerConnection(ctxOf(connection), api)

    // WS loss: generation clears; banner published once, degraded.
    connection.gen = undefined
    emitGeneration(connection)
    expect(ownerConnectionPhase()).toBe('DISCONNECTED')
    expect(degradeCount()).toBe(1)
    await vi.advanceTimersByTimeAsync(0)

    // The handoff confirmation succeeded, but without a new generation the
    // phase only advances to RECOVERING — never CONNECTED.
    expect(ownerConnectionPhase()).toBe('RECOVERING')

    // Reconnect attempts cycle connecting/disconnected — banner never cleared,
    // no degradation spam.
    connection.stateValue = 'connecting'
    emitState(connection)
    expect(ownerConnectionPhase()).toBe('RECOVERING')
    connection.stateValue = 'disconnected'
    emitState(connection)
    connection.stateValue = 'connecting'
    emitState(connection)
    expect(degradeCount()).toBe(1)
    vi.advanceTimersByTime(60_000)
    expect(degradeCount()).toBe(1)
    expect(ownerConnectionPhase()).not.toBe('CONNECTED')

    // One butler/session success during the outage did NOT clear the banner.
    // The rotated handoff expires after 20s; while the outage persists the
    // confirmation timer re-rotates (bounded refresh, never a stale replay)
    // so the next native upgrade can consume a live handoff.
    expect(vi.mocked(clearOwnerStatus)).not.toHaveBeenCalled()
    expect(api.calls().filter(m => m === 'butler/session').length).toBeGreaterThanOrEqual(2)
  })

  it('clears the banner only after new generation AND valid handoff both confirm', async () => {
    const connection = fakeConnection()
    let sessionOk = false
    const api = fakeApi(async () => {
      if (!sessionOk) throw new Error('owner-client-handoff-expired')
      return { sessionId: 'native-butler' }
    })
    stop = watchOwnerConnection(ctxOf(connection), api)

    // Start disconnected; the immediate handoff rotation fails (expired).
    connection.gen = undefined
    emitGeneration(connection)
    await vi.advanceTimersByTimeAsync(0)
    expect(api.calls().filter(m => m === 'butler/session')).toHaveLength(1)
    // The failed rotation left the recovery evaluation pending; the banner
    // stays up and the rotation loop is already re-armed.
    expect(ownerConnectionPhase()).toBe('DISCONNECTED')
    expect(vi.mocked(clearOwnerStatus)).not.toHaveBeenCalled()

    // New generation lands (WS handshake done) — banner still pending handoff.
    connection.gen = 2
    emitGeneration(connection)
    await vi.advanceTimersByTimeAsync(0)
    expect(ownerConnectionPhase()).toBe('RECOVERING')
    expect(vi.mocked(clearOwnerStatus)).not.toHaveBeenCalled()

    // Handoff turns valid; the pending confirmation re-check clears the banner.
    sessionOk = true
    await vi.advanceTimersByTimeAsync(12_500)
    expect(ownerConnectionPhase()).toBe('CONNECTED')
    expect(vi.mocked(clearOwnerStatus)).toHaveBeenCalledWith('connection')
  })

  it('re-degrades when the recovered generation drops again', async () => {
    const connection = fakeConnection()
    const api = fakeApi(async () => ({ sessionId: 'native-butler' }))
    stop = watchOwnerConnection(ctxOf(connection), api)

    connection.gen = undefined
    emitGeneration(connection)
    await vi.advanceTimersByTimeAsync(0)

    // A genuine recovery: the immediate rotation succeeded (fresh handoff +
    // reconnect forced), then the new generation + confirmation re-check clear.
    connection.gen = 2
    emitGeneration(connection)
    expect(connection.reconnectCalls).toBe(1)
    await vi.advanceTimersByTimeAsync(12_500)
    expect(ownerConnectionPhase()).toBe('CONNECTED')
    expect(vi.mocked(clearOwnerStatus)).toHaveBeenCalledWith('connection')

    // The second loss re-degrades and the banner returns.
    vi.mocked(clearOwnerStatus).mockClear()
    vi.mocked(publishOwnerStatus).mockClear()
    connection.gen = undefined
    emitGeneration(connection)
    expect(ownerConnectionPhase()).toBe('DISCONNECTED')
    expect(degradeCount()).toBe(1)
    expect(vi.mocked(clearOwnerStatus)).not.toHaveBeenCalled()
  })

  it('marks explicit denial degraded and never schedules further retries', async () => {
    const connection = fakeConnection()
    const api = fakeApi(async () => ({ sessionId: 'native-butler' }))
    stop = watchOwnerConnection(ctxOf(connection), api)

    window.dispatchEvent(new FakeErrorEvent({ error: new Error('authorization-revoked') }))
    expect(ownerConnectionPhase()).toBe('DEGRADED')
    expect(published().some(text => text.includes('authorization-revoked'))).toBe(true)

    // Denials are fail-closed: no scheduled confirmation retries the RPC.
    await vi.advanceTimersByTimeAsync(60_000)
    expect(api.calls()).toHaveLength(0)
    expect(vi.mocked(clearOwnerStatus)).not.toHaveBeenCalled()
    expect(ownerConnectionPhase()).toBe('DEGRADED')
  })

  it('degrades with the denial reason and keeps it when the generation then ends', async () => {
    const connection = fakeConnection()
    const api = fakeApi(async () => ({ sessionId: 'native-butler' }))
    stop = watchOwnerConnection(ctxOf(connection), api)

    window.dispatchEvent(new FakeErrorEvent({ error: new Error('runtime-generation-fenced') }))
    expect(published().some(text => text.includes('runtime-generation-fenced'))).toBe(true)

    // The fenced generation then ends (harness restart wipes it): the banner
    // keeps the denial reason and never reads the loss as recovery.
    connection.gen = undefined
    emitGeneration(connection)
    await vi.advanceTimersByTimeAsync(0)
    expect(ownerConnectionPhase()).toBe('DEGRADED')
    expect(published().filter(text => text.includes('runtime-generation-fenced'))).toHaveLength(1)
    expect(vi.mocked(clearOwnerStatus)).not.toHaveBeenCalled()
  })
})

describe('watchOwnerConnection F2 handoff rotation and recovery', () => {
  let stop: (() => void) | undefined

  beforeEach(() => {
    vi.useFakeTimers()
    globalThis.window = new EventTarget() as unknown as Window & typeof globalThis
    globalThis.ErrorEvent = FakeErrorEvent as unknown as typeof ErrorEvent
  })

  afterEach(() => {
    stop?.()
    stop = undefined
    delete (globalThis as { window?: unknown }).window
    delete (globalThis as { ErrorEvent?: unknown }).ErrorEvent
    vi.useRealTimers()
    vi.mocked(publishOwnerStatus).mockClear()
    vi.mocked(clearOwnerStatus).mockClear()
  })

  it('rotates the handoff with backoff while the server is down, then forces one reconnect when it returns', async () => {
    const connection = fakeConnection()
    let serverUp = false
    const api = fakeApi(async () => {
      if (!serverUp) throw new Error('owner-http-503')
      return { sessionId: 'native-butler' }
    })
    stop = watchOwnerConnection(ctxOf(connection), api)

    // WS loss while the server is down.
    connection.gen = undefined
    emitGeneration(connection)
    await vi.advanceTimersByTimeAsync(0)
    expect(api.calls()).toEqual(['butler/session'])

    // Rotation retries with exponential backoff (immediate first, then 1s,
    // 2s, 4s, 8s cap) while the server stays down — it never replays the old
    // handoff silently.
    await vi.advanceTimersByTimeAsync(1_500)
    expect(api.calls().length).toBe(2)
    await vi.advanceTimersByTimeAsync(2_500)
    expect(api.calls().length).toBe(3)
    await vi.advanceTimersByTimeAsync(9_000)
    expect(api.calls().length).toBe(4)

    // Server is back: the next rotation (the 8s-capped retry) succeeds,
    // forcing an immediate native reconnect with the fresh handoff.
    serverUp = true
    await vi.advanceTimersByTimeAsync(9_000)
    expect(api.calls().length).toBe(5)
    expect(connection.reconnectCalls).toBe(1)
    expect(ownerConnectionPhase()).toBe('RECOVERING')
  })

  it('completes recovery only after fresh handoff + new generation and invokes the restore hook once', async () => {
    const connection = fakeConnection()
    let serverUp = false
    const api = fakeApi(async () => {
      if (!serverUp) throw new Error('owner-http-503')
      return { sessionId: 'native-butler-restored' }
    })
    const recovered: string[] = []
    stop = watchOwnerConnection(ctxOf(connection), api, { onRecovered: id => { recovered.push(id) } })

    connection.gen = undefined
    emitGeneration(connection)
    await vi.advanceTimersByTimeAsync(0)
    expect(recovered).toEqual([])

    // Server returns; rotation succeeds and forces a reconnect.
    serverUp = true
    await vi.advanceTimersByTimeAsync(2_000)
    expect(connection.reconnectCalls).toBe(1)

    // New generation lands (WS handshake with the fresh handoff); the banner
    // stays until the confirmation timer re-checks both facts.
    connection.gen = 2
    emitGeneration(connection)
    expect(vi.mocked(clearOwnerStatus)).not.toHaveBeenCalled()

    await vi.advanceTimersByTimeAsync(12_500)
    expect(ownerConnectionPhase()).toBe('CONNECTED')
    expect(vi.mocked(clearOwnerStatus)).toHaveBeenCalledWith('connection')
    expect(recovered).toEqual(['native-butler-restored'])

    // Rotation stopped: no further butler/session calls.
    const callsAfterRecovery = api.calls().length
    await vi.advanceTimersByTimeAsync(60_000)
    expect(api.calls().length).toBe(callsAfterRecovery)
    expect(connection.reconnectCalls).toBe(1)
  })

  it('stops rotating permanently on a fail-closed authorization denial', async () => {
    const connection = fakeConnection()
    let serverUp = false
    const api = fakeApi(async () => {
      if (!serverUp) throw new Error('owner-http-503')
      return { sessionId: 'native-butler' }
    })
    stop = watchOwnerConnection(ctxOf(connection), api)

    // Loss while the server is down: the immediate rotation fails and the
    // loop is backoff-scheduled.
    connection.gen = undefined
    emitGeneration(connection)
    await vi.advanceTimersByTimeAsync(0)

    // An explicit revocation arrives while a rotation retry is pending.
    window.dispatchEvent(new FakeErrorEvent({ error: new Error('authorization-revoked') }))
    const callsAtDenial = api.calls().length
    const reconnectsAtDenial = connection.reconnectCalls
    // Server comes back; the stopped loop must not resume.
    serverUp = true
    await vi.advanceTimersByTimeAsync(60_000)
    expect(api.calls().length).toBe(callsAtDenial)
    expect(connection.reconnectCalls).toBe(reconnectsAtDenial)
    expect(ownerConnectionPhase()).toBe('DEGRADED')
    expect(vi.mocked(clearOwnerStatus)).not.toHaveBeenCalled()
  })

  it('re-enters the rotation loop when the recovered generation drops again', async () => {
    const connection = fakeConnection()
    const api = fakeApi(async () => ({ sessionId: 'native-butler' }))
    const recovered: string[] = []
    stop = watchOwnerConnection(ctxOf(connection), api, { onRecovered: id => { recovered.push(id) } })

    // Full recovery once.
    connection.gen = undefined
    emitGeneration(connection)
    await vi.advanceTimersByTimeAsync(1_000)
    connection.gen = 2
    emitGeneration(connection)
    await vi.advanceTimersByTimeAsync(12_500)
    expect(ownerConnectionPhase()).toBe('CONNECTED')
    expect(recovered).toEqual(['native-butler'])

    // Second loss: rotation restarts from DISCONNECTED.
    vi.mocked(publishOwnerStatus).mockClear()
    connection.gen = undefined
    emitGeneration(connection)
    expect(ownerConnectionPhase()).toBe('DISCONNECTED')
    await vi.advanceTimersByTimeAsync(0)
    connection.gen = 3
    emitGeneration(connection)
    await vi.advanceTimersByTimeAsync(12_500)
    expect(ownerConnectionPhase()).toBe('CONNECTED')
    expect(recovered).toEqual(['native-butler', 'native-butler'])
  })
})

describe('watchOwnerConnection F3 generation fencing hook', () => {
  let stop: (() => void) | undefined

  beforeEach(() => {
    vi.useFakeTimers()
    globalThis.window = new EventTarget() as unknown as Window & typeof globalThis
    globalThis.ErrorEvent = FakeErrorEvent as unknown as typeof ErrorEvent
  })

  afterEach(() => {
    stop?.()
    stop = undefined
    delete (globalThis as { window?: unknown }).window
    delete (globalThis as { ErrorEvent?: unknown }).ErrorEvent
    vi.useRealTimers()
    vi.mocked(publishOwnerStatus).mockClear()
    vi.mocked(clearOwnerStatus).mockClear()
  })

  it('fires onGenerationReplaced on the first establishment and on every recovery re-establishment', async () => {
    const connection = fakeConnection()
    const generations: number[] = []
    const api = fakeApi(async () => ({ sessionId: 'native-butler' }))
    stop = watchOwnerConnection(ctxOf(connection), api, {
      onGenerationReplaced: id => { generations.push(id) },
    })

    // First establishment (cold boot).
    connection.gen = 1
    emitGeneration(connection)
    expect(generations).toEqual([1])

    // Loss then recovery re-establishment.
    connection.gen = undefined
    emitGeneration(connection)
    await vi.advanceTimersByTimeAsync(1_000)
    connection.gen = 2
    emitGeneration(connection)
    await vi.advanceTimersByTimeAsync(12_500)
    expect(generations).toEqual([1, 2])
    expect(ownerConnectionPhase()).toBe('CONNECTED')

    // A second recovery also fires.
    connection.gen = undefined
    emitGeneration(connection)
    await vi.advanceTimersByTimeAsync(1_000)
    connection.gen = 3
    emitGeneration(connection)
    await vi.advanceTimersByTimeAsync(12_500)
    expect(generations).toEqual([1, 2, 3])
    expect(vi.mocked(clearOwnerStatus)).toHaveBeenCalledTimes(2)
  })
})

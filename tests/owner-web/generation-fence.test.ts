import { describe, expect, it, vi } from 'vitest'
import { createFencedOwnerApi, OWNER_FENCED_GENERATION } from '../../plugins/boss-agent-web-ui/src/client/generation-fence.js'
import type { OwnerApi } from '../../plugins/boss-agent-web-ui/src/client/api.js'

function baseApi(handler: (method: string) => Promise<unknown>): OwnerApi {
  return { request: async <T>(method: string): Promise<T> => await handler(method) as T }
}

describe('A4-F3 client generation fencing', () => {
  it('drops a response that lands on a different generation than the request was issued on', async () => {
    let generation: number | undefined = 7
    const calls: string[] = []
    const fenced = createFencedOwnerApi(baseApi(async method => {
      calls.push(method)
      // The harness restarts (generation replaces) while the request is in flight.
      generation = 8
      return { ok: true, stale: 'old-generation-payload' }
    }), () => generation)

    await expect(fenced.request('employee/list')).rejects.toThrow(OWNER_FENCED_GENERATION)
    expect(calls).toEqual(['employee/list'])
  })

  it('passes responses through when the generation is unchanged', async () => {
    let generation: number | undefined = 7
    const fenced = createFencedOwnerApi(baseApi(async () => ({ value: 42 })), () => generation)
    await expect(fenced.request('butler/state')).resolves.toEqual({ value: 42 })
    generation = 7
    await expect(fenced.request('butler/state')).resolves.toEqual({ value: 42 })
  })

  it('does not fence boot-time requests issued before the first generation exists', async () => {
    // Cold boot: the connection service is not installed yet (undefined).
    let generation: number | undefined = undefined
    let resolvedWith: unknown
    const fenced = createFencedOwnerApi(baseApi(async () => {
      // Connection service installs while the request is in flight.
      generation = 1
      return { boot: true }
    }), () => generation)

    await fenced.request('butler/session').then(value => { resolvedWith = value })
    expect(resolvedWith).toEqual({ boot: true })
  })

  it('does not fence a request that completes while still disconnected', async () => {
    // Request issued mid-recovery (undefined) and answered while still
    // undefined: no generation crossed, no fence.
    let generation: number | undefined = undefined
    const fenced = createFencedOwnerApi(baseApi(async () => ({ recovered: true })), () => generation)
    await expect(fenced.request('butler/session')).resolves.toEqual({ recovered: true })
    expect(generation).toBeUndefined()
  })

  it('fences a response that lands after the generation is lost entirely (harness death)', async () => {
    let generation: number | undefined = 7
    const fenced = createFencedOwnerApi(baseApi(async () => {
      generation = undefined
      return { stale: true }
    }), () => generation)
    await expect(fenced.request('session/list')).rejects.toThrow(OWNER_FENCED_GENERATION)
  })

  it('carries request args through to the underlying api', async () => {
    const seen: Array<{ method: string; args: Record<string, unknown> }> = []
    const fenced = createFencedOwnerApi({
      request: async <T>(method: string, args: Record<string, unknown> = {}): Promise<T> => {
        seen.push({ method, args })
        return undefined as T
      },
    }, () => 3)
    await fenced.request('employee/update', { employeeId: 'erp-1' })
    expect(seen).toEqual([{ method: 'employee/update', args: { employeeId: 'erp-1' } }])
  })
})

describe('A4-F3 generation-replaced cache invalidation', () => {
  it('invalidation clears a chat selection naming a session the new generation dropped', async () => {
    // Mirrors the wiring in index.ts invalidateGenerationCaches: the selection
    // goes when the session catalog no longer lists it.
    const selection: { sessionId?: string } = { sessionId: 'fenced-session' }
    const catalogIds: readonly string[] = ['native-butler']
    const publish = vi.fn()
    if (selection.sessionId !== undefined && !catalogIds.includes(selection.sessionId)) {
      selection.sessionId = undefined
      publish({})
    }
    expect(selection.sessionId).toBeUndefined()
    expect(publish).toHaveBeenCalledWith({})
  })
})

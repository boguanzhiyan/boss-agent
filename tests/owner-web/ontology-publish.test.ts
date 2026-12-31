import { describe, expect, it } from 'vitest'
import { OwnerApiError, type OwnerApi } from '../../plugins/boss-agent-web-ui/src/client/api.js'
import { publishOntologyWithRenewal } from '../../plugins/boss-agent-web-ui/src/client/ontology-publish.js'

type Call = { method: string; args?: Record<string, unknown> }
type Handler = (call: Call, requestCount: number) => Promise<unknown> | unknown

const published = {
  version: 3,
  published: { entityTypes: 6, relationshipTypes: 4, metrics: 9 },
}

function fixture(handler: Handler): { api: OwnerApi; calls: Call[] } {
  const calls: Call[] = []
  let requestCount = 0
  const api: OwnerApi = {
    async request<T = unknown>(method: string, args?: Record<string, unknown>): Promise<T> {
      const call = { method, args }
      calls.push(call)
      if (method === 'confirmation/request') requestCount += 1
      return await handler(call, requestCount) as T
    },
  }
  return { api, calls }
}

describe('ontology publication confirmation renewal', () => {
  it('stops before approval when disclosures have not been acknowledged', async () => {
    const { api, calls } = fixture(({ method }) => {
      if (method === 'confirmation/request') {
        return {
          confirmation: { confirmationId: 'c1' },
          nonce: 'n1',
          disclosures: ['数据覆盖不完整'],
        }
      }
      throw new Error(`unexpected ${method}`)
    })

    const outcome = await publishOntologyWithRenewal(api, 'inventory-ui-timing')
    expect(outcome).toEqual({
      kind: 'disclosures',
      challenge: { confirmationId: 'c1', nonce: 'n1' },
      disclosures: ['数据覆盖不完整'],
    })
    expect(calls.map(call => call.method)).toEqual(['confirmation/request'])
  })

  it('renews an expired acknowledged challenge once and publishes without a second disclosure click', async () => {
    const { api, calls } = fixture(({ method, args }, requestCount) => {
      if (method === 'confirmation/request') {
        return {
          confirmation: { confirmationId: `c${requestCount + 1}` },
          nonce: `n${requestCount + 1}`,
          disclosures: ['数据覆盖不完整'],
        }
      }
      if (method === 'confirmation/approve') {
        if (args?.confirmationId === 'c1') throw new OwnerApiError('confirmation-expired')
        return { status: 'approved' }
      }
      if (method === 'integration/publish-ontology') return published
      throw new Error(`unexpected ${method}`)
    })

    const outcome = await publishOntologyWithRenewal(api, 'inventory-ui-timing', {
      confirmationId: 'c1',
      nonce: 'n1',
      disclosures: ['数据覆盖不完整'],
    })
    expect(outcome).toEqual({ kind: 'published', result: published })
    expect(calls.map(call => call.method)).toEqual([
      'confirmation/approve',
      'confirmation/request',
      'confirmation/approve',
      'integration/publish-ontology',
    ])
    expect(calls[2]?.args).toMatchObject({ confirmationId: 'c2', nonce: 'n2' })
    expect(calls[3]?.args).toMatchObject({ confirmationId: 'c2', nonce: 'n2', confirmedBy: 'owner' })
  })

  it('shows newly changed disclosures instead of publishing on the renewed challenge', async () => {
    const { api, calls } = fixture(({ method }, requestCount) => {
      if (method === 'confirmation/approve') throw new OwnerApiError('confirmation-expired')
      if (method === 'confirmation/request') {
        return {
          confirmation: { confirmationId: `c${requestCount + 1}` },
          nonce: `n${requestCount + 1}`,
          disclosures: ['新的发布限制'],
        }
      }
      throw new Error(`unexpected ${method}`)
    })

    const outcome = await publishOntologyWithRenewal(api, 'inventory-ui-timing', {
      confirmationId: 'c1',
      nonce: 'n1',
      disclosures: ['旧的发布限制'],
    })
    expect(outcome).toMatchObject({
      kind: 'disclosures',
      challenge: { confirmationId: 'c2', nonce: 'n2' },
      disclosures: ['新的发布限制'],
    })
    expect(calls.map(call => call.method)).toEqual([
      'confirmation/approve',
      'confirmation/request',
    ])
  })

  it('does not retry non-expiry approval failures', async () => {
    const { api, calls } = fixture(() => {
      throw new OwnerApiError('confirmation-actor-mismatch')
    })

    await expect(publishOntologyWithRenewal(api, 'inventory-ui-timing', {
      confirmationId: 'c1',
      nonce: 'n1',
      disclosures: [],
    })).rejects.toMatchObject({ code: 'confirmation-actor-mismatch' })
    expect(calls.map(call => call.method)).toEqual(['confirmation/approve'])
  })
})

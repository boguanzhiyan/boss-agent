import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { signWorkbenchToken } from '@boss-agent/authn-sign-token'
import { startMockInventoryServer, type MockInventoryServer } from '@boss-agent/mock-inventory-server'
import { composeCapability, type CompositionResult } from '@boss-agent/capability-api/lib/composition.js'
import { invokeCapability } from '@boss-agent/capability-api/lib/pipeline.js'
import type { ResolvedConfig } from '@boss-agent/capability-api/lib/config.js'

const SECRET = 'dev-workbench-jwt-secret-0123456789abcdef'
const migrationsDir = new URL('../../storage/migrations/', import.meta.url).pathname

function jwt(overrides: { scopes?: string[]; tenant?: string } = {}): string {
  return signWorkbenchToken({
    alg: 'HS256', kid: 'k1',
    issuer: 'boss-agent-workbench', audience: 'boss-agent-capability-api',
    subject: 'emp', tenant: overrides.tenant ?? 't-dev', clientId: 'wb',
    scopes: overrides.scopes ?? ['F01'],
    permissions: ['stock:read', 'purchase:read'],
    ttlSeconds: 300, secret: SECRET,
  })
}

describe('ALS 请求级身份：并发不串用、回调后无残留', () => {
  let dir: string
  let mock: MockInventoryServer
  let app: CompositionResult
  let requestCount = 0

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'boss-agent-als-'))
    mock = await startMockInventoryServer()
    const config: ResolvedConfig = {
      mode: 'development',
      host: '127.0.0.1', port: 0, authnProviderId: 'workbench-jwt',
      jwtIssuer: 'boss-agent-workbench', jwtAudience: 'boss-agent-capability-api',
      jwtKeys: { k1: { alg: 'HS256', secret: SECRET } },
      connector: { baseUrl: mock.url, apiKey: 'dev-mock-key', timeoutMs: 2000, maxRetries: 0, totalDeadlineMs: 6000 },
      auditDbPath: join(dir, 'a.db'), warnings: [],
    }
    app = composeCapability(config, migrationsDir)
    requestCount = 0
  })

  afterEach(async () => {
    app.close()
    await mock.close()
    rmSync(dir, { recursive: true, force: true })
  })

  it('F01(42)/F001(320) 交错并发 10 轮，响应与出站租户头一一对应', async () => {
    const rounds = 10
    const jobs: Array<Promise<{ expect: number; tenant: string }>> = []
    for (let i = 0; i < rounds; i++) {
      const plant = i % 2 === 0 ? 'F01' : 'F001'
      const expected = i % 2 === 0 ? 42 : 320
      const job = (async () => {
        await delay(i % 3)
        const before = requestCount
        requestCount++
        const res = await invokeCapability(app.deps, {
          method: 'GET',
          path: `/v1/supply-chain/plants/${plant}/materials/M-1001/stock`,
          authorizationHeader: `Bearer ${jwt({ scopes: [plant] })}`,
        })
        const body = res.body as { data?: { quantity: number } }
        expect(res.status).toBe(200)
        expect(body.data?.quantity).toBe(expected)
        // 出站 X-BossAgent-Tenant 由当次 ALS 身份决定
        const recorded = mock.requests[before]!
        expect(recorded.tenant).toBe('t-dev')
        return { expect: expected, tenant: recorded.tenant! }
      })()
      jobs.push(job)
    }
    const results = await Promise.all(jobs)
    expect(results.map((r) => r.expect).sort((a, b) => a - b)).toEqual(Array.from({ length: rounds / 2 }, () => 42).concat(Array.from({ length: rounds / 2 }, () => 320)))
    expect(mock.requests).toHaveLength(rounds)
    expect(app.deps.registry.resolve()).toBeUndefined()
  })

  it('异租户采购单并发：t-other 永远 404，t-dev 永远 APPROVED', async () => {
    const orderPath = '/v1/supply-chain/purchase-orders/PO-2026-0001'
    const [dev, other] = await Promise.all([
      invokeCapability(app.deps, { method: 'GET', path: orderPath, authorizationHeader: `Bearer ${jwt({ tenant: 't-dev' })}` }),
      invokeCapability(app.deps, { method: 'GET', path: orderPath, authorizationHeader: `Bearer ${jwt({ tenant: 't-other' })}` }),
      invokeCapability(app.deps, { method: 'GET', path: orderPath, authorizationHeader: `Bearer ${jwt({ tenant: 't-other' })}` }),
    ])
    expect((dev.body as { data?: { status: string } }).data?.status).toBe('APPROVED')
    expect(other.status).toBe(404)
    const tenants = mock.requests.map((r) => r.tenant).sort()
    expect(tenants).toEqual(['t-dev', 't-other', 't-other'])
  })
})

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Server } from 'node:http'
import type { AuditEvent } from '@boss-agent/contracts'
import { signWorkbenchToken } from '@boss-agent/authn-sign-token'
import { BossAgentStorage } from '@boss-agent/storage'
import { startMockInventoryServer, type MockInventoryServer } from '@boss-agent/mock-inventory-server'
import { composeCapability, type CompositionResult } from '@boss-agent/capability-api/lib/composition.js'
import { createCapabilityServer } from '@boss-agent/capability-api/lib/server.js'
import type { ResolvedConfig } from '@boss-agent/capability-api/lib/config.js'

const SECRET = 'dev-workbench-jwt-secret-0123456789abcdef'
const migrationsDir = new URL('../../storage/migrations/', import.meta.url).pathname

function token(claims: {
  subject?: string
  tenant?: string
  scopes?: string[]
  permissions?: string[]
  ttlSeconds?: number
  aud?: string
  iss?: string
  secret?: string
} = {}): string {
  return signWorkbenchToken({
    alg: 'HS256',
    kid: 'k1',
    issuer: claims.iss ?? 'boss-agent-workbench',
    audience: claims.aud ?? 'boss-agent-capability-api',
    subject: claims.subject ?? 'emp-001',
    tenant: claims.tenant ?? 't-dev',
    clientId: 'workbench-backend',
    scopes: claims.scopes ?? ['F01'],
    permissions: claims.permissions ?? ['stock:read', 'purchase:read'],
    ttlSeconds: claims.ttlSeconds ?? 300,
    secret: claims.secret ?? SECRET,
  })
}

let dir: string
let mock: MockInventoryServer
let app: CompositionResult
let server: Server
let baseUrl: string
let dbPath: string

async function setup(
  overrides: Partial<ResolvedConfig> = {},
  connectorOverrides: Partial<ResolvedConfig['connector']> = {},
): Promise<void> {
  dir = mkdtempSync(join(tmpdir(), 'boss-agent-capapi-'))
  dbPath = join(dir, 'audit.db')
  mock = await startMockInventoryServer()
  const config: ResolvedConfig = {
    mode: 'development',
    host: '127.0.0.1',
    port: 0,
    authnProviderId: 'workbench-jwt',
    jwtIssuer: 'boss-agent-workbench',
    jwtAudience: 'boss-agent-capability-api',
    jwtKeys: { k1: { alg: 'HS256', secret: SECRET } },
    connector: {
      baseUrl: mock.url,
      apiKey: 'dev-mock-key',
      timeoutMs: 2000,
      maxRetries: 2,
      totalDeadlineMs: 6000,
      ...connectorOverrides,
    },
    auditDbPath: dbPath,
    warnings: [],
    ...overrides,
  }
  app = composeCapability(config, migrationsDir)
  server = createCapabilityServer(app.deps)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('监听失败')
  baseUrl = `http://127.0.0.1:${address.port}`
}

async function teardown(): Promise<void> {
  await new Promise<void>((resolve) => server.close(() => resolve()))
  app.close()
  await mock.close()
  rmSync(dir, { recursive: true, force: true })
}

async function api(path: string, jwt?: string, init?: RequestInit) {
  return fetch(`${baseUrl}${path}`, {
    ...init,
    headers: {
      ...(jwt ? { authorization: `Bearer ${jwt}` } : {}),
      ...(init?.headers ?? {}),
    },
  })
}

function auditEvents(): AuditEvent[] {
  const storage = BossAgentStorage.open(dbPath)
  try {
    return storage
      .prepare<AuditEvent>('SELECT * FROM boss_agent_audit_events ORDER BY seq ASC')
      .all()
  } finally {
    storage.close()
  }
}

describe('capability-api 端到端：认证 → 治理 → 域服务 → mock ERP', () => {
  beforeEach(() => setup())
  afterEach(() => teardown())

  it('健康端点不鉴权、无业务数据', async () => {
    const res = await api('/__health')
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ status: 'up' })
  })

  it('F01/M-1001=42、采购单 APPROVED、F001 票=320；正式契约 {data,meta} 与追踪头', async () => {
    const stock = await api('/v1/supply-chain/plants/F01/materials/M-1001/stock', token(), {
      headers: { 'x-request-id': 'wb-req-001' },
    })
    expect(stock.status).toBe(200)
    expect(stock.headers.get('x-request-id')).toBe('wb-req-001')
    const callId = stock.headers.get('x-bossagent-call-id')
    expect(callId).toBeTruthy()
    const body = await stock.json()
    expect(body.data.quantity).toBe(42)
    expect(body.data.tenant).toBe('t-dev')
    expect(body.meta.requestId).toBe('wb-req-001')
    expect(body.meta.callId).toBe(callId)
    expect(body.meta.connector).toMatchObject({ outcome: 'success', httpStatus: 200, attempts: 1 })
    expect(body.meta.connector).not.toHaveProperty('url')
    expect(body).not.toHaveProperty('kind')
    expect(body).not.toHaveProperty('connectorCall')

    const order = await api('/v1/supply-chain/purchase-orders/PO-2026-0001', token())
    expect(order.status).toBe(200)
    expect((await order.json()).data.status).toBe('APPROVED')

    const f001 = await api('/v1/supply-chain/plants/F001/materials/M-1001/stock', token({ scopes: ['F001'] }))
    expect((await f001.json()).data.quantity).toBe(320)

    expect(mock.requests.every((r) => r.authorized)).toBe(true)
    const events = auditEvents()
    expect(events.map((e) => e.kind)).toEqual([
      'AUTHORIZED', 'TOOL_SUCCEEDED',
      'AUTHORIZED', 'TOOL_SUCCEEDED',
      'AUTHORIZED', 'TOOL_SUCCEEDED',
    ])
    // 工作台请求 ID 贯穿持久化审计（直查表使用原始列名 request_id）
    expect(events[0]!.request_id).toBe('wb-req-001')
    expect(events[0]!.call_id).toBe(callId)
    expect(events[1]!.request_id).toBe('wb-req-001')
  })

  it('非法/缺省 X-Request-Id：底座自生成 UUID，响应头与错误体一致', async () => {
    const res = await api('/__health', undefined, { headers: { 'x-request-id': 'bad id!' } })
    expect(res.status).toBe(200)
    const rid = res.headers.get('x-request-id')!
    expect(rid).toMatch(/^[0-9a-f-]{36}$/)
    const denied = await api('/v1/supply-chain/plants/F99/materials/M-1001/stock', token(), {
      headers: { 'x-request-id': '' },
    })
    expect(denied.status).toBe(403)
    const body = await denied.json()
    expect(body.error.requestId).toBe(denied.headers.get('x-request-id'))
  })

  it('无票 401，审计表不新增（主体不可信），mock 零请求', async () => {
    const before = mock.requests.length
    const res = await api('/v1/supply-chain/plants/F01/materials/M-1001/stock')
    expect(res.status).toBe(401)
    expect(res.headers.get('www-authenticate')).toContain('Bearer')
    expect(auditEvents()).toHaveLength(0)
    expect(mock.requests).toHaveLength(before)
  })

  it('篡改签名/过期/错 aud/改 tenant claim → 401 且 mock 零请求', async () => {
    const good = token()
    // 篡改签名首位（必在有效位；末位可能落在 base64 填充位上不改变解码字节）
    const [gh, gp, gs] = good.split('.')
    const flippedSig = gs![0] === 'A' ? `C${gs!.slice(1)}` : `A${gs!.slice(1)}`
    const tamperedSig = `${gh}.${gp}.${flippedSig}`
    const expired = token({ ttlSeconds: -600 })
    const wrongAud = token({ aud: 'someone-else' })
    const [h, , s] = good.split('.')
    const evilPayload = Buffer.from(
      JSON.stringify({
        iss: 'boss-agent-workbench', aud: 'boss-agent-capability-api',
        sub: 'emp-001', tenant: 't-other', clientId: 'workbench-backend',
        scopes: ['F01'], permissions: ['stock:read'],
        exp: Math.floor(Date.now() / 1000) + 300,
      }),
    ).toString('base64url')
    const tamperedTenant = `${h}.${evilPayload}.${s}`

    for (const jwt of [tamperedSig, expired, wrongAud, tamperedTenant]) {
      const res = await api('/v1/supply-chain/plants/F01/materials/M-1001/stock', jwt)
      expect(res.status, `jwt=${jwt.slice(0, 20)}`).toBe(401)
    }
    expect(mock.requests).toHaveLength(0)
    expect(auditEvents()).toHaveLength(0)
  })

  it('越工厂 F99 → 403；缺 stock:read → 403；审计 AUTH_DENIED、mock 零请求', async () => {
    const f99 = await api('/v1/supply-chain/plants/F99/materials/M-1001/stock', token({ scopes: ['F01'] }))
    expect(f99.status).toBe(403)
    expect((await f99.json()).error.code).toBe('out-of-scope')

    const noPerm = await api(
      '/v1/supply-chain/plants/F01/materials/M-1001/stock',
      token({ permissions: ['purchase:read'] }),
    )
    expect(noPerm.status).toBe(403)
    expect((await noPerm.json()).error.code).toBe('unauthorized-tool')

    const events = auditEvents()
    expect(events.map((e) => e.kind)).toEqual(['AUTH_DENIED', 'AUTH_DENIED'])
    expect(mock.requests).toHaveLength(0)
  })

  it('验证一：合法签名但 claim 滥用（permissions=["*"]、scopes=["*"]）不放行', async () => {
    const starPerms = await api(
      '/v1/supply-chain/plants/F01/materials/M-1001/stock',
      token({ permissions: ['*'] }),
    )
    expect(starPerms.status).toBe(403)
    expect((await starPerms.json()).error.code).toBe('unauthorized-tool')

    const starScopes = await api(
      '/v1/supply-chain/plants/F01/materials/M-1001/stock',
      token({ permissions: ['stock:read'], scopes: ['*'] }),
    )
    expect(starScopes.status).toBe(403)
    expect(mock.requests).toHaveLength(0)
  })

  it('URL query 中的 tenant 被忽略：只认签名 claim 的租户', async () => {
    const res = await api(
      '/v1/supply-chain/plants/F01/materials/M-1001/stock?tenant=t-other',
      token(),
    )
    expect(res.status).toBe(200)
    expect(mock.requests.at(-1)!.tenant).toBe('t-dev')
  })

  it('异租户票查采购单 → 404 统一错误体（不泄露存在性），审计仍为 AUTHORIZED+SUCCEEDED', async () => {
    const res = await api('/v1/supply-chain/purchase-orders/PO-2026-0001', token({ tenant: 't-other' }))
    expect(res.status).toBe(404)
    const body = await res.json()
    expect(body.error.code).toBe('not_found')
    expect(body.error.requestId).toBeTruthy()
    expect(body).not.toHaveProperty('kind')
    const events = auditEvents()
    expect(events.map((e) => e.kind)).toEqual(['AUTHORIZED', 'TOOL_SUCCEEDED'])
  })

  it('路径参数畸形 → 400；未知路由 → 404', async () => {
    const bad = await api('/v1/supply-chain/plants/F01!/materials/M-1001/stock', token())
    expect(bad.status).toBe(400)
    const unknown = await api('/v1/elsewhere', token())
    expect(unknown.status).toBe(404)
    expect(mock.requests).toHaveLength(0)
  })

  it('连接器持续 503 → 502，审计 TOOL_FAILED；瞬时 500 重试成功 → 200 attempts=2', async () => {
    await fetch(`${mock.url}/__fault/configure`, {
      method: 'POST',
      body: JSON.stringify({ failNext: 99, status: 503 }),
    })
    const failed = await api('/v1/supply-chain/plants/F01/materials/M-1001/stock', token())
    expect(failed.status).toBe(502)
    await fetch(`${mock.url}/__fault/reset`, { method: 'POST' })
    const events = auditEvents()
    expect(events.at(-1)!.kind).toBe('TOOL_FAILED')

    await fetch(`${mock.url}/__fault/configure`, {
      method: 'POST',
      body: JSON.stringify({ failNext: 1, status: 500 }),
    })
    const retried = await api('/v1/supply-chain/plants/F01/materials/M-1001/stock', token())
    expect(retried.status).toBe(200)
    expect((await retried.json()).meta.connector.attempts).toBe(2)
    await fetch(`${mock.url}/__fault/reset`, { method: 'POST' })
  })

  it('外部延迟超单次 timeout → 504，审计 TOOL_FAILED', async () => {
    await teardown()
    await setup({}, { timeoutMs: 400, maxRetries: 0, totalDeadlineMs: 1200 })
    await fetch(`${mock.url}/__fault/configure`, {
      method: 'POST',
      body: JSON.stringify({ latencyNext: 1, latencyMs: 3000 }),
    })
    const res = await api('/v1/supply-chain/plants/F01/materials/M-1001/stock', token())
    expect(res.status).toBe(504)
    expect(auditEvents().at(-1)!.kind).toBe('TOOL_FAILED')
    await fetch(`${mock.url}/__fault/reset`, { method: 'POST' })
  })

  it('审计消息不含密钥/token', () => {
    const serialized = JSON.stringify(auditEvents())
    expect(serialized).not.toMatch(/dev-workbench-jwt-secret/)
    expect(serialized).not.toMatch(/Bearer\s+\S/)
  })
})

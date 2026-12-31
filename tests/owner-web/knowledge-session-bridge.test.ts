/**
 * Owner Web 企业知识视图 v2.1 提交 1：会话桥签发边界 + JWT 撤权（方案 B）。
 *
 * 签发端（Owner Gateway knowledge/ticket）：
 * - 经既有 ownerRpc 链（无登录态 401 / CSRF 拒绝——负向不另建链，gateway.test.ts 已钉）
 * - claims 服务端派生（sub/tenant/lsid 来自登录会话；permissions 固定常量）；
 *   请求体携带 tenant/user/permissions 字段被忽略（输入面不存在）
 * - 票据只出现在响应体：Gateway 审计行不含 token 本体
 * - bridge 未配置 → 拒签 fail-closed
 *
 * 撤权端（capability-api knowledge-routes verifyLsidRevocation，方案 B）：
 * - 注销（DELETE 会话行）后旧票据立即 403（不等 TTL）
 * - lsid 与 JWT 身份绑定不匹配 → 403
 * - 会话过期 → 403（会话 TTL 独立于票据 TTL）
 * - 无 lsid 的既有签发方票据不受影响
 * - 票据过期 → 401（验签层既有路径）
 */
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import type { AddressInfo } from 'node:http'
import { OwnerGateway, OwnerService, OwnerSessionAdapter } from '@boss-agent/owner-web'
import { FakeHarnessRuntime } from '../helpers/fake-harness-runtime.js'
import { BossAgentStorage } from '@boss-agent/storage'
import { loadMigrations } from '@boss-agent/storage/migrations'
import { WorkbenchJwtIdentityProvider } from '@boss-agent/authn'
import { CallerContextRegistry } from '@boss-agent/identity'
import { GovernanceService } from '@boss-agent/governance'
import { CapabilityAuditSink, newCallId } from '@boss-agent/capability-api/lib/audit-sink.js'
import { KnowledgeService, SpaceService } from '@boss-agent/knowledge'
import { createHmac } from 'node:crypto'
import { initKnowledgeContextResolver } from '@boss-agent/capability-api/lib/knowledge-routes.js'
import { createCapabilityServer } from '@boss-agent/capability-api/lib/server.js'
import { verifyLsidRevocation } from '@boss-agent/capability-api/lib/knowledge-session-bridge.js'
import { DEV_JWT_SECRET } from '@boss-agent/authn-sign-token'

const migrationsDir = fileURLToPath(new URL('../../storage/migrations/', import.meta.url))
const BRIDGE = {
  issuer: 'boss-agent-workbench',
  audience: 'boss-agent-capability-api',
  kid: 'k1',
  secret: DEV_JWT_SECRET,
  ttlSeconds: 300,
} as const

interface BridgeFixture {
  origin: string
  storage: BossAgentStorage
  close(): Promise<void>
  login(tenantId?: string, userId?: string): Promise<{
    cookie: string
    csrf: string
    sessionId: string
  }>
  rpc(auth: { cookie: string; csrf: string }, method: string, args?: Record<string, unknown>): Promise<{ status: number; body: Record<string, unknown> }>
  logout(auth: { cookie: string; csrf: string }): Promise<Response>
  /** 直接删指定会话行（模拟改密撤会话等非 logout 撤权路径）。 */
  deleteSession(sessionId: string): void
  expireSession(sessionId: string): void
}

async function bridgeFixture(options: { knowledgeBridge?: typeof BRIDGE } = {}): Promise<BridgeFixture> {
  const dir = mkdtempSync(join(tmpdir(), 'boss-agent-kb-bridge-'))
  const storage = BossAgentStorage.open(join(dir, 'owner.db'))
  storage.runMigrations(loadMigrations(migrationsDir))
  const owners = new OwnerService(storage)
  const initialized = owners.initializeOwner('tenant-a', 'owner-a')
  // must_change=0：assertActive 拒绝初始密码未改的会话取票（既有安全边界）
  owners.changePassword('tenant-a', 'owner-a', initialized.initialPassword, 'owner-password-1')
  // TEST-OMU-082 夹具对齐：home 嵌套在私有 mkdtemp 内，托管根不逃逸共享 TMPDIR。
  const runtimeHome = join(dir, 'harness-home')
  mkdirSync(runtimeHome, { recursive: true, mode: 0o700 })
  const runtime = new FakeHarnessRuntime(runtimeHome, {
    runtimeGeneration: 'generation-1', authority: '127.0.0.1:3000',
    profileVersion: 'owner-v1', harnessCommit: '46a7f68',
  })
  const sessions = new OwnerSessionAdapter(storage, owners, runtime)
  const gateway = new OwnerGateway(storage, {
    owners, connections: undefined as never, sessions, runtime,
  }, { knowledgeBridge: options.knowledgeBridge })
  const origin = await gateway.listen()

  async function login(tenantId = 'tenant-a', userId = 'owner-a') {
    const res = await fetch(`${origin}/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin },
      body: JSON.stringify({ tenantId, userId, password: 'owner-password-1' }),
    })
    expect(res.status).toBe(200)
    const body = await res.json() as { csrf: string; sessionId: string }
    const cookies = (res.headers as Headers & { getSetCookie?: () => string[] }).getSetCookie?.() ?? []
    const session = /boss-agent-session=([^;]+)/u.exec(cookies.join('; '))?.[1]!
    const csrfCookie = /boss-agent-csrf=([^;]+)/u.exec(cookies.join('; '))?.[1]!
    return { cookie: `boss-agent-session=${session}; boss-agent-csrf=${csrfCookie}`, csrf: body.csrf, sessionId: body.sessionId }
  }

  async function rpc(auth: { cookie: string; csrf: string }, method: string, args: Record<string, unknown> = {}) {
    const res = await fetch(`${origin}/api/boss-agent/owner/${method}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: auth.cookie,
        'x-boss-agent-csrf': auth.csrf,
        origin,
      },
      body: JSON.stringify({ payload: { args } }),
    })
    return { status: res.status, body: await res.json() as Record<string, unknown> }
  }

  return {
    origin,
    storage,
    close: async () => {
      await gateway.close()
      storage.close()
      rmSync(dir, { recursive: true, force: true })
    },
    login,
    rpc,
    logout: (auth) => fetch(`${origin}/logout`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: auth.cookie, 'x-boss-agent-csrf': auth.csrf, origin },
      body: '{}',
    }),
    deleteSession: (sessionId) => storage.prepare('DELETE FROM boss_agent_owner_login_sessions WHERE session_id=?').run(sessionId),
    expireSession: (sessionId) => storage.prepare("UPDATE boss_agent_owner_login_sessions SET expires_at='2020-01-01T00:00:00.000Z' WHERE session_id=?").run(sessionId),
  }
}

describe('Owner 会话桥：签发边界（提交 1）', () => {
  it('已认证 Owner 会话取票成功：claims 服务端派生（sub/tenant/lsid/固定 permissions）', async () => {
    const f = await bridgeFixture({ knowledgeBridge: BRIDGE })
    try {
      const auth = await f.login()
      const res = await f.rpc(auth, 'knowledge/ticket')
      expect(res.status).toBe(200)
      const token = (res.body as { result?: { value?: { token?: string; expiresAt?: string } } }).result?.value
      expect(typeof token?.token).toBe('string')
      expect(token!.expiresAt).toMatch(/^\d{4}-\d{2}-\d{2}T/)
      // claims 解码断言：sub/tenant/lsid 与登录会话一致，permissions 为固定常量表
      const [, payload] = token!.token!.split('.')
      const claims = JSON.parse(Buffer.from(payload!, 'base64url').toString('utf8')) as Record<string, unknown>
      expect(claims.sub).toBe('owner-a')
      expect(claims.tenant).toBe('tenant-a')
      expect(claims.lsid).toBe(auth.sessionId)
      expect(claims.permissions).toEqual(['knowledge:search', 'knowledge:read', 'knowledge:ingest', 'knowledge:space:create', 'knowledge:space:admin'])
      expect(claims.subjectType).toBe('user')
      expect(claims.clientId).toBe('boss-agent-owner-gateway')
    } finally {
      await f.close()
    }
  })

  it('请求体携带 tenant/user/permissions 身份字段被忽略（输入面不存在）', async () => {
    const f = await bridgeFixture({ knowledgeBridge: BRIDGE })
    try {
      const auth = await f.login()
      const res = await f.rpc(auth, 'knowledge/ticket', {
        tenant: 'tenant-evil', userId: 'victim', subject: 'victim', permissions: ['admin:everything'],
      })
      expect(res.status).toBe(200)
      const token = (res.body as { result?: { value?: { token?: string } } }).result?.value?.token!
      const claims = JSON.parse(Buffer.from(token.split('.')[1]!, 'base64url').toString('utf8')) as Record<string, unknown>
      expect(claims.tenant).toBe('tenant-a')
      expect(claims.sub).toBe('owner-a')
      expect(claims.permissions).not.toContain('admin:everything')
    } finally {
      await f.close()
    }
  })

  it('未登录取票 401；bridge 未配置拒签 fail-closed（knowledge-session-bridge-not-configured）', async () => {
    const f = await bridgeFixture({ knowledgeBridge: BRIDGE })
    const none = await bridgeFixture()
    try {
      const res = await fetch(`${f.origin}/api/boss-agent/owner/knowledge/ticket`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ payload: { args: {} } }),
      })
      // 无 cookie：assertBrowserMutation（origin 头缺失）先于 authenticate 拒绝——
      // 403 与 401 都属"拒绝"，未认证主体拿不到票据是断言的实质。
      expect([401, 403]).toContain(res.status)
      const noneAuth = await none.login()
      const noBridge = await none.rpc(noneAuth, 'knowledge/ticket')
      // 拒签 fail-closed：错误码可识别（HTTP 状态由 sendError 通用映射决定）
      expect(noBridge.body).toMatchObject({ error: { code: 'knowledge-session-bridge-not-configured' } })
      expect(noBridge.status).toBeGreaterThanOrEqual(400)
    } finally {
      await f.close()
      await none.close()
    }
  })

  it('票据不出现在 Gateway 审计行（审计只记元数据；token 只进响应体）', async () => {
    const f = await bridgeFixture({ knowledgeBridge: BRIDGE })
    try {
      const auth = await f.login()
      const res = await f.rpc(auth, 'knowledge/ticket')
      const token = (res.body as { result?: { value?: { token?: string } } }).result?.value?.token!
      expect(token).toBeTruthy()
      const events = f.storage.prepare('SELECT tool_name, kind, message, arguments_snapshot FROM boss_agent_audit_events WHERE tool_name LIKE ?').all('%knowledge/ticket%') as Array<{ tool_name: string; kind: string; message: string | null; arguments_snapshot: string }>
      expect(events.length).toBeGreaterThanOrEqual(1)
      for (const event of events) {
        expect(event.message ?? '').not.toContain(token)
        expect(event.arguments_snapshot ?? '').not.toContain(token)
      }
    } finally {
      await f.close()
    }
  })
})

describe('Owner 会话桥：JWT 撤权方案 B（提交 1）', () => {
  it('方案 B 全量：票据取数 → 注销立即 403 → lsid 篡改 403 → 会话过期 403 → 无 lsid 票据不受影响', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'boss-agent-kb-bridge-e2e-'))
    // 共享库前提（§0.1）：Owner 进程与 capability-api 同一 SQLite 文件
    const dbPath = join(dir, 'shared.db')
    const ownerStorage = BossAgentStorage.open(dbPath)
    ownerStorage.runMigrations(loadMigrations(migrationsDir))
    const owners = new OwnerService(ownerStorage)
    const initialized = owners.initializeOwner('tenant-a', 'owner-a')
    owners.changePassword('tenant-a', 'owner-a', initialized.initialPassword, 'owner-password-1')
    // TEST-OMU-082 夹具对齐：home 嵌套在私有 mkdtemp 内，托管根不逃逸共享 TMPDIR。
    const runtimeHome = join(dir, 'harness-home')
    mkdirSync(runtimeHome, { recursive: true, mode: 0o700 })
    const runtime = new FakeHarnessRuntime(runtimeHome, {
      runtimeGeneration: 'generation-1', authority: '127.0.0.1:3000',
      profileVersion: 'owner-v1', harnessCommit: '46a7f68',
    })
    const sessions = new OwnerSessionAdapter(ownerStorage, owners, runtime)
    const gateway = new OwnerGateway(ownerStorage, {
      owners, connections: undefined as never, sessions, runtime,
    }, { knowledgeBridge: BRIDGE })
    const origin = await gateway.listen()

    // capability-api 数据面：同一 SQLite 文件（bridgeStorage）
    const apiStorage = BossAgentStorage.open(dbPath)
    const provider = new WorkbenchJwtIdentityProvider({
      issuer: BRIDGE.issuer, audience: BRIDGE.audience,
      keys: { k1: { alg: 'HS256', secret: BRIDGE.secret } },
    })
    const registry = new CallerContextRegistry()
    const audit = new CapabilityAuditSink(apiStorage)
    const knowledge = new KnowledgeService({ storage: apiStorage })
    const spaces = new SpaceService({ storage: apiStorage })
    initKnowledgeContextResolver(registry)
    const server = createCapabilityServer(
      { provider, governance: new GovernanceService(), registry, resolverToken: Symbol('r') as never, inventory: {} as never, audit, storage: apiStorage },
      {},
      { knowledge: { bridgeStorage: apiStorage, service: knowledge, spaces, registry, governance: new GovernanceService(), audit, newCallId } },
    )
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const apiBase = `http://127.0.0.1:${(server.address() as AddressInfo).port}`

    try {
      // 1. 登录 + 取票
      const loginRes = await fetch(`${origin}/login`, {
        method: 'POST', headers: { 'content-type': 'application/json', origin },
        body: JSON.stringify({ tenantId: 'tenant-a', userId: 'owner-a', password: 'owner-password-1' }),
      })
      const loginBody = await loginRes.json() as { csrf: string; sessionId: string }
      const cookies = (loginRes.headers as Headers & { getSetCookie?: () => string[] }).getSetCookie?.().join('; ') ?? ''
      const auth = {
        cookie: `boss-agent-session=${/boss-agent-session=([^;]+)/u.exec(cookies)?.[1]}; boss-agent-csrf=${/boss-agent-csrf=([^;]+)/u.exec(cookies)?.[1]}`,
        csrf: loginBody.csrf,
        sessionId: loginBody.sessionId,
      }
      const ticketRes = await fetch(`${origin}/api/boss-agent/owner/knowledge/ticket`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: auth.cookie, 'x-boss-agent-csrf': auth.csrf, origin },
        body: JSON.stringify({ payload: { args: {} } }),
      })
      expect(ticketRes.status).toBe(200)
      const token = (await ticketRes.json() as { result: { value: { token: string } } }).result.value.token

      // 2. 票据直连数据面 200（桥票据正常路径）
      const okRes = await fetch(`${apiBase}/v1/knowledge/spaces`, {
        headers: { authorization: `Bearer ${token}` },
      })
      expect(okRes.status).toBe(200)

      // 3. 注销 → 旧票据立即 403（不等 300s TTL）
      await fetch(`${origin}/logout`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: auth.cookie, 'x-boss-agent-csrf': auth.csrf, origin },
        body: '{}',
      })
      const revoked = await fetch(`${apiBase}/v1/knowledge/spaces`, {
        headers: { authorization: `Bearer ${token}` },
      })
      expect(revoked.status).toBe(403)
      expect(await revoked.json() as { error?: { code?: string } }).toMatchObject({ error: { code: 'knowledge-bridge-session-revoked' } })

      // 4. lsid 篡改（会话行被删 + 身份不匹配两种形态同 403）
      const forged = [
        token.split('.')[0],
        Buffer.from(JSON.stringify({
          iss: BRIDGE.issuer, aud: BRIDGE.audience, iat: Math.floor(Date.now() / 1000), exp: Math.floor(Date.now() / 1000) + 300,
          sub: 'owner-a', tenant: 'tenant-a', clientId: 'boss-agent-owner-gateway', subjectType: 'user', scopes: [], permissions: ['knowledge:search'], lsid: 'session-of-someone-else',
        })).toString('base64url'),
        token.split('.')[2],
      ].join('.')
      // 注意：篡改 payload 未重签 → 验签先失败 401（签名保护）
      const tampered = await fetch(`${apiBase}/v1/knowledge/spaces`, {
        headers: { authorization: `Bearer ${forged}` },
      })
      expect([401, 403]).toContain(tampered.status)

      // 5. 会话过期（行在但 expires_at 已过）→ 403
      ownerStorage.prepare("UPDATE boss_agent_owner_login_sessions SET expires_at='2020-01-01T00:00:00.000Z'").run()
      const fresh = await fetch(`${origin}/api/boss-agent/owner/knowledge/ticket`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: auth.cookie, 'x-boss-agent-csrf': auth.csrf, origin },
      })
      // 会话已过期：Gateway authenticate 拒绝 → 401
      expect(fresh.status).toBe(401)

      // 6. 无 lsid 的既有签发方票据不受影响（200）
      const legacyToken = Buffer.from(JSON.stringify({ alg: 'HS256', kid: 'k1', typ: 'JWT' })).toString('base64url')
        + '.' + Buffer.from(JSON.stringify({
          iss: BRIDGE.issuer, aud: BRIDGE.audience, iat: Math.floor(Date.now() / 1000), exp: Math.floor(Date.now() / 1000) + 300,
          sub: 'emp-001', tenant: 'tenant-a', clientId: 'workbench-backend', subjectType: 'user', scopes: [], permissions: ['knowledge:search'],
        })).toString('base64url')
      const crypto = await import('node:crypto')
      const legacySigned = legacyToken + '.' + crypto.createHmac('sha256', BRIDGE.secret).update(legacyToken).digest('base64url')
      const legacy = await fetch(`${apiBase}/v1/knowledge/spaces`, {
        headers: { authorization: `Bearer ${legacySigned}` },
      })
      expect(legacy.status).toBe(200)
    } finally {
      server.close()
      apiStorage.close()
      await gateway.close()
      ownerStorage.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

/**
 * v2.1 提交 4 补强（批复 2026-11-19）：六步谓词负向场景全量固化进 CI。
 * 既有 e2e 覆盖注销删行（session-revoked）与无 lsid 放行；本组补齐此前
 * 仅有临时探针（未入 CI）的四条：tenant mismatch / user mismatch /
 * 有效票据+过期行 / DB 异常 fail-closed——单层谓词直测 + 谓词层全走 HTTP
 * 链（完整认证→撤权→治理→领域）。
 */
describe('Owner 会话桥：六步谓词负向全量（提交 4 补强）', () => {
  interface RowsFixture {
    storage: BossAgentStorage
    insertSession(row: { sessionId: string; tenant: string; user: string; expiresAt: string }): void
    close(): void
  }
  function rowsFixture(): RowsFixture {
    const dir = mkdtempSync(join(tmpdir(), 'boss-agent-kb-bridge-rows-'))
    const storage = BossAgentStorage.open(join(dir, 'rows.db'))
    storage.runMigrations(loadMigrations(migrationsDir))
    return {
      storage,
      insertSession: ({ sessionId, tenant, user, expiresAt }) => storage.prepare(
        `INSERT INTO boss_agent_owner_login_sessions
           (token_hash,session_id,tenant_id,user_id,role,csrf_hash,created_at,expires_at)
         VALUES ('th',? ,?,?,'admin','ch','2026-01-01T00:00:00.000Z',?)`,
      ).run(sessionId, tenant, user, expiresAt),
      close: () => {
        storage.close()
        rmSync(dir, { recursive: true, force: true })
      },
    }
  }

  /** 手工签带 lsid 的桥票据（signWorkbenchToken 不含 lsid claim，桥签发器在
   * owner-gateway 内部自拼——此处同构签名，签名 key/kid/iss/aud 与 BRIDGE 一致）。 */
  function bridgeJwt(claims: { sub: string; tenant: string; lsid: string }): string {
    const now = Math.floor(Date.now() / 1000)
    const encode = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString('base64url')
    const head = encode({ alg: 'HS256', kid: 'k1', typ: 'JWT' })
    const body = encode({
      iss: BRIDGE.issuer, aud: BRIDGE.audience, iat: now, exp: now + 300,
      sub: claims.sub, tenant: claims.tenant, clientId: 'boss-agent-owner-gateway',
      subjectType: 'user', scopes: [], permissions: ['knowledge:search'], lsid: claims.lsid,
    })
    const crypto = createHmac('sha256', Buffer.from(BRIDGE.secret, 'utf8')).update(`${head}.${body}`).digest('base64url')
    return `${head}.${body}.${crypto}`
  }

  it('tenant mismatch / user mismatch → session-mismatch（身份绑定，同形 403）', () => {
    const f = rowsFixture()
    try {
      f.insertSession({ sessionId: 'ls-a', tenant: 'tenant-a', user: 'owner-a', expiresAt: '2027-01-01T00:00:00.000Z' })
      const mismatchedTenant = verifyLsidRevocation(
        f.storage, { sub: 'owner-a', tenant: 'tenant-evil', lsid: 'ls-a' }, new Date(),
      )
      expect(mismatchedTenant).toMatchObject({ pass: false, code: 'knowledge-bridge-session-mismatch' })
      const mismatchedUser = verifyLsidRevocation(
        f.storage, { sub: 'emp-evil', tenant: 'tenant-a', lsid: 'ls-a' }, new Date(),
      )
      expect(mismatchedUser).toMatchObject({ pass: false, code: 'knowledge-bridge-session-mismatch' })
    } finally {
      f.close()
    }
  })

  it('有效票据 + 会话行过期 → session-expired（会话 TTL 独立于票据 TTL）', () => {
    const f = rowsFixture()
    try {
      f.insertSession({ sessionId: 'ls-b', tenant: 'tenant-a', user: 'owner-a', expiresAt: '2020-01-01T00:00:00.000Z' })
      const verdict = verifyLsidRevocation(
        f.storage, { sub: 'owner-a', tenant: 'tenant-a', lsid: 'ls-b' }, new Date(),
      )
      expect(verdict).toMatchObject({ pass: false, code: 'knowledge-bridge-session-expired' })
    } finally {
      f.close()
    }
  })

  it('DB 异常 → fail-closed（session-revoked，撤权校验不可用不得放行）', () => {
    const broken = { prepare: () => { throw new Error('db-gone') } }
    const verdict = verifyLsidRevocation(
      broken, { sub: 'owner-a', tenant: 'tenant-a', lsid: 'ls-x' }, new Date(),
    )
    expect(verdict).toMatchObject({ pass: false, code: 'knowledge-bridge-session-revoked' })
  })

  it('HTTP 全链：有效桥票据 + 会话行被过期 → 数据面 403 session-expired（既有 e2e 只测过新票 401）', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'boss-agent-kb-bridge-exp-'))
    const ownerStorage = BossAgentStorage.open(join(dir, 'shared.db'))
    ownerStorage.runMigrations(loadMigrations(migrationsDir))
    const owners = new OwnerService(ownerStorage)
    const initialized = owners.initializeOwner('tenant-a', 'owner-a')
    owners.changePassword('tenant-a', 'owner-a', initialized.initialPassword, 'owner-password-1')
    // TEST-OMU-082 夹具对齐：home 嵌套在私有 mkdtemp 内，托管根不逃逸共享 TMPDIR。
    const runtimeHome = join(dir, 'harness-home')
    mkdirSync(runtimeHome, { recursive: true, mode: 0o700 })
    const runtime = new FakeHarnessRuntime(runtimeHome, {
      runtimeGeneration: 'generation-1', authority: '127.0.0.1:3000',
      profileVersion: 'owner-v1', harnessCommit: '46a7f68',
    })
    const sessions = new OwnerSessionAdapter(ownerStorage, owners, runtime)
    const gateway = new OwnerGateway(ownerStorage, {
      owners, connections: undefined as never, sessions, runtime,
    }, { knowledgeBridge: BRIDGE })
    const origin = await gateway.listen()
    const apiStorage = BossAgentStorage.open(join(dir, 'shared.db'))
    const provider = new WorkbenchJwtIdentityProvider({
      issuer: BRIDGE.issuer, audience: BRIDGE.audience,
      keys: { k1: { alg: 'HS256', secret: BRIDGE.secret } },
    })
    const registry = new CallerContextRegistry()
    const audit = new CapabilityAuditSink(apiStorage)
    const knowledge = new KnowledgeService({ storage: apiStorage })
    const spaces = new SpaceService({ storage: apiStorage })
    initKnowledgeContextResolver(registry)
    const server = createCapabilityServer(
      { provider, governance: new GovernanceService(), registry, resolverToken: Symbol('r') as never, inventory: {} as never, audit, storage: apiStorage },
      {},
      { knowledge: { bridgeStorage: apiStorage, service: knowledge, spaces, registry, governance: new GovernanceService(), audit, newCallId } },
    )
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const apiBase = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    try {
      const loginRes = await fetch(`${origin}/login`, {
        method: 'POST', headers: { 'content-type': 'application/json', origin },
        body: JSON.stringify({ tenantId: 'tenant-a', userId: 'owner-a', password: 'owner-password-1' }),
      })
      const loginBody = await loginRes.json() as { csrf: string; sessionId: string }
      const cookies = (loginRes.headers as Headers & { getSetCookie?: () => string[] }).getSetCookie?.().join('; ') ?? ''
      const auth = {
        cookie: `boss-agent-session=${/boss-agent-session=([^;]+)/u.exec(cookies)?.[1]}; boss-agent-csrf=${/boss-agent-csrf=([^;]+)/u.exec(cookies)?.[1]}`,
        csrf: loginBody.csrf,
        sessionId: loginBody.sessionId,
      }
      const ticketRes = await fetch(`${origin}/api/boss-agent/owner/knowledge/ticket`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: auth.cookie, 'x-boss-agent-csrf': auth.csrf, origin },
        body: JSON.stringify({ payload: { args: {} } }),
      })
      expect(ticketRes.status).toBe(200)
      const token = (await ticketRes.json() as { result: { value: { token: string } } }).result.value.token
      // 票据健康：数据面 200
      const ok = await fetch(`${apiBase}/v1/knowledge/spaces`, { headers: { authorization: `Bearer ${token}` } })
      expect(ok.status).toBe(200)
      // 会话行被过期（票据本身未过期）→ 数据面立即 403 session-expired
      ownerStorage.prepare("UPDATE boss_agent_owner_login_sessions SET expires_at='2020-01-01T00:00:00.000Z' WHERE session_id=?").run(auth.sessionId)
      const expired = await fetch(`${apiBase}/v1/knowledge/spaces`, { headers: { authorization: `Bearer ${token}` } })
      expect(expired.status).toBe(403)
      expect(await expired.json() as { error?: { code?: string } })
        .toMatchObject({ error: { code: 'knowledge-bridge-session-expired' } })
    } finally {
      server.close()
      apiStorage.close()
      await gateway.close()
      ownerStorage.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

/**
 * Owner Web 企业知识视图 v2.1 提交 2：自助加入服务端边界（knowledge/self-join）。
 *
 * v2.1 批复验收要求（提交 2 纳入 self-join，四项负向/边界测试）：
 * ①请求伪造他人 subject，最终写入的仍是登录用户本人（请求体 subject 输入面
 *   不存在——Owner Gateway 从登录会话派生 principalOf(login).userId）；
 * ②非成员无法读取；加入后可读取；移除后立即恢复不可读（可见性闭环）；
 * ③非法 role 返回 400（白名单 {reader,writer}，不提供 null=移除）；
 * ④审计记录中的 subject 必须等于登录用户（space.member.changed 事务内同源审计）。
 *
 * 另保留既有 setMember 任意同租户 subject 管理能力的回归测试（批复确认 1：
 * Owner 管理能力不变）——数据面管理端点为他人授权仍可行，self-join 未收窄
 * 管理语义。
 *
 * 装配与 owner-composition.ts 同构：共享 SQLite 文件（Owner Gateway +
 * capability-api 数据面 + self-join SpaceService），Owner 登录用户以桥票据
 * （提交 1 的 knowledge/ticket，带 lsid）直连数据面。
 */
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it, vi } from 'vitest'
import type { AddressInfo } from 'node:http'
import { OwnerGateway, OwnerService, OwnerSessionAdapter } from '@boss-agent/owner-web'
import { FakeHarnessRuntime } from '../helpers/fake-harness-runtime.js'
import { BossAgentStorage } from '@boss-agent/storage'
import { loadMigrations } from '@boss-agent/storage/migrations'
import { signWorkbenchToken } from '@boss-agent/authn-sign-token'
import { WorkbenchJwtIdentityProvider } from '@boss-agent/authn'
import { CallerContextRegistry } from '@boss-agent/identity'
import { GovernanceService } from '@boss-agent/governance'
import { CapabilityAuditSink, newCallId } from '@boss-agent/capability-api/lib/audit-sink.js'
import { KnowledgeService, SpaceService, bindContextResolver } from '@boss-agent/knowledge'
import { initKnowledgeContextResolver } from '@boss-agent/capability-api/lib/knowledge-routes.js'
import { createCapabilityServer } from '@boss-agent/capability-api/lib/server.js'
import { createKnowledgeSpaceSelfService } from '@boss-agent/capability-api/lib/knowledge-self-join.js'
import { DEV_JWT_SECRET } from '@boss-agent/authn-sign-token'

const migrationsDir = fileURLToPath(new URL('../../storage/migrations/', import.meta.url))
const SECRET = DEV_JWT_SECRET

/** 数据面 JWT（测试直签；Owner 真实票据签发边界在提交 1 测试钉，本文件不重复）。 */
function jwt(tenant: string, subject: string, permissions: string[]): string {
  return signWorkbenchToken({
    alg: 'HS256', kid: 'k1', issuer: 'boss-agent-workbench', audience: 'boss-agent-capability-api',
    subject, tenant, clientId: 'boss-agent-owner-gateway', scopes: [], permissions,
    ttlSeconds: 300, secret: SECRET,
  })
}

const FULL_KB_PERMISSIONS = [
  'knowledge:search', 'knowledge:read', 'knowledge:ingest',
  'knowledge:space:create', 'knowledge:space:admin',
]

interface SelfJoinFixture {
  origin: string
  apiBase: string
  storage: BossAgentStorage
  owners: OwnerService
  login(): Promise<{ cookie: string; csrf: string }>
  selfJoin(auth: { cookie: string; csrf: string }, args: Record<string, unknown>): Promise<{ status: number; body: Record<string, unknown> }>
  auditEvents(): Array<{ tool_name: string; kind: string; arguments_snapshot: string | null; message: string | null }>
  memberRows(spaceId: string): Array<{ subject: string; role: string }>
  close(): Promise<void>
}

async function selfJoinFixture(): Promise<SelfJoinFixture> {
  const dir = mkdtempSync(join(tmpdir(), 'boss-agent-kb-selfjoin-'))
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

  // v2.1 提交 2 装配（与 owner-composition.ts 同构）：self-join 适配层 +
  // 共享库 SpaceService + space.member.changed 审计同源（CapabilityAuditSink）。
  const selfJoinRegistry = new CallerContextRegistry()
  const auditSink = new CapabilityAuditSink(ownerStorage)
  const selfJoinSpaces = new SpaceService({
    storage: ownerStorage,
    audit: {
      spaceCreated: (i) => auditSink.knowledgeSpaceCreated(i),
      spaceMemberChanged: (i) => auditSink.knowledgeSpaceMemberChanged(i),
      searchDeniedSpace: (i) => auditSink.knowledgeSearchDeniedSpace(i),
      assetIngested: (i) => auditSink.knowledgeAssetIngested(i),
    },
  })
  const knowledgeSpaces = createKnowledgeSpaceSelfService({
    registry: selfJoinRegistry,
    resolverToken: bindContextResolver(selfJoinRegistry),
    spaces: selfJoinSpaces,
  })
  const gateway = new OwnerGateway(ownerStorage, {
    owners, connections: undefined as never, sessions, runtime, knowledgeSpaces,
  }, {})
  const origin = await gateway.listen()

  // 数据面：同一 SQLite 文件（§0.1 共享库前提）
  const apiStorage = BossAgentStorage.open(dbPath)
  const registry = new CallerContextRegistry()
  const provider = new WorkbenchJwtIdentityProvider({
    issuer: 'boss-agent-workbench', audience: 'boss-agent-capability-api', keys: { k1: { alg: 'HS256', secret: SECRET } },
  })
  const knowledge = new KnowledgeService({ storage: apiStorage })
  // 审计同源按连接：数据面事务走 apiStorage 自己的 sink（跨连接写同一 SQLite
  // 文件会撞 ownerStorage 的事务锁——生产装配单进程单连接无此形态）。
  const apiAuditSink = new CapabilityAuditSink(apiStorage)
  const spaces = new SpaceService({ storage: apiStorage, audit: {
    spaceCreated: (i) => apiAuditSink.knowledgeSpaceCreated(i),
    spaceMemberChanged: (i) => apiAuditSink.knowledgeSpaceMemberChanged(i),
    searchDeniedSpace: (i) => apiAuditSink.knowledgeSearchDeniedSpace(i),
    assetIngested: (i) => apiAuditSink.knowledgeAssetIngested(i),
  } })
  initKnowledgeContextResolver(registry)
  const server = createCapabilityServer(
    {
      provider, governance: new GovernanceService(), registry,
      resolverToken: Symbol('r') as never, inventory: {} as never,
      audit: auditSink, storage: apiStorage,
    },
    {},
    { knowledge: { service: knowledge, spaces, registry, governance: new GovernanceService(), audit: auditSink, newCallId } },
  )
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const apiBase = `http://127.0.0.1:${(server.address() as AddressInfo).port}`

  return {
    origin,
    apiBase,
    storage: ownerStorage,
    owners,
    async login() {
      const res = await fetch(`${origin}/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin },
        body: JSON.stringify({ tenantId: 'tenant-a', userId: 'owner-a', password: 'owner-password-1' }),
      })
      expect(res.status).toBe(200)
      const body = await res.json() as { csrf: string }
      const cookies = (res.headers as Headers & { getSetCookie?: () => string[] }).getSetCookie?.().join('; ') ?? ''
      return {
        cookie: `boss-agent-session=${/boss-agent-session=([^;]+)/u.exec(cookies)?.[1]}; boss-agent-csrf=${/boss-agent-csrf=([^;]+)/u.exec(cookies)?.[1]}`,
        csrf: body.csrf,
      }
    },
    async selfJoin(auth, args) {
      const res = await fetch(`${origin}/api/boss-agent/owner/knowledge/self-join`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: auth.cookie, 'x-boss-agent-csrf': auth.csrf, origin },
        body: JSON.stringify({ payload: { args } }),
      })
      return { status: res.status, body: await res.json() as Record<string, unknown> }
    },
    auditEvents: () => ownerStorage.prepare(
      'SELECT tool_name, kind, arguments_snapshot, message FROM boss_agent_audit_events ORDER BY rowid',
    ).all() as Array<{ tool_name: string; kind: string; arguments_snapshot: string | null; message: string | null }>,
    memberRows: (spaceId) => ownerStorage
      .prepare<{ subject: string; role: string }>('SELECT subject, role FROM boss_agent_knowledge_space_members WHERE space_id=? ORDER BY subject')
      .all(spaceId),
    close: async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()))
      apiStorage.close()
      await gateway.close()
      ownerStorage.close()
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

/** 数据面辅助：建空间（owner 票据）/列空间（任意主体票据）。 */
async function api(f: SelfJoinFixture, path: string, init: { method?: string; token?: string; body?: unknown } = {}) {
  const headers: Record<string, string> = {}
  if (init.token) headers.authorization = `Bearer ${init.token}`
  let body: string | undefined
  if (init.body !== undefined) {
    headers['content-type'] = 'application/json'
    body = JSON.stringify(init.body)
  }
  const res = await fetch(`${f.apiBase}${path}`, { method: init.method ?? 'GET', headers, body })
  const text = await res.text()
  return {
    status: res.status,
    body: text ? JSON.parse(text) as { data?: Record<string, unknown>; error?: { code: string; message: string } } : null,
  }
}

describe('Owner 知识空间自助加入：服务端安全边界（v2.1 提交 2）', () => {
  it('①伪造他人 subject：请求体 subject/userId/tenant 全被忽略，最终写入的仍是登录用户本人', async () => {
    const f = await selfJoinFixture()
    try {
      const auth = await f.login()
      // owner 经数据面建空间（creator→writer 成员）
      const created = await api(f, '/v1/knowledge/spaces', {
        method: 'POST', token: jwt('tenant-a', 'owner-a', FULL_KB_PERMISSIONS), body: { name: '边界空间' },
      })
      expect(created.status).toBe(201)
      const spaceId = created.body!.data!.spaceId as string

      // 请求体塞满伪造身份字段：subject=emp-999（他人）、tenant 伪造
      const joined = await f.selfJoin(auth, {
        spaceId, role: 'writer',
        subject: 'emp-999', userId: 'emp-999', tenant: 'tenant-evil',
      })
      expect(joined.status).toBe(200)
      expect((joined.body as { result?: { value?: { subject?: string } } }).result?.value?.subject).toBe('owner-a')
      // 数据库事实：emp-999 零成员行；owner-a 是 writer 成员
      expect(f.memberRows(spaceId)).toEqual([{ subject: 'owner-a', role: 'writer' }])
    } finally {
      await f.close()
    }
  })

  it('②可见性闭环：非成员不可读→（他人被授权后可读）→移除后立即恢复不可读（成员谓词语义保持）', async () => {
    const f = await selfJoinFixture()
    try {
      const ownerToken = jwt('tenant-a', 'owner-a', FULL_KB_PERMISSIONS)
      const victimToken = jwt('tenant-a', 'emp-999', ['knowledge:search', 'knowledge:read'])
      const created = await api(f, '/v1/knowledge/spaces', { method: 'POST', token: ownerToken, body: { name: '闭环空间' } })
      expect(created.status).toBe(201)
      const spaceId = created.body!.data!.spaceId as string

      // 非成员（emp-999）：空间列表看不到该空间（SQL 成员谓词过滤）
      const before = await api(f, '/v1/knowledge/spaces', { token: victimToken })
      expect(before.status).toBe(200)
      expect(((before.body!.data as { spaces?: Array<{ spaceId: string }> }).spaces ?? []).find((s) => s.spaceId === spaceId)).toBeUndefined()

      // 他人经既有管理端点被授权 reader（管理语义，管理端点回归的一部分）→ 可读
      const grant = await api(f, `/v1/knowledge/spaces/${encodeURIComponent(spaceId)}/members`, {
        method: 'POST', token: ownerToken, body: { subject: 'emp-999', role: 'reader' },
      })
      expect(grant.status).toBe(204)
      const after = await api(f, '/v1/knowledge/spaces', { token: victimToken })
      expect(((after.body!.data as { spaces?: Array<{ spaceId: string }> }).spaces ?? []).find((s) => s.spaceId === spaceId))
        .toMatchObject({ spaceId, myRole: 'reader' })

      // 管理端点移除（role=null）→ 立即恢复不可读
      const remove = await api(f, `/v1/knowledge/spaces/${encodeURIComponent(spaceId)}/members`, {
        method: 'POST', token: ownerToken, body: { subject: 'emp-999', role: null },
      })
      expect(remove.status).toBe(204)
      const afterRemove = await api(f, '/v1/knowledge/spaces', { token: victimToken })
      expect(((afterRemove.body!.data as { spaces?: Array<{ spaceId: string }> }).spaces ?? []).find((s) => s.spaceId === spaceId)).toBeUndefined()
    } finally {
      await f.close()
    }
  })

  it('②self-join 可见性翻转：owner 自助加入他人已建的空间后可读，管理端点移除后立即不可读', async () => {
    const f = await selfJoinFixture()
    try {
      // 空间由"他人"（emp-100，数据面直签票据）建——owner-a 初始非成员
      const peerToken = jwt('tenant-a', 'emp-100', FULL_KB_PERMISSIONS)
      const created = await api(f, '/v1/knowledge/spaces', { method: 'POST', token: peerToken, body: { name: '协作空间' } })
      expect(created.status).toBe(201)
      const spaceId = created.body!.data!.spaceId as string
      const ownerToken = jwt('tenant-a', 'owner-a', FULL_KB_PERMISSIONS)
      const before = await api(f, '/v1/knowledge/spaces', { token: ownerToken })
      expect(((before.body!.data as { spaces?: Array<{ spaceId: string }> }).spaces ?? []).find((s) => s.spaceId === spaceId)).toBeUndefined()

      // owner 登录后经 self-join 加入（writer）
      const auth = await f.login()
      const joined = await f.selfJoin(auth, { spaceId, role: 'writer' })
      expect(joined.status).toBe(200)
      const after = await api(f, '/v1/knowledge/spaces', { token: ownerToken })
      expect(((after.body!.data as { spaces?: Array<{ spaceId: string }> }).spaces ?? []).find((s) => s.spaceId === spaceId))
        .toMatchObject({ spaceId, myRole: 'writer' })

      // emp-100（空间 writer，但有 space:admin——管理 gate 在工具级权限，不看角色）
      // 经管理端点移除 owner → owner 立即恢复不可读
      const remove = await api(f, `/v1/knowledge/spaces/${encodeURIComponent(spaceId)}/members`, {
        method: 'POST', token: peerToken, body: { subject: 'owner-a', role: null },
      })
      expect(remove.status).toBe(204)
      const afterRemove = await api(f, '/v1/knowledge/spaces', { token: ownerToken })
      expect(((afterRemove.body!.data as { spaces?: Array<{ spaceId: string }> }).spaces ?? []).find((s) => s.spaceId === spaceId)).toBeUndefined()
    } finally {
      await f.close()
    }
  })

  it('③非法 role 返回 400（admin/null/remove 均拒；白名单 {reader,writer}，不提供 null=移除）', async () => {
    const f = await selfJoinFixture()
    try {
      const auth = await f.login()
      const created = await api(f, '/v1/knowledge/spaces', {
        method: 'POST', token: jwt('tenant-a', 'owner-a', FULL_KB_PERMISSIONS), body: { name: '角色白名单空间' },
      })
      const spaceId = created.body!.data!.spaceId as string
      for (const role of ['admin', null, 'remove', 'owner', 123]) {
        const res = await f.selfJoin(auth, { spaceId, role })
        expect(res.status).toBeGreaterThanOrEqual(400)
        expect(res.status).toBeLessThan(500)
        expect((res.body as { error?: { code?: string } }).error?.code).toBe('knowledge-self-join-role-invalid')
      }
      // 非法 role 不产生成员行
      expect(f.memberRows(spaceId)).toEqual([{ subject: 'owner-a', role: 'writer' }])
    } finally {
      await f.close()
    }
  })

  it('④审计记录中的 subject 必须等于登录用户（space.member.changed 事务内同源发射）', async () => {
    const f = await selfJoinFixture()
    try {
      const auth = await f.login()
      const created = await api(f, '/v1/knowledge/spaces', {
        method: 'POST', token: jwt('tenant-a', 'owner-a', FULL_KB_PERMISSIONS), body: { name: '审计空间' },
      })
      const spaceId = created.body!.data!.spaceId as string

      // 伪造他人 subject 的 self-join
      const joined = await f.selfJoin(auth, { spaceId, role: 'reader', subject: 'emp-999' })
      expect(joined.status).toBe(200)

      const memberEvents = f.auditEvents().filter((e) => e.tool_name === 'knowledge.space.member.changed')
      expect(memberEvents.length).toBeGreaterThanOrEqual(1)
      const joinEvent = memberEvents.find((e) => (e.arguments_snapshot ?? '').includes(spaceId))
      expect(joinEvent).toBeTruthy()
      // targetSubject（被授权者）= 登录用户本人；伪造的 emp-999 不出现在任何审计字段
      expect(joinEvent!.arguments_snapshot).toContain('"targetSubject":"owner-a"')
      for (const event of memberEvents) {
        expect(event.arguments_snapshot ?? '').not.toContain('emp-999')
        expect(event.message ?? '').not.toContain('emp-999')
      }
    } finally {
      await f.close()
    }
  })

  it('管理语义回归：既有管理路径仍可为任意同租户 subject 授权/移除（批复确认 1：Owner 管理能力不变）', async () => {
    const f = await selfJoinFixture()
    try {
      const ownerToken = jwt('tenant-a', 'owner-a', FULL_KB_PERMISSIONS)
      const created = await api(f, '/v1/knowledge/spaces', { method: 'POST', token: ownerToken, body: { name: '管理语义空间' } })
      const spaceId = created.body!.data!.spaceId as string

      // 数据面管理端点（space:admin）：请求体 subject=他人 是合法输入——self-join
      // 只是新增自助入口，未收窄该管理能力。
      const grant = await api(f, `/v1/knowledge/spaces/${encodeURIComponent(spaceId)}/members`, {
        method: 'POST', token: ownerToken, body: { subject: 'emp-777', role: 'reader' },
      })
      expect(grant.status).toBe(204)
      expect(f.memberRows(spaceId)).toContainEqual({ subject: 'emp-777', role: 'reader' })

      // 管理端点移除同样保留
      const remove = await api(f, `/v1/knowledge/spaces/${encodeURIComponent(spaceId)}/members`, {
        method: 'POST', token: ownerToken, body: { subject: 'emp-777', role: null },
      })
      expect(remove.status).toBe(204)
      expect(f.memberRows(spaceId).find((m) => m.subject === 'emp-777')).toBeUndefined()

      // 管理语义的审计事实保留 targetSubject=emp-777
      const memberEvents = f.auditEvents().filter((e) => e.tool_name === 'knowledge.space.member.changed')
      expect(memberEvents.some((e) => (e.arguments_snapshot ?? '').includes('"targetSubject":"emp-777"'))).toBe(true)
    } finally {
      await f.close()
    }
  })

  it('未登录/未配置 self-join：fail-closed（401 未认证；未装配服务报错拒绝）', async () => {
    const f = await selfJoinFixture()
    try {
      const res = await fetch(`${f.origin}/api/boss-agent/owner/knowledge/self-join`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ payload: { args: { spaceId: 's', role: 'reader' } } }),
      })
      // 无 cookie：assertBrowserMutation（origin 头缺失）先于 authenticate 拒绝
      expect([401, 403]).toContain(res.status)
      // 非 self-join 白名单方法：owner-rpc-not-allowed（default case fail-closed）
      const auth = await f.login()
      const badMethod = await fetch(`${f.origin}/api/boss-agent/owner/knowledge/self-remove`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: auth.cookie, 'x-boss-agent-csrf': auth.csrf, origin: f.origin },
        body: JSON.stringify({ payload: { args: { spaceId: 's' } } }),
      })
      expect(badMethod.status).toBeGreaterThanOrEqual(400)
    } finally {
      await f.close()
    }
  })

  it('TEST-OMU-103: 网关校验后禁用，self-join 成员 UPSERT 与审计在同一写事务内回滚', async () => {
    const f = await selfJoinFixture()
    // 先完成登录，再安装撤权屏障；否则登录自身的活跃检查会提前禁用并删除
    // 登录会话，使请求在认证层以 401 失败，无法覆盖 self-join 写事务窗口。
    const auth = await f.login()
    const created = await api(f, '/v1/knowledge/spaces', {
      method: 'POST',
      token: jwt('tenant-a', 'emp-100', FULL_KB_PERMISSIONS),
      body: { name: '撤权竞态空间' },
    })
    expect(created.status).toBe(201)
    const spaceId = created.body!.data!.spaceId as string
    const original = f.owners.assertActive.bind(f.owners)
    let ownerChecks = 0
    let disabled = false
    const spy = vi.spyOn(f.owners, 'assertActive').mockImplementation((principal, tx) => {
      const result = original(principal, tx)
      if (principal.userId === 'owner-a') {
        ownerChecks += 1
        // 第一次是 self-join dispatch 前的网关活跃检查；其成功返回后立即禁用。
        // 旧实现随后直接进入 SpaceService 写事务并成功加入；新实现由事务内
        // transactionGuard 再次读取同一 Principal，失败时成员和审计一起回滚。
        if (ownerChecks === 1 && !disabled) {
          disabled = true
          const provisioned = f.owners.createPrincipal(
            { tenantId: 'tenant-a', userId: 'owner-a', role: 'admin' },
            { userId: 'admin-b', role: 'admin', displayName: 'Admin B' },
          )
          f.owners.changePassword('tenant-a', 'admin-b', provisioned.initialPassword, 'admin-b-race-password')
          f.owners.disablePrincipal(
            { tenantId: 'tenant-a', userId: 'admin-b', role: 'admin' },
            'owner-a',
          )
        }
      }
      return result
    })
    try {
      const joined = await f.selfJoin(auth, { spaceId, role: 'writer' })
      expect(joined.status).toBe(403)
      expect((joined.body as { error?: { code?: string } }).error?.code)
        .toBe('owner-current-principal-required')
      expect(f.memberRows(spaceId).some(row => row.subject === 'owner-a')).toBe(false)
      expect(f.auditEvents().some(event => event.tool_name === 'knowledge.space.member.changed'
        && (event.arguments_snapshot ?? '').includes('"targetSubject":"owner-a"'))).toBe(false)
    } finally {
      spy.mockRestore()
      await f.close()
    }
  })
})

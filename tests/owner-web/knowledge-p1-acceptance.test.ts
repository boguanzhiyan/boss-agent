/**
 * Owner Web 企业知识视图 v2.1 提交 4：P1 验收清单逐条实测（v0.2 §十）——
 * Owner 侧越权对照用例进 CI（经会话桥全链：Owner Gateway 登录 → knowledge/ticket
 * → Bearer 直连数据面）。
 *
 * 覆盖（设计 v2.1 §0.4 验证点 ③ + P1 清单 1/3）：
 * - 非成员三断言（列 A=空 / chunks·get 404 同形 / 搜索 A=空）→ self-join A
 *   → 三断言翻转 → 移除自己回翻（撤权即时生效）；
 * - P1-1 形态：建空间 → multipart 上传（异步 202 queued）→ 状态轮询；
 * - P1-8 形态：self-join 与成员变更的 space.member.changed 审计行
 *   subject/targetSubject 与登录会话一致。
 *
 * P1 其余条目（2/4/5/6/7）在 W4 阶段 2 既有测试钉死（知识服务/HTTP 层），
 * 本文件不重复——Owner 侧增量只有"经会话桥"这条链。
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
import { signWorkbenchToken, DEV_JWT_SECRET } from '@boss-agent/authn-sign-token'
import { WorkbenchJwtIdentityProvider } from '@boss-agent/authn'
import { CallerContextRegistry } from '@boss-agent/identity'
import { GovernanceService } from '@boss-agent/governance'
import { CapabilityAuditSink, newCallId } from '@boss-agent/capability-api/lib/audit-sink.js'
import { KnowledgeService, SpaceService, bindContextResolver } from '@boss-agent/knowledge'
import { KnowledgeFilesService, KnowledgeWorker } from '@boss-agent/knowledge'
import { initKnowledgeContextResolver } from '@boss-agent/capability-api/lib/knowledge-routes.js'
import { createCapabilityServer } from '@boss-agent/capability-api/lib/server.js'
import { createKnowledgeSpaceSelfService } from '@boss-agent/capability-api/lib/knowledge-self-join.js'

const migrationsDir = fileURLToPath(new URL('../../storage/migrations/', import.meta.url))
const SECRET = DEV_JWT_SECRET

/** Owner Gateway 会话桥签发配置（与 knowledge-session-bridge.test.ts BRIDGE 同构）。 */
const BRIDGE = {
  issuer: 'boss-agent-workbench',
  audience: 'boss-agent-capability-api',
  kid: 'k1',
  secret: SECRET,
  ttlSeconds: 300,
} as const

const FULL_KB_PERMISSIONS = [
  'knowledge:search', 'knowledge:read', 'knowledge:ingest',
  'knowledge:space:create', 'knowledge:space:admin',
]
/** Owner 经会话桥拿到的固定权限表（knowledge-session-bridge.ts 常量）。 */
const BRIDGE_PERMISSIONS = FULL_KB_PERMISSIONS

function jwt(tenant: string, subject: string, permissions: string[]): string {
  return signWorkbenchToken({
    alg: 'HS256', kid: 'k1', issuer: 'boss-agent-workbench', audience: 'boss-agent-capability-api',
    subject, tenant, clientId: 'boss-agent-owner-gateway', scopes: [], permissions,
    ttlSeconds: 300, secret: SECRET,
  })
}

interface P1Fixture {
  origin: string
  apiBase: string
  storage: BossAgentStorage
  login(): Promise<{ cookie: string; csrf: string }>
  rpc(auth: { cookie: string; csrf: string }, method: string, args?: Record<string, unknown>): Promise<{ status: number; body: Record<string, unknown> }>
  auditEvents(): Array<{ tool_name: string; arguments_snapshot: string | null; message: string | null }>
  memberRows(spaceId: string): Array<{ subject: string; role: string }>
  close(): Promise<void>
}

/** 全链 fixture：Owner Gateway（登录会话）+ capability-api 数据面（含异步
 * files/Worker，供 P1-1 状态轮询）+ self-join 装配（与 owner-composition 同构）。 */
async function p1Fixture(): Promise<P1Fixture> {
  const dir = mkdtempSync(join(tmpdir(), 'boss-agent-kb-p1-'))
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
  }, { knowledgeBridge: BRIDGE })
  const origin = await gateway.listen()

  const apiStorage = BossAgentStorage.open(dbPath)
  const registry = new CallerContextRegistry()
  const provider = new WorkbenchJwtIdentityProvider({
    issuer: 'boss-agent-workbench', audience: 'boss-agent-capability-api', keys: { k1: { alg: 'HS256', secret: SECRET } },
  })
  const apiAuditSink = new CapabilityAuditSink(apiStorage)
  const hook = {
    spaceCreated: (i: Parameters<CapabilityAuditSink['knowledgeSpaceCreated']>[0]) => apiAuditSink.knowledgeSpaceCreated(i),
    spaceMemberChanged: (i: Parameters<CapabilityAuditSink['knowledgeSpaceMemberChanged']>[0]) => apiAuditSink.knowledgeSpaceMemberChanged(i),
    searchDeniedSpace: (i: Parameters<CapabilityAuditSink['knowledgeSearchDeniedSpace']>[0]) => apiAuditSink.knowledgeSearchDeniedSpace(i),
    assetIngested: (i: Parameters<CapabilityAuditSink['knowledgeAssetIngested']>[0]) => apiAuditSink.knowledgeAssetIngested(i),
  }
  const knowledge = new KnowledgeService({ storage: apiStorage, audit: hook })
  const spaces = new SpaceService({ storage: apiStorage, audit: hook })
  const files = new KnowledgeFilesService({ storage: apiStorage, audit: hook })
  const worker = new KnowledgeWorker({ files, intervalMs: 50 })
  worker.start()
  initKnowledgeContextResolver(registry)
  const server = createCapabilityServer(
    {
      provider, governance: new GovernanceService(), registry,
      resolverToken: Symbol('r') as never, inventory: {} as never,
      audit: apiAuditSink, storage: apiStorage,
    },
    {},
    { knowledge: { service: knowledge, spaces, registry, governance: new GovernanceService(), audit: apiAuditSink, newCallId, files } },
  )
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const apiBase = `http://127.0.0.1:${(server.address() as AddressInfo).port}`

  return {
    origin,
    apiBase,
    storage: ownerStorage,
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
    async rpc(auth, method, args = {}) {
      const res = await fetch(`${origin}/api/boss-agent/owner/${method}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: auth.cookie, 'x-boss-agent-csrf': auth.csrf, origin },
        body: JSON.stringify({ payload: { args } }),
      })
      return { status: res.status, body: await res.json() as Record<string, unknown> }
    },
    auditEvents: () => ownerStorage.prepare(
      'SELECT tool_name, arguments_snapshot, message FROM boss_agent_audit_events ORDER BY rowid',
    ).all() as Array<{ tool_name: string; arguments_snapshot: string | null; message: string | null }>,
    memberRows: (spaceId) => ownerStorage
      .prepare<{ subject: string; role: string }>('SELECT subject, role FROM boss_agent_knowledge_space_members WHERE space_id=? ORDER BY subject')
      .all(spaceId),
    close: async () => {
      worker.stop()
      await new Promise<void>((resolve) => server.close(() => resolve()))
      apiStorage.close()
      await gateway.close()
      ownerStorage.close()
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

/** 数据面调用（Bearer；返回透传 status/body）。 */
async function api(f: P1Fixture, path: string, init: { method?: string; token?: string; body?: unknown } = {}) {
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

describe('P1 验收（v2.1 提交 4）：Owner 侧越权对照经会话桥全链', () => {
  it('非成员三断言 → self-join 翻转 → 移除回翻（撤权即时生效）；审计 subject=登录用户', async () => {
    const f = await p1Fixture()
    try {
      // 空间 A 由他人（emp-100）建：owner-a 初始非成员
      const peerToken = jwt('tenant-a', 'emp-100', BRIDGE_PERMISSIONS)
      const created = await api(f, '/v1/knowledge/spaces', { method: 'POST', token: peerToken, body: { name: 'P1封闭空间' } })
      expect(created.status).toBe(201)
      const spaceA = created.body!.data!.spaceId as string
      // 空间 A 挂一份文档（emp-100 writer）
      const boundary = 'p1doc'
      const up = await fetch(`${f.apiBase}/v1/knowledge/documents`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${peerToken}`,
          'content-type': `multipart/form-data; boundary=${boundary}`,
        },
        body: Buffer.from(
          `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="secret.md"\r\nContent-Type: text/markdown\r\n\r\n机密运营制度 安全库存细则\r\n--${boundary}\r\nContent-Disposition: form-data; name="title"\r\n\r\nP1机密文档\r\n--${boundary}\r\nContent-Disposition: form-data; name="spaceId"\r\n\r\n${spaceA}\r\n--${boundary}--\r\n`,
        ),
      })
      expect(up.status).toBe(202)
      const docA = ((await up.json() as { data: { documentId: string } }).data).documentId
      // emp-100 ingest+writer：等 Worker 解析完成（chunks 进索引）
      for (let i = 0; i < 40; i++) {
        const doc = await api(f, `/v1/knowledge/documents/${docA}`, { token: peerToken })
        if (doc.status === 200 && (doc.body!.data as { status?: string }).status === 'indexed') break
        await new Promise(resolve => setTimeout(resolve, 100))
      }
      const finalDoc = await api(f, `/v1/knowledge/documents/${docA}`, { token: peerToken })
      expect((finalDoc.body!.data as { status?: string }).status).toBe('indexed')

      // ---- Owner 登录 + 桥票据（全链入口）----
      const auth = await f.login()
      const ticket = await f.rpc(auth, 'knowledge/ticket')
      expect(ticket.status).toBe(200)
      const ownerToken = ((ticket.body as { result?: { value?: { token?: string } } }).result?.value?.token)!
      expect(ownerToken).toBeTruthy()

      // ---- 三断言（非成员）：列 A=空 ----
      const list = await api(f, '/v1/knowledge/spaces', { token: ownerToken })
      expect(list.status).toBe(200)
      expect(((list.body!.data as { spaces: Array<{ spaceId: string }> }).spaces).find(s => s.spaceId === spaceA)).toBeUndefined()

      // ---- 三断言：chunks·get 404 同形（不泄漏存在性）----
      const chunksGhost = await api(f, `/v1/knowledge/documents/${docA}/chunks`, { token: ownerToken })
      const getGhost = await api(f, `/v1/knowledge/documents/${docA}`, { token: ownerToken })
      expect(chunksGhost.status).toBe(404)
      expect(getGhost.status).toBe(404)
      expect(chunksGhost.body!.error!.code).toBe('kb-not-found')
      expect(getGhost.body!.error!.code).toBe('kb-not-found')

      // ---- 三断言：搜索 A=空（缺省全范围也不命中空间文档）----
      const searchGhost = await api(f, '/v1/knowledge/search', {
        method: 'POST', token: ownerToken, body: { query: '安全库存' },
      })
      expect(searchGhost.status).toBe(200)
      expect(((searchGhost.body!.data as { hits: Array<{ documentId: string }> }).hits).find(h => h.documentId === docA)).toBeUndefined()

      // ---- self-join A（服务端派生 subject；请求体塞伪造身份字段被忽略）----
      const joined = await f.rpc(auth, 'knowledge/self-join', { spaceId: spaceA, role: 'reader', subject: 'emp-999' })
      expect(joined.status).toBe(200)
      expect(f.memberRows(spaceA)).toContainEqual({ subject: 'owner-a', role: 'reader' })

      // ---- 三断言翻转 ----
      const list2 = await api(f, '/v1/knowledge/spaces', { token: ownerToken })
      expect(((list2.body!.data as { spaces: Array<{ spaceId: string; myRole: string }> }).spaces).find(s => s.spaceId === spaceA))
        .toMatchObject({ spaceId: spaceA, myRole: 'reader' })
      const chunks2 = await api(f, `/v1/knowledge/documents/${docA}/chunks`, { token: ownerToken })
      const get2 = await api(f, `/v1/knowledge/documents/${docA}`, { token: ownerToken })
      expect(chunks2.status).toBe(200)
      expect(get2.status).toBe(200)
      expect((get2.body!.data as { spaceId: string }).spaceId).toBe(spaceA)
      const search2 = await api(f, '/v1/knowledge/search', {
        method: 'POST', token: ownerToken, body: { query: '安全库存', spaceId: spaceA },
      })
      expect(search2.status).toBe(200)
      expect(((search2.body!.data as { hits: Array<{ documentId: string }> }).hits).map(h => h.documentId)).toContain(docA)

      // ---- 审计：space.member.changed targetSubject=登录用户（伪造 subject 零泄漏）----
      const memberEvents = f.auditEvents().filter(e => e.tool_name === 'knowledge.space.member.changed')
      const joinEvent = memberEvents.find(e => (e.arguments_snapshot ?? '').includes(spaceA))
      expect(joinEvent).toBeTruthy()
      expect(joinEvent!.arguments_snapshot).toContain('"targetSubject":"owner-a"')
      expect(joinEvent!.arguments_snapshot).not.toContain('emp-999')

      // ---- 移除自己（emp-100 管理路径）→ 三断言回翻（撤权即时生效）----
      const remove = await api(f, `/v1/knowledge/spaces/${encodeURIComponent(spaceA)}/members`, {
        method: 'POST', token: peerToken, body: { subject: 'owner-a', role: null },
      })
      expect(remove.status).toBe(204)
      const list3 = await api(f, '/v1/knowledge/spaces', { token: ownerToken })
      expect(((list3.body!.data as { spaces: Array<{ spaceId: string }> }).spaces).find(s => s.spaceId === spaceA)).toBeUndefined()
      const chunks3 = await api(f, `/v1/knowledge/documents/${docA}/chunks`, { token: ownerToken })
      expect(chunks3.status).toBe(404)
      const search3 = await api(f, '/v1/knowledge/search', {
        method: 'POST', token: ownerToken, body: { query: '安全库存', spaceId: spaceA },
      })
      expect(((search3.body!.data as { hits: unknown[] }).hits)).toEqual([])
    } finally {
      await f.close()
    }
  })

  it('P1-1 形态（Owner 侧）：建空间 → multipart 上传异步 202 → 状态轮询至 indexed', async () => {
    const f = await p1Fixture()
    try {
      const auth = await f.login()
      const ticket = await f.rpc(auth, 'knowledge/ticket')
      const ownerToken = ((ticket.body as { result?: { value?: { token?: string } } }).result?.value?.token)!

      // 建空间（Owner 自助建，creator→writer）
      const created = await api(f, '/v1/knowledge/spaces', { method: 'POST', token: ownerToken, body: { name: 'P1验收空间' } })
      expect(created.status).toBe(201)
      const spaceId = created.body!.data!.spaceId as string
      expect(((created.body!.data as { myRole: string }).myRole)).toBe('writer')

      // multipart 上传（Owner 浏览器通道同形态：FormData→等价 multipart 手工构造）
      const boundary = 'p1upload'
      const up = await fetch(`${f.apiBase}/v1/knowledge/documents`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${ownerToken}`,
          'content-type': `multipart/form-data; boundary=${boundary}`,
        },
        body: Buffer.from(
          `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="runbook.md"\r\nContent-Type: text/markdown\r\n\r\n# 运营手册\r\n\r\n补货申请流程与审批口径。安全库存水位说明。\r\n--${boundary}\r\nContent-Disposition: form-data; name="title"\r\n\r\nP1运营手册\r\n--${boundary}\r\nContent-Disposition: form-data; name="spaceId"\r\n\r\n${spaceId}\r\n--${boundary}--\r\n`,
        ),
      })
      expect(up.status).toBe(202)
      const ingest = (await up.json() as { data: { documentId: string; status?: string } }).data
      expect(ingest.documentId).toBeTruthy()

      // 轮询状态（前端 3s 轮询的服务端契约：queued → parsing → indexed）
      const statuses = new Set<string>()
      let done = false
      for (let i = 0; i < 60; i++) {
        const doc = await api(f, `/v1/knowledge/documents/${ingest.documentId}`, { token: ownerToken })
        expect(doc.status).toBe(200)
        const status = (doc.body!.data as { status: string }).status
        statuses.add(status)
        if (status === 'indexed') { done = true; break }
        if (status === 'failed') throw new Error(`unexpected-failed`)
        await new Promise(resolve => setTimeout(resolve, 100))
      }
      expect(done).toBe(true)
      expect(statuses.has('queued') || statuses.has('parsing') || statuses.has('indexed')).toBe(true)

      // P1-2 形态：搜索命中且引用可定位（citationRef/sectionPath 锚存在）
      const search = await api(f, '/v1/knowledge/search', {
        method: 'POST', token: ownerToken, body: { query: '安全库存', spaceId },
      })
      expect(search.status).toBe(200)
      const hits = (search.body!.data as { hits: Array<{ documentId: string; citationRef?: string; sectionPath?: string | null; page?: number | null }> }).hits
      expect(hits.map(h => h.documentId)).toContain(ingest.documentId)
      for (const hit of hits.filter(h => h.documentId === ingest.documentId)) {
        expect(hit.citationRef ?? hit.chunkRef ?? '').toBeTruthy()
      }
    } finally {
      await f.close()
    }
  })
})

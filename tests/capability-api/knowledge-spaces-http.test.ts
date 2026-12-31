/**
 * W4 阶段 2（提交 2）：知识空间 HTTP 端点（POST/GET /v1/knowledge/spaces、
 * GET/POST /v1/knowledge/spaces/:id/members）治理矩阵验收。
 *
 * 治理链复用既有四步（认证 → GovernanceService.authorize → audit.AUTHORIZED →
 * withCaller 领域执行）；space.created / space.member.changed 由 SpaceService
 * 在领域事务内发射（L2 五件套，写失败→回滚→操作不生效，fail-closed）。
 * 权限口径（v0.2 §七裁决，§2.2 接口要点 1）：
 * - 成员管理 gate 在工具级 knowledge:space:admin，空间角色不参与；
 * - 创建 gate 在 knowledge:space:create；
 * - 列表（空间/成员名单）gate 在 knowledge:search——可见范围由 SQL 成员谓词强制。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { AddressInfo } from 'node:http'
import { signWorkbenchToken } from '@boss-agent/authn-sign-token'
import { WorkbenchJwtIdentityProvider } from '@boss-agent/authn'
import { CallerContextRegistry } from '@boss-agent/identity'
import { BossAgentStorage } from '@boss-agent/storage'
import { loadMigrations } from '@boss-agent/storage/migrations'
import { createCapabilityServer } from '@boss-agent/capability-api/lib/server.js'
import type { CapabilityServerDeps } from '@boss-agent/capability-api/lib/pipeline.js'
import { KnowledgeService, SpaceService } from '@boss-agent/knowledge'
import { initKnowledgeContextResolver } from '@boss-agent/capability-api/lib/knowledge-routes.js'
import { GovernanceService } from '@boss-agent/governance'
import { CapabilityAuditSink, newCallId } from '@boss-agent/capability-api/lib/audit-sink.js'

const SECRET = 'dev-workbench-jwt-secret-0123456789abcdef'
const migrationsDir = fileURLToPath(new URL('../../storage/migrations/', import.meta.url))

/** 权限组合工场：默认全量知识权限，测试按需收窄。 */
function jwt(tenant = 't-dev', subject = 'emp-001', permissions: string[] = [
  'knowledge:search', 'knowledge:read', 'knowledge:ingest',
  'knowledge:space:create', 'knowledge:space:admin',
]): string {
  return signWorkbenchToken({
    alg: 'HS256', kid: 'k1', issuer: 'boss-agent-workbench', audience: 'boss-agent-capability-api',
    subject, tenant, clientId: 'workbench-backend', scopes: [], permissions, ttlSeconds: 300, secret: SECRET,
  })
}

describe('知识空间 HTTP 端点（W4 阶段 2 提交 2）', () => {
  let app: {
    storage: BossAgentStorage
    baseUrl: string
    spaces: SpaceService
    auditEvents: () => Array<{ kind: string; tool_name: string; message: string | null; arguments_snapshot: string | null; subject: string }>
    close: () => Promise<void>
  }

  beforeEach(async () => {
    const dir = mkdtempSync(join(tmpdir(), 'kb-spaces-'))
    const storage = BossAgentStorage.open(join(dir, 'kb.db'))
    storage.runMigrations(loadMigrations(migrationsDir))
    const provider = new WorkbenchJwtIdentityProvider({
      issuer: 'boss-agent-workbench', audience: 'boss-agent-capability-api', keys: { k1: { alg: 'HS256', secret: SECRET } },
    })
    const registry = new CallerContextRegistry()
    const audit = new CapabilityAuditSink(storage)
    const spaces = new SpaceService({ storage, audit: {
      spaceCreated: (i) => audit.knowledgeSpaceCreated(i),
      spaceMemberChanged: (i) => audit.knowledgeSpaceMemberChanged(i),
      spaceDeleted: (i) => audit.knowledgeSpaceDeleted(i),
      searchDeniedSpace: (i) => audit.knowledgeSearchDeniedSpace(i),
      assetIngested: (i) => audit.knowledgeAssetIngested(i),
    } })
    const knowledge = new KnowledgeService({ storage, audit: {
      spaceCreated: (i) => audit.knowledgeSpaceCreated(i),
      spaceMemberChanged: (i) => audit.knowledgeSpaceMemberChanged(i),
      spaceDeleted: (i) => audit.knowledgeSpaceDeleted(i),
      searchDeniedSpace: (i) => audit.knowledgeSearchDeniedSpace(i),
      assetIngested: (i) => audit.knowledgeAssetIngested(i),
    } })
    initKnowledgeContextResolver(registry)
    const boom = () => { throw new Error('capability pipeline deps should not be used') }
    const deps: CapabilityServerDeps = {
      provider,
      governance: new GovernanceService(),
      registry,
      resolverToken: Symbol('resolver') as CapabilityServerDeps['resolverToken'],
      inventory: {} as CapabilityServerDeps['inventory'],
      audit,
    }
    const server = createCapabilityServer(deps, {}, {
      knowledge: { service: knowledge, spaces, registry, governance: new GovernanceService(), audit, newCallId },
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    app = {
      storage,
      baseUrl,
      spaces,
      auditEvents: () => storage.prepare('SELECT * FROM boss_agent_audit_events ORDER BY at, seq').all() as Array<{ kind: string; tool_name: string; message: string | null; arguments_snapshot: string | null; subject: string }>,
      close: async () => {
        await new Promise<void>((resolve) => server.close(() => resolve()))
        storage.close()
        rmSync(dir, { recursive: true, force: true })
      },
    }
  })
  afterEach(async () => {
    await app.close()
  })

  async function json(path: string, init: { method?: string; token?: string; body?: unknown } = {}) {
    const headers: Record<string, string> = {}
    if (init.token) headers.authorization = `Bearer ${init.token}`
    let body: string | undefined
    if (init.body !== undefined) {
      headers['content-type'] = 'application/json'
      body = JSON.stringify(init.body)
    }
    const res = await fetch(`${app.baseUrl}${path}`, { method: init.method ?? 'GET', headers, body })
    const text = await res.text()
    return { status: res.status, body: text ? (JSON.parse(text) as { data?: Record<string, unknown>; error?: { code: string; message: string } }) : null }
  }

  const createSpace = (token: string, name: string, description?: string) =>
    json('/v1/knowledge/spaces', { method: 'POST', token, body: description ? { name, description } : { name } })

  it('建空间→列表→成员授权→成员名单→移除 全链（happy path）', async () => {
    const admin = jwt()
    const created = await createSpace(admin, '仓储知识')
    expect(created.status).toBe(201)
    const space = created.body!.data as { spaceId: string; name: string; description: string | null; myRole: string; ownerSubject: string }
    expect(space.name).toBe('仓储知识')
    expect(space.myRole).toBe('writer') // 创建者自动成为 writer
    expect(space.ownerSubject).toBe('emp-001')
    expect(typeof space.spaceId).toBe('string')

    // 列表：创建者可见（成员资格过滤）
    const list = await json('/v1/knowledge/spaces', { token: admin })
    expect(list.status).toBe(200)
    const spaces = (list.body!.data as { spaces: Array<{ spaceId: string }> }).spaces
    expect(spaces.map((s) => s.spaceId)).toContain(space.spaceId)

    // 授权 reader → 名单可见 → 移除（role=null）
    const grant = await json(`/v1/knowledge/spaces/${space.spaceId}/members`, {
      method: 'POST', token: admin, body: { subject: 'emp-002', role: 'reader' },
    })
    expect(grant.status).toBe(204)
    const members = await json(`/v1/knowledge/spaces/${space.spaceId}/members`, { token: admin })
    expect(members.status).toBe(200)
    expect((members.body!.data as { members: Array<{ subject: string; role: string }> }).members)
      .toEqual([{ subject: 'emp-001', role: 'writer' }, { subject: 'emp-002', role: 'reader' }])
    const revoke = await json(`/v1/knowledge/spaces/${space.spaceId}/members`, {
      method: 'POST', token: admin, body: { subject: 'emp-002', role: null },
    })
    expect(revoke.status).toBe(204)
    const after = await json(`/v1/knowledge/spaces/${space.spaceId}/members`, { token: admin })
    expect((after.body!.data as { members: Array<{ subject: string }> }).members)
      .toEqual([{ subject: 'emp-001', role: 'writer' }])
  })

  it('治理矩阵：创建/成员管理/列表/成员名单逐权限组合（工具级 gate，空间角色不参与）', async () => {
    // ① 无 space:create 权限 → 403（governance 强制点①拒绝，不到领域层）
    const noCreate = jwt('t-dev', 'u-nc', ['knowledge:search', 'knowledge:ingest'])
    const r1 = await createSpace(noCreate, '越权空间')
    expect(r1.status).toBe(403)
    expect(r1.body!.error!.code).toBe('permission-denied')
    // 拒绝已审计（AUTH_DENIED，无后续终态）
    const denies = app.auditEvents().filter((e) => e.kind === 'AUTH_DENIED')
    expect(denies).toHaveLength(1)
    expect(denies[0]!.tool_name).toBe('boss_agent_create_knowledge_space')

    // ② 有 space:create 但无 space:admin → 能建空间，不能管成员（writer 无授权入口裁决面）
    const writerAdmin = jwt('t-dev', 'u-wa', ['knowledge:search', 'knowledge:space:create'])
    const created = await createSpace(writerAdmin, 'writer的自留地')
    expect(created.status).toBe(201)
    const spaceId = (created.body!.data as { spaceId: string }).spaceId
    const grant = await json(`/v1/knowledge/spaces/${spaceId}/members`, {
      method: 'POST', token: writerAdmin, body: { subject: 'emp-x', role: 'reader' },
    })
    expect(grant.status).toBe(403)
    expect(grant.body!.error!.code).toBe('permission-denied')
    // 名单读取 gate 在 search——该主体有 search，且是本空间成员（创建者）→ 可读
    const members = await json(`/v1/knowledge/spaces/${spaceId}/members`, { token: writerAdmin })
    expect(members.status).toBe(200)

    // ③ 无 search 权限 → 空间列表 403；成员名单 403（即使名单主体是创建者）
    const noSearch = jwt('t-dev', 'u-ns', ['knowledge:ingest', 'knowledge:space:create', 'knowledge:space:admin'])
    const created2 = await createSpace(noSearch, 'noSearch空间')
    expect(created2.status).toBe(201)
    const spaceId2 = (created2.body!.data as { spaceId: string }).spaceId
    const list = await json('/v1/knowledge/spaces', { token: noSearch })
    expect(list.status).toBe(403)
    const membersList = await json(`/v1/knowledge/spaces/${spaceId2}/members`, { token: noSearch })
    expect(membersList.status).toBe(403)

    // ④ 空间角色不参与授权判定（§2.2 接口要点 1）：reader 成员持 space:admin
    //    才能管人；只持 writer 角色（无 admin 权限）不能管人——②已覆盖反向。
    //    正向：emp-r2 是 reader，持 space:admin + search → 能改角色、能看名单。
    const admin = jwt()
    const another = await createSpace(admin, '双主体空间')
    const anotherId = (another.body!.data as { spaceId: string }).spaceId
    await json(`/v1/knowledge/spaces/${anotherId}/members`, { method: 'POST', token: admin, body: { subject: 'u-r2', role: 'reader' } })
    const r2 = jwt('t-dev', 'u-r2', ['knowledge:search', 'knowledge:space:admin'])
    const grant2 = await json(`/v1/knowledge/spaces/${anotherId}/members`, {
      method: 'POST', token: r2, body: { subject: 'u-r3', role: 'writer' },
    })
    expect(grant2.status).toBe(204) // reader 空间角色 + admin 工具权限 = 能管人（角色不参与判定）
  })

  it('列表按成员资格过滤：非成员建的空间互不可见（SQL 谓词强制，非 permission 面）', async () => {
    const alice = jwt('t-dev', 'u-alice', ['knowledge:search', 'knowledge:space:create', 'knowledge:space:admin'])
    const bob = jwt('t-dev', 'u-bob', ['knowledge:search', 'knowledge:space:create', 'knowledge:space:admin'])
    const s1 = await createSpace(alice, 'alice空间')
    const s2 = await createSpace(bob, 'bob空间')
    expect(s1.status).toBe(201)
    expect(s2.status).toBe(201)
    const aliceList = await json('/v1/knowledge/spaces', { token: alice })
    const ids = (aliceList.body!.data as { spaces: Array<{ spaceId: string; name: string }> }).spaces.map((s) => s.spaceId)
    expect(ids).toContain((s1.body!.data as { spaceId: string }).spaceId)
    expect(ids).not.toContain((s2.body!.data as { spaceId: string }).spaceId) // bob 的空间对 alice 不可见
    // bob 授权 alice 为 reader 后可见
    await json(`/v1/knowledge/spaces/${(s2.body!.data as { spaceId: string }).spaceId}/members`, {
      method: 'POST', token: bob, body: { subject: 'u-alice', role: 'reader' },
    })
    const aliceList2 = await json('/v1/knowledge/spaces', { token: alice })
    const ids2 = (aliceList2.body!.data as { spaces: Array<{ spaceId: string }> }).spaces.map((s) => s.spaceId)
    expect(ids2).toContain((s2.body!.data as { spaceId: string }).spaceId)
  })

  it('审计：space.created / space.member.changed 事务内落库，快照只含 ID/枚举锚点', async () => {
    const admin = jwt()
    const created = await createSpace(admin, '审计空间', '描述文本')
    const spaceId = (created.body!.data as { spaceId: string }).spaceId
    await json(`/v1/knowledge/spaces/${spaceId}/members`, { method: 'POST', token: admin, body: { subject: 'emp-9', role: 'writer' } })
    await json(`/v1/knowledge/spaces/${spaceId}/members`, { method: 'POST', token: admin, body: { subject: 'emp-9', role: null } })
    const events = app.auditEvents()
    const spaceCreated = events.filter((e) => e.tool_name === 'knowledge.space.created')
    expect(spaceCreated).toHaveLength(1)
    expect(spaceCreated[0]!.kind).toBe('TOOL_SUCCEEDED')
    expect(JSON.parse(spaceCreated[0]!.arguments_snapshot!)).toEqual({ spaceId, name: '审计空间' })
    const memberEvents = events.filter((e) => e.tool_name === 'knowledge.space.member.changed')
    expect(memberEvents).toHaveLength(2)
    expect(JSON.parse(memberEvents[0]!.arguments_snapshot!)).toEqual({ spaceId, targetSubject: 'emp-9', role: 'writer' })
    expect(JSON.parse(memberEvents[1]!.arguments_snapshot!)).toEqual({ spaceId, targetSubject: 'emp-9', role: 'removed' })
    // 敏感纪律：描述/主体操作面文本不入审计
    const serialized = JSON.stringify(events)
    expect(serialized).not.toContain('描述文本')
    // HTTP 治理三态：创建路径 AUTHORIZED + TOOL_SUCCEEDED（领域层事件另算）
    const httpCreated = events.filter((e) => e.tool_name === 'boss_agent_create_knowledge_space')
    expect(httpCreated.map((e) => e.kind)).toEqual(['AUTHORIZED', 'TOOL_SUCCEEDED'])
  })

  it('错误契约：非法 body/重名/不存在空间/非法角色 → 400/409/404', async () => {
    const admin = jwt()
    // 非法 JSON → 400
    const bad = await fetch(`${app.baseUrl}/v1/knowledge/spaces`, {
      method: 'POST', headers: { authorization: `Bearer ${admin}`, 'content-type': 'application/json' }, body: '{oops',
    })
    expect(bad.status).toBe(400)
    // 重名 → 409
    await createSpace(admin, '重名空间')
    const dup = await createSpace(admin, '重名空间')
    expect(dup.status).toBe(409)
    expect(dup.body!.error!.code).toBe('kb-space-name-conflict')
    // 空名 → 400
    const empty = await createSpace(admin, '')
    expect(empty.status).toBe(400)
    expect(empty.body!.error!.code).toBe('kb-query-invalid')
    // 不存在空间的成员操作 → 404（kb-space-not-found）
    const ghost = await json('/v1/knowledge/spaces/sp-ghost/members', { method: 'POST', token: admin, body: { subject: 'x', role: 'reader' } })
    expect(ghost.status).toBe(404)
    expect(ghost.body!.error!.code).toBe('kb-space-not-found')
    const ghostList = await json('/v1/knowledge/spaces/sp-ghost/members', { token: admin })
    expect(ghostList.status).toBe(404)
    // 非法角色 → 400
    const created = await createSpace(admin, '角色空间')
    const spaceId = (created.body!.data as { spaceId: string }).spaceId
    const badRole = await json(`/v1/knowledge/spaces/${spaceId}/members`, { method: 'POST', token: admin, body: { subject: 'x', role: 'owner' } })
    expect(badRole.status).toBe(400)
    expect(badRole.body!.error!.code).toBe('kb-query-invalid')
    // 非成员读名单 → 403（kb-space-forbidden，非 kb-not-found——空间存在但不许看名单）
    const outsider = jwt('t-dev', 'u-out', ['knowledge:search'])
    const denied = await json(`/v1/knowledge/spaces/${spaceId}/members`, { token: outsider })
    expect(denied.status).toBe(403)
    expect(denied.body!.error!.code).toBe('kb-space-forbidden')
  })

  it('删除空间（2026-11-22 卡片「删除空间」）：DELETE 204；无 space:admin 403；空间消失；审计 space.deleted 事务内落库', async () => {
    const admin = jwt()
    const created = await createSpace(admin, '可删空间')
    const spaceId = (created.body!.data as { spaceId: string }).spaceId
    // 无 space:admin → 403（governance 强制点①）
    const noAdmin = jwt('t-dev', 'u-noadmin', ['knowledge:search'])
    const denied = await json(`/v1/knowledge/spaces/${spaceId}`, { method: 'DELETE', token: noAdmin })
    expect(denied.status).toBe(403)
    expect(denied.body!.error!.code).toBe('permission-denied')
    // admin DELETE → 204；列表不再含该空间
    const del = await json(`/v1/knowledge/spaces/${spaceId}`, { method: 'DELETE', token: admin })
    expect(del.status).toBe(204)
    const list = await json('/v1/knowledge/spaces', { token: admin })
    expect((list.body!.data as { spaces: Array<{ spaceId: string }> }).spaces.map((s) => s.spaceId)).not.toContain(spaceId)
    // 再删 → 404（kb-space-not-found）
    const reDel = await json(`/v1/knowledge/spaces/${spaceId}`, { method: 'DELETE', token: admin })
    expect(reDel.status).toBe(404)
    // 领域审计：knowledge.space.deleted 事务内落库（快照只含 ID/名称/卸接数）
    const events = app.auditEvents().filter((e) => e.tool_name === 'knowledge.space.deleted')
    expect(events).toHaveLength(1)
    expect(events[0]!.kind).toBe('TOOL_SUCCEEDED')
    expect(JSON.parse(events[0]!.arguments_snapshot!)).toEqual({ spaceId, name: '可删空间', deletedDocuments: 0 })
    // HTTP 治理三态：boss_agent_delete_knowledge_space AUTHORIZED + TOOL_SUCCEEDED
    // （403 负向与 404 再删各自留 AUTH_DENIED / TOOL_FAILED，只按主体取 admin 成功链）
    const httpEvents = app.auditEvents().filter((e) => e.tool_name === 'boss_agent_delete_knowledge_space')
    const kindCount = (k: string): number => httpEvents.filter((e) => e.kind === k).length
    // emp-001：删除 204（AUTHORIZED+TOOL_SUCCEEDED）+ 再删 404（AUTHORIZED+TOOL_FAILED）；
    // u-noadmin：AUTH_DENIED ×1
    expect(httpEvents.map((e) => e.kind).sort()).toEqual(
      ['AUTH_DENIED', 'AUTHORIZED', 'AUTHORIZED', 'TOOL_FAILED', 'TOOL_SUCCEEDED'].sort(),
    )
    expect(kindCount('AUTHORIZED')).toBe(2)
    expect(kindCount('TOOL_SUCCEEDED')).toBe(1)
  })

  it('未装配 spaces 服务时空间路由不注册（404，与知识库未装配同语义）', async () => {
    // 重新起一个不带 spaces 的实例
    const dir = mkdtempSync(join(tmpdir(), 'kb-nospace-'))
    const storage = BossAgentStorage.open(join(dir, 'kb.db'))
    storage.runMigrations(loadMigrations(migrationsDir))
    const provider = new WorkbenchJwtIdentityProvider({
      issuer: 'boss-agent-workbench', audience: 'boss-agent-capability-api', keys: { k1: { alg: 'HS256', secret: SECRET } },
    })
    const registry = new CallerContextRegistry()
    const audit = new CapabilityAuditSink(storage)
    const knowledge = new KnowledgeService({ storage })
    initKnowledgeContextResolver(registry)
    const deps: CapabilityServerDeps = {
      provider,
      governance: new GovernanceService(),
      registry,
      resolverToken: Symbol('resolver') as CapabilityServerDeps['resolverToken'],
      inventory: {} as CapabilityServerDeps['inventory'],
      audit,
    }
    const server = createCapabilityServer(deps, {}, {
      knowledge: { service: knowledge, registry, governance: new GovernanceService(), audit, newCallId },
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    try {
      const res = await fetch(`${baseUrl}/v1/knowledge/spaces`, { method: 'GET', headers: { authorization: `Bearer ${jwt()}` } })
      expect(res.status).toBe(404)
      const res2 = await fetch(`${baseUrl}/v1/knowledge/spaces`, {
        method: 'POST', headers: { authorization: `Bearer ${jwt()}`, 'content-type': 'application/json' }, body: '{"name":"x"}',
      })
      expect(res2.status).toBe(404)
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
      storage.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

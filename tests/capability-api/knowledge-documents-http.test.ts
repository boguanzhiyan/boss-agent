/**
 * W4 阶段 2（提交 3）：HTTP documents 增量——列表（筛选）/分块定位/DELETE 扩展
 * （P2.3 files 孤儿行清理，sha256 引用计数防误删）。
 *
 * 可见性口径：列表/分块与 get/search 同一 SQL 谓词（space_id IS NULL OR 成员
 * 资格）——未授权空间的知识不出现在列表与分块（P1 验收第 3 条的列表侧对照面）。
 * P2.3 语义：文档行删除后 file_id 若无同租户其它文档引用 → 同事务删 file 行
 * （多文档共享同一 file 行时不可误删——引用计数判断）。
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
import { KnowledgeService, KnowledgeFilesService, SpaceService } from '@boss-agent/knowledge'
import { initKnowledgeContextResolver } from '@boss-agent/capability-api/lib/knowledge-routes.js'
import { GovernanceService } from '@boss-agent/governance'
import { CapabilityAuditSink, newCallId } from '@boss-agent/capability-api/lib/audit-sink.js'

const SECRET = 'dev-workbench-jwt-secret-0123456789abcdef'
const migrationsDir = fileURLToPath(new URL('../../storage/migrations/', import.meta.url))

function jwt(tenant = 't-dev', subject = 'emp-001', permissions: string[] = [
  'knowledge:search', 'knowledge:read', 'knowledge:ingest',
  'knowledge:space:create', 'knowledge:space:admin',
]): string {
  return signWorkbenchToken({
    alg: 'HS256', kid: 'k1', issuer: 'boss-agent-workbench', audience: 'boss-agent-capability-api',
    subject, tenant, clientId: 'workbench-backend', scopes: [], permissions, ttlSeconds: 300, secret: SECRET,
  })
}

describe('HTTP documents 增量（W4 阶段 2 提交 3）', () => {
  let app: {
    storage: BossAgentStorage
    baseUrl: string
    auditEvents: () => Array<{ kind: string; tool_name: string; message: string | null }>
    close: () => Promise<void>
  }
  // files 装配（异步路径启用）→ 上传走 ingestAsync（file_id 落库，P2.3 可测）
  let uploadFile: (token: string, content: string, title: string, spaceId?: string) => Promise<{ status: number; documentId?: string; jobId?: string }>

  beforeEach(async () => {
    const dir = mkdtempSync(join(tmpdir(), 'kb-docs-'))
    const storage = BossAgentStorage.open(join(dir, 'kb.db'))
    storage.runMigrations(loadMigrations(migrationsDir))
    const provider = new WorkbenchJwtIdentityProvider({
      issuer: 'boss-agent-workbench', audience: 'boss-agent-capability-api', keys: { k1: { alg: 'HS256', secret: SECRET } },
    })
    const registry = new CallerContextRegistry()
    const audit = new CapabilityAuditSink(storage)
    const auditHook = {
      spaceCreated: (i: { spaceId: string; tenant: string; name: string; subject: string }) => audit.knowledgeSpaceCreated(i),
      spaceMemberChanged: (i: { spaceId: string; tenant: string; subject: string; targetSubject: string; role: 'reader' | 'writer' | null }) => audit.knowledgeSpaceMemberChanged(i),
      searchDeniedSpace: (i: { tenant: string; subject: string; documentId: string; spaceId: string }) => audit.knowledgeSearchDeniedSpace(i),
      assetIngested: (i: { tenant: string; subject: string; documentId: string; version: number; jobId: string | null; reused: boolean }) => audit.knowledgeAssetIngested(i),
    }
    const knowledge = new KnowledgeService({ storage, audit: auditHook })
    const spaces = new SpaceService({ storage, audit: auditHook })
    const files = new KnowledgeFilesService({ storage, audit: auditHook })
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
      knowledge: { service: knowledge, spaces, files, registry, governance: new GovernanceService(), audit, newCallId },
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    app = {
      storage,
      baseUrl,
      auditEvents: () => storage.prepare('SELECT * FROM boss_agent_audit_events ORDER BY at, seq').all() as Array<{ kind: string; tool_name: string; message: string | null }>,
      close: async () => {
        await new Promise<void>((resolve) => server.close(() => resolve()))
        storage.close()
        rmSync(dir, { recursive: true, force: true })
      },
    }
    uploadFile = async (token, content, title, spaceId) => {
      const boundary = '----kbdocs'
      const fields = [
        `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="doc.md"\r\nContent-Type: text/markdown\r\n\r\n${content}\r\n`,
        `--${boundary}\r\nContent-Disposition: form-data; name="title"\r\n\r\n${title}\r\n`,
      ]
      if (spaceId) fields.push(`--${boundary}\r\nContent-Disposition: form-data; name="spaceId"\r\n\r\n${spaceId}\r\n`)
      fields.push(`--${boundary}--\r\n`)
      const res = await fetch(`${baseUrl}/v1/knowledge/documents`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': `multipart/form-data; boundary=${boundary}` },
        body: fields.join(''),
      })
      const body = res.status === 204 ? null : (JSON.parse(await res.text()) as { data?: { documentId?: string; jobId?: string }; error?: { code: string } })
      return { status: res.status, documentId: body?.data?.documentId, jobId: body?.data?.jobId }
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
    return { status: res.status, body: text ? (JSON.parse(text) as { data?: Record<string, unknown>; error?: { code: string } }) : null }
  }

  const createSpace = async (token: string, name: string) => {
    const res = await json('/v1/knowledge/spaces', { method: 'POST', token, body: { name } })
    return (res.body!.data as { spaceId: string }).spaceId
  }

  it('文档列表：全量/状态筛选/空间筛选/租户公共筛选；非成员空间筛选=空结果', async () => {
    const token = jwt()
    const spaceId = await createSpace(token, '文档列表空间')
    const up1 = await uploadFile(token, '空间文档A 内容 补货', '空间文档A', spaceId)
    const up2 = await uploadFile(token, '公共文档B 内容 补货', '公共文档B')
    expect(up1.status).toBe(202)
    expect(up2.status).toBe(202)

    // 全量：两条都在（异步路径 status=queued）
    const all = await json('/v1/knowledge/documents', { token })
    expect(all.status).toBe(200)
    const docs = (all.body!.data as { documents: Array<{ documentId: string; status: string; spaceId: string | null; title: string }> }).documents
    expect(docs.map((d) => d.documentId).sort()).toEqual([up1.documentId, up2.documentId].sort())
    const doc1 = docs.find((d) => d.documentId === up1.documentId)!
    expect(doc1.status).toBe('queued')
    expect(doc1.spaceId).toBe(spaceId)

    // status 筛选
    const queued = await json('/v1/knowledge/documents?status=queued', { token })
    expect((queued.body!.data as { documents: unknown[] }).documents).toHaveLength(2)
    const indexed = await json('/v1/knowledge/documents?status=indexed', { token })
    expect((indexed.body!.data as { documents: unknown[] }).documents).toHaveLength(0)

    // spaceId 筛选：只回空间文档
    const inSpace = await json(`/v1/knowledge/documents?spaceId=${spaceId}`, { token })
    const inSpaceDocs = (inSpace.body!.data as { documents: Array<{ documentId: string }> }).documents
    expect(inSpaceDocs.map((d) => d.documentId)).toEqual([up1.documentId])

    // public=1 筛选：只回 NULL 空间公共文档
    const pub = await json('/v1/knowledge/documents?public=1', { token })
    expect((pub.body!.data as { documents: Array<{ documentId: string }> }).documents.map((d) => d.documentId))
      .toEqual([up2.documentId])

    // 非成员查别的空间 = 空结果（不泄露存在性）
    const outsider = jwt('t-dev', 'u-out', ['knowledge:search', 'knowledge:space:create'])
    const ghostSpace = await createSpace(outsider, 'outsider空间')
    const hidden = await json(`/v1/knowledge/documents?spaceId=${ghostSpace}`, { token })
    expect((hidden.body!.data as { documents: unknown[] }).documents).toHaveLength(0)
  })

  it('分块定位：chunks 按序返回（seq/content/sectionPath/vectorized）；越权同形 404', async () => {
    const token = jwt()
    const up = await uploadFile(token, '# 标题\n\n当库存低于安全水位时应当提交补货申请单。', '分块文档')
    expect(up.status).toBe(202)
    const docId = up.documentId!
    // 异步路径尚未解析 → chunks 空数组（分块随 Worker 写入；空形态合法）
    const chunks = await json(`/v1/knowledge/documents/${docId}/chunks`, { token })
    expect(chunks.status).toBe(200)
    expect((chunks.body!.data as { documentId: string; chunks: unknown[] }).documentId).toBe(docId)
    expect(Array.isArray((chunks.body!.data as { chunks: unknown[] }).chunks)).toBe(true)

    // 同步铺一份带 chunks 的文档（未装配 files 的兼容装配=同步路径语义）——
    // 独立 it（见"分块形态"）：initKnowledgeContextResolver 是模块级单例，
    // 会在测试中重绑定解析令牌，不能与本 app 并存于同一 it。
    // 跨租户同形 404
    const other = jwt('t-other')
    const ghost = await json(`/v1/knowledge/documents/${docId}/chunks`, { token: other })
    expect(ghost.status).toBe(404)
    expect(ghost.body!.error!.code).toBe('kb-not-found')
    // 无 search 权限 → 治理 403
    const noSearch = jwt('t-dev', 'u-ns', ['knowledge:ingest'])
    const denied = await json(`/v1/knowledge/documents/${docId}/chunks`, { token: noSearch })
    expect(denied.status).toBe(403)
  })

  it('分块形态（同步路径兼容装配）：seq 连续/content/sectionPath/vectorized 字段', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'kb-docs-sync-'))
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
      provider, governance: new GovernanceService(), registry,
      resolverToken: Symbol('resolver') as CapabilityServerDeps['resolverToken'],
      inventory: {} as CapabilityServerDeps['inventory'], audit,
    }
    const server = createCapabilityServer(deps, {}, {
      knowledge: { service: knowledge, registry, governance: new GovernanceService(), audit, newCallId },
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const syncBase = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    try {
      const boundary = '----kbsync'
      const body = `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="doc.txt"\r\nContent-Type: text/plain\r\n\r\n${'# 安全水位\n\n库存低于安全水位时应当提交补货申请单。'.repeat(30)}\r\n--${boundary}\r\nContent-Disposition: form-data; name="title"\r\n\r\n同步分块文档\r\n--${boundary}--\r\n`
      const upSync = await fetch(`${syncBase}/v1/knowledge/documents`, {
        method: 'POST',
        headers: { authorization: `Bearer ${jwt()}`, 'content-type': `multipart/form-data; boundary=${boundary}` },
        body,
      })
      expect(upSync.status).toBe(201)
      const syncDocId = ((JSON.parse(await upSync.text()) as { data: { documentId: string } }).data).documentId
      const res = await fetch(`${syncBase}/v1/knowledge/documents/${syncDocId}/chunks`, { headers: { authorization: `Bearer ${jwt()}` } })
      expect(res.status).toBe(200)
      const chunkViews = (JSON.parse(await res.text()) as { data: { chunks: Array<{ seq: number; content: string; sectionPath: string | null; page: number | null; vectorized: boolean }> } }).data.chunks
      expect(chunkViews.length).toBeGreaterThan(0)
      expect(chunkViews[0]!.seq).toBe(0)
      expect(chunkViews[0]!.content).toContain('安全水位')
      expect(chunkViews[0]!.vectorized).toBe(false) // 未装配 embedding
      // seq 连续递增
      expect(chunkViews.map((c) => c.seq)).toEqual(chunkViews.map((_, i) => i))
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
      storage.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('P2.3 孤儿清理：共享 file 行的文档删除后 file 行保留；最后一个删除后 file 行清除', async () => {
    const token = jwt()
    // 两文档同内容 → sha256 去重共享同一 file 行（UNIQUE(tenant,sha256)）
    const up1 = await uploadFile(token, '共享原始内容的文档一号 补货流程', '共享文档A')
    const up2 = await uploadFile(token, '共享原始内容的文档一号 补货流程', '共享文档B')
    expect(up1.status).toBe(202)
    expect(up2.status).toBe(202)
    const fileRowsBefore = app.storage.prepare<{ c: number }>('SELECT count(*) c FROM boss_agent_knowledge_files').get()!.c
    expect(fileRowsBefore).toBe(1) // sha256 去重生效：两条文档共享一个 file 行
    const docRef = app.storage.prepare<{ c: number }>('SELECT count(*) c FROM boss_agent_knowledge_documents WHERE file_id IN (SELECT file_id FROM boss_agent_knowledge_files)').get()!.c
    expect(docRef).toBe(2)

    // 删第一个文档：file 行仍被第二个引用 → 保留
    const del1 = await json(`/v1/knowledge/documents/${up1.documentId}`, { method: 'DELETE', token })
    expect(del1.status).toBe(204)
    expect(app.storage.prepare<{ c: number }>('SELECT count(*) c FROM boss_agent_knowledge_files').get()!.c).toBe(1)

    // 删第二个文档：引用计数归零 → file 行同事务清除（孤儿清理）
    const del2 = await json(`/v1/knowledge/documents/${up2.documentId}`, { method: 'DELETE', token })
    expect(del2.status).toBe(204)
    expect(app.storage.prepare<{ c: number }>('SELECT count(*) c FROM boss_agent_knowledge_files').get()!.c).toBe(0)
    // jobs 经 ON DELETE CASCADE 随文档删除（零残留）
    expect(app.storage.prepare<{ c: number }>('SELECT count(*) c FROM boss_agent_knowledge_jobs').get()!.c).toBe(0)
  })

  it('P2.3 不误删：不同内容的两文档各自持有独立 file 行，删其一另一个仍在', async () => {
    const token = jwt()
    const upA = await uploadFile(token, '内容甲 报销流程说明', '独立文档A')
    const upB = await uploadFile(token, '内容乙 差旅管理制度', '独立文档B')
    expect(upA.status).toBe(202)
    expect(upB.status).toBe(202)
    expect(app.storage.prepare<{ c: number }>('SELECT count(*) c FROM boss_agent_knowledge_files').get()!.c).toBe(2)
    const del = await json(`/v1/knowledge/documents/${upA.documentId}`, { method: 'DELETE', token })
    expect(del.status).toBe(204)
    // B 的 file 行仍在（引用计数=1），且 B 文档可读
    expect(app.storage.prepare<{ c: number }>('SELECT count(*) c FROM boss_agent_knowledge_files').get()!.c).toBe(1)
    const meta = await json(`/v1/knowledge/documents/${upB.documentId}`, { token })
    expect(meta.status).toBe(200)
  })

  it('删除越权：非空间成员删除 → 403（kb-space-forbidden）；向量列随 chunks 级联清除', async () => {
    const owner = jwt('t-dev', 'emp-001')
    const member = jwt('t-dev', 'emp-002', ['knowledge:search', 'knowledge:ingest', 'knowledge:space:admin'])
    const spaceId = await createSpace(owner, '删除越权空间')
    const up = await uploadFile(owner, '空间内文档 删除越权验证', '越权验证文档', spaceId)
    expect(up.status).toBe(202)
    // emp-002 有 space:admin（工具权限）但不是该空间 writer → 删除被领域层拒
    const denied = await json(`/v1/knowledge/documents/${up.documentId}`, { method: 'DELETE', token: member })
    expect(denied.status).toBe(403)
    expect(denied.body!.error!.code).toBe('kb-space-forbidden')
    // owner（空间 writer）删除成功 → chunks（含 embedding 向量列）级联清除
    const del = await json(`/v1/knowledge/documents/${up.documentId}`, { method: 'DELETE', token: owner })
    expect(del.status).toBe(204)
    expect(app.storage.prepare<{ c: number }>('SELECT count(*) c FROM boss_agent_knowledge_chunks WHERE document_id=?').get(up.documentId!)!.c).toBe(0)
    expect(app.storage.prepare<{ c: number }>('SELECT count(*) c FROM boss_agent_knowledge_documents WHERE document_id=?').get(up.documentId!)!.c).toBe(0)
  })
})

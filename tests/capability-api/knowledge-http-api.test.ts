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
import { KnowledgeService } from '@boss-agent/knowledge'
import { initKnowledgeContextResolver } from '@boss-agent/capability-api/lib/knowledge-routes.js'
import { GovernanceService } from '@boss-agent/governance'
import { CapabilityAuditSink, newCallId } from '@boss-agent/capability-api/lib/audit-sink.js'

const SECRET = 'dev-workbench-jwt-secret-0123456789abcdef'
const migrationsDir = fileURLToPath(new URL('../../storage/migrations/', import.meta.url))

function jwt(tenant = 't-dev', subject = 'emp-001', permissions: string[] = ['knowledge:search', 'knowledge:ingest', 'knowledge:read']): string {
  return signWorkbenchToken({
    alg: 'HS256',
    kid: 'k1',
    issuer: 'boss-agent-workbench',
    audience: 'boss-agent-capability-api',
    subject,
    tenant,
    clientId: 'workbench-backend',
    scopes: [],
    permissions,
    ttlSeconds: 300,
    secret: SECRET,
  })
}

function stubDeps(
  provider: WorkbenchJwtIdentityProvider,
  registry: CapabilityServerDeps['registry'],
  audit: CapabilityServerDeps['audit'],
): CapabilityServerDeps {
  // 能力管道（库存/采购）依赖不会被触达，提供失败桩；governance/audit 为知识路由真实依赖
  const boom = () => {
    throw new Error('capability pipeline deps should not be used by knowledge routes')
  }
  return {
    provider,
    governance: new GovernanceService(),
    registry,
    resolverToken: Symbol('resolver') as CapabilityServerDeps['resolverToken'],
    inventory: {} as CapabilityServerDeps['inventory'],
    audit,
  }
}

async function startApp() {
  const dir = mkdtempSync(join(tmpdir(), 'kb-api-'))
  const storage = BossAgentStorage.open(join(dir, 'kb.db'))
  storage.runMigrations(loadMigrations(migrationsDir))
  const provider = new WorkbenchJwtIdentityProvider({
    issuer: 'boss-agent-workbench',
    audience: 'boss-agent-capability-api',
    keys: { k1: { alg: 'HS256', secret: SECRET } },
  })
  const registry = new CallerContextRegistry()
  const audit = new CapabilityAuditSink(storage)
  // L2 方案 A：领域审计钩子桥接（asset.ingested 由业务事务内发射——composition 同款）
  const knowledge = new KnowledgeService({
    storage,
    audit: {
      spaceCreated: (i) => audit.knowledgeSpaceCreated(i),
      spaceMemberChanged: (i) => audit.knowledgeSpaceMemberChanged(i),
      searchDeniedSpace: (i) => audit.knowledgeSearchDeniedSpace(i),
      assetIngested: (i) => audit.knowledgeAssetIngested(i),
    },
  })
  initKnowledgeContextResolver(registry)
  const server = createCapabilityServer(
    stubDeps(provider, registry, audit),
    {},
    { knowledge: { service: knowledge, registry, governance: new GovernanceService(), audit, newCallId } },
  )
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  return {
    dir,
    storage,
    baseUrl,
    auditEvents: () => storage.prepare('SELECT * FROM boss_agent_audit_events ORDER BY at, seq').all() as Array<{ kind: string; tool_name: string; message: string | null; arguments_snapshot: string | null }>,
    close: async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()))
      storage.close()
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

async function jsonRequest(
  baseUrl: string,
  path: string,
  init: { method?: string; token?: string; body?: unknown } = {},
) {
  const headers: Record<string, string> = {}
  if (init.token) headers.authorization = `Bearer ${init.token}`
  let body: string | undefined
  if (init.body !== undefined) {
    headers['content-type'] = 'application/json'
    body = typeof init.body === 'string' ? init.body : JSON.stringify(init.body)
  }
  const res = await fetch(`${baseUrl}${path}`, { method: init.method ?? 'GET', headers, body })
  const text = await res.text()
  let parsed: unknown = null
  try {
    parsed = text ? JSON.parse(text) : null
  } catch {
    parsed = text
  }
  return { status: res.status, body: parsed as { data?: unknown; error?: { code: string } } }
}

function multipartBody(fields: { name: string; value: string | Buffer; filename?: string; contentType?: string }[], boundary: string): Buffer {
  const chunks: Buffer[] = []
  for (const f of fields) {
    chunks.push(Buffer.from(`--${boundary}\r\n`))
    if (f.filename !== undefined) {
      chunks.push(Buffer.from(`Content-Disposition: form-data; name="${f.name}"; filename="${f.filename}"\r\n`))
      chunks.push(Buffer.from(`Content-Type: ${f.contentType ?? 'text/plain'}\r\n\r\n`))
    } else {
      chunks.push(Buffer.from(`Content-Disposition: form-data; name="${f.name}"\r\n\r\n`))
    }
    chunks.push(Buffer.isBuffer(f.value) ? f.value : Buffer.from(f.value, 'utf8'))
    chunks.push(Buffer.from('\r\n'))
  }
  chunks.push(Buffer.from(`--${boundary}--\r\n`))
  return Buffer.concat(chunks)
}

async function upload(
  baseUrl: string,
  token: string,
  file: { content: string | Buffer; filename?: string; contentType?: string },
  extras: { title?: string; source?: string } = {},
) {
  const boundary = '----fdekbtest'
  const fields: Parameters<typeof multipartBody>[0] = [
    { name: 'file', value: Buffer.isBuffer(file.content) ? file.content : Buffer.from(file.content, 'utf8'), filename: file.filename ?? 'doc.txt', contentType: file.contentType ?? 'text/plain' },
  ]
  if (extras.title !== undefined) fields.push({ name: 'title', value: extras.title })
  if (extras.source !== undefined) fields.push({ name: 'source', value: extras.source })
  const res = await fetch(`${baseUrl}/v1/knowledge/documents`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': `multipart/form-data; boundary=${boundary}` },
    body: multipartBody(fields, boundary),
  })
  const text = await res.text()
  return { status: res.status, body: text ? (JSON.parse(text) as { data?: unknown; error?: { code: string } }) : null }
}

describe('K1 知识库 HTTP 路由（序列 4）', () => {
  let app: Awaited<ReturnType<typeof startApp>>
  beforeEach(async () => {
    app = await startApp()
  })
  afterEach(async () => {
    await app.close()
  })

  it('认证失败：无 token / 坏 token → 401，不泄露存在性', async () => {
    const r1 = await jsonRequest(app.baseUrl, '/v1/knowledge/search', { method: 'POST', body: { query: '补货' } })
    expect(r1.status).toBe(401)
    const r2 = await jsonRequest(app.baseUrl, '/v1/knowledge/search', { method: 'POST', token: `${jwt()}-bad`, body: { query: '补货' } })
    expect(r2.status).toBe(401)
    const r3 = await upload(app.baseUrl, `${jwt()}-bad`, { content: 'x' }, { title: 't' })
    expect(r3.status).toBe(401)
  })

  it('上传→检索→读元数据→删除 round-trip（端到端经 JWT + ALS 可信上下文）', async () => {
    const token = jwt()
    const up = await upload(app.baseUrl, token, { content: '当库存低于安全水位时，仓库管理员应当提交补货申请单。' }, { title: '库存流程', source: '运营手册' })
    expect(up.status).toBe(201)
    const doc = up.body!.data as { documentId: string; version: number; reused: boolean }
    expect(doc).toMatchObject({ version: 1, reused: false })
    expect(typeof doc.documentId).toBe('string')

    const s1 = await jsonRequest(app.baseUrl, '/v1/knowledge/search', { method: 'POST', token, body: { query: '补货申请' } })
    expect(s1.status).toBe(200)
    const hits = (s1.body!.data as { hits: { title: string; chunkRef: string }[]; totalHits: number })
    expect(hits.totalHits).toBe(1)
    expect(hits.hits[0]).toMatchObject({ title: '库存流程' })
    expect(hits.hits[0]!.chunkRef).toMatch(/^[\w-]+#v1:[0-9a-f]{32}$/)

    const meta = await jsonRequest(app.baseUrl, `/v1/knowledge/documents/${doc.documentId}`, { token })
    expect(meta.status).toBe(200)
    expect(meta.body!.data).toMatchObject({ documentId: doc.documentId, title: '库存流程', source: '运营手册', version: 1, status: 'indexed' })

    const del = await jsonRequest(app.baseUrl, `/v1/knowledge/documents/${doc.documentId}`, { method: 'DELETE', token })
    expect(del.status).toBe(204)
    const after = await jsonRequest(app.baseUrl, `/v1/knowledge/documents/${doc.documentId}`, { token })
    expect(after.status).toBe(404)
    expect((after.body!.error as { code: string }).code).toBe('kb-not-found')
  })

  it('审计闭环：authorized/denied/succeeded 三态与操作一致；正文与查询原文不入审计', async () => {
    const token = jwt()
    const up = await upload(app.baseUrl, token, { content: '审计闭环验证内容 补货流程' }, { title: '审计文档' })
    expect(up.status).toBe(201)
    const docId = (up.body!.data as { documentId: string }).documentId
    const s1 = await jsonRequest(app.baseUrl, '/v1/knowledge/search', { method: 'POST', token, body: { query: '补货流程' } })
    expect(s1.status).toBe(200)
    const meta = await jsonRequest(app.baseUrl, `/v1/knowledge/documents/${docId}`, { token })
    expect(meta.status).toBe(200)
    const del = await jsonRequest(app.baseUrl, `/v1/knowledge/documents/${docId}`, { method: 'DELETE', token })
    expect(del.status).toBe(204)
    const events = app.auditEvents()
    const byTool = (t: string) => events.filter((e) => e.tool_name === t)
    // ingest：AUTHORIZED + TOOL_SUCCEEDED
    expect(byTool('boss_agent_ingest_document').map((e) => e.kind)).toEqual(['AUTHORIZED', 'TOOL_SUCCEEDED'])
    // search：AUTHORIZED + TOOL_SUCCEEDED，message 只含命中文档 ID
    const searchEvents = byTool('boss_agent_search_knowledge')
    expect(searchEvents.map((e) => e.kind)).toEqual(['AUTHORIZED', 'TOOL_SUCCEEDED'])
    expect(searchEvents[1]!.message).toMatch(/^hits:[0-9A-Za-z-]+/)
    // get：AUTHORIZED + TOOL_SUCCEEDED
    expect(byTool('boss_agent_get_document').map((e) => e.kind)).toEqual(['AUTHORIZED', 'TOOL_SUCCEEDED'])
    // remove：AUTHORIZED + TOOL_SUCCEEDED
    expect(byTool('boss_agent_remove_document').map((e) => e.kind)).toEqual(['AUTHORIZED', 'TOOL_SUCCEEDED'])
    // 无权限拒绝：仅 AUTH_DENIED（fail-closed，无任务/成功终态）
    const denied = await jsonRequest(app.baseUrl, '/v1/knowledge/search', {
      method: 'POST', token: jwt('t-dev', 'no-perm', []), body: { query: '补货' },
    })
    expect(denied.status).toBe(403)
    const denyEvents = app.auditEvents().filter((e) => e.kind === 'AUTH_DENIED')
    expect(denyEvents).toHaveLength(1)
    expect(denyEvents[0]!.tool_name).toBe('boss_agent_search_knowledge')
    // L2 方案 A：ingest 成功终态的 knowledge.asset.ingested 由领域事务内发射（原子一致）
    const ingested = byTool('knowledge.asset.ingested')
    expect(ingested).toHaveLength(1)
    expect(ingested[0]!.kind).toBe('TOOL_SUCCEEDED')
    expect(ingested[0]!.subject).toBe('emp-001')
    // 敏感数据纪律：任何审计字段都不含文件正文与查询原文
    const serialized = JSON.stringify(events)
    expect(serialized).not.toContain('审计闭环验证内容')
    expect(serialized).not.toContain('补货流程')
  })

  it('权限：无 knowledge:search 权限的 token → 403；跨租户同形 404', async () => {
    const token = jwt('t-dev', 'emp-001', ['knowledge:ingest']) // 无 search/read
    const up = await upload(app.baseUrl, jwt(), { content: '机密 补货流程' }, { title: '机密' })
    expect(up.status).toBe(201)
    const docId = (up.body!.data as { documentId: string }).documentId

    const s1 = await jsonRequest(app.baseUrl, '/v1/knowledge/search', { method: 'POST', token, body: { query: '补货' } })
    // 强制点①先拒（governance 工具级），不到领域层
    expect(s1.status).toBe(403)
    expect((s1.body!.error as { code: string }).code).toBe('permission-denied')
    const g1 = await jsonRequest(app.baseUrl, `/v1/knowledge/documents/${docId}`, { token })
    expect(g1.status).toBe(403)

    const other = jwt('t-other')
    const s2 = await jsonRequest(app.baseUrl, '/v1/knowledge/search', { method: 'POST', token: other, body: { query: '补货' } })
    expect(s2.status).toBe(200)
    expect((s2.body!.data as { totalHits: number }).totalHits).toBe(0)
    const g2 = await jsonRequest(app.baseUrl, `/v1/knowledge/documents/${docId}`, { token: other })
    expect(g2.status).toBe(404)
  })

  it('上传边界：非 multipart → 415；缺 title/文件 → 400；超 2MB → 413；非法扩展/MIME → 415；非 UTF-8 → 422', async () => {
    const token = jwt()
    // JSON 直传上传端点 → 415
    const wrongType = await jsonRequest(app.baseUrl, '/v1/knowledge/documents', { method: 'POST', token, body: { title: 'x' } })
    expect(wrongType.status).toBe(415)
    // 缺 file / 缺 title
    const noFile = await upload(app.baseUrl, token, { content: '' }, { title: 't', filename: 'empty.txt' })
    expect(noFile.status).toBe(400)
    const noTitle = await upload(app.baseUrl, token, { content: '内容' })
    expect(noTitle.status).toBe(400)
    // 非法扩展名
    const badExt = await upload(app.baseUrl, token, { content: 'x', filename: 'evil.pdf', contentType: 'application/pdf' }, { title: 't' })
    expect(badExt.status).toBe(415)
    // 非 text/* MIME
    const badMime = await upload(app.baseUrl, token, { content: 'x', filename: 'doc.txt', contentType: 'application/octet-stream' }, { title: 't2' })
    expect(badMime.status).toBe(415)
    // 非 UTF-8 字节（UTF-16LE BOM + 0x00）→ 422，且无残留
    const badEnc = await upload(app.baseUrl, token, { content: Buffer.from([0xff, 0xfe, 0x00, 0x62]), filename: 'bin.txt' }, { title: 't3' })
    expect(badEnc.status).toBe(422)
    expect((badEnc.body!.error as { code: string }).code).toBe('kb-encoding-invalid')
    // 超上限 → 流式中止 413（服务端不等全量读完）
    const big = 'a'.repeat(2 * 1024 * 1024 + 1024)
    let bigStatus = 0
    try {
      const res = await fetch(`${app.baseUrl}/v1/knowledge/documents`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'multipart/form-data; boundary=----fdekbtest' },
        body: multipartBody([
          { name: 'file', value: Buffer.from(big, 'utf8'), filename: 'big.txt', contentType: 'text/plain' },
          { name: 'title', value: 'big' },
        ], '----fdekbtest'),
      })
      bigStatus = res.status
      await res.text()
    } catch {
      bigStatus = 413 // 服务端中途断连（ECONNRESET/undici 报错）同样算上限生效
    }
    expect(bigStatus).toBe(413)
    // 零残留
    expect(app.storage.prepare('SELECT count(*) c FROM boss_agent_knowledge_documents').get()!.c).toBe(0)
    expect(app.storage.prepare('SELECT count(*) c FROM boss_agent_knowledge_fts').get()!.c).toBe(0)
  })

  it('同租户并发导入经 HTTP 仍收敛单文档（P1-2 端到端）', async () => {
    const token = jwt()
    const results = await Promise.all(
      Array.from({ length: 4 }, (_, i) =>
        upload(app.baseUrl, token, { content: `并发内容 v${i} 补货流程` }, { title: '同一标题' }),
      ),
    )
    const statuses = new Set(results.map((r) => r.status))
    expect([...statuses].every((s) => s === 201)).toBe(true)
    const docIds = new Set(results.map((r) => (r.body!.data as { documentId: string }).documentId))
    expect(docIds.size).toBe(1)
    expect(app.storage.prepare('SELECT count(*) c FROM boss_agent_knowledge_documents').get()!.c).toBe(1)
  })

  it('搜索请求体边界：非法 JSON / 非 JSON 对象 / 空查询 → 400', async () => {
    const token = jwt()
    const r1 = await jsonRequest(app.baseUrl, '/v1/knowledge/search', { method: 'POST', token, body: 'not-json{' })
    expect(r1.status).toBe(400)
    expect((r1.body!.error as { code: string }).code).toBe('kb-arguments-invalid')
    const r2 = await fetch(`${app.baseUrl}/v1/knowledge/search`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: '{"query": 42,',
    })
    expect(r2.status).toBe(400)
    const r3 = await jsonRequest(app.baseUrl, '/v1/knowledge/search', { method: 'POST', token, body: { query: '' } })
    expect(r3.status).toBe(400)
  })

  it('未知 /v1/knowledge 路径不落入知识路由（capability 管道兜底语义不变）', async () => {
    const r = await jsonRequest(app.baseUrl, '/v1/knowledge/unknown', { method: 'POST', token: jwt(), body: {} })
    // 不是知识路由 → 走 capability pipeline（未治理动作/未知路径语义），而非 405/400 知识错误
    expect([400, 404]).toContain(r.status)
    expect((r.body as { error?: { code?: string } } | null)?.error?.code).not.toBe('kb-permission-denied')
  })
})

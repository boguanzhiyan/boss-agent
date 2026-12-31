import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { BossAgentStorage } from '@boss-agent/storage'
import { loadMigrations } from '@boss-agent/storage/migrations'
import {
  KnowledgeService,
  KnowledgeServiceError,
  KnowledgeContextError,
  bindContextResolver,
  createKnowledgeContext,
  parseDocument,
  KnowledgeParseError,
  chunkText,
  tokenizeForIndex,
  tokenizeForQuery,
  type CallerContext,
  type CallerContextRegistry,
} from '@boss-agent/knowledge'

function openDb() {
  const dir = mkdtempSync(join(tmpdir(), 'kb-'))
  const storage = BossAgentStorage.open(join(dir, 'kb.db'))
  storage.runMigrations(loadMigrations(new URL('../../storage/migrations/', import.meta.url).pathname))
  return { dir, storage }
}

function fakeRegistry(perms: readonly string[], tenant = 't1'): CallerContextRegistry {
  const caller: CallerContext = {
    subject: 'u1',
    tenant,
    dataScopes: [],
    permissions: [...perms],
    source: 'development-config',
  }
  return { resolve: () => caller } as unknown as CallerContextRegistry
}

describe('K1 知识库领域服务', () => {
  let dir: string
  let storage: BossAgentStorage
  let service: KnowledgeService
  let ctxFull: ReturnType<typeof createKnowledgeContext>
  let ctxReadOnly: ReturnType<typeof createKnowledgeContext>
  let ctxNoPerm: ReturnType<typeof createKnowledgeContext>
  let ftsRowCount: () => number

  beforeEach(() => {
    ;({ dir, storage } = openDb())
    service = new KnowledgeService({ storage })
    ctxFull = createKnowledgeContext(bindContextResolver(fakeRegistry(['knowledge:search', 'knowledge:read', 'knowledge:ingest'])), null)
    ctxReadOnly = createKnowledgeContext(bindContextResolver(fakeRegistry(['knowledge:search'])), null)
    ctxNoPerm = createKnowledgeContext(bindContextResolver(fakeRegistry([])), null)
    ftsRowCount = () => storage.prepare('SELECT count(*) c FROM boss_agent_knowledge_fts').get()!.c
  })
  afterEach(() => {
    storage.close()
    rmSync(dir, { recursive: true, force: true })
  })

  const doc = (text: string) => {
    const parsed = parseDocument(Buffer.from(text, 'utf8'), '.txt')
    return { title: '测试文档', source: null, text: parsed.text, sha256: parsed.sha256, byteSize: text.length }
  }

  it('导入→检索 round-trip：中文/英文/编号，结果含来源四元组', () => {
    service.ingest(ctxFull, { ...doc('当库存低于安全水位时，仓库管理员应当提交补货申请单，由采购部门审核。'), title: '库存流程' })
    service.ingest(ctxFull, { ...doc('Purchase order PO-2026-1001 approved by plant HB01 manager.'), title: '采购记录' })
    const r1 = service.search(ctxFull, { query: '补货申请' })
    expect(r1.totalHits).toBe(1)
    expect(r1.hits[0]).toMatchObject({ title: '库存流程', version: 1 })
    expect(r1.hits[0]!.chunkRef).toMatch(/^[\w-]+#v1:[0-9a-f]{32}$/)
    const r2 = service.search(ctxFull, { query: '"PO-2026-1001"' })
    expect(r2.totalHits).toBe(1)
    expect(r2.hits[0]!.title).toBe('采购记录')
  })

  it('租户隔离：跨租户检索零命中（不泄漏存在性）', () => {
    service.ingest(ctxFull, { ...doc('机密内容 补货申请流程'), title: '机密' })
    const otherTenant = createKnowledgeContext(bindContextResolver(fakeRegistry(['knowledge:search', 'knowledge:read'], 't-other')), null)
    expect(service.search(otherTenant, { query: '补货申请' }).totalHits).toBe(0)
    // 跨租户 get/remove 同形 not-found
    const docId = storage.prepare('SELECT document_id FROM boss_agent_knowledge_documents').get()!.document_id
    expect(() => service.get(otherTenant, docId)).toThrow(KnowledgeServiceError)
    // 跨租户 remove：权限不足先拒（不泄漏存在性）；补一个跨租户+全权限 → 同形 not-found
    expect(() => service.remove(ctxReadOnly, docId)).toThrow(KnowledgeContextError)
    const otherFull = createKnowledgeContext(
      bindContextResolver(fakeRegistry(['knowledge:search', 'knowledge:ingest'], 't-other')),
      null,
    )
    expect(() => service.remove(otherFull, docId)).toThrow(/文档不存在/)
  })

  it('权限现判：无 knowledge:search/ingest 均 403 语义拒绝；非可信上下文拒绝', () => {
    service.ingest(ctxFull, doc('内容 补货'))
    expect(() => service.search(ctxNoPerm, { query: '补货' })).toThrow(KnowledgeContextError)
    expect(() => service.ingest(ctxReadOnly, { ...doc('x'), title: '另一篇' })).toThrow(KnowledgeContextError)
    expect(() => service.search({ tenant: 't1', subject: 'x', hasPermission: () => true } as never, { query: '补货' })).toThrow(
      KnowledgeContextError,
    )
  })

  it('P1-2 并发导入：同租户同标题并发 → 单文档、零孤儿 chunk、FTS 零残留', async () => {
    const results = await Promise.all(
      Array.from({ length: 5 }, (_, i) =>
        Promise.resolve().then(() =>
          service.ingest(ctxFull, { ...doc(`并发内容 v${i} 补货流程`), title: '同一标题' }),
        ),
      ),
    )
    const docs = storage.prepare('SELECT count(*) c FROM boss_agent_knowledge_documents').get()!.c
    expect(docs).toBe(1)
    const orphans = storage
      .prepare('SELECT count(*) c FROM boss_agent_knowledge_chunks WHERE document_id NOT IN (SELECT document_id FROM boss_agent_knowledge_documents)')
      .get()!.c
    expect(orphans).toBe(0)
    expect(ftsRowCount()).toBe(storage.prepare('SELECT count(*) c FROM boss_agent_knowledge_chunks').get()!.c)
    expect(new Set(results.map((r) => r.documentId)).size).toBe(1)
  })

  it('P1-1 FTS 一致性：替换/删除后直查虚表零命中；FTS 行数与 chunks 一致', () => {
    const first = service.ingest(ctxFull, { ...doc('旧版内容 补货申请单流程说明'), title: '流程' })
    expect(service.search(ctxFull, { query: '补货申请' }).totalHits).toBe(1)
    // 同标题不同内容 → version+1，旧内容零命中
    const second = service.ingest(ctxFull, { ...doc('新版内容 销售退货流程说明'), title: '流程' })
    expect(second).toMatchObject({ documentId: first.documentId, version: 2, reused: true })
    expect(service.search(ctxFull, { query: '补货申请' }).totalHits).toBe(0)
    expect(service.search(ctxFull, { query: '销售退货' }).totalHits).toBe(1)
    expect(ftsRowCount()).toBe(storage.prepare('SELECT count(*) c FROM boss_agent_knowledge_chunks').get()!.c)
    // 删除后：直查虚表（绕过服务层）零命中、零 chunk、零文档
    service.remove(ctxFull, first.documentId)
    expect(storage.prepare('SELECT count(*) c FROM boss_agent_knowledge_fts').get()!.c).toBe(0)
    expect(storage.prepare('SELECT count(*) c FROM boss_agent_knowledge_chunks').get()!.c).toBe(0)
    expect(() => service.get(ctxFull, first.documentId)).toThrow(KnowledgeServiceError)
    // 删除幂等：再删同形 not-found
    expect(() => service.remove(ctxFull, first.documentId)).toThrow(KnowledgeServiceError)
  })

  it('P1-3 上传边界：编码/空/超长/类型/畸形 HTML 的确定失败语义，零残留', () => {
    // 非 UTF-8
    expect(() => parseDocument(new Uint8Array([0xff, 0xfe, 0x00]), '.txt')).toThrow(KnowledgeParseError)
    // 空文档 / 纯标签 HTML
    expect(() => parseDocument(Buffer.from('  \n  ', 'utf8'), '.txt')).toThrow(KnowledgeParseError)
    expect(() => parseDocument(Buffer.from('<div><p></p></div>', 'utf8'), '.html')).toThrow(KnowledgeParseError)
    // 不支持的扩展名
    expect(() => parseDocument(Buffer.from('x', 'utf8'), '.pdf')).toThrow(KnowledgeParseError)
    // 畸形 HTML 容错：未闭合 script 内容整体丢弃
    const weird = parseDocument(Buffer.from('<p>正常内容<script>alert(1)<b> injected', 'utf8'), '.html')
    expect(weird.text).toContain('正常内容')
    expect(weird.text).not.toContain('alert')
    expect(weird.text).not.toContain('injected')
    // 解析失败零残留（以上全部 throw，未触发 ingest）
    expect(storage.prepare('SELECT count(*) c FROM boss_agent_knowledge_documents').get()!.c).toBe(0)
  })

  it('HTML 提取：剥标签、实体解码、script/style 丢弃、纯文本输出', () => {
    const r = parseDocument(
      Buffer.from('<h1>标题</h1><p>价格 &lt; 100 &amp; 合规</p><script>evil()</script><style>.x{}</style>', 'utf8'),
      '.html',
    )
    expect(r.text).toContain('标题')
    expect(r.text).toContain('价格 < 100 & 合规')
    expect(r.text).not.toContain('evil')
    expect(r.text).not.toContain('<h1>')
    expect(r.text).not.toContain('<p>')
  })

  it('重试幂等：同标题同 sha256 重导复用文档，chunkId 确定、零重复', () => {
    const first = service.ingest(ctxFull, doc('补货流程 需要审批后执行\n\n第二节 审批权限说明'))
    const chunksBefore = storage.prepare('SELECT chunk_id FROM boss_agent_knowledge_chunks ORDER BY seq').all()
    const again = service.ingest(ctxFull, doc('补货流程 需要审批后执行\n\n第二节 审批权限说明'))
    expect(again).toMatchObject({ documentId: first.documentId, version: 1, reused: true })
    const chunksAfter = storage.prepare('SELECT chunk_id FROM boss_agent_knowledge_chunks ORDER BY seq').all()
    expect(chunksAfter).toEqual(chunksBefore)
    expect(ftsRowCount()).toBe(chunksAfter.length)
  })

  it('分块：长文按段落合并、超硬顶强制切、相邻重叠；分词器中英混合', () => {
    const longText = Array.from({ length: 10 }, (_, i) => `第${i}段 ${'内容'.repeat(60)}`).join('\n\n')
    const chunks = chunkText(longText)
    expect(chunks.length).toBeGreaterThan(1)
    for (const c of chunks) expect(c.content.length).toBeLessThanOrEqual(2000)
    expect(tokenizeForIndex('采购 PO-2026-1001 审批')).toMatch(/采购\b|采购/)
    expect(tokenizeForQuery('PO-2026-1001')).toContain('"PO-2026-1001"')
  })

  it('查询边界：空查询/超长/纯空白 → kb-query-invalid；无命中返回空集', () => {
    service.ingest(ctxFull, doc('内容 补货'))
    expect(() => service.search(ctxFull, { query: '' })).toThrow(KnowledgeServiceError)
    expect(() => service.search(ctxFull, { query: 'x'.repeat(201) })).toThrow(KnowledgeServiceError)
    const none = service.search(ctxFull, { query: '完全不相关的词组' })
    expect(none.hits).toEqual([])
    expect(none.totalHits).toBe(0)
    expect(none.totalHitsTruncated).toBe(false) // 零命中不是截断
    // 分词后无有效词项（纯符号/标点）走早退分支：同样必须返回完整的 SearchResult 契约
    const symbols = service.search(ctxFull, { query: '！！！ ***' })
    expect(symbols.hits).toEqual([])
    expect(symbols.totalHits).toBe(0)
    expect(symbols.totalHitsTruncated).toBe(false)
  })
})

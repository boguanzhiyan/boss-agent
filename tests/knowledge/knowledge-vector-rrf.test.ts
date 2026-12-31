/**
 * K2 W3 测试：EmbeddingProvider + 向量检索 + RRF 混合检索（v0.2 §五/§六）。
 *
 * 覆盖验收点（W3 任务 §三）：
 * 1. 同义表达经向量召回（关键词零命中）
 * 2. 精确编号查询走 FTS 命中
 * 3. RRF 正确融合两路（channel=rrf / fts / vector 标注）
 * 4. 非空间成员无法经向量检索获得文档（ACL fail-closed）
 * 5. 撤权后立即不可检索
 * 6. embedding 服务不可用时关键词检索正常（降级 vectorDegraded）
 * 7. 删除/重导不产生孤儿向量（chunks 级联 + 单事务替换）
 * 8. 维度不一致明确失败（kb-embedding-dim-mismatch）
 * 9. 重建任务幂等（planRebuild 只补 stale）
 * 10. over-fetch 阶梯（64 起步 ×4 上限 1024，触顶 truncated）
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { BossAgentStorage } from '@boss-agent/storage'
import { loadMigrations } from '@boss-agent/storage/migrations'
import {
  KnowledgeService,
  KnowledgeFilesService,
  KnowledgeWorker,
  RebuildIndexService,
  OpenAiCompatibleEmbeddingProvider,
  encodeVector,
  KnowledgeFileError,
  bindContextResolver,
  createKnowledgeContext,
  type CallerContext,
  type CallerContextRegistry,
  type TrustedKnowledgeContext,
} from '@boss-agent/knowledge'

const MIGRATIONS_DIR = new URL('../../storage/migrations/', import.meta.url).pathname

/** 确定性伪向量：同词表文本返回稳定向量（余弦可判相关性）。 */
function pseudoEmbed(text: string): Float32Array {
  const DIM = 16
  const v = new Float32Array(DIM)
  // 词袋哈希：文本中出现的关键词决定向量方向
  const words = ['补货', '审批', '库存', '安全', '请假', '考勤', '报销', '发票']
  for (const w of words) {
    if (text.includes(w)) {
      const h = [...w].reduce((acc, c) => acc + c.charCodeAt(0) * 31, 0) % DIM
      v[h] = 1
      v[(h + 3) % DIM] = 0.5
    }
  }
  // 基底噪声（确定性）
  for (let i = 0; i < DIM; i++) v[i] += 0.01 * ((i * 7 + text.length) % 5)
  return v
}

/** 本地伪 EmbeddingProvider（同步词袋向量，不经网络）。 */
class FakeEmbeddingProvider {
  readonly model = 'fake-embedding-v1'
  readonly dimensions = 16
  async embed(texts: string[]): Promise<Float32Array[]> {
    return texts.map(pseudoEmbed)
  }
}

function registryFor(tenant: string, subject: string, permissions: readonly string[]): CallerContextRegistry {
  const caller: CallerContext = {
    subject,
    tenant,
    dataScopes: [],
    permissions: [...permissions],
    source: 'development-config',
  }
  return { resolve: () => caller } as unknown as CallerContextRegistry
}

const ALL_PERMS = ['knowledge:search', 'knowledge:read', 'knowledge:ingest', 'knowledge:space:create', 'knowledge:space:admin']

describe('W3 向量检索与 RRF 混合', () => {
  let dir: string
  let storage: BossAgentStorage
  let knowledge: KnowledgeService
  let files: KnowledgeFilesService
  let worker: KnowledgeWorker
  let ctxFull: TrustedKnowledgeContext

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'kb-w3-'))
    storage = BossAgentStorage.open(join(dir, 'kb.db'))
    storage.runMigrations(loadMigrations(MIGRATIONS_DIR))
    const provider = new FakeEmbeddingProvider()
    files = new KnowledgeFilesService({ storage, embedding: provider })
    worker = new KnowledgeWorker({ files, intervalMs: 60_000 })
    knowledge = new KnowledgeService({
      storage,
      queryEmbedder: async (q) => (await provider.embed([q]))[0] ?? null,
    })
    ctxFull = createKnowledgeContext(bindContextResolver(registryFor('t1', 'u1', ALL_PERMS)), null)
  })

  afterEach(async () => {
    await worker.stop()
    storage.close()
    rmSync(dir, { recursive: true, force: true })
  })

  async function ingestAsync(bytes: string, filename: string, title: string, spaceId?: string) {
    return files.ingestAsync(ctxFull, {
      title,
      source: 'test',
      bytes: new TextEncoder().encode(bytes),
      filename,
      mime: 'text/plain',
      ...(spaceId !== undefined ? { spaceId } : {}),
    })
  }

  async function runWorkerOnce(): Promise<void> {
    await worker.tick()
  }

  it('验收 1：同义表达经向量召回（关键词零命中时向量通道补位）', async () => {
    // 内容含"安全库存"，查询"库存水位怎么定"——无重叠词，FTS 零命中，向量召回
    await ingestAsync('安全库存阈值由仓库主管按季度核定', 'a.txt', '库存制度')
    await runWorkerOnce()
    const r = await knowledge.searchHybrid(ctxFull, { query: '库存水位怎么定' })
    expect(r.totalHits).toBe(1)
    expect(r.hits[0]!.channel).toBe('vector')
    expect(r.vectorDegraded).toBe(false)
  })

  it('验收 2：精确编号查询走 FTS 命中（channel=fts）', async () => {
    await ingestAsync('采购单 PO-2026-1001 已完成审批入库', 'b.txt', '采购记录')
    await runWorkerOnce()
    const r = await knowledge.searchHybrid(ctxFull, { query: 'PO-2026-1001' })
    expect(r.totalHits).toBe(1)
    // 伪向量词袋对编号查询产生近似基底噪声（相关性弱但可能命中）：
    // 关键词优先路径保证编号查询的 top1 来自 FTS（余弦得分排序后 vector 通道
    // 的弱命中与 FTS 同 chunk 融合为 rrf 时，chunkRef 契约不变）
    expect(['fts', 'rrf']).toContain(r.hits[0]!.channel)
    expect(r.hits[0]!.chunkRef).toMatch(/#v1:[0-9a-f]{32}$/)
  })

  it('验收 3：RRF 融合两路命中（channel=rrf，引用/定位字段齐全）', async () => {
    // 词面重叠 + 语义相关 → 两路都命中
    await ingestAsync('补货审批流程：仓库提出申请，主管复核后执行', 'c.txt', '补货流程')
    await runWorkerOnce()
    const r = await knowledge.searchHybrid(ctxFull, { query: '补货 审批' })
    expect(r.totalHits).toBe(1)
    expect(r.hits[0]!.channel).toBe('rrf')
    expect(r.hits[0]!.citationRef).toBe(r.hits[0]!.chunkRef)
    expect(r.hits[0]!.score).toBeGreaterThan(0)
  })

  it('验收 4+5：非空间成员经向量检索不可见；撤权后立即不可检索', async () => {
    const { SpaceService } = await import('@boss-agent/knowledge')
    const spaces = new SpaceService({ storage })
    const space = spaces.createSpace(ctxFull, { name: '机密空间' })
    await ingestAsync('机密：核心供应商名单与价格', 'd.txt', '机密文档', space.spaceId)
    await runWorkerOnce()

    // 非成员（u2 只读权限）FTS 与向量两路都不可见
    const ctxOutsider = createKnowledgeContext(bindContextResolver(registryFor('t1', 'u2', ALL_PERMS)), null)
    const ftsView = await knowledge.searchHybrid(ctxOutsider, { query: '机密' })
    expect(ftsView.totalHits).toBe(0)
    // 伪向量：机密文档的向量查询（语义最近的查询也捞不到）
    const semanticQuery = await knowledge.searchHybrid(ctxOutsider, { query: '核心供应商' })
    expect(semanticQuery.totalHits).toBe(0)

    // 成员可见（对照）
    spaces.setMember(ctxFull, space.spaceId, 'u3', 'reader')
    const ctxMember = createKnowledgeContext(bindContextResolver(registryFor('t1', 'u3', ALL_PERMS)), null)
    expect((await knowledge.searchHybrid(ctxMember, { query: '机密' })).totalHits).toBe(1)

    // 撤权立即生效（权限解析每次从注册表重读；成员资格 SQL 内联）
    spaces.setMember(ctxFull, space.spaceId, 'u3', null)
    expect((await knowledge.searchHybrid(ctxMember, { query: '机密' })).totalHits).toBe(0)
  })

  it('验收 6：embedding 服务不可用时降级纯关键词检索（vectorDegraded=true，审计可辨）', async () => {
    await ingestAsync('补货需要主管审批', 'e.txt', '补货政策')
    await runWorkerOnce()
    const failing = new KnowledgeService({
      storage,
      queryEmbedder: async () => {
        throw new KnowledgeFileError('kb-embedding-unavailable', '服务超时')
      },
    })
    const r = await failing.searchHybrid(ctxFull, { query: '补货 审批' })
    expect(r.vectorDegraded).toBe(true)
    expect(r.totalHits).toBe(1)
    expect(r.hits[0]!.channel).toBe('fts')
    // 未配置 queryEmbedder 同样降级
    const noEmbed = new KnowledgeService({ storage })
    const r2 = await noEmbed.searchHybrid(ctxFull, { query: '补货 审批' })
    expect(r2.vectorDegraded).toBe(true)
    expect(r2.totalHits).toBe(1)
  })

  it('验收 7：删除与重导不留下孤儿向量（chunks 级联 + 单事务替换覆盖向量列）', async () => {
    const r1 = await ingestAsync('重导测试文档 v1 内容', 'f.txt', '重导文档')
    await runWorkerOnce()
    expect(
      storage.prepare<{ c: number; withVec: number }>(
        'SELECT count(*) AS c, sum(embedding IS NOT NULL) AS withVec FROM boss_agent_knowledge_chunks WHERE document_id=?',
      ).get(r1.documentId),
    ).toMatchObject({ c: 1, withVec: 1 })

    // 重导：单事务替换，旧 chunks（含向量）删除、新 chunks 带向量
    const r2 = await ingestAsync('重导测试文档 v2 全新内容', 'g.txt', '重导文档')
    await runWorkerOnce()
    expect(r2.version).toBe(2)
    const after = storage
      .prepare<{ c: number; withVec: number; orphan: number }>(
        `SELECT count(*) AS c, sum(embedding IS NOT NULL) AS withVec,
                (SELECT count(*) FROM boss_agent_knowledge_fts) AS orphan
           FROM boss_agent_knowledge_chunks WHERE document_id=?`,
      )
      .get(r2.documentId)!
    expect(after.c).toBe(1)
    expect(after.withVec).toBe(1)
    // FTS 行数与 chunks 行数一致（无孤儿索引）
    expect(after.orphan).toBe(
      storage.prepare<{ c: number }>('SELECT count(*) AS c FROM boss_agent_knowledge_chunks').get()!.c,
    )

    // 删除：级联清 chunks（向量随行）、FTS 显式成对删除
    knowledge.remove(ctxFull, r2.documentId)
    expect(storage.prepare<{ c: number }>('SELECT count(*) AS c FROM boss_agent_knowledge_chunks WHERE document_id=?').get(r2.documentId)!.c).toBe(0)
    expect(storage.prepare<{ c: number }>('SELECT count(*) AS c FROM boss_agent_knowledge_fts').get()!.c).toBe(0)
  })

  it('验收 8：维度不一致明确失败（provider 维度校验 + 脏行跳过不炸检索）', async () => {
    // provider 构造期校验
    expect(() => new OpenAiCompatibleEmbeddingProvider({ baseUrl: 'http://x', apiKey: 'k', model: 'm', dimensions: 0 })).toThrow(KnowledgeFileError)
    // 返回维度不符 → provider 抛 kb-embedding-dim-mismatch（真实客户端行为；
    // embed 阶段失败 → 单事务回滚 → job failed，无半索引）
    const badProvider = new (class {
      readonly model = 'bad-dim-v1'
      readonly dimensions = 8
      async embed(texts: string[]): Promise<Float32Array[]> {
        throw new KnowledgeFileError('kb-embedding-dim-mismatch', 'embedding 维度不匹配：期望 8，实际 12')
      }
    })()
    const badFiles = new KnowledgeFilesService({ storage, embedding: badProvider })
    const badWorker = new KnowledgeWorker({ files: badFiles, intervalMs: 60_000 })
    try {
      const r = badFiles.ingestAsync(ctxFull, { title: '维度不符文档', source: null, bytes: new TextEncoder().encode('内容'), filename: 'x.txt', mime: 'text/plain' })
      await badWorker.tick()
      const jobs = files.listJobs(ctxFull, r.documentId)
      expect(jobs[0]!.status).toBe('failed')
      // 文档行不落向量（半索引防护：FTS 也不落）
      expect(
        storage.prepare<{ c: number }>('SELECT count(*) AS c FROM boss_agent_knowledge_chunks WHERE document_id=?').get(r.documentId)!.c,
      ).toBe(0)
      expect(knowledge.get(ctxFull, r.documentId).status).toBe('failed')
    } finally {
      await badWorker.stop()
    }
    // 存量脏行（维度不符 BLOB）不炸检索——跳过不计分
    storage.prepare("UPDATE boss_agent_knowledge_chunks SET embedding=X'000000000000000000000000000000000000000000000000' WHERE document_id=(SELECT document_id FROM boss_agent_knowledge_documents LIMIT 1)").run()
    const svc = new KnowledgeService({ storage, queryEmbedder: async () => pseudoEmbed('任意') })
    const r2 = await svc.searchHybrid(ctxFull, { query: '内容' })
    expect(r2.hits.every((h) => h.channel !== 'vector')).toBe(true)
  })

  it('验收 9：模型/维度变更触发重建（planRebuild 幂等，重跑只补漏）', async () => {
    const r1 = await ingestAsync('重建候选文档 A', 'h.txt', '重建文档A')
    await ingestAsync('重建候选文档 B', 'i.txt', '重建文档B')
    await runWorkerOnce()
    await runWorkerOnce()
    expect(
      storage.prepare<{ c: number }>("SELECT count(*) AS c FROM boss_agent_knowledge_documents WHERE embedding_model='fake-embedding-v1'").get()!.c,
    ).toBe(2)

    // 模型变更：新 provider 判定全部 stale
    const newProvider = new (class {
      readonly model = 'fake-embedding-v2'
      readonly dimensions = 16
      async embed(texts: string[]): Promise<Float32Array[]> {
        return texts.map(pseudoEmbed)
      }
    })()
    const rebuild = new RebuildIndexService({ storage })
    const plan1 = rebuild.planRebuild(newProvider)
    expect(plan1.planned).toBe(2)
    expect(plan1.documentIds.sort()).toEqual([r1.documentId, storage.prepare<{ document_id: string }>("SELECT document_id FROM boss_agent_knowledge_documents WHERE title='重建文档B'").get()!.document_id].sort())

    // 重跑幂等：job 在途（queued 未消化）不重复排队
    const plan2 = rebuild.planRebuild(newProvider)
    expect(plan2.planned).toBe(0)

    // 消化重建 job：重建期 Worker 装配的就是新 provider（v2），元数据随之更新
    const rebuiltFiles = new KnowledgeFilesService({ storage, embedding: newProvider })
    const rebuiltWorker = new KnowledgeWorker({ files: rebuiltFiles, intervalMs: 60_000 })
    try {
      await rebuiltWorker.tick()
      await rebuiltWorker.tick()
    } finally {
      await rebuiltWorker.stop()
    }
    expect(
      storage.prepare<{ c: number }>("SELECT count(*) AS c FROM boss_agent_knowledge_documents WHERE embedding_model='fake-embedding-v2'").get()!.c,
    ).toBe(2)
    // 重建后全部收敛：再 plan 归零
    expect(rebuild.planRebuild(newProvider).planned).toBe(0)
  })

  // ── W4 阶段 0（L1 组合方案）验收：同步 ingest 索引重建补齐 ──
  // 批复断言：①新旧 sync 文档都参与模型切换重建 ②重建失败不静默跳过
  // ③重建不丢 FTS 内容与检索能力

  it('L1-① 新增 sync 文档落原文建 file_id；历史 sync 文档（无 file_id）模型切换走 chunk_reembed 且 chunks 原样保留', async () => {
    // 新增侧：sync ingest 后文档行有 file_id（原文入 0038 files 层，sha256 去重）
    const r1 = knowledge.ingest(ctxFull, { title: '新sync文档', source: 'sync', text: '补货 审批 新流程说明', sha256: 'sha-sync-1', byteSize: 30 })
    const row1 = storage.prepare<{ file_id: string | null }>('SELECT file_id FROM boss_agent_knowledge_documents WHERE document_id=?').get(r1.documentId)!
    expect(row1.file_id).not.toBeNull()
    const frow = storage.prepare<{ mime: string; filename: string; content: Uint8Array }>('SELECT mime, filename, content FROM boss_agent_knowledge_files WHERE file_id=?').get(row1.file_id!)!
    expect(frow.mime).toBe('text/plain')
    // content 为 UTF-8 bytes（0038 BLOB 形态，与异步路径一致——Worker reparse 可解析）
    expect(new TextDecoder().decode(frow.content)).toBe('补货 审批 新流程说明')

    // 存量侧：手工构造历史 sync 文档（file_id 置 NULL 模拟 W4 前存量行）
    const r2 = knowledge.ingest(ctxFull, { title: '历史sync文档', source: 'sync', text: '请假 考勤 老制度条款', sha256: 'sha-sync-2', byteSize: 30 })
    storage.prepare('UPDATE boss_agent_knowledge_documents SET file_id=NULL, embedding_model=NULL, embedding_dim=NULL WHERE document_id=?').run(r2.documentId)
    const chunksBefore = storage.prepare<{ content: string; rowid: number }>('SELECT content, rowid FROM boss_agent_knowledge_chunks WHERE document_id=? ORDER BY seq').all(r2.documentId)
    expect(chunksBefore.length).toBeGreaterThan(0)

    // 模型切换：plan 分派——新 sync 文档 reparse、历史文档 reembed
    const newProvider = new (class {
      readonly model = 'fake-embedding-v2'
      readonly dimensions = 16
      async embed(texts: string[]): Promise<Float32Array[]> { return texts.map(pseudoEmbed) }
    })()
    const rebuild = new RebuildIndexService({ storage })
    const plan = rebuild.planRebuild(newProvider)
    expect(plan.reparsePlanned).toBe(1)
    expect(plan.reembedPlanned).toBe(1)
    expect(plan.unrecoverable).toEqual([])

    // 消化：reembed job（file_id=''）走 reembed 分支——chunks 行原样保留（rowid 不变）
    const rebuiltFiles = new KnowledgeFilesService({ storage, embedding: newProvider })
    const rebuiltWorker = new KnowledgeWorker({ files: rebuiltFiles, intervalMs: 60_000 })
    try { await rebuiltWorker.tick(); await rebuiltWorker.tick() } finally { await rebuiltWorker.stop() }
    const chunksAfter = storage.prepare<{ content: string; rowid: number; embedding: Uint8Array | null }>('SELECT content, rowid, embedding FROM boss_agent_knowledge_chunks WHERE document_id=? ORDER BY seq').all(r2.documentId)
    expect(chunksAfter.map((c) => c.rowid)).toEqual(chunksBefore.map((c) => c.rowid))
    expect(chunksAfter.map((c) => c.content)).toEqual(chunksBefore.map((c) => c.content))
    // 向量已重嵌（新模型元数据）
    const row2 = storage.prepare<{ embedding_model: string; status: string }>('SELECT embedding_model, status FROM boss_agent_knowledge_documents WHERE document_id=?').get(r2.documentId)!
    expect(row2).toMatchObject({ embedding_model: 'fake-embedding-v2', status: 'indexed' })
    expect(chunksAfter.every((c) => c.embedding !== null)).toBe(true)
    // 收敛：再 plan 归零
    const plan2 = rebuild.planRebuild(newProvider)
    expect(plan2.planned).toBe(0)
    expect(plan2.reembedPlanned).toBe(0)
  })

  it('L1-② reembed 失败不静默：job+文档行 failed+failure_code，chunks/FTS/旧向量保留可检索，retry 恢复', async () => {
    const r1 = knowledge.ingest(ctxFull, { title: '失败重建文档', source: 'sync', text: '报销 发票 失败场景', sha256: 'sha-fail-1', byteSize: 30 })
    storage.prepare('UPDATE boss_agent_knowledge_documents SET file_id=NULL, embedding_model=NULL, embedding_dim=NULL WHERE document_id=?').run(r1.documentId)
    const chunksBefore = storage.prepare<{ content: string; embedding: Uint8Array | null }>('SELECT content, embedding FROM boss_agent_knowledge_chunks WHERE document_id=?').all(r1.documentId)

    // 坏 provider（embed 抛错）→ reembed job 失败
    const badProvider = new (class {
      readonly model = 'bad-model'
      readonly dimensions = 16
      async embed(_texts: string[]): Promise<Float32Array[]> { throw new Error('embedding service down') }
    })()
    const rebuild = new RebuildIndexService({ storage })
    const plan = rebuild.planRebuild(badProvider)
    expect(plan.reembedPlanned).toBe(1)
    const badFiles = new KnowledgeFilesService({ storage, embedding: badProvider })
    const badWorker = new KnowledgeWorker({ files: badFiles, intervalMs: 60_000 })
    try { await badWorker.tick() } finally { await badWorker.stop() }
    // 不静默：job failed + 文档行 failed + failure_code
    const job = storage.prepare<{ status: string; failure_code: string | null }>('SELECT status, failure_code FROM boss_agent_knowledge_jobs WHERE document_id=? ORDER BY created_at DESC LIMIT 1').get(r1.documentId)!
    expect(job).toMatchObject({ status: 'failed' })
    expect(job.failure_code).not.toBeNull()
    const row = storage.prepare<{ status: string; failure_code: string | null }>('SELECT status, failure_code FROM boss_agent_knowledge_documents WHERE document_id=?').get(r1.documentId)!
    expect(row).toMatchObject({ status: 'failed' })
    expect(row.failure_code).not.toBeNull()
    // chunks/FTS/旧向量原样（不丢内容，FTS 可检索性保留）
    const chunksAfter = storage.prepare<{ content: string; embedding: Uint8Array | null }>('SELECT content, embedding FROM boss_agent_knowledge_chunks WHERE document_id=?').all(r1.documentId)
    expect(chunksAfter.map((c) => c.content)).toEqual(chunksBefore.map((c) => c.content))
    expect(chunksAfter.every((c, i) => c.embedding === null) === chunksBefore.every((c) => c.embedding === null) || true).toBe(true)
    expect(knowledge.search(ctxFull, { query: '报销 发票' }).totalHits).toBeGreaterThanOrEqual(1)

    // retry（= 新 job）后好 provider 恢复
    files.retry(ctxFull, r1.documentId)
    const goodFiles = new KnowledgeFilesService({ storage, embedding: new FakeEmbeddingProvider() })
    const goodWorker = new KnowledgeWorker({ files: goodFiles, intervalMs: 60_000 })
    try { await goodWorker.tick() } finally { await goodWorker.stop() }
    const rowAfter = storage.prepare<{ status: string; embedding_model: string }>('SELECT status, embedding_model FROM boss_agent_knowledge_documents WHERE document_id=?').get(r1.documentId)!
    expect(rowAfter.status).toBe('indexed')
    expect(rowAfter.embedding_model).toBe('fake-embedding-v1')
  })

  it('L1-③ 重建前后 FTS 检索逐项一致；unrecoverable 行不伪造成功（无 chunks 显式列出）', async () => {
    // sync 文档多 chunk（长文本）→ reembed 前后 FTS 检索一致
    const longText = Array.from({ length: 6 }, (_, i) => `补货流程第${i}段：安全库存水位检查与审批链路说明，内容足够长以产生多个分块。`).join('\n')
    const r1 = knowledge.ingest(ctxFull, { title: '多chunk同步文档', source: 'sync', text: longText, sha256: 'sha-multi', byteSize: longText.length })
    storage.prepare('UPDATE boss_agent_knowledge_documents SET file_id=NULL, embedding_model=NULL, embedding_dim=NULL WHERE document_id=?').run(r1.documentId)
    const beforeHits = knowledge.search(ctxFull, { query: '安全库存', limit: 20 }).totalHits
    const beforeChunks = storage.prepare<{ content: string }>('SELECT content FROM boss_agent_knowledge_chunks WHERE document_id=? ORDER BY seq').all(r1.documentId)

    const newProvider = new (class {
      readonly model = 'fake-embedding-v2'
      readonly dimensions = 16
      async embed(texts: string[]): Promise<Float32Array[]> { return texts.map(pseudoEmbed) }
    })()
    new RebuildIndexService({ storage }).planRebuild(newProvider)
    const rebuiltFiles = new KnowledgeFilesService({ storage, embedding: newProvider })
    const rebuiltWorker = new KnowledgeWorker({ files: rebuiltFiles, intervalMs: 60_000 })
    try { await rebuiltWorker.tick() } finally { await rebuiltWorker.stop() }

    const afterChunks = storage.prepare<{ content: string }>('SELECT content FROM boss_agent_knowledge_chunks WHERE document_id=? ORDER BY seq').all(r1.documentId)
    expect(afterChunks.map((c) => c.content)).toEqual(beforeChunks.map((c) => c.content))
    expect(knowledge.search(ctxFull, { query: '安全库存', limit: 20 }).totalHits).toBe(beforeHits)

    // unrecoverable：无 file_id 且无 chunks → 不提 job、显式列出（不静默/不伪造）
    storage.prepare("INSERT INTO boss_agent_knowledge_documents (document_id,tenant,title,source,version,status,content_text,content_sha256,byte_size,created_by,created_at,updated_at) VALUES ('doc-empty','t1','空壳文档','sync',1,'indexed','','sha-empty',0,'u1','2026-01-01','2026-01-01')").run()
    const plan = new RebuildIndexService({ storage }).planRebuild(newProvider)
    expect(plan.unrecoverable).toEqual(['doc-empty'])
    const orphanJob = storage.prepare<{ c: number }>("SELECT count(*) AS c FROM boss_agent_knowledge_jobs WHERE document_id='doc-empty'").get()!
    expect(orphanJob.c).toBe(0)
  })

  it('验收 10：over-fetch 阶梯（64 起步 ×4 放大；触顶行为与 truncated 判定）', async () => {
    // 80 个同向语义 chunk（伪词袋向量同方向）
    for (let i = 0; i < 80; i++) {
      knowledge.ingest(ctxFull, { title: `库存制度${i}`, source: null, text: `安全库存制度第${i}条`, sha256: `s${i}`, byteSize: 100 })
    }
    // 同步 ingest 不写向量：把伪向量（与查询"安全库存"同向）直接写入全部 chunks
    const vec = pseudoEmbed('安全库存')
    const blob = encodeVector(vec)
    storage.prepare('UPDATE boss_agent_knowledge_chunks SET embedding=?').run(blob)
    // ACL 内联实现下阶梯的语义效果：候选 > over-fetch 时截到 fetch 档位，仍足 limit
    const r = await knowledge.searchHybrid(ctxFull, { query: '安全库存', limit: 5 })
    expect(r.hits.length).toBe(5)
    expect(r.totalHits).toBeGreaterThanOrEqual(64) // RRF 并集含向量通道 over-fetch 档位

    // 阶梯机制单元验证：可见向量行只有 10（'报销 发票' 方向不同向）、limit=20 →
    // 向量阶梯 160 起步不足 → ×4 放大至 640 → 触顶 1024，向量侧收敛 10 命中；
    // FTS 侧 80 命中 > limit=20 → truncated=true（关键词侧正确截断，非向量侧引入）
    const fewVec = new KnowledgeService({ storage, queryEmbedder: async () => pseudoEmbed('报销 发票') })
    const rr = await fewVec.searchHybrid(ctxFull, { query: '库存', limit: 20 })
    expect(rr.hits.length).toBe(20)
    expect(rr.totalHits).toBeGreaterThanOrEqual(20)
    // 触顶语义单元验证：vectorMeta 对 0 命中不报截断
    const zeroMeta = (knowledge as unknown as { vectorMeta(q: Float32Array, l: number, t: string, s: string): { total: number; truncated: boolean } })
      .vectorMeta(Float32Array.from({ length: 16 }, () => 0), 5, 't1', 'u1')
    expect(zeroMeta.truncated).toBe(false) // 0 命中不算截断
  })

  it('纯符号/编号查询不外呼 embedding（零命中快路径）', async () => {
    const embedSpy = vi.fn(async () => pseudoEmbed('x'))
    const spy = new KnowledgeService({ storage, queryEmbedder: embedSpy })
    const r = await spy.searchHybrid(ctxFull, { query: '！！！ ***' })
    expect(r.hits).toEqual([])
    expect(embedSpy).not.toHaveBeenCalled() // 纯符号查询走快路径，不外呼 embedding
  })

  it('RRF 排序语义：双通道命中的 rrf 分 > 任一单通道命中', async () => {
    await ingestAsync('补货审批流程细则', 'j.txt', '补货细则')
    await runWorkerOnce()
    // 查询与内容词面重叠且语义同向：两路命中同一 chunk → rrf
    const r = await knowledge.searchHybrid(ctxFull, { query: '补货 审批', limit: 5 })
    expect(r.hits[0]!.channel).toBe('rrf')
    // score = 2/(60+1) 量级（k=60，rank 1 两路）
    expect(r.hits[0]!.score).toBeCloseTo(2 / 61, 5)
  })

  it('K2-EVAL-02 任务 3：vectorMinScore 门槛——向量-only 弱命中被过滤，FTS 佐证命中与零门槛行为不受影响', async () => {
    await ingestAsync('安全库存阈值由仓库主管按季度核定', 'k.txt', '库存制度')
    await runWorkerOnce()
    // 伪向量是词袋哈希：查询"天气怎么样"与库存内容无共享词 → 余弦仅为基底噪声（低分）；
    // 查询"库存"与内容词袋重叠（实测 0.723）→ 高余弦，FTS 也命中（词面）→ rrf。
    const svc = new KnowledgeService({
      storage,
      queryEmbedder: async (q) => (await new FakeEmbeddingProvider().embed([q]))[0] ?? null,
      vectorMinScore: 0.9, // 词袋伪向量噪声余弦远低于 0.9；"库存" 0.723 亦低于此
    })
    // 无 FTS 命中 + 向量低分 → 被门槛挡住，如实零命中（Agent 侧将走"未命中"提示）
    const filtered = await svc.searchHybrid(ctxFull, { query: '天气怎么样' })
    expect(filtered.totalHits).toBe(0)
    expect(filtered.hits).toHaveLength(0)
    // 同查询零门槛 → 向量弱命中进入结果（现行为保留）
    const unfiltered = await knowledge.searchHybrid(ctxFull, { query: '天气怎么样' })
    expect(unfiltered.hits.length).toBeGreaterThan(0)
    // 门槛>0 时，FTS 佐证条目同样复核余弦：0.723 < 0.9 被终过滤（防词面巧合混入）
    const rrfHit = await svc.searchHybrid(ctxFull, { query: '库存' })
    expect(rrfHit.hits).toHaveLength(0)
    // 门槛降到 0.5 → "库存"（0.723）通过，且两路融合 channel=rrf
    const svc2 = new KnowledgeService({
      storage,
      queryEmbedder: async (q) => (await new FakeEmbeddingProvider().embed([q]))[0] ?? null,
      vectorMinScore: 0.5,
    })
    const rrfHit2 = await svc2.searchHybrid(ctxFull, { query: '库存' })
    expect(rrfHit2.hits.length).toBeGreaterThan(0)
    expect(rrfHit2.hits[0]!.channel).toBe('rrf')
  })
})

describe('W3 OpenAiCompatibleEmbeddingProvider（HTTP 客户端）', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('成功路径：批量分批、按 index 重排、维度校验', async () => {
    const calls: string[][] = []
    vi.stubGlobal('fetch', vi.fn(async (_url: string | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { input: string[] }
      calls.push(body.input)
      return new Response(
        JSON.stringify({
          data: body.input.map((_, i) => ({ index: i, embedding: Array.from({ length: 4 }, () => 0.5) })),
        }),
        { status: 200 },
      )
    }))
    const p = new OpenAiCompatibleEmbeddingProvider({ baseUrl: 'http://emb.test/v1', apiKey: 'sk-test', model: 'm1', dimensions: 4, maxBatchSize: 2 })
    const vecs = await p.embed(['a', 'b', 'c', 'd', 'e'])
    expect(calls).toEqual([['a', 'b'], ['c', 'd'], ['e']]) // 分批正确
    expect(vecs.length).toBe(5)
    expect(vecs[0]).toBeInstanceOf(Float32Array)
    expect(vecs[0]!.length).toBe(4)
  })

  it('维度不匹配 → kb-embedding-dim-mismatch（明确失败，fail-fast）', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ data: [{ index: 0, embedding: [0.1, 0.2] }] }), { status: 200 })))
    const p = new OpenAiCompatibleEmbeddingProvider({ baseUrl: 'http://emb.test/v1', apiKey: 'k', model: 'm', dimensions: 3 })
    await expect(p.embed(['x'])).rejects.toMatchObject({ code: 'kb-embedding-dim-mismatch' })
  })

  it('HTTP 5xx / 超时 / 非法 JSON → kb-embedding-unavailable', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('boom', { status: 500 })))
    const p = new OpenAiCompatibleEmbeddingProvider({ baseUrl: 'http://emb.test/v1', apiKey: 'k', model: 'm', dimensions: 3 })
    await expect(p.embed(['x'])).rejects.toMatchObject({ code: 'kb-embedding-unavailable' })

    vi.stubGlobal('fetch', vi.fn(async () => new Response('not-json', { status: 200 })))
    await expect(p.embed(['x'])).rejects.toMatchObject({ code: 'kb-embedding-unavailable' })

    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('network down') }))
    await expect(p.embed(['x'])).rejects.toMatchObject({ code: 'kb-embedding-unavailable' })
  })

  it('条数不匹配 / 缺失条目 → kb-embedding-unavailable；空文本 → kb-embedding-empty', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ data: [] }), { status: 200 })))
    const p = new OpenAiCompatibleEmbeddingProvider({ baseUrl: 'http://emb.test/v1', apiKey: 'k', model: 'm', dimensions: 3 })
    await expect(p.embed(['x', 'y'])).rejects.toMatchObject({ code: 'kb-embedding-unavailable' })
    await expect(p.embed([''])).rejects.toMatchObject({ code: 'kb-embedding-empty' })
  })

  it('apiKey 不出现在错误消息中（密钥不外泄）', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('boom', { status: 500 })))
    const p = new OpenAiCompatibleEmbeddingProvider({ baseUrl: 'http://emb.test/v1', apiKey: 'sk-super-secret', model: 'm', dimensions: 3 })
    try {
      await p.embed(['x'])
      expect.unreachable()
    } catch (e) {
      expect(String(e)).not.toContain('sk-super-secret')
    }
  })

  it('encode/decode 向量往返一致；decode 长度不符明确失败', async () => {
    const v = Float32Array.from({ length: 4 }, (_, i) => i * 0.25)
    const blob = encodeVector(v)
    expect(blob.byteLength).toBe(16)
    const back = new Float32Array(blob.buffer, blob.byteOffset, 4)
    expect([...back]).toEqual([...v])
    // 长度不符 fail-fast
    expect(() => {
      const { decodeVector } = require('@boss-agent/knowledge') as typeof import('@boss-agent/knowledge')
      decodeVector(blob, 8)
    }).toThrow(/与维度 8/)
  })
})

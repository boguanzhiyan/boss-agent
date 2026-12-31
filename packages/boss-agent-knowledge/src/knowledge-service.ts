/**
 * K1 知识库领域服务。
 *
 * 契约来源：docs/specs/knowledge-base/k1-kickoff-review.md §一/§二/§三。
 * 权限模型：调用方必须传入可信上下文（assertTrusted，WeakSet 打标，模式同
 * supply-chain）；工具级权限现判（knowledge:search / knowledge:ingest）；
 * 租户过滤与 FTS MATCH 同一 SQL（检索时过滤，撤权即时生效）。
 * FTS 一致性（P1-1）：contentless FTS 应用层显式同步——写入/原子替换/文档
 * 删除全部单事务按 chunks.rowid 成对操作，先删索引后删行，不依赖外键级联。
 */
import { assertTrusted, KnowledgeContextError, type TrustedKnowledgeContext } from './context.js'
import { chunkId, chunkText } from './chunker.js'
import { tokenizeForIndex, tokenizeForQuery } from './tokenizer.js'
import { SpaceService } from './space-service.js'
import type { BossAgentStorage } from '@boss-agent/storage'
import { timeOrderedId } from '@boss-agent/contracts'
import type { KnowledgeAuditHook } from './audit-hook.js'

export type KnowledgeErrorCode =
  | 'kb-not-found'
  | 'kb-permission-denied'
  | 'kb-title-conflict'
  | 'kb-query-invalid'
  | 'kb-state-conflict'
  | 'kb-space-not-found'
  | 'kb-space-forbidden'
  | 'kb-space-name-conflict'

export class KnowledgeServiceError extends Error {
  constructor(readonly code: KnowledgeErrorCode, message: string) {
    super(message)
    this.name = 'KnowledgeServiceError'
  }
}

export type KnowledgeDocStatus = 'queued' | 'parsing' | 'indexed' | 'failed'

export interface KnowledgeDocumentView {
  documentId: string
  tenant: string
  title: string
  source: string | null
  version: number
  status: KnowledgeDocStatus
  failureCode: string | null
  byteSize: number
  /** 挂接空间；null = 租户内公共知识（v0.2 裁决）。 */
  spaceId: string | null
  createdAt: string
  updatedAt: string
}

export interface IngestResult {
  documentId: string
  version: number
  /** 复用既有文档（同 title）时 true。 */
  reused: boolean
}

/** W4 阶段 2（提交 3）：文档列表筛选条件。全部可选；租户过滤 SQL 内强制。 */
export interface DocumentListQuery {
  status?: KnowledgeDocStatus
  spaceId?: string
  /** spaceId 传 'null' 字面量 = 只列租户公共文档（NULL 空间）。 */
  spaceIdIsNull?: boolean
  limit?: number
}

/** W4 阶段 2（提交 3）：文档分块视图（详情页定位用；不含 embedding 二进制）。 */
export interface KnowledgeChunkView {
  chunkId: string
  seq: number
  content: string
  sectionPath: string | null
  page: number | null
  /** 是否已向量索引（详情页展示检索可用性；向量本身不回吐）。 */
  vectorized: boolean
}

export interface SearchHit {
  documentId: string
  title: string
  version: number
  chunkRef: string
  snippet: string
  /**
   * K2-EVAL-02 任务 4 装配裁决（2026-11-21，B 策略切换）：命中 chunk 全文。
   * Agent 工具渲染层以 content 为 LLM 上下文（snippet 是 160 字符窗口，
   * 实测证据覆盖 0.778→1.000 的瓶颈）；UI 引用卡仍用 snippet（2 行截断
   * 契约，全文进卡片会撑破对话流）。与 snippet 并存，消费者自选。
   */
  content: string
  score: number
  /** W3：结果通道——fts（仅关键词）/ vector（仅向量）/ rrf（两路融合）。 */
  channel?: 'fts' | 'vector' | 'rrf'
  /** W3：定位锚（标题层级路径 / PDF 页码），best-effort，可能为 null。 */
  sectionPath?: string | null
  page?: number | null
  /** W3：引用串（chunkRef 的别名契约，v0.2 §六"citation_ref"）。 */
  citationRef?: string
}

export interface SearchResult {
  hits: readonly SearchHit[]
  /**
   * 本租户命中总数（展示用）。与 hits 同一取回范围：阶梯取满 limit 时为精确值；
   * 触顶 SEARCH_FETCH_CEILING（20k 行）仍不足 limit 时为**下界**——
   * 精确计数需无限流 join，同数据规模实测 1.4s，无法满足 p95≤50ms 契约。
   * K1 单机规模下不会触顶（ceiling 内可覆盖全部命中）。
   * W3 混合检索：两路召回去重后的并集计数（同口径语义）。
   */
  totalHits: number
  /** totalHits 为下界（阶梯取回在取满 limit 后停止、未扫完全部命中）时为 true。 */
  totalHitsTruncated: boolean
  /** W3：embedding 不可用降级为纯关键词时 true（fail-open，装配层打审计标记）。 */
  vectorDegraded?: boolean
}

export interface KnowledgeServiceDeps {
  storage: BossAgentStorage
  now?: () => Date
  /** 检索返回上限（默认 5）。 */
  defaultLimit?: number
  maxLimit?: number
  /**
   * W3：查询向量化器（可选）。缺省时 search 只走 FTS 关键词通道；
   * 配置但调用失败时同样降级（vectorDegraded=true），不阻塞检索（fail-open，
   * 权限过滤永远 fail-closed——见 v0.2 §六）。
   */
  queryEmbedder?: (query: string) => Promise<Float32Array | null>
  /**
   * K2-EVAL-02 任务 3 专项：向量通道余弦相关性门槛（可选，默认 0 = 不过滤）。
   * 仅作用于"只被向量通道命中"的条目（有 FTS 佐证的 rrf/fts 命中不受影响——
   * 词面匹配即相关性证据）。低于门槛的向量-only 命中不进结果；全部被过滤时
   * 如实返回零命中（Agent 工具侧走"未命中知识库"提示，不硬答）。
   * 阈值标定：2026-11-21 演示库探针实测（scripts/eip/k2-eval02-minscore-probe.mjs），
   * 真相关下界 ≈0.24、真不相关上界 ≈0.30，0.20 挡住全部垃圾文档、保留全部
   * 真实命中；装配层按语料特征自行标定。
   */
  vectorMinScore?: number
  /**
   * W4 阶段 1（L2）：审计钩子（可选）。get() 的空间边界拒绝写
   * search.denied-space（越权测试专用事件）；钩子异常不影响拒绝结论——
   * 把静默 404 换成上抛错误（拒绝只会更响，不会放行）。
   */
  audit?: KnowledgeAuditHook
}

const SEARCH_DEFAULT_LIMIT = 5
const SEARCH_MAX_LIMIT = 20
/** 阶梯取回起点（租户挤占兜底）；*4 递增。 */
const SEARCH_FETCH_FLOOR = 20
/** 阶梯取回上限：超过即认为跨租户挤占比极高，接受更少命中（单机 K1 规模下不会触发）。 */
const SEARCH_FETCH_CEILING = 20_000

/** W3 向量侧 over-fetch 起点：max(limit×8, 64)（v0.2 §六裁决）。 */
const VECTOR_OVER_FETCH_BASE = 64
/** W3 向量侧阶梯上限：触顶仍不足则接受更少命中并置 truncated。 */
const VECTOR_FETCH_CEILING = 1024

/** 检索行形状（子查询 score 别名 + tenant 过滤在 join 后完成）。 */
interface SearchRow {
  document_id: string
  title: string
  version: number
  chunk_id: string
  content: string
  section_path: string | null
  page: number | null
  score: number
}

/** 向量通道原始行（embedding BLOB；权限谓词已在 SQL 内联完成）。 */
interface VectorRawRow {
  document_id: string
  title: string
  version: number
  chunk_id: string
  content: string
  section_path: string | null
  page: number | null
  embedding: Uint8Array
}

/** 向量通道打分后行（score = 余弦相似度）。 */
type VectorRow = Omit<VectorRawRow, 'embedding'> & { score: number }

export class KnowledgeService {
  private readonly now: () => Date
  private readonly defaultLimit: number
  private readonly maxLimit: number
  /** P0-2:K1 sync ingest 复用既有行时与异步路径共用的空间写权限判定。 */
  private readonly spaces: SpaceService

  constructor(private readonly deps: KnowledgeServiceDeps) {
    this.now = deps.now ?? (() => new Date())
    this.defaultLimit = deps.defaultLimit ?? SEARCH_DEFAULT_LIMIT
    this.maxLimit = deps.maxLimit ?? SEARCH_MAX_LIMIT
    this.spaces = new SpaceService({ storage: deps.storage, now: this.now })
  }

  /**
   * 导入/重导。语义（§三）：
   * - 新标题 → 新文档（version 1）。
   * - 同租户同标题、sha256 相同 → 复用文档行，事务内原子替换 chunks+FTS（重试幂等）。
   * - 同租户同标题、sha256 不同 → version+1，旧 chunks+FTS 原子替换为新版本。
   * - UNIQUE(tenant,title) 冲突（并发竞态输方）→ 重读既有行重走判定，不报错。
   * 解析在调用方完成（失败不产生行）；本方法接收已解析的 text 与 sha256。
   * K1-V2-AUDIT-FIX P0-2:复用既有行时按该行**当前 space_id** 判写权限
   * （覆盖空间文档需该空间 writer,与异步 ingestAsync 同一谓词）——否则任何
   * 持 ingest 者可借同 title 越权覆盖/篡改空间文档。
   * W4 阶段 0（L1 组合方案·新增侧）:sync ingest 的 input.text 即原始内容——
   * 按 0038 files 层契约存原文建 file_id（sha256 去重同款），文档行落 file_id,
   * 未来模型切换可走 source_reparse 重建（历史无 file_id 行走 reembed,见
   * rebuild-index.ts）。权限判定与 chunks 生成零变化。
   */
  ingest(ctx: TrustedKnowledgeContext, input: { title: string; source: string | null; text: string; sha256: string; byteSize: number }): IngestResult {
    assertTrusted(ctx)
    if (!ctx.hasPermission('knowledge:ingest')) {
      throw new KnowledgeContextError('缺少 knowledge:ingest 权限')
    }
    if (!input.title || input.title.length > 200) {
      throw new KnowledgeServiceError('kb-query-invalid', 'title 必填且 ≤200 字')
    }
    const now = this.now().toISOString()
    const existing = this.deps.storage
      .prepare<{ document_id: string; version: number; content_sha256: string; space_id: string | null }>(
        'SELECT document_id, version, content_sha256, space_id FROM boss_agent_knowledge_documents WHERE tenant=? AND title=?',
      )
      .get(ctx.tenant, input.title)

    if (existing) {
      // P0-2:既有空间文档的覆盖需该空间 writer（公共文档只需入口已判的 ingest）
      this.spaces.requireExistingDocumentWriter(ctx, existing.space_id)
      // W4 L2 批复方案 A：复用分支的业务写与 asset.ingested 同一事务（原子一致）
      const nextVersion = existing.content_sha256 === input.sha256 ? existing.version : existing.version + 1
      this.deps.storage.transaction(() => {
        // L1 组合方案·新增侧：file_id 随内容版本更新（sha256 不同 → 新 file 行）
        const fileId = this.storeSyncSource(ctx.tenant, input, now)
        this.replaceChunks(ctx.tenant, existing.document_id, input, nextVersion)
        this.deps.storage
          .prepare("UPDATE boss_agent_knowledge_documents SET status='indexed', failure_code=NULL, version=?, content_text=?, content_sha256=?, byte_size=?, file_id=?, updated_at=? WHERE document_id=?")
          .run(nextVersion, input.text, input.sha256, input.byteSize, fileId, now, existing.document_id)
        this.deps.audit?.assetIngested({
          tenant: ctx.tenant,
          subject: ctx.subject,
          documentId: existing.document_id,
          version: nextVersion,
          jobId: null,
          reused: true,
        })
      })
      return { documentId: existing.document_id, version: nextVersion, reused: true }
    }

    const documentId = timeOrderedId(this.now().getTime())
    const insert = () => {
      this.deps.storage.transaction(() => {
        const fileId = this.storeSyncSource(ctx.tenant, input, now)
        this.deps.storage
          .prepare(
            "INSERT INTO boss_agent_knowledge_documents (document_id,tenant,title,source,version,status,failure_code,content_text,content_sha256,byte_size,file_id,created_by,created_at,updated_at) VALUES (?,?,?,?,1,'indexed',NULL,?,?,?,?,?,?,?)",
          )
          .run(documentId, ctx.tenant, input.title, input.source, input.text, input.sha256, input.byteSize, fileId, ctx.subject, now, now)
        this.insertChunksWithFts(ctx.tenant, documentId, 1, input)
        // W4 L2 批复方案 A：审计事务内发射（同步路径无 job——jobId=null）
        this.deps.audit?.assetIngested({
          tenant: ctx.tenant,
          subject: ctx.subject,
          documentId,
          version: 1,
          jobId: null,
          reused: false,
        })
      })
    }
    try {
      insert()
      return { documentId, version: 1, reused: false }
    } catch (error) {
      if (isUniqueTitleConflict(error)) {
        // 并发竞态输方：重读既有行收敛（版本推进交由下一轮重导），不向调用方报错
        const winner = this.deps.storage
          .prepare<{ document_id: string; version: number }>(
            'SELECT document_id, version FROM boss_agent_knowledge_documents WHERE tenant=? AND title=?',
          )
          .get(ctx.tenant, input.title)
        if (winner) return { documentId: winner.document_id, version: winner.version, reused: true }
      }
      throw error
    }
  }

  /**
   * K1 同步关键词检索（保留：Agent 工具/既有测试契约不变；W4 工具签名升级
   * 后切 searchHybrid）。状态口径（v0.2 §五"旧版本持续可检索"）：不加 d.status
   * 过滤——chunks 行存在即可检索。
   */
  search(ctx: TrustedKnowledgeContext, query: { query: string; limit?: number; spaceId?: string }): SearchResult {
    assertTrusted(ctx)
    if (!ctx.hasPermission('knowledge:search')) {
      throw new KnowledgeContextError('缺少 knowledge:search 权限')
    }
    const q = query.query.trim()
    if (q.length === 0 || q.length > 200) {
      throw new KnowledgeServiceError('kb-query-invalid', 'query 必填且 1..200 字')
    }
    if (query.spaceId !== undefined && (typeof query.spaceId !== 'string' || query.spaceId.length === 0 || query.spaceId.length > 64)) {
      throw new KnowledgeServiceError('kb-query-invalid', 'spaceId 非法（1..64 字符，或 "null" 表示租户公共）')
    }
    const limit = Math.min(Math.max(query.limit ?? this.defaultLimit, 1), this.maxLimit)
    const match = tokenizeForQuery(q)
    // 分词后无有效词项（如纯符号/标点查询）→ 零命中，无截断可言。
    if (match.length === 0) return { hits: [], totalHits: 0, totalHitsTruncated: false }

    const rows = this.fetchFtsRows(match, limit, ctx.tenant, ctx.subject, query.spaceId)
    const fetch = Math.max(limit * 4, SEARCH_FETCH_FLOOR)
    // totalHits 与 hits 同源（同一 fetch 范围）：count 只在已达 ceiling 时才算，
    // 否则直接用阶梯过程已读出的本租户命中数，零额外查询成本。
    let total: number
    let truncated: boolean
    if (fetch >= SEARCH_FETCH_CEILING && rows.length < limit) {
      // 触顶仍不足：ceiling 内已是可承受成本上限的计数（可能仍低于真实总数）。
      // 零命中不存在“未扫完的命中”，不算截断。
      total = this.countTenantHits(match, SEARCH_FETCH_CEILING, ctx.tenant, ctx.subject, query.spaceId)
      truncated = rows.length > 0
    } else {
      total = this.countTenantHits(match, fetch, ctx.tenant, ctx.subject, query.spaceId)
      // 取满 limit 即停止阶梯：未扫完的命中不在计数内，属下界；
      // 零命中时无“未扫完的命中”，不算截断
      truncated = rows.length >= limit && fetch < SEARCH_FETCH_CEILING
    }
    return {
      hits: rows.map((r) => ({
        documentId: r.document_id,
        title: r.title,
        version: r.version,
        chunkRef: `${r.document_id}#v${r.version}:${r.chunk_id}`,
        snippet: makeSnippet(r.content, q),
        content: r.content,
        score: r.score,
        sectionPath: r.section_path,
        page: r.page,
        citationRef: `${r.document_id}#v${r.version}:${r.chunk_id}`,
      })),
      totalHits: total,
      totalHitsTruncated: truncated,
    }
  }

  /**
   * W3 混合检索：两路召回 + RRF 融合（v0.2 §六）。
   *
   * 通道：
   *  - FTS bm25（K1 保留：子查询先行 + 阶梯取回 + 防挤占，形状与实测校准原样）
   *  - 向量 top-k 余弦（over-fetch=max(limit×8,64)，权限谓词 SQL 内联后不足 ×4
   *    阶梯放大，上限 1024；触顶仍不足 → totalHitsTruncated）
   *  - RRF(k=60) 融合去重；单通道命中 channel=fts/vector，双通道 channel=rrf。
   *
   * 降级：queryEmbedder 缺省/返回 null/抛错 → 只走关键词（vectorDegraded=true），
   * 不阻塞检索（fail-open）；权限过滤永远 fail-closed（SQL 内联谓词，撤权即时生效）。
   * 纯符号/编号查询（分词后无有效词项）走既有零命中快路径，不外呼 embedding。
   *
   * W4 阶段 2 提交 4：query.spaceId 可选——指定空间=该空间 AND 成员资格
   * （非成员=空结果，不泄露存在性）；'null'=只搜租户公共；缺省=K1 原口径。
   */
  async searchHybrid(ctx: TrustedKnowledgeContext, query: { query: string; limit?: number; spaceId?: string }): Promise<SearchResult> {
    assertTrusted(ctx)
    if (!ctx.hasPermission('knowledge:search')) {
      throw new KnowledgeContextError('缺少 knowledge:search 权限')
    }
    const q = query.query.trim()
    if (q.length === 0 || q.length > 200) {
      throw new KnowledgeServiceError('kb-query-invalid', 'query 必填且 1..200 字')
    }
    if (query.spaceId !== undefined && (typeof query.spaceId !== 'string' || query.spaceId.length === 0 || query.spaceId.length > 64)) {
      throw new KnowledgeServiceError('kb-query-invalid', 'spaceId 非法（1..64 字符，或 "null" 表示租户公共）')
    }
    const limit = Math.min(Math.max(query.limit ?? this.defaultLimit, 1), this.maxLimit)
    const match = tokenizeForQuery(q)
    // 分词后无有效词项（如纯符号/标点查询）→ 零命中，无截断可言（不外呼 embedding）
    if (match.length === 0) return { hits: [], totalHits: 0, totalHitsTruncated: false, vectorDegraded: !this.deps.queryEmbedder }

    // ── FTS 通道（K1 原样）──
    const ftsRows = this.fetchFtsRows(match, limit, ctx.tenant, ctx.subject, query.spaceId)
    const ftsMeta = this.ftsMeta(match, ftsRows, limit, ctx.tenant, ctx.subject, query.spaceId)

    // ── 向量通道（embedding 可用才走）──
    let queryVec: Float32Array | null = null
    let vectorDegraded = false
    if (this.deps.queryEmbedder) {
      try {
        queryVec = await this.deps.queryEmbedder(q)
        if (queryVec === null) vectorDegraded = true
      } catch {
        queryVec = null
        vectorDegraded = true
      }
    } else {
      vectorDegraded = true
    }
    const vecRows = queryVec ? this.fetchVectorRows(queryVec, limit, ctx.tenant, ctx.subject, query.spaceId) : []
    const vecMeta = queryVec ? this.vectorMeta(queryVec, limit, ctx.tenant, ctx.subject, query.spaceId) : { total: 0, truncated: false }

    // ── RRF 融合（k=60）＋向量-only 命中相关性门槛（K2-EVAL-02 任务 3 专项）──
    const fused = fuseRrf(ftsRows, vecRows, limit, q, this.deps.vectorMinScore ?? 0)
    const truncated =
      (ftsMeta.truncated || vecMeta.truncated) && fused.total >= limit
    return {
      hits: fused.hits,
      totalHits: fused.total,
      totalHitsTruncated: truncated,
      vectorDegraded,
    }
  }

  /**
   * 空间过滤谓词（W4 阶段 2 提交 4，检索升级）：无过滤 = 租户公共 OR 成员空间
   * （K1 原口径）；指定空间 = 该空间 AND 成员资格（非成员查询=空结果，不泄露
   * 存在性）；'null' 字面量 = 只搜租户公共文档。
   * params 含谓词内全部占位符的绑定（含 subject/成员子查询）——调用方只需先绑
   * 租户再展开 params，避免占位符计数与绑定列表错位。
   */
  private spacePredicate(spaceId: string | undefined, subject: string): { clause: string; params: string[] } {
    if (spaceId === undefined) {
      return { clause: '(d.space_id IS NULL OR d.space_id IN (SELECT space_id FROM boss_agent_knowledge_space_members WHERE subject = ?))', params: [subject] }
    }
    if (spaceId === 'null') {
      return { clause: 'd.space_id IS NULL', params: [] }
    }
    return { clause: 'd.space_id = ? AND d.space_id IN (SELECT space_id FROM boss_agent_knowledge_space_members WHERE subject = ?)', params: [spaceId, subject] }
  }

  /**
   * FTS 阶梯取回（K1 原逻辑拆出复用）。
   * 查询形状（性能契约，实测校准 2026-10-20）：FTS 子查询先行取回 top-fetch，
   * 再 join chunks/documents 做租户与状态过滤。若把 c.tenant=? 直接写在
   * 同一 WHERE，SQLite 会先按 idx_knowledge_chunks_tenant 取全租户 rowid 再
   * 逐行走虚表匹配——1 万 chunk 命中查询 7.5s（p95 超目标 150 倍）；
   * 改为子查询后同数据规模 p95 13.5ms。
   */
  private fetchFtsRows(match: string, limit: number, tenant: string, subject: string, spaceId?: string): readonly SearchRow[] {
    const space = this.spacePredicate(spaceId, subject)
    const hitsStmt = this.deps.storage.prepare<SearchRow>(
      `SELECT c.document_id, d.title, d.version, c.chunk_id, c.content, c.section_path, c.page, f.score AS score
         FROM (SELECT rowid, bm25(boss_agent_knowledge_fts) AS score FROM boss_agent_knowledge_fts
                WHERE boss_agent_knowledge_fts MATCH ? ORDER BY score LIMIT ?) f
         JOIN boss_agent_knowledge_chunks c ON c.rowid = f.rowid
         JOIN boss_agent_knowledge_documents d ON d.document_id = c.document_id
        WHERE c.tenant = ?
          AND ${space.clause}
        LIMIT ?`,
    )
    let rows: readonly SearchRow[] = []
    let fetch = Math.max(limit * 4, SEARCH_FETCH_FLOOR)
    for (;;) {
      rows = hitsStmt.all(match, fetch, tenant, ...space.params, limit)
      if (rows.length >= limit || fetch >= SEARCH_FETCH_CEILING) break
      fetch = Math.min(fetch * 4, SEARCH_FETCH_CEILING)
    }
    return rows
  }

  /** FTS 命中元数据：总命中（FETCH_CEILING 上限内精确）与截断判定。 */
  private ftsMeta(match: string, rows: readonly SearchRow[], limit: number, tenant: string, subject: string, spaceId?: string): { total: number; truncated: boolean } {
    const total = this.countTenantHits(match, SEARCH_FETCH_CEILING, tenant, subject, spaceId)
    return { total, truncated: rows.length >= limit && total > rows.length }
  }

  /**
   * 向量通道阶梯取回（v0.2 §六超取策略）：over-fetch=max(limit×8,64) 起步，
   * 权限谓词在 SQL 内联（租户 + NULL 空间公共 OR 空间成员资格——与 FTS 完全同谓词，
   * fail-closed），不足 limit ×4 放大重取，上限 VECTOR_FETCH_CEILING；
   * 触顶仍不足接受更少命中（截断判定在 vectorMeta）。
   * 余弦相似度应用层计算（T2 选型实测：10 万 chunk p95≈120ms 可接受；
   * sqlite-vec 0.1.9 的 KNN 无法下推 ACL 谓词且需改 BossAgentStorage 扩展加载，首期不引入）。
   */
  private fetchVectorRows(queryVec: Float32Array, limit: number, tenant: string, subject: string, spaceId?: string): readonly VectorRow[] {
    let fetch = Math.max(limit * 8, VECTOR_OVER_FETCH_BASE)
    for (;;) {
      const rows = this.vectorScan(queryVec, fetch, tenant, subject, spaceId)
      if (rows.length >= limit || fetch >= VECTOR_FETCH_CEILING) return rows
      fetch = Math.min(fetch * 4, VECTOR_FETCH_CEILING)
    }
  }

  /** 向量扫描：取本租户+权限可见的全部带向量 chunks，行内余弦打分排序取 top-fetch。 */
  private vectorScan(queryVec: Float32Array, fetch: number, tenant: string, subject: string, spaceId?: string): VectorRow[] {
    const space = this.spacePredicate(spaceId, subject)
    const rows = this.deps.storage
      .prepare<VectorRawRow>(
        `SELECT c.document_id, d.title, d.version, c.chunk_id, c.content, c.section_path, c.page, c.embedding
           FROM boss_agent_knowledge_chunks c
           JOIN boss_agent_knowledge_documents d ON d.document_id = c.document_id
          WHERE c.tenant = ? AND c.embedding IS NOT NULL
            AND ${space.clause}`,
      )
      .all(tenant, ...space.params)
    const dim = queryVec.length
    const scored: VectorRow[] = []
    for (const r of rows) {
      if (r.embedding.byteLength !== dim * 4) continue // 维度不符（模型变更遗留脏行）不炸整次检索，跳过
      const f32 = new Float32Array(r.embedding.buffer, r.embedding.byteOffset, dim)
      let dot = 0
      let na = 0
      let nb = 0
      for (let i = 0; i < dim; i++) {
        dot += f32[i]! * queryVec[i]!
        na += f32[i]! * f32[i]!
        nb += queryVec[i]! * queryVec[i]!
      }
      const score = na === 0 || nb === 0 ? 0 : dot / Math.sqrt(na * nb)
      scored.push({ ...r, score })
    }
    scored.sort((a, b) => b.score - a.score)
    return scored.slice(0, fetch)
  }

  /** 向量通道命中元数据：截断判定（触顶仍不足 limit → truncated）。 */
  private vectorMeta(queryVec: Float32Array, limit: number, tenant: string, subject: string, spaceId?: string): { total: number; truncated: boolean } {
    const rows = this.vectorScan(queryVec, VECTOR_FETCH_CEILING, tenant, subject, spaceId)
    return { total: rows.length, truncated: rows.length >= VECTOR_FETCH_CEILING }
  }

  /** 本租户命中数（FTS 先行取回 top-fetch 后的 join 行数；含空间 ACL 谓词与空间过滤，与 fetchFtsRows 同口径）。 */
  private countTenantHits(match: string, fetch: number, tenant: string, subject: string, spaceId?: string): number {
    const space = this.spacePredicate(spaceId, subject)
    return this.deps.storage
      .prepare<{ c: number }>(
        `SELECT count(*) AS c
           FROM (SELECT rowid FROM boss_agent_knowledge_fts WHERE boss_agent_knowledge_fts MATCH ? LIMIT ?) f
           JOIN boss_agent_knowledge_chunks c ON c.rowid = f.rowid
           JOIN boss_agent_knowledge_documents d ON d.document_id = c.document_id
          WHERE c.tenant = ?
            AND ${space.clause}`,
      )
      .get(match, fetch, tenant, ...space.params)!.c
  }

  /** 文档元数据（跨租户同形 404；空间文档需成员资格，租户公共文档（NULL space）对租户内可见）。 */
  get(ctx: TrustedKnowledgeContext, documentId: string): KnowledgeDocumentView {
    assertTrusted(ctx)
    // P2.2（W4 阶段 2 提交 4）：GET 口径统一 read——与治理层 getKnowledgeDocument
    // 分支（knowledge:read）同口径，调用者不再需同时持 read+search 两权限。
    if (!ctx.hasPermission('knowledge:read')) {
      throw new KnowledgeContextError('缺少 knowledge:read 权限')
    }
    const row = this.deps.storage
      .prepare<DbDocRow>('SELECT * FROM boss_agent_knowledge_documents WHERE document_id=? AND tenant=?')
      .get(documentId, ctx.tenant)
    if (!row) throw new KnowledgeServiceError('kb-not-found', '文档不存在')
    if (row.space_id !== null && row.space_id !== undefined) {
      const member = this.deps.storage
        .prepare<{ c: number }>('SELECT count(*) AS c FROM boss_agent_knowledge_space_members WHERE space_id=? AND subject=?')
        .get(row.space_id, ctx.subject)!
      if (member.c === 0) {
        // L2：空间边界拒绝独立成事件（search.denied-space，越权测试验收用）；
        // 钩子异常把"静默 404"换成上抛——拒绝永不因审计变放行。
        try {
          this.deps.audit?.searchDeniedSpace({ tenant: ctx.tenant, subject: ctx.subject, documentId, spaceId: row.space_id })
        } catch (auditError) {
          throw auditError instanceof Error ? auditError : new Error(String(auditError))
        }
        throw new KnowledgeServiceError('kb-not-found', '文档不存在')
      }
    }
    return mapDoc(row)
  }

  /**
   * 原文内容（下载/查看用）：与 get() 同一边界判定（租户/空间成员/审计拒绝
   * 事件同源），命中后按 seq 拼接 chunks 内容。异步 Worker 路径不写
   * content_text（仅同步 K1 路径写），chunks 拼接对两条入库路径都成立。
   */
  getContentText(ctx: TrustedKnowledgeContext, documentId: string): { documentId: string; title: string; version: number; mimeType: string; content: string } {
    const view = this.get(ctx, documentId)
    const rows = this.deps.storage
      .prepare<{ content: string }>(
        'SELECT content FROM boss_agent_knowledge_chunks WHERE document_id=? ORDER BY seq',
      )
      .all(documentId)
    const content = rows.map((r) => r.content).join('\n\n')
    if (content === '') {
      throw new KnowledgeServiceError('kb-not-found', '文档尚未解析完成，暂无原文可下载')
    }
    return {
      documentId: view.documentId,
      title: view.title,
      version: view.version,
      mimeType: 'text/plain; charset=utf-8',
      content,
    }
  }

  /**
   * W4 阶段 2（提交 3）：文档列表（筛选：status/space/租户公共；上限 200）。
   * 可见性口径与检索/get 同一 SQL 谓词（space_id IS NULL OR 成员资格）——
   * 未授权空间的知识不出现在列表（P1 验收第 3 条的列表侧对照面）。
   */
  list(ctx: TrustedKnowledgeContext, query: DocumentListQuery = {}): KnowledgeDocumentView[] {
    assertTrusted(ctx)
    if (!ctx.hasPermission('knowledge:search')) {
      throw new KnowledgeContextError('缺少 knowledge:search 权限')
    }
    const limit = Math.min(Math.max(query.limit ?? 50, 1), 200)
    const conditions: string[] = ['d.tenant = ?', '(d.space_id IS NULL OR d.space_id IN (SELECT space_id FROM boss_agent_knowledge_space_members WHERE subject = ?))']
    const params: Array<string | number> = [ctx.tenant, ctx.subject]
    if (query.status) {
      conditions.push('d.status = ?')
      params.push(query.status)
    }
    if (query.spaceIdIsNull) {
      conditions.push('d.space_id IS NULL')
    } else if (query.spaceId !== undefined) {
      // 空间筛选按成员资格谓词判定：非成员查询该空间 = 空结果（不泄露存在性）
      conditions.push('d.space_id = ?')
      params.push(query.spaceId)
    }
    const rows = this.deps.storage
      .prepare<DbDocRow>(
        `SELECT d.* FROM boss_agent_knowledge_documents d
          WHERE ${conditions.join(' AND ')}
          ORDER BY d.updated_at DESC, d.document_id
          LIMIT ?`,
      )
      .all(...params, limit)
    return rows.map(mapDoc)
  }

  /**
   * W4 阶段 2（提交 3）：文档分块与定位（详情页用；seq 排序）。
   * 权限口径同 get()（空间文档需成员资格；跨租户同形 404）。
   */
  listChunks(ctx: TrustedKnowledgeContext, documentId: string): KnowledgeChunkView[] {
    assertTrusted(ctx)
    // P2.2：同 get() 口径统一 read（治理层路由 getKnowledgeDocument → knowledge:read）
    if (!ctx.hasPermission('knowledge:read')) {
      throw new KnowledgeContextError('缺少 knowledge:read 权限')
    }
    // 先走 get() 的完整边界判定（租户/空间/审计拒绝事件同源，不复制谓词）
    this.get(ctx, documentId)
    const rows = this.deps.storage
      .prepare<{
        chunk_id: string
        seq: number
        content: string
        section_path: string | null
        page: number | null
        embedding: Uint8Array | null
      }>(
        'SELECT chunk_id, seq, content, section_path, page, embedding FROM boss_agent_knowledge_chunks WHERE document_id=? ORDER BY seq',
      )
      .all(documentId)
    return rows.map((r) => ({
      chunkId: r.chunk_id,
      seq: r.seq,
      content: r.content,
      sectionPath: r.section_path,
      page: r.page,
      vectorized: r.embedding !== null,
    }))
  }

  /**
   * 删除：单事务先删 FTS（按 chunks.rowid）再删 documents（级联清 chunks）；幂等 404。
   * 空间文档需目标空间 writer。
   * P2.3（W4 阶段 2 提交 3）：文件孤儿行清理——文档行删除后，其 file_id 若不再被
   * 同租户任何其它文档引用（sha256 去重下多文档共享同一 file 行），则同事务删除
   * file 行（引用计数判断防误删）。孤儿 file 行持原始文件 BLOB，删除文档后残留
   * 既泄存储又是无主数据。
   */
  remove(ctx: TrustedKnowledgeContext, documentId: string): void {
    assertTrusted(ctx)
    if (!ctx.hasPermission('knowledge:ingest')) {
      throw new KnowledgeContextError('缺少 knowledge:ingest 权限')
    }
    const doc = this.deps.storage
      .prepare<{ space_id: string | null; file_id: string | null }>(
        'SELECT space_id, file_id FROM boss_agent_knowledge_documents WHERE document_id=? AND tenant=?',
      )
      .get(documentId, ctx.tenant)
    if (!doc) throw new KnowledgeServiceError('kb-not-found', '文档不存在')
    if (doc.space_id !== null && doc.space_id !== undefined) {
      const writer = this.deps.storage
        .prepare<{ c: number }>(
          "SELECT count(*) AS c FROM boss_agent_knowledge_space_members WHERE space_id=? AND subject=? AND role='writer'",
        )
        .get(doc.space_id, ctx.subject)!
      if (writer.c === 0) throw new KnowledgeServiceError('kb-space-forbidden', '删除空间文档需要该空间 writer 角色')
    }
    const exists = this.deps.storage
      .prepare<{ c: number }>('SELECT count(*) AS c FROM boss_agent_knowledge_documents WHERE document_id=? AND tenant=?')
      .get(documentId, ctx.tenant)!.c
    if (exists === 0) throw new KnowledgeServiceError('kb-not-found', '文档不存在')
    this.deps.storage.transaction(() => {
      for (const r of this.deps.storage
        .prepare<{ rowid: number }>('SELECT rowid FROM boss_agent_knowledge_chunks WHERE document_id=?')
        .all(documentId)) {
        this.deps.storage.prepare('DELETE FROM boss_agent_knowledge_fts WHERE rowid=?').run(r.rowid)
      }
      this.deps.storage.prepare('DELETE FROM boss_agent_knowledge_documents WHERE document_id=? AND tenant=?').run(documentId, ctx.tenant)
      // P2.3 孤儿清理（同一事务）：file_id 非空且同租户再无文档引用 → 删 file 行。
      // 向量列随 chunks 级联删除已清（embedding 是 chunks 列，非独立表）；
      // jobs 经 ON DELETE CASCADE 随文档行删除。
      if (doc.file_id !== null && doc.file_id !== undefined) {
        const refs = this.deps.storage
          .prepare<{ c: number }>('SELECT count(*) AS c FROM boss_agent_knowledge_documents WHERE file_id=?')
          .get(doc.file_id)!.c
        if (refs === 0) {
          this.deps.storage.prepare('DELETE FROM boss_agent_knowledge_files WHERE file_id=? AND tenant=?').run(doc.file_id, ctx.tenant)
        }
      }
    })
  }

  /** 原子替换：先删旧索引+旧 chunks，再写新 chunks+FTS（同事务，P1-1 契约）。 */
  private replaceChunks(tenant: string, documentId: string, input: { title: string; text: string; sha256: string; byteSize: number }, version: number): void {
    this.deps.storage.transaction(() => {
      for (const r of this.deps.storage
        .prepare<{ rowid: number }>('SELECT rowid FROM boss_agent_knowledge_chunks WHERE document_id=?')
        .all(documentId)) {
        this.deps.storage.prepare('DELETE FROM boss_agent_knowledge_fts WHERE rowid=?').run(r.rowid)
      }
      this.deps.storage.prepare('DELETE FROM boss_agent_knowledge_chunks WHERE document_id=?').run(documentId)
      this.insertChunksWithFts(tenant, documentId, version, input)
    })
  }

  private insertChunksWithFts(tenant: string, documentId: string, version: number, input: { text: string }): void {
    for (const chunk of chunkText(input.text)) {
      const cid = chunkId(documentId, version, chunk.seq)
      const row = this.deps.storage
        .prepare(
          'INSERT INTO boss_agent_knowledge_chunks (chunk_id,document_id,tenant,seq,content,indexed_content) VALUES (?,?,?,?,?,?)',
        )
        .run(cid, documentId, tenant, chunk.seq, chunk.content, tokenizeForIndex(chunk.content))
      this.deps.storage
        .prepare('INSERT INTO boss_agent_knowledge_fts (rowid, indexed_content) VALUES (?,?)')
        .run(row.lastInsertRowid, tokenizeForIndex(chunk.content))
    }
  }

  /**
   * W4 阶段 0（L1 组合方案·新增侧）：sync 原文入 0038 files 层（sha256 去重
   * 同款契约——查 (tenant, sha256) 复用，否则插入）。与 FilesService.storeFile
   * 的差异仅文件名/mime 形态（sync 无文件名，以 title 代之；text/plain）；
   * **content 以 UTF-8 bytes 绑定**——0038 content 是 BLOB 形态（异步路径存
   * Uint8Array，Worker 重解析按 bytes 走 kb-encoding 校验），text 串直接绑定
   * 会落成 TEXT 列值、取出为 string，reparse 时解析器拒绝（kb-encoding-invalid
   * 实测）。为避免服务间依赖环在此实现最小等价私有方法；去重语义与 0038
   * UNIQUE 索引一致，并发竞态由 UNIQUE 兜底。
   */
  private storeSyncSource(tenant: string, input: { title: string; text: string; sha256: string; byteSize: number }, now: string): string {
    const existing = this.deps.storage
      .prepare<{ file_id: string }>('SELECT file_id FROM boss_agent_knowledge_files WHERE tenant=? AND sha256=?')
      .get(tenant, input.sha256)
    if (existing) return existing.file_id
    const fileId = timeOrderedId(this.now().getTime())
    try {
      this.deps.storage
        .prepare('INSERT INTO boss_agent_knowledge_files (file_id,tenant,sha256,mime,byte_size,filename,content,created_at) VALUES (?,?,?,?,?,?,?,?)')
        .run(fileId, tenant, input.sha256, 'text/plain', input.byteSize, input.title, new TextEncoder().encode(input.text), now)
      return fileId
    } catch (error) {
      // UNIQUE(tenant,sha256) 竞态输方：重读收敛（赢家 file 行同内容）
      if (typeof (error as { code?: string }).code === 'string' && (error as { code: string }).code.includes('SQLITE_CONSTRAINT')) {
        const winner = this.deps.storage
          .prepare<{ file_id: string }>('SELECT file_id FROM boss_agent_knowledge_files WHERE tenant=? AND sha256=?')
          .get(tenant, input.sha256)
        if (winner) return winner.file_id
      }
      throw error
    }
  }
}

interface DbDocRow {
  document_id: string
  tenant: string
  title: string
  source: string | null
  version: number
  status: KnowledgeDocStatus
  failure_code: string | null
  byte_size: number
  space_id: string | null
  created_at: string
  updated_at: string
}

function mapDoc(r: DbDocRow): KnowledgeDocumentView {
  return {
    documentId: r.document_id,
    tenant: r.tenant,
    title: r.title,
    source: r.source,
    version: r.version,
    status: r.status,
    failureCode: r.failure_code,
    byteSize: r.byte_size,
    spaceId: r.space_id ?? null,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  }
}

function isUniqueTitleConflict(error: unknown): boolean {
  const msg = String((error as { message?: string })?.message ?? '')
  return msg.includes('UNIQUE') && msg.includes('boss_agent_knowledge_documents')
}

function makeSnippet(content: string, query: string, radius = 80): string {
  const normalized = query.trim()
  const idx = normalized.length > 0 ? content.indexOf(normalized.slice(0, Math.min(2, normalized.length))) : -1
  const start = Math.max(0, (idx >= 0 ? idx : 0) - 20)
  const body = content.slice(start, start + radius * 2)
  return (start > 0 ? '…' : '') + body + (start + radius * 2 < content.length ? '…' : '')
}

/**
 * RRF 融合（v0.2 §六：k=60；bm25 分与余弦分不同尺度，RRF 天然规避）。
 * hitKey = document_id:chunk_id（同文档同 chunk 的两路命中去重并分，
 * score 取 RRF 和——语义上该 chunk 同时被两路认可，channel=rrf）。
 * 输出行序 = RRF 分降序；totalHits 取两路各自命中的 chunk 去重并集大小（同取回范围口径）。
 */
function fuseRrf(
  ftsRows: readonly SearchRow[],
  vecRows: readonly VectorRow[],
  limit: number,
  query: string,
  vectorMinScore = 0,
): { hits: SearchHit[]; total: number } {
  const RRF_K = 60
  interface Entry {
    row: SearchRow | VectorRow
    ftsRank: number | null
    vecRank: number | null
  }
  const entries = new Map<string, Entry & { vecScore?: number }>()
  ftsRows.forEach((r, i) => {
    entries.set(`${r.document_id}:${r.chunk_id}`, { row: r, ftsRank: i + 1, vecRank: null })
  })
  vecRows.forEach((r, i) => {
    // K2-EVAL-02 任务 3 专项：向量-only 命中须过余弦相关性门槛（vectorMinScore，
    // 默认 0 = 不过滤，W3 基线口径不变）。FTS 佐证的命中不受门槛影响（词面匹配
    // 即相关性证据，bm25 与余弦不同尺度不可共用阈值），其向量融合贡献保留；
    // 余弦分随行保留（vecScore），供门槛复核与检索观测。
    const key = `${r.document_id}:${r.chunk_id}`
    const existing = entries.get(key)
    if (existing) {
      existing.vecRank = i + 1
      existing.vecScore = r.score
      return
    }
    if (r.score < vectorMinScore) return
    entries.set(key, { row: r, ftsRank: null, vecRank: i + 1, vecScore: r.score })
  })
  const scored = [...entries.entries()].map(([key, e]) => {
    let rrf = 0
    if (e.ftsRank !== null) rrf += 1 / (RRF_K + e.ftsRank)
    if (e.vecRank !== null) rrf += 1 / (RRF_K + e.vecRank)
    return { key, e, rrf }
  })
  scored.sort((a, b) => b.rrf - a.rrf)
  const hits = scored
    .filter(({ e }) => {
      // K2-EVAL-02 任务 3 专项：FTS 佐证条目亦须过向量相关性门槛（vectorMinScore>0
      // 时）——防止低余弦噪声文档借词面巧合混入（如库内 Anthropic 译文命中"智能体"
      // 查询）。门槛=0 时此过滤关闭，W3 基线口径不变。
      if (vectorMinScore <= 0) return true
      if (e.ftsRank !== null && e.vecScore === undefined) return true // 纯 FTS 命中（无向量行）
      return (e.vecScore ?? 0) >= vectorMinScore
    })
    .slice(0, limit)
    .map(({ key, e, rrf }) => {
    const r = e.row
    const both = e.ftsRank !== null && e.vecRank !== null
    const chunkRef = `${r.document_id}#v${r.version}:${r.chunk_id}`
    return {
      documentId: r.document_id,
      title: r.title,
      version: r.version,
      chunkRef,
      snippet: makeSnippet(r.content, query),
      content: r.content,
      score: rrf,
      channel: both ? 'rrf' as const : e.ftsRank !== null ? 'fts' as const : 'vector' as const,
      sectionPath: r.section_path,
      page: r.page,
      citationRef: chunkRef,
    }
  })
  return { hits, total: entries.size }
}

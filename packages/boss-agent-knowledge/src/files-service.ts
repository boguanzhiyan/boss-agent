/**
 * K2 原始文件存储 + 异步导入服务（v0.2 §3.1 / §四 0038）。
 *
 * 上传链路（v0.2 裁决）：
 *   校验前置（失败不落任何行）→ 存原始文件（sha256 去重复用）→ 建/复用文档行
 *   （status=queued）→ 建 job（queued）→ 立即返回 documentId。
 *
 * 与 K1 ingest 的关系：K1 ingest 是同步"已解析文本"入口（Agent 工具/测试用）；
 * 本服务是异步"原始文件"入口——文档行先建（queued），chunks 在 Worker 解析
 * 成功后单事务写入。两路共用版本推进语义（同 title 重导 version+1）。
 *
 * NULL 空间语义（v0.2 裁决）：ingestAsync 的 writer 判定——挂空间文档需该空间
 * writer，NULL 空间只需工具级 ingest 权限（canWriteDocument 同口径）。
 */
import { createHash } from 'node:crypto'
import { timeOrderedId } from '@boss-agent/contracts'
import type { BossAgentStorage } from '@boss-agent/storage'
import { assertTrusted, KnowledgeContextError, type TrustedKnowledgeContext } from './context.js'
import { KnowledgeServiceError, type IngestResult, type KnowledgeDocStatus } from './knowledge-service.js'
import { JobRepository, type KnowledgeJobView } from './job-repository.js'
import { SpaceService } from './space-service.js'
import type { KnowledgeAuditHook } from './audit-hook.js'
import { parseWithProvider, ParserProviderError } from './parser-providers.js'
import { encodeVector, type EmbeddingProvider } from './embedding-provider.js'

export interface KnowledgeFilesServiceDeps {
  storage: BossAgentStorage
  now?: () => Date
  /** 上传大小上限（默认 20MB，v0.2 §四"上传限制"）。 */
  maxUploadBytes?: number
  /**
   * W3：EmbeddingProvider（可选——缺省装配时 chunks.embedding 恒 NULL，
   * 检索只走 FTS 关键词通道；文档行 embedding_model/dim 不写）。
   */
  embedding?: EmbeddingProvider
  /**
   * W4 阶段 1（L2）：审计钩子（可选）。listJobs() 的空间边界拒绝写
   * search.denied-space；拒绝结论不依赖钩子成败（同 get() 口径）。
   */
  audit?: KnowledgeAuditHook
}

export interface IngestAsyncInput {
  title: string
  source: string | null
  bytes: Uint8Array
  filename: string
  mime: string | null
  /** 目标空间；null/undefined = 租户公共（NULL 空间语义）。 */
  spaceId?: string | null
}

export interface IngestAsyncResult extends IngestResult {
  jobId: string
  status: KnowledgeDocStatus
}

export interface WorkerProcessResult {
  jobId: string
  documentId: string
  outcome: 'succeeded' | 'failed'
  failureCode: string | null
  durationMs: number | null
}

export type KnowledgeFileErrorCode =
  | 'kb-file-missing'
  | 'kb-title-invalid'
  | 'kb-type-rejected'
  | 'kb-payload-too-large'
  | 'kb-space-forbidden'
  | 'kb-not-found'
  | 'kb-parser-unavailable'
  | 'kb-unsupported-type'
  | 'kb-parse-failed'
  | 'kb-encoding-invalid'
  | 'kb-content-empty'
  | 'kb-content-too-large'
  | 'kb-embedding-unavailable'
  | 'kb-embedding-dim-mismatch'
  | 'kb-embedding-empty'

export class KnowledgeFileError extends Error {
  constructor(readonly code: KnowledgeFileErrorCode, message: string) {
    super(message)
    this.name = 'KnowledgeFileError'
  }
}

const DEFAULT_MAX_UPLOAD_BYTES = 20 * 1024 * 1024
/** v0.2 §四上传限制：扩展名白名单（mime 双校验在路由边界做）。 */
export const ALLOWED_UPLOAD_EXTENSIONS = new Set(['.pdf', '.docx', '.xlsx', '.xls', '.csv', '.md', '.markdown', '.txt', '.html', '.htm'])

export class KnowledgeFilesService {
  private readonly now: () => Date
  private readonly maxUploadBytes: number
  private readonly jobs: JobRepository
  /** P0-2:与异步路径共用既有文档行空间写权限判定（SpaceService 谓词,零构造成本）。 */
  private readonly spaces: SpaceService

  constructor(private readonly deps: KnowledgeFilesServiceDeps) {
    this.now = deps.now ?? (() => new Date())
    this.maxUploadBytes = deps.maxUploadBytes ?? DEFAULT_MAX_UPLOAD_BYTES
    this.jobs = new JobRepository({ storage: deps.storage, now: this.now })
    this.spaces = new SpaceService({ storage: deps.storage, now: this.now })
  }

  /**
   * 异步导入入口（HTTP multipart 与 Agent 工具共用）。
   * 校验前置：类型/大小拒绝即 4xx 语义（抛 KnowledgeFileError），零行落库。
   */
  ingestAsync(ctx: TrustedKnowledgeContext, input: IngestAsyncInput): IngestAsyncResult {
    assertTrusted(ctx)
    if (!ctx.hasPermission('knowledge:ingest')) {
      throw new KnowledgeContextError('缺少 knowledge:ingest 权限')
    }
    // 校验前置 1：大小（存文件之前，失败不产生任何行）
    if (input.bytes.length === 0) throw new KnowledgeFileError('kb-file-missing', '文件为空')
    if (input.bytes.length > this.maxUploadBytes) {
      throw new KnowledgeFileError('kb-payload-too-large', `上传超过 ${this.maxUploadBytes} 字节上限`)
    }
    // 校验前置 2：标题与扩展名白名单
    const title = input.title?.trim()
    if (!title || title.length > 200) throw new KnowledgeFileError('kb-title-invalid', 'title 必填且 ≤200 字')
    const ext = extensionOf(input.filename)
    if (!ALLOWED_UPLOAD_EXTENSIONS.has(ext)) {
      throw new KnowledgeFileError('kb-type-rejected', `扩展名仅支持 ${[...ALLOWED_UPLOAD_EXTENSIONS].join('/')}`)
    }
    // 校验前置 3：目标空间写权限（挂空间文档需该空间 writer；NULL 空间仅工具级 ingest）
    if (input.spaceId != null) {
      const writer = this.deps.storage
        .prepare<{ c: number }>(
          "SELECT count(*) AS c FROM boss_agent_knowledge_space_members WHERE space_id=? AND subject=? AND role='writer'",
        )
        .get(input.spaceId, ctx.subject)!
      if (writer.c === 0) throw new KnowledgeFileError('kb-space-forbidden', '写入空间文档需要该空间 writer 角色')
    }

    const now = this.now().toISOString()
    const fileSha = createHash('sha256').update(input.bytes).digest('hex')

    // W4 L2 批复方案 A：storeFile / upsertQueuedDocument / jobs.create 三步在
    // **同一事务**内完成，asset.ingested 审计也在事务内发射——审计写失败→整体
    // 回滚→业务零行（业务与审计原子一致）。内层事务（upsertQueuedDocument）
    // 因 transaction 可重入自动加入本事务，内部流程零重构。
    // 权限校验仍在事务外（校验失败本就不落任何行）。
    return this.deps.storage.transaction((): IngestAsyncResult => {
      // 存原始文件：同租户同 sha256 复用既有行（UNIQUE(tenant,sha256) 兜底并发）
      const fileId = this.storeFile(ctx.tenant, input.bytes, fileSha, input.mime, input.filename, now)
      // 建/复用文档行（status=queued；同 title 推进 version 语义与 K1 ingest 一致）
      const { documentId, reused, version } = this.upsertQueuedDocument(ctx, title, input.source, input.bytes.length, fileId, input.spaceId ?? null, now)
      // 建 job
      const job = this.jobs.create({ documentId, fileId })
      // 审计事实（事务内，fail-closed 同空间审计）
      this.deps.audit?.assetIngested({
        tenant: ctx.tenant,
        subject: ctx.subject,
        documentId,
        version,
        jobId: job.jobId,
        reused,
      })
      return { documentId, version, reused, jobId: job.jobId, status: 'queued' }
    })
  }

  /** 重试（= 新 job，v0.2 裁决）：文档存在且最近 job 为 failed 才允许。 */
  retry(ctx: TrustedKnowledgeContext, documentId: string): KnowledgeJobView {
    assertTrusted(ctx)
    if (!ctx.hasPermission('knowledge:ingest')) {
      throw new KnowledgeContextError('缺少 knowledge:ingest 权限')
    }
    const doc = this.deps.storage
      .prepare<{ space_id: string | null; status: KnowledgeDocStatus; file_id: string | null }>(
        'SELECT space_id, status, file_id FROM boss_agent_knowledge_documents WHERE document_id=? AND tenant=?',
      )
      .get(documentId, ctx.tenant)
    if (!doc) throw new KnowledgeServiceError('kb-not-found', '文档不存在')
    if (doc.status !== 'failed') {
      throw new KnowledgeServiceError('kb-state-conflict', '仅 failed 状态的文档可重试')
    }
    if (doc.space_id != null) {
      const writer = this.deps.storage
        .prepare<{ c: number }>(
          "SELECT count(*) AS c FROM boss_agent_knowledge_space_members WHERE space_id=? AND subject=? AND role='writer'",
        )
        .get(doc.space_id, ctx.subject)!
      if (writer.c === 0) throw new KnowledgeServiceError('kb-space-forbidden', '重试空间文档需要该空间 writer 角色')
    }
    // W4 阶段 0（L1）：file_id=NULL 的历史 sync 文档失败态可重试——
    // 重试 = reembed job（NULL 透传），从现有 chunks 重嵌；有 file_id 走既有 reparse。
    if (doc.file_id == null) {
      const hasChunks = this.deps.storage
        .prepare<{ c: number }>('SELECT count(*) AS c FROM boss_agent_knowledge_chunks WHERE document_id=?')
        .get(documentId)!
      if (hasChunks.c === 0) {
        throw new KnowledgeServiceError('kb-state-conflict', '文档无原始文件且无 chunks，无法重试')
      }
    }
    const job = this.jobs.retry(documentId, doc.file_id as string)
    // 文档行回 queued（最新索引态语义）
    this.deps.storage
      .prepare("UPDATE boss_agent_knowledge_documents SET status='queued', failure_code=NULL, updated_at=? WHERE document_id=? AND tenant=?")
      .run(this.now().toISOString(), documentId, ctx.tenant)
    return job
  }

  /** 文档的 job 历史（前端轮询走这里）。 */
  listJobs(ctx: TrustedKnowledgeContext, documentId: string): KnowledgeJobView[] {
    assertTrusted(ctx)
    // P2.2（W4 阶段 2 提交 4）：GET 口径统一 read（治理层 getKnowledgeDocument 同口径）
    if (!ctx.hasPermission('knowledge:read')) {
      throw new KnowledgeContextError('缺少 knowledge:read 权限')
    }
    const doc = this.deps.storage
      .prepare<{ space_id: string | null }>('SELECT space_id FROM boss_agent_knowledge_documents WHERE document_id=? AND tenant=?')
      .get(documentId, ctx.tenant)
    if (!doc) throw new KnowledgeServiceError('kb-not-found', '文档不存在')
    if (doc.space_id != null) {
      const member = this.deps.storage
        .prepare<{ c: number }>('SELECT count(*) AS c FROM boss_agent_knowledge_space_members WHERE space_id=? AND subject=?')
        .get(doc.space_id, ctx.subject)!
      if (member.c === 0) {
        // L2：空间边界拒绝独立成事件（同 get() 口径；拒绝不因审计变放行）
        try {
          this.deps.audit?.searchDeniedSpace({ tenant: ctx.tenant, subject: ctx.subject, documentId, spaceId: doc.space_id })
        } catch (auditError) {
          throw auditError instanceof Error ? auditError : new Error(String(auditError))
        }
        throw new KnowledgeServiceError('kb-not-found', '文档不存在')
      }
    }
    return this.jobs.listByDocument(documentId)
  }

  // ── Worker 侧（纯计算 + 单事务写索引；不做权限判定，v0.2 §3.1 约束 5）──

  /**
   * 处理单个 job：抢租约 → 解析 → 切分+定位 → 单事务写 chunks+FTS(+向量) → succeed。
   * 失败：job=failed + failure_code + 文档行 status=failed（调用方负责审计
   * knowledge.asset.process_failed——本方法只管状态机）。
   * 返回 null = 无可处理任务或租约被抢。
   */
  async processNextJob(tick?: (phase: 'parse' | 'chunk' | 'embed' | 'write', startedAt: number) => void): Promise<WorkerProcessResult | null> {
    const job = this.jobs.nextQueued()
    if (!job) return null
    if (!this.jobs.tryAcquire(job.jobId)) return null
    const startedAt = this.now().getTime()
    // W4 阶段 0（L1 组合方案·存量侧）：file_id=NULL 即 chunk_reembed job——
    // 保留现有 chunks/FTS 行原样,只对 content 重跑 embedding 并原位 UPDATE
    // 向量列与文档行 embedding 元数据。与 source_reparse（重解析重切分）是
    // 两个不同操作,不混用（批复裁决）。P1-1 租约守卫/fencing 与既有路径同款。
    if (job.fileId === null || job.fileId === undefined) return this.processReembedJob(job, tick, startedAt)
    try {
      const file = this.deps.storage
        .prepare<{ content: Uint8Array; mime: string; filename: string }>('SELECT content, mime, filename FROM boss_agent_knowledge_files WHERE file_id=?')
        .get(job.fileId)
      if (!file) throw new KnowledgeFileError('kb-not-found', `原始文件缺失：${job.fileId}`)
      const doc = this.deps.storage
        .prepare<{ title: string; source: string | null }>('SELECT title, source FROM boss_agent_knowledge_documents WHERE document_id=?')
        .get(job.documentId)
      if (!doc) throw new KnowledgeFileError('kb-not-found', `文档缺失：${job.documentId}`)

      const parseStart = this.now().getTime()
      tick?.('parse', parseStart)
      // 扩展名判定：原始文件名优先，mime 兜底（Worker 侧无 filename 参数场景）
      const ext = extensionOf(file.filename || '') || extensionFromMimeOrName(file.mime)
      const parsed = await parseWithProvider(file.content, ext, file.mime)

      const chunkStart = this.now().getTime()
      tick?.('chunk', chunkStart)
      const { chunkText, chunkId } = await import('./chunker.js')
      const { tokenizeForIndex } = await import('./tokenizer.js')
      const chunks = chunkText(parsed.text)

      // W3：批量向量化在单事务之前（v0.2 §五约束 4"半索引"防护——embedding 失败
      // 时关键词索引也不落，整体失败可重试，不出现 FTS 命中而向量缺失的文档）
      const embedStart = this.now().getTime()
      tick?.('embed', embedStart)
      const embedding = this.deps.embedding
      const vectors = embedding ? await embedding.embed(chunks.map((c) => c.content)) : null
      const embeddingMeta = embedding ? { model: embedding.model, dim: embedding.dimensions } : null

      const writeStart = this.now().getTime()
      tick?.('write', writeStart)
      // 单事务：租约复核（P1-1,事务首部）+ chunks+FTS+向量 原子替换 + 文档行 indexed +
      // job succeeded（v0.2 §3.1 约束 4 的"半索引"防护：任何一步失败整体回滚）。
      // 租约四项复核与索引写入同一 BEGIN IMMEDIATE——过期接管方推进索引后,本事务
      // 整体回滚,僵尸 Worker 不可能覆盖新版本（fencingOnLeaseLost 由事务内短路抛出）。
      const version = this.currentVersion(job.documentId)
      const leaseLost = this.deps.storage.transaction(() => {
        if (!this.jobs.stillHoldsLease(job.jobId)) return true // 复核失败：rollback 并丢弃结果
        // 先删旧索引/旧 chunks（P1-1 契约：先删索引后删行；向量随 chunk 行同事务覆盖）
        for (const r of this.deps.storage
          .prepare<{ rowid: number }>('SELECT rowid FROM boss_agent_knowledge_chunks WHERE document_id=?')
          .all(job.documentId)) {
          this.deps.storage.prepare('DELETE FROM boss_agent_knowledge_fts WHERE rowid=?').run(r.rowid)
        }
        this.deps.storage.prepare('DELETE FROM boss_agent_knowledge_chunks WHERE document_id=?').run(job.documentId)
        chunks.forEach((chunk, i) => {
          const cid = chunkId(job.documentId, version, chunk.seq)
          const anchor = locateSection(parsed.sections, chunk.content)
          const vecBlob = vectors ? encodeVector(vectors[i]!) : null
          const row = this.deps.storage
            .prepare(
              'INSERT INTO boss_agent_knowledge_chunks (chunk_id,document_id,tenant,seq,content,indexed_content,section_path,page,embedding) VALUES (?,?,?,?,?,?,?,?,?)',
            )
            .run(cid, job.documentId, this.tenantOf(job.documentId), chunk.seq, chunk.content, tokenizeForIndex(chunk.content), anchor?.sectionPath ?? null, anchor?.page ?? null, vecBlob)
          this.deps.storage
            .prepare('INSERT INTO boss_agent_knowledge_fts (rowid, indexed_content) VALUES (?,?)')
            .run(row.lastInsertRowid, tokenizeForIndex(chunk.content))
        })
        this.deps.storage
          .prepare("UPDATE boss_agent_knowledge_documents SET status='indexed', failure_code=NULL, content_sha256=?, updated_at=?, parser_version=?, embedding_model=?, embedding_dim=? WHERE document_id=?")
          .run(parsed.sha256, this.now().toISOString(), parserVersionOf(ext), embeddingMeta?.model ?? null, embeddingMeta?.dim ?? null, job.documentId)
        this.jobs.succeed(job.jobId, {
          parse_ms: chunkStart - parseStart,
          chunk_ms: embedStart - chunkStart,
          embed_ms: writeStart - embedStart,
          write_ms: this.now().getTime() - writeStart,
        })
        // 清理同文档旧 succeeded 行（job 表不无限增长，v0.2 裁决）
        this.jobs.pruneSucceededExcept(job.documentId, job.jobId)
        return false
      })
      if (leaseLost) {
        // 契约：租约已失 → 结果整体丢弃,返回 lease-lost 失败语义（非 failure_code 计数的解析失败;
        // job 已由接管方处置,这里不再写 job/文档行）
        return { jobId: job.jobId, documentId: job.documentId, outcome: 'failed', failureCode: 'kb-lease-lost', durationMs: this.now().getTime() - startedAt }
      }
      return { jobId: job.jobId, documentId: job.documentId, outcome: 'succeeded', failureCode: null, durationMs: this.now().getTime() - startedAt }
    } catch (error) {
      const code = error instanceof ParserProviderError
        ? error.code
        : error instanceof KnowledgeFileError
          ? error.code
          : 'kb-parse-failed'
      // P1-1:租约复核先于任何终态写（fail 会清掉 lease_owner,复核必须在其前）——
      // job fail 与文档行 failed 回写同一事务,僵尸 Worker（租约已被接管）不留下
      // 任何 failed 痕迹（接管方处理中的文档不被打成 failed）
      const stillOurs = this.deps.storage.transaction(() => {
        if (!this.jobs.stillHoldsLease(job.jobId)) return false
        this.jobs.fail(job.jobId, code)
        this.deps.storage
          .prepare("UPDATE boss_agent_knowledge_documents SET status='failed', failure_code=?, updated_at=? WHERE document_id=?")
          .run(code, this.now().toISOString(), job.documentId)
        return true
      })
      if (!stillOurs) {
        return { jobId: job.jobId, documentId: job.documentId, outcome: 'failed', failureCode: 'kb-lease-lost', durationMs: this.now().getTime() - startedAt }
      }
      return { jobId: job.jobId, documentId: job.documentId, outcome: 'failed', failureCode: code, durationMs: this.now().getTime() - startedAt }
    }
  }

  /** 租约过期回置（Worker tick 前置；返回回置条数供审计）。 */
  /**
   * W4 阶段 0（L1 组合方案·存量侧）：chunk_reembed job 处理——历史 sync 文档
   * （无原始文件）按现有 chunks 重生成向量。语义（批复验收断言 2/3）：
   * - chunks/FTS 行**原样保留**（不删不改不重切分），只对 content 重跑 embed
   *   并原位 UPDATE chunks.embedding + 文档行 embedding_model/dim——
   *   重建前后 FTS 可检索性不变（断言 3）。
   * - embed 失败 → job failed + 文档行 failed + failure_code（不静默跳过,
   *   断言 2）；chunks/FTS/旧向量不动（无删除即无需回滚保护——与 source_reparse
   *   的"单事务整体回滚"不同,reembed 本就不删行）。
   * - P1-1 守卫原样：写事务首部 stillHoldsLease 复核,僵尸 Worker 整体丢弃。
   */
  private async processReembedJob(
    job: KnowledgeJobView,
    tick?: (phase: 'parse' | 'chunk' | 'embed' | 'write', startedAt: number) => void,
    startedAt?: number,
  ): Promise<WorkerProcessResult> {
    const t0 = startedAt ?? this.now().getTime()
    try {
      const doc = this.deps.storage
        .prepare<{ title: string }>('SELECT title FROM boss_agent_knowledge_documents WHERE document_id=?')
        .get(job.documentId)
      if (!doc) throw new KnowledgeFileError('kb-not-found', `文档缺失：${job.documentId}`)
      const embedding = this.deps.embedding
      if (!embedding) throw new KnowledgeFileError('kb-embedding-unavailable', 'reembed job 需要装配 EmbeddingProvider')
      const chunks = this.deps.storage
        .prepare<{ chunk_id: string; content: string }>(
          'SELECT chunk_id, content FROM boss_agent_knowledge_chunks WHERE document_id=? ORDER BY seq',
        )
        .all(job.documentId)
      if (chunks.length === 0) throw new KnowledgeFileError('kb-content-empty', '无可重嵌的 chunks 行')

      tick?.('embed', this.now().getTime())
      const vectors = await embedding.embed(chunks.map((c) => c.content))

      tick?.('write', this.now().getTime())
      const leaseLost = this.deps.storage.transaction(() => {
        if (!this.jobs.stillHoldsLease(job.jobId)) return true
        for (let i = 0; i < chunks.length; i++) {
          this.deps.storage
            .prepare('UPDATE boss_agent_knowledge_chunks SET embedding=? WHERE chunk_id=? AND document_id=?')
            .run(encodeVector(vectors[i]!), chunks[i]!.chunk_id, job.documentId)
        }
        this.deps.storage
          .prepare("UPDATE boss_agent_knowledge_documents SET status='indexed', failure_code=NULL, embedding_model=?, embedding_dim=?, updated_at=? WHERE document_id=?")
          .run(embedding.model, embedding.dimensions, this.now().toISOString(), job.documentId)
        this.jobs.succeed(job.jobId, { embed_ms: this.now().getTime() - t0 })
        this.jobs.pruneSucceededExcept(job.documentId, job.jobId)
        return false
      })
      if (leaseLost) {
        return { jobId: job.jobId, documentId: job.documentId, outcome: 'failed', failureCode: 'kb-lease-lost', durationMs: this.now().getTime() - t0 }
      }
      return { jobId: job.jobId, documentId: job.documentId, outcome: 'succeeded', failureCode: null, durationMs: this.now().getTime() - t0 }
    } catch (error) {
      const code = error instanceof KnowledgeFileError ? error.code : 'kb-parse-failed'
      const stillOurs = this.deps.storage.transaction(() => {
        if (!this.jobs.stillHoldsLease(job.jobId)) return false
        this.jobs.fail(job.jobId, code)
        // 文档行 failed 回写不改 content/chunks/FTS——FTS 可检索性保留（断言 3）
        this.deps.storage
          .prepare("UPDATE boss_agent_knowledge_documents SET status='failed', failure_code=?, updated_at=? WHERE document_id=?")
          .run(code, this.now().toISOString(), job.documentId)
        return true
      })
      if (!stillOurs) {
        return { jobId: job.jobId, documentId: job.documentId, outcome: 'failed', failureCode: 'kb-lease-lost', durationMs: this.now().getTime() - t0 }
      }
      return { jobId: job.jobId, documentId: job.documentId, outcome: 'failed', failureCode: code, durationMs: this.now().getTime() - t0 }
    }
  }

  /** 租约过期回置（Worker tick 前置；返回回置条数供审计）。 */
  reclaimExpiredJobs(): number {
    return this.jobs.reclaimExpired()
  }

  // ── 内部 ──

  private storeFile(tenant: string, bytes: Uint8Array, sha256: string, mime: string | null, filename: string, now: string): string {
    const existing = this.deps.storage
      .prepare<{ file_id: string; filename: string; mime: string | null }>('SELECT file_id, filename, mime FROM boss_agent_knowledge_files WHERE tenant=? AND sha256=?')
      .get(tenant, sha256)
    if (existing) {
      // P2.4（W4 阶段 2 提交 6）：去重复用时不沿用首次 filename——扩展名决定
      // Worker 解析器选择（同内容先传 .txt 再传 .pdf，沿用 .txt 会按文本解析
      // PDF 字节=垃圾索引）。复用时以最新上传的 filename/mime 为准（内容
      // sha256 相同，更新仅影响解析器选择元数据，不影响去重正确性）。
      if (existing.filename !== filename || existing.mime !== (mime ?? 'application/octet-stream')) {
        this.deps.storage
          .prepare('UPDATE boss_agent_knowledge_files SET filename=?, mime=? WHERE file_id=? AND tenant=?')
          .run(filename, mime ?? 'application/octet-stream', existing.file_id, tenant)
      }
      return existing.file_id
    }
    const fileId = timeOrderedId(this.now().getTime())
    try {
      this.deps.storage
        .prepare('INSERT INTO boss_agent_knowledge_files (file_id,tenant,sha256,mime,byte_size,filename,content,created_at) VALUES (?,?,?,?,?,?,?,?)')
        .run(fileId, tenant, sha256, mime ?? 'application/octet-stream', bytes.length, filename, bytes, now)
      return fileId
    } catch (error) {
      // UNIQUE(tenant,sha256) 并发竞态输方 → 复用赢家行
      const winner = this.deps.storage
        .prepare<{ file_id: string }>('SELECT file_id FROM boss_agent_knowledge_files WHERE tenant=? AND sha256=?')
        .get(tenant, sha256)
      if (winner) return winner.file_id
      throw error
    }
  }

  /**
   * 建/复用文档行（K1-V2-AUDIT-FIX P0-2）:
   * - 单事务包裹「查既有行 → 权限判定 → 更新/插入」,防止 TOCTOU（检查与更新
   *   之间空间归属被并发改写——BEGIN IMMEDIATE 写锁下读-判-写串行化）。
   * - 复用既有行时按**该行当前 space_id** 判 writer（requireExistingDocumentWriter,
   *   与 K1 sync ingest 同一谓词）;无权限 kb-space-forbidden,零行变更。
   * - 禁止隐式搬移:既有行已挂空间且输入 spaceId 指向另一空间 → 拒绝
   *   （显式搬移只能走 attachDocument 双 writer 路径）;输入 null 保持原归属。
   */
  private upsertQueuedDocument(
    ctx: TrustedKnowledgeContext,
    title: string,
    source: string | null,
    byteSize: number,
    fileId: string,
    spaceId: string | null,
    now: string,
  ): { documentId: string; reused: boolean; version: number } {
    return this.deps.storage.transaction(() => {
      const existing = this.deps.storage
        .prepare<{ document_id: string; version: number; space_id: string | null }>(
          'SELECT document_id, version, space_id FROM boss_agent_knowledge_documents WHERE tenant=? AND title=?',
        )
        .get(ctx.tenant, title)
      if (existing) {
        // P0-2:按既有行当前空间判写权限（覆盖公共文档只需 ingest——入口已现判）
        this.spaces.requireExistingDocumentWriter(ctx, existing.space_id)
        // 禁止隐式跨空间搬移:既有行已挂 A 空间,输入指向 B → 拒绝
        if (existing.space_id != null && spaceId != null && spaceId !== existing.space_id) {
          throw new KnowledgeFileError('kb-space-forbidden', '同标题重导不能隐式跨空间搬移；请先卸接或使用空间管理入口')
        }
        // 同 title 重导：version+1，文档行回 queued 等待 Worker 出新版（旧版持续可检索，v0.2 §五）
        const nextVersion = existing.version + 1
        this.deps.storage
          .prepare("UPDATE boss_agent_knowledge_documents SET status='queued', failure_code=NULL, version=?, source=?, byte_size=?, file_id=?, space_id=COALESCE(?, space_id), updated_at=? WHERE document_id=? AND tenant=?")
          .run(nextVersion, source, byteSize, fileId, spaceId, now, existing.document_id, ctx.tenant)
        return { documentId: existing.document_id, reused: true, version: nextVersion }
      }
      const documentId = timeOrderedId(this.now().getTime())
      try {
        this.deps.storage
          .prepare(
            "INSERT INTO boss_agent_knowledge_documents (document_id,tenant,title,source,version,status,failure_code,content_text,content_sha256,byte_size,space_id,file_id,created_by,created_at,updated_at) VALUES (?,?,?,?,1,'queued',NULL,'','pending',?,?,?,?,?,?)",
          )
          .run(documentId, ctx.tenant, title, source, byteSize, spaceId, fileId, ctx.subject, now, now)
        return { documentId, reused: false, version: 1 }
      } catch (error) {
        // UNIQUE(tenant,title) 并发竞态输方 → 事务内重读既有行,按同一权限规则判定
        // （此时空间归属可能是赢家的——按赢家行当前 space_id 判,不过即拒绝）
        const winner = this.deps.storage
          .prepare<{ document_id: string; version: number; space_id: string | null }>(
            'SELECT document_id, version, space_id FROM boss_agent_knowledge_documents WHERE tenant=? AND title=?',
          )
          .get(ctx.tenant, title)
        if (winner) {
          this.spaces.requireExistingDocumentWriter(ctx, winner.space_id)
          if (winner.space_id != null && spaceId != null && spaceId !== winner.space_id) {
            throw new KnowledgeFileError('kb-space-forbidden', '同标题重导不能隐式跨空间搬移；请先卸接或使用空间管理入口')
          }
          this.deps.storage
            .prepare("UPDATE boss_agent_knowledge_documents SET status='queued', failure_code=NULL, source=?, byte_size=?, file_id=?, space_id=COALESCE(?, space_id), updated_at=? WHERE document_id=? AND tenant=?")
            .run(source, byteSize, fileId, spaceId, now, winner.document_id, ctx.tenant)
          return { documentId: winner.document_id, reused: true, version: winner.version }
        }
        throw error
      }
    })
  }

  private currentVersion(documentId: string): number {
    return this.deps.storage
      .prepare<{ version: number }>('SELECT version FROM boss_agent_knowledge_documents WHERE document_id=?')
      .get(documentId)?.version ?? 1
  }

  private tenantOf(documentId: string): string {
    return this.deps.storage
      .prepare<{ tenant: string }>('SELECT tenant FROM boss_agent_knowledge_documents WHERE document_id=?')
      .get(documentId)!.tenant
  }
}

/**
 * chunk → 定位锚：取 chunk 首行在 sections 文本中做顺序包含匹配（文档序首个
 * 命中者胜）。chunkText 合段/裁边后内容不再逐字符对应 parsed.text，因此用
 * "首行片段"锚定而非字符偏移；匹配不到（跨节合段/页眉页脚重文）回退 NULL
 * 定位列——best-effort，不影响检索主链路。
 */
function locateSection(
  sections: readonly { sectionPath?: string; page?: number; text: string }[] | undefined,
  chunkContent: string,
): { sectionPath?: string; page?: number } | undefined {
  if (!sections || sections.length === 0) return undefined
  const snippet = chunkContent.split('\n', 1)[0]?.trim() ?? ''
  if (snippet.length === 0) return undefined
  for (const section of sections) {
    if (section.text.includes(snippet)) {
      return { sectionPath: section.sectionPath, page: section.page }
    }
  }
  return undefined
}

function parserVersionOf(ext: string): string {
  return `parser:${ext.replace('.', '')}:v1`
}

function extensionOf(filename: string): string {
  const idx = filename.lastIndexOf('.')
  return idx >= 0 ? filename.slice(idx).toLowerCase() : ''
}

function extensionFromMimeOrName(mime: string): string {
  const map: Record<string, string> = {
    'application/pdf': '.pdf',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document': '.docx',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': '.xlsx',
    'application/vnd.ms-excel': '.xls',
    'text/markdown': '.md',
    'text/plain': '.txt',
    'text/html': '.html',
    'text/csv': '.csv',
  }
  return map[mime.toLowerCase()] ?? '.txt'
}

/**
 * K2 W3 全量重建索引任务（v0.2 §五/§十一：Embedding 维度/模型变更导致索引
 * 失效 → 文档行记录 model+dim；变更即触发全量重建 job）。
 *
 * 职责与边界：
 * - 判定哪些文档的 embedding 元数据与当前 provider 不一致（model 或 dim 任一
 *   不同，或为 NULL——历史行/禁用期行），为它们重提 job（= 既有 retry 语义：
 *   新 job、原文档同 file_id，不重复上传/存储）。
 * - 重建走既有 KnowledgeWorker 通道（租约/失败重试/审计全套复用）——不新建
 *   第二套 worker。
 * - "避免重建过程中出现半成品索引"（任务约束）：单文档粒度上重建走
 *   processNextJob 的单事务原子替换（旧版本持续可检索）；全局粒度上本文档
 *   只重提 job 不批量改写，重建中检索到的文档要么是旧模型向量要么是新模型
 *   向量（按各自文档行 embedding_dim 解码），不存在跨文档混维检索——
 *   向量检索的余弦计算按**查询向量维度**过滤 chunk（维度不符的 chunk 跳过
 *   不计分），混合模型期间各文档向量互不干扰。
 * - 每文档重建完成时文档行 embedding_model/dim 更新为新值；全部重建完成后
 *   stale 判定归零。幂等：重跑只补漏（仍 stale 的文档）。
 *
 * 触发方式：装配层（capability-api composition）在启动时/配置变更时调用
 * planRebuild → jobs 落库 → 既有 Worker 自然消化。本包不提供定时器。
 */
import type { BossAgentStorage } from '@boss-agent/storage'
import { timeOrderedId } from '@boss-agent/contracts'
import type { EmbeddingProvider } from './embedding-provider.js'

export interface RebuildPlanResult {
  /** 需要重建的文档数（即本次新提的 job 数）。 */
  planned: number
  /** 与当前 provider 一致、无需重建的文档数。 */
  skipped: number
  /** 新提 job 的 documentId 列表（运维/审计可读）。 */
  documentIds: string[]
  /** W4 阶段 0（L1 组合方案）：有 file_id → source_reparse jobs 数。 */
  reparsePlanned: number
  /** 无 file_id（历史 sync 文档）→ chunk_reembed jobs 数。 */
  reembedPlanned: number
  /** 既无 file_id 又无 chunks 的行（防御性列出——不伪造成功，装配层必须明示）。 */
  unrecoverable: string[]
}

export class RebuildIndexService {
  constructor(private readonly deps: { storage: BossAgentStorage; now?: () => Date }) {
    this.now = deps.now ?? (() => new Date())
  }

  private readonly now: () => Date

  /**
   * 比对全库文档行的 embedding_model/embedding_dim 与当前 provider，
   * 对不一致者按既有 retry 语义重提 job（新 job、attempt 从 1 计）。
   *
   * W4 阶段 0（L1 组合方案·存量侧）——两类重建操作分派（批复：不能混为一谈）：
   * - file_id 非空 → source_reparse job（既有形态，Worker 从原始文件重解析）
   * - file_id 为空（历史 sync 文档）→ chunk_reembed job（migration 0042 已将
   *   jobs.file_id 放宽为可空；file_id IS NULL = reembed——保留 chunks/FTS 只重嵌向量）
   * - 既无 file_id 又无 chunks → 计入 unrecoverable 不提 job（装配层必须明示，
   *   不静默跳过、不伪造成功）
   *
   * 幂等：已有未终态 job（queued/parsing）的文档跳过（Worker 在途）。
   */
  planRebuild(provider: EmbeddingProvider): RebuildPlanResult {
    const rows = this.deps.storage
      .prepare<{ document_id: string; embedding_model: string | null; embedding_dim: number | null; file_id: string | null }>(
        'SELECT document_id, embedding_model, embedding_dim, file_id FROM boss_agent_knowledge_documents',
      )
      .all()
    const stale = rows.filter(
      (r) => r.embedding_model !== provider.model || r.embedding_dim !== provider.dimensions,
    )
    const result: RebuildPlanResult = {
      planned: 0,
      skipped: rows.length - stale.length,
      documentIds: [],
      reparsePlanned: 0,
      reembedPlanned: 0,
      unrecoverable: [],
    }
    for (const doc of stale) {
      // L1 组合方案：历史 sync 文档（无 file_id）按现有 chunks 重嵌；无 chunks 则不可重建
      if (doc.file_id === null) {
        const hasChunks = this.deps.storage
          .prepare<{ c: number }>('SELECT count(*) AS c FROM boss_agent_knowledge_chunks WHERE document_id=?')
          .get(doc.document_id)!
        if (hasChunks.c === 0) {
          result.unrecoverable.push(doc.document_id)
          continue
        }
      }
      // 幂等：已有未终态 job 的文档跳过（Worker 在途）
      const inFlight = this.deps.storage
        .prepare<{ c: number }>(
          "SELECT count(*) AS c FROM boss_agent_knowledge_jobs WHERE document_id=? AND status IN ('queued','parsing')",
        )
        .get(doc.document_id)!
      if (inFlight.c > 0) continue
      const now = this.now().toISOString()
      const jobId = timeOrderedId(this.now().getTime())
      const tenant = this.deps.storage
        .prepare<{ tenant: string }>('SELECT tenant FROM boss_agent_knowledge_documents WHERE document_id=?')
        .get(doc.document_id)!.tenant
      // reembed job 行 file_id=NULL（0042 已放宽；Worker 以 NULL 判定 reembed 分支）
      const jobFileId = doc.file_id
      this.deps.storage
        .prepare(
          `INSERT INTO boss_agent_knowledge_jobs (job_id,tenant,document_id,file_id,status,attempt,created_at,updated_at)
           VALUES (?, ?, ?, ?, 'queued', 1, ?, ?)`,
        )
        .run(jobId, tenant, doc.document_id, jobFileId, now, now)
      result.planned += 1
      result.documentIds.push(doc.document_id)
      if (doc.file_id === null) result.reembedPlanned += 1
      else result.reparsePlanned += 1
    }
    return result
  }
}

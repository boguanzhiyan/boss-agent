/**
 * K2 EmbeddingProvider（v0.2 §五）：向量化 Adapter（P1 只建 ParserProvider 和
 * EmbeddingProvider 两个 Adapter，reranker 等其余推迟到 P2）。
 *
 * 接口：`(texts: string[]) => Promise<Float32Array[]>`——与 ParserProvider 同构
 * 的最小抽象；实现只有一个 OpenAI 兼容 /v1/embeddings 客户端（对齐 demo app
 * 的 OpenAI 兼容协议，apps/ai-text-to-speech/src/clients.ts 先例）。
 *
 * 错误分类沿用推理结果三分类语义（失败码走 KnowledgeFileError）：
 * - kb-embedding-unavailable：超时/网络中断/5xx/非法响应（服务侧不可用）
 * - kb-embedding-dim-mismatch：返回维度与配置不符（配置错误，fail-fast）
 * - kb-embedding-empty：空文本批量（调用方前置校验，防御性）
 *
 * 安全约束：apiKey 只进 Authorization 头，不进日志/审计/Agent 视图；错误消息
 * 只含状态码与响应片段截断（不含 key）。
 */
import { KnowledgeFileError } from './files-service.js'

export interface EmbeddingProvider {
  /** 供应商标识（记入文档行 embedding_model；维度/模型变更 = 全量重建索引的判定依据）。 */
  readonly model: string
  /** 向量维度（记入文档行 embedding_dim）。 */
  readonly dimensions: number
  /** 批量向量化：返回顺序与输入一一对应（float32 紧凑数组）。 */
  embed(texts: string[]): Promise<Float32Array[]>
}

export interface EmbeddingProviderConfig {
  /** OpenAI 兼容 /v1/embeddings 基址（如 https://ark.cn-beijing.volces.com/api/v3）。 */
  baseUrl: string
  apiKey: string
  model: string
  /** 期望维度（返回不匹配即 kb-embedding-dim-mismatch，fail-fast 防脏索引）。 */
  dimensions: number
  timeoutMs?: number
  /** 单次请求最大文本条数（超限自动分批；缺省 16）。 */
  maxBatchSize?: number
}

export const DEFAULT_EMBEDDING_TIMEOUT_MS = 30_000
const DEFAULT_MAX_BATCH_SIZE = 16

interface EmbeddingsApiResponse {
  data?: Array<{ index?: number; embedding?: number[] }>
  model?: string
}

/**
 * OpenAI 兼容 /v1/embeddings 客户端。
 * 维度/模型记入文档行（embedding_model + embedding_dim，迁移 0041）；
 * 维度/模型变更 = 全量重建索引（v0.2 §五裁决，重建任务见 rebuild-index.ts）。
 */
export class OpenAiCompatibleEmbeddingProvider implements EmbeddingProvider {
  readonly model: string
  readonly dimensions: number

  private readonly baseUrl: string
  private readonly apiKey: string
  private readonly timeoutMs: number
  private readonly maxBatchSize: number

  constructor(config: EmbeddingProviderConfig) {
    if (!config.baseUrl || !config.apiKey || !config.model) {
      throw new KnowledgeFileError('kb-embedding-unavailable', 'embedding baseUrl/apiKey/model 必填')
    }
    if (!Number.isInteger(config.dimensions) || config.dimensions <= 0 || config.dimensions > 4096) {
      throw new KnowledgeFileError('kb-embedding-unavailable', `dimensions 必须是 1..4096 整数，实际 ${String(config.dimensions)}`)
    }
    this.baseUrl = config.baseUrl.replace(/\/+$/, '')
    this.apiKey = config.apiKey
    this.model = config.model
    this.dimensions = config.dimensions
    this.timeoutMs = config.timeoutMs ?? DEFAULT_EMBEDDING_TIMEOUT_MS
    this.maxBatchSize = config.maxBatchSize ?? DEFAULT_MAX_BATCH_SIZE
  }

  async embed(texts: string[]): Promise<Float32Array[]> {
    if (texts.length === 0) return []
    if (texts.some((t) => t.length === 0)) {
      throw new KnowledgeFileError('kb-embedding-empty', 'embedding 输入含空文本')
    }
    const out: Float32Array[] = []
    for (let i = 0; i < texts.length; i += this.maxBatchSize) {
      const batch = texts.slice(i, i + this.maxBatchSize)
      const vectors = await this.embedBatch(batch)
      out.push(...vectors)
    }
    return out
  }

  private async embedBatch(batch: string[]): Promise<Float32Array[]> {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(new Error('timeout')), this.timeoutMs)
    let response: Response
    try {
      response = await fetch(`${this.baseUrl}/embeddings`, {
        method: 'POST',
        headers: { authorization: `Bearer ${this.apiKey}`, 'content-type': 'application/json' },
        body: JSON.stringify({ model: this.model, input: batch }),
        signal: controller.signal,
      })
    } catch (error) {
      if (error instanceof Error && error.name === 'AbortError') {
        throw new KnowledgeFileError('kb-embedding-unavailable', `embedding 服务超时（${this.timeoutMs}ms）`)
      }
      throw new KnowledgeFileError('kb-embedding-unavailable', `embedding 服务网络错误：${errorMessage(error)}`)
    } finally {
      clearTimeout(timer)
    }

    if (!response.ok) {
      throw new KnowledgeFileError('kb-embedding-unavailable', `embedding 服务 HTTP ${response.status}`)
    }
    let payload: EmbeddingsApiResponse
    try {
      payload = (await response.json()) as EmbeddingsApiResponse
    } catch {
      throw new KnowledgeFileError('kb-embedding-unavailable', 'embedding 服务响应不是合法 JSON')
    }
    const data = payload.data
    if (!Array.isArray(data) || data.length !== batch.length) {
      throw new KnowledgeFileError(
        'kb-embedding-unavailable',
        `embedding 服务返回条数不匹配：期望 ${batch.length}，实际 ${Array.isArray(data) ? data.length : '非数组'}`,
      )
    }
    // 按 index 重排（协议允许乱序返回）；缺 index 时按数组序兜底
    const ordered = new Array<number[] | undefined>(batch.length)
    data.forEach((item, i) => {
      const idx = typeof item.index === 'number' && item.index >= 0 && item.index < batch.length ? item.index : i
      ordered[idx] = item.embedding
    })
    if (ordered.some((v) => !Array.isArray(v))) {
      throw new KnowledgeFileError('kb-embedding-unavailable', 'embedding 服务返回缺失向量条目')
    }
    return ordered.map((v) => {
      const vec = v as number[]
      if (vec.length !== this.dimensions) {
        throw new KnowledgeFileError(
          'kb-embedding-dim-mismatch',
          `embedding 维度不匹配：期望 ${this.dimensions}，实际 ${vec.length}（model=${this.model}）`,
        )
      }
      return Float32Array.from(vec)
    })
  }
}

function errorMessage(error: unknown): string {
  const msg = error instanceof Error ? error.message : String(error)
  return msg.length > 120 ? `${msg.slice(0, 120)}…` : msg
}

// ── K2-EVAL-02 任务 1：Doubao Multimodal Provider ──
// 账号可用的 embedding 模型 doubao-embedding-vision-251215（Seed-1.6-Embedding，
// MTEB 中文 SOTA）走 /v3/embeddings/multimodal 端点：单输入单向量，不支持
// OpenAI 兼容批量 input → data[] 协议——故为独立实现而非 OpenAiCompatible 的
// 参数变体。调用语义参照 k2-w3-recall-eval-multimodal.mjs（W3 评测脚本，
// 单输入单向量、dimensions 参数、1024 维基线已实测通过）。
// 批量契约：逐条串行调用后按输入序拼装（embed(texts[]) → Float32Array[]），
// maxBatchSize 仅作分片粒度（逐条调用不受协议限制）。
// 错误分类与 OpenAI 实现同码表：kb-embedding-unavailable（超时/网络/HTTP≠2xx/
// 非法响应）、kb-embedding-dim-mismatch（fail-fast 防脏索引）、kb-embedding-empty。
// 安全约束同前：apiKey 只进 Authorization 头；错误消息只含状态码与片段截断。

export interface DoubaoMultimodalEmbeddingProviderConfig {
  /** Volcengine Ark 基址（如 https://ark.cn-beijing.volces.com/api/v3）。 */
  baseUrl: string
  apiKey: string
  model: string
  /** 期望维度（返回不匹配即 kb-embedding-dim-mismatch，fail-fast）。 */
  dimensions: number
  /** 单条调用超时（multimodal 大文本外呼较慢，缺省 60s——评测脚本同款）。 */
  timeoutMs?: number
}

interface MultimodalEmbeddingResponse {
  data?: { embedding?: number[] }
}

export class DoubaoMultimodalEmbeddingProvider implements EmbeddingProvider {
  readonly model: string
  readonly dimensions: number

  private readonly baseUrl: string
  private readonly apiKey: string
  private readonly timeoutMs: number

  constructor(config: DoubaoMultimodalEmbeddingProviderConfig) {
    if (!config.baseUrl || !config.apiKey || !config.model) {
      throw new KnowledgeFileError('kb-embedding-unavailable', 'embedding baseUrl/apiKey/model 必填')
    }
    if (!Number.isInteger(config.dimensions) || config.dimensions <= 0 || config.dimensions > 4096) {
      throw new KnowledgeFileError('kb-embedding-unavailable', `dimensions 必须是 1..4096 整数，实际 ${String(config.dimensions)}`)
    }
    this.baseUrl = config.baseUrl.replace(/\/+$/, '')
    this.apiKey = config.apiKey
    this.model = config.model
    this.dimensions = config.dimensions
    this.timeoutMs = config.timeoutMs ?? DEFAULT_DOUBAO_TIMEOUT_MS
  }

  async embed(texts: string[]): Promise<Float32Array[]> {
    if (texts.length === 0) return []
    if (texts.some((t) => t.length === 0)) {
      throw new KnowledgeFileError('kb-embedding-empty', 'embedding 输入含空文本')
    }
    // 逐条串行（协议无批量；失败即整体失败，files-service 的半索引防护在
    // 单事务前兜住——v0.2 §五约束 4）。60k 字符截断为 Seed-1.6 文本上限内
    // 的防御值（评测脚本同款；正常分块 500 字远低于此）。
    const out: Float32Array[] = []
    for (const text of texts) {
      out.push(await this.embedOne(text))
    }
    return out
  }

  private async embedOne(text: string): Promise<Float32Array> {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(new Error('timeout')), this.timeoutMs)
    let response: Response
    try {
      response = await fetch(`${this.baseUrl}/embeddings/multimodal`, {
        method: 'POST',
        headers: { authorization: `Bearer ${this.apiKey}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          model: this.model,
          input: [{ type: 'text', text: text.slice(0, 60_000) }],
          dimensions: this.dimensions,
          encoding_format: 'float',
        }),
        signal: controller.signal,
      })
    } catch (error) {
      if (error instanceof Error && error.name === 'AbortError') {
        throw new KnowledgeFileError('kb-embedding-unavailable', `embedding 服务超时（${this.timeoutMs}ms）`)
      }
      throw new KnowledgeFileError('kb-embedding-unavailable', `embedding 服务网络错误：${errorMessage(error)}`)
    } finally {
      clearTimeout(timer)
    }

    if (!response.ok) {
      throw new KnowledgeFileError('kb-embedding-unavailable', `embedding 服务 HTTP ${response.status}`)
    }
    let payload: MultimodalEmbeddingResponse
    try {
      payload = (await response.json()) as MultimodalEmbeddingResponse
    } catch {
      throw new KnowledgeFileError('kb-embedding-unavailable', 'embedding 服务响应不是合法 JSON')
    }
    const vec = payload.data?.embedding
    if (!Array.isArray(vec)) {
      throw new KnowledgeFileError('kb-embedding-unavailable', 'embedding 服务返回缺失向量条目')
    }
    if (vec.length !== this.dimensions) {
      throw new KnowledgeFileError(
        'kb-embedding-dim-mismatch',
        `embedding 维度不匹配：期望 ${this.dimensions}，实际 ${vec.length}（model=${this.model}）`,
      )
    }
    return Float32Array.from(vec)
  }
}

const DEFAULT_DOUBAO_TIMEOUT_MS = 60_000

/** Provider 选择（K2-EVAL-02 任务 1：BOSS_AGENT_EMBEDDING_PROVIDER 装配面）。
 * 缺省 openai-compatible（W3 起既有行为向后兼容）；doubao-multimodal 为任务 1
 * 新增实现。未知值在装配层抛错 fail-fast（不静默回落）。 */
export type EmbeddingProviderKind = 'openai-compatible' | 'doubao-multimodal'

export function resolveEmbeddingProviderKind(value: string | undefined): EmbeddingProviderKind {
  const v = value?.trim()
  if (v === undefined || v === '') return 'openai-compatible'
  if (v === 'openai-compatible' || v === 'doubao-multimodal') return v
  throw new KnowledgeFileError('kb-embedding-unavailable', `BOSS_AGENT_EMBEDDING_PROVIDER 未知实现：${v}（支持 openai-compatible | doubao-multimodal）`)
}

// ── 向量编码/余弦（应用层计算；选型实测见 docs/reports/knowledge-vector-retrieval-eval.md）──

/** float32 紧凑编码（BLOB 存储格式；与 0039 的 embedding BLOB 列约定一致）。 */
export function encodeVector(vector: Float32Array): Buffer {
  return Buffer.from(vector.buffer, vector.byteOffset, vector.byteLength)
}

/** float32 BLOB 解码（长度不符抛错——脏数据 fail-fast，不做静默截断）。 */
export function decodeVector(blob: Uint8Array, expectedDim: number): Float32Array {
  if (blob.byteLength !== expectedDim * 4) {
    throw new KnowledgeFileError(
      'kb-embedding-dim-mismatch',
      `向量 BLOB 长度 ${blob.byteLength} 与维度 ${expectedDim}（×4 字节）不符`,
    )
  }
  return new Float32Array(blob.buffer.slice(blob.byteOffset, blob.byteOffset + blob.byteLength))
}

/** 余弦相似度（应用层；零向量返回 0，避免 NaN 传播进排序）。 */
export function cosineSimilarity(a: Float32Array, b: Float32Array): number {
  if (a.length !== b.length) {
    throw new KnowledgeFileError('kb-embedding-dim-mismatch', `余弦计算维度不匹配：${a.length} vs ${b.length}`)
  }
  let dot = 0
  let na = 0
  let nb = 0
  for (let i = 0; i < a.length; i++) {
    dot += a[i]! * b[i]!
    na += a[i]! * a[i]!
    nb += b[i]! * b[i]!
  }
  if (na === 0 || nb === 0) return 0
  return dot / Math.sqrt(na * nb)
}

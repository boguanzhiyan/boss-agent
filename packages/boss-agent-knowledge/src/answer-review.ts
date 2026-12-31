/**
 * Answer Review v2 主线迁移（K2-EVAL-02 任务 5，S1）：知识问答生成后复核。
 *
 * 来源：快照线 apps/owner-server/src/answer-review.ts（b7305b5）——ReviewOutcome /
 * parseReviewVerdict / isPureBoundaryAnswer / createHttpReviewer 原样复用；
 * prompt 证据基座从业务工具结果换为知识检索 chunk 全文（B 策略装配后的
 * model-visible 通道）；第四维 citation_correctness 按任务书 D4 独立判定
 * （reject 不触发 steer，见迁移任务书 §5）。兜底话术按知识场景重写（不依赖
 * 业务能力清单）。纯逻辑：零 owner-web 依赖，D1 裁决落位。
 *
 * 三态语义沿承快照线：pass 放行；reject 带维度（触发纠偏 steer，≤2 轮）；
 * unavailable 一切异常（解析/网络/超时/HTTP 非 200）fail-open 留痕——绝不误判
 * pass，也绝不导致业务 Turn 失败（任务书 D3：高风险例外在装配层升级为
 * unavailable_high_risk，本文件不承载装配决策）。
 */

export type ReviewDimension = 'intent' | 'capability' | 'evidence' | 'citation_correctness'

export type ReviewOutcome =
  | { kind: 'pass' }
  | { kind: 'reject'; dimension: ReviewDimension; reason: string }
  | { kind: 'unavailable'; cause: string }

export interface ReviewEvidenceHit {
  /** 引用串（chunkRef 别名契约）：documentId#vN:chunkId。 */
  readonly citationRef?: string
  /** 模型读到的 chunk 全文（B 策略后 = tool/result 渲染文本里的 snippet 字段）。 */
  readonly content?: string
  /** 检索通道（fts/vector/rrf），负向检索判定的辅助信号。 */
  readonly channel?: 'fts' | 'vector' | 'rrf'
  readonly score?: number
  readonly title?: string
}

export interface ReviewerInput {
  /** 用户原始问题。 */
  readonly question: string
  /** 本轮最终回答全文。 */
  readonly answer: string
  /** 仅本 turn 的检索命中（chunk 全文 + citationRef），复核的证据基座。 */
  readonly hits: readonly ReviewEvidenceHit[]
  /** 本轮是否发生过检索（无检索 turn 跳过复核的依据之一）。 */
  readonly searched: boolean
}
export type Reviewer = (input: ReviewerInput) => Promise<ReviewOutcome>

const BOUNDARY_DECLARATION = /无法确认|不能确认|无法提供|不在.{0,6}(数据|知识库|制度).{0,4}(范围|内)|没有.{0,4}(数据|知识库|制度).{0,4}(能力|依据)|知识库.{0,6}无相关|未命中知识库/u
const STATUS_CONCLUSION = /APPROVED|已审批|已批准|REJECTED|已拒绝|PENDING/u
const CODE_PATTERN = /[A-Za-z]{1,4}-\d[\w-]*|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/giu

/** 纯边界回答才允许跳过复核：含边界声明 + 剥离对象编码后无数字 + 无状态结论；混合回答必复核。 */
export function isPureBoundaryAnswer(answer: string): boolean {
  if (!BOUNDARY_DECLARATION.test(answer)) return false
  if (STATUS_CONCLUSION.test(answer)) return false
  return !/\d/.test(answer.replace(CODE_PATTERN, ''))
}

/**
 * 知识场景兜底话术（快照线 buildFallbackAnswer 重写）：不列业务能力清单，
 * 指向"知识库无依据"语义 + 建议换词/换问法，明示不作执行依据。
 */
export function buildKnowledgeFallbackAnswer(question: string): string {
  return '这个问题我在当前知识库中没有找到足够的依据，不能用低置信度的猜测代替回答。'
    + `你可以换一个关键词或更具体地描述问题再试（例如围绕制度名称、条款编号或业务环节）。你的问题是："${question.slice(0, 80)}"。`
}

/**
 * 四维 verdict 解析：缺字段/非布尔/坏 JSON/语义不明 → unavailable（≠pass）。
 * 前三维任一 false → reject（可 steer）；citation_correctness false 单独映射
 * （D4：reject 不触发 steer，装配层按 dimension 区分）。
 */
export function parseReviewVerdict(raw: string): ReviewOutcome {
  try {
    const start = raw.indexOf('{')
    const end = raw.lastIndexOf('}')
    if (start < 0 || end <= start) return { kind: 'unavailable', cause: 'review-invalid-json' }
    const value: unknown = JSON.parse(raw.slice(start, end + 1))
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return { kind: 'unavailable', cause: 'review-invalid-json' }
    const record = value as Record<string, unknown>
    if (typeof record.intent_match !== 'boolean' || typeof record.capability_covered !== 'boolean'
      || typeof record.evidence_supported !== 'boolean' || typeof record.citation_correctness !== 'boolean') {
      return { kind: 'unavailable', cause: 'review-malformed-verdict' }
    }
    if (record.intent_match && record.capability_covered && record.evidence_supported && record.citation_correctness) {
      return { kind: 'pass' }
    }
    const dimension: ReviewDimension = !record.intent_match ? 'intent'
      : !record.capability_covered ? 'capability'
      : !record.evidence_supported ? 'evidence'
      : 'citation_correctness'
    return { kind: 'reject', dimension, reason: String(record.reason ?? '').slice(0, 200) || dimension }
  } catch {
    return { kind: 'unavailable', cause: 'review-invalid-json' }
  }
}

export interface HttpReviewerConfig {
  readonly baseUrl: string
  readonly apiKey: string
  readonly model?: string
  readonly timeoutMs?: number
  readonly fetchImpl?: typeof fetch
}

/** real 模式 Anthropic Messages 复核器；mock/离线测试用 fake Reviewer 注入，不做真实外呼。 */
export function createHttpReviewer(config: HttpReviewerConfig): Reviewer {
  const doFetch = config.fetchImpl ?? fetch
  const timeoutMs = config.timeoutMs ?? 10_000
  return async input => {
    try {
      const url = `${config.baseUrl.replace(/\/$/, '')}/v1/messages`
      const response = await doFetch(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json', 'x-api-key': config.apiKey, 'anthropic-version': '2023-06-01',
        },
        body: JSON.stringify({
          model: config.model ?? 'deepseek-chat', max_tokens: 240, temperature: 0,
          messages: [{ role: 'user', content: reviewPrompt(input) }],
        }),
        signal: AbortSignal.timeout(timeoutMs),
        redirect: 'error', cache: 'no-store',
      })
      if (!response.ok) return { kind: 'unavailable', cause: `review-http-${response.status}` }
      const body: unknown = await response.json()
      const text = (body as { content?: Array<{ type: string; text?: string }> }).content
        ?.find(block => block.type === 'text')?.text
      if (typeof text !== 'string') return { kind: 'unavailable', cause: 'review-invalid-response' }
      return parseReviewVerdict(text)
    } catch (error) {
      return { kind: 'unavailable', cause: error instanceof Error ? error.name === 'TimeoutError' ? 'review-timeout' : 'review-network-error' : 'review-error' }
    }
  }
}

function reviewPrompt(input: ReviewerInput): string {
  const evidence = input.hits.length === 0
    ? '（本轮无检索命中）'
    : input.hits.map((hit, index) =>
      `[证据${index + 1}] 引用=${hit.citationRef ?? '（无引用串）'} 标题=${hit.title ?? '（无标题）'} 分数=${hit.score ?? 'unknown'} 通道=${hit.channel ?? 'unknown'}\n${(hit.content ?? '').slice(0, 1_600)}`,
    ).join('\n---\n')
  return `你是知识问答答案复核器。只依据以下材料判定，仅输出 JSON，不要输出任何其他内容。
[用户问题] ${input.question}
[本轮检索证据] ${evidence.slice(0, 6_000)}
[模型回答] ${input.answer.slice(0, 4_000)}

按四个维度判断（全部 true 才允许放行）：
1. intent_match：回答是否回应了用户所问的问题（答非所问为 false）。
2. capability_covered：回答是否越出知识库可回答范围——把知识库没有的信息说成已确认为 false。
3. evidence_supported：本轮检索证据是否支撑回答中的业务结论（数字、条款、期限必须与证据一致；证据里没有的结论为 false；负向结论（如"没有/不适用/未生效"）必须有明示的负向检索依据）。
4. citation_correctness：回答引用的知识（条款、标题）是否真正对应检索证据中的内容——引用指向的证据不含该内容为 false。分数低于 0.1 的命中属于检索噪音，不得引用，也不得列进「检查过的文档」清单；无相关命中时只说「知识库无相关记录」。

仅输出 {"intent_match":true|false,"capability_covered":true|false,"evidence_supported":true|false,"citation_correctness":true|false,"reason":"不超过80字"}`
}

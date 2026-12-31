/**
 * Answer Review 治理运行时（K2-EVAL-02 任务 5 S2/S3）：host-runtime 订阅
 * harness 原生 `agent/turn-stopping`（serial，边界提交前 await）做生成后复核。
 *
 * 状态机（迁移任务书 §4，S0 已在真实状态机上验证，提交 480cfec）：
 * - turn-stopping 触发 → 纯边界回答 SKIP → 复核四维判定；
 * - reject（intent/capability/evidence）→ steer 纠偏（同轮再跑一个 step），
 *   同 turn 最多 2 轮（turn 号去重，防重复触发）；纠偏耗尽后 agent/pre-step
 *   返回 reject → harness 原生 blocked 终态（agent.ts:315，不新增枚举）；
 * - citation_correctness reject 不 steer（D4：只落审计）；
 * - unavailable → fail-open 留痕（绝不判 pass）；高风险形态升级
 *   unavailable_high_risk（D3）。
 *
 * 证据完整性（§5）：复核证据 = 模型本轮实际消费的证据。会话事件经
 * session/event 增量维护（snapshotEvents 禁止新调用——同步历史读已废弃）：
 * tool/result 落 hit（B 策略 chunk 全文 + meta.citations 引用），assistant/message
 * settle 落答案，全部按 turn 号归属、跨轮隔离（S0-V2.2）。
 *
 * 审计（§7）：经 owner-gateway 内部桥 `answer-review-audit` 方法落
 * boss_agent_owner_answer_review 事件——审计不携带问题/chunk 全文，只计数摘要。
 * 桥未配置（development 最小装配）时跳过审计，不阻塞治理动作。
 */
import { createSystemMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import {
  buildKnowledgeFallbackAnswer, checkDataAnswerFidelity, createHttpReviewer, isPureBoundaryAnswer,
  type DataQueryTrace, type ReviewDimension, type ReviewOutcome, type Reviewer, type ReviewerInput,
} from '@boss-agent/knowledge'

// steer 消息的可区分 source kind（merge-extensible，harness 插件同款扩展模式）：
// UI 投影对非 user kind 走 context/inject 节点，不渲染为用户气泡（S0-V1.3）。
declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'boss-agent-answer-review': { kind: 'boss-agent-answer-review' }
  }
}

const KNOWLEDGE_SEARCH_TOOL = 'boss_agent_search_knowledge'
const DATA_QUERY_TOOLS: ReadonlySet<string> = new Set(['boss_agent_data_query', 'boss_agent_data_analyze'])
const REVIEW_STEER_SOURCE = 'boss-agent-answer-review'
const MAX_REVIEW_ROUNDS = 2
const UNAVAILABLE_HIGH_RISK_STREAK = 3

export interface AnswerReviewConfig {
  readonly reviewer: Reviewer
  /** 审计桥（owner-gateway 内部方法）；未配置时审计跳过（留痕降级不阻塞）。 */
  readonly audit?: (input: AnswerReviewAuditInput) => void
}

export interface AnswerReviewAuditInput {
  readonly outcome: 'pass' | 'reject' | 'unavailable' | 'skipped' | 'rejected_final' | 'unavailable_high_risk'
  readonly sessionId: string
  readonly turn: number
  readonly reason?: string
  /** 四维判定布尔（§7）；审计桥以紧凑字符串落库（`intent:1,capability:1,…`）。 */
  readonly dimensions?: Record<string, boolean>
  readonly steerRounds?: number
  readonly fallbackApplied?: boolean
  readonly evidenceDigest: { toolCalls: number; chunks: number; citationRefs: number }
  /** 连续 unavailable 达阈值（3 次/会话）的升级条目标记（§6）。 */
  readonly degraded?: boolean
  /** 打磨 1a：数据忠实度门（data-fidelity）审计通道的违反类别。 */
  readonly fidelityViolation?: 'fabricated-number' | 'empty-fabrication' | 'no-query-context'
}

interface TurnEvidence {
  /** 本轮检索命中（B 策略 chunk 全文 = tool/result 渲染文本 hits[].snippet）。 */
  hits: Array<{ citationRef?: string; content?: string; channel?: 'fts' | 'vector' | 'rrf'; score?: number; title?: string }>
  /** 本轮 boss_agent_search_knowledge 调用次数。 */
  searchCalls: number
  /** 检索返回的原始命中数（可能为低分噪音）。 */
  reportedHits: number
  /** 本轮最新 settled 助手答案文本。 */
  answer: string
  /** 本轮用户问题（首个 user/message kind='user' 的文本）。 */
  question: string
  /** 打磨 1a：本轮成功的问数调用摘要（忠实度校验的数字来源）。 */
  dataTraces: DataQueryTrace[]
}

/**
 * 高风险形态谓词（任务书 §6 例外表；纯函数，可单测）：确定性业务结论
 * （数值/金额/日期阈值断言 + 状态结论词）或版本适用性断言（"X 版"引用）。
 * unavailable 且命中 → unavailable_high_risk（不拦截，降级声明）。
 */
export function isHighRiskAnswer(answer: string): boolean {
  if (/\d{4}\s*版|（\d{4}\s*年版）|\d{4}\s*年修订/u.test(answer)) return true
  if (/(超过|低于|不超过|至少|上限|下限|大于|小于)\s*[0-9,.，。]+\s*(元|个|天|日|次|%|％)/u.test(answer)) return true
  if (/须|需要|必须|应当|需财务总监|审批/u.test(answer) && /\d/u.test(answer)) return true
  return false
}

/**
 * 低分检索噪音不得进入回答：全部命中分数低于阈值时，正文里出现 citationRef
 * 或任何命中文档标题都视为误引用。分数缺失时不猜（交给复核器按内容判断）。
 */
export function citesLowRelevanceNoise(
  answer: string,
  hits: readonly { citationRef?: string; title?: string; score?: number }[],
): boolean {
  if (hits.length === 0 || !hits.every(hit => hit.score !== undefined && hit.score < 0.1)) return false
  const citation = /[A-Za-z0-9_.-]+#v\d+:[A-Za-z0-9_.-]+/u.test(answer)
  const titled = hits.some(hit => typeof hit.title === 'string' && hit.title.length > 0 && answer.includes(hit.title))
  return citation || titled
}

/** steer 纠偏消息：developer 语义前缀 + 维度 + reason + 引导重答，不伪造数据。 */
function steerMessage(dimension: ReviewDimension, reason: string, rounds: number): string {
  const guidance = dimension === 'intent'
    ? '回答未回应问题本身：请直接回答用户所问；若问题指向不明，改为向用户提出一个澄清问题（可用 ask_user_question）。'
    : dimension === 'capability'
      ? '回答涉及知识库没有的信息：请撤回该结论，如实说明知识库无相关依据，不得把没有的信息说成已确认。'
      : '回答的业务结论缺乏本轮检索证据支撑（或数字/条款与证据不一致）：请基于本轮已有工具结果重新作答并引用证据条款；负向结论须有明示的负向检索依据。'
  return `[answer-review 第${rounds}轮纠偏] ${guidance} 复核原因：${reason}。不要重新检索已成功的结果，基于现有证据作答。`
}

/**
 * 打磨 1a：从问数工具成功结果的信封文本提取模型可见行。
 * 信封形态 {ok,summary,facts:{value:{rows,budget:{rowCount}}}}（tool-envelope）；
 * 兼容裸结果 {resultKind,rows,...}。解析失败返回 undefined（忠实度门跳过该 trace，
 * 若整轮无任何 trace 且正文有数字会以 no-query-context 拦下——fail-closed）。
 */
function extractDataTrace(
  toolName: DataQueryTrace['toolName'],
  content: ReadonlyArray<{ type?: string; text?: string }> | undefined,
): DataQueryTrace | undefined {
  const text = content?.find((block) => block.type === 'text')?.text
  if (typeof text !== 'string' || text.length === 0) return undefined
  // 人读信封（host-runtime jsonOutput render）把结果持久化为
  // 「摘要：…\n结果：{json}\n下一步：…」——全文 JSON.parse 必失败；
  // 先试全文，失败再提取首 { 到末 } 之间的 JSON 段重试。
  const start = text.indexOf('{')
  const end = text.lastIndexOf('}')
  if (start < 0 || end <= start) return undefined
  const candidates = start === 0 && end === text.length - 1
    ? [text]
    : [text, text.slice(start, end + 1)]
  for (const candidate of candidates) {
    const trace = parseDataTraceText(toolName, candidate)
    if (trace !== undefined) return trace
  }
  return undefined
}

function parseDataTraceText(
  toolName: DataQueryTrace['toolName'],
  text: string,
): DataQueryTrace | undefined {
  try {
    const parsed: unknown = JSON.parse(text)
    if (typeof parsed !== 'object' || parsed === null) return undefined
    const facts = (parsed as { facts?: { value?: unknown } }).facts
    const value = typeof facts === 'object' && facts !== null ? (facts as { value?: unknown }).value : parsed
    if (typeof value !== 'object' || value === null) return undefined
    const record = value as { rows?: unknown; budget?: { rowCount?: unknown }; rowCount?: unknown }
    if (!Array.isArray(record.rows)) return undefined
    const rows = record.rows.filter((row): row is Record<string, unknown> =>
      typeof row === 'object' && row !== null && !Array.isArray(row))
    const budgetCount = typeof record.budget?.rowCount === 'number' ? record.budget.rowCount : undefined
    const rowCount = budgetCount ?? (typeof record.rowCount === 'number' ? record.rowCount : rows.length)
    return { toolName, rows, rowCount }
  } catch {
    return undefined
  }
}

/**
 * 每会话独立状态（TEST-OMU-030）：turn 号、callId、rejected/fallback、
 * unavailable 连续计数与 lastQuestion 全部只在 sessionId 命名空间内有效。
 * 两个会话使用相同 turn 或相同 callId 时不得串证据、串纠偏轮次或串兜底。
 */
export interface SessionReviewState {
  evidence: Map<number, TurnEvidence>
  /** 未回的 tool/call：callId → 是否知识检索（tool/result 不带 name，回链靠 callId）。 */
  pendingSearchCalls: Map<string, boolean>
  /** 未回的 tool/call：callId → 工具名（问数回链用，与 pendingSearchCalls 并行登记）。 */
  pendingToolNames: Map<string, string>
  /** 打磨 1a：问数忠实度纠偏轮次（与知识 steerRounds 独立计数）。 */
  fidelitySteerRounds: Map<number, number>
  steerRounds: Map<number, number>
  rejectedTurns: Set<number>
  /** rejected_final 已 steer 待拒消息：下一个 pre-step 必须落兜底并 reject。 */
  pendingFallback: boolean
  unavailableStreak: number
  /** 最近一条真实用户提问（user/message 不带 turn 字段——落库时 turn 归属在投递时未定；问答按序到达）。 */
  lastQuestion: string
}

export interface RuntimeState {
  sessions: Map<string, SessionReviewState>
}

/** 确定性测试/诊断用：返回会话当前状态快照（不存在则创建一个空状态）。 */
export function answerReviewSessionState(state: RuntimeState, sessionId: string): SessionReviewState {
  let session = state.sessions.get(sessionId)
  if (session === undefined) {
    session = {
      evidence: new Map(), pendingSearchCalls: new Map(), pendingToolNames: new Map(),
      fidelitySteerRounds: new Map(), steerRounds: new Map(),
      rejectedTurns: new Set(), pendingFallback: false, unavailableStreak: 0, lastQuestion: '',
    }
    state.sessions.set(sessionId, session)
  }
  return session
}

/** 确定性测试用：构造隔离状态机（与 applyAnswerReview 内部使用同一结构）。 */
export function createAnswerReviewState(): RuntimeState {
  return { sessions: new Map() }
}

/**
 * 治理装配：host-runtime 在 ctx 级订阅 `agent/turn-stopping` 与
 * `agent/pre-step`（S0 原型同款路径），并随 session/event 增量维护证据。
 */
export function applyAnswerReview(ctx: {
  on(event: 'agent/turn-stopping', listener: (payload: { agent: AnswerReviewAgent; turn: number; signal: AbortSignal }) => Promise<void> | void): unknown
  on(event: 'agent/pre-step', listener: (payload: { agent: AnswerReviewAgent; turn: number; step: number }, next: () => Promise<{ kind: 'reject' } | { kind: 'enter'; messages: unknown[] }>) => Promise<{ kind: 'reject' } | { kind: 'enter'; messages: unknown[] }>): unknown
  on(event: 'session/event', listener: (session: { readonly id: string }, event: AnswerReviewSessionEvent) => void, options?: { global?: boolean }): unknown
}, config: AnswerReviewConfig): void {
  const state: RuntimeState = createAnswerReviewState()

  const audit = (input: AnswerReviewAuditInput): void => {
    try {
      config.audit?.(input)
    } catch {
      // 审计桥失败不阻塞治理动作（留痕降级）；真实桥失败在 gateway 侧有日志。
    }
  }

  const digest = (evidence: TurnEvidence | undefined) => ({
    toolCalls: evidence?.searchCalls ?? 0,
    chunks: evidence?.hits.length ?? 0,
    citationRefs: evidence?.hits.filter(hit => hit.citationRef !== undefined).length ?? 0,
  })

  // 2026-12-11 打磨复验：11-26 harness backend-only 改造后 session/event 从
  // session carrier 分发，非 global 的插件级监听收不到（治理静默失效近两周，
  // 11-25 后真实对话零 answer.review 审计）。global 监听与 harness invariant
  // 同款；跨会话事件按 sessionId 分桶，无串证据风险。
  ctx.on('session/event', (session, event) => {
    if (event.type !== 'assistant/message' && event.type !== 'tool/call' && event.type !== 'tool/result' && event.type !== 'user/message') return
    const scoped = answerReviewSessionState(state, session.id)
    const data = event.data
    // user/message 不带 turn 字段（落库时序），单独走 lastQuestion 捕获。
    if (event.type === 'user/message') {
      if (data.source?.kind === 'user') {
        const text = data.message?.content?.find((block: { type?: string }) => block.type === 'text')?.text
        if (typeof text === 'string' && text.length > 0) scoped.lastQuestion = text
      }
      return
    }
    if (event.type === 'tool/call') {
      // tool/call 携带 name，tool/result 只带 callId——在此登记回链。
      if (typeof data.callId === 'string' && data.callId !== '') {
        scoped.pendingSearchCalls.set(data.callId, data.name === KNOWLEDGE_SEARCH_TOOL)
        scoped.pendingToolNames.set(data.callId, typeof data.name === 'string' ? data.name : '')
      }
      return
    }
    const turn = typeof data.turn === 'number' ? data.turn : undefined
    if (turn === undefined) return
    let evidence = scoped.evidence.get(turn)
    if (evidence === undefined) {
      evidence = { hits: [], reportedHits: 0, searchCalls: 0, answer: '', question: scoped.lastQuestion, dataTraces: [] }
      scoped.evidence.set(turn, evidence)
    }
    if (event.type === 'tool/result') {
      // tool/result 经 callId 回链 name（tool/call 同轮在前）。
      const callId = data.message?.source?.callId ?? data.toolCallId
      const callIdKey = typeof callId === 'string' ? callId : undefined
      const toolName = callIdKey !== undefined
        ? scoped.pendingToolNames.get(callIdKey) ?? ''
        : ''
      const isSearch = callIdKey !== undefined
        ? scoped.pendingSearchCalls.get(callIdKey) ?? false
        : false
      if (callIdKey !== undefined) {
        scoped.pendingSearchCalls.delete(callIdKey)
        scoped.pendingToolNames.delete(callIdKey)
      }
      // 打磨 1a：问数工具成功结果提取行数据（忠实度数字来源）。
      if (!isSearch && DATA_QUERY_TOOLS.has(toolName)) {
        const trace = extractDataTrace(toolName as DataQueryTrace['toolName'], data.message?.content)
        if (trace !== undefined) {
          if (evidence.question === '' && scoped.lastQuestion !== '') evidence.question = scoped.lastQuestion
          evidence.dataTraces.push(trace)
        }
        return
      }
      if (!isSearch) return
      if (evidence.question === '' && scoped.lastQuestion !== '') evidence.question = scoped.lastQuestion
      evidence.searchCalls += 1
      const text = data.message?.content?.find((block: { type?: string }) => block.type === 'text')?.text
      if (typeof text === 'string' && text.startsWith('{')) {
        try {
          const parsed: unknown = JSON.parse(text)
          if (typeof parsed === 'object' && parsed !== null && Array.isArray((parsed as { hits?: unknown }).hits)) {
            const hits = (parsed as { hits: Array<Record<string, unknown>> }).hits
            evidence.reportedHits += hits.length
            for (const hit of hits) {
              evidence.hits.push({
                citationRef: typeof hit.citationRef === 'string' ? hit.citationRef : undefined,
                content: typeof hit.snippet === 'string' ? hit.snippet : undefined,
                channel: hit.channel === 'fts' || hit.channel === 'vector' || hit.channel === 'rrf' ? hit.channel : undefined,
                score: typeof hit.score === 'number' ? hit.score : undefined,
                title: typeof hit.title === 'string' ? hit.title : undefined,
              })
            }
          }
        } catch {
          // 渲染文本不是 JSON（未命中话术等）：无 hits，searchCalls 已计数。
        }
      }
      return
    }
    if (event.type === 'assistant/message') {
      const text = data.message?.content?.filter((block: { type?: string }) => block.type === 'text')
        .map((block: { text?: string }) => block.text ?? '').join('')
      if (typeof text === 'string' && text.length > 0) evidence.answer = text
    }
  }, { global: true })

  /**
   * 打磨 1a：问数忠实度门（确定性，fail-closed）。
   * - pass：数字全部可溯源 → 放行。
   * - reject：无来源数字 / 0 行编结论 → steer 纠偏（≤2 轮，提示只按返回行作答）；
   *   纠偏耗尽 → 与知识侧同一兜底终止路径（rejected_final → blocked）。
   * - 纠偏二答仍引用同一 trace（session/event 保留）→ 校验继续生效。
   */
  const applyDataFidelityGate = (
    scoped: SessionReviewState,
    agent: AnswerReviewAgent,
    turn: number,
    evidence: TurnEvidence,
  ): void => {
    const outcome = checkDataAnswerFidelity(evidence.dataTraces, evidence.answer)
    if (outcome.kind === 'pass') {
      audit({
        outcome: 'pass', sessionId: agent.session.id, turn,
        reason: 'data-fidelity', evidenceDigest: digest(evidence),
      })
      scoped.evidence.delete(turn)
      return
    }
    if (outcome.kind === 'unavailable') {
      // fail-closed：不可判定即不出答数，直接走兜底终止（不占 steer 轮次）。
      scoped.rejectedTurns.add(turn)
      scoped.pendingFallback = true
      audit({
        outcome: 'unavailable_high_risk', sessionId: agent.session.id, turn,
        reason: `data-fidelity: ${outcome.cause.slice(0, 128)}`, fallbackApplied: true,
        evidenceDigest: digest(evidence),
      })
      agent.steer(createUserMessage({
        content: [{ type: 'text', text: '[answer-review] 问数忠实度校验不可用，本回答不予放行。' }],
        source: { kind: REVIEW_STEER_SOURCE },
      }))
      return
    }
    // reject：先纠偏，耗尽后兜底终止。
    const rounds = scoped.fidelitySteerRounds.get(turn) ?? 0
    if (rounds < MAX_REVIEW_ROUNDS) {
      scoped.fidelitySteerRounds.set(turn, rounds + 1)
      audit({
        outcome: 'reject', sessionId: agent.session.id, turn,
        reason: `data-fidelity: ${outcome.reason.slice(0, 128)}`,
        fidelityViolation: outcome.violation, steerRounds: rounds + 1,
        evidenceDigest: digest(evidence),
      })
      const guidance = outcome.violation === 'empty-fabrication'
        ? '查询返回 0 行：回答只能说明该条件下没有数据并复述过滤条件，不得给出任何业务数字。'
        : '回答中的数字必须来自本轮查询结果行：请逐项核对后重新作答，删除任何没有来源的数字；不要重新查询，基于现有结果作答。'
      agent.steer(createUserMessage({
        content: [{ type: 'text', text: `[answer-review 第${rounds + 1}轮纠偏] ${guidance} 复核原因：${outcome.reason}。` }],
        source: { kind: REVIEW_STEER_SOURCE },
      }))
      return
    }
    scoped.rejectedTurns.add(turn)
    scoped.pendingFallback = true
    audit({
      outcome: 'rejected_final', sessionId: agent.session.id, turn,
      reason: `data-fidelity: ${outcome.reason.slice(0, 128)}`,
      fidelityViolation: outcome.violation, steerRounds: rounds, fallbackApplied: true,
      evidenceDigest: digest(evidence),
    })
    agent.steer(createUserMessage({
      content: [{ type: 'text', text: `[answer-review] 复核未通过，本回答不予放行（${rounds} 轮纠偏后数字仍无法溯源到查询结果）。` }],
      source: { kind: REVIEW_STEER_SOURCE },
    }))
  }

  ctx.on('agent/turn-stopping', async ({ agent, turn }) => {
    const scoped = answerReviewSessionState(state, agent.session.id)
    const evidence = scoped.evidence.get(turn)
    if (evidence === undefined) return
    const answer = evidence.answer
    if (answer === '') return
    // 打磨 1a 分流：问数 turn（有成功问数调用、无知识检索）走确定性忠实度门。
    // 主用户裁决 fail-closed：门不可用/无法判定时不出答数（reject → 兜底终止），
    // 与知识侧 fail-open 不同——问数答错的代价比答不出高。
    if (evidence.searchCalls === 0 && evidence.dataTraces.length > 0) {
      return applyDataFidelityGate(scoped, agent, turn, evidence)
    }
    // 非知识非问数 turn（无检索无问数）不复核：治理只覆盖知识证据面与问数忠实度。
    if (evidence.searchCalls === 0) return

    // 纯边界回答跳过（快照线谓词；知识边界声明口径）。
    if (isPureBoundaryAnswer(answer) && !citesLowRelevanceNoise(answer, evidence.hits)) {
      audit({
        outcome: 'skipped', sessionId: agent.session.id, turn, reason: 'pure-boundary',
        evidenceDigest: digest(evidence),
      })
      return
    }

    // 分数低于 0.1 的命中视为检索噪音：复核器也不得把它当证据基座。
    const relevantHits = evidence.hits.every(hit => hit.score !== undefined && hit.score < 0.1) ? [] : evidence.hits
    const input: ReviewerInput = { question: evidence.question, answer, hits: relevantHits, searched: true }
    let outcome: ReviewOutcome
    try {
      outcome = await config.reviewer(input)
    } catch (error) {
      outcome = { kind: 'unavailable', cause: error instanceof Error ? `review-error: ${error.message.slice(0, 100)}` : 'review-error' }
    }

    // 确定性纠偏：低分噪音命中即使复核器放行，也不允许列进回答。
    if (outcome.kind === 'pass' && citesLowRelevanceNoise(answer, evidence.hits)) {
      outcome = { kind: 'reject', dimension: 'citation_correctness', reason: '低相关度检索噪音不得作为引用或文档清单' }
    }

    if (outcome.kind === 'pass') {
      scoped.unavailableStreak = 0
      audit({
        outcome: 'pass', sessionId: agent.session.id, turn,
        dimensions: { intent: true, capability: true, evidence: true, citation: true },
        steerRounds: scoped.steerRounds.get(turn) ?? 0,
        evidenceDigest: digest(evidence),
      })
      scoped.evidence.delete(turn)
      return
    }

    if (outcome.kind === 'reject') {
      const rounds = scoped.steerRounds.get(turn) ?? 0
      // citation_correctness 不 steer（D4）；纠偏耗尽不再 steer，进入待 preStep reject 分支。
      if (outcome.dimension !== 'citation_correctness' && rounds < MAX_REVIEW_ROUNDS) {
        scoped.steerRounds.set(turn, rounds + 1)
        audit({
          outcome: 'reject', sessionId: agent.session.id, turn, reason: `${outcome.dimension}: ${outcome.reason.slice(0, 128)}`,
          dimensions: { [outcome.dimension]: false }, steerRounds: rounds + 1,
          evidenceDigest: digest(evidence),
        })
        agent.steer(createUserMessage({
          content: [{ type: 'text', text: steerMessage(outcome.dimension, outcome.reason, rounds + 1) }],
          source: { kind: REVIEW_STEER_SOURCE },
        }))
        return
      }
      if (outcome.dimension === 'citation_correctness') {
        audit({
          outcome: 'reject', sessionId: agent.session.id, turn, reason: `citation_correctness: ${outcome.reason.slice(0, 128)}`,
          dimensions: { citation: false }, steerRounds: rounds,
          evidenceDigest: digest(evidence),
        })
        scoped.evidence.delete(turn)
        return
      }
      // 纠偏耗尽仍 reject → 兜底终止（S0-V1.5 已验证路径）：标记本 turn，
      // 并 steer 一条注定被拒的消息——它让收件箱保持非空，turn-stopping 后
      // 循环回到 pre-step；本插件自己的 pre-step 监听器认出标记 turn，把
      // 兜底话术落为 system/message 后 reject 决策 → harness 原生 blocked
      // 终态（agent.ts:315，不新增枚举，不产生额外模型调用）。
      scoped.rejectedTurns.add(turn)
      scoped.pendingFallback = true
      audit({
        outcome: 'rejected_final', sessionId: agent.session.id, turn,
        reason: `${outcome.dimension}: ${outcome.reason.slice(0, 128)}`,
        dimensions: { [outcome.dimension]: false }, steerRounds: rounds, fallbackApplied: true,
        evidenceDigest: digest(evidence),
      })
      agent.steer(createUserMessage({
        content: [{ type: 'text', text: `[answer-review] 复核未通过，本回答不予放行（${rounds} 轮纠偏后仍缺乏知识证据支撑）。` }],
        source: { kind: REVIEW_STEER_SOURCE },
      }))
      return
    }

    // unavailable：fail-open 留痕（不判 pass）；高风险形态升级（D3）；
    // 连续 unavailable 达阈值 → degraded 独立审计标记（§6，不再拼进 reason）。
    scoped.unavailableStreak += 1
    const degraded = scoped.unavailableStreak >= UNAVAILABLE_HIGH_RISK_STREAK
    const highRisk = isHighRiskAnswer(answer)
    audit({
      outcome: highRisk ? 'unavailable_high_risk' : 'unavailable', sessionId: agent.session.id, turn,
      reason: outcome.cause.slice(0, 128),
      ...(degraded ? { degraded: true } : {}),
      evidenceDigest: digest(evidence),
    })
    scoped.evidence.delete(turn)
  })

  ctx.on('agent/pre-step', async ({ agent, turn }, next) => {
    const scoped = answerReviewSessionState(state, agent.session.id)
    if (scoped.pendingFallback && scoped.rejectedTurns.has(turn)) {
      // 兜底话术按任务书 §4 走 system/developer 语义（S0-V2b：system/message
      // 投影进「系统提示词」折叠行，不冒充回答），随后 reject 决策 → blocked。
      // 打磨 1a：问数忠实度兜底与知识兜底共用本收口（按 turn 号区分话术）。
      const isDataTurn = scoped.fidelitySteerRounds.has(turn)
      scoped.pendingFallback = false
      scoped.rejectedTurns.delete(turn)
      scoped.evidence.delete(turn)
      scoped.steerRounds.delete(turn)
      scoped.fidelitySteerRounds.delete(turn)
      agent.session.append('system/message', {
        turn, step: 1,
        message: createSystemMessage(isDataTurn
          ? '（系统提示：本回答经多轮忠实度校验仍未通过——数字无法溯源到查询结果，回答已按治理规则终止。请让用户缩小问题范围后重新提问。）'
          : `${buildKnowledgeFallbackAnswer('')}\n（系统提示：本问题经两轮复核仍未获得知识证据支撑，回答已按治理规则终止。）`),
      }, { surfaceOp: 'append' })
      return { kind: 'reject' }
    }
    return next()
  })
}

/** 治理订阅所需的 Agent 最小面（host-runtime 传入完整 Agent）。 */
export interface AnswerReviewAgent {
  readonly session: {
    readonly id: string
    /** rejected_final 兜底话术落库（system/message，§4 终态承载）。 */
    append(event: 'system/message', data: unknown, intent?: unknown): unknown
  }
  steer(message: unknown): void
}

export interface AnswerReviewSessionEvent {
  readonly type: string
  readonly data: {
    readonly turn?: number
    readonly name?: string
    readonly callId?: string
    readonly toolCallId?: string
    readonly message?: {
      readonly content?: ReadonlyArray<{ type?: string; text?: string }>
      readonly source?: { readonly kind?: string; readonly callId?: string }
      readonly toolCallId?: string
    }
    readonly source?: { readonly kind?: string }
  }
}

/** 环境装配：BOSS_AGENT_OWNER_ANSWER_REVIEW_URL/KEY/MODEL/TIMEOUT_MS；URL+KEY 缺任一 → 治理关闭。 */
export function answerReviewConfigFromEnv(env: NodeJS.ProcessEnv): AnswerReviewConfig | undefined {
  const baseUrl = env.BOSS_AGENT_OWNER_ANSWER_REVIEW_URL
  const apiKey = env.BOSS_AGENT_OWNER_ANSWER_REVIEW_KEY
  if (!baseUrl || !apiKey) return undefined
  const timeoutMs = Number(env.BOSS_AGENT_OWNER_ANSWER_REVIEW_TIMEOUT_MS ?? 10_000)
  const reviewer = createHttpReviewer({
    baseUrl,
    apiKey,
    model: env.BOSS_AGENT_OWNER_ANSWER_REVIEW_MODEL,
    ...(Number.isFinite(timeoutMs) && timeoutMs > 0 ? { timeoutMs } : {}),
  })
  return { reviewer }
}

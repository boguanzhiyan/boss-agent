/**
 * 工具可用性纠偏（deterministic guard，2026-11-24）。
 *
 * 现场问题：Boss Agent 在第一轮确实只拿到 4 个 Boss Agent 工具（当时的投影缺
 * butler.status），于是回答「接入六工具不在我的清单里」。此后投影补齐、
 * 请求里 14 个工具全在、系统提示 section 也逐字写明「权威清单」，模型仍然
 * 照着自己更早的结论拒绝（16:40 / 21:18 两次实测，request/header 里
 * boss_agent_integration_discover_schema 就在 tools 数组里）。
 *
 * 结论：把「工具是否可用」交给模型在历史里自行推断不可靠——系统提示位于
 * 上下文最前，模型更信对话里它自己说过的话。所以这里做确定性判定：
 * turn-stopping 时若回答出现「某工具不在清单里」且该工具本轮确实已注册，
 * 就用 harness 原生 steer 在同一轮追加一条纠偏消息（最新位置），让模型
 * 立即改口并调用工具；不需要 Owner 换会话、开权限或手工贴结果。
 */
import { createUserMessage } from '@deepseek-ai/dsh-llm'

// steer 消息的可区分 source kind：UI 把非 user kind 投影成 context/inject
// 节点，不冒充用户气泡（与 answer-review 的 'boss-agent-answer-review' 同款）。
declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'boss-agent-tool-availability': { kind: 'boss-agent-tool-availability' }
  }
}

/** 工具短名 → 模型口语里常用的简称（回答里往往只写后半段）。 */
const TOOL_ALIASES: Record<string, readonly string[]> = {
  boss_agent_integration_propose_connection: ['propose_connection'],
  boss_agent_integration_test_connection: ['test_connection'],
  boss_agent_integration_discover_schema: ['discover_schema'],
  boss_agent_integration_propose_mapping: ['propose_mapping'],
  boss_agent_integration_checkup: ['integration_checkup'],
  boss_agent_integration_publish_ontology: ['publish_ontology'],
  boss_agent_integration_publish_capabilities: ['publish_capabilities'],
  boss_agent_butler_connection_draft: ['butler_connection_draft'],
  boss_agent_butler_employee_draft: ['butler_employee_draft'],
  boss_agent_butler_binding_draft: ['butler_binding_draft'],
  boss_agent_search_knowledge: ['search_knowledge', 'knowledge_search'],
  boss_agent_get_document: ['get_document', 'knowledge_get'],
  boss_agent_ingest_document: ['ingest_document'],
  boss_agent_retry_knowledge_job: ['retry_knowledge_job'],
}

/** 否定式可用性断言（中文 + 英文口语）。 */
const DENIAL = /不在|没有|不含|未装配|未提供|不可用|不能用|无法调用|not\s+available|not\s+in\s+(?:my|the|this)\s+(?:tool\s+)?list/iu
/** 判断必须落在工具/清单语义上，避免把「不在知识库里」这类正常负向结论误判。 */
const TOOLISH = /工具|清单|tool/iu

/** 把一段文字里出现的工具（全名或简称）解析成规范名。 */
function toolsIn(text: string, available: readonly string[]): string[] {
  const lowered = text.toLowerCase()
  const found: string[] = []
  for (const name of available) {
    const forms = [name, ...(TOOL_ALIASES[name] ?? [])]
    if (forms.some(form => lowered.includes(form.toLowerCase()))) found.push(name)
  }
  return found
}

/** 「只有/仅有 …」子句里列出的工具集合（用于识别清单收窄断言）。 */
function onlySubset(text: string, available: readonly string[]): Set<string> {
  const subset = new Set<string>()
  const clause = /(?:只有|仅有|我只(?:能|有)|only)[^。\n]{0,160}/giu
  for (const match of text.matchAll(clause)) {
    for (const name of toolsIn(match[0].toLowerCase(), available)) subset.add(name)
  }
  return subset
}

/** 发布工具故意不进模型目录：它们需要 Owner 回执，由 Boss Agent 卡片直接调用。 */
const CARD_ONLY_TOOLS: ReadonlySet<string> = new Set([
  'boss_agent_integration_publish_ontology',
  'boss_agent_integration_publish_capabilities',
])

/** 这一段里是否点名了「本轮根本没注册」的工具——那种否认是对的，不能纠偏。 */
function mentionsUnregistered(sentence: string, available: readonly string[]): boolean {
  const lowered = sentence.toLowerCase()
  for (const match of lowered.matchAll(/boss_agent_[a-z0-9_]+/gu)) {
    if (!available.includes(match[0]) && !CARD_ONLY_TOOLS.has(match[0])) return true
  }
  for (const [name, aliases] of Object.entries(TOOL_ALIASES)) {
    if (available.includes(name) || CARD_ONLY_TOOLS.has(name)) continue
    if (aliases.some(alias => lowered.includes(alias))) return true
  }
  return false
}

/**
 * 回答里声称「不在清单里」、但本轮确实注册了的 Boss Agent 工具。
 * 纯函数（可单测）。两类证据：
 * - 同一句里既有否定断言（不在/没有/未装配…）又有工具名，且这句没有点名任何
 *   未注册工具（点名了的说明否认是对的）；
 * - 「只有 X、Y」把清单收窄成真子集——此时回答点名、却不在子集里的工具即被否认。
 * 都不满足（例如知识库「无相关记录」）时返回空数组。
 */
export function claimedMissingTools(answer: string, available: readonly string[]): string[] {
  if (answer === '' || available.length === 0) return []
  const missing = new Set<string>()

  // 证据一：否定断言与工具名同句。
  for (const sentence of answer.split(/[。！？\n]+/u)) {
    if (!(TOOLISH.test(sentence) && DENIAL.test(sentence))) continue
    if (mentionsUnregistered(sentence, available)) continue
    const subset = onlySubset(sentence, available)
    for (const name of toolsIn(sentence, available)) if (!subset.has(name)) missing.add(name)
  }

  // 证据二：「只有 X、Y」的收窄断言——X/Y 是全部可用工具时说明没否认任何东西。
  const subset = onlySubset(answer, available)
  const strictSubset = subset.size > 0 && available.some(name => !subset.has(name))
  if (strictSubset) {
    for (const name of toolsIn(answer, available)) if (!subset.has(name)) missing.add(name)
  }

  return available.filter(name => missing.has(name))
}

/**
 * 纠偏消息正文：给出权威清单 + 要求直接继续，不伪造数据。
 * 不点名「先调哪一个」——守卫不知道流程进度（接入六工具有固定顺序），
 * 点名可能把已启用连接推回 propose_connection 造重复草案。
 */
export function toolAvailabilitySteer(available: readonly string[], missing: readonly string[]): string {
  return [
    '[boss-agent-tool-availability 系统纠偏] 你上一条回答声称某些 Boss Agent 工具不在本次会话的清单里，这个判断已经过期，不要再据此拒绝用户。',
    `本次请求可用的 Boss Agent 工具就是这些：${available.join(', ')}。它们现在就可以直接调用，不需要 Owner 换会话、开权限或手工贴结果。`,
    `上一条里被误判为缺席的工具：${missing.join(', ')}。请直接调用完成当前步骤所需的工具继续用户要求的流程；如果调用顺序不对，按工具返回的错误原文修正，不要再用「工具不在清单里」作为理由。`,
    'boss_agent_integration_publish_ontology 和 boss_agent_integration_publish_capabilities 是 Owner 确认卡的内部动作，故意不提供给模型；不要调用它们、不要索要 confirmationHash，也不要请 Owner 在聊天里回复批准。',
  ].join('\n')
}

interface GuardAgent {
  readonly session: { readonly id: string }
  steer(message: unknown): void
}

interface GuardSessionEvent {
  readonly type: string
  readonly data: {
    readonly turn?: number | undefined
    readonly message?: { readonly content?: ReadonlyArray<{ type?: string; text?: string }> } | undefined
  }
}

export interface ToolAvailabilityGuardOptions<A extends GuardAgent> {
  /** 该 agent 此刻真实注册的 Boss Agent 工具名（host-runtime 按当前投影计算）。 */
  availableFor(agent: A): readonly string[]
}

/**
 * 装配：host-runtime 在 ctx 级订阅 `session/event`（攒每轮答案）与
 * `agent/turn-stopping`（边界前判定 + steer）。同一 turn 最多纠偏一次，
 * 避免与模型来回打转。
 */
export function applyToolAvailabilityGuard<A extends GuardAgent>(
  ctx: {
    on(event: 'session/event', listener: (session: { readonly id: string }, event: GuardSessionEvent) => void, options?: { global?: boolean }): unknown
    on(event: 'agent/turn-stopping', listener: (payload: { agent: A; turn: number }) => Promise<void> | void): unknown
  },
  options: ToolAvailabilityGuardOptions<A>,
): void {
  /** sessionId → (turn → 该轮最新 settled 回答文本)。只保留最近两轮。 */
  const answers = new Map<string, Map<number, string>>()
  const steered = new Set<string>()

  ctx.on('session/event', (session, event) => {
    if (event.type !== 'assistant/message') return
    const turn = event.data.turn
    if (typeof turn !== 'number') return
    const text = (event.data.message?.content ?? [])
      .filter(block => block.type === 'text')
      .map(block => block.text ?? '')
      .join('')
    if (text === '') return
    let byTurn = answers.get(session.id)
    if (byTurn === undefined) {
      byTurn = new Map()
      answers.set(session.id, byTurn)
    }
    byTurn.set(turn, text)
    for (const key of byTurn.keys()) if (key < turn - 1) byTurn.delete(key)
    // 2026-12-11：session/event 自 harness backend-only（11-26）后从 session
    // carrier 分发，非 global 监听收不到（同 answer-review 病灶）。
  }, { global: true })

  ctx.on('agent/turn-stopping', ({ agent, turn }) => {
    const answer = answers.get(agent.session.id)?.get(turn)
    if (answer === undefined) return
    let available: readonly string[]
    try {
      available = options.availableFor(agent)
    } catch {
      return
    }
    const missing = claimedMissingTools(answer, available)
    if (missing.length === 0) return
    const key = `${agent.session.id}:${turn}`
    if (steered.has(key)) return
    try {
      agent.steer(createUserMessage({
        content: [{ type: 'text', text: toolAvailabilitySteer(available, missing) }],
        source: { kind: 'boss-agent-tool-availability' },
      }))
      steered.add(key)
    } catch {
      // 纠偏是本轮的可选增强：steer 失败（例如宿主拒绝该 source kind）
      // 绝不能把用户这一轮变成错误——放行原回答，让人来接手。
    }
  })
}
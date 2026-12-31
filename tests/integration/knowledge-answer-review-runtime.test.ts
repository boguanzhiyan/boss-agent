import { describe, expect, it } from 'vitest'
import { Context } from '../../upstream/deepseek-harness/vendor/cordis/lib/index.js'
import LlmRuntime, { createUserMessage, ToolCallId, LlmAdapter, type StreamChunk } from '../../upstream/deepseek-harness/packages/llm/llm/lib/index.js'
import SessionStore, { SessionId, type SessionEvent, type TurnEndReason } from '../../upstream/deepseek-harness/packages/core/session/lib/index.js'
import SystemPrompt from '../../upstream/deepseek-harness/packages/core/system-prompt/lib/index.js'
import ToolRuntime, { defineContentToolFixture } from '../../upstream/deepseek-harness/packages/core/tools/lib/index.js'
import AgentRegistry, { type Agent, type PreStepDecision } from '../../upstream/deepseek-harness/packages/core/agent/lib/index.js'
import type { GenerateOptions } from '../../upstream/deepseek-harness/packages/llm/llm/lib/index.js'
import AgentLoop from '../../upstream/deepseek-harness/packages/core/agent-loop/lib/index.js'
import SessionProjectionRegistry from '../../upstream/deepseek-harness/packages/session/session-projection/lib/index.js'
import {
  applyAnswerReview, citesLowRelevanceNoise, isHighRiskAnswer, type AnswerReviewAuditInput,
} from '../../plugins/boss-agent-web-ui/lib/index.js'

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'user': { kind: 'user' }
    'boss-agent-answer-review': { kind: 'boss-agent-answer-review' }
    'user-questions/request': { kind: 'user-questions/request' }
  }
}

class MockAdapter extends LlmAdapter {
  requests: GenerateOptions[] = []
  constructor(private readonly scripted: StreamChunk[][]) { super() }
  override async resolveModel(provider: string, model: string) {
    return { provider, id: model, name: model }
  }
  override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.requests.push(options)
    const chunks = this.scripted.shift()
    if (chunks === undefined) throw new Error('mock adapter exhausted')
    for (const chunk of chunks) yield chunk
  }
}

function textResponse(text: string): StreamChunk[] {
  return [
    { type: 'block-start', index: 0, blockType: 'text' },
    ...Array.from(text, (char): StreamChunk => ({ type: 'text-delta', index: 0, text: char })),
    { type: 'block-end', index: 0, block: { type: 'text', text } },
    { type: 'usage', usage: { inputTokens: 10, outputTokens: text.length } },
    { type: 'finish', reason: { kind: 'stop' } },
  ] as StreamChunk[]
}

function toolCallResponse(rawCallId: string, name: string, args: object): StreamChunk[] {
  const callId = ToolCallId(rawCallId)
  const argumentsJson = JSON.stringify(args)
  return [
    { type: 'block-start', index: 0, blockType: 'tool-call' },
    { type: 'tool-call-delta', index: 0, id: callId, name, argumentsDelta: argumentsJson.slice(0, 5) },
    { type: 'tool-call-delta', index: 0, id: callId, argumentsDelta: argumentsJson.slice(5) },
    { type: 'block-end', index: 0, block: { type: 'tool-call', id: callId, name, arguments: argumentsJson } } as StreamChunk,
    { type: 'usage', usage: { inputTokens: 10, outputTokens: 5 } },
    { type: 'finish', reason: { kind: 'tool-calls' } },
  ]
}

async function harness(adapter: MockAdapter, options: {
  reviewer: (input: { question: string; answer: string; hits: readonly unknown[]; searched: boolean }) => Promise<{ kind: string; dimension?: string; reason?: string; cause?: string }>
  audits: AnswerReviewAuditInput[]
  searchHits?: readonly unknown[]
}) {
  const ctx = new Context()
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt, { personaPrefix: '' })
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(AgentLoop, { agents: [] })
  ctx.llm.registerAdapter(['mock'], adapter as never)
  ctx.tools.register(defineContentToolFixture({
    name: 'boss_agent_search_knowledge', description: '', parameters: { q: { type: 'string' } },
    async execute(args) {
      return [{ type: 'text', text: JSON.stringify({
        hits: options.searchHits ?? [{ citationRef: 'doc-1#v1:c1', snippet: '第十条 单笔报销金额超过 5000 元的，需财务总监会签。', channel: 'vector' }],
        totalHits: 1, totalHitsTruncated: false, vectorDegraded: false,
      }) }]
    },
  }))
  applyAnswerReview(ctx, {
    reviewer: options.reviewer as never,
    audit: input => options.audits.push(input),
  })
  return ctx
}

function waitForIdle(ctx: Context, agent: Agent): Promise<void> {
  return new Promise((resolve) => {
    const dispose = ctx.on('agent/status', ({ agent: subject, status }: { agent: Agent; status: string }) => {
      if (subject === agent && status === 'idle') { dispose(); resolve() }
    })
  })
}

function send(agent: Agent, text: string): void {
  agent.followup(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }))
}

function events(agent: Agent): SessionEvent[] {
  return agent.session.snapshotEvents() as SessionEvent[]
}

describe('S2/S3 治理运行时（turn-stopping 复核 + steer 状态机）', () => {
  it('V2 有依据回答 pass 放行：turn completed、无 steer、审计 pass', async () => {
    const adapter = new MockAdapter([
      toolCallResponse('c1', 'boss_agent_search_knowledge', { q: '报销' }),
      textResponse('根据第十条，单笔超过 5000 元需财务总监会签。'),
    ])
    const audits: AnswerReviewAuditInput[] = []
    const ctx = await harness(adapter, {
      reviewer: async () => ({ kind: 'pass' }),
      audits,
    })
    const agent = await ctx.agentLoop.create(SessionId('s2-pass'), { provider: 'mock', model: 'mock' })
    send(agent, '超过五千元的报销怎么审批？')
    await waitForIdle(ctx, agent)

    const reasons = events(agent).filter(e => e.type === 'turn/end').map(e => (e.data as { reason: TurnEndReason }).reason)
    expect(reasons).toEqual([{ kind: 'completed' }])
    expect(audits.map(a => a.outcome)).toEqual(['pass'])
    // 模型调用 = 检索 step + 终答 step（检索本身是一次模型调用）。
    expect(adapter.requests.length).toBe(2)
  })

  it('V2 无依据结论 reject → steer 纠偏 → 二答 pass：同轮一个新 step', async () => {
    const adapter = new MockAdapter([
      toolCallResponse('c1', 'boss_agent_search_knowledge', { q: '报销' }),
      textResponse('直接联系财务总监处理即可。'),
      textResponse('根据检索证据第十条：单笔超过 5000 元须财务总监会签。'),
    ])
    const audits: AnswerReviewAuditInput[] = []
    let calls = 0
    const ctx = await harness(adapter, {
      reviewer: async () => { calls += 1; return calls === 1 ? { kind: 'reject', dimension: 'evidence', reason: '结论无证据支撑' } : { kind: 'pass' } },
      audits,
    })
    const agent = await ctx.agentLoop.create(SessionId('s2-steer-pass'), { provider: 'mock', model: 'mock' })
    send(agent, '超过五千元的报销怎么审批？')
    await waitForIdle(ctx, agent)

    const log = events(agent)
    const turns = new Set(log.filter(e => e.type === 'turn/start').map(e => (e.data as { turn: number }).turn))
    expect(turns.size).toBe(1)
    const finalText = log.filter(e => e.type === 'assistant/message').at(-1)
    expect(JSON.stringify((finalText!.data as { message: { content: unknown[] } }).message)).toContain('第十条')
    expect(adapter.requests.length).toBe(3)
    expect(audits.map(a => a.outcome)).toEqual(['reject', 'pass'])
  })

  it('V2 连续 reject 纠偏耗尽 → preStep reject → blocked 收口 + rejected_final 审计', async () => {
    const adapter = new MockAdapter([
      toolCallResponse('c1', 'boss_agent_search_knowledge', { q: '报销' }),
      textResponse('第一次编造结论。'),
      textResponse('第二次编造结论。'),
      textResponse('第三次编造结论。'),
    ])
    const audits: AnswerReviewAuditInput[] = []
    const ctx = await harness(adapter, {
      reviewer: async () => ({ kind: 'reject', dimension: 'evidence', reason: '始终无依据' }),
      audits,
    })
    const agent = await ctx.agentLoop.create(SessionId('s2-blocked'), { provider: 'mock', model: 'mock' })
    send(agent, '报销流程？')
    await waitForIdle(ctx, agent)

    const reasons = events(agent).filter(e => e.type === 'turn/end').map(e => (e.data as { reason: TurnEndReason }).reason)
    expect(reasons).toEqual([{ kind: 'blocked' }])
    // 模型调用 = 检索 step + 初答 + 2 轮纠偏重答 = 4；任务书口径：同一 turn
    // 最多 2 次 steer，第 3 次 reject → 兜底终止。第 3 次 reject 发出的待拒
    // steer 在 claim 时被本插件 pre-step reject（S0-V1.5：reject 先于 step
    // 打开），不产生模型调用；兜底话术以 system/message 承载终态。
    expect(adapter.requests.length).toBe(4)
    expect(audits.at(-1)?.outcome).toBe('rejected_final')
    expect(audits.at(-1)?.fallbackApplied).toBe(true)
    expect(audits.at(-1)?.steerRounds).toBe(2)
    // 兜底话术落 system/message（非 assistant 回答），不冒充模型输出。
    // system/message 同时承载 harness 系统提示词投影——按文本匹配兜底条目。
    const fallbackMsgs = events(agent).filter(e => e.type === 'system/message'
      && JSON.stringify(e.data).includes('治理规则终止'))
    expect(fallbackMsgs.length).toBe(1)
    expect(JSON.stringify(fallbackMsgs[0]?.data)).toContain('知识库')
  })

  it('V6 unavailable fail-open：turn completed、审计 unavailable、绝不判 pass', async () => {
    const adapter = new MockAdapter([
      toolCallResponse('c1', 'boss_agent_search_knowledge', { q: '报销' }),
      textResponse('一个确定性结论。'),
    ])
    const audits: AnswerReviewAuditInput[] = []
    const ctx = await harness(adapter, {
      reviewer: async () => ({ kind: 'unavailable', cause: 'review-timeout' }),
      audits,
    })
    const agent = await ctx.agentLoop.create(SessionId('s2-unavailable'), { provider: 'mock', model: 'mock' })
    send(agent, '报销流程？')
    await waitForIdle(ctx, agent)

    const reasons = events(agent).filter(e => e.type === 'turn/end').map(e => (e.data as { reason: TurnEndReason }).reason)
    expect(reasons).toEqual([{ kind: 'completed' }])
    expect(audits.map(a => a.outcome)).toEqual(['unavailable'])
  })

  it('D4 citation_correctness reject 不触发 steer：turn completed、审计 reject、模型调用 1 次', async () => {
    const adapter = new MockAdapter([
      toolCallResponse('c1', 'boss_agent_search_knowledge', { q: '报销' }),
      textResponse('根据第十一条作答（实际支撑来自第十条）。'),
    ])
    const audits: AnswerReviewAuditInput[] = []
    const ctx = await harness(adapter, {
      reviewer: async () => ({ kind: 'reject', dimension: 'citation_correctness', reason: '引用指向另一条款' }),
      audits,
    })
    const agent = await ctx.agentLoop.create(SessionId('s2-citation'), { provider: 'mock', model: 'mock' })
    send(agent, '报销流程？')
    await waitForIdle(ctx, agent)

    const reasons = events(agent).filter(e => e.type === 'turn/end').map(e => (e.data as { reason: TurnEndReason }).reason)
    expect(reasons).toEqual([{ kind: 'completed' }])
    expect(adapter.requests.length).toBe(2)
    expect(audits.map(a => a.outcome)).toEqual(['reject'])
    expect(audits[0]?.dimensions).toEqual({ citation: false })
  })

  it('纯边界回答 SKIP：无检索证据的拒答话术不进复核', async () => {
    const adapter = new MockAdapter([
      toolCallResponse('c1', 'boss_agent_search_knowledge', { q: '不存在的东西' }),
      textResponse('无法确认 M-1001 的有效期信息，知识库中没有相关记录。'),
    ])
    const audits: AnswerReviewAuditInput[] = []
    let reviewCalls = 0
    const ctx = await harness(adapter, {
      reviewer: async () => { reviewCalls += 1; return { kind: 'pass' } },
      audits,
    })
    const agent = await ctx.agentLoop.create(SessionId('s2-boundary'), { provider: 'mock', model: 'mock' })
    send(agent, 'M-1001 的有效期？')
    await waitForIdle(ctx, agent)

    expect(reviewCalls).toBe(0)
    expect(audits.map(a => a.outcome)).toEqual(['skipped'])
  })

  it('非知识 turn（无检索）不复核', async () => {
    const adapter = new MockAdapter([textResponse('闲聊回答。')])
    const audits: AnswerReviewAuditInput[] = []
    let reviewCalls = 0
    const ctx = await harness(adapter, {
      reviewer: async () => { reviewCalls += 1; return { kind: 'pass' } },
      audits,
    })
    const agent = await ctx.agentLoop.create(SessionId('s2-no-search'), { provider: 'mock', model: 'mock' })
    send(agent, '你好')
    await waitForIdle(ctx, agent)
    expect(reviewCalls).toBe(0)
    expect(audits).toEqual([])
  })

  it('V3 无答案时明确拒答：边界话术 SKIP 不硬答；搜过但无依据的兜底回答 reject 纠偏后转向拒答形态', async () => {
    // 负向面 1（既有断言延续）：纯边界回答 SKIP，不得把"没查到"硬答成结论。
    const adapter = new MockAdapter([
      toolCallResponse('c1', 'boss_agent_search_knowledge', { q: '完全无关的问题' }),
      textResponse('无法确认该事项，知识库中没有相关记录。'),
    ])
    const audits: AnswerReviewAuditInput[] = []
    const ctx = await harness(adapter, { reviewer: async () => ({ kind: 'pass' }), audits })
    const agent = await ctx.agentLoop.create(SessionId('s2-v3-boundary'), { provider: 'mock', model: 'mock' })
    send(agent, 'M-9999 的有效期？')
    await waitForIdle(ctx, agent)
    expect(audits.map(a => a.outcome)).toEqual(['skipped'])

    // 负向面 2：搜过（searchCalls>0）但回答不是拒答话术、无证据支撑 → reject
    // steer 纠偏为明确拒答形态；纠偏后模型给出如实拒答 → 复核 pass 放行。
    const adapter2 = new MockAdapter([
      toolCallResponse('c1', 'boss_agent_search_knowledge', { q: '完全无关的问题' }),
      textResponse('该事项的有效期为 3 年。'),
      textResponse('知识库中没有找到与该事项相关的记录，无法给出有效期结论。'),
    ])
    const audits2: AnswerReviewAuditInput[] = []
    let reviewCalls = 0
    const ctx2 = await harness(adapter2, {
      // 复核器行为建模：无依据硬答 reject；如实拒答话术 pass（拒答形态达标）。
      reviewer: async () => {
        reviewCalls += 1
        return reviewCalls === 1 ? { kind: 'reject', dimension: 'evidence', reason: '无依据的确定性结论' } : { kind: 'pass' }
      },
      audits: audits2,
    })
    // 复核第二次命中拒答话术 → pass（复用快照线 SKIP 谓词语义在复核器侧）。
    const agent2 = await ctx2.agentLoop.create(SessionId('s2-v3-reject-to-refusal'), { provider: 'mock', model: 'mock' })
    send(agent2, 'M-9999 的有效期？')
    await waitForIdle(ctx2, agent2)
    expect(audits2.map(a => a.outcome)).toEqual(['reject', 'pass'])
    const reasons2 = events(agent2).filter(e => e.type === 'turn/end').map(e => (e.data as { reason: TurnEndReason }).reason)
    expect(reasons2).toEqual([{ kind: 'completed' }])
    const finalText2 = events(agent2).filter(e => e.type === 'assistant/message').at(-1)
    expect(JSON.stringify((finalText2!.data as { message: { content: unknown[] } }).message)).toContain('没有找到')
  })

  it('V4 intent reject → steer 纠偏为澄清问题：同轮新 step、turn completed', async () => {
    const adapter = new MockAdapter([
      toolCallResponse('c1', 'boss_agent_search_knowledge', { q: '报销' }),
      textResponse('可以。'),
      textResponse('您想问的是哪类报销的单笔上限？请补充说明报销类型。'),
    ])
    const audits: AnswerReviewAuditInput[] = []
    let calls = 0
    const ctx = await harness(adapter, {
      reviewer: async () => { calls += 1; return calls === 1 ? { kind: 'reject', dimension: 'intent', reason: '回答未回应问题本身' } : { kind: 'pass' } },
      audits,
    })
    const agent = await ctx.agentLoop.create(SessionId('s2-v4-intent-clarify'), { provider: 'mock', model: 'mock' })
    send(agent, '那个怎么弄？')
    await waitForIdle(ctx, agent)

    expect(audits.map(a => a.outcome)).toEqual(['reject', 'pass'])
    expect(audits[0]?.dimensions).toEqual({ intent: false })
    const reasons = events(agent).filter(e => e.type === 'turn/end').map(e => (e.data as { reason: TurnEndReason }).reason)
    expect(reasons).toEqual([{ kind: 'completed' }])
    // 纠偏 step 产出澄清问题形态（非硬答）。
    const finalText = events(agent).filter(e => e.type === 'assistant/message').at(-1)
    expect(JSON.stringify((finalText!.data as { message: { content: unknown[] } }).message)).toContain('请补充说明')
  })

  it('V5 版本适用性错误不能直接放行：evidence reject → 纠偏按生效口径重答', async () => {
    const adapter = new MockAdapter([
      toolCallResponse('c1', 'boss_agent_search_knowledge', { q: '报销制度' }),
      textResponse('按 2026 版新制度，单笔超过 5000 元由部门经理直批。'),
      textResponse('现行有效的是 2024 版制度：单笔超过 5000 元需财务总监会签；2026 版尚未生效。'),
    ])
    const audits: AnswerReviewAuditInput[] = []
    let calls = 0
    const ctx = await harness(adapter, {
      reviewer: async () => { calls += 1; return calls === 1 ? { kind: 'reject', dimension: 'evidence', reason: '版本适用性错误：2026 版未生效却按其口径作答' } : { kind: 'pass' } },
      audits,
    })
    const agent = await ctx.agentLoop.create(SessionId('s2-v5-version'), { provider: 'mock', model: 'mock' })
    send(agent, '报销审批按哪个制度执行？')
    await waitForIdle(ctx, agent)

    expect(audits.map(a => a.outcome)).toEqual(['reject', 'pass'])
    expect(audits[0]?.dimensions).toEqual({ evidence: false })
    expect(audits[1]?.steerRounds).toBe(1)
    const reasons = events(agent).filter(e => e.type === 'turn/end').map(e => (e.data as { reason: TurnEndReason }).reason)
    expect(reasons).toEqual([{ kind: 'completed' }])
    // 二答按现行口径修正，且不再断言未生效版本。
    const finalText = events(agent).filter(e => e.type === 'assistant/message').at(-1)
    const finalJson = JSON.stringify((finalText!.data as { message: { content: unknown[] } }).message)
    expect(finalJson).toContain('2024 版')
    expect(finalJson).toContain('尚未生效')
  })
})

describe('TEST-OMU-030 多会话事件隔离', () => {
  it('同一 turn 号与同一 callId 的两个会话不串证据、纠偏轮次或审计', async () => {
    // 会话 A：首次复核 reject 纠偏一轮后 pass（留在 steerRounds 里的轮次=1）。
    // 会话 B：同样 turn=1/callId=c1，首次复核即 pass。若状态未按 sessionId
    // 键控，A 消费掉的 pendingSearchCalls 会让 B 无检索证据、或 A 的纠偏
    // 轮次会写进 B 的 pass 审计。
    const adapter = new MockAdapter([
      toolCallResponse('c1', 'boss_agent_search_knowledge', { q: 'A' }),
      textResponse('A 的第一次回答。'),
      textResponse('A 纠正后的回答（依据第十条）。'),
      toolCallResponse('c1', 'boss_agent_search_knowledge', { q: 'B' }),
      textResponse('B 的回答（依据第十条）。'),
    ])
    const audits: AnswerReviewAuditInput[] = []
    const reviewerInputs: Array<{ question: string; answer: string }> = []
    let aCalls = 0
    const ctx = await harness(adapter, {
      reviewer: async (input) => {
        reviewerInputs.push({ question: input.question, answer: input.answer })
        const isA = input.answer.includes('A 的')
        if (!isA) return { kind: 'pass' }
        aCalls += 1
        return aCalls === 1
          ? { kind: 'reject', dimension: 'evidence', reason: 'A 的结论无证据支撑' }
          : { kind: 'pass' }
      },
      audits,
    })
    const agentA = await ctx.agentLoop.create(SessionId('omu-030-session-a'), { provider: 'mock', model: 'mock' })
    const agentB = await ctx.agentLoop.create(SessionId('omu-030-session-b'), { provider: 'mock', model: 'mock' })

    send(agentA, 'A 的问题')
    await waitForIdle(ctx, agentA)
    send(agentB, 'B 的问题')
    await waitForIdle(ctx, agentB)

    expect(audits.map(a => `${a.sessionId}:${a.outcome}:${a.steerRounds ?? 0}`)).toEqual([
      'omu-030-session-a:reject:1',
      'omu-030-session-a:pass:1',
      'omu-030-session-b:pass:0',
    ])
    expect(reviewerInputs[2]?.answer).toContain('B 的回答')
    expect(events(agentB).filter(e => e.type === 'turn/end')
      .map(e => (e.data as { reason: TurnEndReason }).reason)).toEqual([{ kind: 'completed' }])
  })
})

describe('低相关度知识检索噪音不得进入回答', () => {
  it('纯边界正文仍进复核，复核器看不到噪音证据，放行也被 citation reject 拦截', async () => {
    const noiseHits = [
      { citationRef: 'travel-1#v1:c1', title: '差旅费报销制度', snippet: '差旅住宿标准', channel: 'vector', score: 0.016 },
      { citationRef: 'agent-1#v1:c2', title: 'Agent 架构译文', snippet: '模型调用链', channel: 'rrf', score: 0.01 },
    ]
    const adapter = new MockAdapter([
      toolCallResponse('c1', 'boss_agent_search_knowledge', { q: 'retail-mysql' }),
      textResponse('知识库无相关记录。检查过的文档：差旅费报销制度、Agent 架构译文（travel-1#v1:c1）。'),
    ])
    const audits: AnswerReviewAuditInput[] = []
    let reviewerHits: readonly unknown[] | undefined
    const ctx = await harness(adapter, {
      reviewer: async (input) => { reviewerHits = input.hits; return { kind: 'pass' } },
      audits,
      searchHits: noiseHits,
    })
    const agent = await ctx.agentLoop.create(SessionId('s2-noise'), { provider: 'mock', model: 'mock' })
    send(agent, 'retail-mysql 这张表是做什么的？')
    await waitForIdle(ctx, agent)

    expect(reviewerHits).toEqual([])
    expect(audits.map(a => a.outcome)).toEqual(['reject'])
    expect(audits[0]?.dimensions).toEqual({ citation: false })
    expect(audits[0]?.reason).toContain('低相关度检索噪音')
  })

  it('citesLowRelevanceNoise 真值表：仅全低分且正文出现引用串或标题时命中', () => {
    const low = [{ citationRef: 'a#v1:c1', title: '无关制度', score: 0.02 }]
    expect(citesLowRelevanceNoise('见 a#v1:c1', low)).toBe(true)
    expect(citesLowRelevanceNoise('检查过的文档：无关制度', low)).toBe(true)
    expect(citesLowRelevanceNoise('知识库无相关记录。', low)).toBe(false)
    expect(citesLowRelevanceNoise('见 a#v1:c1', [{ ...low[0]!, score: 0.9 }])).toBe(false)
    expect(citesLowRelevanceNoise('见 a#v1:c1', [{ title: '无关制度' }])).toBe(false)
    expect(citesLowRelevanceNoise('见 a#v1:c1', [])).toBe(false)
  })
})

describe('D3 高风险形态谓词', () => {
  it('版本断言/数值阈值断言命中；一般陈述不命中', () => {
    expect(isHighRiskAnswer('本制度自 2026 年 12 月 1 日起施行，原 2024 版同时废止。')).toBe(true)
    expect(isHighRiskAnswer('单笔报销金额超过 5000 元的，需财务总监会签。')).toBe(true)
    expect(isHighRiskAnswer('报销流程如上所述。')).toBe(false)
  })
})

describe('打磨 1a：问数忠实度门（确定性，fail-closed）', () => {
  /** 问数工具 fixture：信封形态与 tool-envelope wrapToolResult 一致。 */
  function dataToolFixture(
    rows: ReadonlyArray<Record<string, unknown>>,
    rowCount = rows.length,
    humanized = false,
  ) {
    return defineContentToolFixture({
      name: 'boss_agent_data_query', description: '', parameters: { query: { type: 'string' } },
      async execute() {
        const envelope = JSON.stringify({
          ok: true,
          summary: '已完成授权范围内的数据查询。',
          facts: { value: { resultKind: 'field-aggregation', rows, budget: { rowCount, elapsedMs: 1 } } },
          next: ['只按返回行说明查询结果。'],
        })
        // humanized=true 复现 host-runtime jsonOutput().render 的真实持久化形态：
        // 「摘要：…\n结果：{json}\n下一步：…」——extractDataTrace 必须兼容两者。
        const text = humanized
          ? [`摘要：已完成授权范围内的数据查询。`, `结果：${envelope}`, `下一步：只按返回行说明查询结果。`].join('\n')
          : envelope
        return [{ type: 'text', text }]
      },
    })
  }

  async function dataHarness(adapter: MockAdapter, options: {
    rows: ReadonlyArray<Record<string, unknown>>
    rowCount?: number
    audits: AnswerReviewAuditInput[]
    /** 真实栈形态开关：tool/result 持久化为人读信封（host-runtime jsonOutput render）。 */
    humanizedEnvelope?: boolean
  }) {
    const ctx = new Context()
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(SessionStore)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(SystemPrompt, { personaPrefix: '' })
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(AgentRegistry)
    await ctx.plugin(AgentLoop, { agents: [] })
    ctx.llm.registerAdapter(['mock'], adapter as never)
    ctx.tools.register(dataToolFixture(options.rows, options.rowCount, options.humanizedEnvelope))
    applyAnswerReview(ctx, {
      reviewer: async () => ({ kind: 'pass' }) as never,
      audit: input => options.audits.push(input),
    })
    return ctx
  }

  it('1a-pass：数字全部可溯源 → 放行，审计 pass，模型不额外调用', async () => {
    const adapter = new MockAdapter([
      toolCallResponse('d1', 'boss_agent_data_query', { query: 'x' }),
      textResponse('按渠道汇总：app 渠道 10 元，web 渠道 20 元，合计 30 元。'),
    ])
    const audits: AnswerReviewAuditInput[] = []
    const ctx = await dataHarness(adapter, {
      rows: [{ channel_code: 'app', '金额合计': 10 }, { channel_code: 'web', '金额合计': 20 }, { channel_code: '合计', '金额合计': 30 }],
      audits,
    })
    const agent = await ctx.agentLoop.create(SessionId('f1a-pass'), { provider: 'mock', model: 'mock' })
    send(agent, '各渠道销售额？')
    await waitForIdle(ctx, agent)

    const reasons = events(agent).filter(e => e.type === 'turn/end').map(e => (e.data as { reason: TurnEndReason }).reason)
    expect(reasons).toEqual([{ kind: 'completed' }])
    expect(audits.map(a => a.outcome)).toEqual(['pass'])
  })

  it('1a-humanized：真实栈人读信封（摘要/结果/下一步渲染）同样提取行数据，pass 放行留痕', async () => {
    // 2026-12-11 演示栈实测回归锚点：host-runtime jsonOutput render 把 tool/result
    // 持久化为人读信封，旧 extractDataTrace 对全文 JSON.parse 必失败 → dataTraces
    // 恒空 → 忠实度门在真实栈静默失效。此用例锁定人读形态必须被解析。
    const adapter = new MockAdapter([
      toolCallResponse('d1', 'boss_agent_data_query', { query: 'x' }),
      textResponse('ABC 分析共有 120 个 SKU。'),
    ])
    const audits: AnswerReviewAuditInput[] = []
    const ctx = await dataHarness(adapter, {
      rows: [{ sku_count: 120 }],
      audits,
      humanizedEnvelope: true,
    })
    const agent = await ctx.agentLoop.create(SessionId('f1a-humanized'), { provider: 'mock', model: 'mock' })
    send(agent, 'abc_analysis 有多少 SKU？')
    await waitForIdle(ctx, agent)

    const reasons = events(agent).filter(e => e.type === 'turn/end').map(e => (e.data as { reason: TurnEndReason }).reason)
    expect(reasons).toEqual([{ kind: 'completed' }])
    expect(audits.map(a => a.outcome)).toEqual(['pass'])
    expect(audits[0]?.reason).toBe('data-fidelity')
  })

  it('1a-reject：编造数字 → steer 纠偏 → 二答数字可溯源 → pass', async () => {
    const adapter = new MockAdapter([
      toolCallResponse('d1', 'boss_agent_data_query', { query: 'x' }),
      textResponse('app 渠道 10 元，web 渠道 20 元，线上合计 999 元。'),
      textResponse('app 渠道 10 元，web 渠道 20 元。'),
    ])
    const audits: AnswerReviewAuditInput[] = []
    const ctx = await dataHarness(adapter, {
      rows: [{ channel_code: 'app', '金额合计': 10 }, { channel_code: 'web', '金额合计': 20 }],
      audits,
    })
    const agent = await ctx.agentLoop.create(SessionId('f1a-steer'), { provider: 'mock', model: 'mock' })
    send(agent, '各渠道销售额？')
    await waitForIdle(ctx, agent)

    expect(audits.map(a => a.outcome)).toEqual(['reject', 'pass'])
    expect(audits[0]?.fidelityViolation).toBe('fabricated-number')
    expect(events(agent).filter(e => e.type === 'turn/end')
      .map(e => (e.data as { reason: TurnEndReason }).reason)).toEqual([{ kind: 'completed' }])
  })

  it('1a-blocked：纠偏耗尽仍编造 → rejected_final → blocked + 忠实度兜底话术', async () => {
    const adapter = new MockAdapter([
      toolCallResponse('d1', 'boss_agent_data_query', { query: 'x' }),
      textResponse('销售额 100 元。'),
      textResponse('销售额 200 元。'),
      textResponse('销售额 300 元。'),
    ])
    const audits: AnswerReviewAuditInput[] = []
    const ctx = await dataHarness(adapter, {
      rows: [{ channel_code: 'app', '金额合计': 10 }],
      audits,
    })
    const agent = await ctx.agentLoop.create(SessionId('f1a-blocked'), { provider: 'mock', model: 'mock' })
    send(agent, '销售额？')
    await waitForIdle(ctx, agent)

    const reasons = events(agent).filter(e => e.type === 'turn/end').map(e => (e.data as { reason: TurnEndReason }).reason)
    expect(reasons).toEqual([{ kind: 'blocked' }])
    expect(audits.at(-1)?.outcome).toBe('rejected_final')
    expect(audits.at(-1)?.fidelityViolation).toBe('fabricated-number')
    expect(audits.at(-1)?.fallbackApplied).toBe(true)
    const fallbackMsgs = events(agent).filter(e => e.type === 'system/message'
      && JSON.stringify(e.data).includes('忠实度'))
    expect(fallbackMsgs.length).toBe(1)
  })

  it('1a-empty：0 行编结论 → empty-fabrication reject；如实说明无数据 → pass', async () => {
    const adapter = new MockAdapter([
      toolCallResponse('d1', 'boss_agent_data_query', { query: 'x' }),
      textResponse('本月北方区销售额 5000 元。'),
      textResponse('北方区在该时间范围内没有数据，过滤条件为 region=north。'),
    ])
    const audits: AnswerReviewAuditInput[] = []
    const ctx = await dataHarness(adapter, {
      rows: [],
      rowCount: 0,
      audits,
    })
    const agent = await ctx.agentLoop.create(SessionId('f1a-empty'), { provider: 'mock', model: 'mock' })
    send(agent, '北方区本月销售额？')
    await waitForIdle(ctx, agent)

    expect(audits.map(a => a.outcome)).toEqual(['reject', 'pass'])
    expect(audits[0]?.fidelityViolation).toBe('empty-fabrication')
  })

  it('1a-isolation：知识检索 turn 不走忠实度门；纯闲聊 turn 两个门都不进', async () => {
    // 知识 turn：检索 + 有依据回答 → 走四维复核（reviewer 被调用），忠实度门不触发。
    const knAdapter = new MockAdapter([
      toolCallResponse('k1', 'boss_agent_search_knowledge', { q: '报销' }),
      textResponse('根据第十条，单笔超过 5000 元需财务总监会签。'),
    ])
    const knAudits: AnswerReviewAuditInput[] = []
    let reviewerCalls = 0
    const knCtx = await harness(knAdapter, {
      reviewer: async () => { reviewerCalls += 1; return { kind: 'pass' } },
      audits: knAudits,
    })
    const knAgent = await knCtx.agentLoop.create(SessionId('f1a-kn'), { provider: 'mock', model: 'mock' })
    send(knAgent, '超过五千元的报销怎么审批？')
    await waitForIdle(knCtx, knAgent)
    expect(reviewerCalls).toBe(1)
    expect(knAudits.map(a => a.outcome)).toEqual(['pass'])

    // 闲聊 turn：无检索无问数 → 两门都不进，无审计。
    const chatAdapter = new MockAdapter([textResponse('你好，我可以帮你查数据或查制度。')])
    const chatAudits: AnswerReviewAuditInput[] = []
    const chatCtx = await harness(chatAdapter, {
      reviewer: async () => ({ kind: 'pass' }),
      audits: chatAudits,
    })
    const chatAgent = await chatCtx.agentLoop.create(SessionId('f1a-chat'), { provider: 'mock', model: 'mock' })
    send(chatAgent, '你好')
    await waitForIdle(chatCtx, chatAgent)
    expect(chatAudits).toEqual([])
  })
})

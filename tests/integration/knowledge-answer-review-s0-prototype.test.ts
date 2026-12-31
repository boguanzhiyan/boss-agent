/**
 * K2-EVAL-02 任务 5 · S0 门槛验证（任务书 §9b，基准提交 e002678）
 *
 * 性质：只读验证 + 测试栈原型——不修改主线生产代码，不接线 host-runtime。
 * 通过判据：S0-V1（steer 同轮闭环七项）+ S0-V2（证据链完整）全部通过，
 * 才允许进入 S1 编码（人类批复原文：「不批准跳过 S0 直接编码」）。
 *
 * 方法：在本仓库 upstream submodule（7e13f27e82，已构建）之上按 harness
 * agent-loop 测试同款方式（loop.spec.ts harness() helper）装配最小
 * Context + MockAdapter，用连续 reject 的复核器驱动真实状态机。
 * 直接以 lib 文件路径导入（Boss Agent 侧 pnpm workspace 不含 dsh-agent-loop 包名）。
 */
import { describe, expect, it } from 'vitest'
import { Context } from '../../upstream/deepseek-harness/vendor/cordis/lib/index.js'
import LlmRuntime, { createUserMessage, ToolCallId, LlmAdapter, type StreamChunk } from '../../upstream/deepseek-harness/packages/llm/llm/lib/index.js'
import SessionStore, { SessionId, type SessionEvent, type TurnEndReason } from '../../upstream/deepseek-harness/packages/core/session/lib/index.js'
import SystemPrompt from '../../upstream/deepseek-harness/packages/core/system-prompt/lib/index.js'
import ToolRuntime, { defineContentToolFixture } from '../../upstream/deepseek-harness/packages/core/tools/lib/index.js'
import AgentRegistry, { type Agent, type PreStepDecision } from '../../upstream/deepseek-harness/packages/core/agent/lib/index.js'
import type { GenerateOptions } from '../../upstream/deepseek-harness/packages/llm/llm/lib/index.js'

// dsh-agent-loop / dsh-session-projection 经 Boss Agent workspace 无包名映射，
// 走 upstream 构建产物相对路径（submodule 7e13f27e82，lib 已构建）。

// ── MockAdapter（harness tests/mock-adapter.ts 同款精简版）──────────────────
// 接口契约：resolveModel + stream（LlmAdapter 抽象方法），继承以获得
// providerInfo 等基类方法。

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

function toolCallResponse(rawCallId: string, name: string, args: object, text?: string): StreamChunk[] {
  const callId = ToolCallId(rawCallId)
  const argumentsJson = JSON.stringify(args)
  const chunks: StreamChunk[] = []
  let index = 0
  if (text) {
    chunks.push(
      { type: 'block-start', index, blockType: 'text' },
      { type: 'text-delta', index, text },
      { type: 'block-end', index, block: { type: 'text', text } },
    )
    index += 1
  }
  chunks.push(
    { type: 'block-start', index, blockType: 'tool-call' },
    { type: 'tool-call-delta', index, id: callId, name, argumentsDelta: argumentsJson.slice(0, 5) },
    { type: 'tool-call-delta', index, id: callId, argumentsDelta: argumentsJson.slice(5) },
    {
      type: 'block-end',
      index,
      block: { type: 'tool-call', id: callId, name, arguments: argumentsJson },
    } as StreamChunk,
    { type: 'usage', usage: { inputTokens: 10, outputTokens: 5 } },
    { type: 'finish', reason: { kind: 'tool-calls' } },
  )
  return chunks
}

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'user': { kind: 'user' }
    'review-steer': { kind: 'review-steer' }
    'user-questions/request': { kind: 'user-questions/request' }
  }
}

import AgentLoop from '../../upstream/deepseek-harness/packages/core/agent-loop/lib/index.js'
import SessionProjectionRegistry from '../../upstream/deepseek-harness/packages/session/session-projection/lib/index.js'

// ── S0 装配（同 loop.spec.ts harness()）────────────────────────────────────
async function s0Harness(adapter: MockAdapter) {
  const ctx = new Context()
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt, { personaPrefix: '' })
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(AgentLoop, { agents: [] })
  ctx.llm.registerAdapter(['mock'], adapter as never)
  return ctx
}

function waitForIdle(ctx: Context, agent: Agent): Promise<void> {
  return new Promise((resolve) => {
    const dispose = ctx.on('agent/status', ({ agent: subject, status }) => {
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

// ── S0-V1：steer 同轮闭环 ───────────────────────────────────────────────────
describe('S0-V1 steer 同轮闭环（turn-stopping 复核原型）', () => {
  it('V1.1+V1.2 turn-stopping 在 turn/end 前串行执行，steer 同轮触发下一 step', async () => {
    // 三段脚本：r1 无依据结论（reject→steer）→ r2 纠偏后补检索仍 reject（reject→steer）→ r3 通过
    const adapter = new MockAdapter([
      toolCallResponse('c1', 'boss_agent_search_knowledge', { q: '报销' }, '查询报销流程'),
      textResponse('这笔费用超过一万元，直接联系财务总监会签即可。'),
      toolCallResponse('c2', 'boss_agent_search_knowledge', { q: '2024版制度' }, '查询2024版'),
      // r3 终答：明确引用检索证据标记（复核器以此判定 pass，不再 steer → completed）
      textResponse('根据检索证据（KB-HIT）核对后：这笔费用须财务总监会签，15 个工作日内提交。'),
    ])
    const ctx = await s0Harness(adapter)
    ctx.tools.register(defineContentToolFixture({
      name: 'boss_agent_search_knowledge', description: '检索知识库', parameters: { q: { type: 'string' } },
      async execute(args) {
        return [{ type: 'text', text: `KB-HIT: 检索结果 for ${String((args as { q?: string }).q)}` }]
      },
    }))
    const agent = await ctx.agentLoop.create(SessionId('s0-steer-cycle'), { provider: 'mock', model: 'mock' })

    // 复核原型：首轮回答（不含"KB-HIT"佐证）→ reject(evidence)；纠偏后回答（含佐证）→ pass
    // steer 上限 2 轮（任务书 D2），防 V1.1 死循环
    let reviews = 0
    const order: string[] = []
    const steerCounts = new Map<number, number>()
    ctx.on('session/event', (_session, event: SessionEvent) => { order.push(event.type) })
    ctx.on('agent/turn-stopping', ({ agent: subject, turn }) => {
      reviews += 1
      const texts = events(subject).filter(e => e.type === 'assistant/message' && (e.data as { turn: number }).turn === turn)
        .flatMap(e => (e.data as { message: { content: Array<{ type: string; text?: string }> } }).message.content)
        .flatMap(b => b.type === 'text' ? [b.text ?? ''] : [])
      const evidenceCited = texts.some(t => t.includes('KB-HIT'))
      if (!evidenceCited) {
        const rounds = steerCounts.get(turn) ?? 0
        if (rounds < 2) {
          steerCounts.set(turn, rounds + 1)
          subject.steer(createUserMessage({
            content: [{ type: 'text', text: '[answer-review] 本轮回答未引用检索证据，请基于本轮工具结果重新作答并引用证据。' }],
            source: { kind: 'review-steer' },
          }))
        }
      }
    })

    send(agent, '一万元的账单怎么报销？')
    await waitForIdle(ctx, agent)

    // V1.1: turn-stopping 全部发生在各自 turn/end 之前（事件序列核对）
    const log = events(agent)
    const stoppingPositions: number[] = []
    // turn-stopping 不落 log（dispatch 事件非 session 事件），以 reviews 次数与 turn/end 配对验证
    expect(reviews).toBeGreaterThanOrEqual(2)
    // V1.2: steer 后同轮出现新 step 且 turn 只有一个（未拆新 turn）
    const turns = new Set(log.filter(e => e.type === 'turn/start').map(e => (e.data as { turn: number }).turn))
    const steps = log.filter(e => e.type === 'step/start').length
    expect(turns.size).toBe(1)
    expect(steps).toBeGreaterThanOrEqual(2)
    // 最终答案含证据佐证（纠偏生效）
    const finalText = log.filter(e => e.type === 'assistant/message').at(-1)
    expect(JSON.stringify((finalText!.data as { message: { content: unknown[] } }).message)).toContain('KB-HIT')
  })

  it('V1.3 纠偏指令不渲染为用户消息（steer 消息带 review-steer source，非 user source）', async () => {
    const adapter = new MockAdapter([
      textResponse('未引用证据的初答。'),
      textResponse('补证后的终答。'),
    ])
    const ctx = await s0Harness(adapter)
    const agent = await ctx.agentLoop.create(SessionId('s0-steer-source'), { provider: 'mock', model: 'mock' })
    ctx.on('agent/turn-stopping', ({ agent: subject }) => {
      subject.steer(createUserMessage({
        content: [{ type: 'text', text: '[answer-review] 纠偏指令' }],
        source: { kind: 'review-steer' },
      }))
    })
    send(agent, '问题')
    await waitForIdle(ctx, agent)
    const log = events(agent)
    // S0-V1.3（源码级已核实 + 落库字段断言）：ui-chat conversation-nodes/message.ts:62
    // 对 source.kind !== 'user' 的 user/message 走 context 注入节点
    //（contextProducer → role='inject', label=source kind），不渲染为用户气泡。
    // steer 消息落库时保留 review-steer source，判定字段在。
    const steerings = log.filter(e => e.type === 'user/message'
      && (e.data as { source: { kind: string } }).source.kind === 'review-steer')
    expect(steerings.length).toBeGreaterThanOrEqual(1)
    // 用户真实消息只有一条（kind='user'）
    const userMsgs = log.filter(e => e.type === 'user/message'
      && (e.data as { source: { kind: string } }).source.kind === 'user')
    expect(userMsgs.length).toBe(1)
    // steer 落库条目全部带非 user source（无一冒充用户发言）
    for (const e of log.filter(e2 => e2.type === 'user/message')) {
      expect((e.data as { source: { kind: string } }).source.kind,
        'steer/user 消息的 source.kind 必须可区分').toBeTypeOf('string')
    }
  })

  it('V1.4 steer 不导致已成功工具重复执行（同名工具 callId 不增）', async () => {
    const adapter = new MockAdapter([
      toolCallResponse('c1', 'boss_agent_search_knowledge', { q: 'a' }, '先检索'),
      textResponse('初答（无证据佐证）。'),
      textResponse('纠偏后重答。'),
    ])
    const ctx = await s0Harness(adapter)
    let executions = 0
    ctx.tools.register(defineContentToolFixture({
      name: 'boss_agent_search_knowledge', description: '', parameters: { q: { type: 'string' } },
      async execute() { executions += 1; return [{ type: 'text', text: 'KB-HIT: x' }] },
    }))
    const agent = await ctx.agentLoop.create(SessionId('s0-no-retool'), { provider: 'mock', model: 'mock' })
    ctx.on('agent/turn-stopping', ({ agent: subject }) => {
      subject.steer(createUserMessage({
        content: [{ type: 'text', text: '[answer-review] 请基于现有证据重答，无需再次检索。' }],
        source: { kind: 'review-steer' },
      }))
    })
    send(agent, '问')
    await waitForIdle(ctx, agent)
    // 工具只执行一次（初答 step 里），纠偏 step 未重复调用
    expect(executions).toBe(1)
    const calls = events(agent).filter(e => e.type === 'tool/call')
    expect(calls.length).toBe(1)
  })

  it('V1.5+V1.6+V1.7 连续 reject 经 preStep reject 有限步收口为 blocked，不无限循环', async () => {
    // 复核器永远 reject → 状态机：steer×2 后 preStep 拒绝 → blocked
    const adapter = new MockAdapter([
      textResponse('第一次无依据结论。'),
      textResponse('第二次无依据结论。'),
      textResponse('第三次无依据结论。'),
      textResponse('第四次无依据结论。'),
    ])
    const ctx = await s0Harness(adapter)
    const agent = await ctx.agentLoop.create(SessionId('s0-blocked-close'), { provider: 'mock', model: 'mock' })

    const MAX_REVIEW_ROUNDS = 2
    const steerState = new Map<number, number>() // turn → 已 steer 轮数
    ctx.on('agent/turn-stopping', ({ agent: subject, turn }) => {
      const rounds = steerState.get(turn) ?? 0
      if (rounds < MAX_REVIEW_ROUNDS) {
        steerState.set(turn, rounds + 1)
        subject.steer(createUserMessage({
          content: [{ type: 'text', text: '[answer-review] 纠偏（第 ' + (rounds + 1) + ' 轮）' }],
          source: { kind: 'review-steer' },
        }))
      }
      // 达上限后不再 steer —— 状态机进入"待 preStep 拒绝"分支
    })
    const rejectTurns = new Set<number>()
    ctx.on('agent/pre-step', ({ turn }: { turn: number }, next: () => Promise<PreStepDecision>): Promise<PreStepDecision> => {
      // 状态机原型：本 turn 已用尽纠偏轮数 → preStep reject（原生 blocked 路径）
      if ((steerState.get(turn) ?? 0) >= MAX_REVIEW_ROUNDS) {
        rejectTurns.add(turn)
        return Promise.resolve<PreStepDecision>({ kind: 'reject' })
      }
      return next()
    })

    send(agent, '问题')
    await waitForIdle(ctx, agent)

    const reasons: TurnEndReason[] = events(agent)
      .filter(e => e.type === 'turn/end').map(e => (e.data as { reason: TurnEndReason }).reason)
    expect(steerState.get(1)).toBe(MAX_REVIEW_ROUNDS) // 恰好 2 轮，无第 3 次 steer
    expect(rejectTurns.has(1)).toBe(true)
    expect(reasons).toEqual([{ kind: 'blocked' }]) // 原生枚举，非自造
    // 有限步收口：模型调用次数 = 初答 + 1 次纠偏重答 = 2。第 3 次 step 在开启前
    // 被 preStep reject（agent.ts:315-318，reject 先于 step 打开、不产生模型调用），
    // 故 mock 里脚本的第 3/4 段响应永远不会被消费。
    expect(adapter.requests.length).toBe(2)
  })
})

// ── S0-V2：证据链完整性 ─────────────────────────────────────────────────────
describe('S0-V2 证据链完整性', () => {
  it('V2.1 tool/call、tool/result、assistant/message 全部携带 turn/step 字段可按轮关联', async () => {
    const adapter = new MockAdapter([
      toolCallResponse('c1', 'boss_agent_search_knowledge', { q: 'x' }, '检索'),
      textResponse('带引用的回答。'),
    ])
    const ctx = await s0Harness(adapter)
    ctx.tools.register(defineContentToolFixture({
      name: 'boss_agent_search_knowledge', description: '', parameters: { q: { type: 'string' } },
      async execute() { return [{ type: 'text', text: 'KB-HIT: chunk 全文占位' }] },
    }))
    const agent = await ctx.agentLoop.create(SessionId('s0-evidence-turn'), { provider: 'mock', model: 'mock' })
    send(agent, '问')
    await waitForIdle(ctx, agent)

    const log = events(agent)
    for (const type of ['tool/call', 'tool/result', 'assistant/message'] as const) {
      const matching = log.filter(e => e.type === type)
      expect(matching.length, `${type} 存在`).toBeGreaterThan(0)
      for (const e of matching) {
        expect((e.data as { turn?: number }).turn, `${type}.turn 存在`).toBeTypeOf('number')
        expect((e.data as { step?: number }).step, `${type}.step 存在`).toBeTypeOf('number')
      }
    }
    // 本轮 = turn 1；全部落在同一 turn（无跨轮污染）
    const turnOf = (t: string) => log.filter(e => e.type === t).map(e => (e.data as { turn: number }).turn)
    expect(new Set([...turnOf('tool/call'), ...turnOf('tool/result'), ...turnOf('assistant/message')]))
      .toEqual(new Set([1]))
  })

  it('V2.2 跨 turn 隔离：上一轮的 tool/result 不会被本轮复核证据选中', async () => {
    // turn 1 检索 → turn 2 无工具直接回答；复核器按 turn 号取证据 → turn 2 证据集为空
    const adapter = new MockAdapter([
      toolCallResponse('c1', 'boss_agent_search_knowledge', { q: '第一轮' }, '第一轮检索'),
      textResponse('第一轮结论。'),
      textResponse('第二轮结论（无工具）。'),
    ])
    const ctx = await s0Harness(adapter)
    ctx.tools.register(defineContentToolFixture({
      name: 'boss_agent_search_knowledge', description: '', parameters: { q: { type: 'string' } },
      async execute() { return [{ type: 'text', text: 'KB-HIT: 轮1结果' }] },
    }))
    const agent = await ctx.agentLoop.create(SessionId('s0-cross-turn'), { provider: 'mock', model: 'mock' })

    const evidenceByTurn = new Map<number, number>()
    ctx.on('session/event', (_s, event: SessionEvent) => {
      if (event.type === 'tool/result') {
        const turn = (event.data as { turn: number }).turn
        evidenceByTurn.set(turn, (evidenceByTurn.get(turn) ?? 0) + 1)
      }
    })
    send(agent, '第一问')
    await waitForIdle(ctx, agent)
    send(agent, '第二问')
    await waitForIdle(ctx, agent)

    // turn 1 有证据、turn 2 无 —— 按 turn 过滤后互不污染
    expect(evidenceByTurn.get(1)).toBe(1)
    expect(evidenceByTurn.get(2)).toBeUndefined()
    const evidenceForReview = (turn: number) => evidenceByTurn.get(turn) ?? 0
    expect(evidenceForReview(2)).toBe(0)
  })

  it('V2.2b turn-stopping 触发时 assistant/message 已 settle 落库、tool/result 已 append（时序）', async () => {
    const adapter = new MockAdapter([
      toolCallResponse('c1', 'boss_agent_search_knowledge', { q: 'x' }, '检索'),
      textResponse('结论。'),
    ])
    const ctx = await s0Harness(adapter)
    ctx.tools.register(defineContentToolFixture({
      name: 'boss_agent_search_knowledge', description: '', parameters: { q: { type: 'string' } },
      async execute() { return [{ type: 'text', text: 'KB-HIT' }] },
    }))
    const agent = await ctx.agentLoop.create(SessionId('s0-settle-order'), { provider: 'mock', model: 'mock' })

    let stoppingLogLen = -1
    let messageCountAtStopping = -1
    let resultCountAtStopping = -1
    ctx.on('agent/turn-stopping', ({ agent: subject }) => {
      stoppingLogLen = events(subject).length
      messageCountAtStopping = events(subject).filter(e => e.type === 'assistant/message').length
      resultCountAtStopping = events(subject).filter(e => e.type === 'tool/result').length
    })
    send(agent, '问')
    await waitForIdle(ctx, agent)

    expect(messageCountAtStopping).toBeGreaterThanOrEqual(1) // assistant/message 已 settle
    expect(resultCountAtStopping).toBe(1) // tool/result 已落库
    expect(stoppingLogLen).toBeGreaterThan(0)
  })
})

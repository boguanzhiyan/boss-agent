import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import { BOSS_AGENT_TOOL, type CallerContext } from '@boss-agent/contracts'
import * as ContextPlugin from '@boss-agent/boss-agent-context-plugin'
import * as PolicyPlugin from '@boss-agent/boss-agent-policy-plugin'
import * as AuditPlugin from '@boss-agent/boss-agent-audit-plugin'
import * as KnowledgeTools from '@boss-agent/boss-agent-knowledge-tools'
import { parseDocument, bindContextResolver, createKnowledgeContext, type KnowledgeService } from '@boss-agent/knowledge'

const migrationsDir = new URL('../../storage/migrations/', import.meta.url).pathname

const kbCaller: CallerContext = {
  subject: 'kb-user',
  tenant: 't-dev',
  dataScopes: [],
  permissions: ['knowledge:search', 'knowledge:read', 'knowledge:ingest'],
  source: 'trusted-entry',
}

interface Fixture {
  ctx: Context
  dir: string
  storage: { close(): void }
  registry: ReturnType<typeof ContextPlugin.apply>
  knowledge: KnowledgeService
  audit: {
    findByCallId(c: string): { task: { status: string } | null; events: Array<{ kind: string; message: string | null }> }
  }
}

async function mountChain(): Promise<Fixture> {
  const dir = mkdtempSync(join(tmpdir(), 'boss-agent-kb-tools-'))
  const dbPath = join(dir, 'boss-agent.db')
  const ctx = new Context()
  await ctx.plugin(SystemPrompt, {})
  await ctx.plugin(ToolRuntime)
  const registry = ContextPlugin.apply(ctx, {})
  PolicyPlugin.apply(ctx)
  const handle = AuditPlugin.mount(ctx, { dbPath, migrationsDir })
  const knowledge = KnowledgeTools.mount(ctx, { dbPath, migrationsDir })
  return { ctx, dir, storage: handle.storage, registry, knowledge, audit: handle.audit as Fixture['audit'] }
}

async function run(
  fixture: Fixture,
  caller: CallerContext | undefined,
  name: string,
  args: Record<string, unknown>,
  callId: string,
) {
  const invocation = () =>
    fixture.ctx.tools.execute({
      signal: new AbortController().signal,
      callId: ToolCallId(callId),
      name,
      arguments: args,
    })
  return caller === undefined ? invocation() : fixture.registry.withCaller(caller, invocation)
}

function textOf(result: { isError?: boolean; content?: ReadonlyArray<{ type: string; text?: string }> }): string {
  const first = result.content?.[0]
  return first && first.type === 'text' ? (first.text ?? '') : ''
}

describe('K1 知识库 Agent 工具（序列 5）', () => {
  let fixture: Fixture
  beforeEach(async () => {
    fixture = await mountChain()
  })
  afterEach(() => {
    fixture.storage.close()
    rmSync(fixture.dir, { recursive: true, force: true })
  })

  it('检索命中：渲染标题+chunkRef+片段；审计三态 succeeded', async () => {
    // 插件与导入共用同一挂载返回的 KnowledgeService（同一 storage）；可信上下文经测试侧独立 resolver 令牌构造
    const knowledge = fixture.knowledge
    const parsed = parseDocument(Buffer.from('当库存低于安全水位时，仓库管理员应当提交补货申请单。', 'utf8'), '.txt')
    await fixture.registry.withCaller(kbCaller, async () => {
      const token = bindContextResolver(fixture.registry)
      const ctx = createKnowledgeContext(token, null)
      knowledge.ingest(ctx, { title: '库存流程', source: null, text: parsed.text, sha256: parsed.sha256, byteSize: 100 })
    })

    const result = await run(fixture, kbCaller, BOSS_AGENT_TOOL.searchKnowledge, { query: '补货申请' }, 'kb-hit')
    expect(result.isError).toBe(false)
    const out = JSON.parse(textOf(result)) as { ok?: boolean; summary?: string; facts?: { hits?: Array<Record<string, unknown>> } }
    expect(out.ok).toBe(true)
    expect(out.summary).toContain('命中')
    const hits = out.facts?.hits ?? []
    expect(JSON.stringify(hits)).toContain('库存流程')
    expect(JSON.stringify(hits)).toContain('#v1:')
    expect(JSON.stringify(hits)).toContain('补货')

    const record = fixture.audit.findByCallId('kb-hit')
    expect(record.task?.status).toBe('succeeded')
    expect(record.events.map((e) => e.kind)).toEqual(['AUTHORIZED', 'TASK_RUNNING', 'TOOL_SUCCEEDED'])
  })

  it('空结果：明示未命中且不编造（isError=false，提示语可识别）', async () => {
    const result = await run(fixture, kbCaller, BOSS_AGENT_TOOL.searchKnowledge, { query: '完全不相关的词组' }, 'kb-empty')
    expect(result.isError).toBe(false)
    expect(textOf(result)).toContain('没有相关命中')
  })

  it('无 knowledge:search 权限：pre-execute fail-closed 拒绝，仅 AUTH_DENIED', async () => {
    const noPerm: CallerContext = { ...kbCaller, permissions: ['stock:read'] }
    const result = await run(fixture, noPerm, BOSS_AGENT_TOOL.searchKnowledge, { query: '补货' }, 'kb-deny')
    expect(result.isError).toBe(true)
    const record = fixture.audit.findByCallId('kb-deny')
    expect(record.task).toBeNull()
    expect(record.events.map((e) => e.kind)).toEqual(['AUTH_DENIED'])
  })

  it('get_document：返回元数据不回吐全文；读取权限单独校验', async () => {
    const knowledge = fixture.knowledge
    const parsed = parseDocument(Buffer.from('销售退货流程说明。', 'utf8'), '.txt')
    const ingested = await fixture.registry.withCaller(kbCaller, async () => {
      const token = bindContextResolver(fixture.registry)
      const ctx = createKnowledgeContext(token, null)
      return knowledge.ingest(ctx, { title: '退货流程', source: '手册', text: parsed.text, sha256: parsed.sha256, byteSize: 50 })
    })

    const result = await run(fixture, kbCaller, BOSS_AGENT_TOOL.getKnowledgeDocument, { documentId: ingested.documentId }, 'kb-meta')
    expect(result.isError).toBe(false)
    const out = JSON.parse(textOf(result)) as { ok?: boolean; facts?: { document?: Record<string, unknown> } }
    const doc = out.facts?.document ?? {}
    expect(doc.title).toBe('退货流程')
    expect(doc.source).toBe('手册')
    expect(doc.status).toBe('indexed')
    expect(JSON.stringify(doc)).not.toContain('销售退货流程说明。')

    // 仅 search 权限的主体调 get_document → 拒绝（knowledge:read 独立校验）
    const searchOnly: CallerContext = { ...kbCaller, permissions: ['knowledge:search'] }
    const denied = await run(fixture, searchOnly, BOSS_AGENT_TOOL.getKnowledgeDocument, { documentId: ingested.documentId }, 'kb-meta-deny')
    expect(denied.isError).toBe(true)

    // 不存在的文档：isError=false? get 抛 kb-not-found → 工具抛 KnowledgeServiceError → harness isError=true
    const missing = await run(fixture, kbCaller, BOSS_AGENT_TOOL.getKnowledgeDocument, { documentId: 'nope' }, 'kb-missing')
    expect(missing.isError).toBe(true)
  })

  // ── W4 阶段 2 提交 5：Agent Tools 四件 ──

  it('检索升级：spaceId 过滤（成员/非成员/null）+ 渲染带定位锚与通道', async () => {
    const knowledge = fixture.knowledge
    const parsed = parseDocument(Buffer.from('当库存低于安全水位时，仓库管理员应当提交补货申请单。', 'utf8'), '.txt')
    await fixture.registry.withCaller(kbCaller, async () => {
      const token = bindContextResolver(fixture.registry)
      const ctx = createKnowledgeContext(token, null)
      knowledge.ingest(ctx, { title: '库存流程', source: null, text: parsed.text, sha256: parsed.sha256, byteSize: 100 })
    })

    // 缺省口径（原样）：命中
    const plain = await run(fixture, kbCaller, BOSS_AGENT_TOOL.searchKnowledge, { query: '补货申请' }, 'kb-search-plain')
    expect(plain.isError).toBe(false)
    const out = JSON.parse(textOf(plain)) as { summary?: string }
    expect(out.summary).toContain('命中 1 条')

    // null = 只搜租户公共：仍命中
    const pubOnly = await run(fixture, kbCaller, BOSS_AGENT_TOOL.searchKnowledge, { query: '补货申请', spaceId: 'null' }, 'kb-search-null')
    expect(pubOnly.isError).toBe(false)
    expect(textOf(pubOnly)).toContain('库存流程')

    // 非成员空间过滤 = 空结果（不泄露存在性）
    const outsider: CallerContext = { ...kbCaller, subject: 'kb-other', permissions: ['knowledge:search', 'knowledge:read'] }
    const ghost = await run(fixture, outsider, BOSS_AGENT_TOOL.searchKnowledge, { query: '补货申请', spaceId: 'sp-ghost' }, 'kb-search-ghost')
    expect(ghost.isError).toBe(false)
    expect(textOf(ghost)).toContain('没有相关命中')
  })

  it('K2-EVAL-02 任务 4 装配裁决（B 策略切换）：LLM 上下文渲染 chunk 全文，不再截断 snippet', async () => {
    const knowledge = fixture.knowledge
    // 正文 > 160 字符（snippet radius 80×2 窗口装不下全文）且答案句在尾部——
    // snippet 窗口必然截掉答案，全文渲染必须包含它（B 策略的核心差异）。
    const head = '本制度适用于公司全体员工。库存管理遵循先进先出原则，各仓库应当定期盘点并记录库存变动情况，确保账实相符。盘点过程中发现差异时应当及时上报仓库主管，由仓库主管组织复核并留存记录。'
    const answer = '补货申请的审批路径为：区域运营主管审批不超过五千元的补货申请。'
    const parsed = parseDocument(Buffer.from(head + answer, 'utf8'), '.txt')
    await fixture.registry.withCaller(kbCaller, async () => {
      const token = bindContextResolver(fixture.registry)
      const ctx = createKnowledgeContext(token, null)
      knowledge.ingest(ctx, { title: '库存补充申请制度', source: null, text: parsed.text, sha256: parsed.sha256, byteSize: 300 })
    })

    // 查询用文档措辞形态（'补货申请' 与 '审批' 分离——正文「申请的审批」的
    // '的' 会隔断 bigram '请审'，FTS AND 全 miss，任务 3 词面失配的又一实例）
    const result = await run(fixture, kbCaller, BOSS_AGENT_TOOL.searchKnowledge, { query: '补货申请 审批' }, 'kb-fulltext')
    expect(result.isError).toBe(false)
    const text = textOf(result)
    // chunk 全文在位：答案句（位于 160 字符窗口之外）可被 LLM 读到
    expect(text).toContain('五千元')
    // 旧 snippet 窗口形态的截断省略号不再出现在命中行内
    expect(text).not.toMatch(/……?审批路径/)
  })

  it('get_document 视图扩展：渲染所属空间与失败原因字段', async () => {
    const knowledge = fixture.knowledge
    const parsed = parseDocument(Buffer.from('差旅报销制度说明。', 'utf8'), '.txt')
    const ingested = await fixture.registry.withCaller(kbCaller, async () => {
      const token = bindContextResolver(fixture.registry)
      const ctx = createKnowledgeContext(token, null)
      return knowledge.ingest(ctx, { title: '报销制度', source: null, text: parsed.text, sha256: parsed.sha256, byteSize: 50 })
    })
    const result = await run(fixture, kbCaller, BOSS_AGENT_TOOL.getKnowledgeDocument, { documentId: ingested.documentId }, 'kb-meta-space')
    expect(result.isError).toBe(false)
    const out = JSON.parse(textOf(result)) as { facts?: { document?: Record<string, unknown> } }
    expect(out.facts?.document?.spaceId).toBeNull()
    expect(out.facts?.document?.status).toBe('indexed')
  })

  it('boss_agent_ingest_knowledge 异步契约：立即返回 queued + jobId；无 ingest 权限 AUTH_DENIED', async () => {
    const result = await run(fixture, kbCaller, BOSS_AGENT_TOOL.ingestKnowledgeDocument, { title: 'Agent 导入文档', text: 'Agent 导入的正文内容 补货流程。' }, 'kb-ingest')
    expect(result.isError).toBe(false)
    const out = JSON.parse(textOf(result)) as { ok?: boolean; facts?: { status?: string; jobId?: string; documentId?: string } }
    expect(out.ok).toBe(true)
    expect(out.facts?.status).toBe('queued')
    expect(out.facts?.jobId).toBeTruthy()
    expect(out.facts?.documentId).toBeTruthy()

    const denied = await run(fixture, { ...kbCaller, permissions: ['knowledge:search', 'knowledge:read'] }, BOSS_AGENT_TOOL.ingestKnowledgeDocument, { title: '无权导入', text: '正文' }, 'kb-ingest-deny')
    expect(denied.isError).toBe(true)
    expect(fixture.audit.findByCallId('kb-ingest-deny').events.map((e) => e.kind)).toEqual(['AUTH_DENIED'])

    // 空正文 → 工具层拒绝
    const empty = await run(fixture, kbCaller, BOSS_AGENT_TOOL.ingestKnowledgeDocument, { title: '空正文', text: '' }, 'kb-ingest-empty')
    expect(empty.isError).toBe(true)
  })

  it('boss_agent_retry_knowledge_job：非 failed 状态拒绝（kb-state-conflict→isError）', async () => {
    const result = await run(fixture, kbCaller, BOSS_AGENT_TOOL.ingestKnowledgeDocument, { title: '重试目标', text: '待重试的正文。' }, 'kb-retry-setup')
    expect(result.isError).toBe(false)
    const out = JSON.parse(textOf(result)) as { facts?: { documentId?: string } }
    const docId = out.facts?.documentId ?? ''
    expect(docId).not.toBe('')
    // 刚导入状态 queued（无 Worker 消化）→ retry 拒绝（仅 failed 可重试）
    const retry = await run(fixture, kbCaller, BOSS_AGENT_TOOL.retryKnowledgeJob, { documentId: docId }, 'kb-retry')
    expect(retry.isError).toBe(true)
  })
})

import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SkillCandidate } from '@deepseek-ai/dsh-skill'
import { defineTool, type ToolDefinition, type ToolRunContext } from '@deepseek-ai/dsh-tools'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import { answerReviewConfigFromEnv, applyAnswerReview } from './answer-review-runtime.js'
import { wrapToolError, wrapToolResult } from './tool-envelope.js'
import { applyToolAvailabilityGuard } from './tool-availability-guard.js'

const DATA_ANALYZE_TOOL = 'boss_agent_data_analyze'
const DATA_QUERY_TOOL = 'boss_agent_data_query'
const DATA_CAPABILITIES_TOOL = 'boss_agent_data_capabilities'
const BUTLER_CONNECTION_TOOL = 'boss_agent_butler_connection_draft'
const BUTLER_EMPLOYEE_TOOL = 'boss_agent_butler_employee_draft'
const BUTLER_BINDING_TOOL = 'boss_agent_butler_binding_draft'
const DATA_SCOPE_DRAFT_TOOL = 'boss_agent_butler_data_scope_draft'
const DATA_SCOPE_PUBLISH_TOOL = 'boss_agent_butler_data_scope_publish'
const DATA_SCOPE_REVOKE_TOOL = 'boss_agent_butler_data_scope_revoke'
const BUTLER_STATUS_TOOL = 'boss_agent_butler_status'
const BUTLER_TASK_TOOL = 'boss_agent_butler_task_assign'
const TASK_REPORT_TOOL = 'boss_agent_task_report'
// EIP P5：接入引导工具（Boss Agent 主导接入；模型可调用的四个工具全部只产草案/提案，
// 治理推进一律走 Owner 确认卡——与 native-tool-service/owner-gateway 同名桥接）。
const INTEGRATION_PROPOSE_CONNECTION_TOOL = 'boss_agent_integration_propose_connection'
const INTEGRATION_TEST_CONNECTION_TOOL = 'boss_agent_integration_test_connection'
const INTEGRATION_DISCOVER_SCHEMA_TOOL = 'boss_agent_integration_discover_schema'
const INTEGRATION_PROPOSE_MAPPING_TOOL = 'boss_agent_integration_propose_mapping'
const INTEGRATION_CHECKUP_TOOL = 'boss_agent_integration_checkup'
const INTEGRATION_PUBLISH_ONTOLOGY_TOOL = 'boss_agent_integration_publish_ontology'
const INTEGRATION_PUBLISH_CAPABILITIES_TOOL = 'boss_agent_integration_publish_capabilities'
// W5.3（路线 A 批复）：知识四件进 Boss Agent native bridge。工具实际名以
// contracts BOSS_AGENT_TOOL 为准（boss_agent_get_document / boss_agent_ingest_document 非知识前缀）。
// 装配门控走 scopes（migration 0044：butler 缺省只读两件 knowledge.search/
// knowledge.read；写两件按员工定义显式授予）。
const KNOWLEDGE_SEARCH_TOOL = 'boss_agent_search_knowledge'
const KNOWLEDGE_GET_DOCUMENT_TOOL = 'boss_agent_get_document'
const KNOWLEDGE_INGEST_DOCUMENT_TOOL = 'boss_agent_ingest_document'
const KNOWLEDGE_RETRY_JOB_TOOL = 'boss_agent_retry_knowledge_job'
const OWNED_TOOLS = [
  DATA_ANALYZE_TOOL, DATA_QUERY_TOOL, DATA_CAPABILITIES_TOOL, BUTLER_CONNECTION_TOOL, BUTLER_EMPLOYEE_TOOL,
  BUTLER_BINDING_TOOL, DATA_SCOPE_DRAFT_TOOL, DATA_SCOPE_PUBLISH_TOOL, DATA_SCOPE_REVOKE_TOOL,
  BUTLER_STATUS_TOOL, BUTLER_TASK_TOOL, TASK_REPORT_TOOL,
  INTEGRATION_PROPOSE_CONNECTION_TOOL, INTEGRATION_TEST_CONNECTION_TOOL,
  INTEGRATION_DISCOVER_SCHEMA_TOOL, INTEGRATION_PROPOSE_MAPPING_TOOL,
  INTEGRATION_CHECKUP_TOOL,
  INTEGRATION_PUBLISH_ONTOLOGY_TOOL, INTEGRATION_PUBLISH_CAPABILITIES_TOOL,
  KNOWLEDGE_SEARCH_TOOL, KNOWLEDGE_GET_DOCUMENT_TOOL,
  KNOWLEDGE_INGEST_DOCUMENT_TOOL, KNOWLEDGE_RETRY_JOB_TOOL,
] as const

type OwnedTool = typeof OWNED_TOOLS[number]
type BridgeMethod = 'projection' | 'data-analyze' | 'data-query' | 'data-capabilities' | 'butler-status'
  | 'butler-connection-draft' | 'butler-employee-draft' | 'butler-binding-draft'
  | 'data-scope-draft' | 'data-scope-publish' | 'data-scope-revoke'
  | 'butler-task-assign' | 'task-report'
  | 'integration-propose-connection' | 'integration-test-connection'
  | 'integration-discover-schema' | 'integration-propose-mapping'
  | 'integration-checkup'
  | 'integration-publish-ontology' | 'integration-publish-capabilities'
  | 'knowledge-search' | 'knowledge-get-document'
  | 'knowledge-ingest-document' | 'knowledge-retry-job'
  | 'skill-content'
  | 'answer-review-audit'
type NativeExecutor = (
  method: Exclude<BridgeMethod, 'projection'>,
  exec: ToolRunContext,
  args: Record<string, unknown>,
) => Promise<JsonValue>

interface Projection {
  readonly employeeDefinitionId: string
  readonly employeeDefinitionVersion: number
  readonly persona: string
  readonly skills: readonly string[]
  readonly connectionIds: readonly string[]
  readonly tools: readonly string[]
  readonly scopes: readonly string[]
  /** REQ-PLG-016：当前用户可见且启用的插件实例（服务端派生；缺失/异常按空处理）。 */
  readonly plugins: readonly { instanceId: string; packageName: string; version: string }[]
}

interface AgentState {
  projection?: Projection
  fingerprint?: string
  tools: Array<() => void>
  disposers: Array<() => void>
  /** 技能提供者 / 系统提示 section 是否已注册成功（见 ensureAgentServices）。 */
  skillsRegistered?: boolean
  sectionRegistered?: boolean
}

/** §7 dimensions → 审计紧凑字符串（`intent:1,capability:0,…`；维度名白名单序）。 */
function compactDimensions(dimensions: Record<string, boolean>): string {
  return Object.entries(dimensions).map(([name, value]) => `${name}:${value ? 1 : 0}`).join(',')
}

/** §7 evidenceDigest → 审计紧凑字符串（`t:n,c:n,r:n`；纯计数，无正文）。 */
function compactDigest(digest: { toolCalls: number; chunks: number; citationRefs: number }): string {
  return `t:${digest.toolCalls},c:${digest.chunks},r:${digest.citationRefs}`
}

export function applyHostRuntime(ctx: Context): void {
  const states = new Map<Agent, AgentState>()
  const toolTurns = new Map<string, number>()

  const executeNative: NativeExecutor = async (method, exec, args) => {
    const sessionId = exec.agent?.session.id
    if (!sessionId) throw wrapToolError(new Error('native-tool-agent-required'))
    const turnKey = `${sessionId}:${String(exec.callId)}`
    const turn = toolTurns.get(turnKey)
    if (turn === undefined) throw wrapToolError(new Error('native-tool-turn-required'))
    try {
      return await bridgeRequest(method, {
        sessionId,
        turn,
        callId: String(exec.callId),
        rootCallId: String(exec.rootCallId),
        ...args,
      }, exec.signal)
    } finally {
      toolTurns.delete(turnKey)
    }
  }
  // 本体发布和能力发布由 Owner 面板的确认卡直接调用网关；模型拿不到确认回执，
  // 暴露这两个工具只会诱发索要 hash、查源码和重复确认。
  const definitions = toolDefinitions(executeNative).filter(definition =>
    definition.name !== INTEGRATION_PUBLISH_ONTOLOGY_TOOL
    && definition.name !== INTEGRATION_PUBLISH_CAPABILITIES_TOOL)

  // 工具可用性纠偏（2026-11-24）：模型会拿对话历史里更早的「工具不在清单里」
  // 继续拒绝，即使本轮请求里工具全在。确定性兜底：回答点名了本轮确实注册的
  // 工具却又说它不在，就在同一轮 steer 一条权威清单，让流程自己跑完。
  applyToolAvailabilityGuard(ctx, {
    availableFor: agent => {
      const projection = states.get(agent)?.projection
      return definitions
        .filter(definition => toolAllowed(projection, definition.name as OwnedTool))
        .map(definition => definition.name)
    },
  })

  // K2-EVAL-02 任务 5 S2/S3：知识答案治理（turn-stopping 复核 + steer 纠偏 +
  // blocked 收口）。复核器经环境装配；审计经内部桥落 boss_agent_owner_answer_review。
  const answerReview = answerReviewConfigFromEnv(process.env)
  if (answerReview) {
    applyAnswerReview(ctx, {
      ...answerReview,
      audit: input => {
        // §7：dimensions/evidenceDigest 以紧凑字符串过桥（网关白名单只收
        // 字符串，结构化对象不进审计 arguments_snapshot）。
        void bridgeRequest('answer-review-audit', {
          ...input,
          ...(input.dimensions !== undefined ? { dimensions: compactDimensions(input.dimensions) } : {}),
          evidenceDigest: compactDigest(input.evidenceDigest),
        } as unknown as Record<string, unknown>).catch(() => undefined)
      },
    })
  }

  /**
   * 注册技能提供者与「权威工具清单」系统提示 section，注册成功置位。
   *
   * install 发生在 agent 创建/恢复的第一刻，preset 的 skills/systemPrompt 服务
   * 未必已经就绪；旧实现只在 install 里试一次，服务晚到就永远拿不到注册：
   * 重启后 Boss Agent 的系统提示里会整段缺掉 `boss-agent:employee-projection`，
   * 模型于是照对话历史里更早的说法回答「boss_agent_integration_* 不在我的工具清单里」
   * ——会话被卡死（2026-11-24 实测：请求里 14 个工具都在，模型却按旧记忆拒绝）。
   * 因此每次 refreshProjection 都补注册一次，成功后不再重复。
   */
  const ensureAgentServices = (agent: Agent, state: AgentState): void => {
    if (state.skillsRegistered !== true) {
      const skills = agentService(ctx, agent, 'skills') ?? agent.ctx.get('skills')
      if (skills) {
        state.disposers.push(skills.registerProvider(() => ({
          name: 'boss-agent-owner-employees',
          list: async () => ({
            candidates: (await loadProjection(agent))?.skills.map(skill => skillCandidate(skill)) ?? [],
            complete: false,
          }),
          get: async (candidate) => {
            const projection = await loadProjection(agent)
            const name = typeof candidate.locator === 'string' ? candidate.locator : ''
            if (!projection?.skills.includes(name)) return undefined
            // 正文来自技能包 store（ADR-0009 §2.3），失败关闭：拿不到完整校验
            // 通过的正文就返回 undefined，绝不回退到旧版本或泛化占位文本。
            const content = await resolveSkillContent(agent, name)
            if (content === undefined) return undefined
            return { ...skillCandidate(name), content }
          },
        })))
        state.skillsRegistered = true
      }
    }
    if (state.sectionRegistered !== true) {
      const systemPrompt = agentService(ctx, agent, 'systemPrompt') ?? agent.ctx.get('systemPrompt')
      if (systemPrompt) {
        state.disposers.push(systemPrompt.section({
          name: 'boss-agent:employee-projection',
          order: 45,
          interpolate: false,
          text: () => projectionSectionText(state.projection, definitions),
        }))
        state.sectionRegistered = true
      }
    }
  }

  const install = (agent: Agent): void => {
    if (states.has(agent)) return
    const state: AgentState = { tools: [], disposers: [] }
    states.set(agent, state)
    ensureAgentServices(agent, state)
    state.disposers.push(agent.ctx.on('session/event', (session, event) => {
      if (event.type === 'tool/call' && OWNED_TOOLS.includes(event.data.name as OwnedTool)) {
        toolTurns.set(`${session.id}:${String(event.data.callId)}`, event.data.turn)
      }
    }))
  }

  const refreshProjection = async (agent: Agent): Promise<void> => {
    const state = states.get(agent)!
    // 服务晚到也能补上注册（每次装配都会走这里）；已注册则不做任何事。
    ensureAgentServices(agent, state)
    state.projection = await loadProjection(agent)
    const fingerprint = JSON.stringify([
      state.projection?.employeeDefinitionId,
      state.projection?.employeeDefinitionVersion,
      state.projection?.tools,
      state.projection?.scopes,
    ])
    if (state.fingerprint !== fingerprint) {
      for (const dispose of state.tools) dispose()
      const tools = agent.ctx.tools
      state.tools = definitions
        .filter(definition => toolAllowed(state.projection, definition.name as OwnedTool))
        .map(definition => tools.register(definition))
      state.fingerprint = fingerprint
    }
  }
  // Harness startup can precede the Owner bridge; later refreshes retry a failed warm-up.
  const primeProjection = (agent: Agent): Promise<void> => refreshProjection(agent).catch(() => undefined)

  for (const agent of ctx.agents.list()) {
    install(agent)
    void primeProjection(agent)
  }
  ctx.on('agent/created', async ({ agent }) => {
    install(agent)
    await primeProjection(agent)
    return undefined
  })
  // Assembly runs before the agent/pre-step waterfall, so the projection must
  // be current here: the listener awaits refreshProjection, then replaces the
  // collected tool schemas with the registry view for this exact agent, which
  // keeps the logged request header in step with the same turn's prompt. A
  // failed bridge read keeps the last registered catalog instead of failing the turn.
  ctx.on('system-prompt/assemble', async (assembly, { agent }, next) => {
    if (agent === undefined || !states.has(agent)) return next()
    await refreshProjection(agent).catch(() => undefined)
    // The preset-scoped tools service may not expose schemas (it only forwards
    // registration), so fall back to the agent's own runtime registry for reads.
    const presetTools = agentService(ctx, agent, 'tools')
    const registry = typeof presetTools?.schemas === 'function' ? presetTools : agent.ctx.get('tools')
    if (typeof registry?.schemas !== 'function') return next()
    // Preserve the assembler's deterministic code-unit tool ordering, which the
    // collected catalog already received before this replacement.
    assembly.tools = registry.schemas(agent).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    // Sections were evaluated before refreshProjection ran, so re-evaluate the
    // projection section text from the current state (the waterfall value is
    // what reaches the request).
    const state = states.get(agent)!
    const section = assembly.sections?.find?.(entry => entry.name === 'boss-agent:employee-projection')
    if (section !== undefined) section.text = projectionSectionText(state.projection, definitions)
    return next()
  })
  ctx.on('agent/pre-step', async ({ agent }, next) => {
    install(agent)
    return next()
  })

  const cleanup = (agent: Agent): void => {
    const state = states.get(agent)
    if (!state) return
    for (const dispose of state.tools) dispose()
    for (const dispose of state.disposers.reverse()) dispose()
    states.delete(agent)
    const prefix = `${agent.session.id}:`
    for (const key of toolTurns.keys()) if (key.startsWith(prefix)) toolTurns.delete(key)
  }
  ctx.on('agent/disposed', ({ agent }) => { cleanup(agent) })
  ctx.effect(() => () => {
    for (const agent of [...states.keys()]) cleanup(agent)
    toolTurns.clear()
  }, 'boss-agent-owner-runtime.cleanup')
}

function toolDefinitions(executeNative: NativeExecutor): ToolDefinition[] {
  return [
    defineTool({
      name: DATA_ANALYZE_TOOL,
      description: 'Query an Boss Agent-authorized read-only connection and calculate count, sum, average, minimum and maximum for a published ontology field with a numeric physical column. Entity and field must come from boss_agent_data_capabilities(detail=fields); returns Boss Agent provenance and audit identifiers.',
      parameters: {
        connectionId: { type: 'string', required: true, description: 'The enabled Boss Agent connection identifier.' },
        scope: { type: 'string', required: true, description: 'The authorized data scope, for example metrics:read.' },
        entity: { type: 'string', description: 'Ontology entity from the discovered field list; required when the field appears on multiple entities.' },
        field: { type: 'string', required: true, description: 'Ontology field from the discovered field list whose physical column is numeric; never a guessed physical column.' },
      },
      output: jsonOutput(),
      timeoutMs: 30_000,
      execute: async (args, exec) => wrapToolResult('boss_agent_data_analyze', await executeNative('data-analyze', exec, args)),
    }),
    defineTool({
      name: DATA_QUERY_TOOL,
      description: 'Query authorized published business data with a structured, read-only plan: entity, metrics, grouping, time range, filters, ordering and pagination. Entity and fields must come from boss_agent_data_capabilities(detail=fields). Never submit SQL, physical table/column names, scope or free-form functions; the server derives DataScope and ontology version. This is a field-level calculation, not a published enterprise metric.',
      parameters: {
        connectionId: { type: 'string', required: true, description: 'The enabled Boss Agent connection identifier.' },
        query: { type: 'object', additionalProperties: true, required: true, description: 'Structured query plan. Required: entity, metrics[{field,aggregate,alias?}], limit. Optional: groupBy[], timeRange{field,from,to,inclusive?}, filters[{field,operator,value?}], orderBy[{metricIndex?|groupIndex?,direction}], offset.' },
      },
      output: jsonOutput(),
      timeoutMs: 30_000,
      execute: async (args, exec) => wrapToolResult(DATA_QUERY_TOOL, await executeNative('data-query', exec, args)),
    }),
    defineTool({
      name: DATA_CAPABILITIES_TOOL,
      description: 'Discover what business data this expert may use. Defaults to a compact summary of authorized connections, effective grants and field counts. Pass detail=entities for matching business entities/relationships or detail=fields for exact entity/field pairs; filter with connectionId and query. Then call boss_agent_data_query for structured business data or boss_agent_data_analyze for a single numeric field. Never ask the Owner for a physical table or column name.',
      parameters: {
        connectionId: { type: 'string', description: 'Optional authorized connection filter; omit to search all authorized connections.' },
        query: { type: 'string', description: 'Optional business keyword, for example 库存, sales, order; matches entity and field names.' },
        detail: { type: 'string', enum: ['summary', 'entities', 'fields'], description: 'summary (default) returns counts only; entities returns business coverage; fields returns legal field pairs for boss_agent_data_query and boss_agent_data_analyze.' },
      },
      output: jsonOutput(),
      timeoutMs: 30_000,
      execute: async (args, exec) => {
        const input = args as { connectionId?: unknown; query?: unknown; detail?: unknown }
        return wrapToolResult('boss_agent_data_capabilities', await executeNative('data-capabilities', exec, {
          ...input.connectionId === undefined ? {} : { connectionId: input.connectionId },
          ...input.query === undefined ? {} : { query: input.query },
          ...input.detail === undefined ? {} : { detail: input.detail },
        }))
      },
    }),
    defineTool({
      name: BUTLER_CONNECTION_TOOL,
      description: 'Owner butler only: legacy enable-approval draft for a credential-free connection. For new data sources or any password use boss_agent_integration_propose_connection instead. Never enables or tests a connection. Do not include passwords, tokens or other secrets.',
      parameters: {
        connectionId: { type: 'string', required: true },
        type: { type: 'string', enum: ['sqlite', 'http', 'mysql', 'postgres'], required: true },
        config: { type: 'object', additionalProperties: true, required: true },
      },
      output: jsonOutput(),
      timeoutMs: 30_000,
      execute: async (args, exec) => wrapToolResult('boss_agent_butler_connection_draft', await executeNative('butler-connection-draft', exec, args)),
    }),
    defineTool({
      name: BUTLER_EMPLOYEE_TOOL,
      description: 'Owner butler only: create an unpublished AI employee definition and a publish-approval draft. Never publishes, binds or authorizes the employee.',
      parameters: {
        employeeId: { type: 'string', required: true },
        name: { type: 'string', required: true },
        persona: { type: 'string', required: true },
        skills: { type: 'array', items: { type: 'string' }, required: true },
        tools: { type: 'array', items: { type: 'string' }, required: true },
        scopes: { type: 'array', items: { type: 'string' }, required: true },
      },
      output: jsonOutput(),
      timeoutMs: 30_000,
      execute: async (args, exec) => wrapToolResult('boss_agent_butler_employee_draft', await executeNative('butler-employee-draft', exec, args)),
    }),
    defineTool({
      name: BUTLER_BINDING_TOOL,
      description: 'Owner butler only: create an approval draft for binding a published AI employee to an enabled connection. Never binds or authorizes data access.',
      parameters: {
        employeeId: { type: 'string', required: true },
        connectionId: { type: 'string', required: true },
      },
      output: jsonOutput(),
      timeoutMs: 30_000,
      execute: async (args, exec) => wrapToolResult('boss_agent_butler_binding_draft', await executeNative('butler-binding-draft', exec, args)),
    }),
    defineTool({
      name: DATA_SCOPE_DRAFT_TOOL,
      description: 'Owner butler only: draft which published entity rows an AI employee may see for a connection. The server derives ontology version and physical scope column; never send physical columns, ontology versions or capability scopes as row values. The draft takes effect only after the Owner confirms a card.',
      parameters: {
        employeeId: { type: 'string', required: true },
        connectionId: { type: 'string', required: true },
        scope: {
          type: 'object',
          additionalProperties: false,
          required: true,
          properties: {
            capabilityScope: { type: 'string', description: 'Authorized capability scope of the target connection.' },
            entityName: { type: 'string', description: 'Published business entity name.' },
            scopeProperty: { type: 'string', description: 'Published business property used as the row scope.' },
            mode: { type: 'string', enum: ['explicit-values', 'all'], description: 'explicit-values limits rows to allowedValues; all disables row filtering and needs separate Owner confirmation.' },
            allowedValues: { type: 'array', items: { type: 'string' }, description: 'Owner-approved business values; empty only for mode=all.' },
          },
        },
      },
      output: jsonOutput(),
      timeoutMs: 30_000,
      execute: async (args, exec) => wrapToolResult(DATA_SCOPE_DRAFT_TOOL, await executeNative('data-scope-draft', exec, args)),
    }),
    defineTool({
      name: DATA_SCOPE_PUBLISH_TOOL,
      description: 'Owner butler only: publish an approved row-scope draft. REQUIRES an Owner confirmation card: pass confirmation with confirmationId and nonce. Without the card receipt no configuration becomes active.',
      parameters: {
        scope: {
          type: 'object',
          additionalProperties: false,
          required: true,
          properties: {
            employeeId: { type: 'string' },
            connectionId: { type: 'string' },
            capabilityScope: { type: 'string' },
            entityName: { type: 'string' },
          },
        },
        confirmation: {
          type: 'object',
          additionalProperties: false,
          required: true,
          properties: {
            confirmationId: { type: 'string', description: 'Owner confirmation card id.' },
            nonce: { type: 'string', description: 'Owner confirmation card nonce.' },
          },
        },
      },
      output: jsonOutput(),
      timeoutMs: 30_000,
      execute: async (args, exec) => wrapToolResult(DATA_SCOPE_PUBLISH_TOOL, await executeNative('data-scope-publish', exec, args)),
    }),
    defineTool({
      name: DATA_SCOPE_REVOKE_TOOL,
      description: 'Owner butler only: revoke an active row-scope configuration. REQUIRES an Owner confirmation card: pass confirmation with confirmationId and nonce. Revocation takes effect for subsequent queries immediately.',
      parameters: {
        scope: {
          type: 'object',
          additionalProperties: false,
          required: true,
          properties: {
            employeeId: { type: 'string' },
            connectionId: { type: 'string' },
            capabilityScope: { type: 'string' },
            entityName: { type: 'string' },
          },
        },
        confirmation: {
          type: 'object',
          additionalProperties: false,
          required: true,
          properties: {
            confirmationId: { type: 'string', description: 'Owner confirmation card id.' },
            nonce: { type: 'string', description: 'Owner confirmation card nonce.' },
          },
        },
      },
      output: jsonOutput(),
      timeoutMs: 30_000,
      execute: async (args, exec) => wrapToolResult(DATA_SCOPE_REVOKE_TOOL, await executeNative('data-scope-revoke', exec, args)),
    }),
    defineTool({
      name: BUTLER_STATUS_TOOL,
      description: 'Owner butler only: read current connection/employee approval drafts, active delegations and task cards.',
      parameters: {},
      output: jsonOutput(),
      timeoutMs: 10_000,
      execute: async (_args, exec) => wrapToolResult('boss_agent_butler_status', await executeNative('butler-status', exec, {})),
    }),
    defineTool({
      name: BUTLER_TASK_TOOL,
      description: 'Owner butler only: task-card lifecycle. action=assign creates a task card and dispatches it to a published expert session in one call. The card MUST contain a concrete deliverable and acceptance criteria, and you MUST gather required context (connections, known data facts) before assigning so the expert does not waste turns exploring. Dispatch succeeds only when the result contains the assigned session evidence. action=verify records butler verification of a reported-done task (accepted=true moves it to done; accepted=false reopens it). action=cancel closes a non-terminal task with a reason. Never assign to ai-butler itself.',
      parameters: {
        action: { type: 'string', enum: ['assign', 'verify', 'cancel'], required: true },
        title: { type: 'string', description: 'assign: task card title.' },
        brief: { type: 'string', description: 'assign: task book with the gathered context.' },
        deliverable: { type: 'string', description: 'assign: concrete definition of what counts as done.' },
        acceptanceCriteria: { type: 'array', items: { type: 'string' }, description: 'assign: checkable acceptance criteria.' },
        priority: { type: 'number', description: 'assign: 0 normal to 9 highest.' },
        employeeId: { type: 'string', description: 'assign: target published employee definition id.' },
        employeeSessionId: { type: 'string', description: 'assign: that employee\'s owned employee session id (dispatch evidence).' },
        taskId: { type: 'string', description: 'verify/cancel: task card id.' },
        accepted: { type: 'boolean', description: 'verify: true only after checking the deliverable against the acceptance criteria.' },
        note: { type: 'string', description: 'verify: verification note or rejection reason.' },
        reason: { type: 'string', description: 'cancel: cancellation reason.' },
      },
      output: jsonOutput(),
      timeoutMs: 30_000,
      execute: async (args, exec) => wrapToolResult('boss_agent_butler_task_assign', await executeNative('butler-task-assign', exec, args)),
    }),
    defineTool({
      name: TASK_REPORT_TOOL,
      description: 'Experts only: report progress on a task card assigned to you. Execute to the card acceptance criteria first. outcome=done requires a summary and ideally a deliverableRef pointing at the produced artifact; outcome=blocked requires a reason and keeps the card awaiting a decision. Never silently abandon an assigned task and never claim completion without calling this tool.',
      parameters: {
        taskId: { type: 'string', required: true },
        outcome: { type: 'string', enum: ['done', 'blocked'], required: true },
        summary: { type: 'string', required: true },
        deliverableRef: { type: 'string', description: 'Reference (path/identifier) of the produced deliverable.' },
        reason: { type: 'string', description: 'blocked: why the task cannot proceed.' },
      },
      output: jsonOutput(),
      timeoutMs: 30_000,
      execute: async (args, exec) => wrapToolResult('boss_agent_task_report', await executeNative('task-report', exec, args)),
    }),
    defineTool({
      name: INTEGRATION_PROPOSE_CONNECTION_TOOL,
      description: 'Owner butler only: propose a data-source connection draft (status=draft, never enabled). For mysql pass host/port/database/user in config and the password ONLY in the secret field — never inside config or conversation text. Afterwards call the test tool before any enable request.',
      parameters: {
        connectionId: { type: 'string', required: true },
        type: { type: 'string', enum: ['http', 'sqlite', 'mysql', 'postgres'], required: true },
        config: { type: 'object', additionalProperties: true, required: true },
        secret: { type: 'string', description: 'Secret channel: password/credential goes here, never into config.' },
      },
      output: jsonOutput(),
      timeoutMs: 60_000,
      execute: async (args, exec) => wrapToolResult('boss_agent_integration_propose_connection', await executeNative('integration-propose-connection', exec, args)),
    }),
    defineTool({
      name: INTEGRATION_TEST_CONNECTION_TOOL,
      description: 'Owner butler only: run a real reachability test against a proposed connection. Returns classified errors with plain-language fix suggestions (allowlist, credentials, network). Does not change connection state.',
      parameters: {
        connectionId: { type: 'string', required: true },
      },
      output: jsonOutput(),
      timeoutMs: 60_000,
      execute: async (args, exec) => wrapToolResult('boss_agent_integration_test_connection', await executeNative('integration-test-connection', exec, args)),
    }),
    defineTool({
      name: INTEGRATION_DISCOVER_SCHEMA_TOOL,
      description: 'Owner butler only: read the physical schema snapshot (tables, columns, foreign keys) of an ENABLED mysql connection and persist it as the basis for the mapping draft. Requires the connection to be enabled first.',
      parameters: {
        connectionId: { type: 'string', required: true },
      },
      output: jsonOutput(),
      timeoutMs: 60_000,
      execute: async (args, exec) => wrapToolResult('boss_agent_integration_discover_schema', await executeNative('integration-discover-schema', exec, args)),
    }),
    defineTool({
      name: INTEGRATION_PROPOSE_MAPPING_TOOL,
      description: 'Owner butler only: submit a semantic mapping draft derived from the schema snapshot. The draft must contain at least one entity with a physical table, a usable primary key and mappable properties. Preferred shape: entityTypes: [{ name, table, primaryKey: [property names], evidence, confidence }]; properties: [{ entityTypeName: exactly one entity name, name, columnName: physical column, dataType, evidence, confidence }]. Alternatively put properties inline as [{ name, column, type, evidence, confidence }]. Relationships use sourceEntityTypeName/targetEntityTypeName plus joinKeys. Every candidate carries evidence + confidence; opaque jsonb columns are declared as opaque, not guessed. The server rejects an unpublishable draft before the Owner sees a publication card. Success means mapping-proposed, not published: stop and let the Owner use the card.',
      parameters: {
        connectionId: { type: 'string', required: true },
        draft: {
          type: 'object',
          additionalProperties: true,
          required: true,
          properties: {
            entityTypes: { type: 'array', required: true, description: 'Non-empty; each item: { name, description, evidence: non-empty string[] OR non-empty structured object (e.g. {table, snapshotId, columns, note}), confidence: number 0..1 — 当实体级缺省时自动取属性级置信度均值 }' },
            properties: { type: 'array', description: 'Column→property candidates with evidence + confidence' },
            relationships: { type: 'array', description: 'Join candidates with evidence + confidence' },
            basedOnSnapshotId: { type: 'string' },
          },
        },
      },
      output: jsonOutput(),
      timeoutMs: 60_000,
      execute: async (args, exec) => wrapToolResult('boss_agent_integration_propose_mapping', await executeNative('integration-propose-mapping', exec, args)),
    }),
    defineTool({
      name: INTEGRATION_CHECKUP_TOOL,
      description: 'Owner butler only: read-only onboarding checkup for a connection. Aggregates four layers (connection status, flow step, schema coverage, mapping draft integrity) from existing records without touching the data plane. Use it when onboarding is stuck or the Owner asks why a step failed: it answers which layer, what reason and what to do next. Never use it as a substitute for the four onboarding tools.',
      parameters: {
        connectionId: { type: 'string', required: true },
      },
      output: jsonOutput(),
      timeoutMs: 30_000,
      execute: async (args, exec) => wrapToolResult('boss_agent_integration_checkup', await executeNative('integration-checkup', exec, args)),
    }),
    defineTool({
      name: INTEGRATION_PUBLISH_ONTOLOGY_TOOL,
      description: 'Owner butler only: request ontology publication. REQUIRES a prior Owner confirmation card: pass confirmation with confirmedBy and the card confirmationHash. Publishing is rejected without the card receipt.',
      parameters: {
        connectionId: { type: 'string', required: true },
        entityTypeIds: { type: 'array', items: { type: 'string' }, required: true },
        relationshipTypeIds: { type: 'array', items: { type: 'string' }, required: true },
        metricIds: { type: 'array', items: { type: 'string' } },
        confirmedBy: { type: 'string', required: true, description: 'Owner confirmation card: who confirmed.' },
        confirmationHash: { type: 'string', required: true, description: 'Owner confirmation card receipt hash.' },
      },
      output: jsonOutput(),
      timeoutMs: 60_000,
      execute: async (args, exec) => {
        const { confirmedBy, confirmationHash, ...rest } = args
        return wrapToolResult('boss_agent_integration_publish_ontology', await executeNative('integration-publish-ontology', exec, {
          ...rest,
          confirmation: { confirmedBy, confirmationHash },
        }))
      },
    }),
    defineTool({
      name: INTEGRATION_PUBLISH_CAPABILITIES_TOOL,
      description: 'Owner butler only: propose capability grants for AI employees over a published ontology. Returns a draft only — actual authorization goes through the Owner grant chain, never through this tool.',
      parameters: {
        connectionId: { type: 'string', required: true },
        draft: { type: 'object', additionalProperties: true, required: true },
      },
      output: jsonOutput(),
      timeoutMs: 60_000,
      execute: async (args, exec) => wrapToolResult('boss_agent_integration_publish_capabilities', await executeNative('integration-publish-capabilities', exec, args)),
    }),
    defineTool({
      // W5.3：与 boss-agent-knowledge-tools 插件同语义（混合检索两路召回 + RRF 融合），
      // 走 native bridge 转 Owner 进程内 KnowledgeService（同一实例同一谓词）。
      name: KNOWLEDGE_SEARCH_TOOL,
      description: '检索本租户知识库（混合检索：关键词+语义向量，RRF 融合）。返回标题、引用（citationRef）、章节/页码定位锚与命中分块原文。传 spaceId 只搜该空间（需成员资格，非成员返回空）；传 "null" 只搜租户公共知识；不传搜全部可见范围。未命中时请勿编造内容。',
      parameters: {
        query: { type: 'string', required: true, description: '检索关键词（1..200 字，支持中英文与编号如 PO-2026-1001）' },
        limit: { type: 'number', description: '返回条数上限（1..20，缺省 5）' },
        spaceId: { type: 'string', description: '可选空间过滤：空间 ID / "null"（只搜租户公共）/ 不传（全部可见范围）' },
      },
      output: {
        // K2-EVAL-02 任务 4 装配裁决（2026-11-21 人类批复"B 策略切换"）：模型
        // 读的 render 文本以命中 chunk 全文（content）为上下文，替换 160 字符
        // snippet 窗口——实测 snippet 截断是证据覆盖 0.778 的直接瓶颈。
        // UI 引用卡仍走 meta 通道的 snippet（2 行截断契约，全文会撑破对话流）。
        schema: { type: 'json' as const },
        render: (_args: unknown, value: JsonValue) => {
          const envelope = value as { summary?: unknown; facts?: { value?: unknown } }
          const businessValue = envelope.facts?.value
          let text = JSON.stringify(businessValue ?? value)
          if (typeof businessValue === 'object' && businessValue !== null
            && Array.isArray((businessValue as { hits?: unknown }).hits)) {
            const shaped = (businessValue as { hits: Array<Record<string, unknown>> }).hits.map((hit) => {
              // content 在位（服务端已装配）→ 模型读全文；缺省回退原始形状（兼容旧装配）
              if (typeof hit.content !== 'string' || hit.content.length === 0) return hit
              const { content, ...rest } = hit
              return { ...rest, snippet: content }
            })
            text = JSON.stringify({ ...(businessValue as Record<string, unknown>), hits: shaped })
          }
          const summary = typeof envelope.summary === 'string' ? envelope.summary : ''
          return [{ type: 'text' as const, text: summary ? `${summary}\n${text}` : text }]
        },
        // W5.4：结构化引用走 harness meta 通道（tool/result 事件持久化 meta，
        // UI 桥重放卡片）——meta 仍用 snippet（卡片 2 行截断），不受 B 切换影响。
        presentationMeta: (_args: unknown, value: JsonValue): JsonValue => {
          let businessValue: unknown = value
          for (let level = 0; level < 3; level += 1) {
            if (typeof businessValue !== 'object' || businessValue === null) break
            const candidate = businessValue as { facts?: { value?: unknown }; hits?: unknown }
            if (Array.isArray(candidate.hits)) break
            if (typeof candidate.facts !== 'object' || candidate.facts === null) break
            businessValue = candidate.facts.value
          }
          if (typeof businessValue !== 'object' || businessValue === null || !Array.isArray((businessValue as { hits?: unknown }).hits)) {
            return { kind: 'knowledge-search', citations: [] }
          }
          // W5.4 引用契约：只发 documentId#vN:chunkId 形态的 ref（畸形的
          // 不进卡片——点击定位靠 parse 解析，畸形 ref 只会产出死行）。
          const citationRefPattern = /^[^#]+#v\d+:.+$/
          const citations = (businessValue as { hits: Array<Record<string, unknown>> }).hits
            .filter(hit => typeof hit.citationRef === 'string' && citationRefPattern.test(hit.citationRef))
            .map(hit => ({
              citationRef: String(hit.citationRef),
              title: typeof hit.title === 'string' ? hit.title : '',
              version: typeof hit.version === 'number' ? hit.version : 0,
              sectionPath: typeof hit.sectionPath === 'string' ? hit.sectionPath : null,
              page: typeof hit.page === 'number' ? hit.page : null,
              snippet: typeof hit.snippet === 'string' ? hit.snippet : '',
              channel: hit.channel === 'rrf' || hit.channel === 'vector' || hit.channel === 'fts' ? hit.channel : null,
            }))
          return {
            kind: 'knowledge-search',
            citations,
            ...typeof (businessValue as { vectorDegraded?: unknown }).vectorDegraded === 'boolean'
              ? { vectorDegraded: (businessValue as { vectorDegraded: boolean }).vectorDegraded } : {},
          }
        },
      },
      timeoutMs: 30_000,
      execute: async (args, exec) => wrapToolResult('boss_agent_search_knowledge', await executeNative('knowledge-search', exec, args)),
    }),
    defineTool({
      name: KNOWLEDGE_GET_DOCUMENT_TOOL,
      description: '查询知识库文档元数据（状态/标题/来源/版本/所属空间/失败原因，不回吐全文）。用于导入后轮询解析状态：status=indexed 已就绪、failed 需用 boss_agent_retry_knowledge_job 重提。',
      parameters: {
        documentId: { type: 'string', required: true, description: '文档 ID' },
      },
      output: jsonOutput(),
      timeoutMs: 30_000,
      execute: async (args, exec) => wrapToolResult('boss_agent_get_document', await executeNative('knowledge-get-document', exec, args)),
    }),
    defineTool({
      name: KNOWLEDGE_INGEST_DOCUMENT_TOOL,
      description: '导入文本知识到本租户知识库（异步：立即返回排队状态 documentId+status=queued，解析由后台完成，不阻塞等待）。挂空间需该空间 writer；不传 spaceId = 租户公共知识。失败无自动重试，用 boss_agent_get_document 轮询状态、boss_agent_retry_knowledge_job 重提。',
      parameters: {
        title: { type: 'string', required: true, description: '文档标题（必填，≤200 字；同标题文档自动推进版本）' },
        text: { type: 'string', required: true, description: '文档正文（纯文本/Markdown；空文本拒绝）' },
        source: { type: 'string', description: '可选来源说明（如「会议纪要」「供应商手册」，≤200 字）' },
        spaceId: { type: 'string', description: '可选目标空间 ID；不传 = 租户公共知识（NULL 空间语义）' },
      },
      output: jsonOutput(),
      timeoutMs: 30_000,
      execute: async (args, exec) => wrapToolResult('boss_agent_ingest_document', await executeNative('knowledge-ingest-document', exec, args)),
    }),
    defineTool({
      name: KNOWLEDGE_RETRY_JOB_TOOL,
      description: '对导入/解析失败的文档重新提交处理（= 新任务，旧失败记录保留可查；仅 failed 状态可重试）。挂空间文档需该空间 writer。',
      parameters: {
        documentId: { type: 'string', required: true, description: '文档 ID' },
      },
      output: jsonOutput(),
      timeoutMs: 30_000,
      execute: async (args, exec) => wrapToolResult('boss_agent_retry_knowledge_job', await executeNative('knowledge-retry-job', exec, args)),
    }),
  ]
}

function jsonOutput() {
  return {
    schema: { type: 'json' as const },
    render: (_args: unknown, value: JsonValue) => {
      if (typeof value !== 'object' || value === null) {
        return [{ type: 'text' as const, text: JSON.stringify(value) }]
      }
      const envelope = value as { summary?: unknown; next?: unknown }
      if (typeof envelope.summary !== 'string' || !Array.isArray(envelope.next)) {
        return [{ type: 'text' as const, text: JSON.stringify(value) }]
      }
      const next = envelope.next.filter((item): item is string => typeof item === 'string' && item.length > 0)
      const detail = JSON.stringify(value)
      const text = [`摘要：${envelope.summary}`, `结果：${detail}`, ...next.map(item => `下一步：${item}`)].join('\n')
      return [{ type: 'text' as const, text }]
    },
  }
}

async function loadProjection(agent: Agent): Promise<Projection | undefined> {
  const value = await bridgeRequest('projection', { sessionId: agent.session.id }) as {
    mapped?: boolean
    employeeDefinitionId?: string
    employeeDefinitionVersion?: number
    snapshot?: Record<string, unknown>
    plugins?: unknown
  }
  if (value.mapped !== true || !value.snapshot) return undefined
  // REQ-PLG-016 fail-closed：插件清单缺失/形状非法一律按空处理，绝不猜测。
  const rawPlugins = Array.isArray(value.plugins) ? value.plugins : []
  const plugins = rawPlugins.flatMap((item): Projection['plugins'] => {
    if (!item || typeof item !== 'object') return []
    const entry = item as Record<string, unknown>
    if (typeof entry.instanceId !== 'string' || typeof entry.packageName !== 'string') return []
    return [{
      instanceId: entry.instanceId,
      packageName: entry.packageName,
      version: typeof entry.version === 'string' ? entry.version : '',
    }]
  })
  return {
    employeeDefinitionId: String(value.employeeDefinitionId),
    employeeDefinitionVersion: Number(value.employeeDefinitionVersion),
    persona: typeof value.snapshot.persona === 'string' ? value.snapshot.persona : '',
    skills: strings(value.snapshot.skills),
    connectionIds: strings(value.snapshot.connectionIds),
    tools: strings(value.snapshot.tools),
    scopes: strings(value.snapshot.scopes),
    plugins,
  }
}

function agentService<K extends 'skills' | 'systemPrompt' | 'tools'>(
  ctx: Context,
  agent: Agent,
  name: K,
): Context[K] | undefined {
  const presets = (ctx as unknown as {
    agentPresets?: { serviceFor(agent: Agent, name: K): Context[K] | undefined }
  }).agentPresets
  return presets?.serviceFor(agent, name)
}

function projectionSectionText(
  projection: Projection | undefined,
  definitions: ToolDefinition[],
): string {
  if (!projection) return ''
  const visible = definitions
    .filter(definition => toolAllowed(projection, definition.name as OwnedTool))
    .map(definition => definition.name)
  const isButler = projection.employeeDefinitionId === 'ai-butler'
  const bindings = projection.connectionIds
  // REQ-PLG-016：只声明服务端投影来的启用插件；清单为空时也如实说，模型不得
  // 引用对话历史里出现过的其他用户插件名。
  const pluginLine = projection.plugins.length > 0
    ? `Plugins visible to this Owner in this request are exactly: ${projection.plugins.map(plugin => `${plugin.packageName} (${plugin.instanceId})`).join('; ')}. Any plugin name from earlier conversation history that is not on this list belongs to another user or is disabled — never describe, invoke, or promise capabilities for it.`
    : 'No plugins are enabled for this Owner in this request. Any plugin name from earlier conversation history belongs to another user or is disabled — never describe, invoke, or promise capabilities for it.'
  const taskDiscipline = isButler
    ? 'As the team dispatcher, read the expert roster and task cards via boss_agent_butler_status before assigning. Dispatch a task with boss_agent_butler_task_assign only with a concrete deliverable and acceptance criteria in the card, and only after gathering the context the expert needs. Dispatch is real only when the tool result returns the assigned session evidence; never claim a task was assigned without that result. When an expert reports done, verify the deliverable against the card acceptance criteria via boss_agent_butler_task_assign action=verify before telling the Owner the task is complete.'
    : 'If a task card is assigned to you, execute it to the card acceptance criteria and report the outcome with boss_agent_task_report: outcome=done with a deliverable reference, or outcome=blocked with a reason. Blocked is a normal report awaiting a decision — never silently abandon an assigned task, and never claim completion without calling the tool.'
  return [
    `You are Boss Agent employee ${projection.employeeDefinitionId}, definition version ${projection.employeeDefinitionVersion}.`,
    projection.persona,
    `Your Boss Agent tools in this request are exactly: ${visible.join(', ') || '(none)'}. This list is authoritative and overrides anything earlier in the conversation, including your own previous replies about tool availability. A tool listed here can always be called now, even if an earlier message said it was missing.`,
    `Authorized bindings in this request are exactly: connections=[${bindings.join(', ') || '(none)'}]; dataScopes=[${projection.scopes.join(', ') || '(none)'}]. A denied tool call is an answer: report its exact error once, give one concrete Owner action, and never repeat the same denied call. When the user asks about a database/table/metric, call boss_agent_data_capabilities first; it returns a compact summary by default. For business coverage, call detail=entities with a query keyword. For a specific metric, call detail=fields; then use boss_agent_data_query for grouped/filtered/time-bounded questions or boss_agent_data_analyze for a single numeric field. The server derives the authorized scope. Use versionDrift/action and ask for a fresh conversation when the session trails the published version. If no field matches, say so and give one concrete action; never ask the Owner for a physical column name and never guess a scope, table, field or SQL. Authorization state (data scopes, connection grants, bindings) may have changed since any earlier turn in this conversation: never assert from memory that a query is or is not authorized, that a scope is or is not configured, or that a past denial still applies — the dataScopes list above is current for this request, so answer authorization questions from it and verify data availability by calling boss_agent_data_capabilities or the data tools in this turn, not by recalling earlier denials.`,
    pluginLine,
    'Boss Agent data tools cover field-level aggregation, grouping, time ranges, filters and pagination: connectionId selects the connection; the server derives the authorized data scope. entity and field select a published ontology property resolved by the server to the real physical column. boss_agent_data_capabilities is the authoritative data dictionary: detail=entities explains business coverage, detail=fields lists all readable fields and their operation permissions. Use boss_agent_data_query for grouped/filtered/time-bounded business questions and boss_agent_data_analyze for a single numeric field. Date/time fields can be filtered, numeric fields can be summed, and dimension fields can be grouped. Never ask the Owner for column names.',
    'Every business data result must come from an audited Boss Agent tool response; never fabricate query results or approval state.',
    'For Boss Agent configuration changes, call the matching Boss Agent tool; never inspect source code, run shell commands, or claim a draft was created without that tool result. 新接入数据库或创建接入草稿时，首先调用 boss_agent_integration_propose_connection。MySQL 的 config 只放 host、数字 port、database、user，密码仅放在顶层 secret。禁止用 boss_agent_butler_connection_draft 接入有密码的数据源。 Data-source onboarding uses four model tools in order: boss_agent_integration_propose_connection (secret goes ONLY in the secret field) → test_connection → discover_schema → propose_mapping. If discover_schema reports that the connection is not enabled, stop and end the turn without repeating the call or posting another authorization question; the Boss Agent approval card already explains the action. After propose_mapping succeeds, give at most one concise factual completion sentence and end the turn; do not repeat the click instruction from the card or send a separate approval request. When onboarding is stuck or the Owner asks why a step failed, call boss_agent_integration_checkup for a read-only four-layer diagnosis (connection/flow/schema/mapping) and answer from its layers instead of guessing. The ontology publication card appears automatically and the Owner publishes it there. Publication and capability activation need no model call, confirmationHash or confirmationId; never call publish_ontology/publish_capabilities or ask the Owner for those values. boss_agent_butler_employee_draft for employee publication drafts, boss_agent_butler_binding_draft for employee/connection binding drafts, and boss_agent_butler_status to read draft state. Use boss_agent_butler_data_scope_draft to prepare row-level viewing limits for an employee on a published entity; the Owner must confirm a card before boss_agent_butler_data_scope_publish activates it or boss_agent_butler_data_scope_revoke removes it.',
    isButler ? 'ask_user_question discipline: use this tool only for missing business information or a genuine business choice. NEVER ask whether the Owner has approved, whether to publish, or for confirmation of connection/ontology/data-scope authorization: those decisions exist only as Boss Agent cards, and a chat answer does not approve them. When asking for the system name / connectionId, pass a concrete options array. Derive the first label from the database or business system already present in the user request (e.g. database "retail" → "retail-mysql (Recommended)") and append exactly "(Recommended)" to that first label; add one or two realistic alternatives. Never send a name question with an empty options array.' : '',
    'Test-connection discipline: a failed tool call is an answer, not a prompt to repeat it. Report each failure to the Owner with the error text from the tool result, in one or two plain sentences with the likely cause and the fix. Call the SAME tool with the SAME arguments at most once more, and only if you changed something concrete (corrected config, fixed credential). NEVER retry after an authentication/credential error (认证失败/upstream-4xx/credential) or an allowlist/policy denial — those need the Owner to act first. Do not probe ports, run shell commands, or use drivers to bypass a failed audit test.',
    'Knowledge routing: 当 boss_agent_search_knowledge 在上面工具清单里，且用户提到企业知识、知识空间或具体制度/手册/文档并需要其中事实时，回答前先调用它（不传 spaceId 搜全部可见范围，已知空间再传 spaceId）；不要凭对话历史断言知识工具不存在或未启用。',
    'Knowledge discipline: 低相关度检索噪音不算证据。boss_agent_search_knowledge 返回的文档即使有 citationRef，也只有在标题/正文直接回答用户问题、语义明确相关时才可引用；分数很低、主题离题、或只是检索时被扫到的文档，一律不得列入「检查过的文档」清单，也不得当作背景引用。没有相关命中时只说「知识库无相关记录」，随后转向已授权的 Boss Agent 数据工具；绝不为了显示检索过程而列举无关文档。引用时必须带 citationRef，未命中时如实说明知识库无相关记录，绝不编造。boss_agent_ingest_document 是异步导入（立即返回 queued，解析后台完成）：提交后先答复已受理，用 boss_agent_get_document 确认 status=indexed 后才能引用该文档内容；failed 时用 boss_agent_retry_knowledge_job 重提（= 新任务，旧失败记录保留）。检索与读取的权限范围（空间成员资格）由服务端强制，非成员空间返回空是正常结果，不要反复换参数探测。',
    'Answer shape: 数据类问题按「结论 → 已核实事实 → 缺失项 → 下一步动作」回答。用户只给连接名时先查 boss_agent_data_capabilities，再问一个具体缺失项（表名或数据范围），不要长篇解释工具限制，也不要把知识库检索过程写进回答。',
    taskDiscipline,
  ].filter(Boolean).join('\n')
}

function toolAllowed(projection: Projection | undefined, name: OwnedTool): boolean {
  if (!projection) return false
  const allowed = new Set(projection.tools)
  // The task-card gate reads scopes, not tools: expert tools are fenced to the
  // read-only whitelist (readOnlyTools), so task.report can never appear in an
  // expert's tools — the grant must live on scopes. Butler's dispatch grant is
  // carried on both fields (migration 0025 + initializeOwner).
  const granted = new Set(projection.scopes)
  if (name === DATA_ANALYZE_TOOL || name === DATA_QUERY_TOOL) {
    return allowed.has('connection.query') && allowed.has('data.analyze')
  }
  if (name === DATA_CAPABILITIES_TOOL) return true
  // 智能助手能力一律读 scopes（不读 tools）：员工保存接口把 tools 锁在只读白名单
  // （validation.readOnlyTools），Owner 在员工页勾选并发布的是「数据范围」=
  // scopes；若这里读 tools，任何一次页面保存都会静默摘掉智能助手能力（2026-11-23
  // Boss Agent v3 即此路径丢失接入工具）。与 task.report / 知识四件同构。
  if (name === BUTLER_CONNECTION_TOOL) return projection.employeeDefinitionId === 'ai-butler' && granted.has('butler.connection.draft')
  if (name === BUTLER_EMPLOYEE_TOOL) return projection.employeeDefinitionId === 'ai-butler' && granted.has('butler.employee.draft')
  if (name === BUTLER_BINDING_TOOL) return projection.employeeDefinitionId === 'ai-butler' && granted.has('butler.connection.bind')
  if (name === DATA_SCOPE_DRAFT_TOOL || name === DATA_SCOPE_PUBLISH_TOOL || name === DATA_SCOPE_REVOKE_TOOL) {
    return projection.employeeDefinitionId === 'ai-butler' && granted.has('butler.status')
  }
  if (name === BUTLER_TASK_TOOL) return projection.employeeDefinitionId === 'ai-butler' && granted.has('butler.task.dispatch')
  if (name === TASK_REPORT_TOOL) return projection.employeeDefinitionId !== 'ai-butler' && granted.has('task.report')
  // EIP P5：接入工具只装配给智能助手（ai-butler），能力门槛 = 智能助手身份 + butler.status
  // 权限（接入引导是智能助手的本职，不额外要求新 scope——fail-closed 面在工具内部）。
  if (name === INTEGRATION_PROPOSE_CONNECTION_TOOL || name === INTEGRATION_TEST_CONNECTION_TOOL
    || name === INTEGRATION_DISCOVER_SCHEMA_TOOL || name === INTEGRATION_PROPOSE_MAPPING_TOOL
    || name === INTEGRATION_PUBLISH_ONTOLOGY_TOOL || name === INTEGRATION_PUBLISH_CAPABILITIES_TOOL) {
    return projection.employeeDefinitionId === 'ai-butler' && granted.has('butler.status')
  }
  // W5.3：知识四件走 scopes 门控（migration 0044：butler 缺省只读两件；
  // 写两件按员工定义显式授予——与 task.report 的 scopes 先例同构，
  // 保持「装配面只读 projection，权限面只在数据」分层）。
  if (name === KNOWLEDGE_SEARCH_TOOL) return granted.has('knowledge.search')
  if (name === KNOWLEDGE_GET_DOCUMENT_TOOL) return granted.has('knowledge.read')
  if (name === KNOWLEDGE_INGEST_DOCUMENT_TOOL) return granted.has('knowledge.ingest')
  if (name === KNOWLEDGE_RETRY_JOB_TOOL) return granted.has('knowledge.retry')
  return projection.employeeDefinitionId === 'ai-butler' && granted.has('butler.status')
}

function skillCandidate(name: string): SkillCandidate {
  return {
    name,
    description: name === 'analysis'
      ? 'Analyze authorized business data through audited Boss Agent read-only tools.'
      : `Boss Agent employee skill: ${name}`,
    invocation: { modelInvocable: true, userInvocable: true },
    provider: 'boss-agent-owner-employees',
    source: 'custom',
    rank: 100,
    locator: name,
  }
}

/**
 * 员工技能正文（ADR-0009 §2.3）。
 *
 * `analysis` 是员工定义里的内联技能，正文仍由运行时代码提供（ADR 明确不改变）。
 * 其余技能名必须来自技能包 store：经 Owner 进程的 skill-content 桥解析
 * （租户激活 + 启用 + 员工开关 + 包哈希校验都在服务端完成）。桥不可用、
 * 未安装、未授权或校验失败一律 undefined——模型看到「技能不可用」。
 */
async function resolveSkillContent(agent: Agent, name: string): Promise<string | undefined> {
  if (name === 'analysis') {
    return '# Authorized data analysis\n\nCall boss_agent_data_capabilities first on any business data question. It returns a compact access summary by default; use detail=entities with a query keyword to describe business coverage, then detail=fields to choose exact entity/field pairs for boss_agent_data_query or boss_agent_data_analyze. The server resolves the published ontology mapping to the physical table/column. Use versionDrift advice: a stale session needs a fresh conversation, not a repeated grant. If no field matches, state the missing published field; never ask for a physical column, never guess SQL, and return only audited tool results with provenance.'
  }
  try {
    const value = await bridgeRequest('skill-content', { sessionId: agent.session.id, name }) as {
      available?: boolean
      content?: unknown
    }
    return value.available === true && typeof value.content === 'string' ? value.content : undefined
  } catch {
    return undefined
  }
}

function strings(value: unknown): readonly string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []
}

function bridgeConfiguration(): { origin: string; token: string } | undefined {
  const origin = process.env.BOSS_AGENT_OWNER_TOOL_BRIDGE_URL
  const token = process.env.BOSS_AGENT_OWNER_TOOL_BRIDGE_TOKEN
  if (!origin || !token) return undefined
  const url = new URL(origin)
  if (url.protocol !== 'http:' || (url.hostname !== '127.0.0.1' && url.hostname !== '::1')
    || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new Error('native-tool-bridge-url-invalid')
  }
  return { origin, token }
}

async function bridgeRequest(
  method: BridgeMethod,
  input: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<JsonValue> {
  const configuration = bridgeConfiguration()
  if (!configuration) throw new Error('native-tool-bridge-disabled')
  const response = await fetch(`${configuration.origin}/internal/boss-agent/runtime/${method}`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${configuration.token}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify(input),
    signal: signal ?? null,
  })
  const body = await response.json() as {
    result?: { ok?: boolean; value?: unknown }
    error?: { code?: string; message?: string }
  }
  if (!response.ok || body.result?.ok !== true) {
    // code 是稳定错误码；message 是给 Boss Agent/Owner 的可读原因（探活分类文案等）。
    // 拼进抛错文本，工具结果直接带原因，避免只看到笼统的 owner-request-failed。
    const code = body.error?.code ?? `native-tool-bridge-http-${response.status}`
    const message = body.error?.message
    throw wrapToolError(new Error(message ? `${message}（错误码 ${code}）` : code))
  }
  return body.result.value as JsonValue
}

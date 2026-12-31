import { afterEach, describe, expect, it, vi } from 'vitest'
import { applyHostRuntime } from '@boss-agent/owner-ui'

const originalEnvironment = { ...process.env }

afterEach(() => {
  process.env = { ...originalEnvironment }
  vi.unstubAllGlobals()
})

describe('Owner Harness host runtime', () => {
  it('projects skills and tool restrictions per agent and binds execution to the native turn', async () => {
    process.env.BOSS_AGENT_OWNER_TOOL_BRIDGE_URL = 'http://127.0.0.1:8789'
    process.env.BOSS_AGENT_OWNER_TOOL_BRIDGE_TOKEN = 'synthetic-host-runtime-token-abcdefghijklmnopqrstuvwxyz-1234567890'
    let snapshot = {
      persona: 'Read only', skills: ['analysis'], tools: ['connection.query', 'data.analyze'], scopes: [],
    }
    const requests: Array<{ url: string; body: Record<string, unknown> }> = []
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body)) as Record<string, unknown>
      requests.push({ url, body })
      const value = url.endsWith('/projection')
        ? {
          mapped: true, employeeDefinitionId: 'analyst', employeeDefinitionVersion: 2,
          runtimeGeneration: 'generation-1', snapshot,
        }
        : { status: 'succeeded', response: { analysis: { count: 3, sum: 60 } } }
      return new Response(JSON.stringify({ result: { ok: true, value } }), {
        status: 200, headers: { 'content-type': 'application/json' },
      })
    }))
    const listeners = new Map<string, (...args: any[]) => any>()
    const tools: Record<string, any> = {}
    let provider: any
    const agent: any = {
      session: { id: 'native-session-a' },
      ctx: {
        tools: { register: (definition: any) => {
          tools[definition.name] = definition
          return () => { delete tools[definition.name] }
        } },
        get: (name: string) => name === 'skills' ? {
          registerProvider: (create: () => unknown) => {
            provider = create()
            return () => {}
          },
        } : name === 'systemPrompt' ? { section: () => () => {} } : name === 'tools' ? {
          schemas: (scope: unknown) => scope === agent
            ? Object.keys(tools).map(toolName => ({ name: toolName }))
            : [],
        } : undefined,
        on: (name: string, listener: (...args: any[]) => any) => {
          listeners.set(name, listener)
          return () => {}
        },
      },
    }
    const ctx: any = {
      agents: { list: () => [agent] },
      on: (name: string, listener: (...args: any[]) => any) => { listeners.set(name, listener) },
      effect: () => {},
    }
    applyHostRuntime(ctx)
    const assemble = async (): Promise<{ tools: string[]; sections: Array<{ name: string; text: string }> }> => {
      const assembly = {
        tools: ['stale-catalog'],
        sections: [{ name: 'boss-agent:employee-projection', text: 'stale-projection' }],
      }
      await listeners.get('system-prompt/assemble')!(assembly, { agent }, async () => assembly)
      return assembly
    }
    const assembled = await assemble()
    expect(assembled).toMatchObject({
      tools: [{ name: 'boss_agent_data_analyze' }, { name: 'boss_agent_data_capabilities' }, { name: 'boss_agent_data_query' }],
      sections: [{ name: 'boss-agent:employee-projection', text: expect.stringContaining('boss_agent_data_analyze') }],
    })
    expect(Object.keys(tools)).toEqual(['boss_agent_data_analyze', 'boss_agent_data_query', 'boss_agent_data_capabilities'])
    const projectionText = assembled.sections.find(section => section.name === 'boss-agent:employee-projection')?.text ?? ''
    expect(projectionText).toContain('Authorized bindings in this request are exactly: connections=[(none)]')
    expect(projectionText).toContain('call boss_agent_data_capabilities first')
    expect(projectionText).toContain('never assert from memory that a query is or is not authorized')
    expect(projectionText).toContain('Knowledge routing:')
    expect(projectionText).toContain('企业知识')
    expect(projectionText).toContain('不要凭对话历史断言知识工具不存在或未启用')
    expect(projectionText).toContain('低相关度检索噪音不算证据')
    expect(projectionText).toContain('结论 → 已核实事实 → 缺失项 → 下一步动作')
    const listed = await provider.list({ scope: agent })
    expect(listed.complete).toBe(false)
    expect(listed.candidates.map((item: any) => item.name)).toEqual(['analysis'])
    expect((await provider.get(listed.candidates[0], { scope: agent })).content).toContain('boss_agent_data_analyze')
    await listeners.get('session/event')!({ id: 'native-session-a' }, {
      type: 'tool/call', data: { turn: 3, step: 1, callId: 'call-a', name: 'boss_agent_data_analyze', arguments: '{}' },
    })
    await expect(tools.boss_agent_data_analyze.execute(
      { connectionId: 'metrics', scope: 'metrics:read', field: 'amount' },
      { agent, callId: 'call-a', rootCallId: 'call-a', signal: new AbortController().signal },
    )).resolves.toMatchObject({ ok: true, facts: { value: { status: 'succeeded' } } })
    expect(requests.at(-1)).toEqual({
      url: 'http://127.0.0.1:8789/internal/boss-agent/runtime/data-analyze',
      body: {
        sessionId: 'native-session-a', turn: 3, callId: 'call-a', rootCallId: 'call-a',
        connectionId: 'metrics', scope: 'metrics:read', field: 'amount',
      },
    })
    snapshot = { persona: 'Revoked', skills: [], tools: [], scopes: [] }
    expect(await assemble()).toMatchObject({ tools: [{ name: 'boss_agent_data_capabilities' }] })
    expect(Object.keys(tools)).toEqual(['boss_agent_data_capabilities'])
    expect((await provider.list({ scope: agent })).candidates).toEqual([])
    expect(requests.every(request => !('tenantId' in request.body) && !('userId' in request.body))).toBe(true)
  })

  it('registers boss_agent_data_capabilities with zero scopes and returns a compact access summary', async () => {
    process.env.BOSS_AGENT_OWNER_TOOL_BRIDGE_URL = 'http://127.0.0.1:8789'
    process.env.BOSS_AGENT_OWNER_TOOL_BRIDGE_TOKEN = 'synthetic-host-runtime-token-abcdefghijklmnopqrstuvwxyz-1234567890'
    let snapshot = {
      persona: 'Finance expert', skills: ['analysis'], tools: ['connection.query', 'data.analyze'], scopes: [],
    }
    const requests: Array<{ url: string; body: Record<string, unknown> }> = []
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body)) as Record<string, unknown>
      requests.push({ url, body })
      const value = url.endsWith('/projection')
        ? {
          mapped: true, employeeDefinitionId: 'finance-expert', employeeDefinitionVersion: 1,
          runtimeGeneration: 'generation-1', snapshot,
        }
        : { employeeId: 'finance-expert', definitionVersion: 1 }
      return new Response(JSON.stringify({ result: { ok: true, value } }), {
        status: 200, headers: { 'content-type': 'application/json' },
      })
    }))
    const listeners = new Map<string, (...args: any[]) => any>()
    const tools: Record<string, any> = {}
    let provider: any
    const agent: any = {
      session: { id: 'native-capabilities-session' },
      ctx: {
        tools: { register: (definition: any) => {
          tools[definition.name] = definition
          return () => { delete tools[definition.name] }
        } },
        get: (name: string) => name === 'skills' ? {
          registerProvider: (create: () => unknown) => {
            provider = create()
            return () => {}
          },
        } : name === 'systemPrompt' ? { section: () => () => {} } : name === 'tools' ? {
          schemas: (scope: unknown) => scope === agent ? Object.keys(tools).map(toolName => ({ name: toolName })) : [],
        } : undefined,
        on: (name: string, listener: (...args: any[]) => any) => {
          listeners.set(name, listener)
          return () => {}
        },
      },
    }
    applyHostRuntime({ agents: { list: () => [agent] }, on: (name: string, listener: (...args: any[]) => any) => { listeners.set(name, listener) }, effect: () => {} } as any)
    const assembly = { tools: [] as unknown, sections: [] as Array<{ name: string; text: string }> }
    await listeners.get('system-prompt/assemble')!(assembly, { agent }, async () => assembly)
    expect(Object.keys(tools)).toContain('boss_agent_data_capabilities')
    const listed = await provider.list({ scope: agent })
    expect((await provider.get(listed.candidates[0], { scope: agent })).content).toContain('detail=fields to choose exact entity/field pairs')
    expect((await provider.get(listed.candidates[0], { scope: agent })).content).toContain('fresh conversation')
    await listeners.get('session/event')!({ id: 'native-capabilities-session' }, {
      type: 'tool/call', data: { turn: 1, step: 1, callId: 'caps-1', name: 'boss_agent_data_capabilities', arguments: '{}' },
    })
    await expect(tools.boss_agent_data_capabilities.execute({ query: 'stock', detail: 'fields' }, {
      agent, callId: 'caps-1', rootCallId: 'caps-1', signal: new AbortController().signal,
    })).resolves.toMatchObject({ ok: true, facts: { value: { employeeId: 'finance-expert' } } })
    expect(requests.at(-1)).toEqual({
      url: 'http://127.0.0.1:8789/internal/boss-agent/runtime/data-capabilities',
      body: {
        sessionId: 'native-capabilities-session', turn: 1, callId: 'caps-1', rootCallId: 'caps-1',
        query: 'stock', detail: 'fields',
      },
    })
    snapshot = { persona: 'No scope', skills: [], tools: [], scopes: [] }
    const revoked = { tools: [] as unknown, sections: [] as Array<{ name: string; text: string }> }
    await listeners.get('system-prompt/assemble')!(revoked, { agent }, async () => revoked)
    expect(Object.keys(tools)).toContain('boss_agent_data_capabilities')
  })

  it('keeps the assembled butler catalog authoritative over stale conversation history', async () => {
    process.env.BOSS_AGENT_OWNER_TOOL_BRIDGE_URL = 'http://127.0.0.1:8789'
    process.env.BOSS_AGENT_OWNER_TOOL_BRIDGE_TOKEN = 'synthetic-host-runtime-token-abcdefghijklmnopqrstuvwxyz-1234567890'
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      result: { ok: true, value: {
        mapped: true, employeeDefinitionId: 'ai-butler', employeeDefinitionVersion: 1,
        runtimeGeneration: 'generation-1',
        snapshot: {
          persona: 'Butler',
          skills: [],
          // 员工保存接口把 tools 锁在只读白名单；智能助手能力按 scopes 授予
          // （与员工页「数据范围」勾选一致）。
          tools: ['connection.query', 'data.analyze'],
          scopes: [
            'butler.connection.draft', 'butler.employee.draft', 'butler.connection.bind',
            'butler.status', 'butler.task.dispatch',
          ],
        },
      } },
    }), { status: 200, headers: { 'content-type': 'application/json' } })))
    const listeners = new Map<string, (...args: any[]) => any>()
    const tools: Record<string, any> = {}
    let employeeProjection: (() => string) | undefined
    const agent: any = {
      session: { id: 'native-butler-session' },
      ctx: {
        tools: { register: (definition: any) => {
          tools[definition.name] = definition
          return () => { delete tools[definition.name] }
        } },
        get: (name: string) => name === 'systemPrompt' ? {
          section: (section: { text: () => string }) => {
            employeeProjection = section.text
            return () => {}
          },
        } : name === 'tools' ? {
          schemas: (scope: unknown) => scope === agent
            ? Object.keys(tools).map(toolName => ({ name: toolName }))
            : [],
        } : undefined,
        on: (name: string, listener: (...args: any[]) => any) => {
          listeners.set(name, listener)
          return () => {}
        },
      },
    }
    const ctx: any = {
      agents: { list: () => [agent] },
      agentPresets: { serviceFor: (_agent: unknown, name: string) => name === 'tools' ? {
        register: () => { throw new Error('preset-scope-tool-registration') },
      } : undefined },
      on: (name: string, listener: (...args: any[]) => any) => { listeners.set(name, listener) },
      effect: () => {},
    }
    applyHostRuntime(ctx)
    await listeners.get('agent/created')!({ agent })
    // 发布工具需要 Owner 确认回执，不进入模型目录；模型只看到四个接入工具。
    expect(Object.keys(tools)).toEqual([
      'boss_agent_data_analyze', 'boss_agent_data_query', 'boss_agent_data_capabilities',
      'boss_agent_butler_connection_draft', 'boss_agent_butler_employee_draft',
      'boss_agent_butler_binding_draft', 'boss_agent_butler_data_scope_draft', 'boss_agent_butler_data_scope_publish',
      'boss_agent_butler_data_scope_revoke', 'boss_agent_butler_status', 'boss_agent_butler_task_assign',
      'boss_agent_integration_propose_connection', 'boss_agent_integration_test_connection',
      'boss_agent_integration_discover_schema', 'boss_agent_integration_propose_mapping',
      'boss_agent_integration_checkup',
    ])
    // A resume can collect a stale catalog before the waterfall runs; the
    // assemble listener must replace it with the registry view for this agent.
    const assembly = {
      tools: ['stale-catalog'] as unknown,
      sections: [{ name: 'boss-agent:employee-projection', text: 'stale-projection' }] as Array<{ name: string; text: string }>,
    }
    await listeners.get('system-prompt/assemble')!(assembly, { agent }, async () => assembly)
    expect((assembly.tools as Array<{ name: string }>).map(schema => schema.name)).toEqual([
      'boss_agent_butler_binding_draft', 'boss_agent_butler_connection_draft',
      'boss_agent_butler_data_scope_draft', 'boss_agent_butler_data_scope_publish', 'boss_agent_butler_data_scope_revoke',
      'boss_agent_butler_employee_draft', 'boss_agent_butler_status', 'boss_agent_butler_task_assign',
      'boss_agent_data_analyze', 'boss_agent_data_capabilities', 'boss_agent_data_query',
      'boss_agent_integration_checkup', 'boss_agent_integration_discover_schema',
      'boss_agent_integration_propose_connection', 'boss_agent_integration_propose_mapping',
      'boss_agent_integration_test_connection',
    ])
    const projectionText = employeeProjection?.() ?? ''
    expect(projectionText).toContain('boss_agent_butler_status')
    expect(projectionText).toContain('authoritative')
    expect(projectionText).toContain('never inspect source code')
    expect(projectionText).toContain('four model tools in order: boss_agent_integration_propose_connection')
    expect(projectionText).toContain('secret goes ONLY in the secret field')
    expect(projectionText).toContain('boss_agent_butler_task_assign')
  })

  it('assembles knowledge tools for a butler granted knowledge scopes, and hides them without scopes', async () => {
    process.env.BOSS_AGENT_OWNER_TOOL_BRIDGE_URL = 'http://127.0.0.1:8789'
    process.env.BOSS_AGENT_OWNER_TOOL_BRIDGE_TOKEN = 'synthetic-host-runtime-token-abcdefghijklmnopqrstuvwxyz-1234567890'
    let knowledgeScopes: string[] = ['knowledge.search', 'knowledge.read', 'knowledge.ingest', 'knowledge.retry']
    const requests: Array<{ url: string; body: Record<string, unknown> }> = []
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body)) as Record<string, unknown>
      requests.push({ url, body })
      const value = url.endsWith('/projection')
        ? {
          mapped: true, employeeDefinitionId: 'ai-butler', employeeDefinitionVersion: 1,
          runtimeGeneration: 'generation-1',
          snapshot: {
            persona: 'Butler', skills: [],
            tools: ['butler.status', 'connection.query', 'data.analyze',
              'knowledge.search', 'knowledge.read', 'knowledge.ingest', 'knowledge.retry'],
            scopes: ['butler.status', ...knowledgeScopes],
          },
        }
        : { hits: [], totalHits: 0, vectorDegraded: true }
      return new Response(JSON.stringify({ result: { ok: true, value } }), {
        status: 200, headers: { 'content-type': 'application/json' },
      })
    }))
    const listeners = new Map<string, (...args: any[]) => any>()
    const tools: Record<string, any> = {}
    const agent: any = {
      session: { id: 'native-kb-session' },
      ctx: {
        tools: { register: (definition: any) => {
          tools[definition.name] = definition
          return () => { delete tools[definition.name] }
        } },
        get: (name: string) => name === 'systemPrompt' ? { section: () => () => {} } : name === 'tools' ? {
          schemas: (scope: unknown) => scope === agent
            ? Object.keys(tools).map(toolName => ({ name: toolName }))
            : [],
        } : undefined,
        on: (name: string, listener: (...args: any[]) => any) => {
          listeners.set(name, listener)
          return () => {}
        },
      },
    }
    const ctx: any = {
      agents: { list: () => [agent] },
      on: (name: string, listener: (...args: any[]) => any) => { listeners.set(name, listener) },
      effect: () => {},
    }
    applyHostRuntime(ctx)
    await listeners.get('agent/created')!({ agent })
    // 双面门：tools（装配面）+ scopes（权限面）齐备才注册
    expect(Object.keys(tools).sort()).toEqual(expect.arrayContaining([
      'boss_agent_search_knowledge', 'boss_agent_get_document', 'boss_agent_ingest_document', 'boss_agent_retry_knowledge_job',
    ]))
    // scopes 撤掉 knowledge.read → boss_agent_get_document 消失（其余保留）
    knowledgeScopes = ['knowledge.search', 'knowledge.ingest', 'knowledge.retry']
    const assembly = { tools: [] as unknown, sections: [] as Array<{ name: string; text: string }> }
    await listeners.get('system-prompt/assemble')!(assembly, { agent }, async () => assembly)
    expect(Object.keys(tools)).not.toContain('boss_agent_get_document')
    expect(Object.keys(tools)).toContain('boss_agent_search_knowledge')
    expect(Object.keys(tools)).not.toContain('knowledge.read')
    // 工具执行 → bridgeRequest 到新端点，身份只带 sessionId（无身份输入面）
    await listeners.get('session/event')!({ id: 'native-kb-session' }, {
      type: 'tool/call', data: { turn: 1, step: 1, callId: 'kb-1', name: 'boss_agent_search_knowledge', arguments: '{"query":"采购","limit":3}' },
    })
    await expect(tools.boss_agent_search_knowledge.execute(
      { query: '采购', limit: 3 },
      { agent, callId: 'kb-1', rootCallId: 'kb-1', signal: new AbortController().signal },
    )).resolves.toMatchObject({ ok: true, facts: { value: { hits: [], totalHits: 0, vectorDegraded: true } } })
    // W5.4：presentationMeta 把 hits 里的引用证据抽进 meta 通道（模型读
    // render 文本不受影响；meta 只持久化到 tool/result 供 UI 桥重放卡片）。
    const metaOf = (toolOutput: unknown, value: unknown): unknown => {
      const output = toolOutput as { output?: { presentationMeta?: (args: unknown, v: unknown) => unknown } }
      return output.output?.presentationMeta?.({}, value)
    }
    expect(metaOf(tools.boss_agent_search_knowledge, {
      hits: [{
        citationRef: 'doc-1#v2:chunk-9', title: '采购制度', version: 2,
        sectionPath: '第三章', page: 5, snippet: '采购需三级审批', channel: 'rrf', score: 0.9,
      }, { citationRef: 'not-a-ref', title: '坏引用' }, { title: '无 citationRef' }],
      totalHits: 3, vectorDegraded: true,
    })).toEqual({
      kind: 'knowledge-search',
      citations: [{ citationRef: 'doc-1#v2:chunk-9', title: '采购制度', version: 2, sectionPath: '第三章', page: 5, snippet: '采购需三级审批', channel: 'rrf' }],
      vectorDegraded: true,
    })
    // 非 hits 形状（执行失败等）→ 空引用卡兜底，不抛错
    expect(metaOf(tools.boss_agent_search_knowledge, null)).toEqual({ kind: 'knowledge-search', citations: [] })
    expect(requests.at(-1)).toEqual({
      url: 'http://127.0.0.1:8789/internal/boss-agent/runtime/knowledge-search',
      body: { sessionId: 'native-kb-session', turn: 1, callId: 'kb-1', rootCallId: 'kb-1', query: '采购', limit: 3 },
    })
    // 知识纪律段进 projection 文案（citationRef 引用 + 未命中如实说明）
    const projectionListener = listeners.get('system-prompt/assemble')!
    const sectioned = {
      tools: [] as unknown,
      sections: [{ name: 'boss-agent:employee-projection', text: 'stale' }] as Array<{ name: string; text: string }>,
    }
    await projectionListener!(sectioned, { agent }, async () => sectioned)
    const kbText = sectioned.sections.find(s => s.name === 'boss-agent:employee-projection')?.text ?? ''
    expect(kbText).toContain('boss_agent_search_knowledge')
    expect(kbText).toContain('citationRef')
  })

  it('registers boss_agent_task_report for an expert via scopes, not tools (A2-T1 gate)', async () => {
    process.env.BOSS_AGENT_OWNER_TOOL_BRIDGE_URL = 'http://127.0.0.1:8789'
    process.env.BOSS_AGENT_OWNER_TOOL_BRIDGE_TOKEN = 'synthetic-host-runtime-token-abcdefghijklmnopqrstuvwxyz-1234567890'
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      result: { ok: true, value: {
        mapped: true, employeeDefinitionId: 'finance-expert', employeeDefinitionVersion: 1,
        runtimeGeneration: 'generation-1',
        snapshot: {
          persona: 'Finance',
          skills: ['analysis'],
          // readOnlyTools keeps expert tools on the read-only whitelist;
          // task.report can only ever live on scopes.
          tools: ['connection.query', 'data.analyze'],
          scopes: ['metrics:read', 'task.report'],
        },
      } },
    }), { status: 200, headers: { 'content-type': 'application/json' } })))
    const listeners = new Map<string, (...args: any[]) => any>()
    const tools: Record<string, any> = {}
    const agent: any = {
      session: { id: 'native-expert-session' },
      ctx: {
        tools: { register: (definition: any) => {
          tools[definition.name] = definition
          return () => { delete tools[definition.name] }
        } },
        get: (name: string) => name === 'systemPrompt' ? { section: () => () => {} } : name === 'tools' ? {
          schemas: (scope: unknown) => scope === agent
            ? Object.keys(tools).map(toolName => ({ name: toolName }))
            : [],
        } : undefined,
        on: (name: string, listener: (...args: any[]) => any) => {
          listeners.set(name, listener)
          return () => {}
        },
      },
    }
    const ctx: any = {
      agents: { list: () => [agent] },
      on: (name: string, listener: (...args: any[]) => any) => { listeners.set(name, listener) },
      effect: () => {},
    }
    applyHostRuntime(ctx)
    await listeners.get('agent/created')!({ agent })
    // The expert sees data-analyze (tools) plus task-report (scopes); the
    // butler-only configuration tools and the butler task tool stay hidden.
    expect(Object.keys(tools)).toEqual(['boss_agent_data_analyze', 'boss_agent_data_query', 'boss_agent_data_capabilities', 'boss_agent_task_report'])
  })

  /**
   * 智能助手工具面回归（2026-11-23 Boss Agent v3 事故）。
   *
   * 员工保存接口把 tools 锁在只读白名单（validation.readOnlyTools），Owner 在
   * 员工页勾选并发布的是「数据范围」= scopes。智能助手能力因此必须读 scopes：读
   * tools 的话，任何一次页面保存都会静默摘掉接入六工具（v3 即此路径丢失）。
   */
  const butlerSurface = async (scopes: readonly string[], employeeDefinitionId = 'ai-butler'): Promise<{
    toolNames: string[]
    projectionText: string
  }> => {
    process.env.BOSS_AGENT_OWNER_TOOL_BRIDGE_URL = 'http://127.0.0.1:8789'
    process.env.BOSS_AGENT_OWNER_TOOL_BRIDGE_TOKEN = 'synthetic-host-runtime-token-abcdefghijklmnopqrstuvwxyz-1234567890'
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (String(url).endsWith('/projection')) return new Response(JSON.stringify({
        result: { ok: true, value: {
          mapped: true, employeeDefinitionId, employeeDefinitionVersion: 3,
          runtimeGeneration: 'generation-1',
          snapshot: {
            persona: 'Boss',
            skills: ['analysis'],
            // 与线上 v3 一致：tools 只剩只读两件，权限全在 scopes。
            tools: ['connection.query', 'data.analyze'],
            scopes,
          },
        } },
      }), { status: 200, headers: { 'content-type': 'application/json' } })
      return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })
    }))
    const listeners = new Map<string, (...args: any[]) => any>()
    const tools: Record<string, any> = {}
    const sections: Array<{ text: (...args: any[]) => string }> = []
    const agent: any = {
      session: { id: 'native-butler-session' },
      ctx: {
        tools: { register: (definition: any) => {
          tools[definition.name] = definition
          return () => { delete tools[definition.name] }
        } },
        get: (name: string) => name === 'systemPrompt' ? {
          section: (definition: { text: (...args: any[]) => string }) => {
            sections.push(definition)
            return () => {}
          },
        } : name === 'tools' ? {
          schemas: (scope: unknown) => scope === agent
            ? Object.keys(tools).map(toolName => ({ name: toolName }))
            : [],
        } : undefined,
        on: (name: string, listener: (...args: any[]) => any) => {
          listeners.set(name, listener)
          return () => {}
        },
      },
    }
    const ctx: any = {
      agents: { list: () => [agent] },
      on: (name: string, listener: (...args: any[]) => any) => { listeners.set(name, listener) },
      effect: () => {},
    }
    applyHostRuntime(ctx)
    await listeners.get('agent/created')!({ agent })
    const assembly = {
      tools: [] as unknown,
      sections: [{ name: 'boss-agent:employee-projection', text: 'stale' }] as Array<{ name: string; text: string }>,
    }
    await listeners.get('system-prompt/assemble')!(assembly, { agent }, async () => assembly)
    return {
      toolNames: Object.keys(tools),
      projectionText: sections.map(definition => definition.text()).find(text => text.includes('You are Boss Agent employee')) ?? '',
    }
  }

  it('butler capability gates read scopes: v3 shape (read-only tools) sees the four model integration tools', async () => {
    // 逐字取自线上 v3 投影的 scopes。
    const { toolNames: surface } = await butlerSurface([
      'butler.connection.bind', 'butler.connection.draft', 'butler.employee.draft',
      'butler.status', 'butler.task.dispatch', 'knowledge.read', 'knowledge.search',
    ])
    expect(surface).toEqual([
      'boss_agent_data_analyze', 'boss_agent_data_query', 'boss_agent_data_capabilities',
      'boss_agent_butler_connection_draft',
      'boss_agent_butler_employee_draft',
      'boss_agent_butler_binding_draft',
      'boss_agent_butler_data_scope_draft',
      'boss_agent_butler_data_scope_publish',
      'boss_agent_butler_data_scope_revoke',
      'boss_agent_butler_status',
      'boss_agent_butler_task_assign',
      'boss_agent_integration_propose_connection',
      'boss_agent_integration_test_connection',
      'boss_agent_integration_discover_schema',
      'boss_agent_integration_propose_mapping',
      'boss_agent_integration_checkup',
      'boss_agent_search_knowledge',
      'boss_agent_get_document',
    ])
  })

  it('butler capability gates fail closed when the scope is absent', async () => {
    const { toolNames: surface } = await butlerSurface(['butler.task.dispatch'])
    expect(surface).toEqual(['boss_agent_data_analyze', 'boss_agent_data_query', 'boss_agent_data_capabilities', 'boss_agent_butler_task_assign'])
  })

  it('butler prompt requires concrete recommended options when asking for the system name', async () => {
    const scopes = [
      'butler.connection.bind', 'butler.connection.draft', 'butler.employee.draft',
      'butler.status', 'butler.task.dispatch', 'knowledge.read', 'knowledge.search',
    ]
    const butler = await butlerSurface(scopes)
    expect(butler.projectionText).toContain('ask_user_question discipline')
    expect(butler.projectionText).toContain('retail-mysql (Recommended)')
    expect(butler.projectionText).toContain('Never send a name question with an empty options array')
    expect(butler.projectionText).toContain('NEVER ask whether the Owner has approved')
    expect(butler.projectionText).toContain('never call publish_ontology/publish_capabilities')

    const expert = await butlerSurface(scopes, 'finance-expert')
    expect(expert.projectionText).not.toContain('ask_user_question discipline')
  })
})

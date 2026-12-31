// 工具可用性纠偏（2026-11-24 现场回归）：Boss Agent 在接入流程里照着更早的
// 对话历史拒绝「discover_schema 不在我的清单里」，而请求里 14 个工具全在。
// 这里锁三件事：真实拒绝话术能被识别、正常负向结论不被误判、同一轮只纠偏一次。
import { describe, expect, it, vi } from 'vitest'
import {
  applyToolAvailabilityGuard, claimedMissingTools, toolAvailabilitySteer,
} from '../../plugins/boss-agent-web-ui/src/tool-availability-guard.js'

const BUTLER_TOOLS = [
  'boss_agent_data_analyze', 'boss_agent_butler_connection_draft', 'boss_agent_butler_employee_draft',
  'boss_agent_butler_binding_draft', 'boss_agent_butler_status', 'boss_agent_butler_task_assign',
  'boss_agent_integration_propose_connection', 'boss_agent_integration_test_connection',
  'boss_agent_integration_discover_schema', 'boss_agent_integration_propose_mapping',
  'boss_agent_integration_publish_ontology', 'boss_agent_integration_publish_capabilities',
  'boss_agent_search_knowledge', 'boss_agent_get_document',
]

describe('tool availability guard', () => {
  it('detects the real refusal wordings from the 2026-11-24 session log', () => {
    // 21:18 实测原文（简称形式）。
    expect(claimedMissingTools(
      '**不能执行 `discover_schema` 和 `propose_mapping`，这两个工具也不在本会话的可用工具清单里。**',
      BUTLER_TOOLS,
    )).toEqual(['boss_agent_integration_discover_schema', 'boss_agent_integration_propose_mapping'])
    // 16:40 实测原文（全名清单 + 「只有四个」收窄）。
    expect(claimedMissingTools(
      '我需要用到 `propose_connection`、`test_connection`、`discover_schema`、`propose_mapping`、`publish_ontology`、`publish_capabilities` 这些工具，但本会话的可用工具只有 `boss_agent_data_analyze`、`boss_agent_butler_task_assign`。',
      BUTLER_TOOLS,
    )).toEqual([
      'boss_agent_integration_propose_connection', 'boss_agent_integration_test_connection',
      'boss_agent_integration_discover_schema', 'boss_agent_integration_propose_mapping',
      'boss_agent_integration_publish_ontology', 'boss_agent_integration_publish_capabilities',
    ])
  })

  it('detects false denial of knowledge tools, including short aliases', () => {
    const answer = `我没有检索企业知识，是因为本会话没有可用的企业知识检索工具——不是文档不存在，也不是我判断"不需要检索"。当前请求中我的 Boss Agent 工具清单是固定的一组数据查询、智能助手配置和接入体检工具，里面不包含 boss_agent_search_knowledge / boss_agent_get_document 等知识工具，并且本请求没有启用任何插件。`
    expect(claimedMissingTools(answer, BUTLER_TOOLS)).toEqual(['boss_agent_search_knowledge', 'boss_agent_get_document'])
    expect(claimedMissingTools('search_knowledge 不在本会话的工具清单里。', BUTLER_TOOLS)).toEqual(['boss_agent_search_knowledge'])
  })

  it('never fires on honest negative answers or on tools that are actually absent', () => {
    // 知识库未命中是正常负向结论，不是工具可用性问题。
    expect(claimedMissingTools('知识库检索已完成：**无相关记录**，没有这套环境的既有接入登记。', BUTLER_TOOLS)).toEqual([])
    // 工具确实没注册时，模型的说明是对的——不能纠偏。
    expect(claimedMissingTools('我只有 boss_agent_search_knowledge，discover_schema 不在工具清单里。', ['boss_agent_search_knowledge'])).toEqual([])
    // 15:57 实测原文：当时投影缺 butler.status，只注册了 4 个 Boss Agent 工具，
    // 模型说接入六工具不在清单里是对的——这正是要靠刷新投影解决，而不是纠偏。
    expect(claimedMissingTools(
      '这轮我能调用的 Boss Agent 工具只有四个：boss_agent_data_analyze、boss_agent_butler_task_assign、boss_agent_search_knowledge、boss_agent_get_document。\n而接入一个数据源必须走的那套工具，一个都不在清单里：boss_agent_integration_propose_connection、boss_agent_integration_discover_schema。',
      ['boss_agent_data_analyze', 'boss_agent_butler_task_assign', 'boss_agent_search_knowledge', 'boss_agent_get_document'],
    )).toEqual([])
    expect(claimedMissingTools('', BUTLER_TOOLS)).toEqual([])
    // 正常调用说明（无否定断言）不纠偏。
    expect(claimedMissingTools('我先调用 boss_agent_integration_discover_schema 读取表结构。', BUTLER_TOOLS)).toEqual([])
  })

  it('does not treat intentionally hidden publication tools as a reason to skip correction', () => {
    const modelTools = BUTLER_TOOLS.filter(name =>
      name !== 'boss_agent_integration_publish_ontology' && name !== 'boss_agent_integration_publish_capabilities')
    expect(claimedMissingTools(
      'discover_schema 和 publish_ontology 都不在工具清单里，所以无法继续。',
      modelTools,
    )).toEqual(['boss_agent_integration_discover_schema'])
    const text = toolAvailabilitySteer(modelTools, ['boss_agent_integration_discover_schema'])
    expect(text).toContain('故意不提供给模型')
    expect(text).toContain('不要索要 confirmationHash')
  })

  it('steers once per turn with the authoritative list when the answer denies a registered tool', () => {
    const listeners = new Map<string, (payload: any, event?: any) => unknown>()
    const ctx = {
      on(event: string, listener: (payload: any, event?: any) => unknown) {
        listeners.set(event, listener)
        return () => undefined
      },
    }
    applyToolAvailabilityGuard(ctx as never, { availableFor: () => BUTLER_TOOLS })
    const steer = vi.fn()
    const agent = { session: { id: 'session-1' }, steer }
    listeners.get('session/event')!({ id: 'session-1' }, {
      type: 'assistant/message',
      data: {
        turn: 4,
        message: { content: [{ type: 'text', text: 'discover_schema 不在本会话的可用工具清单里。' }] },
      },
    })
    listeners.get('agent/turn-stopping')!({ agent, turn: 4 })
    expect(steer).toHaveBeenCalledTimes(1)
    const message = steer.mock.calls[0]![0] as { content: Array<{ text: string }> }
    expect(message.content[0]!.text).toContain('boss_agent_integration_discover_schema')
    expect(message.content[0]!.text).toContain('不需要 Owner 换会话')
    // 同轮再触发不重复 steer（避免和模型打转）。
    listeners.get('agent/turn-stopping')!({ agent, turn: 4 })
    expect(steer).toHaveBeenCalledTimes(1)
    // 新一轮、同一句话 → 允许再纠偏一次。
    listeners.get('session/event')!({ id: 'session-1' }, {
      type: 'assistant/message',
      data: { turn: 5, message: { content: [{ type: 'text', text: 'discover_schema 不在清单里。' }] } },
    })
    listeners.get('agent/turn-stopping')!({ agent, turn: 5 })
    expect(steer).toHaveBeenCalledTimes(2)
  })

  it('renders the steer text with the full list and the disputed tools', () => {
    const text = toolAvailabilitySteer(BUTLER_TOOLS, ['boss_agent_integration_discover_schema'])
    expect(text).toContain('boss_agent_integration_discover_schema')
    expect(text).toContain('boss_agent_integration_publish_capabilities')
    expect(text).toContain('系统纠偏')
    // 不点名「先调哪一个」：流程进度守卫不知道，点名会把已启用连接推回去造重复草案。
    expect(text).not.toContain('请立即调用 boss_agent_integration')
  })
})
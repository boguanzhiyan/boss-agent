import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { createOwnerApi } from '@boss-agent/owner-ui'
import { employeeVersionDrift, prepareEmployeeSession } from '../../plugins/boss-agent-web-ui/src/client/OwnerProductPanels.js'
import type { OwnerApi } from '../../plugins/boss-agent-web-ui/src/client/api.js'
import type { OwnerEmployee } from '../../plugins/boss-agent-web-ui/src/client/product-types.js'

const pluginRoot = fileURLToPath(new URL('../../plugins/boss-agent-web-ui/', import.meta.url))

describe('Owner native UI plugin', () => {
  it('sends CSRF on the independent Owner API channel and never persists secrets', async () => {
    let request: { url: string; init?: RequestInit } | undefined
    const api = createOwnerApi(async (url, init) => {
      request = { url: String(url), init }
      return new Response(JSON.stringify({ result: { ok: true, value: { connectionId: 'erp' } } }), {
        status: 200, headers: { 'content-type': 'application/json' },
      })
    }, () => 'boss-agent-csrf=csrf-value')
    await expect(api.request('connection/create', {
      connectionId: 'erp', type: 'http', config: { url: 'https://example.test' },
      secret: 'synthetic-secret', idempotencyKey: 'create-erp',
    })).resolves.toEqual({ connectionId: 'erp' })
    expect(request!.url).toBe('/api/boss-agent/owner/connection/create')
    expect(request!.init?.credentials).toBe('same-origin')
    expect(request!.init?.headers).toMatchObject({ 'x-boss-agent-csrf': 'csrf-value' })
    expect(JSON.stringify(request!.init?.body)).toContain('synthetic-secret')
    await expect(api.request('../credential/get')).rejects.toThrow('owner-rpc-not-allowed')
  })

  it('opens the authoritative default butler instead of an employee-workspace session', async () => {
    const calls: string[] = []
    const api: OwnerApi = {
      request: async <T>(method: string): Promise<T> => {
        calls.push(method)
        if (method !== 'butler/session') throw new Error(`unexpected-${method}`)
        return {
          sessionId: 'native-butler', employeeSessionId: 'employee-butler',
          employeeDefinitionId: 'ai-butler', employeeDefinitionVersion: 2, workspaceId: 'workspace-owner',
        } as T
      },
    }
    const butler: OwnerEmployee = {
      employeeId: 'ai-butler', version: 2, name: 'Default Butler', persona: '', status: 'published',
      skills: [], tools: [], scopes: [], connectionIds: [],
    }
    await expect(prepareEmployeeSession(api, butler)).resolves.toMatchObject({
      sessionId: 'native-butler', workspaceId: 'workspace-owner',
    })
    expect(calls).toEqual(['butler/session'])
  })

  it('reuses an existing expert session by default and creates a fresh one for the sidebar plus button', async () => {
    const calls: Array<{ method: string; args?: unknown }> = []
    const api: OwnerApi = {
      request: async <T>(method: string, args?: Record<string, unknown>): Promise<T> => {
        calls.push({ method, args })
        if (method === 'employee/project') return undefined as T
        if (method === 'session/list') return [{
          employeeSessionId: 'old-session', sessionId: 'old-native',
          employeeDefinitionId: 'finance-expert', employeeDefinitionVersion: 9, workspaceId: 'workspace-1',
        }] as T
        if (method === 'session/reconcile' || method === 'session/create') {
          return { employeeSessionId: 'new-session', sessionId: 'new-native' } as T
        }
        throw new Error(`unexpected-${method}`)
      },
    }
    const expert: OwnerEmployee = {
      employeeId: 'finance-expert', version: 9, name: '财务专家', persona: '', status: 'published',
      skills: [], tools: [], scopes: [], connectionIds: [],
    }
    await expect(prepareEmployeeSession(api, expert)).resolves.toMatchObject({ employeeSessionId: 'new-session' })
    expect(calls.map(call => call.method)).toEqual(['employee/project', 'session/list', 'session/reconcile'])
    calls.length = 0
    await expect(prepareEmployeeSession(api, expert, { fresh: true })).resolves.toMatchObject({ employeeSessionId: 'new-session' })
    expect(calls.map(call => call.method)).toEqual(['employee/project', 'session/create'])
    expect(calls[1]?.args).toEqual({
      employeeDefinitionId: 'finance-expert', employeeDefinitionVersion: 9, reuseBlank: true,
    })
  })

  it('upgrades a stale session in place and reports version drift from published employees', async () => {
    const calls: Array<{ method: string; args?: unknown }> = []
    const api: OwnerApi = {
      request: async <T>(method: string, args?: Record<string, unknown>): Promise<T> => {
        calls.push({ method, args })
        if (method === 'session/upgrade') {
          return {
            employeeSessionId: 'same-session', sessionId: 'new-native',
            employeeDefinitionVersion: 9,
          } as T
        }
        throw new Error(`unexpected-${method}`)
      },
    }
    await expect(prepareEmployeeSession(api, {} as OwnerEmployee, { sessionId: 'same-session' }))
      .resolves.toMatchObject({ employeeSessionId: 'same-session', employeeDefinitionVersion: 9 })
    expect(calls).toEqual([{ method: 'session/upgrade', args: { employeeSessionId: 'same-session' } }])
    expect(employeeVersionDrift(
      { employeeDefinitionId: 'finance-expert', employeeDefinitionVersion: 8 },
      [{ employeeId: 'finance-expert', version: 9, status: 'published' }],
    )).toBe(true)
    expect(employeeVersionDrift(
      { employeeDefinitionId: 'ai-butler', employeeDefinitionVersion: 3 },
      [{ employeeId: 'ai-butler', version: 4, status: 'published' }],
    )).toBe(false)
  })

  it('TEST-SKM-020 reselects the owner panel after a native session reveal', async () => {
    const { reselectPanelAfterSessionReveal } = await import('../../plugins/boss-agent-web-ui/src/client/index.js')
    const selected: Array<string | null> = []
    const layout = { selectPanel: (panel: string | null) => selected.push(panel) }
    reselectPanelAfterSessionReveal(layout, 'owner-skills')
    reselectPanelAfterSessionReveal(layout, null)
    expect(selected).toEqual(['owner-skills'])
  })

  it('builds a native ModuleLoader settings section without HTML injection or secret persistence', () => {
    const bundle = readFileSync(`${pluginRoot}lib/client.js`, 'utf8')
    expect(bundle).toMatch(/window\.__ModuleLoader__\.load\(\{\s*id:\s*["']@boss-agent\/owner-ui["']/u)
    expect(bundle).toContain('settings.section')
    expect(bundle).toContain('Owner 工作台')
    expect(bundle).toContain('analysis/execute')
    expect(bundle).toContain('employee/update')
    expect(bundle).toContain('connection/rotate')
    expect(bundle).toContain('connection/revoke')
    expect(bundle).toContain('编辑并创建新版本')
    expect(bundle).toContain('provenance')
    expect(bundle).toContain('authorization/grant')
    expect(bundle).toContain('employeeSessionId')
    expect(bundle).toContain('uiWorkspace.openSession')
    expect(bundle).toContain('selectedOwnerPanel')
    expect(bundle).toContain('reselectPanelAfterSessionReveal')
    expect(bundle).toContain('打开原生会话')
    expect(bundle).toContain('查询与分析')
    expect(bundle).toContain('测试通过')
    expect(bundle).toContain('服务更新状态')
    expect(bundle).toContain('服务已更新')
    expect(bundle).not.toContain('对齐专家会话')
    expect(bundle).not.toContain('待重新打开会话')
    expect(bundle).not.toContain('专家会话已对齐当前服务')
    expect(bundle).toContain('data-onboarding-status')
    expect(bundle).toContain('name: "skills"')
    expect(bundle).toContain('name: "tools"')
    expect(bundle).not.toContain('localStorage.setItem')
    expect(bundle).not.toContain('localStorage.removeItem')
    expect(bundle).not.toMatch(/sessionStorage|localStorage/u)
    expect(bundle).not.toMatch(/boss-agent-owner-butler-session|boss-agent-owner-butler-boot/u)
    expect(bundle).not.toMatch(/(?:setItem|getItem|removeItem)\(["']boss-agent-owner-/u)
    expect(bundle).not.toMatch(/(?:setItem|getItem|removeItem)\(["'](?:boss-agent-session|boss-agent-owner-handoff)/u)
    expect(bundle).not.toContain('boss-agent-owner-handoff=')
    expect(bundle).not.toContain('butlerBootScript')
    expect(bundle).not.toContain('window.fetch = async')
    expect(bundle).not.toContain('innerHTML')
    expect(bundle).not.toContain('MutationObserver')
    expect(bundle).not.toContain('synthetic-secret')
    expect(bundle).toContain('ctx.slots.inject')
    expect(bundle).toContain('ctx.slots.register')
    expect(bundle).toContain('provideRoot')
    expect(bundle).toContain('onEntryError')
    expect(bundle).toContain('usePanelInfo')
    expect(bundle).toContain('watchOwnerConnection')
    expect(bundle).toContain('setOwnerSurfaceState')
    expect(bundle).toContain('clearOwnerStatus')
    expect(bundle).toContain('setOwnerError')
    expect(bundle).toContain('data-boss-agent-owner-status')
    // b2d5d40 按用户提示语风格裁决重写了 boot 失败横幅文案（直白热情、说清问题和办法），
    // 断言随新文案；保留语义锚「暂时不能提交新的业务操作」。
    expect(bundle).toContain('暂时不能提交新的业务操作')
    expect(bundle).toContain('ctx.inject(["connection"]')
    expect(bundle).toContain('modules?.entries.state')
    const manifest = JSON.parse(readFileSync(`${pluginRoot}package.json`, 'utf8')) as {
      dsh: { client: { platform: string; inject: string[] } }
    }
    expect(manifest.dsh.client.platform).toBe('web')
    expect(manifest.dsh.client.inject).toContain('@deepseek-ai/dsh-client-ui-settings')
    expect(manifest.dsh.client.inject).toContain('@deepseek-ai/dsh-client-ui-workspace')
    expect(manifest.dsh.client.inject).toContain('@deepseek-ai/dsh-api-session-controller')
  })


  it('emits the product UI bundle with two nav entries, butler branding and Boss Agent owner panels', () => {
    const bundle = readFileSync(`${pluginRoot}lib/client.js`, 'utf8')
    // Product surface: two navigation entries, card pages and approval overlay.
    expect(bundle).toContain('AI 员工')
    expect(bundle).toContain('企业系统')
    expect(bundle).toContain('待我确认')
    expect(bundle).toContain('Boss Agent 产品导航')
    expect(bundle).toContain('owner-experts')
    expect(bundle).toContain('owner-systems')
    expect(bundle).toContain('boss-agent-owner-approval')
    expect(bundle).toContain('boss-agent-owner-nav')
    // Boss Agent 正名（三轮）：bundle 不再携带「AI 贴身智能助手」字样。
    expect(bundle).not.toContain('AI 贴身智能助手')
    expect(bundle).toContain('Boss Agent · 主用户助理')
    // 默认入口徽标已随 4cbafd9 删除（人类裁决 2026-11-20）：断言不存在而非存在。
    expect(bundle).not.toContain('Boss Agent · 默认入口')
    expect(bundle).toContain('boss-agent-owner-product-presentation')
    // 2026-11-22 主用户裁决：不设"已冻结/待恢复"状态标签——bundle 不再携带该字样。
    expect(bundle).not.toContain('generation_fenced')
    expect(bundle).not.toContain('已冻结')
    expect(bundle).not.toContain('待恢复')
    expect(bundle).toContain('这里只展示可管理的业务专家')
    // 2026-11-25 主用户裁决：企业系统接入只走 Boss Agent 对话，bundle 不再带手动配置入口。
    expect(bundle).not.toContain('手动配置')
    expect(bundle).not.toContain('打开原有管理表单')
    expect(bundle).not.toContain('requestSettingsOpen')
    // 角色保存必须补齐 analysis 技能，并明确旧会话需要重新打开。
    expect(bundle).toContain(`employee.skills.includes("analysis")`)
    expect(bundle).toContain('旧会话仍使用 v')
    expect(bundle).toContain('EmployeeSession：')
    expect(bundle).toContain('返回 Boss Agent')
    expect(bundle).not.toContain('label: "AI 贴身智能助手"')
    expect(bundle).not.toContain('返回 AI 助手')
    expect(bundle).not.toContain('AI 助手对话')
    expect(bundle).not.toContain('setOwnerSurfaceRole')
    expect(bundle).not.toContain('boss-agent-owner-role-change')
    expect(bundle).not.toContain('dsh.sessions.current')
    // ✦ 是 W5.1 成员管理里「已知 AI 专家」的合法展示符号（1c01276 起进 bundle）；
    // 本行原本断言历史预览徽标符号不存在，改为只禁 _previewBadge 相关的 DOM 标记。
    expect(bundle).not.toContain('_previewBadge')
    expect(bundle).not.toContain('data-boss-agent-owner-hero-role')
    expect(bundle).not.toContain('data-boss-agent-owner-hero-sub')
    expect(bundle).not.toContain('window.fetch = async')
    expect(bundle).not.toContain('observer.observe(document.body, { childList: true, subtree: true, characterData: true')
    expect(bundle).not.toContain("label: 'AI 助手'")
    expect(bundle).not.toContain("label: '系统设置'")
    expect(bundle).toContain('data-boss-agent-owner-hero')
    expect(bundle).toContain('data-degraded')
    expect(bundle).toContain('role: degraded ? "alert" : "status"')
    // Owner governance rules are visible and unchanged by the redesign.
    expect(bundle).toContain('draft-only')
    expect(bundle).toContain('只有 Owner 能批准')
    // New overlay/nav buttons must NOT use aria-haspopup="dialog" (smoke guard).
    expect(bundle).not.toContain('aria-haspopup="dialog"')
    // 企业系统接入已去掉手动配置入口，也不靠 DOM 选择器模拟点击外部按钮。
    expect(bundle).not.toContain("querySelector('button[aria-haspopup=\"dialog\"]')")
    // 数据授权入口：角色绑定 + 专家卡单次查询授权必须同时可见。
    expect(bundle).toContain('启用数据：')
    expect(bundle).toContain('勾选即自动获得该系统的只读数据范围')
    expect(bundle).toContain('authorization/grant')
    expect(bundle).toContain('knowledge.search')
    expect(bundle).toContain('knowledge.read')
    // 连接卡片展示 AI 数据说明；测试连接必须给出进行中与明确的成功反馈。
    expect(bundle).toContain('AI 数据说明')
    // 卡片说明控制在 100 字以内：历史长文本也按同一上限展示。
    expect(bundle).toContain('ownerSummaryDisplayText')
    expect(bundle).toContain('connection/summary')
    expect(bundle).toContain('连接正常，只读访问通道可用。')
    expect(bundle).toContain('正在检查连接与只读访问通道…')
    expect(bundle).toContain('data-test-connection-result')
  })

  it('offers independent data scopes only; connection scopes derive from selected systems at save time', async () => {
    const { ownerDataScopeOptions, ownerScopesForRole } = await import(
      '../../plugins/boss-agent-web-ui/src/client/product-types.js'
    )
    const scopes = ['analysis', 'retail-mysql:read', 'butler.status', 'metrics:read', 'knowledge.search']
    // 连接派生 scope 和 metrics:read 都不进独立候选项；只保留独立能力维度。
    expect(ownerDataScopeOptions(scopes)).toEqual([
      'analysis', 'butler.status', 'knowledge.search',
    ])
    // 勾选关联系统自动派生只读 scope；取消的系统与历史脏数据 metrics:read 均不保留。
    expect(ownerScopesForRole(
      ['analysis'], ['retail-mysql'], scopes, ['retail-mysql', 'erp', 'boss-agent-erp-pg'],
    )).toEqual(['analysis', 'retail-mysql:read'])
    // 老员工已有的未知历史连接 scope 保留，避免保存时悄悄撤权。
    expect(ownerScopesForRole(
      [], ['erp'], ['legacy-source:read', 'erp:read'], ['erp'],
    )).toEqual(['erp:read', 'legacy-source:read'])
  })

  it('opens the settings modal through the internal signal and never simulates an external DOM click', async () => {
    const { settingsOpenCount, requestSettingsOpen, subscribeSettingsOpen } = await import(
      '../../plugins/boss-agent-web-ui/src/client/settings-signal.js'
    )
    const seen: number[] = []
    const stop = subscribeSettingsOpen(() => seen.push(settingsOpenCount()))
    const before = settingsOpenCount()
    requestSettingsOpen()
    requestSettingsOpen()
    stop()
    expect(seen).toEqual([before + 1, before + 2])
  })

  it('keeps ontology publish confirmation while hiding the ontology section from connection management', () => {
    const source = readFileSync(`${pluginRoot}src/client/OwnerProductPanels.tsx`, 'utf8')
    expect(source).not.toContain('<OntologyPublishSection')
    const approval = readFileSync(`${pluginRoot}src/client/OwnerApprovalDock.tsx`, 'utf8')
    const publish = readFileSync(`${pluginRoot}src/client/ontology-publish.ts`, 'utf8')
    expect(approval).toContain('publishOntologyWithRenewal')
    expect(publish).toContain("action: 'ontology.publish'")
    expect(publish).toContain('integration/publish-ontology')
    expect(publish).toContain("error.code === 'confirmation-expired'")
    expect(approval).toContain('确认发布')
    expect(approval).not.toContain('管理连接 → 语义本体')
    const flow = readFileSync(`${pluginRoot}../../apps/owner-web/src/integration/integration-flow-service.ts`, 'utf8')
    expect(flow).not.toContain('管理连接 → 语义本体')
    expect(flow).toContain('请主用户直接回复确认保留、排除或如何修正')
    const gateway = readFileSync(`${pluginRoot}../../apps/owner-web/src/server/owner-gateway.ts`, 'utf8')
    for (const rpc of [
      'integration/save-draft',
      'integration/reidentify',
      'integration/preview-ontology',
      'integration/publish-ontology',
    ]) expect(gateway).toContain(`case '${rpc}'`)
  })

  it('uses general-purpose skill import defaults and preserves undeclared employee skills in the legacy editor', () => {
    const skills = readFileSync(`${pluginRoot}src/client/OwnerSkillsPanels.tsx`, 'utf8')
    expect(skills).toContain('placeholder="例如 skills/general"')
    expect(skills).not.toContain('skills/demo')
    expect(skills).toContain('暂无可用命令模板')
    const section = readFileSync(`${pluginRoot}src/client/OwnerSection.tsx`, 'utf8')
    expect(section).toContain('new Set([...SKILL_OPTIONS, ...employee.skills])')
  })

  it('keeps expert session reconciliation hidden in the systems panel', () => {
    const source = readFileSync(`${pluginRoot}src/client/OwnerProductPanels.tsx`, 'utf8')
    expect(source).toContain('该过程对用户透明，不进入状态卡')
    expect(source).toContain('void alignExpertSessions(detail)')
  })

  it('routes enterprise system onboarding through the Boss Agent conversation only', () => {
    const source = readFileSync(`${pluginRoot}src/client/OwnerProductPanels.tsx`, 'utf8')
    expect(source).toContain("openOwnerConversation('guide:system')")
    expect(source).toContain('连接统一通过 Boss Agent 对话框接入')
    expect(source).not.toContain('>手动配置</button>')
    expect(source).not.toContain('>打开原有管理表单</button>')
    const client = readFileSync(`${pluginRoot}src/client/index.ts`, 'utf8')
    expect(client).not.toContain('openSettings')
  })

  it('connection card keeps the start switch top-right and offers a two-step delete', () => {
    const source = readFileSync(`${pluginRoot}src/client/OwnerProductPanels.tsx`, 'utf8')
    // 开关挪到卡片右上角（状态徽标旁），不再是卡片底部的一整排图例。
    expect(source).toContain('<ConnectionToggle compact')
    // 动作行与企业知识的「删除空间」同款：等宽次要按钮 + 危险色文字。
    expect(source).toContain("'connection/delete'")
    expect(source).toContain('>删除连接</button>')
    // 删除走同款确认弹窗（.drawer-head/.drawer-foot 共享 token），不在卡片上就地删除。
    expect(source).toContain('删除连接确认：')
    expect(source).toContain('⚠ 确定要删除这条连接吗？')
    expect(source).toContain('modalMaskStyle')
    // 两条拒绝线在面板上翻成人话，不回显原始错误码。
    expect(source).toContain('connection-ontology-published')
    expect(source).toContain('connection-bound-to-employee:')
    expect(source).toContain('connection-ontology-version-referenced:')
  })

  it('question card follows the harness composer flow: one question per page, skip, cancel, custom row', () => {
    // 多题提问由原生 ui-user-questions QuestionComposer（composer chain）接管；
    // Boss Agent 不再自带提问卡，bundle 不携带该实现。
    const source = readFileSync(`${pluginRoot}src/client/OwnerConversationPanel.tsx`, 'utf8')
    expect(source).not.toContain('放弃整组问题')
    expect(source).not.toContain('pending.cancel()')
  })

  it('message bubbles and tool calls offer harness-style copy actions', () => {
    const source = readFileSync(`${pluginRoot}src/client/OwnerConversationPanel.tsx`, 'utf8')
    const bundle = readFileSync(`${pluginRoot}lib/client.js`, 'utf8')
    expect(source).toContain('navigator?.clipboard')
    expect(source).toContain("label=\"复制调用参数\"")
    expect(source).toContain("label=\"复制结果\"")
    expect(source).toContain('已复制')
    expect(bundle).toContain('复制结果')
    expect(bundle).toContain('已复制')
  })

  it('keeps the page heading and aligns the top-bar title to the content column', () => {
    const conversation = readFileSync(`${pluginRoot}src/client/OwnerConversationPanel.tsx`, 'utf8')
    const topbar = readFileSync(`${pluginRoot}src/client/OwnerTopBar.tsx`, 'utf8')
    expect(conversation).toContain('Boss Agent / New conversation')
    expect(conversation).toContain('<h1 style={titleStyle}>')
    expect(conversation).not.toContain('◇ 新的空白对话')
    expect(topbar).toContain('minWidth: 280 + 32 - 24 - 20')
  })

  it('TEST-SKM-016 opens skill details in a modal instead of a fixed right panel', () => {
    const panel = readFileSync(`${pluginRoot}src/client/OwnerSkillsPanels.tsx`, 'utf8')
    expect(panel).not.toContain('splitStyle')
    expect(panel).not.toContain('aria-label="技能详情"')
    expect(panel).toContain('aria-label={`技能详情 ${selected.name}`}')
    expect(panel).toContain("setDialog('detail')")
    expect(panel).toContain('skill/inspect')
  })

  it('TEST-SKM-011 imports skills through source preview and confirmation without employee-level writes', () => {
    const panel = readFileSync(`${pluginRoot}src/client/OwnerSkillsPanels.tsx`, 'utf8')
    expect(panel).toContain('skill/import-sources')
    expect(panel).toContain('skill/import-preview')
    expect(panel).toContain("'skill/import'")
    expect(panel).not.toContain("'skill/install'")
    expect(panel).toContain("action: 'skill.import'")
    expect(panel).toContain(`params: {
            previewDigest: review.preview.contentDigest,
            requestFingerprint: review.preview.requestFingerprint,
          }`)
    expect(panel).not.toContain('name: review.preview.name')
    expect(panel).toContain('导入前确认')
    expect(panel).toContain('能力依赖')
    expect(panel).not.toContain('authorization/skill')
    expect(panel).not.toContain('dangerouslySetInnerHTML')
  })

  // TEST-PLG-001/002/008：插件入口注册、中心页渲染、XSS/存储安全基线（REQ-PLG-001/002、SEC-PLG-004）。
  it('TEST-PLG-001: offers the private plugin center without unsafe DOM sinks', () => {
    const sidebar = readFileSync(`${pluginRoot}src/client/OwnerSidebar.tsx`, 'utf8')
    const panel = readFileSync(`${pluginRoot}src/client/OwnerPluginsPanel.tsx`, 'utf8')
    expect(sidebar).toContain("{ key: 'owner-plugins', label: '插件' }")
    expect(panel).toContain("api.request<PluginEnvelope<PluginInspectView>>('plugin/inspect'")
    // 确认卡动作经 openCard 映射：install/enable/disable/remove 都走一次性确认卡。
    expect(panel).toContain("'plugin.enable'")
    expect(panel).toContain("'plugin.disable'")
    expect(panel).toContain('`plugin.${action.kind}`')
    expect(panel).toContain("'plugin/install'")
    expect(panel).toContain("'plugin/set-enabled'")
    expect(panel).toContain("'plugin/remove'")
    expect(panel).toContain("'confirmation/approve'")
    // 独立确认卡：challenge 创建后不得自动批准（修复点：前端 auto-approve 已移除）。
    expect(panel).toContain('role="dialog"')
    expect(panel).not.toContain('dangerouslySetInnerHTML')
    expect(panel).not.toContain('innerHTML')
    expect(panel).not.toContain('localStorage')
  })

  it('TEST-SKM-001 registers the tenant skill management panel without employee-level writes', () => {
    const bundle = readFileSync(`${pluginRoot}lib/client.js`, 'utf8')
    const sidebar = readFileSync(`${pluginRoot}src/client/OwnerSidebar.tsx`, 'utf8')
    const client = readFileSync(`${pluginRoot}src/client/index.ts`, 'utf8')
    const panel = readFileSync(`${pluginRoot}src/client/OwnerSkillsPanels.tsx`, 'utf8')
    expect(sidebar).toContain("{ key: 'owner-skills', label: '技能管理' }")
    expect(sidebar).toContain("{ key: 'owner-plugins', label: '插件' }")
    expect(client).toContain("registerSlot('main:owner-skills'")
    expect(client).toContain("registerSlot('main:owner-plugins'")
    expect(bundle).toContain('owner-skills')
    expect(bundle).toContain('技能管理')
    expect(bundle).toContain('owner-plugins')
    expect(bundle).toContain('插件中心 · 当前用户私有')
    expect(bundle).toContain('skill/list')
    expect(bundle).toContain('skill/import-preview')
    expect(bundle).toContain('skill/import')
    expect(bundle).toContain('skill/rollback')
    expect(bundle).toContain('skill/revoke')
    expect(bundle).toContain('租户级激活不等于员工可见')
    expect(bundle).toContain('撤销全部版本')
    expect(panel).toContain('skillShortDescription')
    expect(panel).toContain('skillDisplayName')
    expect(panel).toContain('按分类筛选技能')
    expect(panel).toContain('repeat(auto-fill, minmax(245px, 1fr))')
    expect(panel).not.toContain('authorization/skill')
    expect(panel).not.toContain('dangerouslySetInnerHTML')
  })

  it('leaves native-owned composer slots to the native conversation content', () => {
    const source = readFileSync(`${pluginRoot}src/client/OwnerConversationPanel.tsx`, 'utf8')
    const client = readFileSync(`${pluginRoot}src/client/index.ts`, 'utf8')
    // Child slots are declared once by the owner (the conversation.content
    // factory). Redeclaring composer/dock from main.conversation fails plugin
    // activation before any page renders.
    const registration = client.slice(
      client.indexOf("registerSlot('main:conversation'"),
      client.indexOf("registerSlot('input-dock:approval'"),
    )
    expect(registration).not.toContain('children:')
    expect(registration).not.toContain("'conversation.composer.bar'")
    expect(registration).not.toContain("'conversation.input.dock'")
    // The panel instantiates the factory through the official embedding
    // (upstream subagent sidebar-chat precedent) and replaces only the
    // `views` local slot with the Boss Agent flow.
    expect(source).toContain("renderFactorySlot('conversation.content'")
    expect(source).toContain("slots: { views: BossAgentConversationFlow }")
    expect(source).not.toContain('renderSlot(')
    // The question takeover is the NATIVE QuestionComposer (composer chain);
    // the Boss Agent PendingQuestionCard is retired with the Boss Agent composer. The
    // approval bar moved to its own dock entry file.
    expect(source).not.toContain('PendingQuestionCard')
    expect(source).toContain('KnowledgeCitationCard')
  })

  it('rides the butler approval bar on the native conversation input dock', () => {
    const dock = readFileSync(`${pluginRoot}src/client/OwnerApprovalDock.tsx`, 'utf8')
    const client = readFileSync(`${pluginRoot}src/client/index.ts`, 'utf8')
    const registration = client.slice(
      client.indexOf("registerSlot('input-dock:approval'"),
      client.indexOf("registerSlot('main:owner-overview'"),
    )
    // 审批卡是轮询出来的，没有新消息就不会滚到底——钉在原生输入 dock（todo/
    // queue 同款挂点，工厂渲染在 composer 上方）。
    expect(registration).toContain("'conversation.input.dock'")
    expect(registration).toContain('boss-agent-owner-approval-dock')
    expect(dock).toContain('待办审批栏')
    expect(dock).toContain('dockStyle')
    // 加载失败不能和「没有待办」长得一样；连续失败才提示，避免单次抖动闪烁。
    expect(dock).toContain('待办审批暂时没加载出来')
    expect(dock).toContain('FAILURE_NOTICE_AFTER = 3')
    expect(dock).toContain('FAILURE_POLL_INTERVAL_MS = 12_000')
    expect(dock).toContain('HEALTHY_POLL_INTERVAL_MS = 3_000')
    // 授权后的续跑指令走 dock 自己的会话标准 inputActions（原生提交机器）。
    expect(dock).toContain('inputActions.setDraft(text)')
    expect(dock).toContain('inputActions.submit()')
  })

  it('shows workspace and preset chips in active conversations', () => {
    const client = readFileSync(`${pluginRoot}src/client/index.ts`, 'utf8')
    const context = readFileSync(`${pluginRoot}src/client/OwnerComposerContext.tsx`, 'utf8')
    const registration = client.slice(
      client.indexOf("registerSlot('input-dock:context'"),
      client.indexOf("registerSlot('main:owner-overview'"),
    )
    expect(registration).toContain("'conversation.input.dock'")
    expect(registration).toContain('boss-agent-owner-composer-context')
    expect(context).toContain('Boss Agent 默认工作区')
    expect(context).toContain('标准模式')
    expect(context).toContain('选择新任务使用的 Agent 预设')
    // 预设标签只展示默认名与切换限制，不调用原生 agentPresets/select。
    expect(context).not.toContain('agentPresets/select')
    expect(context).not.toContain('localStorage')
  })

  it('refreshes shared product data after a decision made from another surface', () => {
    const dock = readFileSync(`${pluginRoot}src/client/OwnerApprovalDock.tsx`, 'utf8')
    const panels = readFileSync(`${pluginRoot}src/client/OwnerProductPanels.tsx`, 'utf8')
    // 对话页批准后，待我决策页 / 企业系统页不能继续挂着已决的卡。
    expect(dock).toContain('reloadOwnerProduct')
    expect(panels).toContain('reloadOwnerProduct().catch')
  })

  it('continues onboarding once, after the current turn ends, and skips completed stages', () => {
    const dock = readFileSync(`${pluginRoot}src/client/OwnerApprovalDock.tsx`, 'utf8')
    const resume = readFileSync(`${pluginRoot}src/client/approval-resume.ts`, 'utf8')
    expect(dock).toContain("draft?.kind === 'connection.enable'")
    expect(dock).toContain('queueConnectionResume(sessionId, connectionId)')
    expect(dock).toContain('canSubmitConnectionResume(activityRef.current)')
    expect(dock).toContain("request.status = 'submitted'")
    expect(dock).toContain('connectionResumeInstruction(request.connectionId, flow?.step)')
    expect(resume).toContain("step === 'schema-discovered'")
    expect(resume).toContain('不要重复 discover_schema')
    // 续跑失败不能把已生效的授权报成审批失败（单独兜住）。
    expect(dock).toContain('已授权，智能助手可以继续了。')
  })

  it('renders approval status once and blocks publication for an unmappable draft', () => {
    const dock = readFileSync(`${pluginRoot}src/client/OwnerApprovalDock.tsx`, 'utf8')
    expect(dock.match(/\{message !== undefined && <p role="status"/g)).toHaveLength(1)
    expect(dock).toContain('publishReady={flow.publishReady}')
    expect(dock).toContain('publishIssues={flow.publishIssues}')
    expect(dock).toContain('publishWarnings={flow.publishWarnings}')
    expect(dock).toContain('映射草案需要修正，暂时不能发布')
    expect(dock).toContain('发布前检查发现以下问题')
    expect(dock).toContain('以下对象可能在通过数据校验后因重名导致整次发布回滚')
    expect(dock).toContain('if (working || !ready) return')
  })

  it('uses one native Loader entry and leaves Session boot to the Gateway handoff', () => {
    const host = readFileSync(`${pluginRoot}lib/index.js`, 'utf8')
    const patch = readFileSync(`${pluginRoot}../../profiles/owner-web/profiles/web/cordis.patch.yml`, 'utf8')
    expect(host).toContain('"webServer"')
    expect(host).toContain('"agents"')
    expect(host).toContain('"agentPresets"')
    expect(host).toContain('applyHostRuntime(ctx)')
    expect(host).toContain('"boss_agent_data_analyze"')
    expect(host).toContain('"boss_agent_butler_status"')
    expect(host).toContain('boss-agent-owner-employees')
    expect(host).toContain('boss-agent-owner-runtime.cleanup')
    expect(host).toContain('boss-agent:employee-projection')
    // 权威工具清单 section / 技能提供者必须能晚到补注册：只在 install 里试一次的话，
    // 重启后 preset 服务还没就绪就永远拿不到注册，模型照旧对话历史否认工具存在。
    expect(host).toContain('ensureAgentServices')
    // 两处调用：install 首次尝试 + refreshProjection 每次装配补试。
    expect((host.match(/ensureAgentServices\(agent, state\)/gu) ?? []).length).toBeGreaterThanOrEqual(2)
    // 模型照旧历史否认工具时的确定性纠偏（同一轮 steer 权威清单）必须在产物里。
    expect(host).toContain('boss-agent-tool-availability')
    expect(host).not.toContain('webserver/index-inject')
    expect(host).not.toContain('boss-agent-owner-butler-boot')
    expect(host).not.toContain('boss-agent-owner-butler-active')
    expect(host).not.toContain("getItem(key)==='opened'")
    expect(host).not.toContain('location.reload()')
    expect(host).not.toMatch(/sessionStorage|localStorage|innerHTML|MutationObserver/u)
    expect(host).not.toMatch(/(?:setItem|getItem|removeItem)\(["']boss-agent-owner-/u)
    expect(host).not.toContain('boss-agent-owner-handoff=')
    expect(host).not.toContain('butler.workspaceId')
    expect(host).not.toContain("state.employeeId!=='ai-butler'")
    expect(host).not.toContain('employeeDefinitionVersion:1')
    expect(patch).toContain('id: boss-agent-owner-ui')
    expect(patch).not.toContain('id: boss-agent-owner-boot')
    expect(patch).toContain('credentialOnboarding: false')
    expect(patch).toContain("welcomeNoticeVersion: '2026-08-13.1'")
    expect(patch.match(/^\s*- id:/gmu)).toHaveLength(3)
  })
})

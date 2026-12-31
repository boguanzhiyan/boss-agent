import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-api-session-controller/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import type {} from '@deepseek-ai/dsh-client-ui-workspace/client'
import { createOwnerApi } from './api.js'
import { installHandoffWebSocketBridge } from './handoff-bridge.js'
import { createFencedOwnerApi } from './generation-fence.js'
import { createNativeRpc } from './owner-native-settings.js'
import { watchOwnerConnection, type ConnectionGenerationFace } from './connection-status.js'
import { OwnerSection } from './OwnerSection.js'
import {
  OwnerApprovalOverlay,
  OwnerApprovalsPanel,
  OwnerEmployeesPanel,
  OwnerProductNav,
  OwnerSystemsPanel,
} from './OwnerProductPanels.js'
import { OwnerSidebar } from './OwnerSidebar.js'
import { OwnerSkillsPanel } from './OwnerSkillsPanels.js'
import { OwnerPluginsPanel } from './OwnerPluginsPanel.js'
import { OwnerOverviewPanel, OwnerResultsPanel } from './OwnerViewsPanels.js'
import { OwnerKnowledgePanel } from './OwnerKnowledgePanels.js'
import { OwnerConversationPanel } from './OwnerConversationPanel.js'
import { OwnerApprovalDock } from './OwnerApprovalDock.js'
import { installOwnerComposerContextRpc, OwnerComposerContext } from './OwnerComposerContext.js'
import { publishButlerChat, publishButlerGuide, openButlerChat, butlerChat } from './OwnerButlerChat.js'
import { knowledgeCitationLocator } from './knowledge-citation.js'
import { OwnerBrand, OwnerStatus, type OwnerBrandProps } from './OwnerSurface.js'
import { OwnerTopBar } from './OwnerTopBar.js'
import { ownerProductInit, reload, setOwnerError } from './product-store.js'
import { refreshCanManageUsersSafely } from './owner-user-management.js'
import { applyOwnerWorkspacePresentation } from './product-presentation.js'
import { applyOwnerShellPresentation } from './shell-presentation.js'
import { clearOwnerStatus, ownerNavigation, ownerSurface, publishOwnerNavigation, publishOwnerStatus, setOwnerSurfaceState } from './surface-state.js'
import './product-types.js'

interface ClientModuleEntryState {
  readonly syncing: boolean
  readonly failures: readonly { readonly id: string; readonly message: string }[]
}

interface ClientModulesFace {
  readonly modules: {
    readonly entries: {
      readonly state: {
        getSnapshot(): ClientModuleEntryState
        subscribe(listener: () => void): () => void
      }
    }
  }
}

const MODULE_STATUS_PREFIX = '有个功能模块 '

/** All official Slot declarations depend on their owners through inject(). */
export const inject = ['slots', 'uiWorkspace', 'sessions', 'layout']

/**
 * Restore the current panel during startup and connection recovery. Native
 * uiWorkspace.openSession() clears Layout.activePanelId; an owner-owned
 * main panel must be reselected so its local dialog state survives.
 */
export function reselectPanelAfterSessionReveal(
  layout: { selectPanel(panel: string | null): void } | undefined,
  selectedPanel: string | null,
): void {
  if (selectedPanel !== null) layout?.selectPanel(selectedPanel)
}

export function apply(ctx: Context): void {
  installHandoffWebSocketBridge()
  const api = createOwnerApi()
  // A4-F3: every response that lands on a different connection generation
  // than its request was issued on is dropped (owner-fenced-generation) —
  // a harness restart can never hand old-generation data to the product
  // store, the session restore reads, or any panel operation. The connection
  // watcher keeps the raw api: its recovery rotation must complete across
  // the generation change it is recovering from.
  // The generation snapshot lives behind the connection service's Cordis
  // gate: reading ctx.connection outside ctx.inject(['connection']) throws
  // (cordis reflect: "cannot get property … without inject"), so boot-time
  // RPCs track it through a plain variable the gate keeps updated instead.
  let liveGenerationId: number | undefined
  let generationFaceInstalled = false
  // Native workspace.openSession() reveals a session and clears the selected
  // main panel. Keep the owner panel selection so a connection-recovery
  // session rebind does not silently unmount an open management dialog.
  let selectedOwnerPanel: string | null = null
  const generationReader = (): number | undefined => {
    if (!generationFaceInstalled) return undefined
    return liveGenerationId
  }
  const fencedApi = createFencedOwnerApi(api, generationReader)
  installOwnerComposerContextRpc(() => createNativeRpc())
  const butlerSessionIds = new Set<string>()
  const employeeSessionIds = new Set<string>()
  const employeeNames = new Map<string, string>()
  const employeeDescriptions = new Map<string, string>()
  const sessionEmployeeDefinition = new Map<string, string>()

  const ctxLayout = (): { selectPanel(p: string | null): void; toggleSidebar(): void } | undefined => {
    // usePanelInfo (consumed by the shell.overlay status Slot) is the
    // navigation truth; selectPanel only instructs the official Layout service.
    // No hash or storage entry is a Session source.
    const layout = (ctx as Context & { layout?: { selectPanel(p: string | null): void; toggleSidebar(): void } }).layout
    return layout
  }
  const reportFailure = (cause: unknown): void => {
    const code = cause instanceof Error ? cause.message : 'owner-request-failed'
    setOwnerError(code)
    publishOwnerStatus('boot', `数据加载遇到了点问题（${code}）。为了您的数据安全，暂时不能提交新的业务操作；请刷新页面或稍后再试，若仍无法恢复请联系管理员。`)
  }
  const readButlerSession = async (): Promise<string | undefined> => {
    const butler = await fencedApi.request<{ sessionId?: string }>('butler/session')
    if (typeof butler.sessionId !== 'string' || butler.sessionId.length === 0) {
      throw new Error('owner-default-butler-session-unavailable')
    }
    // Only the in-memory classification uses this ID. It is never persisted and
    // is not an authorization fact; the server remains the Session truth source.
    butlerSessionIds.add(butler.sessionId)
    return butler.sessionId
  }
  const refreshOwnSessions = async (): Promise<void> => {
    const sessions = await fencedApi.request<Array<{
      sessionId?: string
      employeeDefinitionId?: string
      state?: string
    }>>('session/list')
    for (const session of sessions) {
      if (typeof session.sessionId !== 'string' || session.sessionId.length === 0) continue
      if (session.employeeDefinitionId === 'ai-butler') {
        butlerSessionIds.add(session.sessionId)
      } else {
        employeeSessionIds.add(session.sessionId)
        if (typeof session.employeeDefinitionId === 'string') {
          sessionEmployeeDefinition.set(session.sessionId, session.employeeDefinitionId)
        }
      }
    }
  }
  const refreshEmployees = async (): Promise<void> => {
    const employees = await fencedApi.request<Array<{ employeeId?: string; name?: string; description?: string; persona?: string }>>('employee/list')
    for (const employee of employees) {
      if (typeof employee.employeeId === 'string' && typeof employee.name === 'string') {
        employeeNames.set(employee.employeeId, employee.name)
      }
      // 展示层简介优先；老网关没有 description 列时才退化为 persona（soul.md）。
      const description = typeof employee.description === 'string' && employee.description !== ''
        ? employee.description
        : typeof employee.persona === 'string' ? employee.persona : undefined
      if (typeof employee.employeeId === 'string' && description !== undefined) {
        employeeDescriptions.set(employee.employeeId, description)
      }
    }
  }
  const ownerFacts = (async (): Promise<void> => {
    const [butlerSessionId] = await Promise.all([
      readButlerSession(),
      refreshOwnSessions(),
      refreshEmployees(),
      ownerProductInit(fencedApi),
      // TASK-OMU-12：admin 账户菜单的「用户管理」入口依赖能力快照；探针只认
      // principal/list 的矩阵结果（member 确定性 403 隐藏，网络失败保持未决）。
      // Safe 变体内部吞错不写 false，不会让启动期抖动变成 ownerFacts 失败。
      refreshCanManageUsersSafely(fencedApi),
    ])
    // Native startup restoration may already have selected another Session;
    // only the server's authoritative butler handoff may replace it.
    // 2026-11-22 主用户裁决：不再按 generation_fenced 排除——butler/session RPC
    // 本身就会自动 reconcile 到当前代，握手的 sessionId 恒为当前代可用会话。
    if (butlerSessionId !== undefined) {
      // The client Session catalog is populated asynchronously; retaining an
      // unknown id throws (sessions.retain: unknown session). Refresh first so
      // the handoff target is resolvable, same as the click path. The host
      // list may lag the RPC layer on a cold boot, so one refresh retry is
      // bounded and visible if it still fails.
      const sessions = ctx.sessions as unknown as { refresh(): Promise<void>; list: { getSnapshot(): { ids: readonly string[] } } }
      await sessions.refresh()
      if (!sessions.list.getSnapshot().ids.includes(butlerSessionId)) await sessions.refresh()
      // A session explicitly opened while startup was in flight takes precedence.
      if (butlerChat.getSnapshot().sessionId !== undefined) return
      ctx.uiWorkspace.openSession(butlerSessionId as Parameters<typeof ctx.uiWorkspace.openSession>[0])
      reselectPanelAfterSessionReveal(ctxLayout(), selectedOwnerPanel)
    }
  })()
  void ownerFacts.catch(reportFailure)
  // connection is a startup-tier service; wait through the official Cordis
  // service gate rather than probing an undefined ctx.connection.
  ctx.inject(['connection'], connectionCtx => {
    // Keep the boot-time fencing reader live from here on: the connection
    // face is only safe to touch inside this gate, so the gate mirrors its
    // generation snapshot into the plain variable boot RPCs read.
    const connectionFace = connectionCtx as Context & { connection?: ConnectionGenerationFace }
    const mirrorGeneration = (): void => {
      liveGenerationId = connectionFace.connection?.generation?.getSnapshot()?.id
    }
    generationFaceInstalled = true
    mirrorGeneration()
    const stopGenerationMirror = connectionFace.connection?.generation?.subscribe?.(() => { mirrorGeneration() })

    // F2 session restore: after a completed connection recovery, the butler
    // Session the fresh handoff names is authoritative — re-bind it the same
    // bounded way as boot (catalog refresh, then open). A failure stays
    // visible without masking the cleared connection banner.
    const restoreButlerSession = async (butlerSessionId: string): Promise<void> => {
      const sessions = ctx.sessions as unknown as { refresh(): Promise<void>; list: { getSnapshot(): { ids: readonly string[] } } }
      await sessions.refresh()
      if (!sessions.list.getSnapshot().ids.includes(butlerSessionId)) await sessions.refresh()
      if (!sessions.list.getSnapshot().ids.includes(butlerSessionId)) return
      ctx.uiWorkspace.openSession(butlerSessionId as Parameters<typeof ctx.uiWorkspace.openSession>[0])
      reselectPanelAfterSessionReveal(ctxLayout(), selectedOwnerPanel)
    }
    // F3 cache invalidation: a replaced generation fences every in-flight
    // RPC (owner-fenced-generation) and orphans cached selections. Re-derive
    // the product store from the server and drop chat selections naming a
    // Session the new generation no longer carries.
    const invalidateGenerationCaches = (): void => {
      void reload().catch(() => { /* fenced/stale reads stay failed-visible */ })
      // 连接代次替换后重新探测管理能力：新代次的 403/200 才是当前权威，
      // 旧代次快照不得继续决定入口可见性（Safe 变体失败 fail-closed 保持未决）。
      void refreshCanManageUsersSafely(fencedApi)
      const selection = butlerChat.getSnapshot()
      const sessions = ctx.sessions as unknown as { list?: { getSnapshot?: () => { ids?: readonly string[] } } } | undefined
      const ids = sessions?.list?.getSnapshot?.()?.ids
      if (selection.sessionId !== undefined && Array.isArray(ids) && !ids.includes(selection.sessionId)) {
        publishButlerChat({})
        publishButlerGuide(undefined)
      }
    }
    const stopConnectionWatch = watchOwnerConnection(connectionCtx, api, {
      onRecovered: butlerSessionId => { void restoreButlerSession(butlerSessionId).catch(reportFailure) },
      onGenerationReplaced: () => { invalidateGenerationCaches() },
    })
    connectionCtx.effect(() => () => {
      stopGenerationMirror?.()
      stopConnectionWatch()
    }, 'boss-agent-owner: connection status')
  })
  // Official Client module state exposes bundle load and version-revision
  // failures without polling a private Loader API or reading the boot graph.
  ctx.inject(['modules'], moduleCtx => {
    const state = (moduleCtx as Context & Partial<ClientModulesFace>).modules?.entries.state
    if (state === undefined) return
    const report = (): void => {
      const failure = state.getSnapshot().failures[0]
      if (failure === undefined) {
        clearOwnerStatus('module')
        return
      }
      setOwnerError(`client-module-${failure.id}-failed`)
      publishOwnerStatus('module', `${MODULE_STATUS_PREFIX}「${failure.id}」暂时没能正常加载，可能是版本更新需要刷新页面。您先刷新一下页面试试；如果还不行，其他功能不受影响，仅这一块会暂时不可用。`)
    }
    moduleCtx.effect(() => {
      report()
      const off = state.subscribe(report)
      return () => {
        off()
        clearOwnerStatus('module')
      }
    }, 'boss-agent-owner: visible module failures')
  })

  // Root hook source: every Boss Agent Slot component receives the same non-secret
  // presentation state. No React Context or browser storage crosses Slot trees.
  const disposeSurfaceHook = ctx.slots.provideRoot({
    hooks: { ownerSurface, ownerNavigation },
  })
  ctx.effect(() => disposeSurfaceHook, 'boss-agent-owner: surface hook')

  applyOwnerWorkspacePresentation()
  applyOwnerShellPresentation()
  const offEntryErrors = ctx.slots.onEntryError((key, registration, error) => {
    if (!('options' in registration)) return
    const cell = registration.options.id ?? registration.options.key
    if (key !== 'conversation.hero.brand.mark' && cell?.startsWith('boss-agent-owner-') !== true) return
    const message = error instanceof Error ? error.message : 'boss-agent-owner-slot-render-failed'
    setOwnerError(message)
    publishOwnerStatus('module', `页面的一块区域（${key}）没能正常显示。请刷新页面试试；其他区域仍可正常使用，暂时不影响您的业务操作。`)
  })

  const registerSlot = (label: string, run: () => void): void => {
    try {
      run()
    } catch (error) {
      // Boot diagnostics: the client entry 'failed' state carries no message,
      // so surface the real registration error on the console.
      console.error(`[boss-agent-owner] register ${label} failed:`, error)
      throw error
    }
  }

  // Plan One shell: the Owner's own left column shadows the native ui-sidebar
  // root Slot (priority -10, spike-verified). The native workspace/settings
  // seats disappear with it; the Session list here keeps the product usable.
  registerSlot('sidebar', () => ctx.slots.inject('sidebar', () => ctx.slots.register({
    name: 'sidebar',
    priority: -10,
    inject: injected,
  }, OwnerSidebar)))

  // The five Boss Agent views (mockup v0.7 §3.1) plus the butler conversation
  // surface (mockup #view-butler). The native `main[conversation]` entry owns
  // the session-maybe child Slot `main.conversation`; Boss Agent shadows that child
  // (priority -10) so the Owner panel renders the mockup chat-card. The native
  // ConversationRoot remains the crash fallback. Boss Agent must not declare the
  // composer/dock children here: `conversation.content` already declares them,
  // and one child Slot has exactly one declarer.
  registerSlot('main:conversation', () => ctx.slots.inject('main.conversation', () => ctx.slots.register({
    name: 'main.conversation',
    priority: -10,
    inject: injected,
  }, OwnerConversationPanel)))
  // Butler approval bar rides the NATIVE `conversation.input.dock` list slot
  // (todo/queue docks' seat, rendered by the conversation.content factory above
  // the composer). Registering here is legal: the dock list slot's declarer is
  // the factory, and entries into a declared child slot are injects — only
  // redeclaring the child slot itself fails activation.
  registerSlot('input-dock:approval', () => ctx.slots.inject('conversation.input.dock', () => ctx.slots.register({
    name: 'conversation.input.dock',
    id: 'boss-agent-owner-approval-dock',
    order: 10,
    inject: injected,
  }, OwnerApprovalDock)))
  // 历史会话的两个上下文标签：原生只在 hero 阶段渲染工作区/预设，这里占用
  // 官方输入上方停靠列表插槽，保证 active 阶段也显示；预设不改写已运行会话。
  registerSlot('input-dock:context', () => ctx.slots.inject('conversation.input.dock', () => ctx.slots.register({
    name: 'conversation.input.dock',
    id: 'boss-agent-owner-composer-context',
    order: 20,
    inject: injected,
  }, OwnerComposerContext)))
  registerSlot('main:owner-overview', () => ctx.slots.inject('main', () => ctx.slots.register({
    name: 'main',
    key: 'owner-overview',
    inject: injected,
  }, OwnerOverviewPanel)))
  registerSlot('main:owner-results', () => ctx.slots.inject('main', () => ctx.slots.register({
    name: 'main',
    key: 'owner-results',
    inject: injected,
  }, OwnerResultsPanel)))
  registerSlot('main:owner-experts', () => ctx.slots.inject('main', () => ctx.slots.register({
    name: 'main',
    key: 'owner-experts',
    inject: injected,
  }, OwnerEmployeesPanel)))
  registerSlot('main:owner-skills', () => ctx.slots.inject('main', () => ctx.slots.register({
    name: 'main',
    key: 'owner-skills',
    inject: injected,
  }, OwnerSkillsPanel)))
  registerSlot('main:owner-systems', () => ctx.slots.inject('main', () => ctx.slots.register({
    name: 'main',
    key: 'owner-systems',
    inject: injected,
  }, OwnerSystemsPanel)))
  // v2.1 提交 2：企业知识视图（三 Tab 骨架 + Tab 1 知识空间；零新业务端点）
  registerSlot('main:owner-knowledge', () => ctx.slots.inject('main', () => ctx.slots.register({
    name: 'main',
    key: 'owner-knowledge',
    inject: injected,
  }, OwnerKnowledgePanel)))
  registerSlot('main:owner-approvals', () => ctx.slots.inject('main', () => ctx.slots.register({
    name: 'main',
    key: 'owner-approvals',
    inject: injected,
  }, OwnerApprovalsPanel)))
  registerSlot('main:owner-plugins', () => ctx.slots.inject('main', () => ctx.slots.register({
    name: 'main',
    key: 'owner-plugins',
    inject: injected,
  }, OwnerPluginsPanel)))
  ctx.effect(() => offEntryErrors, 'boss-agent-owner: visible Slot failures')

  // W5.4 引用定位导航：对话内引用卡片点击 → 切到企业知识面板（面板自身消费
  // locator 打开详情抽屉并高亮目标分块）。模块级通道（butlerChat seed 先例），
  // selectPanel 引起的 remount 不丢状态；格式非法的 ref 面板侧保持 inert。
  ctx.effect(() => knowledgeCitationLocator.subscribe(() => {
    if (knowledgeCitationLocator.getSnapshot() !== null) selectPanel('owner-knowledge')
  }), 'boss-agent-owner: knowledge citation navigation')

  const openSession = async (sessionId: string, employeeName?: string, employeeDescription?: string): Promise<void> => {
    await (ctx.sessions as unknown as { refresh(): Promise<void> }).refresh()
    await refreshOwnSessions()
    const definitionId = sessionEmployeeDefinition.get(sessionId)
    const resolvedName = employeeName ?? (definitionId === undefined ? undefined : employeeNames.get(definitionId))
    const resolvedDescription = employeeDescription
      ?? (definitionId === undefined ? undefined : employeeDescriptions.get(definitionId))
    const role = butlerSessionIds.has(sessionId) ? 'butler' : 'employee-session'
    setOwnerSurfaceState(role, role === 'employee-session' ? resolvedName : undefined,
      role === 'employee-session' ? resolvedDescription : undefined)
    ctx.uiWorkspace.openSession(sessionId as Parameters<typeof ctx.uiWorkspace.openSession>[0])
    selectedOwnerPanel = null
    publishOwnerNavigation(null)
  }
  /** Open a Session in the Owner conversation surface: leave any selected main
   * panel so the shadowed `conversation` key becomes visible, then publish the
   * selection for the chat-card title. The Session truth stays the server. */
  const openConversation = async (sessionId: string, employeeName?: string, employeeDescription?: string): Promise<void> => {
    await openSession(sessionId, employeeName, employeeDescription)
    const definitionId = sessionEmployeeDefinition.get(sessionId)
    const resolvedName = employeeName ?? (definitionId === undefined ? undefined : employeeNames.get(definitionId))
    const resolvedDescription = employeeDescription
      ?? (definitionId === undefined ? undefined : employeeDescriptions.get(definitionId))
    setOwnerSurfaceState(butlerSessionIds.has(sessionId) ? 'butler' : 'employee-session',
      resolvedName, resolvedDescription)
    // Catalog projection only: the display title for the chat-card head. The
    // store shape is read defensively; title absence renders 未命名会话.
    const list = (ctx.sessions as unknown as {
      list?: { getSnapshot?: () => { byId?: Record<string, { displayTitle?: string }> } }
    }).list
    publishButlerChat({ sessionId, title: list?.getSnapshot?.()?.byId?.[sessionId]?.displayTitle ?? null })
  }
  const selectPanel = (panel: string | null): void => {
    // Returning to the conversation surface without a Session click is a new
    // blank conversation (mockup openChat semantics), not the last selection.
    if (panel === null) publishButlerChat({})
    selectedOwnerPanel = panel === null ? null : panel.startsWith('owner-') ? panel : selectedOwnerPanel
    // 一级业务面板保持 Boss 绿指挥台；紫色只属于真正进入员工会话时。
    setOwnerSurfaceState('butler')
    publishOwnerNavigation(panel)
    ctxLayout()?.selectPanel(panel)
  }
  // Cross-panel "open the Boss Agent conversation" verb (mockup openChat /
  // #command-form): a seed always opens a NEW blank conversation — the native
  // startSession verb reuses or creates a blank Session in the current
  // workspace and reveals it on the main surface, where the Owner panel's
  // shadow consumes the seed (guide card or composer draft).
  // Order matters: deselect the side panel BEFORE kicking off the navigation.
  // startSession's openWorkspace captures a layout navigation signal
  // synchronously; switching panels afterwards aborts it (the reveal is
  // silently skipped and the old conversation stays) — the observed
  // "first click after reload fails" race. The native reveal runs its own
  // layout.selectPanel(null) at completion. The layout service is called
  // directly: our selectPanel wrapper publishes a cleared selection that
  // would synchronously wipe the seed published below.
  const openOwnerConversation = (seed?: string): void => {
    selectedOwnerPanel = null
    publishOwnerNavigation(null)
    ctxLayout()?.selectPanel(null)
    openButlerChat(seed)
    setOwnerSurfaceState('butler')
    ctx.uiWorkspace.startSession()
  }
  const toggleSidebar = (): void => {
    ctxLayout()?.toggleSidebar()
  }
  // Native verbs on the Client Session binding, shared with the Owner
  // conversation panel: cancel matches the resident stop button's path, and
  // re-open drives the idempotent open() (a retry of a failed history load).
  const cancelSession = (sessionId: string | undefined): void => {
    if (sessionId === undefined) return
    // The Cordis Context carries both the host SessionStore and the client
    // ISessions merges; the client face is the one alive in this scope.
    const client = ctx.sessions as unknown as import('@deepseek-ai/dsh-api-session-controller/client').ISessions
    client.binding(sessionId as never)?.session.cancel()
  }
  const reopenSession = (sessionId: string): void => {
    // retain() is idempotent and attachOpening() re-drives open() on the
    // existing Client Session object (open() itself is idempotent).
    const client = ctx.sessions as unknown as import('@deepseek-ai/dsh-api-session-controller/client').ISessions
    client.retain(sessionId as never, { source: 'mainView' })
  }
  // Archive through the native uiWorkspace verb: it owns the confirm dialog,
  // the "session is running" refusal, the list refresh and restorability.
  // After a successful archive, re-drive the Owner store so the rail's grouped
  // list drops the row (session/list no longer carries it). Failures surface
  // (running session, stale mapping) instead of a silently dead click.
  const archiveSession = async (sessionId: string): Promise<void> => {
    await ctx.uiWorkspace.archiveSession(sessionId as Parameters<typeof ctx.uiWorkspace.archiveSession>[0])
    await refreshOwnSessions().catch(() => {})
    await reload().catch(() => {})
  }
  // Restore (恢复) the archived Session through the native unarchive verb: the
  // gateway intercepts workspace/unarchiveSession to clear the durable local
  // mark (zombie mappings restore locally), the client model echoes the
  // returned archive set immediately, and the Owner store re-drive brings the
  // row back into the rail's grouped list.
  const restoreSession = async (sessionId: string): Promise<void> => {
    await ctx.uiWorkspace.unarchiveSession(sessionId as Parameters<typeof ctx.uiWorkspace.unarchiveSession>[0])
    await refreshOwnSessions().catch(() => {})
    await reload().catch(() => {})
  }
  // Function declaration (hoisted): the sidebar Slot is already declared by
  // ui-sidebar, so slots.inject runs its registration synchronously during
  // apply — before this point in the file — and reads the inject face.
  function injected(): { api: typeof api; openSession: typeof openSession; openConversation: typeof openConversation; cancelSession: typeof cancelSession; reopenSession: typeof reopenSession; selectPanel: typeof selectPanel; toggleSidebar: typeof toggleSidebar; openOwnerConversation: typeof openOwnerConversation; archiveSession: typeof archiveSession; restoreSession: typeof restoreSession } {
    return { api: fencedApi, openSession, openConversation, cancelSession, reopenSession, selectPanel, toggleSidebar, openOwnerConversation, archiveSession, restoreSession }
  }

  ctx.slots.inject('settings.section', () => ctx.slots.register({
    name: 'settings.section',
    id: 'boss-agent-owner',
    order: -20,
    label: 'Owner 工作台',
    inject: () => ({ api: fencedApi, openSession }),
  }, OwnerSection))
  ctx.slots.inject('shell.overlay', () => ctx.slots.register({
    name: 'shell.overlay',
    id: 'boss-agent-owner-approval',
    inject: injected,
  }, OwnerApprovalOverlay))
  ctx.slots.inject('shell.overlay', () => ctx.slots.register({
    name: 'shell.overlay',
    id: 'boss-agent-owner-status',
    inject: injected,
  }, OwnerStatus))
  // 整体顶栏（mockup header.topbar，横跨左右两列）：shell.overlay 是框架里唯一
  // 跨全框的浮层。顶栏自身 absolute 吸框顶；左右列让位靠 shell-presentation 的
  // CSS（rail 顶部 padding 与面板 padding 各让出 68px）。
  ctx.slots.inject('shell.overlay', () => ctx.slots.register({
    name: 'shell.overlay',
    id: 'boss-agent-owner-topbar',
    inject: injected,
  }, OwnerTopBar))
  ctx.slots.inject('sidebar.footer.action', () => ctx.slots.register({
    name: 'sidebar.footer.action',
    id: 'boss-agent-owner-nav',
    inject: injected,
  }, OwnerProductNav))
  // Hero brand-mark Slot: the conversation surface itself is shadowed by the
  // Owner chat-card panel above; this brand-mark Slot remains for the native
  // fallback panel (a crash restores it and its hero intact).
  ctx.slots.inject('conversation.hero.brand.mark', () => ctx.slots.register({
    name: 'conversation.hero.brand.mark',
    priority: -10,
    inject: injected,
  }, OwnerBrand as (props: OwnerBrandProps) => ReturnType<typeof OwnerBrand>))

  // Select once, after the main panels are registered. The asynchronous
  // session handoff above preserves any subsequent navigation.
  selectPanel('owner-overview')
}

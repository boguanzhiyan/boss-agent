import type { ReactNode } from 'react'
import type { MaybeSnapshotSelectorHook, SnapshotSelectorHook } from '@deepseek-ai/dsh-client-ui-slots'
// Pull in ui-conversation's SlotMap/SlotFactoryMap declaration merge (the
// conversation.content factory row) for PropsRuntime/RenderFactorySlot typing.
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { OwnerApi } from './api.js'

/* The product UI registers into official Harness Slots. The layout, sidebar,
 * Conversation and Session packages are not declared as plugin package
 * dependencies, so their declaration-merged SlotMap rows and standard-prop
 * interfaces are repeated here exactly for PropsRuntime typing; no upstream
 * shape is changed or shadowed. */
declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface SlotMap {
    'main': { kind: 'keyed'; scope: 'root' }
    'shell.overlay': { kind: 'list'; scope: 'root' }
    'sidebar': {
      kind: 'single'
      scope: 'root'
      /** ui-layout's owner face; shadowing replaces the navigation column. */
      owner: { collapsed: boolean; width: number }
    }
    'sidebar.footer.action': { kind: 'list'; scope: 'root'; owner: { wide: boolean } }
    'conversation.hero.brand.mark': {
      kind: 'single'
      scope: 'root'
      owner: { size: number; className?: string | undefined }
    }
    /** ui-conversation's resident optional-Session Conversation shell. */
    'main.conversation': { kind: 'single'; scope: 'session-maybe' }
  }

  interface GlobalStandardProps {
    /** Official navigation hook supplied by ui-layout's root contribution. */
    usePanelInfo: SnapshotSelectorHook<{ readonly activePanelId: string | null }>
    /** Boss Agent root hook supplied through slots.provideRoot(). */
    useOwnerSurface: SnapshotSelectorHook<OwnerSurfaceState>
    /** Owner-owned navigation mirror for the sidebar highlight. */
    useOwnerNavigation: SnapshotSelectorHook<{ readonly activePanelId: string | null }>
  }

  /** ui-session merges (verbatim subset; the projection key maps stay in the
   * undeclared upstream package). ui-conversation's session-maybe standard
   * props (useSession/useConversation/useInput/inputActions) merge from the
   * upstream package types, now imported for that purpose. */
  interface SessionMaybeStandardProps {
    /** Session list and current selection (ui-session global merge). */
    useSessions: SnapshotSelectorHook<SessionListLike>
    /** Unified per-Session UI status (pendingInteraction lives here). */
    useSessionStatus: SnapshotSelectorHook<SessionStatusMapLike>
  }
}

/* Structural mirrors of the session/conversation/chat shapes the Owner
 * conversation surface consumes. They repeat the upstream public contracts
 * (session-controller snapshot, ui-conversation input, ui-chat chat nodes)
 * so the plugin stays free of undeclared runtime package dependencies;
 * upstream shape ownership is unchanged. */

export interface SessionSnapshotLike {
  readonly sessionId: string
  readonly pendingSubmissions: readonly { readonly requestId: string; readonly text: string }[]
  readonly running: boolean
  readonly removed: boolean
  readonly openState: 'cold' | 'loading' | 'open' | 'error'
  readonly openError: { readonly message: string } | null
  readonly hasMore: boolean
  readonly loadingOlder: boolean
  readonly promptError: { readonly op: 'send' | 'stop'; readonly error: { readonly message: string } } | null
  readonly blank: boolean
  readonly lastAgentError: string | null
  readonly promptAttempted: boolean
  readonly awaitingFirstTurn: boolean
  /**
   * ui-user-questions 的挂起提问载体（PendingQuestion 结构镜像）：智能助手
   * ask_user_question 后会话在此挂起等待回答；有值时对话面板渲染提问卡。
   * 结构镜像保持插件无上游运行时依赖——answer() 是运行时提供的回调。
   */
  readonly pendingInteraction?: {
    readonly kind: 'question' | 'plan-review'
    readonly key: string
    readonly questions: readonly {
      readonly id: string
      readonly question: string
      readonly header?: string
      readonly detail?: string
      readonly multiSelect?: boolean
      readonly options?: readonly { readonly label: string; readonly description?: string }[]
    }[]
    answer(answer: { answers: readonly { id: string; selected: readonly string[]; custom?: string }[] }): Promise<void>
    cancel(): Promise<void>
  } | null
}

export interface SessionSummaryLike {
  readonly id: string
  readonly title?: string
  readonly displayTitle: string
  readonly blank: boolean
  readonly running: boolean
}

export interface SessionListLike {
  readonly ids: readonly string[]
  readonly byId: Readonly<Record<string, SessionSummaryLike>>
}

export interface SessionStatusMapLike {
  readonly size: number
  get(sessionId: string):
    | { readonly running: boolean | undefined; readonly pendingInteraction: unknown }
    | undefined
}

export type ContentBlockLike =
  | { readonly kind: 'text'; readonly text: string }
  | { readonly kind: 'reasoning'; readonly text: string }
  | { readonly kind: 'image' }
  | { readonly kind: 'tool-call'; readonly callId: string; readonly name: string; readonly argsRaw: string }
  | { readonly kind: 'other' }
  | { readonly type: 'text'; readonly text: string }
  | { readonly type: 'reasoning'; readonly text: string }
  | { readonly type: 'image' }
  | { readonly type: 'file' }
  | { readonly type: 'tool-call' }
  | { readonly type: 'tool-addition' }
  | { readonly type: 'tool-removal' }

export interface AssistantBlockLike {
  readonly kind: 'text' | 'reasoning' | 'image' | 'tool-call' | 'other'
  readonly text?: string
}

export interface UserMessageNodeLike {
  readonly kind: 'user' | 'steering'
  readonly content: readonly ContentBlockLike[]
}

export interface AssistantNodeLike {
  readonly kind: 'assistant'
  readonly status: 'running' | 'settled' | 'interrupted'
  readonly blocks: readonly AssistantBlockLike[]
  readonly time: number
}

export interface ToolResultBlockLike {
  readonly kind: 'tool-result'
  readonly seq: number
  readonly time: number
  readonly callId: string
  readonly call: { readonly name: string; readonly argsRaw: string } | null
  readonly content: readonly ContentBlockLike[]
  readonly isError: boolean
  /** W5.4：tool/result 事件持久化的呈现 meta（引用卡片数据；模型不可见，
   * harness ui-chat 节点投影原样透传）。 */
  readonly meta?: unknown
}

export interface RunningToolBlockLike {
  readonly callId: string
  readonly name: string
  readonly phase: 'preparing' | 'start'
  readonly time: number
}

export type ToolCallBlockLike = ToolResultBlockLike | RunningToolBlockLike

export interface ToolCallNodeLike {
  readonly kind: 'tool-call'
  readonly data: { readonly root: ToolCallBlockLike }
}

export interface TurnErrorNodeLike {
  readonly kind: 'turn-error'
  readonly message: string
  readonly code?: string
}

export interface ChatNodeLike {
  readonly kind: string
  readonly anchorSeq: number
  readonly visibility: 'visible' | 'hidden'
  readonly data: unknown
}

export interface ConversationSnapshotLike {
  readonly views: ReadonlyMap<string, ConversationViewLike>
}

export interface ConversationViewLike {
  readonly order: readonly unknown[]
  readonly nodes: { get(key: unknown): ChatNodeLike | undefined }
}

export interface InputStateLike {
  readonly draft: string
  readonly phase: 'plain' | 'adjudicating' | 'claimed' | 'submitting'
  readonly queue: readonly unknown[]
}

export interface InputActionsLike {
  readonly setDraft: (text: string) => void
  readonly submit: () => void
}

/** Bounded public state shared by every Boss Agent Slot subtree. No Session identity,
 * credential, Principal, authorization decision or handoff value is stored here. */
export interface OwnerSurfaceState {
  readonly role: 'butler' | 'employee' | 'employee-session'
  readonly employeeName?: string
  readonly employeeDescription?: string
  readonly status: string
}

export interface OwnerConnectionAiSummary {
  status: 'missing' | 'pending' | 'ready' | 'failed'
  text: string
  generatedAt: string | null
  tableCount: number | null
  errorCode: string | null
}

export interface OwnerConnection {
  connectionId: string
  type: 'http' | 'sqlite' | 'mysql' | 'postgres'
  config: Readonly<Record<string, unknown>>
  credentialRef: string
  status: 'draft' | 'enabled' | 'disabled'
  version: number
  createdAt: string
  updatedAt: string
  /** 旧网关可能尚未返回该字段，页面按“未生成”处理。 */
  aiSummary?: OwnerConnectionAiSummary
}

export interface OwnerEmployee {
  employeeId: string
  version: number
  name: string
  /** 展示层一句话简介（总览 AI 团队/专家卡）；老网关缺列时退化为空串。 */
  description?: string
  /** 运行时人格（soul.md）；不在主用户端展示。 */
  persona: string
  avatar: string
  status: 'draft' | 'published'
  skills: readonly string[]
  tools: readonly string[]
  scopes: readonly string[]
  connectionIds: readonly string[]
}

export interface OwnerButlerDraft {
  draftId: string
  kind: 'connection.enable' | 'employee.publish' | 'employee.connection.bind' | 'connection.rate-thresholds'
  resourceId: string
  resourceVersion: number
  payload: Readonly<Record<string, unknown>>
  status: 'draft' | 'approved' | 'rejected'
  approvalId: string | null
  createdAt: string
  updatedAt: string
}

export interface OwnerDelegation {
  delegationId: string
  employeeId: string
  employeeDefinitionVersion: number
  status: 'active'
}

export type OwnerButlerTaskStatus =
  | 'open' | 'assigned' | 'running' | 'reported_done' | 'blocked' | 'done' | 'failed' | 'cancelled'

export interface OwnerButlerTask {
  taskId: string
  title: string
  brief: string
  deliverable: string
  acceptanceCriteria: readonly string[]
  priority: number
  status: OwnerButlerTaskStatus
  assignedEmployeeId: string | null
  assignedEmployeeSessionId: string | null
  result: Readonly<Record<string, unknown>> | null
  createdAt: string
  updatedAt: string
}

export interface OwnerButlerState {
  employeeId: 'ai-butler'
  employeeDefinitionVersion: number
  surface: 'ai-butler'
  mode: 'draft-only'
  drafts: readonly OwnerButlerDraft[]
  delegations: readonly OwnerDelegation[]
  tasks: readonly OwnerButlerTask[]
}

export interface OwnerEmployeeSession {
  sessionId: string
  employeeSessionId: string
  employeeDefinitionId: string
  employeeDefinitionVersion: number
  runtimeGeneration?: string
  workspaceId?: string
}

export interface OwnerOperationResult {
  status: 'succeeded' | 'unknown' | 'failed_no_side_effect'
  reason: string | null
}

/** A Session row the Owner owns, as returned by the `session/list` RPC. */
export interface OwnerSessionRow {
  sessionId: string
  employeeDefinitionId: string
  employeeDefinitionVersion: number
  state: string
  /** Session 绑定的运行时代际；与 butler/session 的代际相同即已对齐。 */
  runtimeGeneration?: string
  workspaceId?: string
  /** Title projection from the native catalog (null until the first topic). */
  title?: string | null
  updatedAt?: number
}

/** 映射草案的结构化视图（AI 产出形状：entityTypes / relationshipTypes / skipped /
 * openIssues；其余字段原样保留，面板保存时整体回写）。字段全部可选——草案是
 * AI 自由产出，面板按缺省值降级显示，不替它补造内容。 */
export interface OwnerOntologyDraftProperty {
  name?: string
  column?: string
  type?: string
  confidence?: number
}

export interface OwnerOntologyDraftEntity {
  entityTypeId?: string
  name?: string
  table?: string
  primaryKey?: readonly string[]
  confidence?: number
  noPrimaryKey?: boolean
  properties?: readonly OwnerOntologyDraftProperty[]
  evidence?: unknown
  role?: string
}

export interface OwnerOntologyDraftRelationship {
  relationshipTypeId?: string
  name?: string
  fromEntityTypeId?: string
  toEntityTypeId?: string
  cardinality?: string
  confidence?: number
  joinEvidence?: { fromColumns?: readonly string[]; toColumns?: readonly string[]; toTable?: string }
  evidence?: unknown
  /** Owner 在面板里明确「确认保留」过的待审关系：发布时按 Owner 判断放行
   *  （rejected 的数据硬否证不吃这个标记）。 */
  ownerConfirmed?: boolean
}

export interface OwnerOntologyDraftView {
  entityTypes?: readonly OwnerOntologyDraftEntity[]
  relationshipTypes?: readonly OwnerOntologyDraftRelationship[]
  skipped?: readonly { item?: string; reason?: string; entity?: unknown; relation?: unknown }[]
  openIssues?: readonly { issue?: string; status?: string }[]
  [key: string]: unknown
}

/** A live integration onboarding flow (Owner 总览「接入中系统」stat).
 * connectionId + step 是总览卡读的字段；本体草案审阅面板另外读 ontologyDraft。 */
export interface OwnerIntegrationFlowRow {
  flowId: string
  connectionId: string
  status: string
  step: string
  /** ISO 时间戳；用于面板回显“最近状态更新”，不参与状态判断。 */
  updatedAt?: string
  /** 映射草案（mapping-proposed 起才有）；null/缺省 = 还没提出草案。 */
  ontologyDraft?: OwnerOntologyDraftView | null
}

/** An archived Session row: the mapping fields from `session/archived` plus
 * the native catalog's title/updatedAt projections (gateway-filled). */
export interface OwnerArchivedSessionRow extends OwnerSessionRow {
  /** Old-generation mappings still carry a harness-side session (the gateway
   * answered session/list); zombies rely on the durable local mark only. */
  state: string
}

export interface OwnerProductData {
  connectionsRestricted?: boolean
  connections: readonly OwnerConnection[]
  employees: readonly OwnerEmployee[]
  butler: OwnerButlerState
  /** Current harness generation, read from the authoritative butler session. */
  runtimeGeneration?: string
  sessions: readonly OwnerSessionRow[]
  /** Archived Sessions (恢复 entry); [] when nothing is archived. */
  archivedSessions: readonly OwnerArchivedSessionRow[]
  /** Unfinished onboarding flows; [] when the integration service is off. */
  integrationFlows: readonly OwnerIntegrationFlowRow[]
}

export interface OwnerProductActions {
  api: OwnerApi
  openSession: (sessionId: string, employeeName?: string, employeeDescription?: string) => Promise<void>
  /** Open a Session in the native Conversation view (leaving any panel). */
  openConversation: (sessionId: string, employeeName?: string, employeeDescription?: string) => Promise<void>
  /** Cancel the current turn via the native ISession.cancel verb. */
  cancelSession: (sessionId: string | undefined) => void
  /** Re-drive the native idempotent open() for a failed Session (retry). */
  reopenSession: (sessionId: string) => void
  selectPanel: (panel: string | null) => void
  toggleSidebar: () => void
  /** Navigate to the Boss Agent conversation, optionally carrying a goal or
   * guided-template seed into the composer (mockup openChat semantics). */
  openOwnerConversation: (seed?: string) => void
  /** Archive a Session through the native uiWorkspace verb — the gateway owns
   * the durable archive mark (harness archive first; a stale mapping whose
   * harness session is gone archives locally). 归档后行从列表消失，数据不动，
   * 恢复语义网关侧同样落库（workspace/unarchiveSession）。 */
  archiveSession: (sessionId: string) => Promise<void>
  /** Restore (恢复) an archived Session through the native unarchive verb —
   * the gateway clears the durable mark (zombie mappings restore locally)
   * and the row returns to the rail's grouped list. */
  restoreSession: (sessionId: string) => Promise<void>
}

export interface OwnerProductInjected extends OwnerProductActions {
  readonly useOwnerSurface: SnapshotSelectorHook<OwnerSurfaceState>
}

export async function loadOwnerProductData(api: OwnerApi): Promise<OwnerProductData> {
  const [connections, employees, butler, butlerSession, sessions, archivedSessions, catalog, integrationFlows] = await Promise.all([
    api.request<OwnerConnection[]>('connection/list').catch((error: unknown) => {
      if (error instanceof Error && error.message === 'owner-current-principal-required') return null
      throw error
    }),
    api.request<OwnerEmployee[]>('employee/list'),
    api.request<OwnerButlerState>('butler/state'),
    api.request<OwnerEmployeeSession>('butler/session').catch(() => undefined),
    api.request<OwnerSessionRow[]>('session/list'),
    // 恢复入口数据源：归档行（网关从原生目录补标题）。旧网关没有这个方法时
    // 优雅退化为空清单。
    api.request<OwnerArchivedSessionRow[]>('session/archived').catch(() => []),
    // Native catalog carries the title/updatedAt projections the mapping rows
    // lack; the gateway filters it to owned sessions before returning.
    api.request<{ items?: readonly { sessionId?: string; title?: string | null; updatedAt?: number }[] }>(
      'session/catalog',
    ).catch(() => undefined),
    // [] when the integration service is not assembled in this deployment.
    api.request<OwnerIntegrationFlowRow[]>('integration/flows').catch(() => []),
  ])
  const titles = new Map<string, { title?: string | null; updatedAt?: number }>()
  for (const item of catalog?.items ?? []) {
    if (typeof item.sessionId === 'string') {
      titles.set(item.sessionId, { title: item.title ?? null, updatedAt: item.updatedAt })
    }
  }
  return {
    connections: connections ?? [],
    connectionsRestricted: connections === null,
    employees,
    butler,
    sessions: sessions.map(session => ({
      ...session,
      ...(titles.get(session.sessionId) ?? {}),
    })),
    archivedSessions: archivedSessions.map(session => ({
      ...session,
      ...(titles.get(session.sessionId) ?? {}),
    })),
    integrationFlows,
  }
}

export const ownerDraftLabels: Readonly<Record<OwnerButlerDraft['kind'], string>> = {
  'connection.enable': '启用企业系统连接',
  'employee.publish': '发布 AI 员工',
  'employee.connection.bind': '为员工绑定企业系统',
  'connection.rate-thresholds': '调整本体判定的数据量门槛',
}

export const ownerTypeLabels: Readonly<Record<OwnerConnection['type'], string>> = {
  sqlite: 'SQLite · 本地库',
  http: 'HTTP API · 接口',
  mysql: 'MySQL · 数据库',
  postgres: 'PostgreSQL · 数据库',
}

export const ownerStatusLabels = {
  connection: { draft: '待启用', enabled: '已连接', disabled: '已停用' },
  employee: { draft: '待发布', published: '运行中' },
  draft: { draft: '待我确认', approved: '已批准并执行', rejected: '已拒绝' },
  task: {
    open: '待派发', assigned: '已派发', running: '进行中', reported_done: '待验收',
    blocked: '受阻', done: '已完成', failed: '失败', cancelled: '已取消',
  },
} as const

export function ownerDraftResourceLabel(draft: OwnerButlerDraft): string {
  const payloadId = typeof draft.payload.connectionId === 'string' ? draft.payload.connectionId : null
  if (draft.kind === 'employee.connection.bind' && payloadId) {
    return `${draft.resourceId} → ${payloadId}`
  }
  return draft.resourceId
}

/** Mockup 决策卡的 h3 标题：动作动词 +「资源名」。连接 / 员工 / 绑定分别取
 * 对应资源名；找不到资源时退化为 kind 标签，不虚构名称。 */
export function ownerDraftDecisionTitle(
  draft: OwnerButlerDraft,
  data: Pick<OwnerProductData, 'connections' | 'employees'>,
): string {
  const verb = draft.kind === 'connection.enable'
    ? '启用'
    : draft.kind === 'employee.publish' ? '发布' : '绑定'
  if (draft.kind === 'connection.enable') {
    const connection = data.connections.find(candidate => candidate.connectionId === draft.resourceId)
    return `启用「${connection?.connectionId ?? draft.resourceId}」`
  }
  if (draft.kind === 'employee.publish') {
    const employee = data.employees.find(candidate => candidate.employeeId === draft.resourceId)
    return `发布「${employee?.name ?? draft.resourceId}」`
  }
  const payloadId = typeof draft.payload.connectionId === 'string' ? draft.payload.connectionId : null
  const employee = data.employees.find(candidate => candidate.employeeId === draft.resourceId)
  return `绑定「${employee?.name ?? draft.resourceId}${payloadId ? ` · ${payloadId}` : ''}」`
}

/** 提交者行（mockup decision p）：提交者 · 时间 · 有效期。时间取服务端
 * createdAt（ISO），只展示 HH:MM；解析失败时省略时间部分。 */
export function ownerDraftSubmittedLine(draft: OwnerButlerDraft): string {
  let time = ''
  const parsed = new Date(draft.createdAt)
  if (!Number.isNaN(parsed.getTime())) {
    time = ` · ${String(parsed.getHours()).padStart(2, '0')}:${String(parsed.getMinutes()).padStart(2, '0')}`
  }
  return `提交者：Boss Agent${time} · 15 分钟内有效`
}

/** 数据范围的人话标签（mockup employee-meta dd 是可读短语，不是技术标识）。
 * 已知前缀给直白说法；未知标识原样保留——不虚构授权含义。 */
export function ownerScopeLabel(scope: string): string {
  if (scope.endsWith(':read')) return scope.slice(0, -5)
  if (scope.endsWith(':write')) return `${scope.slice(0, -6)}（写入）`
  return scope
}

/** 已知数据范围的中文名称与解释：角色管理弹窗的选项说明（后端没有范围
 * 清单表，这里是产品词典；未知范围只显示人话标签，不虚构含义）。 */
const SCOPE_CATALOG: Record<string, { name: string; description: string }> = {
  'butler.connection.draft': { name: '连接启用草案', description: '智能助手可以把企业系统的启用请求整理成待你决策的草案，不能直接启用' },
  'butler.employee.draft': { name: '员工发布草案', description: '智能助手可以把 AI 员工的创建/修改整理成待你决策的草案，不能直接发布' },
  'butler.connection.bind': { name: '绑定变更草案', description: '智能助手可以把员工与系统的绑定调整整理成待你决策的草案，不能直接改绑定' },
  'butler.status': { name: '任务状态查看', description: '智能助手可以查看 AI 员工的任务进度并汇报给你' },
  'butler.task.dispatch': { name: '任务派发', description: '智能助手可以把任务卡片派给合适的 AI 员工并跟进验收' },
  'task.report': { name: '任务上报', description: 'AI 员工完成任务或遇到阻碍时，向智能助手上报结果' },
  analysis: { name: '数据分析', description: '允许基于已授权数据做汇总、对比与异常识别（只读）' },
  'knowledge.search': { name: '知识检索', description: '允许检索租户知识库并引用命中片段' },
  'knowledge.read': { name: '知识文档读取', description: '允许读取知识文档元数据和解析状态' },
}

/**
 * 数据范围的可勾选项：只列不依附于连接的独立维度（分析、知识检索、智能助手调度等）。
 * 连接维度由「关联系统」多选表达，保存时由 ownerScopesForRole 自动派生
 * `<connectionId>:read`，不在本清单重复出现，避免同一授权两处勾选互相矛盾。
 * 后端没有范围注册表，这里只给已知契约值，不凭连接名发明权限。
 */
export function ownerDataScopeOptions(employeeScopes: readonly string[]): readonly string[] {
  return [...new Set(employeeScopes.filter(scope =>
    scope === 'analysis' || scope === 'butler.status' || scope.startsWith('butler.')
    || scope === 'knowledge.search' || scope === 'knowledge.read' || scope === 'task.report',
  ))].sort()
}

/**
 * 角色管理保存时的完整 scopes：关联系统多选自动派生 `<id>:read`，
 * 其余维度取数据范围勾选。取消关联系统时同步移除其派生 scope；
 * 老员工已有的其它「连接:read」按当前可见连接白名单保留，避免保存造成隐性撤权。
 */
export function ownerScopesForRole(
  checkedScopes: readonly string[],
  checkedConnectionIds: readonly string[],
  previousScopes: readonly string[],
  knownConnectionIds: readonly string[],
): readonly string[] {
  const known = new Set(knownConnectionIds)
  const retained = previousScopes.filter(scope => {
    if (!scope.endsWith(':read') || scope === 'metrics:read') return false
    const connectionId = scope.slice(0, -5)
    // 已知连接未勾选 = 用户主动断开，移除其派生 scope；未知历史连接保留，
    // 避免老员工定义被保存时悄悄丢掉仍可能有效的授权。
    return !known.has(connectionId)
  })
  const derived = checkedConnectionIds.map(id => `${id}:read`)
  return [...new Set([...checkedScopes, ...derived, ...retained])].sort()
}

/** 数据范围选项的完整说明行：「中文名（技术标识）· 解释」。词典没有的
 * 范围只给 :read/:write 的人话标签，不虚构含义。 */
export function ownerScopeOption(scope: string): { label: string; description: string } {
  const known = SCOPE_CATALOG[scope]
  if (known) return { label: `${known.name}（${scope}）`, description: known.description }
  return {
    label: ownerScopeLabel(scope),
    description: scope.endsWith(':read')
      ? '允许只读查看该数据范围内的汇总结果，不导出明细'
      : scope.endsWith(':write')
        ? '允许在该数据范围内写入（写入类范围默认关闭，须单独确认）'
        : '自定义范围；含义以企业系统接入时的约定为准',
  }
}

/** 专家卡「数据范围」行：scope 列表先逐条翻译再整体概括——butler 的多条
 * 调度权限合并成一句，普通 scope 原样人话化；重复标签去重。 */
export function ownerScopesSummary(scopes: readonly string[]): string {
  if (scopes.length === 0) return '尚未配置'
  const butler = scopes.filter(scope => scope.startsWith('butler.'))
  const rest = scopes.filter(scope => !scope.startsWith('butler.'))
  const parts = [
    butler.length > 0 ? `智能助手调度权限（${butler.length} 项）` : null,
    ...rest.map(scope => ownerScopeLabel(scope)),
  ].filter((part): part is string => part !== null)
  return [...new Set(parts)].join('、')
}

/** 卡片内 AI 数据说明最多展示 100 个字符：历史生成的长文本也只保留可读的一两句话。 */
export function ownerSummaryDisplayText(text: string, max = 100): string {
  const normalized = text.replace(/\s+/gu, ' ').trim()
  const chars = Array.from(normalized)
  if (chars.length <= max) return normalized
  const head = chars.slice(0, max).join('')
  const boundary = Math.max(
    ...['。', '！', '？', '；', '.', '!', '?', ';'].map(mark => head.lastIndexOf(mark)),
  )
  if (boundary >= Math.floor(max * 0.6)) return head.slice(0, boundary + 1)
  return `${head.replace(/[，,、；;：:\s]+$/u, '')}…`
}

/** 专家卡「最近活动」行：该员工最新会话的 catalog 更新时间（mockup dd 是
 * 时间短语）。没有会话时为「—」。 */
export function ownerEmployeeLastActivity(
  employee: OwnerEmployee,
  sessions: readonly OwnerSessionRow[],
): string {
  const times = sessions
    .filter(session => session.employeeDefinitionId === employee.employeeId)
    .map(session => session.updatedAt)
    .filter((time): time is number => typeof time === 'number')
  if (times.length === 0) return '—'
  const latest = new Date(Math.max(...times))
  if (Number.isNaN(latest.getTime())) return '—'
  const now = new Date()
  const sameDay = latest.getFullYear() === now.getFullYear()
    && latest.getMonth() === now.getMonth() && latest.getDate() === now.getDate()
  const hhmm = `${String(latest.getHours()).padStart(2, '0')}:${String(latest.getMinutes()).padStart(2, '0')}`
  return sameDay ? `${hhmm} 最新会话` : `${latest.getMonth() + 1} 月 ${latest.getDate()} 日 最新会话`
}

export function ownerDraftPermission(
  draft: OwnerButlerDraft,
  data: Pick<OwnerProductData, 'connections' | 'employees'>,
): string {
  const connectionId = typeof draft.payload.connectionId === 'string' ? draft.payload.connectionId : undefined
  const employee = data.employees.find(candidate => candidate.employeeId === draft.resourceId)
  if (draft.kind === 'connection.enable') {
    const connection = data.connections.find(candidate => candidate.connectionId === draft.resourceId)
    return connection?.status === 'enabled'
      ? '连接已处于启用状态'
      : '启用后 AI 员工才可按已授权范围读取该系统；不会自动授予数据权限'
  }
  if (draft.kind === 'employee.publish') {
    return employee
      ? `发布后可按数据范围 ${employee.scopes.join('、') || '尚未配置'} 工作；不会自动绑定连接`
      : '员工定义待核对；不会自动授予数据权限'
  }
  return connectionId
    ? `允许 ${draft.resourceId} 使用 ${connectionId}；仍受 Capability/DataScope 约束`
    : '待确认绑定目标；不会自动授予数据权限'
}

export function ownerDraftChange(
  draft: OwnerButlerDraft,
  data: Pick<OwnerProductData, 'connections' | 'employees'>,
): string {
  const connectionId = typeof draft.payload.connectionId === 'string' ? draft.payload.connectionId : undefined
  if (draft.kind === 'connection.enable') {
    const current = data.connections.find(candidate => candidate.connectionId === draft.resourceId)
    return `连接状态：${ownerStatusLabels.connection[current?.status ?? 'draft']} → 已连接（待真实执行）`
  }
  if (draft.kind === 'employee.publish') {
    const current = data.employees.find(candidate => candidate.employeeId === draft.resourceId)
    return `员工状态：${ownerStatusLabels.employee[current?.status ?? 'draft']} → 运行中（待真实执行）`
  }
  const employee = data.employees.find(candidate => candidate.employeeId === draft.resourceId)
  const attached = employee?.connectionIds ?? []
  return connectionId
    ? `关联系统：${attached.join('、') || '无'} → ${[...attached, connectionId].join('、')}（待真实执行）`
    : '关联系统：待核对 → 本次绑定目标（待真实执行）'
}

export function ownerResultMessage(method: string, result: OwnerOperationResult): string {
  const succeeded = result.status === 'succeeded'
  const reason = result.reason ? ` · ${result.reason}` : ''
  return `${method}：${succeeded ? '已成功执行' : `未确认成功（${result.status}）`}${reason}`
}

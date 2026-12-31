import { useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import type { InjectFace, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type {
  OwnerArchivedSessionRow,
  OwnerEmployee,
  OwnerProductInjected,
  OwnerSessionRow,
} from './product-types.js'
import { getOwnerProduct, subscribeOwnerProduct, runOwnerOperation, setOwnerStatus } from './product-store.js'
import { employeeVersionDrift, prepareEmployeeSession } from './OwnerProductPanels.js'
import { requestComposerFocus } from './composer-focus.js'
import { clearOwnerStatus, publishOwnerStatus, setOwnerSurfaceState } from './surface-state.js'
import { OwnerRailUser } from './OwnerAccountMenu.js'
import { settingsOpenCount, subscribeSettingsOpen } from './settings-signal.js'
import { applyMenuOrder, reorderMenu } from './sidebar-preferences.js'

export type OwnerSidebarProps = PropsRuntime<'sidebar'> & InjectFace<OwnerProductInjected>

// Session-only visual preference: no browser storage in the client bundle.
let sessionMenuOrder: readonly string[] = []

/** Local store subscription (module store; each Slot subtree is separate). */
function useOwnerProduct(): ReturnType<typeof getOwnerProduct> {
  const [snapshot, setSnapshot] = useState(getOwnerProduct)
  useEffect(() => subscribeOwnerProduct(() => setSnapshot(getOwnerProduct())), [])
  return snapshot
}

interface SessionGroup {
  key: string
  label: string
  sessions: readonly OwnerSessionRow[]
}

/** Sessions grouped by AI role (mockup: 会话按角色分组). The butler owns its
 * own group (labelled Boss Agent like the mockup's primary chat role); every
 * other employee's sessions group under that employee's product name. Sessions
 * whose employee definition is unknown to the Owner's employee/list fall into
 * 「其他会话」 rather than being hidden. */
function groupSessions(
  sessions: readonly OwnerSessionRow[],
  employees: readonly OwnerEmployee[],
): SessionGroup[] {
  const names = new Map(employees.map(employee => [employee.employeeId, employee.name]))
  const groups = new Map<string, SessionGroup>()
  for (const session of sessions) {
    const isButler = session.employeeDefinitionId === 'ai-butler'
    const key = isButler ? 'ai-butler' : session.employeeDefinitionId
    const label = isButler
      ? 'Boss Agent'
      : names.get(session.employeeDefinitionId) ?? '其他会话'
    let group = groups.get(key)
    if (group === undefined) {
      group = { key, label, sessions: [] }
      groups.set(key, group)
    }
    ;(group.sessions as OwnerSessionRow[]).push(session)
  }
  const ordered: SessionGroup[] = []
  const butler = groups.get('ai-butler')
  if (butler !== undefined) ordered.push(butler)
  for (const group of groups.values()) {
    if (group.key !== 'ai-butler') ordered.push(group)
  }
  return ordered
}

const strokeProps = {
  fill: 'none',
  stroke: 'currentColor',
  strokeWidth: 1.5,
} as const

/** Linear SVG glyphs copied from the mockup rail (boss-agent-shell.html #nav). */
function NavIcon({ view }: { view: OwnerViewKey }): ReactNode {
  switch (view) {
    case 'owner-overview':
      return <svg viewBox="0 0 24 24" width={18} height={18} {...strokeProps} aria-hidden="true">
        <rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/>
        <rect x="3" y="14" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/>
      </svg>
    case 'conversation':
      return <svg viewBox="0 0 24 24" width={18} height={18} {...strokeProps} aria-hidden="true">
        <path d="M21 15a4 4 0 0 1-4 4H8l-5 3V7a4 4 0 0 1 4-4h10a4 4 0 0 1 4 4z"/><path d="M8 9h8M8 13h5"/>
      </svg>
    case 'owner-experts':
      return <svg viewBox="0 0 24 24" width={18} height={18} {...strokeProps} aria-hidden="true">
        <circle cx="9" cy="8" r="3"/><path d="M3 20c.6-3.4 2.7-5 6-5s5.4 1.6 6 5"/>
        <path d="M16 5.5a3 3 0 0 1 0 5.8M18 15c2 .7 3 2.2 3 5"/>
      </svg>
    case 'owner-systems':
      return <svg viewBox="0 0 24 24" width={18} height={18} {...strokeProps} aria-hidden="true">
        <rect x="3" y="4" width="18" height="6" rx="2"/><rect x="3" y="14" width="18" height="6" rx="2"/>
        <path d="M7 7h.01M7 17h.01"/>
      </svg>
    case 'owner-knowledge':
      return <svg viewBox="0 0 24 24" width={18} height={18} {...strokeProps} aria-hidden="true">
        <path d="M4 5.5A2.5 2.5 0 0 1 6.5 3H20v15.5"/><path d="M6.5 18.5H20V21H6.5A2.5 2.5 0 0 1 4 18.5z"/>
        <path d="M9 8h7M9 11.5h5"/>
      </svg>
    case 'owner-skills':
      return <svg viewBox="0 0 24 24" width={18} height={18} {...strokeProps} aria-hidden="true">
        <path d="M12 3l2.3 4.7 5.2.8-3.8 3.7.9 5.2-4.6-2.5-4.6 2.5.9-5.2L4.5 8.5l5.2-.8z"/>
      </svg>
    case 'owner-plugins':
      return <svg viewBox="0 0 24 24" width={18} height={18} {...strokeProps} aria-hidden="true">
        <path d="M9.5 4.5 5 9l4 4 4-4-3.5-4.5z"/><path d="M14.5 15.5 19 11l-4-4-4 4 3.5 4.5z"/>
        <path d="M4 21h16"/>
      </svg>
  }
}

type OwnerViewKey =
  | 'conversation'
  | 'owner-overview'
  | 'owner-experts'
  | 'owner-systems'
  | 'owner-knowledge'
  | 'owner-skills'
  | 'owner-plugins'

/** Mockup v0.7 §2 nav order and labels（v2.1 提交 2 增补「企业知识」；技能管理规划增补）。 */
const NAV_VIEWS: readonly { key: OwnerViewKey; label: string }[] = [
  { key: 'owner-overview', label: '总览' },
  { key: 'conversation', label: 'Boss Agent' },
  { key: 'owner-experts', label: 'AI 专家' },
  { key: 'owner-skills', label: '技能管理' },
  { key: 'owner-systems', label: '企业系统' },
  { key: 'owner-knowledge', label: '企业知识' },
  { key: 'owner-plugins', label: '插件' },
]

const railStyle: CSSProperties = {
  height: '100%',
  boxSizing: 'border-box',
  display: 'flex',
  flexDirection: 'column',
  background: 'var(--boss-agent-owner-shell-rail)',
  color: 'var(--boss-agent-owner-shell-rail-ink)',
  // 整体顶栏（shell.overlay）占框顶 68px：rail 内容从顶栏下缘开始。
  padding: '18px 12px 14px',
  paddingTop: 'calc(18px + var(--boss-agent-owner-topbar-clearance, 0px))',
  overflow: 'hidden',
  minWidth: 0,
}

const railLabelStyle: CSSProperties = {
  color: 'var(--boss-agent-owner-shell-rail-muted)',
  fontSize: 10,
  letterSpacing: '0.14em',
  padding: '0 12px 8px',
}

const navStyle: CSSProperties = { display: 'grid', gap: 4, position: 'relative' }
const navRowStyle: CSSProperties = { position: 'relative', transition: 'opacity .18s ease' }

const navButtonBase: CSSProperties = {
  width: '100%',
  minHeight: 44,
  border: 0,
  borderRadius: 10,
  background: 'transparent',
  color: '#3d4661',
  display: 'flex',
  alignItems: 'center',
  gap: 11,
  padding: '0 12px',
  textAlign: 'left',
  fontSize: 13,
  fontWeight: 580,
  cursor: 'pointer',
}

// 激活竖条固定用 Boss 绿（mockup .nav-btn.active 的 var(--accent)=#126c63）。
// 不能用 --boss-agent-owner-shell-accent：打开员工会话时 surface 变 employee 会把它
// 重映射成紫色，rail 上六个菜单的竖条颜色就跟着变了。
const NAV_ACTIVE_GLYPH = 'inset 2px 0 0 var(--boss-agent-owner-shell-rail-accent)'

const dividerStyle: CSSProperties = {
  height: 1,
  background: '#e9eaf5',
  margin: '18px 12px',
  flex: 'none',
}

const railTitleStyle: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'space-between',
  gap: 8,
  padding: '0 12px 7px',
  color: 'var(--boss-agent-owner-shell-rail-muted)',
  fontSize: 10,
  letterSpacing: '0.14em',
}

const railTitleButtonStyle: CSSProperties = {
  border: 0,
  background: 'transparent',
  color: '#3d4661',
  fontSize: 11,
  fontWeight: 600,
  padding: '2px 5px',
  borderRadius: 6,
  cursor: 'pointer',
}

const groupScrollStyle: CSSProperties = {
  minHeight: 0,
  overflowY: 'auto',
  paddingRight: 2,
  scrollbarWidth: 'thin',
  scrollbarColor: '#c4c9dc transparent',
}

const groupHeadStyle: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  gap: 8,
  padding: '4px 10px 5px',
  color: '#3d4661',
  fontSize: 11,
  fontWeight: 600,
}

const groupCountStyle: CSSProperties = {
  minWidth: 'auto',
  height: 'auto',
  padding: '2px 6px',
  borderRadius: 10,
  background: '#e9eaf5',
  color: 'var(--boss-agent-owner-shell-rail-muted)',
  fontSize: 10,
}

const groupNewStyle: CSSProperties = {
  width: 24,
  height: 24,
  minHeight: 24,
  marginLeft: 'auto',
  border: '1px solid #e9eaf5',
  borderRadius: 7,
  background: '#fff',
  color: '#101426',
  // ＋用 SVG 而不是全角字符：全角＋的墨迹在其 em 框内天然偏上，字符方案怎么
  // 补偿都量不准；SVG 画十字，几何上就是居中的。
  display: 'grid',
  placeItems: 'center',
  padding: 0,
  cursor: 'pointer',
}

const sessionButtonStyle: CSSProperties = {
  width: '100%',
  minHeight: 38,
  border: 0,
  borderRadius: 8,
  background: 'transparent',
  color: '#626c86',
  padding: '5px 9px 5px 18px',
  display: 'grid',
  // 单列：时间日期已按主用户裁决移除，会话名称独占整行（2026-11-20）。
  gridTemplateColumns: 'minmax(0, 1fr)',
  gap: 6,
  textAlign: 'left',
  cursor: 'pointer',
  fontSize: 11,
}

const sessionNameStyle: CSSProperties = {
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  whiteSpace: 'nowrap',
}

const versionDriftStyle: CSSProperties = {
  gridColumn: '2',
  gridRow: '1',
  border: 0,
  background: 'transparent',
  color: '#975208',
  fontSize: 10,
  padding: '2px 4px',
  borderRadius: 6,
  cursor: 'pointer',
  fontFamily: 'inherit',
  lineHeight: 1.2,
}

/** 归档入口：hover 或聚焦会话行时出现；数据不动，列表里随时可恢复。 */
const archiveEntryStyle: CSSProperties = {
  gridColumn: '2',
  gridRow: '1',
  border: 0,
  background: 'transparent',
  color: 'var(--boss-agent-owner-shell-rail-muted)',
  fontSize: 11,
  padding: '2px 4px',
  borderRadius: 6,
  cursor: 'pointer',
  fontFamily: 'inherit',
  lineHeight: 1,
}

/** 已归档分组（恢复入口）：折叠在会话列表底部，展开后逐条带恢复按钮。 */
const archivedGroupStyle: CSSProperties = {
  marginTop: 4,
  borderTop: '1px solid #e9eaf5',
  paddingTop: 6,
}

const archivedToggleStyle: CSSProperties = {
  width: '100%',
  minHeight: 30,
  border: 0,
  background: 'transparent',
  color: 'var(--boss-agent-owner-shell-rail-muted)',
  fontSize: 11,
  fontWeight: 600,
  display: 'flex',
  alignItems: 'center',
  gap: 7,
  padding: '0 10px',
  cursor: 'pointer',
  textAlign: 'left',
}

const archivedCountStyle: CSSProperties = {
  padding: '1px 6px',
  borderRadius: 10,
  background: '#e9eaf5',
  fontSize: 10,
}

const archivedHintStyle: CSSProperties = {
  margin: 0,
  padding: '2px 10px 4px 18px',
  fontSize: 10,
  color: 'var(--boss-agent-owner-shell-rail-muted)',
  lineHeight: 1.5,
}

const archivedRowStyle: CSSProperties = {
  display: 'grid',
  gridTemplateColumns: 'minmax(0, 1fr) auto',
  alignItems: 'center',
  gap: 6,
  padding: '2px 10px 2px 18px',
}

const archivedNameStyle: CSSProperties = {
  ...sessionNameStyle,
  color: 'var(--boss-agent-owner-shell-rail-muted)',
  fontSize: 11,
}

const restoreEntryStyle: CSSProperties = {
  ...archiveEntryStyle,
  color: '#101426',
}

/** The Owner shell's own left column (Plan One): it shadows the native
 * ui-sidebar root Slot with the mockup v0.7 rail — six-view navigation with
 * linear SVG glyphs and the role-grouped Session list (titles from the native
 * catalog) over real data. Clicking a Session opens it in the Owner
 * conversation surface (the shadowed `conversation` main key). */
function useSettingsOpenSignal(): number {
  const [value, setValue] = useState(settingsOpenCount)
  useEffect(() => subscribeSettingsOpen(() => setValue(settingsOpenCount())), [])
  return value
}

export function OwnerSidebar({
  collapsed, width, useOwnerNavigation, openConversation, selectPanel, toggleSidebar, api, archiveSession, restoreSession,
  openOwnerConversation,
}: OwnerSidebarProps): ReactNode {
  const { data, error } = useOwnerProduct()
  // 顶栏「设置」走内部信号：侧边栏必须订阅计数才会在信号变化时重渲染，
  // 把新的 openSignal 传给账户菜单（只读一次计数会永远停在初始值）。
  const settingsSignal = useSettingsOpenSignal()
  const activePanelId = useOwnerNavigation(info => info.activePanelId)
  const groups = data === null ? [] : groupSessions(data.sessions, data.employees)
  const sessionTotal = groups.reduce((total, group) => total + group.sessions.length, 0)
  const archived = data?.archivedSessions ?? []
  const [directory, setDirectory] = useState<'history' | 'archive' | null>(null)
  const [query, setQuery] = useState('')
  const archivedOpen = directory === 'archive'
  const matches = (name: string): boolean => !directory || name.toLowerCase().includes(query.trim().toLowerCase())
  useEffect(() => { setDirectory(null) }, [settingsSignal, activePanelId, collapsed])
  useEffect(() => { setQuery('') }, [directory])
  const [navViews, setNavViews] = useState(() => applyMenuOrder(NAV_VIEWS, sessionMenuOrder))
  const [dragKey, setDragKey] = useState<string | null>(null)
  const [dropKey, setDropKey] = useState<string | null>(null)
  const navRef = useRef<HTMLElement | null>(null)
  const indicatorRef = useRef<HTMLDivElement | null>(null)

  const activeKey = activePanelId === 'conversation' || activePanelId === null
    ? 'conversation'
    : activePanelId

  const updateIndicator = useCallback((key: string): void => {
    const nav = navRef.current
    const indicator = indicatorRef.current
    if (nav === null || indicator === null) return
    const button = nav.querySelector<HTMLElement>(`[data-nav-key="${key}"]`)
    if (button === null) return
    const buttonRect = button.getBoundingClientRect()
    const navRect = nav.getBoundingClientRect()
    indicator.style.top = `${buttonRect.top - navRect.top}px`
    indicator.style.height = `${buttonRect.height}px`
  }, [])

  useEffect(() => {
    updateIndicator(activeKey)
    const frame = requestAnimationFrame(() => updateIndicator(activeKey))
    const timer = setTimeout(() => updateIndicator(activeKey), 120)
    return () => { cancelAnimationFrame(frame); clearTimeout(timer) }
  }, [activeKey, collapsed, navViews, updateIndicator, width])

  const commitOrder = (next: readonly { readonly key: string }[]): void => {
    sessionMenuOrder = next.map(item => item.key)
    setNavViews(applyMenuOrder(NAV_VIEWS, sessionMenuOrder))
  }

  const dismissDrawer = (): void => {
    setDirectory(null)
    if (!collapsed && window.matchMedia('(max-width: 1100px)').matches) toggleSidebar()
  }
  const navigate = (key: OwnerViewKey): void => {
    if (key === 'conversation') selectPanel(null)
    else selectPanel(key)
    dismissDrawer()
  }

  const openSession = (session: OwnerSessionRow): void => {
    dismissDrawer()
    // 点会话行 = 进入会话开始输入：加载完成后输入框自动获得焦点。
    requestComposerFocus()
    // 2026-11-22 主用户裁决：不设"已冻结/待恢复"状态，以前的会话随时可能继续聊。
    // 旧代会话的映射还留在旧 runtimeGeneration，直接发消息会被 fail-closed 门禁
    // 403，所以一律先静默 session/reconcile 对齐当前代（原生会话还在就续聊，
    // 已被清理的会话自动换绑新原生会话），成功后照常打开。对齐失败才可见报错。
    void runOwnerOperation(async () => {
      await api.request('session/reconcile', { employeeSessionId: session.sessionId })
      await openConversation(session.sessionId)
    })
  }

  if (collapsed) {
    // The occupant owns the compact rail while the column is collapsed.
    return <div data-aurora-rail="" style={{ ...railStyle, alignItems: 'center', padding: '12px 8px', paddingTop: 'calc(12px + var(--boss-agent-owner-topbar-clearance, 0px))' }}>
      <button type="button" className="ai-menu-trigger" aria-label="展开导航" onClick={toggleSidebar}
        style={{ ...navButtonBase, justifyContent: 'center', minHeight: 36, fontSize: 16 }}>
        ≡
      </button>
      <div className="ai-mini-nav" style={{ ...navStyle, width: '100%', marginTop: 8 }}>
        {navViews.map(view => <button key={view.key} type="button"
          aria-label={view.label}
          aria-current={activeKey === view.key ? 'page' : undefined}
          onClick={() => navigate(view.key)}
          style={{ ...navButtonBase, justifyContent: 'center', padding: 0, minHeight: 40,
            ...(activeKey === view.key
              ? { background: 'var(--boss-agent-owner-shell-rail2)', color: '#126c63', boxShadow: NAV_ACTIVE_GLYPH }
              : {}) }}>
          <NavIcon view={view.key} />
        </button>)}
      </div>
      {/* 折叠 rail 的账户入口必须贴底：点击点与左下弹层锚点保持一致。 */}
      <div style={{ marginTop: 'auto', paddingTop: 8 }}>
        <OwnerRailUser api={api} openSignal={settingsSignal} collapsed />
      </div>
    </div>
  }

  return <div data-aurora-rail="" style={{ ...railStyle, width }}
    onClickCapture={event => {
      if (directory && event.target instanceof Element && event.target.closest('[aria-label^="账户："],.ai-account-link')) setDirectory(null)
    }}>
    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, padding: '0 4px 8px', flex: 'none' }}>
      <span style={railLabelStyle}>主导航</span>
      <button type="button" aria-label="收起导航" title="收起导航"
        style={{ width: 28, height: 28, border: 0, borderRadius: 8, background: '#f5f4ff',
          color: '#3d4661', display: 'grid', placeItems: 'center', cursor: 'pointer', flex: 'none' }}
        onClick={toggleSidebar}>
        <svg viewBox="0 0 24 24" width={15} height={15} fill="none" stroke="currentColor" strokeWidth={1.5} aria-hidden="true">
          <path d="M3 6h18M3 12h18M3 18h18"/>
        </svg>
      </button>
    </div>
    <nav ref={navRef} aria-label="Boss Agent 主导航" style={navStyle}>
      <div ref={indicatorRef} aria-hidden="true" style={{
        position: 'absolute', left: 0, right: 0, zIndex: 2, borderRadius: 10,
        background: 'var(--boss-agent-owner-shell-rail2)', boxShadow: NAV_ACTIVE_GLYPH,
        pointerEvents: 'none', transition: 'top .32s cubic-bezier(.2, .8, .2, 1), height .32s ease',
      }} />
      {navViews.map(view => {
        const active = activeKey === view.key
        const isDrag = dragKey === view.key
        const isDrop = dropKey === view.key && dragKey !== null && dragKey !== view.key
        return <div key={view.key} style={{
          ...navRowStyle,
          opacity: isDrag ? 0.42 : 1,
          transform: isDrop ? 'translateY(2px)' : 'none',
        }}
          draggable
          onDragStart={() => setDragKey(view.key)}
          onDragOver={(event) => { event.preventDefault(); if (dragKey !== view.key) setDropKey(view.key) }}
          onDragLeave={() => setDropKey(current => current === view.key ? null : current)}
          onDrop={(event) => {
            event.preventDefault()
            if (dragKey !== null && dragKey !== view.key) commitOrder(reorderMenu(navViews, dragKey, view.key))
            setDragKey(null); setDropKey(null)
          }}
          onDragEnd={() => { setDragKey(null); setDropKey(null) }}>
          <button type="button" data-nav-key={view.key} onClick={() => navigate(view.key)}
            aria-current={active ? 'page' : undefined}
            style={{ ...navButtonBase, position: 'relative', zIndex: 3, background: 'transparent', color: active ? '#126c63' : '#3d4661' }}>
            <NavIcon view={view.key} />
            <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
              transition: 'opacity .18s ease, max-width .28s ease', maxWidth: 160 }}>{view.label}</span>
          </button>
        </div>
      })}
    </nav>

    <div aria-hidden="true" style={dividerStyle} />

    <div style={{ ...railTitleStyle, flex: 'none' }}>
      <span>会话</span>
      <button type="button" aria-label="查看全部会话" style={railTitleButtonStyle}
        onClick={() => setDirectory('history')}>查看全部</button>
    </div>
    <div className={directory ? 'ai-settings ai-directory' : undefined} style={{ ...groupScrollStyle, flex: 1 }} aria-label="按 AI 角色分组的会话列表">
      {directory && <div className="ai-directory-title">
        <button type="button" className="ai-link" onClick={() => setDirectory(null)}>← 返回</button>
        <h1>{archivedOpen ? '已归档' : '全部会话'} · {archivedOpen ? archived.length : sessionTotal}</h1>
        <div className="ai-line">
          <input type="search" placeholder="搜索会话" aria-label="搜索会话" value={query} onChange={e => setQuery(e.target.value)} />
          <button type="button" className="ai-link" onClick={() => setDirectory(archivedOpen ? 'history' : 'archive')}>
            {archivedOpen ? '全部会话' : '已归档'}
          </button>
        </div>
      </div>}
      {error !== '' && <p style={{ margin: 0, padding: '0 10px', color: '#975208', fontSize: 11 }} role="alert">
        会话列表加载失败（{error}）；导航不受影响。
      </p>}
      {error === '' && groups.length === 0 && <p style={{ margin: 0, padding: '0 10px', fontSize: 11, color: 'var(--boss-agent-owner-shell-rail-muted)' }}>
        还没有可显示的会话。
      </p>}
      {!archivedOpen && groups.map(group => <section key={group.key} className="session-group" style={{ marginBottom: 10 }}>
        <div style={groupHeadStyle}>
          <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{group.label}</span>
          <span style={groupCountStyle}>{group.sessions.length}</span>
          <button type="button" aria-label={`新建 ${group.label} 空白会话`} style={groupNewStyle}
            onClick={() => {
              // 分组头 ＋ = 在该组角色下新建会话（2026-11-21 主用户裁决：加号跟随
              // 会话角色走，不是所有加号都开 Boss Agent）。ai-butler 组走
              // openOwnerConversation（startSession 动词在当前工作区创建并显现
              // 空白会话）；专家组强制 session/create：加号意为新建，不能复用
              // 同版本旧会话（2026-11-25：点加号打开旧会话导致旧工具契约）。
              dismissDrawer()
              if (group.key === 'ai-butler') {
                requestComposerFocus()
                openOwnerConversation()
                return
              }
              const employee = (data?.employees ?? []).find(item => item.employeeId === group.key)
              if (employee === undefined) {
                navigate('owner-experts')
                return
              }
              void runOwnerOperation(async () => {
                const session = await prepareEmployeeSession(api, employee, { fresh: true })
                setOwnerStatus(`已新建 ${employee.name} 的独立原生会话`)
                setOwnerSurfaceState('employee-session', employee.name, employee.description || undefined)
                await openConversation(session.sessionId, employee.name, employee.description || undefined)
              })
            }}>
            <svg viewBox="0 0 12 12" width={12} height={12} fill="none" stroke="currentColor" strokeWidth={1.5} strokeLinecap="round" aria-hidden="true">
              <path d="M6 1.5v9M1.5 6h9"/>
            </svg>
          </button>
        </div>
        {group.sessions.map(session => {
          const drift = employeeVersionDrift(session, data?.employees ?? [])
          const name = typeof session.title === 'string' && session.title !== ''
            ? session.title
            : session.employeeDefinitionId === 'ai-butler'
              ? '新会话 · 尚未命名'
              : `未命名 · ${session.employeeDefinitionId} v${session.employeeDefinitionVersion}`
          if (!matches(name)) return null
          const archive = (): void => {
            // native archiveSession 自带确认与运行中拒绝；网关负责落库标记。
            // 失败要说话（会话运行中 / 数据异常），不能让点击像没反应一样。
            void archiveSession(session.sessionId).catch(() => {
              publishOwnerStatus('archive',
                `归档「${name}」没有成功：会话可能正在运行，请等它停下来再试；` +
                '还是不行的话，刷新页面后再试一次。')
              setTimeout(() => clearOwnerStatus('archive'), 6000)
            })
          }
          return <div key={session.sessionId} className="boss-agent-owner-session-row"
            style={{ display: 'grid', gridTemplateColumns: drift ? 'minmax(0, 1fr) auto auto' : 'minmax(0, 1fr) auto' }}>
            <button type="button" onClick={() => openSession(session)}
              aria-label={`打开会话：${name}`}
              style={sessionButtonStyle}>
              <span style={sessionNameStyle}>{name}</span>
            </button>
            {drift && <button type="button" className="boss-agent-owner-session-version-drift"
              aria-label={`把会话升级到最新版本：${name}`}
              title={`当前会话使用旧版角色；升级到 ${data?.employees.find(item => item.employeeId === session.employeeDefinitionId)?.version ?? '最新'} 版，保留会话映射与任务数据`}
              style={{ ...versionDriftStyle, gridColumn: '2' }}
              onClick={() => {
                dismissDrawer()
                const employee = data?.employees.find(item => item.employeeId === session.employeeDefinitionId)
                if (employee === undefined) return
                void runOwnerOperation(async () => {
                  const upgraded = await prepareEmployeeSession(api, employee, { sessionId: session.sessionId })
                  setOwnerStatus(`已将「${name}」升级到 ${employee.name} v${upgraded.employeeDefinitionVersion}；会话映射与任务数据保留。`)
                  await openConversation(upgraded.sessionId, employee.name, employee.description || undefined)
                })
              }}>版本更新</button>}
            <button type="button" className={`boss-agent-owner-session-archive${drift ? ' boss-agent-owner-session-archive-shifted' : ''}`}
              aria-label={`归档会话：${name}`} title="归档（可在会话页恢复）"
              style={{ ...archiveEntryStyle, gridColumn: drift ? '3' : '2' }}
              onClick={archive}>归档</button>
          </div>
        })}
      </section>)}
      {!directory && error === '' && groups.length > 0 && <p style={{
        margin: 0, padding: '2px 10px 0 18px', fontSize: 10,
        color: 'var(--boss-agent-owner-shell-rail-muted)',
      }}>{sessionTotal} 个会话</p>}
      {archivedOpen && <div className="ai-archive-list">

          <p style={archivedHintStyle}>归档的会话都好好存着，随时可以恢复回来。</p>
          {archived.map(session => {
            const name = typeof session.title === 'string' && session.title !== ''
              ? session.title
              : session.employeeDefinitionId === 'ai-butler'
                ? '新会话 · 尚未命名'
                : `未命名 · ${session.employeeDefinitionId} v${session.employeeDefinitionVersion}`
            if (!matches(name)) return null
            const restore = (): void => {
              void restoreSession(session.sessionId).catch(() => {
                publishOwnerStatus('archive',
                  `恢复「${name}」没有成功：请稍等几秒再试一次；` +
                  '还是不行的话，刷新页面后再试。会话数据都还在，不会丢失。')
                setTimeout(() => clearOwnerStatus('archive'), 6000)
              })
            }
            return <div key={session.sessionId} style={archivedRowStyle}>
              <span style={archivedNameStyle}>{name}</span>
              <button type="button" className="boss-agent-owner-session-restore"
                aria-label={`恢复会话：${name}`} title="恢复到会话列表"
                style={restoreEntryStyle}
                onClick={restore}>恢复</button>
            </div>
          })}

      </div>}
    </div>

    <div aria-hidden="true" style={{ ...dividerStyle, margin: '14px 12px' }} />
    {error === '' && archived.length > 0 && <div style={archivedGroupStyle}>
      <button type="button" style={archivedToggleStyle} aria-expanded={archivedOpen}
        onClick={() => setDirectory(archivedOpen ? null : 'archive')}>
        <span>已归档</span><span style={archivedCountStyle}>{archived.length}</span>
      </button>
    </div>}
    <OwnerRailUser api={api} openSignal={settingsSignal} />
  </div>
}

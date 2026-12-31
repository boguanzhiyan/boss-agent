import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import type { SnapshotSelectorHook } from '@deepseek-ai/dsh-client-ui-slots'
import { getOwnerProduct, subscribeOwnerProduct } from './product-store.js'

/* Mockup boss-agent-shell.html 的 68px 顶栏（header.topbar）：brand + 页标题 +
 * 环境状态胶囊 + Owner 身份牌。框架（ui-layout AppFrame）没有
 * 顶栏槽位，但 shell.overlay 是横跨整个框（左右两列之上）的浮层——顶栏注册
 * 进那里：绝对定位吸在框顶，占满全宽；左右两列各自让出 68px 顶部空间。 */

const PAGE_META: Readonly<Record<string, { title: string; sub: string }>> = {
  'owner-skills': { title: '技能管理', sub: '技能包与版本' },
  'owner-plugins': { title: '插件', sub: '插件安装与实例' },
  'owner-overview': { title: '总览', sub: 'AI 能力与工作动态' },
  'owner-experts': { title: 'AI 专家', sub: '业务专家卡片与深层会话' },
  'owner-systems': { title: '企业系统', sub: '连接状态、已授权专家与接入引导' },
  'owner-knowledge': { title: '企业知识', sub: '知识空间、资产与问答（按成员空间隔离）' },
  'owner-approvals': { title: '待我决策', sub: '变更前后与权限影响' },
  'owner-results': { title: '最近结果', sub: '业务结论与来源追溯' },
}

export const OWNER_TOPBAR_HEIGHT = 68

const barStyle: CSSProperties = {
  // shell.overlay 的浮层本身不拦截点击，条目重新开启 pointer events；
  // 顶栏绝对定位吸在框顶，占满全宽（mockup grid-column: 1/-1 的整体顶栏）。
  position: 'absolute',
  top: 0,
  left: 0,
  right: 0,
  height: OWNER_TOPBAR_HEIGHT,
  zIndex: 10,
  boxSizing: 'border-box',
  display: 'flex',
  alignItems: 'center',
  // The static shell aligns the page title with the content column: the brand
  // occupies the rail width, then the normal 24px gap starts the page title.
  gap: 24,
  padding: '0 22px 0 20px',
  borderBottom: '1px solid var(--boss-agent-owner-shell-border)',
  background: 'rgba(255,255,255,.96)',
  backdropFilter: 'saturate(1.2) blur(6px)',
}

const brandStyle: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  gap: 11,
  // ui-layout's live sidebar column is 280px wide and the conversation body
  // is inset another 32px; reserve both so the page title starts at the same
  // x as the conversation text (topbar padding-left 20 + gap 24).
  minWidth: 280 + 32 - 24 - 20,
  flex: 'none',
}

const markStyle: CSSProperties = {
  width: 34,
  height: 34,
  borderRadius: 10,
  background: 'linear-gradient(145deg,#4bd895,#008455)', boxShadow: 'inset 0 1px 3px #ffffff70',
  color: '#fff',
  display: 'grid',
  placeItems: 'center',
  fontWeight: 800,
  fontSize: 17,
}

const brandNameStyle: CSSProperties = { fontSize: 16, fontWeight: 600, lineHeight: 1.2 }
const brandSubStyle: CSSProperties = {
  fontSize: 11,
  color: 'var(--boss-agent-owner-shell-muted)',
  letterSpacing: '0.08em',
  marginTop: -2,
} as const

const pageTitleStyle: CSSProperties = {
  display: 'flex',
  alignItems: 'baseline',
  gap: 12,
  minWidth: 0,
}

const pageTitleStrongStyle: CSSProperties = {
  fontSize: 16,
  color: 'var(--boss-agent-owner-shell-ink)',
  whiteSpace: 'nowrap',
}
const pageTitleSubStyle: CSSProperties = {
  fontSize: 11,
  color: 'var(--boss-agent-owner-shell-muted)',
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  whiteSpace: 'nowrap',
}

const spacerStyle: CSSProperties = { flex: 1 }

const envStyle: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  gap: 7,
  border: '1px solid var(--boss-agent-owner-shell-border)',
  borderRadius: 10,
  padding: '6px 10px',
  background: 'var(--boss-agent-owner-shell-subtle)',
  color: 'var(--boss-agent-owner-shell-ink2)',
  fontSize: 12,
  whiteSpace: 'nowrap',
  flex: 'none',
} as const

const dotStyle: CSSProperties = {
  width: 7,
  height: 7,
  borderRadius: '50%',
  background: 'var(--boss-agent-owner-shell-good)',
  display: 'inline-block',
}

const avatarStyle: CSSProperties = {
  width: 32,
  height: 32,
  borderRadius: '50%',
  background: '#ddfaf0',
  color: 'var(--boss-agent-owner-shell-accent-dark)',
  display: 'grid',
  placeItems: 'center',
  fontWeight: 600,
  fontSize: 12,
}

/** Mockup 顶栏（boss-agent-shell.html header.topbar），渲染进 shell.overlay
 * 浮层——横跨左右两列的整体顶栏。activePanelId 决定页标题；已连接系统数
 * 来自 Owner 商品数据 store；身份牌只作展示——账户菜单（设置/
 * 登出）在左下栏 OwnerRailUser，避免两份弹层。「待我决策」面板的入口保留在
 * 总览面板内的「查看全部/去决策」链接，顶栏不再放决策按钮（2026-12-03 Owner 决策）。 */
export function OwnerTopBar({ usePanelInfo, api }: {
  usePanelInfo: SnapshotSelectorHook<{ readonly activePanelId: string | null }>
  api?: { request<T>(method: string, args?: Record<string, unknown>): Promise<T> }
}): ReactNode {
  const activePanelId = usePanelInfo(info => info.activePanelId)
  const [snapshot, setSnapshot] = useState(getOwnerProduct)
  useEffect(() => subscribeOwnerProduct(() => setSnapshot(getOwnerProduct())), [])
  // 窄面板折叠判定看顶栏自身宽度（右列可能被侧栏挤压到 640px 以下而窗口不窄）。
  const barRef = useRef<HTMLDivElement | null>(null)
  const [narrow, setNarrow] = useState(false)
  useEffect(() => {
    const bar = barRef.current
    if (bar === null) return
    const observer = new ResizeObserver(entries => {
      setNarrow(entries[0].contentRect.width < 640)
    })
    observer.observe(bar)
    return () => observer.disconnect()
  }, [])
  const page = activePanelId === null
    ? { title: 'Boss Agent', sub: '新的空白对话' }
    : PAGE_META[activePanelId] ?? { title: activePanelId, sub: '' }
  const enabled = snapshot.data?.connections.filter(connection => connection.status === 'enabled').length ?? 0

  return <header ref={barRef} style={barStyle} data-boss-agent-owner-topbar="">
    <div style={brandStyle} aria-label="Boss Agent">
      <div style={markStyle} aria-hidden="true">
        <svg width="26" height="26" viewBox="0 0 36 36" fill="currentColor" aria-hidden="true">
      <path d="M4 6Q4 3 7 3H23C35 3 34 17 25 17H14L20 11H10L4 17Z" />
      <path d="M4 22L10 16V25H21L15 31H6Q4 31 4 29Z" />
      <path d="M23 19H28C35 19 33 32 24 32H17L23 26H27L28 24H18Z" />
    </svg>
      </div>
      <div>
        <div style={brandNameStyle}>Boss Agent</div>
        {!narrow && <div style={brandSubStyle}>主用户经营指挥台</div>}
      </div>
    </div>
    <div style={pageTitleStyle}>
      <strong style={pageTitleStrongStyle}>{page.title}</strong>
      {page.sub !== '' && !narrow && <span style={pageTitleSubStyle}>{page.sub}</span>}
    </div>
    <div style={spacerStyle} aria-hidden="true" />
    {!narrow && <div style={envStyle}>
      <span style={dotStyle} aria-hidden="true" />已连接 {enabled} 个系统
    </div>}
    <span aria-hidden="true" style={{ width: 34, flex: "none" }} />
  </header>
}

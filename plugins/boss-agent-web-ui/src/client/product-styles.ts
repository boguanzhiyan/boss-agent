/* Mockup v0.7 presentation tokens for Boss Agent-owned product surfaces (cards,
 * buttons, badges). Boss Agent-owned Slot subtrees only; native Harness UI is never
 * restyled through these. */
export const productStyle = {
  color: 'var(--boss-agent-owner-shell-ink)',
  background: 'var(--boss-agent-owner-shell-canvas)',
  minHeight: '100%',
  boxSizing: 'border-box',
  // 整体顶栏（shell.overlay）占框顶 68px：面板内容从顶栏下缘开始。
  padding: 'calc(24px + var(--boss-agent-owner-topbar-clearance, 0px)) 32px 36px',
  overflowY: 'auto',
} as const

/** 页面内容层（主用户裁决 2026-11-20 留白标准，对齐总览/最近结果分层写法）：
 * section 全宽铺画布背景，内容收进本层 maxWidth 1180 居中——
 * 各页正文左缘一致，全屏宽度下不再出现两侧空白带。 */
export const productViewStyle = {
  maxWidth: 1180,
  margin: '0 auto',
} as const

export const headerStyle = {
  display: 'flex',
  justifyContent: 'space-between',
  alignItems: 'flex-start',
  flexWrap: 'wrap',
  gap: 20,
  marginBottom: 20,
  maxWidth: 1180,
} as const

export const eyebrowStyle = {
  margin: '0 0 5px',
  fontSize: 12,
  fontWeight: 600,
  letterSpacing: '0.13em',
  textTransform: 'uppercase',
  color: 'var(--boss-agent-owner-shell-accent)',
} as const

export const titleStyle = {
  margin: 0,
  fontSize: 'clamp(25px, 4vw, 32px)',
  lineHeight: 1.28,
  letterSpacing: '-0.025em',
} as const

export const introStyle = {
  margin: '7px 0 0',
  maxWidth: 680,
  fontSize: 13,
  lineHeight: '20px',
  color: 'var(--boss-agent-owner-shell-ink2)',
} as const

export const toolbarStyle = {
  display: 'flex',
  flexWrap: 'wrap',
  alignItems: 'center',
  gap: 8,
} as const

export const statusStyle = {
  margin: '0 0 14px',
  padding: '10px 14px',
  borderRadius: 10,
  background: 'var(--boss-agent-owner-shell-subtle)',
  border: '1px solid var(--boss-agent-owner-shell-border)',
  color: 'var(--boss-agent-owner-shell-ink2)',
  fontSize: 12,
  maxWidth: 1180,
} as const

/** Mockup §3.1: three-column card grids（8123 定稿 .system-grid/.employee-grid:
 * repeat(3, minmax(0,1fr))，≤1120px 折两列由外层响应式处理——此处 1180 定宽
 * 内恒为三列）。 */
export const gridStyle = {
  display: 'grid',
  gridTemplateColumns: 'repeat(auto-fill, minmax(min(100%, 296px), 1fr))',
  gap: 14,
  maxWidth: 1180,
} as const

export const cardStyle = {
  background: 'var(--boss-agent-owner-shell-surface)',
  border: '1px solid var(--boss-agent-owner-shell-border)',
  borderRadius: 'var(--boss-agent-owner-shell-radius)',
  // 8123 定稿 .card：普通卡片用轻阴影（--shadow 12px/36px 只给 hero/drawer 用，
  // 主用户裁决 2026-11-20 W5.1/W5.2 视觉对齐第一批 1）。
  boxShadow: 'var(--boss-agent-owner-shell-shadow)',
  padding: 16,
  display: 'flex',
  flexDirection: 'column',
  gap: 12,
  minHeight: 170,
} as const

export const cardHeaderStyle = {
  display: 'flex',
  justifyContent: 'space-between',
  alignItems: 'flex-start',
  gap: 8,
} as const

export const cardTitleStyle = {
  margin: '0 0 3px',
  fontSize: 16,
  lineHeight: '22px',
  fontWeight: 600,
} as const

export const cardDescriptionStyle = {
  margin: 0,
  fontSize: 12,
  lineHeight: '17px',
  color: 'var(--boss-agent-owner-shell-muted)',
  display: '-webkit-box',
  WebkitLineClamp: 2,
  WebkitBoxOrient: 'vertical',
  overflow: 'hidden',
} as const

export const badgeStyle = {
  flex: 'none',
  display: 'inline-flex',
  alignItems: 'center',
  gap: 5,
  borderRadius: 10,
  padding: '3px 8px',
  fontSize: 12,
  fontWeight: 600,
  whiteSpace: 'nowrap',
  border: '1px solid transparent',
} as const

export const badgeToneStyle = {
  enabled: { color: 'var(--boss-agent-owner-shell-good)', background: '#ddfaf0', borderColor: '#cfe7d9' },
  published: { color: 'var(--boss-agent-owner-shell-good)', background: '#ddfaf0', borderColor: '#cfe7d9' },
  draft: { color: 'var(--boss-agent-owner-shell-warn)', background: '#fff3dc', borderColor: '#ebd7b6' },
  disabled: { color: 'var(--boss-agent-owner-shell-bad)', background: '#fff0f4', borderColor: '#eccfcf' },
} as const

/** Mockup .employee-meta：裸网格（无底色边框）。 */
export const detailsStyle = {
  display: 'grid',
  gridTemplateColumns: '68px minmax(0, 1fr)',
  gap: '6px 8px',
  margin: 0,
  fontSize: 12,
  lineHeight: '16px',
} as const

/** Mockup .system-meta：带底色边框的信息盒（企业系统卡用）。 */
export const boxedDetailsStyle = {
  ...detailsStyle,
  padding: 10,
  borderRadius: 10,
  background: 'var(--boss-agent-owner-shell-subtle)',
  border: '1px solid var(--boss-agent-owner-shell-border)',
  alignContent: 'start',
} as const

export const detailLabelStyle = { color: 'var(--boss-agent-owner-shell-muted)' } as const
export const detailValueStyle = {
  margin: 0,
  minWidth: 0,
  color: 'var(--boss-agent-owner-shell-ink2)',
  fontWeight: 600,
} as const

export const buttonStyle = {
  minHeight: 34,
  border: '1px solid var(--boss-agent-owner-shell-border)',
  background: '#fff',
  borderRadius: 12,
  padding: '0 11px',
  color: 'var(--boss-agent-owner-shell-ink2)',
  cursor: 'pointer',
  fontSize: 12,
  fontWeight: 600,
} as const

export const primaryButtonStyle = {
  minHeight: 40,
  boxShadow: '0 4px 14px #00b57422',
  border: 0,
  borderRadius: 18,
  background: 'var(--boss-agent-owner-shell-accent)',
  color: '#fff',
  padding: '0 14px',
  cursor: 'pointer',
  fontSize: 12,
  fontWeight: 600,
} as const

export const detailPanelStyle = {
  ...cardStyle,
  minHeight: 0,
  gap: 16,
  display: 'grid',
  gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 220px), 1fr))',
  maxWidth: 1180,
} as const

export const sectionTitleStyle = {
  margin: 0,
  fontSize: 16,
  fontWeight: 600,
} as const

export const emptyStyle = {
  ...cardStyle,
  minHeight: 0,
  alignItems: 'center',
  justifyItems: 'center',
  textAlign: 'center',
  maxWidth: 1180,
  padding: 28,
} as const

export const navRootStyle = {
  width: '100%',
  display: 'grid',
  gap: 2,
  padding: '0 4px 6px',
  boxSizing: 'border-box',
} as const

export const navButtonStyle = {
  width: '100%',
  border: 0,
  borderRadius: 12,
  background: 'transparent',
  color: '#3d4661',
  cursor: 'pointer',
  display: 'flex',
  alignItems: 'center',
  gap: 9,
  padding: '7px 9px',
  fontSize: 13,
  textAlign: 'left',
} as const

export const navButtonActiveStyle = {
  ...navButtonStyle,
  background: 'var(--boss-agent-owner-shell-rail2)',
  color: '#126c63',
} as const

export const navGlyphStyle = {
  width: 20,
  height: 20,
  flex: 'none',
  display: 'grid',
  placeItems: 'center',
  fontSize: 16,
} as const

export const navCountStyle = {
  marginLeft: 'auto',
  minWidth: 20,
  borderRadius: 10,
  padding: '1px 6px',
  background: 'var(--boss-agent-owner-shell-warn)',
  color: '#fff',
  fontSize: 12,
  textAlign: 'center',
} as const

export const overlayStyle = {
  position: 'absolute',
  right: 22,
  bottom: 22,
  width: 'min(430px, calc(100vw - 80px))',
  maxHeight: 'min(62vh, 620px)',
  overflowY: 'auto',
  pointerEvents: 'auto',
  borderRadius: 16,
  border: '1px solid var(--boss-agent-owner-shell-border)',
  background: 'var(--boss-agent-owner-shell-surface)',
  boxShadow: 'var(--boss-agent-owner-shell-shadow)',
  padding: 16,
  display: 'grid',
  gap: 12,
  color: 'var(--boss-agent-owner-shell-ink)',
  zIndex: 4,
} as const

export const draftCardStyle = {
  border: '1px solid var(--boss-agent-owner-shell-border)',
  borderLeft: '3px solid var(--boss-agent-owner-shell-warn)',
  borderRadius: 12,
  background: '#fffdf8',
  padding: '14px 15px',
  display: 'grid',
  gap: 6,
  fontSize: 13,
  color: 'var(--boss-agent-owner-shell-ink)',
} as const

export const draftTitleStyle = { margin: 0, fontSize: 13, fontWeight: 600 } as const
export const warningStyle = {
  margin: 0,
  color: 'var(--boss-agent-owner-shell-warn)',
  fontSize: 12,
} as const
export const errorStyle = {
  margin: 0,
  color: 'var(--boss-agent-owner-shell-bad)',
  fontSize: 12,
} as const

/* ── 居中弹窗（企业知识 W5.1 定稿 token，2026-11-24 提取共享）：
 * 企业知识（删除空间 / 创建空间）与企业系统（删除连接）的确认弹窗共用一套
 * 遮罩、卡片、头尾与关闭钮，保证两边风格一致。 */
export const modalMaskStyle = {
  position: 'fixed',
  inset: 0,
  zIndex: 30,
  display: 'grid',
  placeItems: 'center',
  background: '#20284538',
  gridTemplateColumns: 'minmax(0, 1fr)',
  padding: 'clamp(10px, 3vw, 24px)',
} as const
export const modalCardStyle = {
  ...cardStyle,
  width: 'min(680px, 94vw)',
  boxSizing: 'border-box',
  maxWidth: '100%',
  maxHeight: '88vh',
  overflowY: 'auto',
  borderRadius: 16,
  margin: 0,
} as const
/** 弹窗头 18px 20px + 底分隔线；与 modalCardStyle（cardStyle padding 16）
 * 配合用负 margin 抵消卡片内边距。 */
export const modalHeadStyle = {
  display: 'flex',
  alignItems: 'flex-start',
  justifyContent: 'space-between',
  gap: 16,
  margin: '-16px -16px 0',
  padding: '18px 20px',
  borderBottom: '1px solid var(--boss-agent-owner-shell-border)',
} as const
export const modalHeadTitleStyle = { margin: 0, fontSize: 18, lineHeight: '24px', fontWeight: 600 } as const
/** 36×36 圆角 9 关闭钮。 */
export const modalCloseStyle = {
  width: 36, height: 36, flex: 'none', border: '1px solid var(--boss-agent-owner-shell-border)',
  borderRadius: 12, background: '#fff', display: 'grid', placeItems: 'center',
  color: 'var(--boss-agent-owner-shell-ink2)', cursor: 'pointer', fontSize: 13, padding: 0,
} as const
/** 弹窗底 borderTop + subtle 底。 */
export const modalFootStyle = {
  display: 'flex',
  gap: 9,
  justifyContent: 'flex-end',
  margin: '0 -16px -16px',
  padding: '14px 20px',
  borderTop: '1px solid var(--boss-agent-owner-shell-border)',
  background: 'var(--boss-agent-owner-shell-subtle)',
  borderRadius: '0 0 var(--boss-agent-owner-shell-radius) var(--boss-agent-owner-shell-radius)',
} as const
export const warnNoteStyle = {
  borderRadius: 18,
  background: '#fbf6e8',
  border: '1px solid var(--boss-agent-owner-shell-border)',
  color: 'var(--boss-agent-owner-shell-ink2)',
  padding: '9px 11px',
  fontSize: 12,
  lineHeight: '17px',
  margin: 0,
} as const

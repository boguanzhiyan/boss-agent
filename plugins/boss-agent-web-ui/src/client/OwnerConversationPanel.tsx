import { modelErrorHint } from './owner-native-settings.js'
import { Brand, Orb } from './Aurora.js'
import { useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import type { InjectFace, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import { MarkdownText } from '@deepseek-ai/dsh-client-ui-primitives'
import type {
  AssistantBlockLike, ConversationSnapshotLike, ConversationViewLike, InputActionsLike,
  InputStateLike, OwnerProductInjected, SessionSnapshotLike, SessionSummaryLike,
  ToolCallBlockLike, ToolResultBlockLike, TurnErrorNodeLike, UserMessageNodeLike,
} from './product-types.js'
import { BUTLER_GUIDES, ButlerGuideCard, butlerChat, clearSeed, currentButlerGuideSession, publishButlerDraft, publishButlerGuide, type ButlerChatSelection, type ButlerGuideKind } from './OwnerButlerChat.js'
import { publishKnowledgeCitation } from './knowledge-citation.js'
import { type SessionStatusMapLike } from './product-types.js'
import { consumeComposerFocus } from './composer-focus.js'
import { consumeSessionRetry, requestSessionRetry } from './session-retry.js'
import { startApprovalDockPolling, stopApprovalDockPolling } from './OwnerApprovalDock.js'

/** Clear the consumed seed so a panel revisit does not re-open the guide. */
function publishClearedSeed(): void {
  clearSeed()
}

export type OwnerConversationPanelProps = PropsRuntime<'main.conversation'>
  & InjectFace<OwnerProductInjected>
  & { renderFactorySlot?: unknown }

/* The session-maybe standard kit (ui-session + ui-conversation merges), re-stated
 * against the plugin's structural mirrors for typing only. The runtime delivers
 * these props to every `main.conversation` occupant. */
interface OwnerConversationStandardProps {
  readonly sessionId: string | undefined
  readonly useSession: <S>(sel: (s: SessionSnapshotLike) => S) => S
  readonly useSessions: <S>(sel: (s: { ids: readonly string[]; byId: Readonly<Record<string, SessionSummaryLike>> }) => S) => S
  readonly useConversation: <S>(sel: (s: { readonly views: ReadonlyMap<string, ConversationViewLike> } | undefined) => S) => S
  readonly useInput: <S>(sel: (s: InputStateLike) => S) => S
  readonly inputActions: InputActionsLike | undefined
  /** 全局标准 prop（GlobalStandardProps 对所有 Slot 注入）：顶栏读当前面板。 */
}

/* Mockup v0.7 #view-butler presentation tokens (boss-agent-shell.html §chat). */

const pageStyle: CSSProperties = {
  color: 'var(--boss-agent-owner-shell-ink)',
  background: 'var(--boss-agent-owner-shell-canvas)',
  minHeight: '100%',
  boxSizing: 'border-box',
  // 整体顶栏（shell.overlay）占框顶 68px：面板内容从顶栏下缘开始。
  padding: 'calc(24px + var(--boss-agent-owner-topbar-clearance, 0px)) 32px 36px',
  overflowY: 'auto',
}

const viewStyle: CSSProperties = { maxWidth: 1180, margin: '0 auto' }

const chatCardStyle: CSSProperties = {
  background: 'var(--boss-agent-owner-shell-surface)',
  border: '1px solid var(--boss-agent-owner-shell-border)',
  borderRadius: 'var(--boss-agent-owner-shell-radius)',
  boxShadow: 'var(--boss-agent-owner-shell-shadow)',
  // view-head 回归后：卡片高度按 68px 顶栏 + view-head 高度 + 上下留白折算。
  height: 'calc(100dvh - 252px)',
  minHeight: 420,
  display: 'flex',
  flexDirection: 'column',
}

const chatHeadStyle: CSSProperties = {
  padding: '13px 16px',
  borderBottom: '1px solid var(--boss-agent-owner-shell-border)',
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'space-between',
  gap: 12,
  flex: 'none',
}

const titleStyle: CSSProperties = {
  margin: 0,
  fontSize: 13,
  display: 'flex',
  alignItems: 'center',
  gap: 8,
  minWidth: 0,
}

const chatRoleStyle: CSSProperties = {
  color: 'var(--ink)',
  fontSize: 'clamp(20px, 2vw, 26px)',
  fontWeight: 700,
  lineHeight: 1.3,
  letterSpacing: '-.025em',
  overflowWrap: 'anywhere',
}

const chatTitleStyle: CSSProperties = {
  color: 'var(--boss-agent-owner-shell-muted)',
  fontSize: 11,
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  whiteSpace: 'nowrap',
}

const chatHeadStateStyle: CSSProperties = {
  display: 'inline-flex',
  alignItems: 'center',
  gap: 7,
  color: 'var(--boss-agent-owner-shell-muted)',
  fontSize: 11,
  flex: 'none',
}

const dotStyle: CSSProperties = {
  width: 8,
  height: 8,
  borderRadius: '50%',
  background: 'var(--boss-agent-owner-shell-good)',
  display: 'inline-block',
}

const dotBusyStyle: CSSProperties = {
  ...dotStyle,
  background: 'var(--boss-agent-owner-shell-warn)',
}

const newSessionBadgeStyle: CSSProperties = {
  color: 'var(--boss-agent-owner-shell-warn)',
  background: '#fff3dc',
  border: '1px solid var(--boss-agent-owner-shell-border)',
  borderRadius: 10,
  padding: '2px 7px',
  fontSize: 10,
  fontWeight: 600,
}

const chatBodyStyle: CSSProperties = {
  flex: 1,
  padding: 16,
  display: 'grid',
  // minmax(0,1fr)：锁列宽下限为 0，长 nowrap 内容（知识引用 snippet 单行
  // ellipsis、代码 args 行）不再把 grid 列撑破导致卡片冲出容器（2026-11-21）。
  gridTemplateColumns: 'minmax(0, 1fr)',
  alignContent: 'start',
  gap: 16,
  // 中性灰阶画布 + 白色回答气泡，保留原有浅色极性。
  background: 'var(--boss-agent-owner-shell-subtle)',
  boxSizing: 'border-box',
  minHeight: 0,
  overflowY: 'auto',
}

const emptyChatStyle: CSSProperties = {
  minHeight: 380,
  height: '100%',
  display: 'flex',
  flexDirection: 'column',
  alignItems: 'center',
  justifyContent: 'center',
  textAlign: 'center',
  padding: '35px 20px',
  gap: 8,
  background: 'var(--boss-agent-owner-shell-subtle)',
}

const emptySymbolStyle: CSSProperties = {
  width: 54,
  height: 54,
  borderRadius: 17,
  background: '#ddfaf0',
  color: 'var(--boss-agent-owner-shell-accent)',
  display: 'grid',
  placeItems: 'center',
  fontSize: 23,
  fontWeight: 600,
  marginBottom: 5,
}

const emptyTitleStyle: CSSProperties = { margin: 0, fontSize: 19 }

const emptyTextStyle: CSSProperties = {
  margin: 0,
  color: 'var(--boss-agent-owner-shell-ink2)',
  fontSize: 12,
  maxWidth: 420,
}

const emptySmallStyle: CSSProperties = {
  color: 'var(--boss-agent-owner-shell-muted)',
  fontSize: 10,
  marginTop: 8,
}

const msgBaseStyle: CSSProperties = {
  maxWidth: '76%',
  padding: '11px 13px',
  borderRadius: 12,
  fontSize: 12,
  boxSizing: 'border-box',
}

const msgUserStyle: CSSProperties = {
  ...msgBaseStyle,
  justifySelf: 'end',
  background: 'linear-gradient(125deg,#f2f1ff,#e8ecff)',
  borderBottomRightRadius: 4,
  color: 'var(--boss-agent-owner-shell-ink)',
  lineHeight: 1.65,
  whiteSpace: 'pre-wrap',
  overflowWrap: 'anywhere',
}

const msgAgentStyle: CSSProperties = {
  ...msgBaseStyle,
  justifySelf: 'start',
  background: '#fff',
  color: 'var(--boss-agent-owner-shell-ink)',
  borderBottomLeftRadius: 4,
  lineHeight: 1.65,
  overflowWrap: 'anywhere',
}

const msgAgentStoppedStyle: CSSProperties = {
  ...msgAgentStyle,
  background: '#f5f2f1',
  color: 'var(--boss-agent-owner-shell-ink2)',
}

const msgAgentErrorStyle: CSSProperties = {
  ...msgAgentStyle,
  background: '#fff0f4',
  color: '#b92d51',
}

const toolStyle: CSSProperties = {
  width: '100%',
  maxWidth: '86%',
  minWidth: 0,
  justifySelf: 'start',
  // 2026-11-21 层级修正：工具/思考卡是次要过程信息，压淡（透明底+更淡边
  // 框）——回答白气泡必须是视觉最重的一层；见 chatBodyStyle 注释。
  border: '1px solid var(--boss-agent-owner-shell-border)',
  borderRadius: 12,
  background: 'transparent',
  padding: '12px 13px',
  boxSizing: 'border-box',
}

const toolHeadStyle: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  gap: 8,
  color: 'var(--boss-agent-owner-shell-accent)',
  fontSize: 12,
  fontWeight: 600,
  marginBottom: 8,
}

const toolTextStyle: CSSProperties = {
  margin: 0,
  color: 'var(--boss-agent-owner-shell-ink2)',
  fontSize: 11,
  overflowWrap: 'anywhere',
}

const sourceStyle: CSSProperties = {
  display: 'flex',
  flexWrap: 'wrap',
  gap: 8,
  marginTop: 9,
  color: 'var(--boss-agent-owner-shell-muted)',
  fontSize: 10,
  fontFamily: 'var(--boss-agent-owner-shell-mono, ui-monospace, monospace)',
}

const systemLineStyle: CSSProperties = {
  margin: 0,
  justifySelf: 'center',
  color: 'var(--boss-agent-owner-shell-muted)',
  fontSize: 10,
  padding: '2px 10px',
  borderRadius: 10,
  background: 'rgba(0,0,0,.03)',
}

const errorBannerStyle: CSSProperties = {
  gridColumn: '1 / -1',
  border: '1px solid var(--boss-agent-owner-shell-border)',
  background: '#fff3dc',
  color: '#8a6220',
  borderRadius: 10,
  padding: '9px 12px',
  fontSize: 11,
  display: 'flex',
  alignItems: 'center',
  gap: 10,
  flexWrap: 'wrap',
}

const retryButtonStyle: CSSProperties = {
  border: '1px solid var(--boss-agent-owner-shell-border)',
  borderRadius: 8,
  background: '#fff',
  color: '#8a6220',
  padding: '4px 10px',
  fontSize: 11,
  fontWeight: 600,
  cursor: 'pointer',
  flex: 'none',
}

const MD_LABELS = {
  code: { copyLabel: '复制', copiedLabel: '已复制' },
  footnotes: '脚注',
} as const

/** Visible text of durable user content blocks (`type`-tagged LLM blocks). */
function textOfUserBlocks(blocks: UserMessageNodeLike['content']): string {
  let text = ''
  for (const block of blocks) {
    if ('type' in block && block.type === 'text' && typeof block.text === 'string') {
      text += (text === '' ? '' : '\n') + block.text
    }
  }
  return text
}

/** Visible text of assistant projection blocks (`kind`-tagged). */
function textOfAssistantBlocks(blocks: readonly AssistantBlockLike[]): string {
  let text = ''
  for (const block of blocks) {
    if (block.kind === 'text' && typeof block.text === 'string') {
      text += (text === '' ? '' : '\n') + block.text
    }
  }
  return text
}

function shortClock(time: number | undefined): string {
  if (typeof time !== 'number' || !Number.isFinite(time) || time <= 0) return ''
  const date = new Date(time)
  if (Number.isNaN(date.getTime())) return ''
  return date.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })
}

/* ── 复制（Harness 同款细节：消息、工具调用参数与结果都能一键复制）──────
 * 原生会话里每个回答旁都有复制动作；本面板接管了对话视图，自己补一份，
 * 免得主用户只能手动选中文字。写剪贴板失败（无权限/非安全上下文）就静默
 * 保持原样，不做假「已复制」。 */
const copyButtonStyle: CSSProperties = {
  border: '1px solid var(--boss-agent-owner-shell-border)',
  borderRadius: 6,
  background: '#fff',
  color: 'var(--boss-agent-owner-shell-ink2)',
  padding: '1px 7px',
  fontSize: 10,
  lineHeight: '16px',
  cursor: 'pointer',
  flex: 'none',
}

const msgMetaStyle: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'flex-end',
  gap: 6,
  marginTop: 6,
  color: 'var(--boss-agent-owner-shell-muted)',
  fontSize: 10,
}

function CopyButton({ text, label = '复制', copiedLabel = '已复制' }: {
  text: string
  label?: string
  copiedLabel?: string
}): ReactNode {
  const [copied, setCopied] = useState(false)
  return <button type="button" style={copyButtonStyle} title={label}
    onClick={() => {
      const clipboard = globalThis.navigator?.clipboard
      if (!clipboard) return
      void clipboard.writeText(text).then(() => {
        setCopied(true)
        setTimeout(() => setCopied(false), 1500)
      }).catch(() => undefined)
    }}>{copied ? copiedLabel : label}</button>
}

/** One Boss Agent tool projection card (mockup .tool). The head names the tool; the
 * source row keeps the UI rule that data provenance and query time share the
 * screen with any value the tool returned. Knowledge searches with a
 * presentation meta render the structured citation card instead (W5.4).
 * 2026-11-21 主用户裁决：工具/引用卡是过程信息，默认折叠成一行摘要（点击
 * 展开全文），用户只关心答案正文；正在执行的卡不折叠（无内容可折叠且
 * 需要看到在跑）。 */
function ToolCard({ root, onOpenCitation }: { root: ToolCallBlockLike; onOpenCitation?: (citationRef: string) => void }): ReactNode {
  const settled = 'kind' in root && root.kind === 'tool-result'
  const citations = settled ? citationsOf(root) : null
  if (settled && citations !== null && !root.isError) {
    return <KnowledgeCitationCard root={root} citations={citations} onOpenCitation={onOpenCitation} />
  }
  const name = settled ? root.call?.name ?? root.callId : 'name' in root ? root.name : root.callId
  const time = shortClock(root.time)
  let excerpt = ''
  let resultText = ''
  if (settled) {
    for (const block of root.content) {
      if ('type' in block && block.type === 'text' && typeof block.text === 'string') {
        resultText = resultText === '' ? block.text : `${resultText}\n${block.text}`
      }
    }
    excerpt = resultText.length > 240 ? `${resultText.slice(0, 240)}…` : resultText
  }
  if (settled) {
    return <CollapsibleCard
      head={`◇ 企业系统工具 · ${name}`}
      headState={root.isError ? 'error' : 'ok'}
      time={time}
      callId={root.callId}
      argsRaw={root.call?.argsRaw}
      copyResult={resultText}
    >
      {excerpt !== '' && <p style={toolTextStyle}>{excerpt}</p>}
      {root.isError && <p style={{ ...toolTextStyle, color: '#c96a5f' }}>工具执行返回错误。</p>}
    </CollapsibleCard>
  }
  // 执行中：不折叠，保持原样（用户需要看到在跑 + args 摘要）
  return <div className="tool" style={toolStyle}>
    <div className="tool-head" style={toolHeadStyle}>
      ◌ 企业系统工具 · {name}
    </div>
    <div className="source" style={sourceStyle}>
      <span>time: 执行中</span>
      <span>call: {root.callId}</span>
    </div>
  </div>
}

/* ── 折叠卡（2026-11-21 主用户裁决：过程信息默认收起）─────────────────
 * 头部一行始终可见：图标+名称+状态+时长摘要；body 默认收起，点击头部
 * 展开（args/callId/全文在展开区）。无动画依赖，纯受控 state。 */
const collapsedHeadStyle: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  gap: 8,
  fontSize: 12,
  fontWeight: 600,
  color: 'var(--boss-agent-owner-shell-accent)',
  cursor: 'pointer',
  userSelect: 'none',
  minWidth: 0,
  flexWrap: 'wrap',
}

const collapsedMetaStyle: CSSProperties = {
  fontWeight: 400,
  fontSize: 10,
  color: 'var(--boss-agent-owner-shell-muted)',
}

const chevronStyle: CSSProperties = {
  display: 'grid',
  placeItems: 'center',
  width: 16,
  height: 16,
  borderRadius: 4,
  background: 'rgba(18, 108, 99, .08)',
  color: 'var(--boss-agent-owner-shell-accent)',
  flex: 'none',
  transition: 'transform .15s ease',
}

function CollapsibleCard({ head, headState, time, callId, argsRaw, copyResult, children, ariaLabel }: {
  head: string
  headState?: 'ok' | 'error'
  time: string
  callId: string
  argsRaw?: string
  /** 完整结果文本（不受 240 字摘要截断影响），展开区提供「复制结果」。 */
  copyResult?: string
  children?: ReactNode
  ariaLabel?: string
}): ReactNode {
  const [open, setOpen] = useState(false)
  const argsExcerpt = argsRaw !== undefined && argsRaw !== ''
    ? (argsRaw.length > 80 ? `${argsRaw.slice(0, 80)}…` : argsRaw)
    : ''
  return <div className="tool" style={toolStyle} aria-label={ariaLabel}>
    <div className="tool-head" style={{ ...collapsedHeadStyle, ...(headState === 'error' ? { color: '#c96a5f' } : {}) }}
      role="button" tabIndex={0}
      aria-expanded={open}
      onClick={() => setOpen(v => !v)}
      onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setOpen(v => !v) } }}>
      {/* 主用户反馈 2026-11-21：折叠状态要有明确视觉信号——主题绿圆底箭头，
          收起朝右（▸），展开旋转 90° 朝下（▾），点击互为反向开合。 */}
      <span style={{ ...chevronStyle, transform: open ? 'rotate(90deg)' : 'rotate(0deg)' }} aria-hidden="true">
        <svg viewBox="0 0 12 12" width={10} height={10} fill="none" stroke="currentColor" strokeWidth={1.6} strokeLinecap="round" strokeLinejoin="round">
          <path d="M4.5 2.5 8 6l-3.5 3.5"/>
        </svg>
      </span>
      <span style={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{head}</span>
      <span style={collapsedMetaStyle}>{headState === 'error' ? '· 出错' : ''}</span>
      <span style={{ marginLeft: 'auto', ...collapsedMetaStyle, flex: 'none' }}>{time === '' ? '执行中' : time}</span>
    </div>
    {open && <>
      {children}
      {(argsRaw !== undefined && argsRaw !== '') || copyResult !== undefined
        ? <div style={{ display: 'flex', gap: 6, marginTop: 8 }}>
          {argsRaw !== undefined && argsRaw !== '' ? <CopyButton text={argsRaw} label="复制调用参数" /> : null}
          {copyResult !== undefined && copyResult !== '' ? <CopyButton text={copyResult} label="复制结果" /> : null}
        </div>
        : null}
      <div className="source" style={sourceStyle}>
        {argsExcerpt !== '' ? <span>args: {argsExcerpt}</span> : null}
        <span>time: {time === '' ? '执行中' : time}</span>
        <span>call: {callId}</span>
      </div>
    </>}
  </div>
}

/* ── W5.4 结构化引用卡片：检索证据可读、可点、可核验 ───────────────
 * 数据走 harness meta 通道（presentationMeta → tool/result 持久化 → 节点
 * 透传），不占 content 文本（240 字符截断不影响）；模型仍读文本输出。
 * 点击引用 → citationRef 解析 → 知识面板详情抽屉定位 chunk（模块级
 * 定位通道，与 butlerChat seed 同构：跨面板、活过 remount）。*/

export interface KnowledgeCitation {
  readonly citationRef: string
  readonly title: string
  readonly version: number
  readonly sectionPath: string | null
  readonly page: number | null
  readonly snippet: string
  readonly channel: 'fts' | 'vector' | 'rrf' | null
}

interface KnowledgeSearchMeta {
  readonly kind: 'knowledge-search'
  readonly citations: readonly KnowledgeCitation[]
  readonly vectorDegraded?: boolean
}

/** Narrow one settled tool result's meta; null keeps the generic card. */
function citationsOf(root: ToolCallBlockLike): KnowledgeSearchMeta | null {
  if (!('kind' in root) || root.kind !== 'tool-result') return null
  const meta = root.meta
  if (typeof meta !== 'object' || meta === null) return null
  const record = meta as Record<string, unknown>
  if (record.kind !== 'knowledge-search' || !Array.isArray(record.citations)) return null
  const citations: KnowledgeCitation[] = []
  for (const raw of record.citations) {
    if (typeof raw !== 'object' || raw === null) continue
    const hit = raw as Record<string, unknown>
    if (typeof hit.citationRef !== 'string' || hit.citationRef === '') continue
    citations.push({
      citationRef: hit.citationRef,
      title: typeof hit.title === 'string' ? hit.title : '',
      version: typeof hit.version === 'number' ? hit.version : 0,
      sectionPath: typeof hit.sectionPath === 'string' ? hit.sectionPath : null,
      page: typeof hit.page === 'number' ? hit.page : null,
      snippet: typeof hit.snippet === 'string' ? hit.snippet : '',
      channel: hit.channel === 'rrf' || hit.channel === 'vector' || hit.channel === 'fts' ? hit.channel : null,
    })
  }
  return { kind: 'knowledge-search', citations, ...(record.vectorDegraded === true ? { vectorDegraded: true } : {}) }
}

const citationCardStyle: CSSProperties = {
  ...toolStyle,
  maxWidth: '100%',
}

const citationRowStyle: CSSProperties = {
  border: '1px solid var(--boss-agent-owner-shell-border)',
  borderRadius: 9,
  background: '#fff',
  padding: '8px 10px',
  marginBottom: 6,
  cursor: 'pointer',
  minWidth: 0,
  overflow: 'hidden',
}

const citationChannelStyle: CSSProperties = {
  fontSize: 10,
  color: 'var(--boss-agent-owner-shell-muted)',
  borderRadius: 10,
  background: 'rgba(0,0,0,.04)',
  padding: '1px 8px',
}

/** 引用来源人话标签（与知识面板首页命中卡同口径）。 */
function citationChannelLabel(channel: KnowledgeCitation['channel']): string {
  return channel === 'rrf' ? '语义+关键词' : channel === 'vector' ? '语义' : channel === 'fts' ? '关键词' : ''
}

function KnowledgeCitationCard({ root, citations, onOpenCitation }: {
  root: ToolResultBlockLike
  citations: KnowledgeSearchMeta
  onOpenCitation?: (citationRef: string) => void
}): ReactNode {
  const time = shortClock(root.time)
  const degraded = citations.vectorDegraded === true
  const argsRaw = root.call?.argsRaw
  // 2026-11-21 主用户裁决：引用卡也算过程信息，默认折叠。查询词留在头部
  // 摘要里，展开后才是可点击的引用行（点击定位知识面板的行为不变）。
  const queryExcerpt = argsRaw !== undefined && argsRaw !== ''
    ? (() => { try { const q = JSON.parse(argsRaw) as { query?: unknown }; return typeof q.query === 'string' ? q.query.slice(0, 40) : '' } catch { return '' } })()
    : ''
  return <CollapsibleCard
    head={`◇ 企业知识引用 · ${citations.citations.length} 条${queryExcerpt !== '' ? ` 「${queryExcerpt}」` : ''}`}
    headState="ok"
    time={time}
    callId={root.callId}
    ariaLabel="知识引用">
    {degraded && <p role="status" style={{ ...toolTextStyle, color: 'var(--boss-agent-owner-shell-warn)', marginBottom: 8 }}>
      语义通道降级：以下为关键词结果，不保证语义召回。
    </p>}
    {citations.citations.length === 0
      ? <p style={toolTextStyle}>知识库未命中相关记录。</p>
      : citations.citations.map(citation => <div key={citation.citationRef}
        style={citationRowStyle} role={onOpenCitation === undefined ? undefined : 'button'}
        tabIndex={onOpenCitation === undefined ? undefined : 0}
        aria-label={`查看引用原文：${citation.title}`}
        onClick={onOpenCitation === undefined ? undefined : () => onOpenCitation(citation.citationRef)}
        onKeyDown={onOpenCitation === undefined ? undefined : (event => {
          if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); onOpenCitation(citation.citationRef) }
        })}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          <span style={{ fontSize: 12, fontWeight: 600, color: 'var(--boss-agent-owner-shell-ink)' }}>
            {citation.title || citation.citationRef}
          </span>
          <span style={{ fontSize: 10, color: 'var(--boss-agent-owner-shell-muted)' }}>v{citation.version}</span>
          {citationChannelLabel(citation.channel) !== ''
            && <span style={citationChannelStyle}>{citationChannelLabel(citation.channel)}</span>}
          <span style={{ fontSize: 10, color: 'var(--boss-agent-owner-shell-muted)' }}>
            {[citation.sectionPath, citation.page !== null ? `P${citation.page}` : ''].filter(Boolean).join(' · ')}
          </span>
          {onOpenCitation !== undefined && <span style={{ marginLeft: 'auto', fontSize: 10, color: 'var(--boss-agent-owner-shell-accent)' }}>查看原文 →</span>}
        </div>
        <p style={{
          margin: '4px 0 0',
          fontSize: 11,
          lineHeight: 1.6,
          color: 'var(--boss-agent-owner-shell-ink2)',
          // 2 行折行截断（-webkit-line-clamp）：制度类文档 snippet 无换行符，
          // 单行 ellipsis 在窄卡里只剩几个字，2 行折行保留可读上下文（2026-11-21）。
          display: '-webkit-box',
          WebkitBoxOrient: 'vertical',
          WebkitLineClamp: 2,
          overflow: 'hidden',
          overflowWrap: 'anywhere',
        }}>
          {citation.snippet}
        </p>
      </div>)}
  </CollapsibleCard>
}

/** Narrow one assembled Chat node to the kinds the Owner flow renders; the
 * remaining machinery kinds (compaction, model-retry, turn-tail, …) stay out
 * of the Owner's conversational surface. Citation clicks publish the locator
 * (module channel, butlerChat-seed precedent) instead of prop-drilling the
 * knowledge panel through the chat node tree. */
/** Citation click: publish the locator (shell wiring navigates to the
 * knowledge panel); a malformed ref stays inert. */
function openKnowledgeCitation(citationRef: string): void {
  publishKnowledgeCitation(citationRef)
}

/** K2-EVAL-02 任务 5 S4 未复核标记（§6）：治理判定呈现投影（读审计，不进
 * 会话日志/模型文本）。verdict.turn 记录本条判定所属 turn；verdict.key 匹配
 * assistant 行的 turn。steered>0 表示本 turn 有被忠实度门 reject 纠偏的前稿
 * （2026-12-11 主用户反馈）：UI 折叠前稿只留摘要，正文以终稿为准。 */
type ReviewVerdictMap = ReadonlyMap<number, { outcome: string; degraded: boolean; reason: string; steered?: number; lastRejectReason?: string }>

function reviewBadgeText(verdict: { outcome: string; degraded: boolean }): string | null {
  if (verdict.outcome === 'pass') return null
  if (verdict.outcome === 'unavailable_high_risk') {
    return '注意：本回答未经复核，以下结论请勿作为执行依据。'
  }
  if (verdict.outcome === 'unavailable') return '未经复核'
  // reject / rejected_final：rejected_final 的回答本体已兜底终止（不呈现为
  // 模型回答），reject（citation 维度不纠偏）呈现提示。
  if (verdict.outcome === 'reject') return '未经复核（引用存疑）'
  return null
}

function renderChatNode(node: { readonly kind: string; readonly anchorSeq: number; readonly data: unknown }, key: string, verdicts: ReviewVerdictMap, finalSteps: ReadonlyMap<number, number>): ReactNode | null {
  switch (node.kind) {
    case 'user':
    case 'steering': {
      const data = node.data as UserMessageNodeLike
      const text = textOfUserBlocks(data.content)
      const time = shortClock((node.data as { readonly time?: number }).time)
      return text === '' ? null
        : <div key={key} className="msg user" style={msgUserStyle}>
          {text}
          <div style={msgMetaStyle}>
            {time !== '' && <span>{time}</span>}
            <CopyButton text={text} />
          </div>
        </div>
    }
    // dsh v0.1.7-rc.1 registers the assistant row as 'assistant-step'
    // (AssistantChatData: status/turn/step/blocks/time), not 'assistant'.
    case 'assistant-step':
    case 'assistant': {
      const data = node.data as {
        readonly status: 'running' | 'settled' | 'interrupted'
        readonly turn?: number
        readonly step?: number
        readonly time?: number
        readonly blocks: readonly AssistantBlockLike[]
      }
      const text = textOfAssistantBlocks(data.blocks)
      if (text === '') return null
      const verdict = data.status === 'settled' && typeof data.turn === 'number'
        ? verdicts.get(data.turn)
        : undefined
      const badge = verdict !== undefined ? reviewBadgeText(verdict) : null
      // 忠实度纠偏折叠（2026-12-11 主用户反馈）：被 reject 的前稿按 step 落在
      // 会话日志里，与终稿共用一个 turn。同一 turn 内只有最大 step 是终稿；
      // 其余前稿呈现为折叠摘要卡（默认收起），展开才可见。steered 记录该 turn
      // 被 reject 的稿数；rejected_final 的回答本体已兜底终止，不在此列。
      const steered = verdict?.steered ?? 0
      const isFinalRow = typeof data.turn !== 'number' || typeof data.step !== 'number'
        || data.step === finalSteps.get(data.turn)
      if (steered > 0 && data.status === 'settled' && !isFinalRow) {
        return <CollapsibleCard key={key} head={`◇ 被拦回答稿（数字未通过忠实度门）`} headState="ok"
          time={shortClock(data.time)} callId={key} ariaLabel="被拦回答折叠">
          <p style={{ ...toolTextStyle, color: 'var(--boss-agent-owner-shell-ink2)' }}>
            本回答中的数字未能在本轮查询结果中溯源，复核门已拦截并要求模型纠正；
            最终回答为复核通过的版本。拦截原因：{verdict?.lastRejectReason || '数字未溯源'}
          </p>
        </CollapsibleCard>
      }
      return <div key={key} className="msg agent"
        style={data.status === 'interrupted' ? msgAgentStoppedStyle : msgAgentStyle}>
        <div className="ai-agent-label"><Brand /></div>
        {/* 2026-11-21 主用户反馈：MarkdownText compact variant 自带
            color: label-tertiary（rgb(129,133,140) 灰），覆盖外层 color——
            它是 CSS Modules 组件（DOM 类名哈希），行内覆盖与字面类选择器
            都不动它；由 shell-presentation 注入 .msg.agent
            [data-markdown-variant] 属性选择器规则拉回正文黑度。 */}
        <div style={{ fontSize: 12, lineHeight: 1.65, color: 'var(--boss-agent-owner-shell-ink)' }}>
          <MarkdownText text={text} streaming={data.status === 'running'}
            labels={MD_LABELS} variant="compact" />
        </div>
        {badge !== null && <div style={{
          marginTop: 6, fontSize: 11, color: '#8a8f98',
          borderTop: '1px solid var(--boss-agent-owner-shell-line, #eceff3)', paddingTop: 4,
        }}>{badge}</div>}
        <div style={msgMetaStyle}>
          {shortClock(data.time) !== '' && <span>{shortClock(data.time)}</span>}
          <CopyButton text={text} />
        </div>
      </div>
    }
    case 'tool-call': {
      const data = node.data as { readonly root: ToolCallBlockLike }
      return <ToolCard key={key} root={data.root} onOpenCitation={openKnowledgeCitation} />
    }
    case 'turn-error': {
      const data = node.data as TurnErrorNodeLike
      const reason = modelErrorHint(data.message, 'conversation')
      return <div key={key} className="msg agent" style={msgAgentErrorStyle}>
        {reason}
      </div>
    }
    default:
      return null
  }
}

/** The Owner conversation body. The transcript, composer, model/permission
 * controls, call statistics, todo/queue dock, and the native approval/question
 * takeovers all come from the NATIVE `conversation.content` factory, which
 * this panel instantiates through `renderFactorySlot` — the same official
 * embedding the upstream subagent sidebar chat uses. Boss Agent replaces only the
 * factory's `views` local slot with the mockup chat-card flow (business
 * bubbles, tool cards, knowledge citations) and mounts the butler approval
 * bar through the native `conversation.input.dock` entry the factory renders
 * above the composer. No Boss Agent-owned composer exists anymore: one declarer per
 * child slot is the Slot system's rule, and `conversation.content` owns these. */
/** The `renderFactorySlot` seat the Slot renderer delivers to every entry
 * (typed against the conversation factory's declared factories). */
type RenderFactorySlot = <F extends keyof import('@deepseek-ai/dsh-client-ui-slots').SlotFactoryMap & string>(
  name: F, props: Record<string, unknown>, options?: { slots?: Record<string, unknown> }) => ReactNode

export function OwnerConversationPanel(raw: OwnerConversationPanelProps): ReactNode {
  const { sessionId, useSession, useSessions, inputActions, renderFactorySlot } =
    raw as OwnerConversationPanelProps & OwnerConversationStandardProps & { renderFactorySlot: RenderFactorySlot }
  // useSessionStatus 是 ui-session 的全局标准 prop：pendingInteraction 挂在这里
  //（不在 useSession 快照里）。提问卡从这张状态图读取。
  const useSessionStatus = (raw as unknown as { useSessionStatus?: <S>(sel: (s: SessionStatusMapLike) => S) => S }).useSessionStatus
  const session = useSession(snapshot => snapshot)
  const pendingInteraction = useSessionStatus?.(state =>
    sessionId === undefined ? undefined : state.get(sessionId)?.pendingInteraction)
  const surface = raw.useOwnerSurface(state => state)
  const running = session?.running === true
  const blankSession = session?.blank === true
  const openState = session?.openState
  const roleLabel = surface.role === 'employee-session'
    ? (surface.employeeName || 'AI 员工')
    : 'Boss Agent'
  // 新会话标题（native catalog 会把上一个选中会话的旧标题带给新空白会话，
  // blank 信号比 catalog 标题更可信）；历史会话用 catalog 的 displayTitle。
  const displayTitle = useSessions(state =>
    sessionId === undefined ? undefined : state.byId[sessionId]?.displayTitle)
  const headline = blankSession ? '新会话 · 尚未命名'
    : displayTitle !== undefined && displayTitle !== '' ? displayTitle : roleLabel
  /** Guided-template seed published by another panel (mockup openGuidedChat);
   * renders the guide card and clears once used or navigated away. */
  const [selection, setSelection] = useState<ButlerChatSelection>(butlerChat.getSnapshot)
  const pageRef = useRef<HTMLElement | null>(null)

  useEffect(() => butlerChat.subscribe(() => setSelection(butlerChat.getSnapshot())), [])
  // Guided-template state lives in the butlerChat store, NOT local useState:
  // the openOwnerConversation verb swaps the main session, which REMOUNTS
  // this panel (native main entry is keyed per session) — local state would
  // reset between the seed publish and the blank reveal, and the card would
  // vanish. The store survives remounts.
  const seed = selection.seed
  // A plain goal lands in the native composer draft for the Owner to review.
  // The openOwnerConversation verb reveals a NEW blank Session, whose input
  // machine binds after this render — apply the draft when the machine
  // arrives, not only at publish time.
  // The seed effect arms the guide / stages the draft in the store, bound to
  // the CURRENT sessionId: the seed verb's own selectPanel(null) mounts this
  // panel on the PREVIOUS history session (hasFlow=true) before the blank
  // reveal — the close/consume effects recognize that armed session and keep
  // the payload alive through it. The store (not local useState) survives
  // the remount; the reactive `guide`/`draft` snapshot fields re-render the
  // blank panel once the reveal lands.
  useEffect(() => {
    if (seed === 'guide:system' || seed === 'guide:expert') {
      publishButlerGuide(seed.slice('guide:'.length) as ButlerGuideKind, sessionId)
      publishClearedSeed()
    }
    else if (seed !== undefined) { publishButlerDraft(seed); publishClearedSeed() }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [seed])
  // Consume the staged draft on the blank conversation's bound input machine.
  // The transient mount on the previous history session must not consume it —
  // a flow surface is not the seeded blank; gate on the blank Session's own
  // signals instead of a rendered-row count (rows now live in the factory's
  // `views` slot, not this panel).
  const storeDraft = selection.draft
  useEffect(() => {
    if (storeDraft === undefined || inputActions === undefined || sessionId === undefined) return
    if (!(session?.blank === true && session?.openState === 'open')) return
    inputActions.setDraft(storeDraft)
    publishButlerDraft(undefined)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [storeDraft, inputActions, sessionId])

  // The staged guide closes when the surface shows a different, real
  // conversation: a history click or a session with real flow. Same
  // armed-session exemption as before — the seed verb's own selectPanel(null)
  // mounts this panel on the previous history session and must keep the guide.
  // Flow-ness mirrors conversationPhase's `active` input (running, or a
  // non-blank session past its first turn, or a begun prompt); rows live in
  // the factory's `views` slot, not this panel.
  useEffect(() => {
    if (sessionId === undefined) return
    if (currentButlerGuideSession() !== sessionId) return
    if (session?.blank === true) return
    const realFlow = session?.running === true || session?.promptAttempted === true
      || (session?.blank === false && session?.awaitingFirstTurn === false)
    if (!realFlow) return
    publishButlerGuide(undefined)
  }, [sessionId, session?.blank, session?.running, session?.promptAttempted, session?.awaitingFirstTurn])

  // The flow's retry button (factory views local slot) publishes its target
  // through the module channel; this panel holds the injected reopen verb.
  useEffect(() => {
    const timer = setInterval(() => {
      const target = consumeSessionRetry()
      if (target !== undefined) raw.reopenSession(target)
    }, 500)
    return () => clearInterval(timer)
  }, [])

  // 焦点归位：从侧栏点进会话时面板先渲染"正在加载会话历史"，加载完
  // （loading→open）重渲染——Owner 刚点出的输入框焦点在这一步被悄悄丢掉。
  // 输入框现在是原生 InputBar 的 Lexical 编辑器（data-composer-input 标记），
  // 会话就绪后把焦点带回它；仅当焦点不在任何输入类控件上时接管。
  useEffect(() => {
    if (session?.openState !== 'open') return
    if (!consumeComposerFocus()) return
    const active = document.activeElement
    const activeIsInput = active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement
      || (active instanceof HTMLElement && active.isContentEditable)
    if (active === null || active === document.body || !activeIsInput) {
      pageRef.current?.querySelector<HTMLElement>('[data-composer-input]')
        ?.focus({ preventScroll: true })
    }
  }, [session?.openState, sessionId])

  // Stick to the newest row while the reader is near the floor.
  // 挂起提问（ask_user_question）：原生 QuestionComposer 接管输入区
  // （conversation.composer chain），状态展示优先于 running。
  const pendingQuestion = (pendingInteraction !== undefined && pendingInteraction !== null
    && (pendingInteraction as { kind?: string }).kind === 'question') as boolean

  // 待决审批草案轮询改走模块级 store（OwnerApprovalDock）：卡片渲染在原生
  // `conversation.input.dock`（todo/queue 同款挂点），本面板只驱动轮询与可见
  // 性——Boss Agent 会话显示，专家会话不显示。授权后的续跑指令由 dock 经
  // injected submitFollowUp 投进本会话的原生提交机器。
  useEffect(() => {
    if (raw.api === undefined) return
    // Boss Agent 会话显示审批 dock；专家会话不显示（轮询即清卡）。
    startApprovalDockPolling(raw.api, surface.role !== 'employee-session', sessionId)
    return () => stopApprovalDockPolling()
  }, [surface.role, raw.api, sessionId])

  // Phase derivation mirrors ConversationMainPanel: the factory takes the
  // same settling/hero/active inputs the native shell computes for it.
  // While a session is still replaying (loading + blank) the hero/docked
  // choice is unknowable — the factory hides its composer seat instead of
  // flashing a wrong layout. Same exemption as the native shell: a summary-
  // blank session lands on the hero regardless.
  const summaryBlank = useSessions(s =>
    sessionId === undefined ? undefined : s.byId[sessionId]?.blank)
  const settling = sessionId !== undefined && openState === 'loading' && summaryBlank !== true
  const hero = sessionId === undefined || (blankSession && (openState === 'open' || summaryBlank === true))
  const phase: 'settling' | 'hero' | 'active' = settling ? 'settling' : hero ? 'hero' : 'active'

  // The butler approval bar rides the NATIVE `conversation.input.dock` list
  // slot — the same seat the native todo/queue dock cards use (rendered by
  // the factory above the composer). A Boss Agent module-level inject here was the
  // boot-failure path: `conversation.content` already declares this child,
  // and one child slot has exactly one declarer. The dock registration is
  // session-scoped, so the component rebinds per session on its own.
  return <section ref={pageRef} data-aurora-page="conversation" aria-label={`${roleLabel}对话`} style={pageStyle}>
    <div style={viewStyle}>
      <section className="chat-card" style={{ ...chatCardStyle, marginTop: 0 }} aria-label="对话卡片">
        <div className="ai-chat-head" style={chatHeadStyle}>
          <h1 style={titleStyle}>
            <span className="chat-role" style={chatRoleStyle} title={blankSession && surface.role !== 'employee-session' ? 'Boss Agent / New conversation' : roleLabel}>{roleLabel}</span>
            <span style={chatTitleStyle}>{headline}</span>
          </h1>
          <span style={chatHeadStateStyle}>
            <span aria-hidden="true" style={running ? dotBusyStyle : dotStyle} />
            <span className="new-session-badge" style={newSessionBadgeStyle}>
              {running ? '回复中' : blankSession ? '新对话' : '历史会话'}
            </span>
            <span>{running && pendingQuestion ? '等你回答' : running ? '正在生成' : openState === 'open' ? '原生会话就绪' : openState === 'error' ? '连接异常' : openState === 'loading' ? '加载中' : '等待会话'}</span>
          </span>
        </div>
        {blankSession && !running && <div className="ai-welcome" aria-hidden="true"><Orb size={118} /><h2>今天，想让我帮你做什么？</h2></div>}
        {/* Native conversation.content factory: owns the transcript seat, the
            hero/active phases, the composer chain (native approval/question
            takeovers, StatsPills, todo/queue docks) and the InputBar. The
            `views` local slot renders the Boss Agent chat-card flow below; the
            approval dock rides `conversation.input.dock`. variant stays
            'main': the Boss Agent card frame supplies its own chrome. */}
        {renderFactorySlot('conversation.content', {
          variant: 'main', phase, hero,
        }, { slots: { views: BossAgentConversationFlow } })}
      </section>
    </div>
  </section>
}

/** Structural props of the factory's `views` local slot (strict session
 * scope): the framework delivers the session standard kit; Boss Agent mirrors stay
 * structural for typing only. */
interface ConversationFlowProps {
  readonly useOwnerSurface: <S>(sel: (s: { readonly role: string; readonly employeeName?: string; readonly status: string }) => S) => S
}

/** The Boss Agent chat-card flow, mounted as the native `conversation.content`
 * factory's `views` local slot (strict session scope). Business bubbles, tool
 * cards, knowledge citations, guide cards, and the review badges render here;
 * everything compositional — composer, docks, takeovers, phases — stays the
 * factory's. */
function BossAgentConversationFlow(raw: ConversationFlowProps): ReactNode {
  const { useSession, useSessions, useConversation, api } =
    raw as ConversationFlowProps & {
      useSession: <S>(sel: (s: SessionSnapshotLike) => S) => S
      useSessions: <S>(sel: (s: { ids: readonly string[]; byId: Readonly<Record<string, SessionSummaryLike>> }) => S) => S
      useConversation: <S>(sel: (s: ConversationSnapshotLike | undefined) => S) => S
      api: OwnerProductInjected['api'] | undefined
    }
  const session = useSession(snapshot => snapshot)
  const chat = useConversation(snapshot =>
    snapshot?.views.get('chat') as ConversationViewLike | undefined)
  const displayTitle = useSessions(state =>
    state.byId[session?.sessionId]?.displayTitle)
  const surface = raw.useOwnerSurface(state => state)

  // K2-EVAL-02 任务 5 S4 未复核标记读路径：settled assistant 行的 turn 集合
  // （stamp）变化且会话空闲时，拉一次审计判定（answer-review/status；旧网关
  // 无此方法时静默无标记）。判定是审计投影，不进会话日志/模型文本（§6）。
  const [verdicts, setVerdicts] = useState<ReviewVerdictMap>(new Map())
  const verdictTurnStamp = useMemo(() => {
    if (chat === undefined) return ''
    const turns: number[] = []
    for (const key of chat.order) {
      const node = chat.nodes.get(key)
      if (node === undefined || (node.kind !== 'assistant-step' && node.kind !== 'assistant')) continue
      const data = node.data as { readonly status?: string; readonly turn?: number }
      if (data.status === 'settled' && typeof data.turn === 'number' && data.turn > 0) turns.push(data.turn)
    }
    return [...new Set(turns)].sort((a, b) => a - b).join(',')
  }, [chat])
  useEffect(() => {
    if (session?.running === true) return
    if (session?.sessionId === undefined || verdictTurnStamp === '') return
    let alive = true
    const load = async (): Promise<void> => {
      try {
        const value = await api?.request<Record<string, { outcome?: string; degraded?: boolean; reason?: string }>>(
          'answer-review/status',
          { sessionId: session.sessionId, turns: verdictTurnStamp.split(',').map(Number) },
        )
        if (!alive || value === undefined) return
        const next = new Map<number, { outcome: string; degraded: boolean; reason: string }>()
        for (const [key, verdict] of Object.entries(value)) {
          const turn = Number(key.split('#')[1] ?? NaN)
          if (!Number.isSafeInteger(turn) || typeof verdict.outcome !== 'string') continue
          next.set(turn, { outcome: verdict.outcome, degraded: verdict.degraded === true, reason: verdict.reason ?? '' })
        }
        setVerdicts(next)
        // D6 发现的落证竞态：复核不可用（超时/故障）时审计落证晚于本次查询，
        // 有 settled turn 查不到判定 → 3 秒后补拉一次（fail-open 留痕不会丢，
        // 只会晚一拍；pass 秒回场景不受影响）。
        const requested = verdictTurnStamp.split(',').map(Number)
        const missing = requested.some(turn => !next.has(turn))
        if (missing && alive) {
          setTimeout(() => { if (alive) void load() }, 3000)
        }
      } catch { /* 旧网关或审计未落：无标记，静默 */ }
    }
    void load()
    return () => { alive = false }
  }, [session?.running, session?.sessionId, verdictTurnStamp])

  // 每 turn 的终稿 step（同一 turn 多个 settled assistant 行时取最大 step）；
  // 忠实度纠偏折叠用它区分「终稿行」与「被拦前稿行」。
  const finalSteps = useMemo(() => {
    const steps = new Map<number, number>()
    if (chat === undefined) return steps
    for (const key of chat.order) {
      const node = chat.nodes.get(key)
      if (node === undefined || (node.kind !== 'assistant-step' && node.kind !== 'assistant')) continue
      const data = node.data as { readonly status?: string; readonly turn?: number; readonly step?: number }
      if (data.status !== 'settled' || typeof data.turn !== 'number' || typeof data.step !== 'number') continue
      const known = steps.get(data.turn)
      if (known === undefined || data.step > known) steps.set(data.turn, data.step)
    }
    return steps
  }, [chat])

  const rows = useMemo(() => {
    if (chat === undefined) return [] as ReactNode[]
    const rows: ReactNode[] = []
    for (const key of chat.order) {
      const node = chat.nodes.get(key)
      if (node === undefined || node.visibility !== 'visible') continue
      const rendered = renderChatNode(node, `${node.anchorSeq}-${String(key)}`, verdicts, finalSteps)
      if (rendered !== null) rows.push(rendered)
    }
    return rows
  }, [chat, verdicts, finalSteps])

  // Local submission echoes (native pendingSubmissions) render as user
  // bubbles until their durable user/message event admits them.
  const echoes = useMemo(() => (session?.pendingSubmissions ?? []).map(echo =>
    <div key={echo.requestId} className="msg user" style={{ ...msgUserStyle, opacity: 0.75 }}>
      {echo.text}
    </div>), [session?.pendingSubmissions])

  // 重新进入会话时直接落到最底部（最新消息处）；之后读者上翻保持原地，
  // 只有本来在底部才继续跟随（逐帧 effect）。
  const bodyAnchor = useRef<HTMLDivElement | null>(null)
  const openState = session?.openState
  const enteredSessionRef = useRef('')
  useEffect(() => {
    const key = `${session?.sessionId ?? ''}:${openState ?? ''}`
    if (enteredSessionRef.current === key) return
    enteredSessionRef.current = key
    if (openState !== 'open') return
    const body = bodyAnchor.current
    if (body !== null) body.scrollTop = body.scrollHeight
  }, [session?.sessionId, openState])
  useEffect(() => {
    const body = bodyAnchor.current
    if (body === null) return
    const nearFloor = body.scrollHeight - body.scrollTop - body.clientHeight < 140
    if (nearFloor) body.scrollTop = body.scrollHeight
  })

  const hasFlow = rows.length > 0 || echoes.length > 0 || session?.promptAttempted === true
  const blankSession = session?.blank === true
  // The guide card shows on a blank surface only; the kind lives in the
  // butlerChat store and survives remounts.
  const guideKindValue: ButlerGuideKind | undefined = hasFlow ? undefined : butlerChat.getSnapshot().guide
  const roleLabel = surface.role === 'employee-session'
    ? (surface.employeeName || 'AI 员工')
    : 'Boss Agent'
  const symbol = roleLabel.slice(0, 1)
  const headline = blankSession ? '新会话 · 尚未命名'
    : displayTitle !== undefined && displayTitle !== '' ? displayTitle : roleLabel
  const retry = (): void => {
    if (session?.sessionId !== undefined) requestSessionRetry(session.sessionId)
  }

  return <div className="chat-body" style={chatBodyStyle} ref={bodyAnchor} data-boss-agent-chat-flow="">
    {openState === 'loading' && <p style={systemLineStyle}>正在加载会话历史…</p>}
    {openState === 'error' && session?.openError !== null && session?.openError !== undefined && (
      <div role="alert" style={errorBannerStyle}>
        <span>会话连接失败（{session.openError.message}）。</span>
        <button type="button" style={retryButtonStyle} onClick={retry}>重试</button>
      </div>
    )}
    {!hasFlow && openState === 'open' && guideKindValue !== undefined && (
      <ButlerGuideCard guide={BUTLER_GUIDES[guideKindValue]} onUse={template => {
        publishButlerGuide(undefined)
        publishButlerDraft(template)
      }} />
    )}
    {!hasFlow && openState === 'open' && guideKindValue === undefined && (
      <div className="empty-chat" style={emptyChatStyle}>
        <div className="symbol" style={emptySymbolStyle} aria-hidden="true">{symbol}</div>
        <h2 style={emptyTitleStyle}>{surface.role === 'employee-session' ? `从 ${roleLabel} 的业务目标开始` : '从这里开始一个新的经营目标'}</h2>
        <p style={emptyTextStyle}>
          可以从一个具体问题开始，比如「帮我整理这份会议记录，列出负责人和截止日期」。
        </p>
        <small style={emptySmallStyle}>首次使用时，请管理员点击账户头像，在「设置 → 大模型」中添加模型服务商。</small>
      </div>
    )}
    {rows}
    {echoes}
    {session?.promptError !== null && session?.promptError !== undefined && (
      <div role="alert" style={errorBannerStyle}>
        <span>消息{session.promptError.op === 'send' ? '发送' : '停止'}失败。{modelErrorHint(session.promptError.error.message, 'conversation')}</span>
      </div>
    )}
  </div>
}

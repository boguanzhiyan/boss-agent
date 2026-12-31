import { useEffect, useState, type CSSProperties, type ReactNode } from 'react'
import type { HostObservable } from '@deepseek-ai/dsh-client-ui-slots'

/* Mockup v0.7 guided conversations (§guides): the two Boss Agent information
 * templates the Boss Agent conversation can be seeded with. Secrets stay out:
 * the templates themselves instruct the Owner to submit credentials through
 * the server-side secure form, never in chat. */
export interface ButlerGuide {
  readonly title: string
  readonly intro: string
  readonly template: string
}

export const BUTLER_GUIDES: Readonly<Record<'system' | 'expert', ButlerGuide>> = {
  system: {
    title: '接入企业系统 · 基本信息模板',
    intro: '请按下面的结构填写。秘密字段不要写进聊天，正式实现应由服务端安全表单单独收集并加密保存。',
    template: `系统名称：
数据源类型：SQLite / HTTP API / SQL View / PostgreSQL / 其他
用途与业务范围：
期望授权的 AI 专家：
允许的数据范围：
访问模式：只读（原型默认）
负责人与启用时间：
备注：密码、令牌、凭据请通过服务端安全表单提交，不要粘贴到对话中`,
  },
  expert: {
    title: '组建 AI 专家 · 基本信息模板',
    intro: '请按下面的结构描述目标。Boss Agent 只生成专家草案，发布与授权仍须 Owner 明确确认。',
    template: `专家名称：
负责业务：
一句话描述：
典型任务：
人格要点（soul.md）：
需要的数据范围：
授权系统：
不应做的事：
备注：发布与绑定系统分别确认，不会自动放权`,
  },
}

/* Which Session the conversation surface is currently showing, and any
 * non-Session content seeded into the composer. Non-secret UI selection
 * state only (id + catalog title projection); the server stays the Session
 * truth source. Empty selection = a new blank conversation. */
export interface ButlerChatSelection {
  sessionId?: string
  title?: string | null
  /** A guided-template goal carried in from another panel (Hero command bar,
   * expert/system guided buttons). Consumed once by the conversation panel. */
  seed?: string
  /** The armed guided-template card (observable: panels re-render on arm and
   * clear). Undefined = no guide card. */
  guide?: ButlerGuideKind
  /** A plain-text goal awaiting the composer (observable: survives the
   * remount the seed verb causes). Consumed once by the conversation panel. */
  draft?: string
}

/** Which guided-template card the conversation surface shows. Lives in the
 * store (not panel useState) because the seed verb swaps the main session,
 * remounting the panel before the blank reveal lands. Cleared when the Owner
 * opens a different conversation with real flow, or on a new-conversation
 * click (a cleared selection closes it). */
export type ButlerGuideKind = 'system' | 'expert'

let guideKind: ButlerGuideKind | undefined = undefined
/** The Session the guide was armed on — the seed verb's own selectPanel(null)
 * mounts the panel on the PREVIOUS history session before the blank reveal;
 * the close effect must not treat that transient flow binding as "the Owner
 * navigated away" and clear the fresh guide. */
let guideSessionId: string | undefined = undefined
/** A plain-text goal waiting for the blank conversation's composer. */
let draftSeed: string | undefined = undefined

export function currentButlerGuideSession(): string | undefined {
  return guideSessionId
}

/* Observability: the guide rides the butlerChat snapshot (the `guide` field)
 * so every panel instance re-renders when it is armed or cleared — a bare
 * module variable alone left the blank panel rendering `undefined` and the
 * card never appearing. The module variables above survive the remount the
 * seed verb causes. */

export function publishButlerGuide(kind: ButlerGuideKind | undefined, sessionId?: string): void {
  guideKind = kind
  guideSessionId = kind === undefined ? undefined : sessionId
  const current = chatSnapshot
  publishButlerChat({ sessionId: current.sessionId, title: current.title, guide: kind, draft: current.draft })
}

/** Stage a plain-text goal for the composer (draft-seed path). */
export function publishButlerDraft(text: string | undefined): void {
  draftSeed = text
  const current = chatSnapshot
  publishButlerChat({ sessionId: current.sessionId, title: current.title, guide: current.guide, draft: text })
}

export function currentButlerDraft(): string | undefined {
  return draftSeed
}

/** Clear a consumed seed, preserving the selection and the armed guide. */
export function clearSeed(): void {
  const current = chatSnapshot
  publishButlerChat({ sessionId: current.sessionId, title: current.title, guide: current.guide, draft: current.draft })
}

let chatSnapshot: ButlerChatSelection = {}
const chatListeners = new Set<() => void>()

export const butlerChat: HostObservable<ButlerChatSelection> = {
  getSnapshot: () => chatSnapshot,
  subscribe(listener) {
    chatListeners.add(listener)
    return () => { chatListeners.delete(listener) }
  },
}

export function publishButlerChat(next: ButlerChatSelection): void {
  if (next.sessionId === chatSnapshot.sessionId && next.title === chatSnapshot.title
    && next.seed === chatSnapshot.seed && next.guide === chatSnapshot.guide
    && next.draft === chatSnapshot.draft) return
  chatSnapshot = next
  for (const listener of [...chatListeners]) listener()
}

/** Carry a goal or guided template into the Boss Agent conversation (the
 * mockup's openChat/#command-form semantics): publish the seed; the shell
 * wiring performs the navigation. */
export function openButlerChat(seed?: string): void {
  publishButlerChat({ ...(seed === undefined ? {} : { seed }) })
}

/** Hook for panels that trigger the open action from outside the conversation
 * surface (overview hero, expert/system guided buttons). The open event is
 * picked up by the shell wiring in index.ts, which performs the layout
 * navigation to the conversation surface. */
export function useOpenButlerChat(): (seed?: string) => void {
  return openButlerChat
}

function useButlerChat(): ButlerChatSelection {
  const [snapshot, setSnapshot] = useState(butlerChat.getSnapshot)
  useEffect(() => butlerChat.subscribe(() => setSnapshot(butlerChat.getSnapshot())), [])
  return snapshot
}

export { useButlerChat }

/* Mockup guided-template card (renderGuide): title + intro + template box +
 * 「填入输入框」. The mockup's per-type connector cards collapse into the
 * template's 数据源类型/专家类型 rows here — the template itself is the
 * guided structure, and the Owner edits it in the composer. */
const guideCardStyle: CSSProperties = {
  width: '100%',
  justifySelf: 'start',
  border: '1px solid #dde5e1',
  borderRadius: 12,
  background: '#fafcfb',
  padding: '13px 15px',
  boxSizing: 'border-box',
}

const guideTitleStyle: CSSProperties = {
  margin: '0 0 6px',
  fontSize: 12,
  fontWeight: 600,
  color: 'var(--boss-agent-owner-shell-accent)',
}

const guideIntroStyle: CSSProperties = {
  margin: '0 0 9px',
  fontSize: 11,
  lineHeight: 1.55,
  color: 'var(--boss-agent-owner-shell-ink2)',
}

const guideTemplateStyle: CSSProperties = {
  margin: 0,
  padding: '9px 11px',
  borderRadius: 9,
  border: '1px dashed #c5cbc5',
  background: '#fff',
  color: 'var(--boss-agent-owner-shell-ink2)',
  fontSize: 11,
  lineHeight: 1.7,
  fontFamily: 'var(--boss-agent-owner-shell-mono, ui-monospace, monospace)',
  whiteSpace: 'pre-wrap',
  overflowWrap: 'anywhere',
  maxHeight: 220,
  overflowY: 'auto',
}

const guideActionsStyle: CSSProperties = {
  display: 'flex',
  gap: 8,
  marginTop: 10,
  alignItems: 'center',
}

const guideUseButtonStyle: CSSProperties = {
  border: '1px solid var(--boss-agent-owner-shell-border)',
  borderRadius: 8,
  background: '#fff',
  color: 'var(--boss-agent-owner-shell-ink2)',
  padding: '5px 11px',
  fontSize: 11,
  fontWeight: 600,
  cursor: 'pointer',
}

const guideNoteStyle: CSSProperties = {
  margin: 0,
  color: 'var(--boss-agent-owner-shell-muted)',
  fontSize: 10,
}

/** The guided-template card shown in a blank conversation when a panel
 * opened the guided flow. 「填入输入框」 writes the template into the native
 * draft — the Owner edits and sends it through the normal submission chain;
 * nothing is auto-submitted. */
export function ButlerGuideCard({ guide, onUse }: {
  guide: ButlerGuide
  onUse: (template: string) => void
}): ReactNode {
  return <div className="chat-template" style={guideCardStyle}>
    <h3 style={guideTitleStyle}>◇ {guide.title}</h3>
    <p style={guideIntroStyle}>{guide.intro}</p>
    <pre style={guideTemplateStyle}>{guide.template}</pre>
    <div style={guideActionsStyle}>
      <button type="button" style={guideUseButtonStyle}
        onClick={() => onUse(guide.template)}>填入输入框</button>
      <p style={guideNoteStyle}>填入后可编辑；发送仍由你确认，Boss Agent 据此生成草案。</p>
    </div>
  </div>
}

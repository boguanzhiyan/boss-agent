import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import type { InjectFace, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import {
  ownerDraftLabels, ownerDraftPermission, ownerDraftResourceLabel,
  type OwnerButlerDraft, type SessionSnapshotLike, type SessionStatusMapLike,
} from './product-types.js'
import type { OwnerProductInjected } from './product-types.js'
import { ownerErrorText } from './api.js'
import { publishOntologyWithRenewal } from './ontology-publish.js'
import { reload as reloadOwnerProduct, setOwnerStatus } from './product-store.js'
import {
  addedCardKeys, canSubmitConnectionResume, connectionResumeInstruction, flowsForSession,
} from './approval-resume.js'

/* 待办审批栏（mockup 方案④）：智能助手提交的接入/发布草案以卡片形式钉在原生
 * 输入框上方。挂点是原生 `conversation.input.dock`（与 todo/queue dock 同一
 * 列表 Slot）——由 ui-conversation 的 conversation.content 工厂渲染，不在
 * 消息滚动区里，轮询出卡片时一定看得见（2026-11-24 主用户「待处理事项一个都
 * 没看到」实测的修正）。决策状态放在模块级 store：面板与 dock 是两个 Slot
 * 子树，React context 不跨。 */

/** Observable approval state shared by the conversation flow (scroll hint)
 * and the native input dock (cards). Non-secret UI projection only. */
export interface OntologyPublishFlow {
  readonly connectionId: string
  readonly step: string
  readonly createdBy?: string
  readonly publishReady?: boolean
  readonly publishIssues?: readonly string[]
  readonly publishWarnings?: readonly string[]
}

/** A transient backend failure must not erase already-visible approval cards. */
export interface ApprovalCards {
  readonly drafts: readonly OwnerButlerDraft[]
  readonly publishFlows: readonly OntologyPublishFlow[]
  readonly confirmationCards: readonly OwnerPendingConfirmationCard[]
}

export interface ApprovalDockState extends ApprovalCards {
  readonly loadFailed: boolean
  readonly busy: boolean
  readonly message: string | undefined
  /** Boss Agent conversations only; employee sessions show no butler drafts. */
  readonly visible: boolean
}

const EMPTY_CARDS: ApprovalCards = { drafts: [], publishFlows: [], confirmationCards: [] }
const FAILURE_NOTICE_AFTER = 3
const FAILURE_POLL_INTERVAL_MS = 12_000
const HEALTHY_POLL_INTERVAL_MS = 3_000

const listeners = new Set<() => void>()
let state: ApprovalDockState = {
  ...EMPTY_CARDS, loadFailed: false, busy: false, message: undefined, visible: false,
}

/** 每个 (session, connection) 最多自动续跑一次；checking 防止 effect/StrictMode 重入。 */
type ResumeStatus = 'queued' | 'checking' | 'submitted' | 'done'
interface ConnectionResumeRequest {
  readonly sessionId: string
  readonly connectionId: string
  status: ResumeStatus
}
const connectionResumes = new Map<string, ConnectionResumeRequest>()

function resumeKey(sessionId: string, connectionId: string): string {
  return `${sessionId}\u0000${connectionId}`
}

export function queueConnectionResume(sessionId: string, connectionId: string): void {
  const key = resumeKey(sessionId, connectionId)
  const existing = connectionResumes.get(key)
  if (existing !== undefined && existing.status !== 'done') return
  connectionResumes.set(key, { sessionId, connectionId, status: 'queued' })
}

interface OwnerPendingConfirmationCard {
  readonly confirmationId: string
  readonly action: 'data.scope.publish' | 'data.scope.revoke'
  readonly resourceId: string
  readonly status: 'pending' | 'approved'
  readonly display: Readonly<Record<string, string | number | readonly string[]>>
}

export const approvalDock: { getSnapshot(): ApprovalDockState; subscribe(listener: () => void): () => void } = {
  getSnapshot: () => state,
  subscribe(listener) {
    listeners.add(listener)
    return () => { listeners.delete(listener) }
  },
}

function publish(next: ApprovalDockState): void {
  state = next
  for (const listener of [...listeners]) listener()
}

export function setApprovalDockVisible(visible: boolean): void {
  if (state.visible === visible) return
  publish({ ...state, visible })
}

type OwnerApi = OwnerProductInjected['api']

/** Poll butler drafts + publish flows. Lives outside React: any surface can
 * drive it, and a poll does not die with a remount. Caller re-runs it per
 * role change; the interval self-clears on replace. */
let pollTimer: ReturnType<typeof setInterval> | undefined
let pollAlive = false
let pollGeneration = 0
let loadInFlight = false
let refreshNow: (() => void) | undefined
let removeFocusListeners: (() => void) | undefined

function stopPolling(): void {
  pollAlive = false
  pollGeneration += 1
  loadInFlight = false
  if (pollTimer !== undefined) clearInterval(pollTimer)
  pollTimer = undefined
  refreshNow = undefined
  removeFocusListeners?.()
  removeFocusListeners = undefined
}

/** Surface-facing stop: the conversation panel's cleanup on unmount/role swap. */
export function stopApprovalDockPolling(): void {
  stopPolling()
}

/** 审批操作后立即刷新，不必等下一次轮询。 */
export function refreshApprovalDock(): void {
  refreshNow?.()
}

export function startApprovalDockPolling(api: OwnerApi, visible: boolean, sessionId?: string): void {
  stopPolling()
  setApprovalDockVisible(visible)
  if (!visible) {
    publish({ ...state, ...EMPTY_CARDS, loadFailed: false, message: undefined })
    return
  }
  pollAlive = true
  // 会话切换会重启轮询：先清掉上一会话的卡片和状态行，避免新会话短暂挂着旧待办。
  publish({ ...state, ...EMPTY_CARDS, message: undefined })
  const generation = pollGeneration
  let knownCardKeys: string[] = []
  let consecutiveFailures = 0
  const cardKeys = (next: ApprovalCards): string[] => [
    ...next.drafts.map(draft => `draft:${draft.draftId}`),
    ...next.publishFlows.map(flow => `publish:${flow.connectionId}`),
    ...next.confirmationCards.map(card => `confirmation:${card.confirmationId}`),
  ]
  const publishCards = (patch: Partial<ApprovalDockState>): void => {
    const next = { ...state, ...patch }
    const keys = cardKeys(next)
    const hasNewStageCard = addedCardKeys(knownCardKeys, keys).length > 0
    knownCardKeys = keys
    publish({ ...next, message: hasNewStageCard ? undefined : next.message })
  }
  const load = async (): Promise<void> => {
    if (!pollAlive || generation !== pollGeneration || loadInFlight) return
    loadInFlight = true
    try {
      try {
        const result = await api.request<{ drafts: readonly OwnerButlerDraft[] }>('butler/state')
        if (!pollAlive || generation !== pollGeneration) return
        consecutiveFailures = 0
        if (pollTimer !== undefined) clearInterval(pollTimer)
        pollTimer = setInterval(() => { void load() }, HEALTHY_POLL_INTERVAL_MS)
        publishCards({
          drafts: result.drafts.filter(draft => draft.status === 'draft'),
        })
        publish({ ...approvalDock.getSnapshot(), loadFailed: false })
      } catch {
        // 单次网关抖动很常见：连续失败 N 次才提示，并退避到 12s，避免输入框上方闪烁。
        // 失败时保留上一轮卡片，不能把已出现的审批卡擦掉。
        consecutiveFailures += 1
        if (pollAlive && generation === pollGeneration) {
          if (pollTimer !== undefined) clearInterval(pollTimer)
          pollTimer = setInterval(() => { void load() }, FAILURE_POLL_INTERVAL_MS)
          publish({ ...state, loadFailed: consecutiveFailures >= FAILURE_NOTICE_AFTER })
        }
      }
      try {
        const flows = await api.request<readonly OntologyPublishFlow[]>('integration/flows')
        if (pollAlive && generation === pollGeneration) {
          publishCards({
            publishFlows: flowsForSession(flows, sessionId).filter(flow => flow.step === 'mapping-proposed'),
          })
        }
      } catch { /* 接入服务未装配或不可达：静默，下轮再试 */ }
      try {
        const cards = await api.request<readonly OwnerPendingConfirmationCard[]>('confirmation/pending')
        if (pollAlive && generation === pollGeneration) publishCards({ confirmationCards: cards })
      } catch { /* 无待确认卡或旧版本网关：静默，下轮再试 */ }
    } finally {
      if (generation === pollGeneration) loadInFlight = false
    }
  }
  refreshNow = () => { void load() }
  void load()
  // 模型可能在工具返回后立刻发问询卡；3s 轮询让审批卡先到，避免 Owner 面对
  // 两张在问同一件事的卡。窗口重新可见/聚焦时也立即刷新。
  pollTimer = setInterval(() => { void load() }, HEALTHY_POLL_INTERVAL_MS)
  if (typeof window !== 'undefined') {
    const onFocus = (): void => { void load() }
    const onVisibility = (): void => {
      if (document.visibilityState === 'visible') void load()
    }
    window.addEventListener('focus', onFocus)
    document.addEventListener('visibilitychange', onVisibility)
    removeFocusListeners = () => {
      window.removeEventListener('focus', onFocus)
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }
}

/** Decide one draft. Needs the session-scoped input machine: an approved
 * connection.enable continues the onboarding flow in the same conversation
 * through the NATIVE submit verb (the same path the Owner's own send uses). */
export function decideApprovalDraft(
  api: OwnerApi,
  draftId: string,
  approved: boolean,
  onConnectionApproved?: (connectionId: string) => void,
): void {
  if (state.busy) return
  const draft = state.drafts.find(item => item.draftId === draftId)
  publish({ ...state, busy: true })
  void (async () => {
    try {
      await api.request('butler/draft/decide', { draftId, approved })
      const next = await api.request<{ drafts: readonly OwnerButlerDraft[] }>('butler/state')
      publish({ ...state, drafts: next.drafts.filter(item => item.status === 'draft') })
      // 决策也要广播给别的面板（待我决策 / 企业系统）：它们订阅同一份产品数据，
      // 不重读就会继续显示已决的卡（2026-11-24 实测）。
      await reloadOwnerProduct().catch(() => undefined)
      if (approved && draft?.kind === 'connection.enable') {
        const connectionId = draft.resourceId
        // 只登记一次续跑。真正提交要等当前 turn 和提问卡都结束，并由 effect
        // 读取最新 flow step；否则会在旧 turn 后排队重复 discover/mapping。
        onConnectionApproved?.(connectionId)
        const message = onConnectionApproved === undefined
          ? '已授权，智能助手可以继续了。'
          : '已授权，等当前回复结束后自动继续；不会重复执行已完成步骤。'
        publish({ ...state, message })
        setOwnerStatus(message)
        refreshApprovalDock()
        return
      }
      const message = approved ? '已授权，智能助手可以继续了。' : '已拒绝。如需重试，请让智能助手修改后重新提交。'
      publish({ ...state, message })
      setOwnerStatus(message)
      refreshApprovalDock()
    } catch {
      publish({ ...state, message: '审批没有成功，请稍候再试一次。' })
    } finally {
      publish({ ...state, busy: false })
    }
  })()
}

/* ── 卡片样式（原对话面板 InlineApprovalCards/OntologyPublishCard 迁入）── */

const cardStyle: CSSProperties = {
  border: '1px solid var(--boss-agent-owner-shell-border)',
  borderLeft: '3px solid #126c63',
  background: '#effcf8',
  borderRadius: 10,
  padding: '10px 14px',
  fontSize: 12,
  display: 'grid',
  gap: 6,
}

const titleStyle: CSSProperties = {
  margin: 0,
  fontSize: 13,
  fontWeight: 600,
  color: '#00754c',
}

const metaStyle: CSSProperties = {
  margin: 0,
  color: 'var(--boss-agent-owner-shell-ink2)',
}

const buttonRowStyle: CSSProperties = {
  display: 'flex',
  gap: 8,
  marginTop: 4,
  flexWrap: 'wrap',
}

const primaryButtonStyle: CSSProperties = {
  border: '1px solid var(--boss-agent-owner-shell-border)',
  borderRadius: 16,
  background: '#126c63',
  color: '#fff',
  padding: '5px 14px',
  fontSize: 12,
  fontWeight: 600,
  cursor: 'pointer',
}

const secondaryButtonStyle: CSSProperties = {
  border: '1px solid var(--boss-agent-owner-shell-border)',
  borderRadius: 16,
  background: '#fff',
  color: 'var(--boss-agent-owner-shell-ink2)',
  padding: '5px 14px',
  fontSize: 12,
  cursor: 'pointer',
}

const dockStyle: CSSProperties = {
  display: 'grid',
  gap: 8,
  maxWidth: 'var(--dsh-composer-card-max-width, 920px)',
  width: '100%',
  margin: '0 auto',
  padding: '0 var(--dsh-composer-side-clearance, 16px)',
  boxSizing: 'border-box',
}

const systemLineStyle: CSSProperties = {
  margin: 0,
  color: 'var(--boss-agent-owner-shell-muted)',
  fontSize: 11,
}

/** 对话流内的待决审批卡：数据来自 butler/state 轮询，决策走 butler/draft/decide。 */
function InlineApprovalCards({ drafts, busy, decide }: {
  drafts: readonly OwnerButlerDraft[]
  busy: boolean
  decide: (draftId: string, approved: boolean) => void
}): ReactNode {
  return <div role="region" aria-label="待你确认的事项" style={{ display: 'grid', gap: 10 }}>
    {drafts.map(draft => <article key={draft.draftId} style={cardStyle}>
      <p style={titleStyle}>需要你确认：{ownerDraftLabels[draft.kind]}</p>
      <p style={metaStyle}>对象：{ownerDraftResourceLabel(draft)}</p>
      <p style={metaStyle}>{ownerDraftPermission(draft, { connections: [], employees: [] })}</p>
      <div style={buttonRowStyle}>
        <button type="button" style={primaryButtonStyle} disabled={busy}
          onClick={() => decide(draft.draftId, true)}>授权</button>
        <button type="button" style={secondaryButtonStyle} disabled={busy}
          onClick={() => decide(draft.draftId, false)}>拒绝</button>
      </div>
    </article>)}
  </div>
}

/** 行级查看范围确认卡：展示 Boss Agent 生成的范围草案，Owner 只点一次。 */
function DataScopeConfirmationCard({ api, card, onDone }: {
  api: OwnerApi
  card: OwnerPendingConfirmationCard
  onDone: (message: string) => void
}): ReactNode {
  const [working, setWorking] = useState(false)
  const display = card.display
  const values = Array.isArray(display['allowedValues']) ? display['allowedValues'].join('、') : ''
  const label = card.action === 'data.scope.revoke' ? '撤销查看范围' : '发布查看范围'
  const decide = (approved: boolean): void => {
    if (working) return
    setWorking(true)
    void (async () => {
      try {
        if (approved) {
          const issued = await api.request<{ nonce: string }>('confirmation/nonce', {
            confirmationId: card.confirmationId,
          })
          await api.request('confirmation/approve', {
            confirmationId: card.confirmationId,
            nonce: issued.nonce,
          })
          onDone('查看范围已确认，智能助手可以继续发布或撤销。')
        } else {
          await api.request('confirmation/revoke', { confirmationId: card.confirmationId })
          onDone('已取消这次查看范围确认。')
        }
      } catch (error) {
        const detail = ownerErrorText(error)
        onDone(detail === 'owner-request-failed' ? '确认没有完成，请稍候重试。' : `确认没有完成：${detail}`)
      } finally {
        setWorking(false)
      }
    })()
  }
  return <article style={cardStyle}>
    <p style={titleStyle}>需要你确认：{label}</p>
    <p style={metaStyle}>专家：{String(display['employeeName'] ?? card.resourceId)}</p>
    <p style={metaStyle}>连接：{String(display['connectionName'] ?? '')}</p>
    <p style={metaStyle}>实体：{String(display['entityName'] ?? '')}</p>
    <p style={metaStyle}>范围字段：{String(display['scopeProperty'] ?? '')}</p>
    <p style={metaStyle}>允许值：{values || '全部'}</p>
    <p style={metaStyle}>本体版本：{String(display['ontologyVersion'] ?? '')}</p>
    <div style={buttonRowStyle}>
      <button type="button" style={primaryButtonStyle} disabled={working}
        onClick={() => decide(true)}>{working ? '提交中…' : '确认发布'}</button>
      <button type="button" style={secondaryButtonStyle} disabled={working}
        onClick={() => decide(false)}>取消</button>
    </div>
  </article>
}

/* 本体发布确认卡（integration/publish-ontology 面板链）：智能助手提交 14 实体映射
 * 草案后流程停在 mapping-proposed，治理状态只能由 Owner 明确批准推进。这里在
 * 输入框上方的 dock 里直接出卡——确认走 confirmation/request(ontology.publish)
 * → approve → integration/publish-ontology（消费回执发布候选本体），与连接启用
 * 同一套确认安全机制；哈希不出面板、不经对话明文。 */
function OntologyPublishCard({ api, connectionId, busy, publishReady, publishIssues = [], publishWarnings = [], onDone }: {
  api: OwnerApi
  connectionId: string
  busy: boolean
  publishReady?: boolean
  publishIssues?: readonly string[]
  publishWarnings?: readonly string[]
  onDone: (message: string) => void
}): ReactNode {
  const [working, setWorking] = useState(false)
  const ready = publishReady !== false
  // R14：出卡时后端给出覆盖披露（结构覆盖不完整 / 探针预算耗尽）。有披露时先停在
  // 本卡把事实摆出来，等 Owner 再点一次才批准——披露不能藏在批准之后。
  const [pendingCard, setPendingCard] = useState<{
    confirmationId: string
    nonce: string
    disclosures: readonly string[]
  } | null>(null)
  const publish = (card?: {
    confirmationId: string
    nonce: string
    disclosures: readonly string[]
  }): void => {
    if (working || !ready) return
    setWorking(true)
    void (async () => {
      try {
        const outcome = await publishOntologyWithRenewal(api, connectionId, card)
        if (outcome.kind === 'disclosures') {
          setPendingCard({ ...outcome.challenge, disclosures: outcome.disclosures })
          return
        }
        const result = outcome.result
        const coverageNote = result.verification && !result.verification.complete
          ? `注意：本次发布的数据面验证不完整${result.verification.coverage && !result.verification.coverage.complete
            ? `——${result.verification.coverage.detail}` : ''}。`
          : ''
        const withheld = (result.relationshipDecisions ?? []).filter(decision => decision.status !== 'accepted').length
        const withheldNote = withheld > 0
          ? `有 ${withheld} 条关系这次未发布（样本不足 / 数据对不上 / 证据不足）；如对这些关系有疑问，可在对话中说明，后续通过新的草案和发布确认处理。`
          : ''
        setPendingCard(null)
        onDone(`本体已发布生效（v${result.version}：实体 ${result.published.entityTypes}、关系 ${result.published.relationshipTypes}、指标 ${result.published.metrics}）。${withheldNote}${coverageNote}`)
      } catch (error) {
        setPendingCard(null)
        const detail = ownerErrorText(error)
        onDone(detail === 'owner-request-failed'
          ? '发布没有成功，请稍候再试一次。'
          : `发布没有成功：${detail}`)
      } finally {
        setWorking(false)
      }
    })()
  }
  return <article style={ready ? cardStyle : { ...cardStyle, borderColor: '#d8a84e', background: '#fff9ec' }}>
    <p style={titleStyle}>{ready ? `需要你确认：发布企业系统 ${connectionId} 的数据本体` : '映射草案需要修正，暂时不能发布'}</p>
    {!ready ? <>
      <p style={metaStyle}>发布前检查发现以下问题。请直接告诉 Boss Agent 按原因修正并重新提交，无需点击发布。</p>
      <ul style={{ ...metaStyle, paddingLeft: 20 }}>
        {(publishIssues.length > 0 ? publishIssues : ['缺少可发布的表、主键、属性映射，或存在同名对象。']).map(issue => <li key={issue}>{issue}</li>)}
      </ul>
    </> : <>
      {publishWarnings.length > 0 && <div role="status" style={{ ...metaStyle, color: '#8a5a00' }}>
        <p style={{ margin: '0 0 6px' }}>以下对象可能在通过数据校验后因重名导致整次发布回滚，建议提前让 Boss Agent 改名或排除：</p>
        <ul style={{ paddingLeft: 20, margin: 0 }}>
          {publishWarnings.map(warning => <li key={warning}>{warning}</li>)}
        </ul>
      </div>}
      <p style={metaStyle}>智能助手已完成表结构发现和语义映射草案（实体、属性、关联关系、指标），等你批准后才会发布生效。</p>
      <p style={metaStyle}>
        需要排除实体、确认保留关系或修改关系目标时，直接在对话中告诉 Boss Agent。
        调整并保存为最新草案后，再在对话中完成发布确认；已发布本体不能在这里直接修订。
      </p>
      <p style={metaStyle}>批准即代表你认可这批 AI 生成的语义定义作为企业数据模型对外可查的基础；发布后可回滚到历史版本快照。</p>
      {pendingCard && pendingCard.disclosures.length > 0 && (
        <>
          <p style={metaStyle}>发布前必须让你知道的数据范围限制：</p>
          <ul style={{ ...metaStyle, paddingLeft: 20 }}>
            {pendingCard.disclosures.map((disclosure) => <li key={disclosure}>{disclosure}</li>)}
          </ul>
        </>
      )}
      <div style={buttonRowStyle}>
        <button type="button" style={primaryButtonStyle} disabled={busy || working}
          onClick={() => publish(pendingCard ?? undefined)}>
          {working ? '发布中…' : pendingCard ? '知晓限制，仍然发布' : '确认发布'}
        </button>
      </div>
    </>}
  </article>
}

/** Declared inject face of the Boss Agent approval dock entry. */
export interface ApprovalDockInjected {
  readonly api: OwnerApi
}

/** The follow-up submit verb comes from the dock's own session-scoped
 * standard kit (`inputActions` — the same machine the Owner's own send
 * uses), stated against the Boss Agent structural mirror for typing. */
export type OwnerApprovalDockProps = PropsRuntime<'conversation.input.dock'>
  & InjectFace<ApprovalDockInjected>
  & {
    readonly sessionId?: string
    readonly inputActions?: { readonly setDraft: (text: string) => void; readonly submit: () => void }
    readonly useSession?: <S>(selector: (snapshot: SessionSnapshotLike) => S) => S
    readonly useSessionStatus?: <S>(selector: (status: SessionStatusMapLike) => S) => S
  }

const WAITING_RESUME_MESSAGE = '已授权，等当前回复结束后自动继续；不会重复执行已完成步骤。'

/** The butler approval bar as a native `conversation.input.dock` entry — the
 * same seat the todo/queue dock cards use, rendered by the conversation
 * content factory above the composer. */
export function OwnerApprovalDock(raw: OwnerApprovalDockProps): ReactNode {
  const { api } = raw as OwnerApprovalDockProps & ApprovalDockInjected
  const inputActions = raw.inputActions
  const [snapshot, setSnapshot] = useState<ApprovalDockState>(approvalDock.getSnapshot())
  useEffect(() => approvalDock.subscribe(() => setSnapshot(approvalDock.getSnapshot())), [])

  // 当前会话的 turn / 提问状态来自原生标准 kit。批准连接时 Agent 往往还在
  // 收尾，立刻 submit 会被排成下一条 user message，并触发一轮重复发现。
  const standardProps = raw as unknown as {
    readonly sessionId?: string
    readonly useSession?: <S>(selector: (snapshot: SessionSnapshotLike) => S) => S
    readonly useSessionStatus?: <S>(selector: (status: SessionStatusMapLike) => S) => S
  }
  const session = standardProps.useSession?.(current => current)
  const sessionId = session?.sessionId ?? standardProps.sessionId
  const statusPending = standardProps.useSessionStatus?.(status =>
    sessionId === undefined ? undefined : status.get(sessionId)?.pendingInteraction)
  const pendingInteraction = statusPending ?? session?.pendingInteraction ?? null
  const running = session?.running
  const pendingSubmissions = session?.pendingSubmissions ?? []
  const activityRef = useRef({ running, pendingInteraction, pendingSubmissions, inputAvailable: inputActions !== undefined })
  activityRef.current = { running, pendingInteraction, pendingSubmissions, inputAvailable: inputActions !== undefined }

  const submitFollowUp = (text: string): boolean => {
    if (inputActions === undefined) return false
    inputActions.setDraft(text)
    inputActions.submit()
    return true
  }

  useEffect(() => {
    if (!snapshot.visible || sessionId === undefined || inputActions === undefined) return
    if (!canSubmitConnectionResume(activityRef.current)) return
    const requests = [...connectionResumes.values()].filter(request =>
      request.sessionId === sessionId && request.status === 'queued')
    for (const request of requests) {
      request.status = 'checking'
      void (async () => {
        try {
          const flows = await api.request<readonly OntologyPublishFlow[]>('integration/flows')
          const flow = flows.find(item => item.connectionId === request.connectionId)
          const instruction = connectionResumeInstruction(request.connectionId, flow?.step)
          if (instruction === undefined) {
            // 模型或流程已经走到发布/发布之后：什么都不补跑。新出现的发布卡
            // 会清掉等待消息；若已到终态，这里只收起过时的等待提示。
            request.status = 'done'
            const current = approvalDock.getSnapshot()
            if (current.message === WAITING_RESUME_MESSAGE) publish({ ...current, message: undefined })
            return
          }
          if (!canSubmitConnectionResume(activityRef.current)) {
            request.status = 'queued'
            return
          }
          // 在 submit 前置为 submitted：StrictMode、轮询和 effect 重入都不
          // 能让同一审批产生第二条续跑消息。
          request.status = 'submitted'
          if (!submitFollowUp(instruction)) {
            request.status = 'queued'
            return
          }
          request.status = 'done'
          const message = '已授权，智能助手将从当前流程的下一步继续，不会重复执行已完成步骤。'
          publish({ ...approvalDock.getSnapshot(), message })
          setOwnerStatus(message)
        } catch {
          // 流程查询失败可以下轮重试；一旦进入 submitted，就不能因提交后的
          // UI 异常再次投递同一条续跑消息。
          if (request.status === 'checking') request.status = 'queued'
        }
      })()
    }
  }, [snapshot, sessionId, running, pendingInteraction, pendingSubmissions.length, inputActions, api])

  const { drafts, publishFlows, confirmationCards, loadFailed, busy, message, visible } = snapshot
  if (!visible) return null
  const hasCards = drafts.length > 0 || publishFlows.length > 0 || confirmationCards.length > 0 || loadFailed
  if (!hasCards && message === undefined) return null
  const decide = (draftId: string, approved: boolean): void => {
    const onConnectionApproved = sessionId === undefined ? undefined : (connectionId: string): void => {
      queueConnectionResume(sessionId, connectionId)
    }
    decideApprovalDraft(api, draftId, approved, onConnectionApproved)
  }
  return <div role="region" aria-label="待办审批栏" style={dockStyle}>
    {drafts.length > 0 && (
      <InlineApprovalCards drafts={drafts} busy={busy} decide={decide} />
    )}
    {publishFlows.length > 0 && (
      <div role="region" aria-label="待你确认的本体发布" style={{ display: 'grid', gap: 10 }}>
        {publishFlows.map(flow => <OntologyPublishCard key={flow.connectionId}
          api={api} connectionId={flow.connectionId} busy={busy}
          publishReady={flow.publishReady} publishIssues={flow.publishIssues}
          publishWarnings={flow.publishWarnings}
          onDone={next => publish({ ...approvalDock.getSnapshot(), message: next })} />)}
      </div>
    )}
    {confirmationCards.map(card => <DataScopeConfirmationCard key={card.confirmationId}
      api={api} card={card}
      onDone={next => publish({ ...approvalDock.getSnapshot(), message: next })} />)}
    {message !== undefined && <p role="status" style={systemLineStyle}>{message}</p>}
    {loadFailed && drafts.length === 0 && publishFlows.length === 0 && confirmationCards.length === 0 && (
      <p role="status" style={systemLineStyle}>
        待办审批暂时没加载出来（后端连接失败），正在自动重试…
      </p>
    )}
  </div>
}

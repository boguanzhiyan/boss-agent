import { Icon, Orb, Tile, Waves } from './Aurora.js'
/* Owner Web 企业知识视图（v2.1 提交 2）：三 Tab 骨架 + Tab 1 知识空间。
 *
 * 零新业务端点：数据面全部调既有 /v1/knowledge/* 路由（Bearer 桥票据），
 * 自助加入走 Owner Gateway 的 knowledge/self-join RPC（服务端派生 subject，
 * 请求体只传 spaceId/role——v2.1 批复确认 2：前端固定传值仅是 UX 约束，
 * 安全边界在服务端）。
 *
 * 会话桥取票：knowledge/ticket RPC 每次操作前现取现用（内存态，不落
 * localStorage——v1 §0 票据纪律）。票据过期/撤权（403
 * knowledge-bridge-session-*）→ 重新取票重试一次，仍失败则透出错误。
 */
import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import { useConditionalPoll } from './use-conditional-poll.js'
import { knowledgeCitationLocator, parseCitationRef, type KnowledgeCitationLocator } from './knowledge-citation.js'
import type { InjectFace, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type { OwnerApi } from './api.js'
import type { OwnerProductInjected } from './product-types.js'
import {
  buttonStyle,
  cardDescriptionStyle,
  cardStyle,
  errorStyle,
  eyebrowStyle,
  gridStyle,
  headerStyle,
  introStyle,
  primaryButtonStyle,
  productStyle,
  productViewStyle,
  sectionTitleStyle,
  statusStyle,
  titleStyle,
  toolbarStyle,
  modalCardStyle,
  modalCloseStyle,
  modalFootStyle,
  modalHeadStyle,
  modalHeadTitleStyle,
  modalMaskStyle,
  warnNoteStyle,
} from './product-styles.js'

export type OwnerKnowledgePageProps = PropsRuntime<'main'> & InjectFace<OwnerProductInjected>

/** 数据面视图（GET /v1/knowledge/spaces 的 spaces 行）。 */
export interface KnowledgeSpaceRow {
  spaceId: string
  name: string
  description: string | null
  ownerSubject: string
  createdAt: string
  myRole: 'reader' | 'writer' | null
}

/** 文档行（GET /v1/knowledge/documents）。 */
export interface KnowledgeDocumentRow {
  documentId: string
  title: string
  source: string | null
  version: number
  status: 'queued' | 'parsing' | 'indexed' | 'failed'
  failureCode: string | null
  byteSize: number
  spaceId: string | null
  createdAt: string
  updatedAt: string
}

/** 处理任务行（GET /v1/knowledge/documents/:id/jobs）。 */
export interface KnowledgeJobRow {
  jobId: string
  documentId: string
  status: 'queued' | 'running' | 'succeeded' | 'failed'
  attempt: number
  failureCode: string | null
  startedAt: string | null
  finishedAt: string | null
  durationMs: number | null
  createdAt: string
  updatedAt: string
}

/** 分块行（GET /v1/knowledge/documents/:id/chunks）。 */
export interface KnowledgeChunkRow {
  chunkId: string
  seq: number
  content: string
  sectionPath: string | null
  page: number | null
  vectorized: boolean
}

/** 检索命中（POST /v1/knowledge/search）。 */
export interface KnowledgeSearchHit {
  documentId: string
  title: string
  version: number
  chunkRef: string
  snippet: string
  score: number
  channel?: 'fts' | 'vector' | 'rrf'
  sectionPath?: string | null
  page?: number | null
  citationRef?: string
}

export interface KnowledgeSearchResult {
  hits: readonly KnowledgeSearchHit[]
  totalHits: number
  vectorDegraded?: boolean
}

/** 成员行（GET /v1/knowledge/spaces/:id/members）。 */
export interface KnowledgeMemberRow {
  subject: string
  role: 'reader' | 'writer'
}

/** 桥票据（knowledge/ticket RPC 响应；内存态，绝不持久化）。 */
interface KnowledgeTicket {
  token: string
  expiresAt: string
}

/** Owner API + 数据面 base 的最小面（便于测试注入 fetch）。 */
export interface KnowledgeApiFace {
  /** Owner Gateway RPC（CSRF 由 createOwnerApi 通道处理）。 */
  rpc(method: string, args?: Record<string, unknown>): Promise<unknown>
  /** 数据面同源 fetch（Bearer 票据）。 */
  dataFetch(path: string, init: { method?: string; token: string; body?: unknown }): Promise<{ status: number; body: unknown }>
  /** multipart 上传通道（FormData 直传；仍调既有受治理上传端点——硬边界）。 */
  upload(path: string, init: { token: string; form: FormData }): Promise<{ status: number; body: unknown }>
}

export function createKnowledgeApiFace(api: OwnerApi, fetchImpl: typeof fetch = fetch): KnowledgeApiFace {
  return {
    rpc: (method, args) => api.request(method, args),
    async dataFetch(path, init) {
      const headers: Record<string, string> = { authorization: `Bearer ${init.token}` }
      let body: string | undefined
      if (init.body !== undefined) {
        headers['content-type'] = 'application/json'
        body = JSON.stringify(init.body)
      }
      const response = await fetchImpl(path, { method: init.method ?? 'GET', headers, body })
      const text = await response.text()
      return { status: response.status, body: text ? JSON.parse(text) as unknown : null }
    },
    async upload(path, init) {
      // multipart fetch 通道：FormData + Bearer 票据；content-type 边界由
      // 浏览器写（FormData），不复写。目标仍是既有 POST /v1/knowledge/documents
      // 治理链（20MB 服务端 413 透出）。
      const response = await fetchImpl(path, {
        method: 'POST',
        headers: { authorization: `Bearer ${init.token}` },
        body: init.form,
      })
      const text = await response.text()
      return { status: response.status, body: text ? JSON.parse(text) as unknown : null }
    },
  }
}

/** 现取现用票据（每次数据面操作前签发新票；300s TTL + 滑续 = 重取）。 */
async function freshTicket(api: OwnerApi): Promise<string> {
  const ticket = await api.request<KnowledgeTicket>('knowledge/ticket')
  return ticket.token
}

export interface KnowledgeDataFace {
  face: KnowledgeApiFace
  api: OwnerApi
}

/** 数据面 GET（自动取票）。非成员/权限错误透出服务端错误契约。 */
export async function dataGet<T>(face: KnowledgeDataFace, path: string): Promise<T> {
  const token = await freshTicket(face.api)
  const response = await face.face.dataFetch(path, { token })
  if (response.status !== 200) throw new Error(errorCodeOf(response))
  return (response.body as { data?: T }).data as T
}

/** 数据面写（POST；204/201/202 都算成功——retry 是 202 异步契约）。 */
async function dataPost<T>(face: KnowledgeDataFace, path: string, body: unknown): Promise<{ status: number; data?: T }> {
  const token = await freshTicket(face.api)
  const response = await face.face.dataFetch(path, { token, method: 'POST', body })
  if (response.status !== 200 && response.status !== 201 && response.status !== 202 && response.status !== 204) {
    throw new Error(errorCodeOf(response))
  }
  return { status: response.status, data: (response.body as { data?: T } | null)?.data }
}

/** 数据面 DELETE（204 成功）。 */
async function dataDelete(face: KnowledgeDataFace, path: string): Promise<void> {
  const token = await freshTicket(face.api)
  const response = await face.face.dataFetch(path, { token, method: 'DELETE' })
  if (response.status !== 200 && response.status !== 204) throw new Error(errorCodeOf(response))
}

function errorCodeOf(response: { status: number; body: unknown }): string {
  const error = (response.body as { error?: { code?: string } } | null)?.error
  return error?.code ?? `knowledge-http-${response.status}`
}

/** knowledge-self-join 错误码的用户可读文案（错误契约透出，不虚构成功）。 */
function selfJoinErrorText(code: string): string {
  if (code === 'knowledge-self-join-role-invalid') return '角色只支持「可读」或「可写」'
  if (code === 'knowledge-space-id-invalid') return '空间 ID 不能为空'
  if (code === 'knowledge-spaces-not-configured') return '知识空间服务未装配，请联系管理员'
  if (code.startsWith('knowledge-bridge-')) return '登录状态已变化，请刷新页面重新登录后再试'
  if (code === 'kb-space-name-conflict') return '同租户下已有同名空间'
  return `操作未成功（${code}）`
}

const tabRowStyle: CSSProperties = {
  display: 'flex',
  gap: 8,
  marginBottom: 18,
  maxWidth: 1180,
}
const tabButtonStyle = (active: boolean): CSSProperties => ({
  ...buttonStyle,
  ...(active ? { background: 'var(--boss-agent-owner-shell-accent)', color: '#fff', borderColor: 'transparent' } : {}),
})
const inlineInputStyle: CSSProperties = {
  minHeight: 34,
  border: '1px solid var(--boss-agent-owner-shell-border)',
  borderRadius: 8,
  padding: '0 10px',
  fontSize: 12,
  color: 'var(--boss-agent-owner-shell-ink)',
  background: '#fff',
}
const sectionHeadStyle: CSSProperties = {
  display: 'flex',
  alignItems: 'baseline',
  justifyContent: 'space-between',
  gap: 12,
  maxWidth: 1180,
  margin: '18px 0 10px',
}
const memberRowStyle: CSSProperties = {
  display: 'grid',
  gridTemplateColumns: 'minmax(0, 1fr) auto auto',
  gap: 10,
  alignItems: 'center',
  padding: '8px 12px',
  border: '1px solid var(--boss-agent-owner-shell-border)',
  borderRadius: 10,
  background: 'var(--boss-agent-owner-shell-surface)',
  fontSize: 12,
}
const roleBadgeStyle: CSSProperties = {
  display: 'inline-flex',
  borderRadius: 10,
  // 8123 定稿 .badge（MOCK:16）：3px 8px（原 2px 8px 偏扁）。
  padding: '3px 8px',
  fontSize: 12,
  fontWeight: 600,
  // 卡片头部 flex 压缩时不换行（公共/reader/writer 两字被挤成上下结构的事故修复）
  whiteSpace: 'nowrap',
  flex: 'none',
  background: '#ddfaf0',
  color: 'var(--boss-agent-owner-shell-good)',
  border: '1px solid #cfe7d9',
}
/* W5.1 版式对齐（2026-11-20）：badge 伪元素圆点在 inline style 里用内嵌 span 代替。 */
const kbRoleBadgeDotStyle: CSSProperties = {
  width: 5,
  height: 5,
  borderRadius: '50%',
  background: 'currentColor',
  flex: 'none',
}
const kbReaderBadgeStyle: CSSProperties = {
  ...roleBadgeStyle,
  color: 'var(--boss-agent-owner-shell-ink2)',
  background: 'var(--boss-agent-owner-shell-subtle)',
  borderColor: 'var(--boss-agent-owner-shell-border)',
}
/** 设计稿 kbRoleBadge：writer=绿点徽标，reader=灰底中性徽标（文案 writer/reader）。 */
const kbRoleBadge = (role: 'reader' | 'writer'): ReactNode => (
  <span style={role === 'writer' ? roleBadgeStyle : kbReaderBadgeStyle}>
    <span style={kbRoleBadgeDotStyle} />
    {role}
  </span>
)

/* ── W5.1 视觉原型落系统：居中弹窗 / 空间详情块 / 自定义角色下拉 ──
 * 弹窗四件套已提取到 product-styles（企业系统删除连接复用同一套），这里只留别名。 */
const kbModalMaskStyle: CSSProperties = modalMaskStyle
const kbModalCardStyle: CSSProperties = modalCardStyle
const kbDetailBlockStyle: CSSProperties = {
  display: 'grid',
  gap: 8,
  padding: '12px 14px',
  border: '1px solid var(--boss-agent-owner-shell-border)',
  borderRadius: 10,
  background: 'var(--boss-agent-owner-shell-subtle)',
  fontSize: 12,
}
const kbDetailRowStyle: CSSProperties = {
  display: 'grid',
  gridTemplateColumns: '84px minmax(0, 1fr)',
  gap: 10,
  fontSize: 12,
  color: 'var(--boss-agent-owner-shell-ink2)',
}
const kbNoteStyle: CSSProperties = {
  margin: 0,
  padding: '8px 10px',
  borderRadius: 9,
  background: '#f7f8fe',
  color: 'var(--boss-agent-owner-shell-muted)',
  fontSize: 12,
  lineHeight: '16px',
}
/* ── W5.1 版式对齐（设计稿 boss-agent-shell.html .kb-toolbar/.kb-card/.kb-meta/
 * .member-row 逐段对齐；全部走既有 shell token，无新全局 CSS）── */
const kbSearchBarStyle: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  gap: 9,
  maxWidth: 380,
  flex: 1,
  border: '1px solid var(--boss-agent-owner-shell-border)',
  borderRadius: 10,
  background: '#fff',
  padding: '0 12px',
  minHeight: 38,
  color: 'var(--boss-agent-owner-shell-muted)',
}
const kbSearchInputStyle: CSSProperties = {
  flex: 1,
  border: 0,
  outline: 0,
  background: 'transparent',
  font: 'inherit',
  fontSize: 12,
  color: 'var(--boss-agent-owner-shell-ink)',
  minWidth: 0,
}
const kbSearchFocusStyle: CSSProperties = {
  borderColor: 'var(--boss-agent-owner-shell-accent)',
}
/** 8123 定稿 .breadcrumb（MOCK:13）：eyebrow 的面包屑变体——等宽 10px、
 * .04em 字距、不做大写（标准 eyebrowStyle 的 uppercase 会把空间名转全大写）。 */
const kbBreadcrumbStyle: CSSProperties = {
  ...eyebrowStyle,
  textTransform: 'none',
  letterSpacing: '.04em',
  fontFamily: 'var(--boss-agent-owner-shell-mono, monospace)',
  fontSize: 12,
}
const kbTagStyle: CSSProperties = {
  border: '1px dashed #c5cbc5',
  borderRadius: 10,
  padding: '6px 10px',
  color: 'var(--boss-agent-owner-shell-muted)',
  fontSize: 11,
  background: 'rgba(255,255,255,.5)',
  whiteSpace: 'nowrap',
}
const kbCardTopStyle: CSSProperties = {
  display: 'flex',
  alignItems: 'flex-start',
  justifyContent: 'space-between',
  gap: 8,
}
const kbIdentityStyle: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  gap: 11,
  minWidth: 0,
}
const kbAvatarStyle: CSSProperties = {
  width: 38,
  height: 38,
  borderRadius: 11,
  background: 'linear-gradient(145deg,#e5edff,#d8faf2)',
  color: 'var(--boss-agent-owner-shell-accent)',
  display: 'grid',
  placeItems: 'center',
  fontWeight: 600,
  fontSize: 15,
  flex: 'none',
}
const kbCardTitleStyle: CSSProperties = {
  margin: '0 0 3px',
  fontSize: 15,
  fontWeight: 600,
  wordBreak: 'break-all',
}
const kbDescStyle: CSSProperties = {
  margin: 0,
  color: 'var(--boss-agent-owner-shell-muted)',
  fontSize: 12,
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  whiteSpace: 'nowrap',
}
const kbIdStyle: CSSProperties = {
  fontFamily: 'var(--boss-agent-owner-shell-mono, monospace)',
  fontSize: 9,
  color: 'var(--boss-agent-owner-shell-muted)',
  background: 'var(--boss-agent-owner-shell-subtle)',
  border: '1px solid var(--boss-agent-owner-shell-border)',
  borderRadius: 6,
  padding: '2px 6px',
  display: 'inline-block',
  marginTop: 4,
  wordBreak: 'break-all',
}
/** 设计稿 .kb-meta：带底色边框的两行元信息（我的角色 / 成员管理）。 */
const kbMetaStyle: CSSProperties = {
  display: 'grid',
  gridTemplateColumns: '70px minmax(0, 1fr)',
  gap: '6px 8px',
  fontSize: 12,
  padding: 10,
  borderRadius: 10,
  background: 'var(--boss-agent-owner-shell-subtle)',
  border: '1px solid var(--boss-agent-owner-shell-border)',
  margin: 0,
}
const kbActionsStyle: CSSProperties = {
  display: 'flex',
  gap: 8,
  marginTop: 'auto',
}
const kbActionsButtonStyle: CSSProperties = {
  ...buttonStyle,
  flex: 1,
  // 8123 定稿 .kb-actions button（MOCK:52）：36/11（覆盖 .secondary 的 34/12）。
  minHeight: 36,
  fontSize: 11,
}
/* 设计稿 .member-row：30px 头像 + 名称/ID 两行 + 徽标与操作列。 */
const kbMemberRowStyle: CSSProperties = {
  display: 'grid',
  gridTemplateColumns: '30px minmax(0, 1fr) auto',
  gap: 10,
  alignItems: 'center',
  padding: '10px 4px',
  borderBottom: '1px solid #eff0ec',
  fontSize: 12,
}
const kbMemberAvatarStyle: CSSProperties = {
  width: 30,
  height: 30,
  borderRadius: 9,
  background: 'linear-gradient(145deg,#e5edff,#d8faf2)',
  color: 'var(--boss-agent-owner-shell-accent-dark, var(--boss-agent-owner-shell-accent))',
  display: 'grid',
  placeItems: 'center',
  fontWeight: 600,
  fontSize: 12,
}
const kbMemberNameStyle: CSSProperties = {
  fontWeight: 600,
  color: 'var(--boss-agent-owner-shell-ink)',
}
const kbMemberSubStyle: CSSProperties = {
  marginTop: 2,
  color: 'var(--boss-agent-owner-shell-muted)',
  fontSize: 12,
  fontFamily: 'var(--boss-agent-owner-shell-mono, monospace)',
  wordBreak: 'break-all',
}
const kbMemberBadgesStyle: CSSProperties = {
  display: 'flex',
  gap: 6,
  alignItems: 'center',
}
/** 设计稿 kbAvatar：名称首字符；空名兜底「空」。 */
const kbAvatarText = (name: string | null): string => {
  const c = (name ?? '').trim().slice(0, 1)
  return c === '' ? '空' : c
}

/* ── V3 任务书 / 8123 定稿（2026-11-20）：子视图工作台样式（settings-tabs /
 * kb-doc-row / kb-hit / kb-warn-note / kb-assets-filters 逐段对齐设计稿）── */
const kbSectionHeadStyle: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'space-between',
  gap: 10,
  // 8123 定稿 .section-head（MOCK:209/214）：检索结果区头 margin 0 0 10px；
  // 首页区头另加 marginTop 22（在用点覆写）。
  margin: '0 0 10px',
}
/** 8123 定稿 .section-head h2（MOCK:16）：15px/700（sectionTitleStyle 14/600 的 KB 变体）。 */
const kbSectionTitleStyle: CSSProperties = { ...sectionTitleStyle, fontSize: 15, fontWeight: 600 }
const kbSettingsTabsStyle: CSSProperties = {
  display: 'flex',
  gap: 6,
  borderBottom: '1px solid var(--boss-agent-owner-shell-border)',
  marginBottom: 16,
  maxWidth: 1180,
}
const kbSettingsTabStyle = (active: boolean): CSSProperties => ({
  border: 0,
  background: 'transparent',
  padding: '8px 12px',
  fontSize: 12,
  fontWeight: 600,
  color: active ? 'var(--boss-agent-owner-shell-accent-dark, var(--boss-agent-owner-shell-accent))' : 'var(--boss-agent-owner-shell-muted)',
  cursor: 'pointer',
  borderBottom: `2px solid ${active ? 'var(--boss-agent-owner-shell-accent)' : 'transparent'}`,
  marginBottom: -1,
})
const kbDocRowStyle: CSSProperties = {
  display: 'grid',
  gridTemplateColumns: '34px minmax(0, 1fr) auto',
  gap: 11,
  alignItems: 'center',
  padding: '11px 16px',
  borderBottom: '1px solid #eff0ec',
  fontSize: 12,
}
const kbDocIconStyle: CSSProperties = {
  width: 34,
  height: 34,
  borderRadius: 10,
  background: 'var(--boss-agent-owner-shell-subtle)',
  border: '1px solid var(--boss-agent-owner-shell-border)',
  color: 'var(--boss-agent-owner-shell-accent)',
  display: 'grid',
  placeItems: 'center',
  fontSize: 9,
  fontWeight: 600,
  fontFamily: 'var(--boss-agent-owner-shell-mono, monospace)',
}
const kbDocNameStyle: CSSProperties = {
  fontSize: 13,
  fontWeight: 600,
  color: 'var(--boss-agent-owner-shell-ink)',
  wordBreak: 'break-all',
}
const kbDocSubStyle: CSSProperties = {
  marginTop: 2,
  fontSize: 12,
  color: 'var(--boss-agent-owner-shell-muted)',
}
const kbDocActionsStyle: CSSProperties = {
  display: 'flex',
  gap: 6,
  alignItems: 'center',
  flexWrap: 'wrap',
  justifyContent: 'flex-end',
}
/** 8123 定稿 .kb-doc-actions/.kb-hit 用 .ghost/.secondary（34/12，MOCK:16/70）：
 * 文档行与命中行按钮恢复 34/12（原 28/11 偏小）。 */
const kbGhostButtonStyle: CSSProperties = { ...buttonStyle, minHeight: 34, fontSize: 12 }
const kbAssetsFiltersStyle: CSSProperties = {
  display: 'flex',
  gap: 9,
  alignItems: 'center',
  flexWrap: 'wrap',
  marginBottom: 14,
}
const kbWarnNoteStyle: CSSProperties = warnNoteStyle
/* ── W5.1/W5.2 视觉对齐（2026-11-20，8123 定稿 MOCK:57-58）：上传弹窗拖拽区
 * 与四步时间线。dropzone.drag = 拖入高亮态（MOCK:57 .kb-dropzone.drag）。── */
const kbDropzoneStyle: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'center',
  gap: 9,
  minHeight: 86,
  border: '1.5px dashed #b9d4c9',
  borderRadius: 10,
  background: '#f6f8ff',
  color: 'var(--boss-agent-owner-shell-ink2)',
  fontSize: 12,
  cursor: 'pointer',
  textAlign: 'center',
  padding: 12,
  transition: 'border-color .15s, background .15s',
}
const kbDropzoneDragStyle: CSSProperties = {
  ...kbDropzoneStyle,
  borderColor: 'var(--boss-agent-owner-shell-accent)',
  background: '#eef3ff',
}
const kbDropzoneIconStyle: CSSProperties = { color: 'var(--boss-agent-owner-shell-accent)', fontSize: 16 }
const kbDropzoneBoldStyle: CSSProperties = { color: 'var(--boss-agent-owner-shell-accent-dark, var(--boss-agent-owner-shell-accent))' }
/** 8123 定稿 .kb-steps/.kb-step（MOCK:58）：22px 圆点四步时间线；done/active/fail 态。 */
const kbStepsStyle: CSSProperties = { display: 'grid', gap: 0, marginTop: 4 }
const kbStepStyle: CSSProperties = { display: 'flex', gap: 11, alignItems: 'flex-start', padding: '9px 2px', position: 'relative' }
const kbStepDotStyle: CSSProperties = {
  width: 22, height: 22, borderRadius: '50%', display: 'grid', placeItems: 'center',
  fontSize: 12, flex: 'none', border: '1.5px solid var(--boss-agent-owner-shell-border)',
  background: '#fff', color: 'var(--boss-agent-owner-shell-muted)', fontWeight: 600,
}
const kbStepDoneDotStyle: CSSProperties = {
  ...kbStepDotStyle, background: 'var(--boss-agent-owner-shell-accent)',
  borderColor: 'var(--boss-agent-owner-shell-accent)', color: '#fff',
}
const kbStepActiveDotStyle: CSSProperties = {
  ...kbStepDotStyle, borderColor: 'var(--boss-agent-owner-shell-accent)', color: 'var(--boss-agent-owner-shell-accent)',
}
const kbStepFailDotStyle: CSSProperties = {
  ...kbStepDotStyle, background: 'var(--boss-agent-owner-shell-bad)', borderColor: 'var(--boss-agent-owner-shell-bad)', color: '#fff',
}
const kbStepBodyStyle: CSSProperties = { minWidth: 0, flex: 1 }
const kbStepPendingStyle: CSSProperties = { opacity: 0.55 }
/** 8123 定稿 .kb-upload-result.ok/.err（MOCK:59）：上传结果盒。 */
const kbUploadResultOkStyle: CSSProperties = {
  border: '1px solid #bfe0d0', borderRadius: 10, padding: '11px 13px',
  fontSize: 11, marginTop: 10, background: 'var(--boss-agent-owner-shell-subtle)', color: 'var(--boss-agent-owner-shell-ink2)',
}
const kbUploadResultErrStyle: CSSProperties = {
  border: '1px solid #e5c2c2', borderRadius: 10, padding: '11px 13px',
  fontSize: 11, marginTop: 10, background: 'var(--boss-agent-owner-shell-subtle)', color: 'var(--boss-agent-owner-shell-ink2)',
}
/** 8123 定稿 .drawer-head（MOCK:47）：弹窗头 18px 20px + 底分隔线；
 * 与 kbModalCardStyle（cardStyle padding 16）配合用负 margin 抵消卡片内边距。 */
const kbModalHeadStyle: CSSProperties = modalHeadStyle
const kbModalHeadTitleStyle: CSSProperties = modalHeadTitleStyle
/** 8123 定稿 .icon-btn（MOCK:47）：36×36 圆角 9 关闭钮。 */
const kbModalCloseStyle: CSSProperties = modalCloseStyle
/** 8123 定稿 .drawer-foot（MOCK:47）：弹窗底 borderTop + subtle 底。 */
const kbModalFootStyle: CSSProperties = modalFootStyle
/** 8123 定稿 .kb-assets-filters select（MOCK:71）：下拉 36px。 */
const kbSelectFilterStyle: CSSProperties = { ...inlineInputStyle, minHeight: 36 }
/** 8123 定稿 .empty-chat（MOCK:17）：KB 空态无边框无阴影、白渐变底、min-height 420。 */
const kbEmptyStateStyle: CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  alignItems: 'center',
  justifyContent: 'center',
  textAlign: 'center',
  padding: '35px 20px',
  gap: 8,
  minHeight: 420,
  background: 'var(--boss-agent-owner-shell-subtle)',
  borderRadius: 'var(--boss-agent-owner-shell-radius)',
  maxWidth: 1180,
}
/** 8123 定稿 .kb-note 小条：空列表提示（MOCK:596 等）。 */
const kbListNoteStyle: CSSProperties = {
  margin: '14px 16px',
  display: 'flex',
  gap: 6,
  alignItems: 'flex-start',
  color: 'var(--boss-agent-owner-shell-muted)',
  fontSize: 12,
  lineHeight: 1.45,
  padding: '8px 9px',
  borderRadius: 9,
  background: '#f7f8fe',
}
/* 首页检索命中卡片（设计稿 .kb-hit 系列；mark 高亮 #fdefc9） */
const kbHitStyle: CSSProperties = { padding: '14px 16px', borderBottom: '1px solid #eff0ec' }
const kbHitTitleStyle: CSSProperties = { fontSize: 13, fontWeight: 600, color: 'var(--boss-agent-owner-shell-ink)', wordBreak: 'break-all' }
const kbHitSpaceStyle: CSSProperties = { marginTop: 2, fontSize: 12, color: 'var(--boss-agent-owner-shell-muted)' }
const kbHitSnippetStyle: CSSProperties = {
  margin: '7px 0',
  padding: '8px 10px',
  borderRadius: 8,
  background: 'var(--boss-agent-owner-shell-subtle)',
  fontSize: 11,
  color: 'var(--boss-agent-owner-shell-ink2)',
  lineHeight: '17px',
  wordBreak: 'break-all',
}
const kbHitFootStyle: CSSProperties = { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }
const kbHitChannelStyle: CSSProperties = {
  fontSize: 9,
  fontFamily: 'var(--boss-agent-owner-shell-mono, monospace)',
  color: 'var(--boss-agent-owner-shell-muted)',
  border: '1px solid var(--boss-agent-owner-shell-border)',
  borderRadius: 10,
  padding: '2px 7px',
  background: '#fff',
}
const kbMarkStyle: CSSProperties = { background: '#fdefc9', color: 'inherit', padding: '0 1px', borderRadius: 2 }
/** V3 文档状态中文（8123 定稿口径：queued=等待中；indexed=已就绪——系统真实枚举，
 * 不引入 succeeded）。Tab 2 既有列表沿用 statusLabel（排队中），两套并存。 */
const kbV3StatusLabel: Record<KnowledgeDocumentRow['status'], string> = {
  queued: '等待中', parsing: '解析中', indexed: '已就绪', failed: '失败',
}
/** 任务状态中文（与文档状态区分展示——succeeded=成功 是任务态，不是文档态）。 */
const kbJobStatusLabel: Record<KnowledgeJobRow['status'], string> = {
  queued: '等待中', running: '解析中', succeeded: '成功', failed: '失败',
}
/** 类型图标文案：文件名后缀推断（系统无独立类型字段，不虚构）；无后缀兜底 DOC。 */
const kbDocIconText = (title: string): string => {
  const dot = title.lastIndexOf('.')
  return ((dot >= 0 ? title.slice(dot + 1) : '') || 'doc').toUpperCase().slice(0, 4)
}
/** updatedAt 展示（SQLite 空格格式与 ISO T 格式都兼容）：MM-DD HH:mm。 */
const formatKbTime = (iso: string): string => iso.slice(5, 16).replace('T', ' ')
/** snippet 关键词高亮（首个命中包 mark；未命中原样返回）。 */
function highlightSnippet(snippet: string, query: string): ReactNode {
  const q = query.trim()
  if (q === '') return snippet
  const idx = snippet.toLowerCase().indexOf(q.toLowerCase())
  if (idx < 0) return snippet
  return <>{snippet.slice(0, idx)}<mark style={kbMarkStyle}>{snippet.slice(idx, idx + q.length)}</mark>{snippet.slice(idx + q.length)}</>
}
const kbSelectWrapperStyle: CSSProperties = { position: 'relative' } as const
const kbSelectTriggerStyle: CSSProperties = {
  ...inlineInputStyle,
  width: '100%',
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'space-between',
  gap: 8,
  boxSizing: 'border-box',
  cursor: 'pointer',
  color: 'var(--boss-agent-owner-shell-ink)',
}
const kbSelectMenuStyle: CSSProperties = {
  position: 'absolute',
  top: 'calc(100% + 6px)',
  left: 0,
  minWidth: '100%',
  background: '#fff',
  border: '1px solid var(--boss-agent-owner-shell-border)',
  borderRadius: 12,
  boxShadow: '0 14px 40px rgba(18,28,26,.18)',
  padding: 5,
  zIndex: 40,
  display: 'grid',
  gap: 1,
}
const kbSelectOptionStyle: CSSProperties = {
  border: 0,
  background: 'transparent',
  borderRadius: 8,
  display: 'flex',
  alignItems: 'center',
  gap: 8,
  padding: '8px 10px',
  fontSize: 12,
  color: 'var(--boss-agent-owner-shell-ink2)',
  textAlign: 'left',
  width: '100%',
  cursor: 'pointer',
  whiteSpace: 'nowrap',
}
const kbSelectOptionSelectedStyle: CSSProperties = {
  ...kbSelectOptionStyle,
  color: 'var(--boss-agent-owner-shell-ink)',
  fontWeight: 600,
  background: '#f0f7f4',
}
const kbCheckStyle: CSSProperties = { width: 14, flex: 'none', color: 'var(--boss-agent-owner-shell-accent)', fontSize: 11, fontWeight: 600 } as const
const kbArrowStyle = (open: boolean): CSSProperties => ({
  width: 8,
  height: 5,
  flex: 'none',
  transition: 'transform .15s',
  color: 'var(--boss-agent-owner-shell-muted)',
  transform: open ? 'rotate(180deg)' : 'none',
})

/** 角色白名单 UX 投影（服务端仍白名单强制——self-join/setMember 契约不变）。 */
const KB_ROLE_OPTIONS = [
  { value: 'reader', label: 'reader · 可检索与读取' },
  { value: 'writer', label: 'writer · 可上传与管理文档' },
] as const

/** 自定义角色下拉（W5.1 视觉原型 .sel-block 同构）：点击展开、选中回填、
 * 点击外部/Esc 收起。value/onChange 契约与原生 select 等价。 */
function KnowledgeRoleSelect({ value, onChange, ariaLabel }: {
  value: 'reader' | 'writer'
  onChange(value: 'reader' | 'writer'): void
  ariaLabel: string
}): ReactNode {
  const [open, setOpen] = useState(false)
  const rootRef = useRef<HTMLDivElement | null>(null)
  useEffect(() => {
    if (!open) return
    const close = (event: MouseEvent): void => {
      if (rootRef.current !== null && !rootRef.current.contains(event.target as Node)) setOpen(false)
    }
    const esc = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') setOpen(false)
    }
    document.addEventListener('click', close)
    document.addEventListener('keydown', esc)
    return () => {
      document.removeEventListener('click', close)
      document.removeEventListener('keydown', esc)
    }
  }, [open])
  const selected = KB_ROLE_OPTIONS.find(option => option.value === value) ?? KB_ROLE_OPTIONS[0]
  return <div ref={rootRef} style={kbSelectWrapperStyle}>
    <button type="button" style={kbSelectTriggerStyle} aria-haspopup="listbox"
      aria-expanded={open} aria-label={ariaLabel}
      onClick={() => setOpen(o => !o)}>
      <span>{selected.label}</span>
      <svg style={kbArrowStyle(open)} viewBox="0 0 8 5" fill="none" aria-hidden>
        <path d="M1 1l3 3 3-3" stroke="currentColor" strokeWidth="1.4"/>
      </svg>
    </button>
    {open && <div style={kbSelectMenuStyle} role="listbox" aria-label={ariaLabel}>
      {KB_ROLE_OPTIONS.map(option => <button key={option.value} type="button" role="option"
        aria-selected={option.value === value}
        style={option.value === value ? kbSelectOptionSelectedStyle : kbSelectOptionStyle}
        onClick={() => { setOpen(false); onChange(option.value) }}>
        <span style={{ ...kbCheckStyle, visibility: option.value === value ? 'visible' : 'hidden' }}>✓</span>
        {option.label}
      </button>)}
    </div>}
  </div>
}

/** 页内子视图（V3 任务书 §二 / 8123 定稿 2026-11-20）：
 * home 首页 → space 空间工作台 / publicDocs 公共文档库（虚拟空间，非 DB 空间行：
 * 租户公共文档 space_id IS NULL 的 v0.2 语义不变）/ assetsV3 全部知识资产。 */
export type KnowledgeSpacesView =
  | { page: 'home' }
  | { page: 'space'; spaceId: string; name: string }
  | { page: 'publicDocs' }
  | { page: 'assetsV3' }

/** 主面板（V3 定稿 2026-11-20）：一级 Tab 导航已删（人类裁决 2026-11-20——
 * 产品功能三入口不变，UI 上问答融入 Boss Agent 对话；旧知识资产/问答
 * 面板随 Tab 一并移除）。页面=知识空间（首页检索 + 空间卡片 → 空间工作台 →
 * 全部知识资产，页内子视图）。页头三段式（仅首页子视图）：标题 | 全文检索框
 * （Enter 提交） | 全部知识资产（primary）。 */
export function OwnerKnowledgePanel({ api }: OwnerKnowledgePageProps): ReactNode {
  const [headerOpen, setHeaderOpen] = useState<'create' | 'join' | null>(null)
  // 页内子视图：home（首页）→ space（空间工作台）/ assetsV3（全部知识资产）
  const [spaceView, setSpaceView] = useState<KnowledgeSpacesView>({ page: 'home' })
  // 全局检索词提升到页头（8123 定稿：检索框在标题行中间）；Enter 提交，清空回车还原
  const [globalQuery, setGlobalQuery] = useState('')
  const [globalSubmitted, setGlobalSubmitted] = useState('')
  const [searchFocusGlobal, setSearchFocusGlobal] = useState(false)
  // W5.4 引用定位：对话内引用卡片点击 → 面板切换到本页 → 打开详情抽屉并
  // 高亮目标分块。store 订阅活过 remount（butlerChat seed 先例）。
  const [citation, setCitation] = useState<KnowledgeCitationLocator | null>(knowledgeCitationLocator.getSnapshot())
  const [citationDoc, setCitationDoc] = useState<KnowledgeDocumentRow | null>(null)
  const citationConsumedRef = useRef<KnowledgeCitationLocator | null>(null)
  useEffect(() => knowledgeCitationLocator.subscribe(() => setCitation(knowledgeCitationLocator.getSnapshot())), [])
  useEffect(() => {
    if (citation === null || citationConsumedRef.current === citation) return
    citationConsumedRef.current = citation
    const parsed = parseCitationRef(citation.citationRef)
    if (parsed === null) return
    void (async () => {
      try {
        const token = await freshTicket(api)
        const face = createKnowledgeApiFace(api)
        const response = await face.dataFetch(`/v1/knowledge/documents?limit=100`, { token })
        if (response.status !== 200) return
        const docs = ((response.body as { data?: { documents?: KnowledgeDocumentRow[] } }).data?.documents ?? [])
        const doc = docs.find(d => d.documentId === parsed.documentId) ?? null
        if (doc !== null) { setCitationDoc(doc); setSpaceView({ page: 'home' }) }
      } catch { /* 定位取数失败静默：引用卡片仍是证据面 */ }
    })()
  }, [citation, api])
  return <section aria-label="企业知识" data-aurora-page="OwnerKnowledgePanels" style={productStyle}>
    <div style={productViewStyle}>
    {/* 页头仅首页子视图渲染（主用户裁决 2026-11-20）：进入空间/全部知识资产时
        子视图自带页头（空间名/资产标题 + 返回），否则出现双标题。 */}
    {spaceView.page === 'home' && <div className="ai-banner ai-library">
      <Orb /><Waves />
      <h1>企业知识</h1>
      {/* 8123 定稿：全文检索框在标题与按钮之间（三段式页头），Enter 提交；清空回车还原。
          仅在首页子视图出现（V3 任务书：检索结果替换空间列表展示）。 */}
      <div style={{ flex: 1, minWidth: 200, maxWidth: 560, margin: '0' }}>
        {/* 页头检索条填满 560 wrapper（8123 定稿 MOCK:204 max-width:none；空间过滤条的 380 不动） */}
        <div style={{ ...kbSearchBarStyle, maxWidth: 'none', ...(searchFocusGlobal ? kbSearchFocusStyle : {}) }}>
          <svg width={15} height={15} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} aria-hidden>
            <circle cx="11" cy="11" r="7" />
            <path d="M21 21l-4.35-4.35" />
          </svg>
          <input style={kbSearchInputStyle} type="search" placeholder="搜索企业授权的知识文档…"
            aria-label="企业知识全文检索" value={globalQuery}
            onChange={event => {
              setGlobalQuery(event.target.value)
              if (event.target.value.trim() === '') setGlobalSubmitted('')
            }}
            onKeyDown={event => {
              if (event.key === 'Enter') setGlobalSubmitted(globalQuery.trim())
            }}
            onFocus={() => setSearchFocusGlobal(true)} onBlur={() => setSearchFocusGlobal(false)} />
        </div>
      </div>
      <button type="button" className="ai-link ai-assets" onClick={() => setSpaceView({ page: 'assetsV3' })}><Icon n="layers" size={16} />全部知识资产 <Icon n="arrow" size={15} /></button>
    </div>}
    <KnowledgeSpacesTab api={api} headerOpen={headerOpen}
      onHeaderConsumed={() => setHeaderOpen(null)}
      view={spaceView} onNavigate={setSpaceView}
      submittedQuery={globalSubmitted} />
    {/* W5.4：对话内引用点击定位的详情抽屉（独立于页内 detailDoc，避免两个
        入口互相清状态）；目标分块高亮 + 滚动定位由 focusChunkId 承载。 */}
    {citationDoc !== null && <KnowledgeDocumentDetail
      api={api} document={citationDoc}
      focusChunkId={citation === null ? undefined : parseCitationRef(citation.citationRef)?.chunkId}
      onClose={() => setCitationDoc(null)} />}
    </div>
  </section>
}

/** Tab 1 知识空间（V3 任务书 / 8123 定稿 2026-11-20）：页内三子视图——
 * home 首页（检索结果区 + 空间卡片）/ space 空间详情工作台 / assetsV3 全部知识资产。
 * 创建/加入弹窗沿用 W5.1（headerOpen 由父组件页头传入）；成员管理抽屉沿用。
 * 零新业务端点：G1 计数=打开时前端聚合（documents?spaceId= + members，如实标注）。 */
function KnowledgeSpacesTab({ api, headerOpen, onHeaderConsumed, view, onNavigate, submittedQuery }: {
  api: OwnerApi
  headerOpen: 'create' | 'join' | null
  onHeaderConsumed: () => void
  view: KnowledgeSpacesView
  onNavigate(view: KnowledgeSpacesView): void
  /** 页头检索框 Enter 提交的全文检索词；空串=无检索（显示空间列表）。 */
  submittedQuery: string
}): ReactNode {
  const [spaces, setSpaces] = useState<KnowledgeSpaceRow[] | null>(null)
  const [loadError, setLoadError] = useState('')
  const [notice, setNotice] = useState('')
  const [busy, setBusy] = useState(false)
  // 建空间表单
  const [newName, setNewName] = useState('')
  const [newDescription, setNewDescription] = useState('')
  const [createOpen, setCreateOpen] = useState(false)
  // 加入空间表单（运维告知 Space ID；role 由下拉约束——仅 UX 约束，服务端白名单强制）
  const [joinOpen, setJoinOpen] = useState(false)
  const [joinSpaceId, setJoinSpaceId] = useState('')
  const [joinRole, setJoinRole] = useState<'reader' | 'writer'>('reader')
  // 成员管理抽屉
  const [membersOf, setMembersOf] = useState<{ spaceId: string; name: string } | null>(null)
  // 删除空间二次确认（2026-11-22 人类裁决：卡片按钮「成员管理」→「删除空间」；
  // 文档卸接归租户公共，不物理删除——确认文案如实写明）
  const [deleting, setDeleting] = useState<{ spaceId: string; name: string } | null>(null)
  // 「上传知识文档」弹窗（空间工作台入口 → 四步流程弹窗；
  // 仍走既有受治理 multipart 端点——零新业务端点）
  const [uploadTo, setUploadTo] = useState<{ spaceId: string; name: string } | null>(null)

  // 页头按钮（设计稿 view-head 位置）打开对应弹窗；消费后回调清除，避免重渲染重复弹
  useEffect(() => {
    if (headerOpen === 'create') setCreateOpen(true)
    if (headerOpen === 'join') setJoinOpen(true)
    if (headerOpen !== null) onHeaderConsumed()
  }, [headerOpen]) // eslint-disable-line react-hooks/exhaustive-deps

  const face = createKnowledgeApiFace(api)
  const dataFace: KnowledgeDataFace = { face, api }

  const load = async (): Promise<void> => {
    try {
      const data = await dataGet<{ spaces: KnowledgeSpaceRow[] }>(dataFace, '/v1/knowledge/spaces')
      setSpaces(data.spaces ?? [])
      setLoadError('')
    } catch (cause) {
      setLoadError(cause instanceof Error ? cause.message : 'owner-request-failed')
    }
  }
  useEffect(() => { void load() }, []) // eslint-disable-line react-hooks/exhaustive-deps

  const run = async (operation: () => Promise<string>): Promise<void> => {
    setBusy(true)
    setNotice('')
    try {
      setNotice(await operation())
      await load()
    } catch (cause) {
      setLoadError(cause instanceof Error ? selfJoinErrorText(cause.message) : 'owner-request-failed')
    } finally {
      setBusy(false)
    }
  }

  const createSpace = (): void => {
    void run(async () => {
      await dataPost(dataFace, '/v1/knowledge/spaces', {
        name: newName.trim(), description: newDescription.trim() || undefined,
      })
      setNewName('')
      setNewDescription('')
      setCreateOpen(false)
      return '空间已创建（你是创建者，自动为可写）'
    })
  }

  // 删除空间（DELETE /v1/knowledge/spaces/:id）：文档级联删除（2026-11-22 人类改判）。
  const deleteSpace = (): void => {
    const target = deleting
    if (target === null) return
    void run(async () => {
      await dataDelete(dataFace, `/v1/knowledge/spaces/${encodeURIComponent(target.spaceId)}`)
      setDeleting(null)
      return `空间「${target.name}」已删除：其中文档已一并删除（不可恢复），成员授权关系随空间移除`
    })
  }

  // 自助加入：请求体只传 spaceId/role。subject 由服务端从登录会话派生
  // （v2.1 批复确认 2：前端固定传值仅是 UX 约束，安全边界在服务端）。
  const selfJoin = (): void => {
    void run(async () => {
      await api.request('knowledge/self-join', { spaceId: joinSpaceId.trim(), role: joinRole })
      setJoinSpaceId('')
      setJoinOpen(false)
      return `已加入空间（角色：${joinRole === 'writer' ? '可写' : '可读'}）`
    })
  }

  // 设计稿 .kb-toolbar：按名称或 Space ID 过滤（纯前端展示过滤；成员谓词仍在服务端）
  const [filter, setFilter] = useState('')
  const [searchFocus, setSearchFocus] = useState(false)
  const filteredSpaces = (spaces ?? []).filter(space => {
    const keyword = filter.trim().toLowerCase()
    if (keyword === '') return true
    return space.name.toLowerCase().includes(keyword) || space.spaceId.toLowerCase().includes(keyword)
  })

  // ── G1 空间卡片计数（打开时前端聚合；数字展示不加后缀——口径说明
  // 由页面级 kb-note 承担，主用户裁决 2026-11-20 去除「（打开时统计）」字样）：
  // 每空间并发调 documents?spaceId=（文档数）+ members（专家数）。
  // 专家口径：members 中非当前登录 Owner 的 subject（人类 Owner 排除；
  // 命名空间约定 emp- 前缀 + 其他非本人主体——不虚构 subjectType 字段）。
  const [spaceCounts, setSpaceCounts] = useState<Record<string, { docs: number; experts: number }>>({})
  useEffect(() => {
    if (spaces === null || view.page !== 'home') return
    let cancelled = false
    void (async () => {
      const results: Record<string, { docs: number; experts: number }> = {}
      await Promise.all(spaces.map(async space => {
        try {
          const [docs, members] = await Promise.all([
            dataGet<{ documents: KnowledgeDocumentRow[] }>(
              dataFace, `/v1/knowledge/documents?spaceId=${encodeURIComponent(space.spaceId)}&limit=100`),
            dataGet<{ members: KnowledgeMemberRow[] }>(
              dataFace, `/v1/knowledge/spaces/${encodeURIComponent(space.spaceId)}/members`),
          ])
          const all = docs.documents ?? []
          // 文档计数不把「回收站」类状态算特殊——四态都是真实文档（failed 也占位）
          const expertRows = (members.members ?? []).filter(m => m.subject !== 'owner-r1')
          results[space.spaceId] = { docs: all.length, experts: expertRows.length }
        } catch {
          // 单空间聚合失败不阻塞其他卡片：留空=未知（显示 …）
        }
      }))
      if (!cancelled) setSpaceCounts(results)
    })()
    return () => { cancelled = true }
  }, [spaces, view.page]) // eslint-disable-line react-hooks/exhaustive-deps

  // ── 首页全文检索（页头 Enter 已提交 submittedQuery；跨空间=不传 spaceId，
  // 成员谓词服务端强制）。结果区替换空间列表（设计稿 kb-search-results）。
  const [searchResult, setSearchResult] = useState<KnowledgeSearchResult | null>(null)
  const [searchBusy, setSearchBusy] = useState(false)
  const [searchError, setSearchError] = useState('')
  useEffect(() => {
    if (view.page !== 'home') return
    const q = submittedQuery.trim()
    if (q === '') { setSearchResult(null); setSearchError(''); return }
    let cancelled = false
    setSearchBusy(true)
    setSearchError('')
    void dataPost<KnowledgeSearchResult>(dataFace, '/v1/knowledge/search', { query: q, limit: 20 })
      .then(response => { if (!cancelled) setSearchResult(response.data ?? { hits: [], totalHits: 0 }) })
      .catch((cause: unknown) => {
        if (!cancelled) {
          setSearchResult(null)
          setSearchError(cause instanceof Error ? errorCodeText(cause.message) : 'owner-request-failed')
        }
      })
      .finally(() => { if (!cancelled) setSearchBusy(false) })
    return () => { cancelled = true }
  }, [submittedQuery, view.page]) // eslint-disable-line react-hooks/exhaustive-deps

  // 检索命中所属空间名（hits 无 spaceId 字段——按 documentId 对全量文档索引反查，
  // 租户公共文档标「租户公共」；查不到显示文档自身标题不虚构空间）
  const [hitSpaceNames, setHitSpaceNames] = useState<Record<string, string>>({})
  useEffect(() => {
    if (searchResult === null || searchResult.hits.length === 0) return
    let cancelled = false
    void (async () => {
      try {
        const [docs, sp] = await Promise.all([
          dataGet<{ documents: KnowledgeDocumentRow[] }>(dataFace, '/v1/knowledge/documents?limit=100'),
          dataGet<{ spaces: KnowledgeSpaceRow[] }>(dataFace, '/v1/knowledge/spaces'),
        ])
        if (cancelled) return
        const spaceById = new Map((sp.spaces ?? []).map(s => [s.spaceId, s.name]))
        const names: Record<string, string> = {}
        for (const doc of docs.documents ?? []) names[doc.documentId] = doc.spaceId === null ? '租户公共' : (spaceById.get(doc.spaceId) ?? doc.spaceId)
        setHitSpaceNames(names)
      } catch { /* 空间名反查失败不阻塞命中展示（不虚构） */ }
    })()
    return () => { cancelled = true }
  }, [searchResult]) // eslint-disable-line react-hooks/exhaustive-deps

  // 检索命中打开的文档详情弹窗（需要完整 KnowledgeDocumentRow：从文档索引补全）
  const [detailDoc, setDetailDoc] = useState<KnowledgeDocumentRow | null>(null)
  const openHitDetail = (hit: KnowledgeSearchHit): void => {
    void (async () => {
      try {
        const docs = await dataGet<{ documents: KnowledgeDocumentRow[] }>(
          dataFace, `/v1/knowledge/documents?limit=100`)
        const doc = (docs.documents ?? []).find(d => d.documentId === hit.documentId) ?? null
        if (doc !== null) setDetailDoc(doc)
      } catch { /* 详情取数失败静默（命中卡片仍在） */ }
    })()
  }

  // 公共文档库（虚拟空间卡片数据源，space_id IS NULL）：零新端点——既有列表
  // 接口 public=1（服务端 spaceIdIsNull 谓词）。卡片计数来自这里；空库时
  // 卡片仍显示（0 份），排序恒在所有空间之后（人类裁决 2026-11-20）。
  const [publicDocs, setPublicDocs] = useState<KnowledgeDocumentRow[] | null>(null)
  useEffect(() => {
    if (view.page !== 'home') return
    let cancelled = false
    void (async () => {
      try {
        const data = await dataGet<{ documents: KnowledgeDocumentRow[] }>(
          dataFace, '/v1/knowledge/documents?public=1&limit=100')
        if (!cancelled) setPublicDocs(data.documents ?? [])
      } catch { /* 公共文档取数失败不阻塞首页（计数留空） */ }
    })()
    return () => { cancelled = true }
  }, [view.page]) // eslint-disable-line react-hooks/exhaustive-deps

  return <>
    {(loadError || notice) && <p role="status" aria-live="polite"
      style={{ ...statusStyle, ...(loadError ? errorStyle : {}) }}>
      {loadError || notice}
    </p>}
    {/* ── 子视图路由（V3 §二：页内切换，不新增一级导航）── */}
    {view.page === 'space' && <KnowledgeSpaceWorkspace
      api={api} spaceId={view.spaceId} spaceName={view.name}
      onBack={() => onNavigate({ page: 'home' })} />}
    {view.page === 'publicDocs' && <KnowledgePublicDocsWorkspace
      api={api} onBack={() => onNavigate({ page: 'home' })} />}
    {view.page === 'assetsV3' && <KnowledgeAssetsViewV3
      api={api} spaces={spaces} spacesLoaded={spaces !== null}
      onBack={() => onNavigate({ page: 'home' })} />}
    {view.page === 'home' && <>
      {/* 首页检索结果区（有提交词时替换空间列表；设计稿 kb-search-results） */}
      {submittedQuery.trim() !== '' && <div style={{ marginTop: 6 }}>
        <div style={kbSectionHeadStyle}>
          <h2 style={{ ...kbSectionTitleStyle, margin: 0 }}>搜索结果</h2>
          <span style={{ fontSize: 11, color: 'var(--boss-agent-owner-shell-muted)' }}>
            {searchBusy ? '检索中…' : searchError !== '' ? '' : searchResult === null ? '' : `「${submittedQuery.trim()}」· ${searchResult.hits.length} 条命中`}
          </span>
        </div>
        {searchError !== '' && <p role="alert" style={{ ...errorStyle, margin: 0 }}>{searchError}</p>}
        {searchBusy && <p style={{ margin: 0, fontSize: 12, color: 'var(--boss-agent-owner-shell-muted)' }}>正在检索企业授权的知识文档…</p>}
        {searchResult !== null && searchResult.vectorDegraded === true
          && <p role="status" style={{ ...statusStyle, color: 'var(--boss-agent-owner-shell-warn)' }}>
            语义通道降级：当前仅关键词结果（向量服务不可用），不保证语义召回。
          </p>}
        {searchResult !== null && searchResult.hits.length === 0 && !searchBusy && searchError === ''
          && <div style={kbEmptyStateStyle}>
            <div style={{ ...kbAvatarStyle, width: 54, height: 54, borderRadius: 17, fontSize: 23, marginBottom: 5 }}>搜</div>
            <h2 style={{ margin: 0, fontSize: 19 }}>未找到相关企业知识</h2>
            <p style={{ margin: 0, color: 'var(--boss-agent-owner-shell-ink2)', fontSize: 12, maxWidth: 420 }}>
              换个关键词试试；检索范围为全部你有权访问的知识空间。
            </p>
          </div>}
        {searchResult !== null && searchResult.hits.length > 0
          && <div style={{ ...cardStyle, maxWidth: 1180, overflow: 'hidden' }} aria-label="搜索结果列表">
            {searchResult.hits.map(hit => <div key={hit.chunkRef} style={kbHitStyle}>
              <div style={kbHitTitleStyle}>{hit.title} <span style={{ fontWeight: 400, color: 'var(--boss-agent-owner-shell-muted)', fontSize: 10 }}>v{hit.version}</span></div>
              <div style={kbHitSpaceStyle}>所属空间：{hitSpaceNames[hit.documentId] ?? '…'}</div>
              <div style={kbHitSnippetStyle}>{highlightSnippet(hit.snippet, submittedQuery)}</div>
              <div style={kbHitFootStyle}>
                <span style={kbHitChannelStyle}>
                  {hit.channel === 'rrf' ? '语义+关键词' : hit.channel === 'vector' ? '语义' : '关键词'}
                  {typeof hit.score === 'number' ? ` · score ${hit.score.toFixed(4)}` : ''}
                </span>
                <button type="button" style={kbGhostButtonStyle} onClick={() => openHitDetail(hit)}>查看文档 →</button>
              </div>
            </div>)}
          </div>}
      </div>}
      {/* 首页主体（无检索词时；设计稿 kb-home-main）：区头 + 过滤工具条 + 卡片网格 */}
      {submittedQuery.trim() === '' && <>
        {/* 首页区头 margin-top 22（8123 定稿 MOCK:214）；
            2026-11-22 人类裁决：「创建知识空间」下移一行，放过滤工具条最右侧 */}
        <div style={{ ...kbSectionHeadStyle, marginTop: 22 }}>
          <h2 style={{ ...kbSectionTitleStyle, margin: 0, marginRight: 10 }}>知识空间</h2>
          <span style={kbTagStyle}>{filteredSpaces.length} 个空间</span>
        </div>
        <div className="ai-library-tools" style={{ ...toolbarStyle, marginBottom: 14, flexWrap: 'nowrap' }}>
          <div style={{ ...kbSearchBarStyle, ...(searchFocus ? kbSearchFocusStyle : {}), flex: 1, minWidth: 0 }}>
            <svg width={14} height={14} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} aria-hidden>
              <circle cx="11" cy="11" r="7" />
              <path d="M21 21l-4.35-4.35" />
            </svg>
            <input style={kbSearchInputStyle} type="search" placeholder="按名称或 Space ID 过滤…"
              aria-label="过滤知识空间" value={filter}
              onChange={event => setFilter(event.target.value)}
              onFocus={() => setSearchFocus(true)} onBlur={() => setSearchFocus(false)} />
          </div>
          <button type="button" style={{ ...buttonStyle, marginLeft: 'auto' }} onClick={() => setCreateOpen(true)}>创建知识空间</button>
        </div>
    {createOpen && <div style={kbModalMaskStyle} role="dialog" aria-modal aria-label="创建知识空间"
      onClick={event => { if (event.target === event.currentTarget && !busy) setCreateOpen(false) }}>
      <div style={{ ...kbModalCardStyle, width: 'min(400px, 94vw)' }}>
        <div style={kbModalHeadStyle}>
          <div>
            <p style={eyebrowStyle}>Knowledge / New space</p>
            <h3 style={kbModalHeadTitleStyle}>创建知识空间</h3>
            <span style={{ fontSize: 11, color: 'var(--boss-agent-owner-shell-muted)' }}>创建后你自动成为该空间的 writer</span>
          </div>
          <button type="button" style={kbModalCloseStyle} aria-label="关闭创建空间" disabled={busy} onClick={() => setCreateOpen(false)}>✕</button>
        </div>
        <div style={{ display: 'grid', gap: 10 }}>
          <label style={{ display: 'grid', gap: 5, fontSize: 11, fontWeight: 600, color: 'var(--boss-agent-owner-shell-ink2)' }}>
            空间名称
            <input style={inlineInputStyle} maxLength={100} placeholder="例如：产品资料库" value={newName}
              onChange={event => setNewName(event.target.value)} aria-label="空间名" />
            <small style={{ fontWeight: 400, color: 'var(--boss-agent-owner-shell-muted)', fontSize: 10 }}>必填 · 同租户内不可重名 · 最长 100 字</small>
          </label>
          <label style={{ display: 'grid', gap: 5, fontSize: 11, fontWeight: 600, color: 'var(--boss-agent-owner-shell-ink2)' }}>
            描述（可选）
            <input style={inlineInputStyle} placeholder="一句话说明这个空间放什么知识" value={newDescription}
              onChange={event => setNewDescription(event.target.value)} aria-label="空间描述" />
            <small style={{ fontWeight: 400, color: 'var(--boss-agent-owner-shell-muted)', fontSize: 10 }}>展示在空间卡片与成员抽屉</small>
          </label>
          <p style={kbNoteStyle}>◇ 创建后你自动成为该空间的 writer，可上传文档与授权 AI 专家。</p>
        </div>
        <div style={kbModalFootStyle}>
          <button type="button" style={buttonStyle} disabled={busy} onClick={() => setCreateOpen(false)}>取消</button>
          <button type="button" style={primaryButtonStyle} disabled={busy || newName.trim() === ''}
            onClick={createSpace}>创建空间</button>
        </div>
      </div>
    </div>}
    {joinOpen && <div style={kbModalMaskStyle} role="dialog" aria-modal aria-label="加入已有空间"
      onClick={event => { if (event.target === event.currentTarget && !busy) setJoinOpen(false) }}>
      <div style={{ ...kbModalCardStyle, width: 'min(400px, 94vw)' }}>
        <div style={kbModalHeadStyle}>
          <div>
            <p style={eyebrowStyle}>Knowledge / Self-join</p>
            <h3 style={kbModalHeadTitleStyle}>加入已有空间</h3>
            <span style={{ fontSize: 11, color: 'var(--boss-agent-owner-shell-muted)' }}>需要同事告知 Space ID；身份由服务端从当前登录会话派生</span>
          </div>
          <button type="button" style={kbModalCloseStyle} aria-label="关闭加入空间" disabled={busy} onClick={() => setJoinOpen(false)}>✕</button>
        </div>
        <div style={{ display: 'grid', gap: 10 }}>
          <label style={{ display: 'grid', gap: 5, fontSize: 11, fontWeight: 600, color: 'var(--boss-agent-owner-shell-ink2)' }}>
            Space ID
            <input style={{ ...inlineInputStyle, fontFamily: 'var(--boss-agent-owner-shell-mono, monospace)' }}
              placeholder="例如：sp-a1b2c3d4" value={joinSpaceId}
              onChange={event => setJoinSpaceId(event.target.value)} aria-label="空间 ID" />
            <small style={{ fontWeight: 400, color: 'var(--boss-agent-owner-shell-muted)', fontSize: 10 }}>由空间创建者或管理员提供；非成员空间不会出现在列表</small>
          </label>
          <label style={{ display: 'grid', gap: 5, fontSize: 11, fontWeight: 600, color: 'var(--boss-agent-owner-shell-ink2)' }}>
            角色
            <KnowledgeRoleSelect value={joinRole} onChange={setJoinRole} ariaLabel="加入角色" />
            <small style={{ fontWeight: 400, color: 'var(--boss-agent-owner-shell-muted)', fontSize: 10 }}>默认 reader；自助加入不支持移除——移除走成员管理路径</small>
          </label>
          <p style={kbNoteStyle}>◇ 你只能加入自己；请求体不携带也不接受替他人指定的身份字段（服务端结构性派生）。</p>
        </div>
        <div style={kbModalFootStyle}>
          <button type="button" style={buttonStyle} disabled={busy} onClick={() => setJoinOpen(false)}>取消</button>
          <button type="button" style={primaryButtonStyle} disabled={busy || joinSpaceId.trim() === ''}
            onClick={selfJoin}>加入空间</button>
        </div>
      </div>
    </div>}
    {spaces === null && loadError === '' && <div style={kbEmptyStateStyle}><p>加载中…</p></div>}
    {spaces !== null && filteredSpaces.length === 0 && loadError === ''
      && <div style={kbEmptyStateStyle}>
        {spaces.length === 0
          ? <>
            <div style={{ ...kbAvatarStyle, width: 54, height: 54, borderRadius: 17, fontSize: 23, marginBottom: 5 }}>知</div>
            <h2 style={{ margin: 0, fontSize: 19 }}>还没有可显示的知识空间</h2>
            <p style={{ margin: 0, color: 'var(--boss-agent-owner-shell-ink2)', fontSize: 12, maxWidth: 420 }}>
              创建第一个知识空间，开始组织企业知识。
            </p>
          </>
          : <p>没有匹配「{filter}」的空间。换个关键词，或清空过滤条件。</p>}
      </div>}
    {/* V3 空间卡片（8123 定稿 kbRenderGrid）：meta=知识资产 N 份 / 已授权专家 N 个
        （G1 前端聚合·打开时统计）；动作=进入空间 → + 成员管理/查看成员。
        上传入口按定稿从卡片移除——上传进空间工作台。 */}
    <div className="ai-grid ai-folders" style={{ ...gridStyle }}>
      {filteredSpaces.map((space, index) => <div key={space.spaceId} style={{ ...cardStyle, minHeight: 0 }}>
        <div style={kbCardTopStyle}>
          <div style={kbIdentityStyle}>
            <Tile n="folder" tone={['jade','amethyst','rose'][index % 3] ?? 'jade'} />
            <div style={{ minWidth: 0 }}>
              <h2 style={kbCardTitleStyle}>{space.name}</h2>
              <p style={kbDescStyle}>{space.description ?? <span style={{ opacity: 0.6 }}>（无描述）</span>}</p>
              <span style={kbIdStyle}>{space.spaceId}</span>
            </div>
          </div>
          {space.myRole !== null && kbRoleBadge(space.myRole)}
        </div>
        <dl style={kbMetaStyle}>
          <dt style={{ color: 'var(--boss-agent-owner-shell-muted)' }}>知识资产</dt>
          <dd style={{ margin: 0, color: 'var(--boss-agent-owner-shell-ink2)', fontWeight: 600 }}>
            {spaceCounts[space.spaceId] === undefined ? '… 份文档' : `${spaceCounts[space.spaceId]!.docs} 份文档`}</dd>
          <dt style={{ color: 'var(--boss-agent-owner-shell-muted)' }}>已授权专家</dt>
          <dd style={{ margin: 0, color: 'var(--boss-agent-owner-shell-ink2)', fontWeight: 600 }}>
            {spaceCounts[space.spaceId] === undefined ? '… 个 AI 专家' : `${spaceCounts[space.spaceId]!.experts} 个 AI 专家`}</dd>
        </dl>
        <div style={kbActionsStyle}>
          <button type="button" style={kbActionsButtonStyle} disabled={busy}
            onClick={() => onNavigate({ page: 'space', spaceId: space.spaceId, name: space.name })}>进入空间 →</button>
          <button type="button" style={{ ...kbActionsButtonStyle, color: 'var(--boss-agent-owner-shell-bad)' }} disabled={busy}
            onClick={() => setDeleting({ spaceId: space.spaceId, name: space.name })}>删除空间</button>
        </div>
      </div>)}
    {/* 公共文档库虚拟卡片：单格尺寸与普通空间卡片一致、恒在所有空间卡片之后
        （人类裁决 2026-11-20：末位 + 尺寸一致；独占整行已按回访裁决取消）。
        非 DB 空间行——文档仍是 space_id IS NULL 的租户公共语义（检索全员可达、
        Agent 默认落点）；卡片仅是展示归口，样式与空间卡片一致。 */}
    {view.page === 'home' && submittedQuery.trim() === '' && <div style={{ ...cardStyle, minHeight: 0 }} aria-label="公共文档库空间卡片">
      <div style={kbCardTopStyle}>
        <div style={kbIdentityStyle}>
          <Tile n="folder" />
          <div style={{ minWidth: 0 }}>
            <h2 style={kbCardTitleStyle}>公共文档库</h2>
            <p style={kbDescStyle}>未归属空间的租户公共文档；租户内全员可读，AI 助手默认落点。</p>
            <span style={kbIdStyle}>tenant-public</span>
          </div>
        </div>
        <span style={kbReaderBadgeStyle}>公共</span>
      </div>
      <dl style={kbMetaStyle}>
        <dt style={{ color: 'var(--boss-agent-owner-shell-muted)' }}>知识资产</dt>
        <dd style={{ margin: 0, color: 'var(--boss-agent-owner-shell-ink2)', fontWeight: 600 }}>
          {publicDocs === null ? '… 份文档' : `${publicDocs.length} 份文档`}</dd>
        <dt style={{ color: 'var(--boss-agent-owner-shell-muted)' }}>已授权专家</dt>
        <dd style={{ margin: 0, color: 'var(--boss-agent-owner-shell-ink2)', fontWeight: 600 }}>全员可见</dd>
      </dl>
      <div style={kbActionsStyle}>
        <button type="button" style={kbActionsButtonStyle} disabled={busy}
          onClick={() => onNavigate({ page: 'publicDocs' })}>进入空间 →</button>
        <button type="button" style={kbActionsButtonStyle} disabled={busy}
          onClick={() => onNavigate({ page: 'assetsV3' })}>全部知识资产</button>
      </div>
    </div>}
    </div>
    </>}
    </>}
    {membersOf !== null && <KnowledgeMembersDrawer
      api={api} spaceId={membersOf.spaceId} spaceName={membersOf.name}
      busy={busy} onClose={() => setMembersOf(null)} onChanged={() => { void load() }} />}
    {deleting !== null && <div style={kbModalMaskStyle} role="alertdialog" aria-modal
      aria-label={`删除空间确认：${deleting.name}`}
      onClick={event => { if (event.target === event.currentTarget) setDeleting(null) }}>
      <div style={{ ...kbModalCardStyle, width: 'min(460px, 94vw)' }}>
        <div style={kbModalHeadStyle}>
          <div>
            <p style={eyebrowStyle}>Knowledge / Space</p>
            <h3 style={kbModalHeadTitleStyle}>删除空间「{deleting.name}」</h3>
          </div>
          <button type="button" style={kbModalCloseStyle} aria-label="关闭删除确认" onClick={() => setDeleting(null)}>✕</button>
        </div>
        <div style={{ display: 'grid', gap: 10 }}>
          <p style={{ ...kbWarnNoteStyle, margin: 0 }}>
            <strong>确定要删除这个知识空间吗？</strong>
          </p>
          <p style={{ margin: 0, fontSize: 12, color: 'var(--boss-agent-owner-shell-ink)' }}>
            删除后：该空间的<strong>文档将全部删除且不可恢复</strong>（含分块与索引）；
            该空间的<strong>成员授权关系将全部移除</strong>；空间名称释放，可重建同名空间。删除操作会记入审计日志。
          </p>
        </div>
        <div style={kbModalFootStyle}>
          <button type="button" style={buttonStyle} disabled={busy} onClick={() => setDeleting(null)}>取消</button>
          <button type="button" style={{ ...primaryButtonStyle, background: 'var(--boss-agent-owner-shell-bad)' }} disabled={busy}
            onClick={deleteSpace}>{busy ? '删除中…' : '确认删除'}</button>
        </div>
      </div>
    </div>}
    {detailDoc !== null && <KnowledgeDocumentDetail
      api={api} document={detailDoc} onClose={() => setDetailDoc(null)} />}
  </>
}

/** 公共文档库工作台（虚拟空间，人类裁决 2026-11-20）：文档列表（public=1）+
 * 库内检索（search spaceId:'null'——服务端只搜租户公共）+ 上传（省略 spaceId
 * 即租户公共落点，与 AI 助手 ingest 默认同口径）+ owner 管理动作（重试/删除，
 * 与「全部知识资产」页同端点同语义；删除单事务清理不可恢复）。无成员管理
 * （公共语义无成员）。 */
function KnowledgePublicDocsWorkspace({ api, onBack }: {
  api: OwnerApi
  onBack(): void
}): ReactNode {
  const [documents, setDocuments] = useState<KnowledgeDocumentRow[] | null>(null)
  const [loadError, setLoadError] = useState('')
  const [notice, setNotice] = useState('')
  const [busy, setBusy] = useState(false)
  const [docFilter, setDocFilter] = useState('')
  const [docFilterFocus, setDocFilterFocus] = useState(false)
  const [uploadOpen, setUploadOpen] = useState(false)
  const [detailOf, setDetailOf] = useState<KnowledgeDocumentRow | null>(null)
  const [confirming, setConfirming] = useState<{ kind: 'remove' | 'retry'; doc: KnowledgeDocumentRow } | null>(null)

  const face = createKnowledgeApiFace(api)
  const dataFace: KnowledgeDataFace = { face, api }

  const load = async (): Promise<void> => {
    try {
      const docData = await dataGet<{ documents: KnowledgeDocumentRow[] }>(
        dataFace, '/v1/knowledge/documents?public=1&limit=100')
      setDocuments(docData.documents ?? [])
      setLoadError('')
    } catch (cause) {
      setLoadError(cause instanceof Error ? errorCodeText(cause.message) : 'owner-request-failed')
    }
  }
  useEffect(() => { void load() }, []) // eslint-disable-line react-hooks/exhaustive-deps

  const pending = (documents ?? []).some(doc => doc.status === 'queued' || doc.status === 'parsing')
  useConditionalPoll(pending, () => { void load() }, [documents])

  // 库内检索：spaceId 传 'null' 字面量 = 服务端只搜租户公共（既有语义）
  const [pubQuery, setPubQuery] = useState('')
  const [pubSubmitted, setPubSubmitted] = useState('')
  const [pubSearch, setPubSearch] = useState<KnowledgeSearchResult | null>(null)
  useEffect(() => {
    const q = pubSubmitted.trim()
    if (q === '') { setPubSearch(null); return }
    let cancelled = false
    void dataPost<KnowledgeSearchResult>(dataFace, '/v1/knowledge/search', {
      query: q, limit: 20, spaceId: 'null',
    }).then(response => { if (!cancelled) setPubSearch(response.data ?? { hits: [], totalHits: 0 }) })
      .catch((cause: unknown) => {
        if (!cancelled) setLoadError(cause instanceof Error ? errorCodeText(cause.message) : 'owner-request-failed')
      })
    return () => { cancelled = true }
  }, [pubSubmitted]) // eslint-disable-line react-hooks/exhaustive-deps

  const retryDoc = (doc: KnowledgeDocumentRow): void => {
    void (async () => {
      setBusy(true)
      setNotice('')
      try {
        await dataPost(dataFace, `/v1/knowledge/documents/${encodeURIComponent(doc.documentId)}/retry`, {})
        setNotice('重试已受理（新任务，旧失败记录保留）')
        await load()
      } catch (cause) {
        setLoadError(cause instanceof Error ? errorCodeText(cause.message) : 'owner-request-failed')
      } finally {
        setBusy(false)
      }
    })()
  }

  // 删除（owner 管理动作，与「全部知识资产」页同端点同语义：单事务清理，不可恢复）
  const removeDoc = (doc: KnowledgeDocumentRow): void => {
    void (async () => {
      setBusy(true)
      setNotice('')
      try {
        await dataDelete(dataFace, `/v1/knowledge/documents/${encodeURIComponent(doc.documentId)}`)
        setNotice(`已删除「${doc.title}」`)
        await load()
      } catch (cause) {
        setLoadError(cause instanceof Error ? errorCodeText(cause.message) : 'owner-request-failed')
      } finally {
        setBusy(false)
      }
    })()
  }

  const filteredDocs = (documents ?? []).filter(doc =>
    doc.title.toLowerCase().includes(docFilter.trim().toLowerCase()))

  return <>
    {(loadError || notice) && <p role="status" aria-live="polite"
      style={{ ...statusStyle, ...(loadError ? errorStyle : {}) }}>
      {loadError || notice}
    </p>}
    <header style={{ ...headerStyle, display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 20 }}>
      <div>
        <p style={kbBreadcrumbStyle}>Boss Agent / Knowledge / <span>公共文档库</span></p>
        <h1 style={titleStyle}>公共文档库</h1>
        <p style={introStyle}>
          未归属知识空间的租户公共文档：租户内全员可读、AI 助手导入的默认落点；
          检索范围内自动包含本库。
        </p>
      </div>
      <button type="button" style={buttonStyle} onClick={onBack}>← 返回知识空间</button>
    </header>
    <div style={{ ...kbAssetsFiltersStyle, gap: 12 }}>
      <div style={{ ...kbSearchBarStyle, ...(docFilterFocus ? kbSearchFocusStyle : {}) }}>
        <svg width={14} height={14} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} aria-hidden>
          <circle cx="11" cy="11" r="7" />
          <path d="M21 21l-4.35-4.35" />
        </svg>
        <input style={kbSearchInputStyle} type="search" placeholder="在公共文档库内搜索文档…"
          aria-label="公共库文档过滤" value={docFilter}
          onChange={event => setDocFilter(event.target.value)}
          onKeyDown={event => { if (event.key === 'Enter') setPubSubmitted(docFilter.trim()) }}
          onFocus={() => setDocFilterFocus(true)} onBlur={() => setDocFilterFocus(false)} />
      </div>
      <button type="button" style={primaryButtonStyle} disabled={busy}
        onClick={() => setUploadOpen(true)}>上传知识文档</button>
    </div>
    {/* 库内全文检索命中（spaceId:'null'） */}
    {pubSearch !== null && <>
      <p style={{ margin: '0 0 8px', fontSize: 11, color: 'var(--boss-agent-owner-shell-muted)' }}>
        「{pubSubmitted}」在公共文档库内命中 {pubSearch.hits.length} 条
        {pubSearch.vectorDegraded === true ? ' · 语义通道降级：仅关键词结果' : ''}
        <button type="button" style={{ ...kbGhostButtonStyle, marginLeft: 8 }}
          onClick={() => { setPubSubmitted(''); setPubQuery(''); setPubSearch(null) }}>清除检索</button>
      </p>
      <div style={{ ...cardStyle, maxWidth: 1180, overflow: 'hidden', marginBottom: 14 }}>
        {pubSearch.hits.map(hit => <div key={hit.chunkRef} style={kbHitStyle}>
          <div style={kbHitTitleStyle}>{hit.title} <span style={{ fontWeight: 400, color: 'var(--boss-agent-owner-shell-muted)', fontSize: 10 }}>v{hit.version}</span></div>
          <div style={kbHitSnippetStyle}>{highlightSnippet(hit.snippet, pubSubmitted)}</div>
          <div style={kbHitFootStyle}>
            <span style={kbHitChannelStyle}>
              {hit.channel === 'rrf' ? '语义+关键词' : hit.channel === 'vector' ? '语义' : '关键词'}
              {typeof hit.score === 'number' ? ` · score ${hit.score.toFixed(4)}` : ''}
            </span>
            <button type="button" style={kbGhostButtonStyle}
              onClick={() => {
                const doc = (documents ?? []).find(d => d.documentId === hit.documentId)
                if (doc !== undefined) setDetailOf(doc)
              }}>查看文档 →</button>
          </div>
        </div>)}
        {pubSearch.hits.length === 0
          && <p style={kbListNoteStyle}>公共文档库内没有命中。</p>}
      </div>
    </>}
    {/* 文档行（与空间工作台同一行样式与动作） */}
    <div style={{ ...cardStyle, maxWidth: 1180, overflow: 'hidden' }} aria-label="公共文档库文档列表">
      {documents !== null && filteredDocs.length === 0
        && <p style={kbListNoteStyle}>
          {documents.length === 0
            ? '公共文档库暂无文档。用右上角「上传知识文档」导入（不挂空间即入本库）。'
            : `没有匹配「${docFilter}」的文档。`}
        </p>}
      {filteredDocs.map(doc => <div key={doc.documentId} data-aurora-doc="" style={kbDocRowStyle}>
        <span style={kbDocIconStyle} aria-hidden>{kbDocIconText(doc.title)}</span>
        <div style={{ minWidth: 0 }}>
          <div style={kbDocNameStyle}>{doc.title} <span style={{ fontWeight: 400, color: 'var(--boss-agent-owner-shell-muted)', fontSize: 10 }}>v{doc.version}</span></div>
          <div style={kbDocSubStyle}>
            {doc.status === 'failed'
              ? `${failureCodeText(doc.failureCode)} · ${Math.round(doc.byteSize / 1024)}KB · 更新 ${formatKbTime(doc.updatedAt)}`
              : `${Math.round(doc.byteSize / 1024)}KB · 更新 ${formatKbTime(doc.updatedAt)}`}
          </div>
        </div>
        <div style={kbDocActionsStyle}>
          {kbV3StatusBadge(doc.status, kbV3StatusLabel[doc.status])}
          {doc.status === 'failed' && <button type="button" style={kbGhostButtonStyle} disabled={busy}
            onClick={() => setConfirming({ kind: 'retry', doc })}>重试</button>}
          <button type="button" style={kbGhostButtonStyle} disabled={busy}
            onClick={() => setDetailOf(doc)}>查看详情</button>
          <button type="button" style={kbGhostButtonStyle} disabled={busy}
            onClick={() => setConfirming({ kind: 'remove', doc })}>删除</button>
        </div>
      </div>)}
    </div>
    {uploadOpen && <KnowledgePublicUploadModal
      api={api} onClose={() => setUploadOpen(false)}
      onDone={(message) => { setUploadOpen(false); setNotice(message); void load() }} />}
    {confirming !== null && <div style={kbModalMaskStyle} role="dialog" aria-modal aria-label="操作确认">
      <div style={{ ...kbModalCardStyle, width: 'min(380px, 94vw)' }}>
        <div style={kbModalHeadStyle}>
          <div><h3 style={kbModalHeadTitleStyle}>{confirming.kind === 'remove' ? '删除文档？' : '重试解析？'}</h3>
            <span style={{ fontSize: 11, color: 'var(--boss-agent-owner-shell-muted)' }}>{confirming.doc.title}</span></div>
          <button type="button" style={kbModalCloseStyle} aria-label="关闭确认" onClick={() => setConfirming(null)}>✕</button>
        </div>
        <p style={confirming.kind === 'remove'
          ? { ...kbNoteStyle, color: 'var(--boss-agent-owner-shell-bad)', background: '#fbecec', borderColor: '#eccfcf' }
          : kbNoteStyle}>
          {confirming.kind === 'remove'
            ? `确定删除「${confirming.doc.title}」？删除为单事务清理（文档、分块、任务与向量一并移除），不可恢复。`
            : '◇ 重试创建新解析任务，旧失败记录保留（既有重试语义）。'}</p>
        <div style={kbModalFootStyle}>
          <button type="button" style={buttonStyle} onClick={() => setConfirming(null)}>取消</button>
          <button type="button" style={confirming.kind === 'remove'
            ? { ...primaryButtonStyle, background: 'var(--boss-agent-owner-shell-bad)' } : primaryButtonStyle}
            disabled={busy}
            onClick={() => {
              const { kind, doc } = confirming
              setConfirming(null)
              if (kind === 'remove') removeDoc(doc)
              else retryDoc(doc)
            }}>{busy ? '执行中…' : confirming.kind === 'remove' ? '确认删除' : '重试'}</button>
        </div>
      </div>
    </div>}
    {detailOf !== null && <KnowledgeDocumentDetail
      api={api} document={detailOf} onClose={() => setDetailOf(null)} />}
  </>
}

/** 公共库上传弹窗：与空间上传同一 multipart 端点，仅不传 spaceId
 * （NULL 空间语义=租户公共；与 AI 助手 ingest 默认落点一致）。 */
function KnowledgePublicUploadModal({ api, onClose, onDone }: {
  api: OwnerApi
  onClose(): void
  onDone(message: string): void
}): ReactNode {
  return <KnowledgeSpaceUploadModal
    api={api} spaceId="" spaceName="公共文档库" omitSpaceId
    onClose={onClose} onDone={onDone} />
}

/** 空间详情工作台（V3 §四 / 8123 定稿 kb-page-space）：面包屑头部 + 知识资产 /
 * AI 专家权限两 Tab。知识资产=空间内文档（documents?spaceId=）+ 空间内搜索（
 * search 带 spaceId）+ 上传（既有四步流程弹窗）；AI 专家权限=真实 members 表
 * 读写（G3：明示「尚未接入运行时强制校验」，不模拟已生效）。 */
function KnowledgeSpaceWorkspace({ api, spaceId, spaceName, onBack }: {
  api: OwnerApi
  spaceId: string
  spaceName: string
  onBack(): void
}): ReactNode {
  const [spaceTab, setSpaceTab] = useState<'assets' | 'experts'>('assets')
  const [space, setSpace] = useState<KnowledgeSpaceRow | null>(null)
  const [documents, setDocuments] = useState<KnowledgeDocumentRow[] | null>(null)
  const [loadError, setLoadError] = useState('')
  const [notice, setNotice] = useState('')
  const [busy, setBusy] = useState(false)
  const [docFilter, setDocFilter] = useState('')
  const [docFilterFocus, setDocFilterFocus] = useState(false)
  const [uploadOpen, setUploadOpen] = useState(false)
  const [detailOf, setDetailOf] = useState<KnowledgeDocumentRow | null>(null)
  const [confirming, setConfirming] = useState<{ kind: 'retry'; doc: KnowledgeDocumentRow } | null>(null)

  const face = createKnowledgeApiFace(api)
  const dataFace: KnowledgeDataFace = { face, api }

  const load = async (): Promise<void> => {
    try {
      const [docData, spaceData] = await Promise.all([
        dataGet<{ documents: KnowledgeDocumentRow[] }>(
          dataFace, `/v1/knowledge/documents?spaceId=${encodeURIComponent(spaceId)}&limit=100`),
        dataGet<{ spaces: KnowledgeSpaceRow[] }>(dataFace, '/v1/knowledge/spaces'),
      ])
      setDocuments(docData.documents ?? [])
      setSpace(spaceData.spaces?.find(s => s.spaceId === spaceId) ?? null)
      setLoadError('')
    } catch (cause) {
      setLoadError(cause instanceof Error ? errorCodeText(cause.message) : 'owner-request-failed')
    }
  }
  useEffect(() => { void load() }, [spaceId]) // eslint-disable-line react-hooks/exhaustive-deps

  const pending = (documents ?? []).some(doc => doc.status === 'queued' || doc.status === 'parsing')
  useConditionalPoll(pending, () => { void load() }, [documents])

  // 空间内搜索（复用同一 search API 带 spaceId 定参——不另建逻辑）
  const [spaceQuery, setSpaceQuery] = useState('')
  const [spaceSubmitted, setSpaceSubmitted] = useState('')
  const [spaceSearch, setSpaceSearch] = useState<KnowledgeSearchResult | null>(null)
  useEffect(() => {
    const q = spaceSubmitted.trim()
    if (q === '') { setSpaceSearch(null); return }
    let cancelled = false
    void dataPost<KnowledgeSearchResult>(dataFace, '/v1/knowledge/search', {
      query: q, limit: 20, spaceId,
    }).then(response => { if (!cancelled) setSpaceSearch(response.data ?? { hits: [], totalHits: 0 }) })
      .catch((cause: unknown) => {
        if (!cancelled) setLoadError(cause instanceof Error ? errorCodeText(cause.message) : 'owner-request-failed')
      })
    return () => { cancelled = true }
  }, [spaceSubmitted, spaceId]) // eslint-disable-line react-hooks/exhaustive-deps

  const myRole = space?.myRole ?? null
  const isWriter = myRole === 'writer'
  const filteredDocs = (documents ?? []).filter(doc => {
    const keyword = docFilter.trim().toLowerCase()
    if (keyword === '') return true
    return doc.title.toLowerCase().includes(keyword)
  })

  return <>
    {(loadError || notice) && <p role="status" aria-live="polite"
      style={{ ...statusStyle, ...(loadError ? errorStyle : {}) }}>
      {loadError || notice}
    </p>}
    <header style={{ ...headerStyle, display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 20 }}>
      <div>
        <p style={kbBreadcrumbStyle}>Boss Agent / Knowledge / <span>{spaceName}</span></p>
        <h1 style={titleStyle}>{spaceName}</h1>
        <p style={introStyle}>
          {(space?.description ?? '') !== '' && space?.description !== null && space !== null ? `${space.description} · ` : ''}
          Space ID {spaceId} · 你的角色：{myRole === 'writer' ? 'writer（可上传与管理）' : myRole === 'reader' ? 'reader（可检索与读取）' : '…'}
        </p>
      </div>
      <button type="button" style={buttonStyle} onClick={onBack}>← 返回知识空间</button>
    </header>
    <div role="tablist" aria-label="空间工作台视图" style={kbSettingsTabsStyle}>
      <button type="button" role="tab" aria-selected={spaceTab === 'assets'} style={kbSettingsTabStyle(spaceTab === 'assets')}
        onClick={() => setSpaceTab('assets')}>知识资产</button>
      <button type="button" role="tab" aria-selected={spaceTab === 'experts'} style={kbSettingsTabStyle(spaceTab === 'experts')}
        onClick={() => setSpaceTab('experts')}>权限管理</button>
    </div>
    {spaceTab === 'assets' && <>
      <div style={{ ...kbAssetsFiltersStyle, gap: 12 }}>
        <div style={{ ...kbSearchBarStyle, ...(docFilterFocus ? kbSearchFocusStyle : {}) }}>
          <svg width={14} height={14} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} aria-hidden>
            <circle cx="11" cy="11" r="7" />
            <path d="M21 21l-4.35-4.35" />
          </svg>
          <input style={kbSearchInputStyle} type="search" placeholder="在当前空间内搜索文档…"
            aria-label="空间内文档过滤" value={docFilter}
            onChange={event => setDocFilter(event.target.value)}
            onKeyDown={event => { if (event.key === 'Enter') setSpaceSubmitted(docFilter.trim()) }}
            onFocus={() => setDocFilterFocus(true)} onBlur={() => setDocFilterFocus(false)} />
        </div>
        {isWriter && <button type="button" style={primaryButtonStyle} disabled={busy}
          onClick={() => setUploadOpen(true)}>上传知识文档</button>}
      </div>
      {/* 空间内全文检索命中（Enter 提交；同一 search API 带 spaceId） */}
      {spaceSearch !== null && <>
        <p style={{ margin: '0 0 8px', fontSize: 11, color: 'var(--boss-agent-owner-shell-muted)' }}>
          「{spaceSubmitted}」在本空间内命中 {spaceSearch.hits.length} 条
          {spaceSearch.vectorDegraded === true ? ' · 语义通道降级：仅关键词结果' : ''}
          <button type="button" style={{ ...kbGhostButtonStyle, marginLeft: 8 }}
            onClick={() => { setSpaceSubmitted(''); setSpaceQuery(''); setSpaceSearch(null) }}>清除检索</button>
        </p>
        <div style={{ ...cardStyle, maxWidth: 1180, overflow: 'hidden', marginBottom: 14 }}>
          {spaceSearch.hits.map(hit => <div key={hit.chunkRef} style={kbHitStyle}>
            <div style={kbHitTitleStyle}>{hit.title} <span style={{ fontWeight: 400, color: 'var(--boss-agent-owner-shell-muted)', fontSize: 10 }}>v{hit.version}</span></div>
            <div style={kbHitSnippetStyle}>{highlightSnippet(hit.snippet, spaceSubmitted)}</div>
            <div style={kbHitFootStyle}>
              <span style={kbHitChannelStyle}>
                {hit.channel === 'rrf' ? '语义+关键词' : hit.channel === 'vector' ? '语义' : '关键词'}
                {typeof hit.score === 'number' ? ` · score ${hit.score.toFixed(4)}` : ''}
              </span>
              <button type="button" style={kbGhostButtonStyle}
                onClick={() => {
                  const doc = (documents ?? []).find(d => d.documentId === hit.documentId)
                  if (doc !== undefined) setDetailOf(doc)
                }}>查看文档 →</button>
            </div>
          </div>)}
          {spaceSearch.hits.length === 0
            && <p style={kbListNoteStyle}>本空间内没有命中。</p>}
        </div>
      </>}
      {/* 空间内文档行（kb-doc-row：类型图标 + 名称/v + 大小·更新时间 + 状态徽标与动作） */}
      <div style={{ ...cardStyle, maxWidth: 1180, overflow: 'hidden' }} aria-label="空间内文档列表">
        {documents !== null && filteredDocs.length === 0
          && <p style={kbListNoteStyle}>
            {documents.length === 0
              ? `本空间暂无文档。${isWriter ? '用右上角「上传知识文档」导入。' : ''}`
              : `没有匹配「${docFilter}」的文档。`}
          </p>}
        {filteredDocs.map(doc => <div key={doc.documentId} data-aurora-doc="" style={kbDocRowStyle}>
          <span style={kbDocIconStyle} aria-hidden>{kbDocIconText(doc.title)}</span>
          <div style={{ minWidth: 0 }}>
            <div style={kbDocNameStyle}>{doc.title} <span style={{ fontWeight: 400, color: 'var(--boss-agent-owner-shell-muted)', fontSize: 10 }}>v{doc.version}</span></div>
            <div style={kbDocSubStyle}>
              {doc.status === 'failed'
                ? `${failureCodeText(doc.failureCode)} · ${Math.round(doc.byteSize / 1024)}KB · 更新 ${formatKbTime(doc.updatedAt)}`
                : `${Math.round(doc.byteSize / 1024)}KB · 更新 ${formatKbTime(doc.updatedAt)}`}
            </div>
          </div>
          <div style={kbDocActionsStyle}>
            {kbV3StatusBadge(doc.status, kbV3StatusLabel[doc.status])}
            {doc.status === 'failed' && <button type="button" style={kbGhostButtonStyle} disabled={busy}
              onClick={() => setConfirming({ kind: 'retry', doc })}>重试</button>}
            <button type="button" style={kbGhostButtonStyle} disabled={busy}
              onClick={() => setDetailOf(doc)}>查看详情</button>
          </div>
        </div>)}
      </div>
    </>}
    {spaceTab === 'experts' && <KnowledgeSpaceExpertsPane
      api={api} spaceId={spaceId} spaceName={spaceName} isWriter={isWriter}
      onError={setLoadError} onNotice={setNotice} />}
    {uploadOpen && <KnowledgeSpaceUploadModal
      api={api} spaceId={spaceId} spaceName={spaceName}
      onClose={() => setUploadOpen(false)} onDone={(message) => {
        setUploadOpen(false)
        setNotice(message)
        void load()
      }} />}
    {detailOf !== null && <KnowledgeDocumentDetail
      api={api} document={detailOf} onClose={() => setDetailOf(null)} />}
    {confirming !== null && <div role="alertdialog" aria-label="重试确认"
      style={{ ...kbDetailBlockStyle, maxWidth: 1180, borderColor: '#ebd7b6', background: '#fbf2e5' }}>
      <span style={{ fontSize: 12, color: 'var(--boss-agent-owner-shell-ink)' }}>
        确定重试「{confirming.doc.title}」？重试会提交一个新解析任务，旧的失败记录保留可追溯。</span>
      <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
        <button type="button" style={buttonStyle} disabled={busy} onClick={() => setConfirming(null)}>取消</button>
        <button type="button" style={primaryButtonStyle} disabled={busy}
          onClick={() => {
            const { doc } = confirming
            setConfirming(null)
            void (async () => {
              setBusy(true)
              setNotice('')
              try {
                await dataPost(dataFace, `/v1/knowledge/documents/${encodeURIComponent(doc.documentId)}/retry`, {})
                setNotice('重试已受理（新任务，旧失败记录保留）')
                await load()
              } catch (cause) {
                setLoadError(cause instanceof Error ? errorCodeText(cause.message) : 'owner-request-failed')
              } finally {
                setBusy(false)
              }
            })()
          }}>{busy ? '执行中…' : '确认重试'}</button>
      </div>
    </div>}
  </>
}

/** 空间工作台 Tab 二：AI 专家权限（G3——真实 members 表读写 + 明示未生效）。
 * 融合了原卡片「成员管理」抽屉的全部能力（2026-11-22 人类裁决：成员管理并入本
 * 面板）：列表=GET members（全部主体如实展示：人类成员与 AI 专家都来自同一表，
 * 系统无 subjectType 字段，行内不虚构类型徽标，已知专家以 employee/list 匹配 ✦）；
 * 人类成员=「为他人授权」账号直授（任意同租户账号 + 角色，与原抽屉同语义）；
 * AI 专家=添加弹窗（employee/list 拉已发布专家清单，不校验候选时账号直填兜底）；
 * 授权经既有 POST members（SpaceService 事务内审计）。每处明示：专家执行链
 * 身份打通（W5.3）前，专家检索鉴权不生效；人类成员的角色权限实时生效。 */
function KnowledgeSpaceExpertsPane({ api, spaceId, spaceName, isWriter, onError, onNotice }: {
  api: OwnerApi
  spaceId: string
  spaceName: string
  isWriter: boolean
  onError(message: string): void
  onNotice(message: string): void
}): ReactNode {
  const [members, setMembers] = useState<KnowledgeMemberRow[] | null>(null)
  const [addOpen, setAddOpen] = useState(false)
  const [employees, setEmployees] = useState<Array<{ employeeId: string; name: string; status: string }>>([])
  // 同租户人类账号清单（principal/list RPC；授权下拉的成员账号候选）
  const [principals, setPrincipals] = useState<Array<{ userId: string; displayName: string; disabled: boolean }>>([])
  const [newSubject, setNewSubject] = useState('')
  const [newRole, setNewRole] = useState<'reader' | 'writer'>('reader')
  const [rowBusy, setRowBusy] = useState('')
  const [confirming, setConfirming] = useState<{ subject: string; role: 'reader' | 'writer' | null } | null>(null)

  const face = createKnowledgeApiFace(api)
  const dataFace: KnowledgeDataFace = { face, api }

  const load = async (): Promise<void> => {
    try {
      const data = await dataGet<{ members: KnowledgeMemberRow[] }>(
        dataFace, `/v1/knowledge/spaces/${encodeURIComponent(spaceId)}/members`)
      setMembers(data.members ?? [])
      onError('')
    } catch (cause) {
      onError(cause instanceof Error ? selfJoinErrorText(cause.message) : 'owner-request-failed')
    }
  }
  useEffect(() => { void load() }, [spaceId]) // eslint-disable-line react-hooks/exhaustive-deps

  // 授权弹窗打开时拉候选：已发布 AI 专家（employee/list）+ 同租户人类账号（principal/list）。
  // 两路各自失败互不拖累：失败侧候选为空，弹窗内如实提示。
  useEffect(() => {
    if (!addOpen) return
    void api.request<{ employeeId: string; name: string; status: string }[]>('employee/list')
      .then(list => { setEmployees((list ?? []).filter(e => e.status === 'published')) })
      .catch(() => { setEmployees([]) })
    void api.request<{ userId: string; displayName: string; disabled: boolean }[]>('principal/list')
      .then(list => { setPrincipals(list ?? []) })
      .catch(() => { setPrincipals([]) })
  }, [addOpen]) // eslint-disable-line react-hooks/exhaustive-deps

  const setMember = async (targetSubject: string, targetRole: 'reader' | 'writer' | null): Promise<void> => {
    setRowBusy(targetSubject)
    try {
      await dataPost(dataFace, `/v1/knowledge/spaces/${encodeURIComponent(spaceId)}/members`,
        { subject: targetSubject, role: targetRole })
      onError('')
      await load()
    } catch (cause) {
      onError(cause instanceof Error ? selfJoinErrorText(cause.message) : 'owner-request-failed')
    } finally {
      setRowBusy('')
      setConfirming(null)
    }
  }

  const confirmText = confirming === null ? ''
    : confirming.role === null
      ? `确定移除「${confirming.subject}」对该空间的访问？移除后其立即失去检索与读取权限（服务端实时撤权）。`
      : `确定把「${confirming.subject}」调整为${confirming.role === 'writer' ? '可写（可上传与管理文档）' : '可读（仅检索与读取）'}？`

  // 下拉候选（2026-11-22 人类裁决）：未授权 AI 专家在前（✦ 名字 + ID），
  // 未授权成员账号在后（display_name + user_id）；value 统一为 subject 字符串。
  const candidates = employees
    .filter(e => !(members ?? []).some(m => m.subject === e.employeeId))
    .map(e => ({ subject: e.employeeId, label: `✦ ${e.name}`, sub: e.employeeId, expert: true }))
    .concat(
      principals
        .filter(p => !p.disabled && !(members ?? []).some(m => m.subject === p.userId))
        .map(p => ({ subject: p.userId, label: p.displayName, sub: p.userId, expert: false })),
    )

  return <>
    <p style={{ ...kbWarnNoteStyle, marginBottom: 12 }} role="status">
      <strong>当前授权配置尚未接入运行时强制校验</strong>——授权记录真实写入空间成员表（服务端持久化 + 审计），
      但 AI 专家执行链身份打通（W5.3）前，专家会话检索尚不按此表鉴权；本页不模拟「已生效」。
      人类成员的角色权限实时生效（撤权即时）。
    </p>
    <div style={kbSectionHeadStyle}>
      <h2 style={{ ...kbSectionTitleStyle, margin: 0 }}>已授权主体（{members?.length ?? '…'}）</h2>
      {isWriter && <button type="button" style={buttonStyle}
        onClick={() => setAddOpen(true)}>授权管理</button>}
    </div>
    <div style={{ ...cardStyle, maxWidth: 1180, overflow: 'hidden' }} aria-label="AI 专家授权列表">
      {members !== null && members.length === 0
        && <p style={kbListNoteStyle}>尚无授权记录。</p>}
      {(members ?? []).map(member => {
        const knownEmployee = employees.find(e => e.employeeId === member.subject)
        return <div key={member.subject} data-aurora-doc="" style={kbMemberRowStyle}>
          <span style={kbMemberAvatarStyle} aria-hidden>{knownEmployee !== undefined ? '✦' : kbAvatarText(member.subject)}</span>
          <div style={{ minWidth: 0 }}>
            <div style={kbMemberNameStyle}>{knownEmployee !== undefined ? `✦ ${knownEmployee.name}` : member.subject}</div>
            <div style={kbMemberSubStyle}>{member.subject}{knownEmployee !== undefined ? ' · AI 专家' : ''}</div>
          </div>
          <div style={kbMemberBadgesStyle}>
            {kbRoleBadge(member.role)}
            {isWriter && <>
              {member.role === 'writer'
                ? <button type="button" style={kbGhostButtonStyle} disabled={rowBusy !== ''}
                    onClick={() => setConfirming({ subject: member.subject, role: 'reader' })}>降为 reader</button>
                : <button type="button" style={kbGhostButtonStyle} disabled={rowBusy !== ''}
                    onClick={() => setConfirming({ subject: member.subject, role: 'writer' })}>升为 writer</button>}
              <button type="button" style={{ ...kbGhostButtonStyle, color: 'var(--boss-agent-owner-shell-bad)' }} disabled={rowBusy !== ''}
                onClick={() => setConfirming({ subject: member.subject, role: null })}>移除</button>
            </>}
          </div>
        </div>
      })}
    </div>
    {/* 授权管理弹窗（2026-11-22 人类裁决：「添加 AI 专家」与「为他人授权」合并）：
        主体=下拉（未授权 AI 专家在前 ✦，未授权同租户成员账号在后），角色二选一，
        POST members 同一语义（SpaceService 事务内审计）。清单拉取失败时如实提示。 */}
    {addOpen && <div style={kbModalMaskStyle} role="dialog" aria-modal aria-label="授权管理"
      onClick={event => { if (event.target === event.currentTarget) setAddOpen(false) }}>
      <div style={{ ...kbModalCardStyle, width: 'min(460px, 94vw)' }}>
        <div style={kbModalHeadStyle}>
          <div>
            <p style={eyebrowStyle}>Knowledge / Access</p>
            <h3 style={kbModalHeadTitleStyle}>授权成员到「{spaceName}」</h3>
            <span style={{ fontSize: 11, color: 'var(--boss-agent-owner-shell-muted)' }}>AI 专家与成员账号统一授权；越权 subject 由服务端拒绝并审计</span>
          </div>
          <button type="button" style={kbModalCloseStyle} aria-label="关闭授权管理" onClick={() => setAddOpen(false)}>✕</button>
        </div>
        <div style={{ display: 'grid', gap: 10 }}>
          <label style={{ display: 'grid', gap: 5, fontSize: 11, fontWeight: 600, color: 'var(--boss-agent-owner-shell-ink2)' }}>
            授权主体
            <select style={inlineInputStyle} value={newSubject} aria-label="授权主体"
              onChange={event => setNewSubject(event.target.value)}>
              <option value="" disabled>{candidates.length > 0 ? '选择要授权的 AI 专家或成员账号…' : '暂无可选主体（清单拉取失败）'}</option>
              {candidates.some(c => c.expert) && <optgroup label="AI 专家">
                {candidates.filter(c => c.expert).map(c => <option key={c.subject} value={c.subject}>{c.label}（{c.sub}）</option>)}
              </optgroup>}
              {candidates.some(c => !c.expert) && <optgroup label="成员账号">
                {candidates.filter(c => !c.expert).map(c => <option key={c.subject} value={c.subject}>{c.label}（{c.sub}）</option>)}
              </optgroup>}
            </select>
            <small style={{ fontWeight: 400, color: 'var(--boss-agent-owner-shell-muted)', fontSize: 10 }}>
              系统成员表无主体类型字段——按不透明 subject 存储（≤200 字符）
            </small>
          </label>
          <label style={{ display: 'grid', gap: 5, fontSize: 11, fontWeight: 600, color: 'var(--boss-agent-owner-shell-ink2)' }}>
            授权角色
            <KnowledgeRoleSelect value={newRole} onChange={setNewRole} ariaLabel="授权角色" />
          </label>
          <p style={kbNoteStyle}>◇ 成员账号实时生效：writer 可上传与管理文档，reader 仅检索与读取，移除即实时撤权；AI 专家授权在 W5.3 前不接入运行时强制校验。</p>
        </div>
        <div style={kbModalFootStyle}>
          <button type="button" style={buttonStyle} onClick={() => { setAddOpen(false); setNewSubject('') }}>关闭</button>
          <button type="button" style={primaryButtonStyle} disabled={rowBusy !== '' || newSubject.trim() === ''}
            onClick={() => {
              const subjectLabel = candidates.find(c => c.subject === newSubject)?.label ?? newSubject
              void setMember(newSubject.trim(), newRole).then(() => {
                onNotice(`授权已保存：${subjectLabel} → ${newRole}${candidates.find(c => c.subject === newSubject)?.expert === true ? '（运行时强制校验未接入，W5.3 前不生效）' : '（实时生效）'}`)
                setAddOpen(false)
                setNewSubject('')
              })
            }}>{rowBusy !== '' ? '执行中…' : '授权'}</button>
        </div>
      </div>
    </div>}
    {confirming !== null && <div role="alertdialog" aria-label="授权操作确认"
      style={{ ...kbDetailBlockStyle, maxWidth: 1180, borderColor: '#ebd7b6', background: '#fbf2e5' }}>
      <span style={{ fontSize: 12, color: 'var(--boss-agent-owner-shell-ink)' }}>{confirmText}</span>
      <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
        <button type="button" style={buttonStyle} disabled={rowBusy !== ''} onClick={() => setConfirming(null)}>取消</button>
        <button type="button" style={primaryButtonStyle} disabled={rowBusy !== ''}
          onClick={() => { void setMember(confirming.subject, confirming.role) }}>
          {rowBusy !== '' ? '执行中…' : '确认执行'}</button>
      </div>
    </div>}
  </>
}

/** 全部知识资产（V3 §五 / 8123 定稿 kb-page-assets）：跨空间文档列表 + 筛选
 * （名称/空间/状态）+ 解析任务集中管理（G2 前端聚合：按文档任务接口并发汇总，
 * 如实标注非后端任务中心；重试语义与文档页一致）。 */
function KnowledgeAssetsViewV3({ api, spaces, spacesLoaded, onBack }: {
  api: OwnerApi
  spaces: KnowledgeSpaceRow[] | null
  spacesLoaded: boolean
  onBack(): void
}): ReactNode {
  const [assetsTab, setAssetsTab] = useState<'docs' | 'jobs'>('docs')
  const [documents, setDocuments] = useState<KnowledgeDocumentRow[] | null>(null)
  const [loadError, setLoadError] = useState('')
  const [notice, setNotice] = useState('')
  const [busy, setBusy] = useState(false)
  const [assetQ, setAssetQ] = useState('')
  const [assetSpace, setAssetSpace] = useState('')
  const [assetStatus, setAssetStatus] = useState('')
  const [detailOf, setDetailOf] = useState<KnowledgeDocumentRow | null>(null)
  const [confirming, setConfirming] = useState<{ kind: 'remove' | 'retry'; doc: KnowledgeDocumentRow } | null>(null)
  // G2：任务聚合（文档 × jobs 并发拉取；只在「解析任务」子 Tab 打开时拉取）
  const [jobs, setJobs] = useState<Array<{ job: KnowledgeJobRow; doc: KnowledgeDocumentRow }> | null>(null)
  const [jobStatus, setJobStatus] = useState('')

  const face = createKnowledgeApiFace(api)
  const dataFace: KnowledgeDataFace = { face, api }

  const load = async (): Promise<void> => {
    try {
      const docs = await dataGet<{ documents: KnowledgeDocumentRow[] }>(dataFace, '/v1/knowledge/documents?limit=100')
      setDocuments(docs.documents ?? [])
      setLoadError('')
    } catch (cause) {
      setLoadError(cause instanceof Error ? errorCodeText(cause.message) : 'owner-request-failed')
    }
  }
  useEffect(() => { void load() }, []) // eslint-disable-line react-hooks/exhaustive-deps

  const pending = (documents ?? []).some(doc => doc.status === 'queued' || doc.status === 'parsing')
  useConditionalPoll(pending, () => { void load() }, [documents])

  // G2 任务聚合：全量文档 → 并发拉各文档 jobs → 合并按时间倒序（打开时聚合）
  useEffect(() => {
    if (assetsTab !== 'jobs' || documents === null) return
    let cancelled = false
    setJobs(null)
    void (async () => {
      const merged = await Promise.all(documents.map(async doc => {
        try {
          const data = await dataGet<{ jobs: KnowledgeJobRow[] }>(
            dataFace, `/v1/knowledge/documents/${encodeURIComponent(doc.documentId)}/jobs`)
          return (data.jobs ?? []).map(job => ({ job, doc }))
        } catch { return [] }
      }))
      if (!cancelled) {
        setJobs(merged.flat().sort((a, b) => (b.job.updatedAt > a.job.updatedAt ? 1 : -1)))
      }
    })()
    return () => { cancelled = true }
  }, [assetsTab, documents]) // eslint-disable-line react-hooks/exhaustive-deps

  const spaceName = (id: string | null): string =>
    id === null ? '租户公共' : (spaces ?? []).find(space => space.spaceId === id)?.name ?? id

  const filteredDocs = (documents ?? []).filter(doc => {
    if (assetQ.trim() !== '' && !doc.title.toLowerCase().includes(assetQ.trim().toLowerCase())) return false
    if (assetSpace === 'public' ? doc.spaceId !== null : assetSpace !== '' && doc.spaceId !== assetSpace) return false
    if (assetStatus !== '' && doc.status !== assetStatus) return false
    return true
  })

  const retryDoc = (doc: KnowledgeDocumentRow): void => {
    void (async () => {
      setBusy(true)
      setNotice('')
      try {
        await dataPost(dataFace, `/v1/knowledge/documents/${encodeURIComponent(doc.documentId)}/retry`, {})
        setNotice('重试已受理（新任务，旧失败记录保留）')
        await load()
      } catch (cause) {
        setLoadError(cause instanceof Error ? errorCodeText(cause.message) : 'owner-request-failed')
      } finally {
        setBusy(false)
      }
    })()
  }

  const removeDoc = (doc: KnowledgeDocumentRow): void => {
    void (async () => {
      setBusy(true)
      setNotice('')
      try {
        await dataDelete(dataFace, `/v1/knowledge/documents/${encodeURIComponent(doc.documentId)}`)
        setNotice(`已删除「${doc.title}」`)
        await load()
      } catch (cause) {
        setLoadError(cause instanceof Error ? errorCodeText(cause.message) : 'owner-request-failed')
      } finally {
        setBusy(false)
      }
    })()
  }

  const filteredJobs = (jobs ?? []).filter(({ job }) => jobStatus === '' || job.status === jobStatus)

  return <>
    {(loadError || notice) && <p role="status" aria-live="polite"
      style={{ ...statusStyle, ...(loadError ? errorStyle : {}) }}>
      {loadError || notice}
    </p>}
    <header style={{ ...headerStyle, display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 20 }}>
      <div>
        <p style={eyebrowStyle}>Boss Agent / Knowledge / Assets</p>
        <h1 style={titleStyle}>全部知识资产</h1>
        <p style={introStyle}>跨空间管理企业所有文档及解析任务；首页搜索框用于快速找知识，本页用于管文档。</p>
      </div>
      <button type="button" style={buttonStyle} onClick={onBack}>← 返回知识空间</button>
    </header>
    <div role="tablist" aria-label="知识资产视图" style={kbSettingsTabsStyle}>
      <button type="button" role="tab" aria-selected={assetsTab === 'docs'} style={kbSettingsTabStyle(assetsTab === 'docs')}
        onClick={() => setAssetsTab('docs')}>文档</button>
      <button type="button" role="tab" aria-selected={assetsTab === 'jobs'} style={kbSettingsTabStyle(assetsTab === 'jobs')}
        onClick={() => setAssetsTab('jobs')}>解析任务</button>
    </div>
    {assetsTab === 'docs' && <>
      <div style={kbAssetsFiltersStyle}>
        <div style={{ ...kbSearchBarStyle }}>
          <svg width={14} height={14} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} aria-hidden>
            <circle cx="11" cy="11" r="7" />
            <path d="M21 21l-4.35-4.35" />
          </svg>
          <input style={kbSearchInputStyle} type="search" placeholder="按文档名称搜索…"
            aria-label="文档名称搜索" value={assetQ} onChange={event => setAssetQ(event.target.value)} />
        </div>
        <select style={kbSelectFilterStyle} value={assetSpace} aria-label="知识空间筛选"
          onChange={event => setAssetSpace(event.target.value)}>
          <option value="">全部空间</option>
          <option value="public">租户公共</option>
          {(spaces ?? []).map(space => <option key={space.spaceId} value={space.spaceId}>{space.name}</option>)}
        </select>
        <select style={kbSelectFilterStyle} value={assetStatus} aria-label="解析状态筛选"
          onChange={event => setAssetStatus(event.target.value)}>
          <option value="">全部状态</option>
          <option value="queued">等待中</option>
          <option value="parsing">解析中</option>
          <option value="indexed">已就绪</option>
          <option value="failed">失败</option>
        </select>
        <span style={kbTagStyle}>{filteredDocs.length} 份文档</span>
      </div>
      <div style={{ ...cardStyle, maxWidth: 1180, overflow: 'hidden' }} aria-label="全部知识资产列表">
        {documents !== null && filteredDocs.length === 0
          && <p style={kbListNoteStyle}>没有符合条件的文档。</p>}
        {filteredDocs.map(doc => <div key={doc.documentId} data-aurora-doc="" style={kbDocRowStyle}>
          <span style={kbDocIconStyle} aria-hidden>{kbDocIconText(doc.title)}</span>
          <div style={{ minWidth: 0 }}>
            <div style={kbDocNameStyle}>{doc.title} <span style={{ fontWeight: 400, color: 'var(--boss-agent-owner-shell-muted)', fontSize: 10 }}>v{doc.version}</span></div>
            <div style={kbDocSubStyle}>
              {doc.status === 'failed'
                ? `${failureCodeText(doc.failureCode)} · ${spaceName(doc.spaceId)} · 更新 ${formatKbTime(doc.updatedAt)}`
                : `${spaceName(doc.spaceId)} · ${Math.round(doc.byteSize / 1024)}KB · 更新 ${formatKbTime(doc.updatedAt)}`}
            </div>
          </div>
          <div style={kbDocActionsStyle}>
            {kbV3StatusBadge(doc.status, kbV3StatusLabel[doc.status])}
            {doc.status === 'failed' && <button type="button" style={kbGhostButtonStyle} disabled={busy}
              onClick={() => setConfirming({ kind: 'retry', doc })}>重试</button>}
            <button type="button" style={kbGhostButtonStyle} disabled={busy}
              onClick={() => setDetailOf(doc)}>查看详情</button>
            {doc.spaceId !== null
              && <button type="button" style={kbGhostButtonStyle} disabled={busy || !spacesLoaded}
                onClick={() => onBack()}>进入空间</button>}
          </div>
        </div>)}
      </div>
    </>}
    {assetsTab === 'jobs' && <>
      <p style={{ ...kbNoteStyle, marginBottom: 12 }}>
        ◇ 任务列表为前端聚合视图（按文档任务接口汇总），非后端任务中心；重试语义与文档页一致：创建新任务，旧失败记录保留。
      </p>
      <div style={kbAssetsFiltersStyle}>
        <select style={kbSelectFilterStyle} value={jobStatus} aria-label="任务状态筛选"
          onChange={event => setJobStatus(event.target.value)}>
          <option value="">全部状态</option>
          <option value="queued">等待中</option>
          <option value="running">解析中</option>
          <option value="succeeded">成功</option>
          <option value="failed">失败</option>
        </select>
        <span style={kbTagStyle}>{filteredJobs.length} 个任务</span>
      </div>
      <div style={{ ...cardStyle, maxWidth: 1180, overflow: 'hidden' }} aria-label="解析任务聚合列表">
        {jobs === null && <p style={kbListNoteStyle}>任务聚合中…</p>}
        {jobs !== null && filteredJobs.length === 0
          && <p style={kbListNoteStyle}>没有符合条件的任务。</p>}
        {filteredJobs.map(({ job, doc }) => <div key={job.jobId} data-aurora-doc="" style={kbDocRowStyle}>
          <span style={kbDocIconStyle} aria-hidden>Job</span>
          <div style={{ minWidth: 0 }}>
            <div style={kbDocNameStyle}>{doc.title}</div>
            <div style={kbDocSubStyle}>
              #{job.jobId.slice(0, 12)} · attempt {job.attempt} · {formatKbTime(job.updatedAt)}
              {job.status === 'failed' ? ` · ${failureCodeText(job.failureCode)}` : ''}
            </div>
          </div>
          <div style={kbDocActionsStyle}>
            {kbV3StatusBadge(job.status, kbJobStatusLabel[job.status])}
            {job.status === 'failed' && <button type="button" style={kbGhostButtonStyle} disabled={busy}
              onClick={() => retryDoc(doc)}>重试</button>}
            <button type="button" style={kbGhostButtonStyle} disabled={busy}
              onClick={() => setDetailOf(doc)}>查看文档</button>
          </div>
        </div>)}
      </div>
    </>}
    {detailOf !== null && <KnowledgeDocumentDetail
      api={api} document={detailOf} onClose={() => setDetailOf(null)} />}
    {confirming !== null && <div role="alertdialog" aria-label="操作确认"
      style={{ ...kbDetailBlockStyle, maxWidth: 1180, ...(confirming.kind === 'remove'
        ? { borderColor: '#eccfcf', background: '#fbecec' }
        : { borderColor: '#ebd7b6', background: '#fbf2e5' }) }}>
      <span style={{ fontSize: 12, color: 'var(--boss-agent-owner-shell-ink)' }}>
        {confirming.kind === 'remove'
          ? `确定删除「${confirming.doc.title}」？删除为单事务清理（文档、分块、任务与向量一并移除），不可恢复。`
          : `确定重试「${confirming.doc.title}」？重试会提交一个新解析任务，旧的失败记录保留可追溯。`}
      </span>
      <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
        <button type="button" style={buttonStyle} disabled={busy} onClick={() => setConfirming(null)}>取消</button>
        <button type="button" style={confirming.kind === 'remove' ? { ...primaryButtonStyle, background: 'var(--boss-agent-owner-shell-bad)' } : primaryButtonStyle}
          disabled={busy}
          onClick={() => {
            const { kind, doc } = confirming
            setConfirming(null)
            if (kind === 'remove') removeDoc(doc)
            else retryDoc(doc)
          }}>{busy ? '执行中…' : confirming.kind === 'remove' ? '确认删除' : '确认重试'}</button>
      </div>
    </div>}
  </>
}

/** 单个待上传文件（多文件队列：逐文件校验 + 逐文件提交既有端点——不假设后端批量）。 */
interface KbUploadQueueItem {
  readonly file: File
  readonly valid: boolean
  /** 非法文件拒绝原因（进入上传队列即被拦截，不允许提交）。 */
  readonly rejectReason: string
}

/** 逐文件客户端预检（W5.2 补充裁决：多文件逐个校验，非法不进队列可提交区）。
 * 仅扩展名/大小两道客户端预检；MIME 服务端双重校验仍唯一裁决。 */
function kbUploadValidate(file: File): { valid: boolean; rejectReason: string } {
  if (file.size > MAX_UPLOAD_BYTES) {
    return { valid: false, rejectReason: '文件超过 20MB 上限（客户端预检；服务端同样强制）' }
  }
  const ext = (file.name.slice(file.name.lastIndexOf('.')) || '').toLowerCase().slice(1)
  if (!UPLOAD_EXTENSIONS.includes(ext as typeof UPLOAD_EXTENSIONS[number])) {
    return { valid: false, rejectReason: `扩展名仅支持 ${UPLOAD_EXTENSIONS.join('/')}` }
  }
  return { valid: true, rejectReason: '' }
}

/** 「上传知识文档」弹窗（W5.1 视觉原型四步流程落系统；V3 后入口在空间工作台）：
 * 8123 定稿 dropzone（点击选择 + 原生 HTML5 拖拽，多文件逐个入队）+ 四步时间线
 * （done/active/fail 态随真实请求推进，不伪造进度）。逐文件 multipart 直传既有
 * POST /v1/knowledge/documents（带 spaceId）→ 异步解析（提示到「知识资产」看状态）。
 * 失败透出服务端错误契约；流程/端点/治理不变。 */
function KnowledgeSpaceUploadModal({ api, spaceId, spaceName, omitSpaceId = false, onClose, onDone }: {
  api: OwnerApi
  spaceId: string
  spaceName: string
  /** 公共库模式：不传 spaceId（NULL 空间语义 = 租户公共，v0.2 裁决）。 */
  omitSpaceId?: boolean
  onClose(): void
  onDone(message: string): void
}): ReactNode {
  const [queue, setQueue] = useState<KbUploadQueueItem[]>([])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [stage, setStage] = useState<'pick' | 'uploading' | 'done'>('pick')
  // 四步时间线：上传中步 2 active；全部成功步 1-3 done；失败步标 fail
  const [steps, setSteps] = useState<'idle' | 'active' | 'done' | 'fail'>('idle')
  const [dragOver, setDragOver] = useState(false)
  const fileInputRef = useRef<HTMLInputElement | null>(null)
  const face = createKnowledgeApiFace(api)

  const validItems = queue.filter(item => item.valid)

  /** 加入队列：逐文件校验；非法文件保留展示拒绝原因，但不允许进入上传。 */
  const addFiles = (files: FileList | File[]): void => {
    const items = Array.from(files).map(file => {
      const verdict = kbUploadValidate(file)
      return { file, valid: verdict.valid, rejectReason: verdict.rejectReason }
    })
    setQueue(previous => [...previous, ...items])
    setError('')
    setStage('pick')
    setSteps('idle')
  }

  const upload = async (): Promise<void> => {
    if (validItems.length === 0) return
    setBusy(true)
    setError('')
    setStage('uploading')
    setSteps('active')
    const uploaded: string[] = []
    try {
      // 逐文件提交（后端单文件 multipart 契约，不假设批量）；任一失败即停下透出。
      for (const item of validItems) {
        const token = await freshTicket(api)
        const form = new FormData()
        form.append('file', item.file)
        form.append('title', item.file.name.replace(/\.[^.]+$/u, ''))
        if (!omitSpaceId) form.append('spaceId', spaceId)
        const response = await face.upload('/v1/knowledge/documents', { token, form })
        if (response.status !== 200 && response.status !== 201 && response.status !== 202) {
          throw new Error(errorCodeOf(response))
        }
        uploaded.push(item.file.name)
      }
      setSteps('done')
      setStage('done')
      const summary = uploaded.length === 1
        ? `已上传「${uploaded[0]}」到「${spaceName}」`
        : `已上传 ${uploaded.length} 份文档到「${spaceName}」`
      onDone(`${summary}；解析进行中，状态见「知识资产」标签页`)
    } catch (cause) {
      setSteps('fail')
      setStage('pick')
      setError(cause instanceof Error ? errorCodeText(cause.message) : 'owner-request-failed')
    } finally {
      setBusy(false)
    }
  }

  return <div style={kbModalMaskStyle} role="dialog" aria-label={`上传文档到：${spaceName}`}
    onClick={event => { if (event.target === event.currentTarget && !busy) onClose() }}>
    <div style={{ ...kbModalCardStyle, width: 'min(560px, 94vw)' }}>
      <div style={kbModalHeadStyle}>
        <div>
          <p style={eyebrowStyle}>Knowledge / Upload</p>
          <h3 style={kbModalHeadTitleStyle}>上传文档到「{spaceName}」</h3>
          <span style={{ fontSize: 11, color: 'var(--boss-agent-owner-shell-muted)' }}>
            multipart 直传 · 凭短期票据鉴权 · 异步解析
          </span>
        </div>
        <button type="button" style={kbModalCloseStyle} aria-label="关闭上传弹窗" disabled={busy} onClick={onClose}>✕</button>
      </div>
      <div style={{ display: 'grid', gap: 12 }}>
        {/* 拖拽区（原生 HTML5 DnD；Finder/桌面拖入 = dataTransfer.files；点击开文件选择器） */}
        <div
          role="button" tabIndex={0} aria-label="选择或拖入文件"
          style={dragOver ? kbDropzoneDragStyle : kbDropzoneStyle}
          onClick={() => { if (!busy) fileInputRef.current?.click() }}
          onKeyDown={event => { if ((event.key === 'Enter' || event.key === ' ') && !busy) { event.preventDefault(); fileInputRef.current?.click() } }}
          onDragOver={event => { event.preventDefault(); setDragOver(true) }}
          onDragEnter={event => { event.preventDefault(); setDragOver(true) }}
          onDragLeave={() => setDragOver(false)}
          onDrop={event => {
            event.preventDefault()
            setDragOver(false)
            if (!busy && event.dataTransfer.files.length > 0) addFiles(event.dataTransfer.files)
          }}>
          <span style={kbDropzoneIconStyle} aria-hidden>{steps === 'done' ? '✓' : '⬆'}</span>
          <span>
            <b style={kbDropzoneBoldStyle}>点击选择文件</b> 或拖拽到此处（支持多文件）
            <small style={{ display: 'block', marginTop: 3, color: 'var(--boss-agent-owner-shell-muted)', fontSize: 10 }}>
              PDF / DOCX / XLSX / CSV / MD / TXT / HTML · 单文件 ≤ 20MB
            </small>
          </span>
        </div>
        <input ref={fileInputRef} type="file" hidden multiple aria-label="选择文件" disabled={busy}
          accept={UPLOAD_EXTENSIONS.map(ext => `.${ext}`).join(',')}
          onChange={event => {
            if (event.target.files !== null && event.target.files.length > 0) addFiles(event.target.files)
            event.target.value = ''
          }} />
        {queue.length > 0 && <div style={{ display: 'grid', gap: 6 }}>
          {queue.map((item, index) => <div key={`${item.file.name}-${index}`}
            style={{ display: 'flex', gap: 8, alignItems: 'center', fontSize: 12,
              color: item.valid ? 'var(--boss-agent-owner-shell-ink)' : 'var(--boss-agent-owner-shell-bad)' }}>
            <span style={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', flex: 1 }}>
              {item.valid ? '✓' : '✕'} {item.file.name}
              <span style={{ color: 'var(--boss-agent-owner-shell-muted)', fontSize: 12, marginLeft: 6 }}>
                {Math.max(1, Math.round(item.file.size / 1024))} KB · {(item.file.name.slice(item.file.name.lastIndexOf('.')) || '无后缀').toLowerCase()}
              </span>
              {item.rejectReason !== '' && <span style={{ marginLeft: 6, fontSize: 10 }}>{item.rejectReason}</span>}
            </span>
            <button type="button" style={{ ...buttonStyle, minHeight: 28, flex: 'none' }}
              disabled={busy} aria-label={`移除文件 ${item.file.name}`}
              onClick={() => setQueue(previous => previous.filter((_, i) => i !== index))}>移除</button>
          </div>)}
        </div>}
        {/* 四步时间线（8123 定稿 .kb-steps）：状态随真实请求推进，不伪造进度 */}
        <div style={kbStepsStyle}>
          {[
            { n: 1, b: '上传文件', sub: 'multipart 直传 capability-api（短期票据鉴权）' },
            { n: 2, b: '登记文档 · MIME 双重校验', sub: '服务端校验文件类型并写入登记记录' },
            { n: 3, b: '异步解析队列', sub: 'queued → parsing → 已就绪 / 失败（每 3 秒刷新状态）' },
            { n: 4, b: '进入检索范围', sub: '解析成功后可在 Boss Agent 对话中检索到该文档' },
          ].map((step, index) => {
            const done = steps === 'done' || (steps === 'fail' && index === 0 && validItems.length > 0)
            const active = steps === 'active' && index === 0
            const fail = steps === 'fail' && index === 0
            const idle = steps === 'idle' || (!done && !active && !fail)
            const dot = fail ? kbStepFailDotStyle : done ? kbStepDoneDotStyle : active ? kbStepActiveDotStyle : kbStepDotStyle
            return <div key={step.n} style={{ ...kbStepStyle, ...(idle ? kbStepPendingStyle : {}) }} id={`kb-step-${step.n}`}>
              <span style={dot} aria-hidden>{step.n}</span>
              <div style={kbStepBodyStyle}>
                <b style={{ fontSize: 12, color: fail ? 'var(--boss-agent-owner-shell-bad)'
                  : done ? 'var(--boss-agent-owner-shell-accent-dark, var(--boss-agent-owner-shell-accent))'
                  : 'var(--boss-agent-owner-shell-ink)' }}>
                  {index === 0 && steps === 'active' ? `${step.b} …` : step.b}
                </b>
                <small style={{ display: 'block', marginTop: 2, color: 'var(--boss-agent-owner-shell-muted)', fontSize: 12, lineHeight: 1.5 }}>{step.sub}</small>
              </div>
            </div>
          })}
        </div>
        {error !== '' && <p role="alert" style={{ ...errorStyle, margin: 0 }}>{error}</p>}
        {stage === 'done' && <div style={kbUploadResultOkStyle}>
          <b style={{ fontSize: 12 }}>上传成功</b>
          <div style={{ marginTop: 3 }}>{validItems.length} 份文档已提交登记；解析状态每 3 秒刷新，见「知识资产」标签页。</div>
        </div>}
        <div style={kbModalFootStyle}>
          <button type="button" style={buttonStyle} disabled={busy} onClick={onClose}>
            {stage === 'done' ? '完成' : '取消'}</button>
          <button type="button" style={primaryButtonStyle}
            disabled={busy || validItems.length === 0 || stage === 'done'}
            onClick={() => { void upload() }}>
            {busy ? `上传中…（${validItems.length} 份）` : stage === 'done' ? '已提交'
              : validItems.length === 0 ? '选择文件后开始上传'
              : `开始上传（${validItems.length} 份）`}
          </button>
        </div>
        <p style={kbNoteStyle}>◇ 只有该空间的 writer 才能上传；reader 由服务端 403 拒绝。文件类型客户端与服务端各校验一次（MIME 双重校验）；非法或超限文件不会进入上传队列。</p>
      </div>
    </div>
  </div>
}

/** 成员管理弹窗（W5.1 视觉原型落系统：居中模态 + 空间信息块 + 角色升降/
 * 移除二次确认 + 忙碌态）。Owner 恒持 space:admin——口径注释：若未来权限映射
 * 收窄，服务端 403 kb-space-forbidden 会透出，UI 不做本地权限假设之外的管理。 */
function KnowledgeMembersDrawer({ api, spaceId, spaceName, busy, onClose, onChanged }: {
  api: OwnerApi
  spaceId: string
  spaceName: string
  busy: boolean
  onClose(): void
  onChanged(): void
}): ReactNode {
  const [members, setMembers] = useState<KnowledgeMemberRow[] | null>(null)
  const [error, setError] = useState('')
  const [subject, setSubject] = useState('')
  const [role, setRole] = useState<'reader' | 'writer'>('reader')
  // 二次确认（W5.1：移除/改角色需确认；确认态记录待操作成员）
  const [confirming, setConfirming] = useState<{ subject: string; role: 'reader' | 'writer' | null } | null>(null)
  const [rowBusy, setRowBusy] = useState('')
  const face = createKnowledgeApiFace(api)
  const dataFace: KnowledgeDataFace = { face, api }

  const load = async (): Promise<void> => {
    try {
      const data = await dataGet<{ members: KnowledgeMemberRow[] }>(
        dataFace, `/v1/knowledge/spaces/${encodeURIComponent(spaceId)}/members`)
      setMembers(data.members ?? [])
      setError('')
    } catch (cause) {
      setError(cause instanceof Error ? selfJoinErrorText(cause.message) : 'owner-request-failed')
    }
  }
  useEffect(() => { void load() }, [spaceId]) // eslint-disable-line react-hooks/exhaustive-deps

  const setMember = async (targetSubject: string, targetRole: 'reader' | 'writer' | null): Promise<void> => {
    setRowBusy(targetSubject)
    try {
      await dataPost(dataFace, `/v1/knowledge/spaces/${encodeURIComponent(spaceId)}/members`,
        { subject: targetSubject, role: targetRole })
      setError('')
      await load()
      onChanged()
    } catch (cause) {
      setError(cause instanceof Error ? selfJoinErrorText(cause.message) : 'owner-request-failed')
    } finally {
      setRowBusy('')
      setConfirming(null)
    }
  }

  const confirmText = confirming === null ? ''
    : confirming.role === null
      ? `确定移除「${confirming.subject}」对该空间的访问？移除后其立即失去检索与读取权限（服务端实时撤权）。`
      : `确定把「${confirming.subject}」调整为${confirming.role === 'writer' ? '可写（可上传与管理文档）' : '可读（仅检索与读取）'}？`

  return <div style={kbModalMaskStyle} role="dialog" aria-label={`成员管理：${spaceName}`}
    onClick={event => { if (event.target === event.currentTarget) onClose() }}>
    <div style={kbModalCardStyle}>
      <div style={kbModalHeadStyle}>
        <div>
          <p style={eyebrowStyle}>Knowledge / Space</p>
          <h3 style={kbModalHeadTitleStyle}>{spaceName}</h3>
          <code style={{ fontSize: 12, color: 'var(--boss-agent-owner-shell-muted)' }}>{spaceId}</code>
        </div>
        <button type="button" style={kbModalCloseStyle} aria-label="关闭成员管理" onClick={onClose}>✕</button>
      </div>
      <div style={kbDetailBlockStyle}>
        <div style={kbDetailRowStyle}><span style={{ color: 'var(--boss-agent-owner-shell-muted)' }}>成员数量</span>
          <strong>{members?.length ?? '…'} 人（打开弹窗时统计）</strong></div>
        <div style={kbDetailRowStyle}><span style={{ color: 'var(--boss-agent-owner-shell-muted)' }}>变更语义</span>
          <span>增删改经 SpaceService · 事务内审计；撤权实时生效</span></div>
      </div>
      {confirming !== null && <div role="alertdialog" aria-label="操作确认"
        style={{ ...kbDetailBlockStyle, borderColor: '#ebd7b6', background: '#fbf2e5' }}>
        <span style={{ fontSize: 12, color: 'var(--boss-agent-owner-shell-ink)' }}>{confirmText}</span>
        <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
          <button type="button" style={buttonStyle} disabled={rowBusy !== ''}
            onClick={() => setConfirming(null)}>取消</button>
          <button type="button" style={primaryButtonStyle} disabled={rowBusy !== ''}
            onClick={() => { void setMember(confirming.subject, confirming.role) }}>
            {rowBusy !== '' ? '执行中…' : '确认执行'}</button>
        </div>
      </div>}
      {error !== '' && <p role="alert" style={{ ...errorStyle, margin: 0 }}>{error}</p>}
      <div style={{ display: 'grid', gap: 8 }}>
        <div style={sectionHeadStyle}><h4 style={{ ...sectionTitleStyle, margin: 0 }}>成员名单</h4>
          <span style={{ fontSize: 11, color: 'var(--boss-agent-owner-shell-muted)' }}>角色变更与移除均需确认</span></div>
        {(members ?? []).map(member => <div key={member.subject} style={{ ...kbMemberRowStyle, alignItems: 'center' }}>
          <span style={kbMemberAvatarStyle} aria-hidden>{kbAvatarText(member.subject)}</span>
          <div style={{ minWidth: 0 }}>
            <div style={kbMemberNameStyle}>{member.subject}</div>
            <div style={kbMemberSubStyle}>{member.role}</div>
          </div>
          <span style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap', justifyContent: 'flex-end' }}>
            {kbRoleBadge(member.role)}
            {member.role === 'writer'
              ? <button type="button" style={{ ...buttonStyle, minHeight: 28 }} disabled={busy || rowBusy !== ''}
                  onClick={() => setConfirming({ subject: member.subject, role: 'reader' })}>降为可读</button>
              : <button type="button" style={{ ...buttonStyle, minHeight: 28 }} disabled={busy || rowBusy !== ''}
                  onClick={() => setConfirming({ subject: member.subject, role: 'writer' })}>升为可写</button>}
            <button type="button" style={{ ...buttonStyle, minHeight: 28, color: 'var(--boss-agent-owner-shell-bad)' }}
              disabled={busy || rowBusy !== ''}
              onClick={() => setConfirming({ subject: member.subject, role: null })}>移除</button>
          </span>
        </div>)}
        {members !== null && members.length === 0 && <p style={{ margin: 0, fontSize: 12, color: 'var(--boss-agent-owner-shell-muted)' }}>暂无成员。</p>}
        {rowBusy !== '' && <p role="status" aria-live="polite" style={{ margin: 0, fontSize: 11, color: 'var(--boss-agent-owner-shell-muted)' }}>
          正在处理「{rowBusy}」的成员变更…</p>}
      </div>
      <div style={{ display: 'grid', gap: 8, borderTop: '1px solid var(--boss-agent-owner-shell-border)', paddingTop: 12 }}>
        <p style={{ margin: 0, fontSize: 11, color: 'var(--boss-agent-owner-shell-muted)' }}>为他人授权（管理能力：任意同租户账号）：</p>
        <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
          <input style={inlineInputStyle} placeholder="账号（如 emp-001）" value={subject}
            onChange={event => setSubject(event.target.value)} aria-label="成员账号" />
          <div style={{ width: 220 }}>
            <KnowledgeRoleSelect value={role} onChange={setRole} ariaLabel="授权角色" />
          </div>
          <button type="button" style={primaryButtonStyle} disabled={busy || rowBusy !== '' || subject.trim() === ''}
            onClick={() => { void setMember(subject.trim(), role).then(() => setSubject('')) }}>授权</button>
        </div>
        <p style={kbNoteStyle}>◇ role=null 语义为移除，界面用「移除」按钮表达；越权 subject 由服务端拒绝并审计。</p>
      </div>
    </div>
  </div>
}

/* ============================== Tab 2 知识资产 ============================== */

/** 上传扩展白名单（服务端契约投影：files-service.ts ALLOWED_UPLOAD_EXTENSIONS）；
 * 20MB 上限由服务端 413 kb-payload-too-large 透出。 */
const UPLOAD_EXTENSIONS = ['pdf', 'docx', 'xlsx', 'xls', 'csv', 'md', 'markdown', 'txt', 'html', 'htm'] as const
const MAX_UPLOAD_BYTES = 20 * 1024 * 1024

const statusBadgeTone: Record<KnowledgeDocumentRow['status'], CSSProperties> = {
  queued: { color: 'var(--boss-agent-owner-shell-warn)', background: '#fbf2e5', borderColor: '#ebd7b6' },
  // 8123 定稿 parsing=b-pending（MOCK:568）黄色系（原蓝色系为生产偏差）；
  // failed 红色系为生产侧合理增强（设计稿 .b-bad 未定义），按裁决保留。
  parsing: { color: 'var(--boss-agent-owner-shell-warn)', background: '#fbf2e5', borderColor: '#ebd7b6' },
  indexed: { color: 'var(--boss-agent-owner-shell-good)', background: '#ddfaf0', borderColor: '#cfe7d9' },
  failed: { color: 'var(--boss-agent-owner-shell-bad)', background: '#fbecec', borderColor: '#eccfcf' },
}
const statusLabel: Record<KnowledgeDocumentRow['status'], string> = {
  queued: '排队中', parsing: '解析中', indexed: '已就绪', failed: '失败',
}

/** V3 文档/任务状态徽标（8123 定稿 .badge 语义：等待中/解析中黄、已就绪/成功绿、失败红）。 */
function kbV3StatusBadge(status: KnowledgeDocumentRow['status'] | KnowledgeJobRow['status'], label: string): ReactNode {
  const tone = (statusBadgeTone as Record<string, CSSProperties>)[status] ?? statusBadgeTone.queued
  return <span style={{ ...roleBadgeStyle, ...tone }}>{label}</span>
}

/** 解析失败 failureCode → 中文文案（W5.2：失败原因不再裸展示错误码）。
 * 码表对应 files-service KnowledgeFileErrorCode + kb-lease-lost；
 * 未知码兜底「解析失败（<code>）」——不虚构原因。 */
function failureCodeText(code: string | null): string {
  if (code === null || code === '') return '解析失败（原因未知）'
  const table: Record<string, string> = {
    'kb-file-missing': '文件为空或不存在',
    'kb-title-invalid': '标题不合法',
    'kb-type-rejected': '文件类型被拒绝',
    'kb-payload-too-large': '文件超过大小上限',
    'kb-space-forbidden': '无该空间写入权限',
    'kb-not-found': '目标不存在（或你不可见）',
    'kb-parser-unavailable': '解析器不可用（后台解析服务未装配）',
    'kb-unsupported-type': '文件类型不支持',
    'kb-parse-failed': '文件解析失败（内容无法提取）',
    'kb-encoding-invalid': '文件编码无法识别',
    'kb-content-empty': '文件内容为空（无可索引文本）',
    'kb-content-too-large': '文件内容超过可解析大小',
    'kb-embedding-unavailable': '向量服务不可用（关键词索引已建立）',
    'kb-embedding-dim-mismatch': '向量维度不匹配（嵌入模型变更）',
    'kb-embedding-empty': '未能生成向量（内容无语义单元）',
    'kb-lease-lost': '任务租约丢失（后台任务被接管，可安全重试）',
  }
  return table[code] ?? `解析失败（${code}）`
}

/** 详情抽屉：分块定位（seq/sectionPath/page/vectorized）+ 任务历史。
 * W5.4：focusChunkId 传入时目标分块行高亮 + 滚动定位（引用点击入口）。 */
function KnowledgeDocumentDetail({ api, document, onClose, focusChunkId }: {
  api: OwnerApi
  document: KnowledgeDocumentRow
  onClose(): void
  focusChunkId?: string
}): ReactNode {
  const [chunks, setChunks] = useState<KnowledgeChunkRow[] | null>(null)
  const [jobs, setJobs] = useState<KnowledgeJobRow[] | null>(null)
  const [error, setError] = useState('')
  const [downloadBusy, setDownloadBusy] = useState(false)
  // W5.2：详情内重试同样二次确认（与列表确认语义一致）
  const [retryConfirm, setRetryConfirm] = useState(false)
  // 引用定位：目标行挂 ref，chunks 落地后滚动进视口（一次性）。
  const focusRowRef = useRef<HTMLDivElement | null>(null)
  const focusDoneRef = useRef(false)
  useEffect(() => {
    if (focusChunkId === undefined || focusDoneRef.current) return
    if ((chunks ?? []).some(chunk => chunk.chunkId === focusChunkId)) {
      focusDoneRef.current = true
      focusRowRef.current?.scrollIntoView({ block: 'center', behavior: 'smooth' })
    }
  }, [chunks, focusChunkId])
  const face = createKnowledgeApiFace(api)
  const dataFace: KnowledgeDataFace = { face, api }
  const base = `/v1/knowledge/documents/${encodeURIComponent(document.documentId)}`

  const load = async (): Promise<void> => {
    try {
      const [chunkData, jobData] = await Promise.all([
        dataGet<{ chunks: KnowledgeChunkRow[] }>(dataFace, `${base}/chunks`),
        dataGet<{ jobs: KnowledgeJobRow[] }>(dataFace, `${base}/jobs`),
      ])
      setChunks(chunkData.chunks ?? [])
      setJobs(jobData.jobs ?? [])
      setError('')
    } catch (cause) {
      setError(cause instanceof Error ? errorCodeText(cause.message) : 'owner-request-failed')
    }
  }
  useEffect(() => { void load() }, [document.documentId]) // eslint-disable-line react-hooks/exhaustive-deps
  const running = (jobs ?? []).some(job => job.status === 'queued' || job.status === 'running')
  useConditionalPoll(running, () => { void load() }, [jobs])

  // 下载原文（content 端点，knowledge:read 同口径）：blob → 临时链接触发保存。
  // 二进制文档回吐的是解析抽取文本（content_text 全量，含标题不可检索的补充）。
  const downloadOriginal = (): void => {
    void (async () => {
      setDownloadBusy(true)
      setError('')
      try {
        const token = await freshTicket(api)
        const response = await fetch(`${base}/content`, { headers: { authorization: `Bearer ${token}` } })
        if (!response.ok) {
          const text = await response.text()
          throw new Error(text ? (JSON.parse(text) as { error?: { code?: string } }).error?.code ?? 'owner-request-failed' : 'owner-request-failed')
        }
        const data = (await response.json()) as { data?: { title?: string; version?: number; content?: string } }
        const blob = new Blob([data.data?.content ?? ''], { type: 'text/plain;charset=utf-8' })
        const url = URL.createObjectURL(blob)
        const anchor = globalThis.document.createElement('a')
        anchor.href = url
        anchor.download = `${data.data?.title ?? document.title}.v${data.data?.version ?? document.version}.txt`
        globalThis.document.body.appendChild(anchor)
        anchor.click()
        anchor.remove()
        URL.revokeObjectURL(url)
      } catch (cause) {
        setError(cause instanceof Error ? errorCodeText(cause.message) : 'owner-request-failed')
      } finally {
        setDownloadBusy(false)
      }
    })()
  }

  return <div style={kbModalMaskStyle} role="dialog" aria-label={`文档详情：${document.title}`}
    onClick={event => { if (event.target === event.currentTarget) onClose() }}>
    <div style={{ ...kbModalCardStyle, width: 'min(720px, 100%)' }}>
      <div style={kbModalHeadStyle}>
        <h3 style={kbModalHeadTitleStyle}>{document.title} <span style={{ fontSize: 11, color: 'var(--boss-agent-owner-shell-muted)' }}>v{document.version} · {statusLabel[document.status]}</span></h3>
        <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
          {document.status === 'indexed' && <button type="button" style={kbGhostButtonStyle}
            disabled={downloadBusy} onClick={downloadOriginal}>
            {downloadBusy ? '下载中…' : '下载原文'}</button>}
          <button type="button" style={kbModalCloseStyle} aria-label="关闭文档详情" onClick={onClose}>✕</button>
        </div>
      </div>
      {error !== '' && <p role="alert" style={{ ...errorStyle, margin: 0 }}>{error}</p>}
      {document.status === 'failed' && <p role="status"
        style={{ ...kbNoteStyle, color: 'var(--boss-agent-owner-shell-bad)', background: '#fbecec', borderColor: '#eccfcf' }}>
        失败原因：{failureCodeText(document.failureCode)}</p>}
      <h4 style={{ margin: '6px 0', fontSize: 13 }}>处理任务历史（失败可重试，旧记录保留）</h4>
      {retryConfirm && <div role="alertdialog" aria-label="重试确认"
        style={{ ...kbDetailBlockStyle, borderColor: '#ebd7b6', background: '#fbf2e5' }}>
        <span style={{ fontSize: 12, color: 'var(--boss-agent-owner-shell-ink)' }}>
          确定重试「{document.title}」？重试会提交一个新解析任务，旧的失败记录保留可追溯。</span>
        <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
          <button type="button" style={buttonStyle} onClick={() => setRetryConfirm(false)}>取消</button>
          <button type="button" style={primaryButtonStyle}
            onClick={() => {
              setRetryConfirm(false)
              void dataPost(dataFace, `${base}/retry`, {}).then(() => load()).catch((cause: unknown) => {
                setError(cause instanceof Error ? errorCodeText(cause.message) : 'owner-request-failed')
              })
            }}>确认重试</button>
        </div>
      </div>}
      {(jobs ?? []).map(job => <div key={job.jobId} style={memberRowStyle}>
        <span>#{job.attempt} · {job.status === 'succeeded' ? '成功' : job.status === 'failed' ? `失败（${failureCodeText(job.failureCode)}）` : job.status === 'running' ? '解析中' : '排队中'}</span>
        <span style={{ fontSize: 12, color: 'var(--boss-agent-owner-shell-muted)' }}>{job.durationMs !== null ? `${Math.round(job.durationMs / 100) / 10}s` : ''}</span>
        {job.status === 'failed' && <button type="button" style={buttonStyle}
          onClick={() => setRetryConfirm(true)}>重试</button>}
      </div>)}
      {jobs !== null && jobs.length === 0 && <p style={{ margin: 0, fontSize: 12, color: 'var(--boss-agent-owner-shell-muted)' }}>无任务记录。</p>}
      <h4 style={{ margin: '10px 0 6px', fontSize: 13 }}>分块（{chunks?.length ?? '…'}）</h4>
      {(chunks ?? []).slice(0, 50).map(chunk => {
        const focused = chunk.chunkId === focusChunkId
        return <div key={chunk.chunkId} ref={focused ? focusRowRef : undefined}
          style={{ ...memberRowStyle, gridTemplateColumns: 'auto auto minmax(0, 1fr)', ...(focused ? { background: '#fdefc9', borderColor: '#e3d1a1' } : {}) }}>
          <span style={{ fontSize: 12, color: 'var(--boss-agent-owner-shell-muted)' }}>#{chunk.seq}</span>
          <span style={{ fontSize: 12, color: 'var(--boss-agent-owner-shell-muted)' }}>
            {chunk.sectionPath ?? ''}{chunk.page !== null ? ` · P${chunk.page}` : ''}{chunk.vectorized ? ' · 已向量' : ''}
          </span>
          <span style={{ fontSize: 11, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{chunk.content.slice(0, 120)}</span>
        </div>
      })}
      {focusChunkId !== undefined && !(chunks ?? []).some(chunk => chunk.chunkId === focusChunkId)
        && chunks !== null
        && <p role="status" style={{ margin: 0, fontSize: 11, color: 'var(--boss-agent-owner-shell-muted)' }}>
          引用分块不在前 50 条展示范围内，可用 sectionPath/页码在列表中定位。
        </p>}
    </div>
  </div>
}

function errorCodeText(code: string): string {
  if (code === 'kb-space-forbidden') return '无权访问该空间（你不是成员）'
  if (code === 'kb-space-name-conflict') return '同租户下已有同名空间'
  if (code === 'kb-payload-too-large') return '文件超过 20MB 上限（服务端拒绝）'
  if (code === 'kb-unsupported-media-type') return '文件类型不支持'
  if (code === 'kb-query-invalid') return '请求参数不合法'
  if (code === 'kb-not-found') return '目标不存在（或你不可见）'
  if (code.startsWith('knowledge-bridge-')) return '登录状态已变化，请刷新页面重新登录后再试'
  if (code.startsWith('knowledge-self-join-')) return selfJoinErrorText(code)
  return `操作未成功（${code}）`
}

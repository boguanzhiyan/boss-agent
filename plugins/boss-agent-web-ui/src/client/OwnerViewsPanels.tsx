import { Icon, Orb, Waves } from './Aurora.js'
import { requestModelSettings } from './settings-signal.js'
import { getCanManageUsers, subscribeCanManageUsers } from './owner-user-management.js'
import { useEffect, useState, type CSSProperties, type ReactNode } from 'react'
import type { InjectFace, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import { overviewData } from './overview.js'
import { reload, getOwnerProduct, subscribeOwnerProduct } from './product-store.js'
import type { OwnerApi } from './api.js'
import { createKnowledgeApiFace, dataGet, type KnowledgeDataFace } from './OwnerKnowledgePanels.js'
import {
  ownerDraftChange,
  ownerDraftLabels,
  ownerDraftPermission,
  ownerStatusLabels,
  type OwnerButlerDraft,
  type OwnerButlerTask,
  type OwnerProductData,
  type OwnerProductInjected,
} from './product-types.js'

export type OwnerProductPageProps = PropsRuntime<'main'> & InjectFace<OwnerProductInjected>

type OwnerButlerDraftRow = OwnerButlerDraft
type OwnerConnectionRow = OwnerProductData['connections'][number]
type OwnerEmployeeRow = OwnerProductData['employees'][number]

function useOwnerProduct(): ReturnType<typeof getOwnerProduct> {
  const [snapshot, setSnapshot] = useState(getOwnerProduct)
  useEffect(() => subscribeOwnerProduct(() => setSnapshot(getOwnerProduct())), [])
  return snapshot
}

function useKnowledgeStats(api: OwnerApi, revision: number): {
  spaces: number | null
  documents: number | null
  loading: boolean
} {
  const [stats, setStats] = useState<{ spaces: number | null; documents: number | null; loading: boolean }>({
    spaces: null, documents: null, loading: true,
  })
  useEffect(() => {
    setStats({ spaces: null, documents: null, loading: true })
    let cancelled = false
    const dataFace: KnowledgeDataFace = { face: createKnowledgeApiFace(api), api }
    void (async () => {
      try {
        const [spaceData, docData] = await Promise.all([
          dataGet<{ spaces: unknown[] }>(dataFace, '/v1/knowledge/spaces'),
          dataGet<{ documents: unknown[] }>(dataFace, '/v1/knowledge/documents?limit=100'),
        ])
        if (!cancelled) {
          setStats({
            loading: false,
            spaces: Array.isArray(spaceData.spaces) ? spaceData.spaces.length : null,
            documents: Array.isArray(docData.documents) ? docData.documents.length : null,
          })
        }
      } catch {
        if (!cancelled) setStats({ spaces: null, documents: null, loading: false })
      }
    })()
    return () => { cancelled = true }
  }, [api, revision])
  return stats
}

/* Mockup v0.7 main-area presentation: view-head with dashed tag, hero command
 * card, chips, stat tiles with icons, five-step flow, two-column priorities. */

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

const headStyle: CSSProperties = {
  display: 'flex',
  alignItems: 'flex-start',
  justifyContent: 'space-between',
  gap: 20,
  marginBottom: 20,
}

const eyebrowStyle: CSSProperties = {
  margin: '0 0 6px',
  color: '#00754c',
  fontSize: 11,
  fontWeight: 650,
  letterSpacing: '0.12em',
  textTransform: 'uppercase',
}

const titleStyle: CSSProperties = {
  margin: 0,
  fontSize: 'clamp(25px, 4vw, 32px)',
  lineHeight: 1.28,
  letterSpacing: '-0.025em',
}

const ledeStyle: CSSProperties = {
  margin: '7px 0 0',
  color: 'var(--boss-agent-owner-shell-ink2)',
  fontSize: 13,
}

const tagStyle: CSSProperties = {
  borderRadius: 99,
  padding: '6px 13px',
  color: '#00754c',
  fontSize: 12,
  fontWeight: 600,
  background: 'linear-gradient(115deg, #cff7ed, #e7f8f5)',
  whiteSpace: 'nowrap',
}

const sectionHeadStyle: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'space-between',
  margin: '0 0 10px',
}

const sectionTitleStyle: CSSProperties = { margin: 0, fontSize: 15 }

const metaStyle: CSSProperties = {
  fontSize: 11,
  color: 'var(--boss-agent-owner-shell-muted)',
}

const statGridStyle: CSSProperties = {
  display: 'grid',
  gridTemplateColumns: 'repeat(var(--boss-agent-owner-metrics, 4), minmax(0, 1fr))',
  gap: 16,
  marginBottom: 24,
}

const statStyle: CSSProperties = {
  minHeight: 120,
  boxShadow: 'var(--boss-agent-owner-shell-shadow)',
  background: 'var(--boss-agent-owner-shell-surface)',
  border: '1px solid var(--boss-agent-owner-shell-border)',
  borderRadius: 'var(--boss-agent-owner-shell-radius)',
  padding: 16,
  display: 'flex',
  flexDirection: 'column',
  justifyContent: 'space-between',
}

const statTopStyle: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'space-between',
  color: 'var(--boss-agent-owner-shell-ink2)',
  fontSize: 12,
}

const statIconStyle: CSSProperties = {
  width: 28,
  height: 28,
  borderRadius: 8,
  background: '#ddfaf0',
  color: 'var(--boss-agent-owner-shell-accent)',
  display: 'grid',
  placeItems: 'center',
  fontSize: 13,
  fontStyle: 'normal',
}

const statValueStyle: CSSProperties = {
  fontSize: 28,
  lineHeight: 1,
  letterSpacing: '-0.03em',
  fontWeight: 600,
  fontVariantNumeric: 'tabular-nums lining-nums',
}

const statNoteStyle: CSSProperties = {
  color: 'var(--boss-agent-owner-shell-muted)',
  fontSize: 12,
  fontVariantNumeric: 'tabular-nums lining-nums',
}

const cardStyle: CSSProperties = {
  background: 'var(--boss-agent-owner-shell-surface)',
  border: '1px solid var(--boss-agent-owner-shell-border)',
  borderRadius: 'var(--boss-agent-owner-shell-radius)',
  boxShadow: 'var(--boss-agent-owner-shell-shadow)',
}

const listRowStyle: CSSProperties = {
  display: 'grid',
  gridTemplateColumns: '36px minmax(0, 1fr) auto',
  gap: 'clamp(8px, 1.2vw, 16px)',
  alignItems: 'center',
  padding: '16px clamp(12px, 2vw, 24px)',
  borderBottom: '1px solid #e9eaf5',
}

const rowIconStyle: CSSProperties = {
  width: 36,
  height: 36,
  borderRadius: 12,
  background: 'linear-gradient(140deg, #e6fbf4, #c5f4e5)',
  color: '#126c63',
  display: 'grid',
  placeItems: 'center',
  fontSize: 16,
  fontWeight: 600,
}

const listTitleStyle: CSSProperties = { fontSize: 13, fontWeight: 600 }
const listDescStyle: CSSProperties = {
  marginTop: 2,
  color: 'var(--boss-agent-owner-shell-muted)',
  fontSize: 11,
}

const primaryButtonStyle: CSSProperties = {
  minHeight: 38,
  border: 0,
  borderRadius: 20,
  background: 'var(--boss-agent-owner-shell-accent)',
  color: '#fff',
  padding: '0 14px',
  fontSize: 12,
  fontWeight: 600,
  cursor: 'pointer',
}

const secondaryButtonStyle: CSSProperties = {
  minHeight: 34,
  border: '1px solid var(--boss-agent-owner-shell-border)',
  background: '#fff',
  borderRadius: 8,
  padding: '0 11px',
  color: 'var(--boss-agent-owner-shell-ink2)',
  fontSize: 12,
  fontWeight: 600,
  cursor: 'pointer',
}

const badgeStyle: CSSProperties = {
  display: 'inline-flex',
  justifyContent: 'center',
  borderRadius: 99,
  padding: '4px 10px',
  fontSize: 12,
  fontWeight: 550,
  maxWidth: '24vw',
}

const badgeTone: Readonly<Record<string, CSSProperties>> = {
  published: { color: '#00754c', background: '#ddfaf0' },
  enabled: { color: '#00754c', background: '#ddfaf0' },
  draft: { color: '#975208', background: '#fff3dc' },
  disabled: { color: '#b92d51', background: '#fff0f4' },
}

function StatusBadge({ status, label }: { status: string; label: string }): ReactNode {
  return <span style={{ ...badgeStyle, ...(badgeTone[status] ?? {}) }}>{label}</span>
}

const noteStyle: CSSProperties = {
  margin: 0,
  color: 'var(--boss-agent-owner-shell-muted)',
  fontSize: 11,
}

/* Mockup §hero command card: dark hero with radial glow, white command bar,
 * shortcut chips. Submission enters the Boss Agent conversation — the mockup's
 * own #command-form semantics; real submission lands when backend lands. */
const twoColStyle: CSSProperties = {
  display: 'grid',
  gridTemplateColumns: 'var(--boss-agent-owner-overview-columns, minmax(0, 1.4fr) minmax(260px, .9fr))',
  gap: 14,
  alignItems: 'start',
}

const previewHeadStyle: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'space-between',
  padding: '13px 16px',
  borderBottom: '1px solid var(--boss-agent-owner-shell-border)',
}

const previewBodyStyle: CSSProperties = { padding: 16 }

const alertStyle: CSSProperties = {
  margin: '0 0 14px',
  color: 'var(--boss-agent-owner-shell-bad)',
  fontSize: 13,
}

/** Mockup hero command card: full visual 1:1. Submission carries the typed
 * goal into the Boss Agent conversation (the mockup's own #command-form
 * semantics) through the real native submission chain — the Owner reviews and
 * sends it from the conversation surface. */
function HeroCommandCard({ openOwnerConversation }: {
  openOwnerConversation: (seed?: string) => void
}): ReactNode {
  const [value, setValue] = useState('')
  const [isAdmin, setAdmin] = useState(getCanManageUsers)
  useEffect(() => subscribeCanManageUsers(setAdmin), [])
  return <section className="hero" aria-label="Boss Agent 命令卡">
    <div className="art"><Orb /><Waves /></div>
    <p>Hi，欢迎回来</p>
    <h1>让 <em>Boss Agent</em> 团队，<br />成为你企业经营的超级助理</h1>
    <div className="benefits">{['经营洞察', '智能执行', '团队协同', '持续增长'].map(label =>
      <span key={label}><Icon n="spark" size={14} />{label}</span>)}</div>
    <form className="command" onSubmit={event => {
        event.preventDefault()
        const goal = value.trim()
        if (goal === '') return
        setValue('')
        openOwnerConversation(goal)
      }}>
      <Icon n="spark" size={23} />
      <input value={value}
          onChange={event => setValue(event.target.value)}
          placeholder="告诉我你想完成的经营任务…" aria-label="向 Boss Agent 下达任务" />
      <button type="submit" className="send" aria-label="交给 Boss Agent"><Icon n="plane" size={21} /></button>
    </form>
    <div className="commands">
      {isAdmin && <button type="button" onClick={requestModelSettings}>配置大模型<Icon n="up" size={13} /></button>}
      {[['了解专家能力', '介绍当前已发布的 AI 专家及各自擅长的任务'],
        ['制定任务计划', '请先询问我的目标，再帮我拆解任务并列出验收标准'],
        ['梳理工作进度', '汇总我的任务进度，说明受阻原因和下一步建议']].map(([label, command]) => <button
        key={label} type="button"
        onClick={() => { openOwnerConversation(command) }}>{label}<Icon n="up" size={13} /></button>)}
    </div>
  </section>
}

/** Mockup decision preview card (overview right column): the top pending draft
 * rendered as the mockup's decision card with diff rows. */
function DecisionPreview({ pending, connections, employees, selectPanel }: {
  pending: readonly OwnerButlerDraftRow[]
  connections: readonly OwnerConnectionRow[]
  employees: readonly OwnerEmployeeRow[]
  selectPanel: OwnerProductPageProps['selectPanel']
}): ReactNode {
  const draft = pending[0]
  const lookup = { connections, employees }
  return <section style={cardStyle} aria-label="待我决策">
    <Waves />
    <div style={previewHeadStyle}>
      <h2 style={sectionTitleStyle}><Icon n="spark" /> 待我决策</h2>
      <span style={{ fontSize: 10, color: 'var(--boss-agent-owner-shell-muted)' }}>{pending.length} 项待确认</span>
    </div>
    <div style={previewBodyStyle}>
      {draft === undefined
        ? <p style={noteStyle}>当前没有待确认事项。AI 产生的配置草案会以决策卡形式出现在这里。</p>
        : <>
          <h3 style={{ margin: '0 0 5px', fontSize: 13 }}>{ownerDraftLabels[draft.kind]}</h3>
          <p style={{ margin: '0 0 11px', color: 'var(--boss-agent-owner-shell-ink2)', fontSize: 11 }}>
            Boss Agent 提交 · 涉及资源：{draft.resourceId}
          </p>
          <div style={{ display: 'grid', gap: 5, marginBottom: 11, padding: '9px 10px', borderRadius: 8,
            background: '#fff', border: '1px solid var(--boss-agent-owner-shell-border)', fontSize: 11 }}>
            <span style={{ color: 'var(--boss-agent-owner-shell-muted)' }}>变更：</span>
            <span style={{ color: 'var(--boss-agent-owner-shell-ink2)' }}>{ownerDraftChange(draft, lookup)}</span>
            <span style={{ color: 'var(--boss-agent-owner-shell-muted)' }}>权限影响：</span>
            <span style={{ color: 'var(--boss-agent-owner-shell-ink2)' }}>{ownerDraftPermission(draft, lookup)}</span>
          </div>
          <div style={{ display: 'flex', gap: 8 }}>
            <button type="button" style={{ ...secondaryButtonStyle, flex: 1 }}
              onClick={() => selectPanel('owner-approvals')}>进入决策页</button>
          </div>
        </>}
    </div>
  </section>
}

function Metric({ label, value, hint, onClick, selected }: {
  label: string
  value: number | string
  hint: string
  onClick?: (() => void) | undefined
  selected?: boolean
}): ReactNode {
  return <button type="button" disabled={!onClick} onClick={onClick} aria-pressed={selected}
    style={{ ...statStyle, textAlign: 'left', cursor: onClick ? 'pointer' : 'default',
      color: 'inherit', borderColor: selected ? 'var(--boss-agent-owner-shell-accent)' : 'var(--boss-agent-owner-shell-border)' }}>
    <span style={statTopStyle}><Icon n={({ '已发布 AI 专家': 'people', '工具与技能': 'box', '已启用系统': 'building', '企业知识': 'book', '执行中': 'clock', '已完成': 'check', '待我决策': 'target' } as Record<string,string>)[label] ?? 'info'} size={16} />{label}{onClick && <span style={statIconStyle} aria-hidden>↗</span>}</span>
    <span style={statValueStyle}>{value}</span>
    <span style={statNoteStyle}>{hint}</span>
  </button>
}

function TaskDetail({ task, employees, open }: {
  task: OwnerButlerTask
  employees: readonly OwnerEmployeeRow[]
  open: OwnerProductPageProps['openOwnerConversation']
}): ReactNode {
  const id = task.assignedEmployeeId
  const name = !id ? '未分配' : id === 'ai-butler' ? 'Boss Agent' : employees.find(e => e.employeeId === id)?.name ?? id
  const result = task.result
  const issue = task.status === 'blocked' || task.status === 'failed'
  const question = issue ? '说明受阻或失败的原因，并提出处理建议，先不要重试' :
    task.status === 'done' ? '解读交付结果及依据' : '说明当前进度和下一步安排'
  return <details style={{ padding: 14, overflowWrap: 'anywhere', borderBottom: '1px solid var(--boss-agent-owner-shell-border)' }}>
    <summary style={{ ...listTitleStyle, cursor: 'pointer' }}>
      {task.title} · {task.status === 'reported_done' ? '待 Boss Agent 验收' : ownerStatusLabels.task[task.status]}
      <span style={{ ...listDescStyle, display: 'block' }}>{name} · {new Date(task.updatedAt).toLocaleString()}</span>
    </summary>
    <div style={{ fontSize: 13, whiteSpace: 'pre-wrap' }}>
      <p>{task.brief}</p>
      {task.deliverable && <p>预期交付：{task.deliverable}</p>}
      {task.acceptanceCriteria.length > 0 && <p>验收标准：{task.acceptanceCriteria.join('、')}</p>}
      {typeof result?.summary === 'string' && <p>任务汇报：{result.summary}</p>}
      {typeof result?.reason === 'string' && <p>原因：{result.reason}</p>}
      {typeof result?.deliverableRef === 'string' && <p>交付物引用：{result.deliverableRef}</p>}
      <button type="button" style={secondaryButtonStyle}
        onClick={() => open('请针对任务 ' + task.taskId + ' ' + question)}>向 Boss Agent 追问</button>
    </div>
  </details>
}

export function OwnerOverviewPanel({ api, selectPanel, openOwnerConversation }: OwnerProductPageProps): ReactNode {
  const { data, error, busy } = useOwnerProduct()
  const [revision, setRevision] = useState(0)
  const [refreshing, setRefreshing] = useState(false)
  const knowledge = useKnowledgeStats(api, revision)
  const [days, setDays] = useState(7)
  const [filter, setFilter] = useState<keyof ReturnType<typeof overviewData>['tasks']>('all')
  const [expanded, setExpanded] = useState(false)
  const [showTools, setShowTools] = useState(false)
  const refresh = async () => {
    setRefreshing(true)
    setRevision(n => n + 1)
    try { await reload() } catch { /* store exposes the error */ }
    finally { setRefreshing(false) }
  }
  const header = <HeroCommandCard openOwnerConversation={openOwnerConversation} />
  const refreshButton = <button className="ai-link" type="button" disabled={busy || refreshing}
    onClick={refresh}><Icon n="reset" size={15} />{refreshing ? '刷新中…' : '刷新数据'}</button>
  if (!data || error) return <section aria-label="总览" data-aurora-page="overview" style={pageStyle}><div style={viewStyle}>
    {header}{refreshButton}
    {error ? <p role="alert" style={alertStyle}>工作台数据暂不可用，请刷新重试。{error}</p> : <p role="status">正在加载工作台…</p>}
  </div></section>

  const { experts, capabilities, pending, tasks, delivered } = overviewData(data, days)
  const enabled = data.connections.filter(c => c.status === 'enabled').length
  const visible = tasks[filter]
  const toggle = (key: typeof filter) => {
    setFilter(filter === key ? 'all' : key)
    setExpanded(false)
  }
  const renderTask = (task: OwnerButlerTask) => <TaskDetail key={task.taskId} task={task}
    employees={data.employees} open={openOwnerConversation} />
  return <section aria-label="总览" data-aurora-page="overview" style={pageStyle}>
    <div style={viewStyle}>
      {header}
      <div style={sectionHeadStyle}><h2 style={sectionTitleStyle}><Icon n="layers" /> AI 能力概览</h2>{refreshButton}</div>
      <div className="ai-metrics" style={statGridStyle}>
        <Metric label="已发布 AI 专家" value={experts.length} hint={experts.length ? '查看专家职责' : '了解如何组建团队'}
          onClick={() => selectPanel('owner-experts')} />
        <Metric label="工具与技能" value={capabilities.size} hint="已发布专家的配置项，按类型去重"
          selected={showTools} onClick={() => setShowTools(!showTools)} />
        <Metric label="已启用系统" value={data.connectionsRestricted ? '—' : enabled}
          hint={data.connectionsRestricted ? '仅管理员可见' : enabled ? '查看接入配置' : '接入企业系统'}
          onClick={data.connectionsRestricted ? undefined : () => selectPanel('owner-systems')} />
        <Metric label="企业知识" value={knowledge.spaces ?? '—'} onClick={() => selectPanel('owner-knowledge')}
          hint={knowledge.loading ? '正在读取知识库…' : knowledge.documents === null || knowledge.spaces === null ? '暂无统计，进入知识库查看' :
            '个空间 · ' + knowledge.documents + (knowledge.documents >= 100 ? '+' : '') + ' 篇文档'} />
      </div>
      {showTools && <section style={{ ...cardStyle, padding: 16 }}>
        <h3 style={sectionTitleStyle}>配置项与所属专家</h3>
        {capabilities.size === 0 && <p style={noteStyle}>已发布专家暂未配置工具或技能。</p>}
        {Array.from(capabilities, ([key, names]) => <p key={key} style={listDescStyle}>{key} — {Array.from(names).join('、')}</p>)}
        <button type="button" style={secondaryButtonStyle} onClick={() => selectPanel('owner-skills')}>查看技能</button>
      </section>}
      <div className="ai-work" style={twoColStyle}>
      <section className="ai-activity" style={cardStyle}>
      <div style={sectionHeadStyle}>
        <h2 style={sectionTitleStyle}><Icon n="chart" /> 工作动态</h2>
        {tasks.all.length > 0 && <label style={metaStyle}>完成时间 <select value={days} onChange={e => {
          setDays(Number(e.target.value))
          setFilter('done')
          setExpanded(false)
        }}>
          <option value={1}>今日</option><option value={7}>近 7 天</option><option value={30}>近 30 天</option>
        </select></label>}
      </div>
      {tasks.all.length > 0 && <div className="ai-metrics" style={statGridStyle}>
        <Metric label="执行中" value={tasks.running.length} hint="当前正在执行" selected={filter === 'running'} onClick={() => toggle('running')} />
        <Metric label="已完成" value={tasks.done.length} hint={days === 1 ? '今日验收通过' : '近 ' + days + ' 天验收通过'} selected={filter === 'done'} onClick={() => toggle('done')} />
        <Metric label="待我决策" value={pending.length} hint="当前待确认的配置草案" onClick={() => selectPanel('owner-approvals')} />
        <Metric label="执行异常" value={tasks.issues.length} hint="当前受阻或失败" selected={filter === 'issues'} onClick={() => toggle('issues')} />
      </div>}
        <div className="ai-recent">
          <div style={previewHeadStyle}>
            <h2 style={sectionTitleStyle}>{{ all: '最近任务', done: '已完成任务', issues: '异常任务', running: '执行中的任务' }[filter]}</h2>
            {filter !== 'all' && <button type="button" style={secondaryButtonStyle} onClick={() => toggle('all')}>清除筛选</button>}
          </div>
          {!tasks.all.length ? <div style={previewBodyStyle}>
            <p style={noteStyle}>{experts.length ? '还没有任务。请 Boss Agent 根据目标推荐专家。' : '先描述工作目标，Boss Agent 可以帮你规划第一项任务。'}</p>
            <button type="button" style={primaryButtonStyle} onClick={() => openOwnerConversation('请询问我的工作目标，帮我制定第一项任务的计划。')}>规划第一项任务</button>
          </div> : visible.length === 0 ? <p style={previewBodyStyle}>当前筛选下没有任务。</p> :
            visible.slice(0, expanded ? visible.length : 5).map(renderTask)}
          {visible.length > 5 && <button type="button" style={secondaryButtonStyle} onClick={() => setExpanded(!expanded)}>
            {expanded ? '收起' : '查看全部 ' + visible.length + ' 项'}</button>}
        </div>
      </section>
        <DecisionPreview pending={pending} connections={data.connections} employees={data.employees} selectPanel={selectPanel} />
      </div>
      {delivered.length > 0 && <>
        <div style={sectionHeadStyle}><h2 style={sectionTitleStyle}>最近交付</h2><span style={metaStyle}>最近验收通过的任务，最多 3 项</span></div>
        <section style={cardStyle}>{delivered.slice(0, 3).map(renderTask)}</section>
      </>}
    </div>
  </section>
}

// Aurora values stay local to Results. The shell owns the top bar clearance.
const resultsPageStyle: CSSProperties = {
  ...pageStyle,
  background: 'radial-gradient(ellipse at 84% 0%, #ffe3f852, transparent 44%), '
    + 'radial-gradient(ellipse at 5% 96%, #b7f6e338, transparent 46%), '
    + 'linear-gradient(145deg, #fff 8%, #faf9ff 51%, #f3f7ff)',
  color: '#101426',
  fontFamily: 'Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif',
  lineHeight: 1.55,
  paddingInline: 'clamp(16px, 3.1vw, 56px)',
  overflowWrap: 'anywhere',
}
const resultsCardStyle: CSSProperties = {
  ...cardStyle,
  background: 'rgba(255,255,255,.86)',
  border: '1px solid #fff',
  borderRadius: 20,
  boxShadow: '0 9px 36px #5351ae0b, 0 2px 5px #595bae05',
  marginBottom: 24,
  overflow: 'hidden',
}
const resultsSectionHead: CSSProperties = {
  ...sectionHeadStyle, flexWrap: 'wrap', gap: '4px 12px', marginBottom: 12,
}
const resultsHeading: CSSProperties = {
  ...sectionTitleStyle, fontSize: 'clamp(17px, 2vw, 19px)', fontWeight: 650,
}
const resultsMeta: CSSProperties = { ...metaStyle, fontSize: 12, color: '#626c86' }
const resultsRowTitle: CSSProperties = { ...listTitleStyle, fontSize: 15 }
const resultsRowDesc: CSSProperties = { ...listDescStyle, fontSize: 13, color: '#626c86' }
const decisionIconStyle: CSSProperties = {
  ...rowIconStyle, color: '#7150e7', background: 'linear-gradient(135deg, #f5edff, #e2eaff)',
  fontSize: 21,
}

/** 成果归档 (mockup #view-results): delegation records from the real butler
 * state + decided drafts, presented as the mockup's result cards. The
 * frozen-API audit gap is stated visibly, not hidden. */
export function OwnerResultsPanel(): ReactNode {
  const { data, error } = useOwnerProduct()
  const delegations = data?.butler.delegations ?? []
  const employees = data?.employees ?? []
  const decided = data?.butler.drafts.filter(draft => draft.status !== 'draft') ?? []

  return <section aria-label="最近结果" style={resultsPageStyle}>
    <div style={viewStyle}>
      <div style={{ ...headStyle, gap: 12, marginBottom: 30 }}>
        <div>
          <p style={eyebrowStyle}>Boss Agent / Results</p>
          <h1 style={{ ...titleStyle, fontSize: 'clamp(25px, 4vw, 32px)' }}>最近结果</h1>
          <p style={{ ...ledeStyle, fontSize: 14, color: '#3d4661' }}>结论与来源放在一起；模型解释不伪装成原始事实。</p>
        </div>
        <span style={tagStyle}>今日汇总</span>
      </div>
      {error !== '' && <p role="alert" style={{ ...alertStyle, padding: 14, borderRadius: 12, color: '#b92d51', background: '#fff0f4' }}>治理数据加载失败（{error}）。</p>}

      <div style={resultsSectionHead}>
        <h2 style={resultsHeading}>员工委派</h2>
        <span style={resultsMeta}>来自智能助手真实委派记录</span>
      </div>
      <section style={resultsCardStyle} aria-label="员工委派">
        <div>
          {delegations.length === 0
            ? <div style={{ ...listRowStyle, borderBottom: 0 }}>
              <span style={rowIconStyle} aria-hidden="true">↗</span>
              <div>
                <div style={resultsRowTitle}>还没有委派记录</div>
                <div style={resultsRowDesc}>在 Boss Agent 对话中委派专家后，记录会出现在这里</div>
              </div>
            </div>
            : delegations.map((delegation, index) => {
              const name = employees.find(employee => employee.employeeId === delegation.employeeId)?.name
                ?? delegation.employeeId
              return <div key={delegation.delegationId}
                style={{ ...listRowStyle, borderBottom: index === delegations.length - 1 ? 0 : undefined }}>
                <span style={rowIconStyle} aria-hidden="true">{name.slice(0, 1)}</span>
                <div>
                  <div style={resultsRowTitle}>{name}</div>
                  <div style={resultsRowDesc}>员工定义 v{delegation.employeeDefinitionVersion}</div>
                </div>
                <StatusBadge status={delegation.status === 'active' ? 'published' : 'draft'}
                  label={delegation.status === 'active' ? '生效中' : delegation.status} />
              </div>
            })}
        </div>
      </section>

      <div style={resultsSectionHead}>
        <h2 style={resultsHeading}>已处理决策</h2>
        <span style={resultsMeta}>批准与拒绝的配置草案</span>
      </div>
      <section style={resultsCardStyle} aria-label="已处理决策">
        <div>
          {decided.length === 0
            ? <div style={{ ...listRowStyle, borderBottom: 0 }}>
              <span style={decisionIconStyle} aria-hidden="true">✓</span>
              <div>
                <div style={resultsRowTitle}>还没有已处理的决策记录</div>
                <div style={resultsRowDesc}>在审批中心批准或拒绝草案后，记录会出现在这里</div>
              </div>
            </div>
            : decided.slice(-6).reverse().map(draft => <div key={draft.draftId} style={listRowStyle}>
              <span style={decisionIconStyle} aria-hidden="true">◇</span>
              <div>
                <div style={resultsRowTitle}>{ownerDraftLabels[draft.kind]}</div>
                <div style={resultsRowDesc}>涉及资源：{draft.resourceId}</div>
              </div>
              <StatusBadge status={draft.status === 'approved' ? 'published' : 'disabled'}
                label={draft.status === 'approved' ? '已批准' : '已拒绝'} />
            </div>)}
        </div>
      </section>
      <p style={{ ...noteStyle, ...resultsMeta }}>
        这里展示的是会话内的真实状态，完整的运行记录以后会在运行日志里提供。
      </p>
    </div>
  </section>
}

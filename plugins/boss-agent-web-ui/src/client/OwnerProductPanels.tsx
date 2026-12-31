import { Brand, Filter, Icon, Network, Orb, Tile, Waves } from './Aurora.js'
import { useCallback, useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import type { InjectFace, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import {
  getOwnerProduct,
  subscribeOwnerProduct,
  runOwnerOperation,
  setOwnerStatus,
  reload as reloadOwnerProduct,
} from './product-store.js'
import { ownerErrorText } from './api.js'
import {
  ownerDraftChange,
  ownerDraftDecisionTitle,
  ownerDraftLabels,
  ownerDraftPermission,
  ownerDraftResourceLabel,
  ownerDataScopeOptions,
  ownerDraftSubmittedLine,
  ownerScopesForRole,
  ownerEmployeeLastActivity,
  ownerScopeOption,
  ownerScopesSummary,
  ownerStatusLabels,
  ownerSummaryDisplayText,
  ownerTypeLabels,
  type OwnerButlerDraft,
  type OwnerConnection,
  type OwnerEmployee,
  type OwnerEmployeeSession,
  type OwnerIntegrationFlowRow,
  type OwnerProductInjected,
  type OwnerSessionRow,
} from './product-types.js'
import {
  badgeStyle,
  badgeToneStyle,
  boxedDetailsStyle,
  buttonStyle,
  cardDescriptionStyle,
  cardHeaderStyle,
  cardStyle,
  cardTitleStyle,
  detailLabelStyle,
  detailValueStyle,
  detailsStyle,
  draftCardStyle,
  draftTitleStyle,
  emptyStyle,
  errorStyle,
  eyebrowStyle,
  gridStyle,
  headerStyle,
  introStyle,
  modalCardStyle,
  modalCloseStyle,
  modalFootStyle,
  modalHeadStyle,
  modalHeadTitleStyle,
  modalMaskStyle,
  overlayStyle,
  primaryButtonStyle,
  productStyle,
  productViewStyle,
  sectionTitleStyle,
  statusStyle,
  titleStyle,
  toolbarStyle,
  warnNoteStyle,
  warningStyle,
} from './product-styles.js'
import { setOwnerSurfaceState } from './surface-state.js'
import {
  deriveOnboardingReadiness,
  type OwnerOnboardingReadiness,
} from './onboarding-readiness.js'

export type OwnerProductPageProps = PropsRuntime<'main'> & InjectFace<OwnerProductInjected>
export type OwnerProductOverlayProps = PropsRuntime<'shell.overlay'> & InjectFace<OwnerProductInjected>
export type OwnerNavProps = PropsRuntime<'sidebar.footer.action'> & InjectFace<OwnerProductInjected>

/** Local store subscription: Harness renders each slot in a separate tree. */
function useOwnerProduct(): ReturnType<typeof getOwnerProduct> {
  const [snapshot, setSnapshot] = useState(getOwnerProduct)
  useEffect(() => subscribeOwnerProduct(() => setSnapshot(getOwnerProduct())), [])
  // 面板每次挂载都重读一次真实状态：决策可能来自别的入口（对话页审批卡、
  // 侧边栏），它们不走本页的 runOwnerOperation，只订阅不重读就会一直显示
  // 过期卡片（2026-11-24 实测：对话页点「授权」后待我决策页仍挂着待决卡）。
  useEffect(() => { void reloadOwnerProduct().catch(() => undefined) }, [])
  return snapshot
}

export function employeeVersionDrift(
  session: Pick<OwnerSessionRow, 'employeeDefinitionId' | 'employeeDefinitionVersion'>,
  employees: readonly Pick<OwnerEmployee, 'employeeId' | 'version' | 'status'>[],
): boolean {
  if (session.employeeDefinitionId === 'ai-butler') return false
  const employee = employees.find(item => item.employeeId === session.employeeDefinitionId
    && item.status === 'published')
  return employee !== undefined && session.employeeDefinitionVersion < employee.version
}

export async function upgradeEmployeeSession(
  api: OwnerProductInjected['api'],
  sessionId: string,
): Promise<OwnerEmployeeSession> {
  return api.request<OwnerEmployeeSession>('session/upgrade', { employeeSessionId: sessionId })
}

export async function prepareEmployeeSession(
  api: OwnerProductInjected['api'],
  employee: Pick<OwnerEmployee, 'employeeId' | 'version'>,
  options: { fresh?: boolean; sessionId?: string } = {},
): Promise<OwnerEmployeeSession> {
  if (employee.employeeId === 'ai-butler' && options.fresh !== true) {
    return api.request<OwnerEmployeeSession>('butler/session')
  }
  if (options.sessionId !== undefined) return upgradeEmployeeSession(api, options.sessionId)
  await api.request('employee/project', {
    employeeDefinitionId: employee.employeeId,
    employeeDefinitionVersion: employee.version,
  })
  if (options.fresh !== true) {
    const sessions = await api.request<OwnerEmployeeSession[]>('session/list')
    const existing = sessions.filter(session => session.employeeDefinitionId === employee.employeeId
      && session.employeeDefinitionVersion === employee.version && typeof session.workspaceId === 'string').at(-1)
    if (existing) {
      return api.request<OwnerEmployeeSession>('session/reconcile', { employeeSessionId: existing.employeeSessionId })
    }
  }
  return api.request<OwnerEmployeeSession>('session/create', {
    employeeDefinitionId: employee.employeeId,
    employeeDefinitionVersion: employee.version,
    ...(options.fresh === true ? { reuseBlank: true } : {}),
  })
}

function StatusBadge({ kind, status }: { kind: 'connection' | 'employee' | 'task'; status: string }) {
  const labels = kind === 'connection' ? ownerStatusLabels.connection
    : kind === 'task' ? ownerStatusLabels.task
    : ownerStatusLabels.employee
  const tone = badgeToneStyle[status as keyof typeof badgeToneStyle] ?? {}
  return <span style={{ ...badgeStyle, ...tone }}>
    {labels[status as keyof typeof labels] ?? status}
  </span>
}

/** Card-based AI employee workspace backed by employee/list and the existing session APIs. */
export function OwnerEmployeesPanel({ api, openSession, openOwnerConversation }: OwnerProductPageProps) {
  const { busy, data, status, error } = useOwnerProduct()
  const [expertQuery, setExpertQuery] = useState('')
  const [expertStatus, setExpertStatus] = useState('')
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [rolePreviewAvatar, setRolePreviewAvatar] = useState<string | null>(null)
  const employees = data?.employees ?? []
  const leader = employees.find(e => e.employeeId === 'ai-butler')
  const experts = employees.filter(e => e.employeeId !== 'ai-butler'
    && (!expertStatus || e.status === expertStatus)
    && [e.name, e.employeeId, ...e.skills, ...e.connectionIds].join(' ').toLowerCase().includes(expertQuery.trim().toLowerCase()))
  const connections = data?.connections ?? []
  const butler = data?.butler
  const selected = employees.find(employee => employee.employeeId === selectedId) ?? null
  // 数据范围目录：只列独立能力维度；连接维度由「关联系统」勾选自动派生。
  const allScopes = ownerDataScopeOptions(employees.flatMap(employee => [...employee.scopes]))
  const grantableConnections = connections.filter(connection => connection.status === 'enabled')

  const grantData = (employee: OwnerEmployee, connectionId: string, scope: string) => runOwnerOperation(async () => {
    if (!window.confirm(`确认授权「${employee.name}」通过 ${connectionId} 使用 ${scope} 只读数据？`)) return
    await api.request('authorization/grant', { employeeId: employee.employeeId, connectionId, scope })
    await reloadOwnerProduct().catch(() => undefined)
    setOwnerStatus(`已授权 ${connectionId} · ${scope}。请重新打开专家会话后提问。`)
  })

  const open = (employee: OwnerEmployee) => runOwnerOperation(async () => {
    const session = await prepareEmployeeSession(api, employee)
    setOwnerStatus(`已打开 ${employee.name} 的独立原生会话`)
    setOwnerSurfaceState('employee-session', employee.name, employee.description || undefined)
    await openSession(session.sessionId, employee.name, employee.description || undefined)
  })

  const openRole = (employee: OwnerEmployee) => {
    setRolePreviewAvatar(null)
    setSelectedId(employee.employeeId)
  }

  /** 角色管理保存（主用户裁决 2026-11-20：保存即生效，不再二次确认草案）：
   * employee/update 生成下一版草案后，紧接确认链（confirmation/request →
   * approve → employee/publish）原位发布，一次保存直接生效。技能不由本
   * 界面编辑（不与专家绑定），原值原样保留以免清空运行时能力。关联系统
   * 多选随保存一起替换。 */
  const saveRole = (employee: OwnerEmployee, form: HTMLFormElement) => runOwnerOperation(async () => {
    const data = new FormData(form)
    const nextVersion = employee.version + 1
    await api.request('employee/update', {
      employeeId: employee.employeeId,
      resourceVersion: employee.version,
      name: String(data.get('name') ?? ''),
      description: String(data.get('description') ?? ''),
      persona: String(data.get('persona') ?? ''),
      avatar: String(data.get('avatar') ?? '').trim(),
      // 数据能力所需的最小技能面：老版本角色保存曾把 skills 清空，导致
      // authorization/grant 与 boss_agent_data_analyze 同时被 capability-skill-denied 拒绝。
      skills: employee.skills.includes('analysis') || !employee.tools.includes('data.analyze')
        ? employee.skills : [...employee.skills, 'analysis'],
      connectionIds: [...form.querySelectorAll<HTMLInputElement>('input[name="connection"]:checked')]
        .map(box => box.value),
      scopes: ownerScopesForRole(
        [...form.querySelectorAll<HTMLInputElement>('input[name="scope"]:checked')].map(box => box.value),
        [...form.querySelectorAll<HTMLInputElement>('input[name="connection"]:checked')].map(box => box.value),
        employee.scopes,
        connections.map(connection => connection.connectionId),
      ),
      idempotencyKey: crypto.randomUUID(),
    })
    const params = { employeeId: employee.employeeId, version: nextVersion, publish: true }
    const challenge = await api.request<{ confirmation: { confirmationId: string }; nonce: string }>(
      'confirmation/request', {
        action: 'employee.publish', resourceId: employee.employeeId,
        resourceVersion: nextVersion, params,
      })
    await api.request('confirmation/approve', {
      confirmationId: challenge.confirmation.confirmationId, nonce: challenge.nonce,
    })
    await api.request('employee/publish', {
      employeeId: employee.employeeId,
      resourceVersion: nextVersion,
      confirmationId: challenge.confirmation.confirmationId,
      nonce: challenge.nonce,
      idempotencyKey: crypto.randomUUID(),
    })
    setSelectedId(null)
    setOwnerStatus(`${employee.name} 的角色已更新并生效（v${nextVersion}）。请重新打开该专家的对话，旧会话仍使用 v${employee.version}。`)
  })

  /** 草案确认发布（mockup 语义）：角色修改草案在「AI 专家」列表一键发布，
   * 走与连接启用同构的确认链（confirmation/request → approve → employee/publish）。 */
  const publishRole = (employee: OwnerEmployee) => runOwnerOperation(async () => {
    const params = { employeeId: employee.employeeId, version: employee.version, publish: true }
    const challenge = await api.request<{ confirmation: { confirmationId: string }; nonce: string }>(
      'confirmation/request', {
        action: 'employee.publish', resourceId: employee.employeeId,
        resourceVersion: employee.version, params,
      })
    await api.request('confirmation/approve', {
      confirmationId: challenge.confirmation.confirmationId, nonce: challenge.nonce,
    })
    await api.request('employee/publish', {
      employeeId: employee.employeeId,
      resourceVersion: employee.version,
      confirmationId: challenge.confirmation.confirmationId,
      nonce: challenge.nonce,
      idempotencyKey: crypto.randomUUID(),
    })
    setOwnerStatus(`${employee.name} 的角色草案（v${employee.version}）已发布生效。请重新打开该专家的对话后使用新权限。`)
  })

  return <section aria-label="AI 专家" data-aurora-page="OwnerProductPanels" style={productStyle}>
    <div style={productViewStyle}>
    <header style={headerStyle}>
      <div>
        <p style={eyebrowStyle}>Boss Agent / AI Experts</p>
        <h1 style={titleStyle}>AI 专家</h1>
        <p style={introStyle}>由 Boss Agent 统筹任务，协调专家协作。</p>
      </div>
      <div style={toolbarStyle}>
        <button style={primaryButtonStyle} disabled={busy}
          onClick={() => openOwnerConversation('guide:expert')}>让 Boss Agent 组建专家</button>
      </div>
    </header>
    {(status || error) && <p role="status" style={{ ...statusStyle, color: error ? 'var(--boss-agent-owner-shell-bad)' : undefined }}>
      {error || status}
    </p>}
    {leader && <section className="ai-leader" data-boss-agent-owner-role="butler" data-employee-id={leader.employeeId}>
      <Orb size={171} />
      <div className="ai-line"><Brand /><h2>Boss Agent</h2><span className="ai-pill">总管</span>
        <StatusBadge kind="employee" status={leader.status} /></div>
      <p>{leader.description || '统一接收指令，分解任务并协调专家，汇总执行结果。'}</p>
      <div className="ai-line">
        <details><summary>查看详情</summary>
        已用系统：{connections.filter(c => leader.connectionIds.includes(c.connectionId)).map(c => c.connectionId).join('、') || '尚未绑定'}
        <br />数据范围：{ownerScopesSummary(leader.scopes)}<br />最近活动：{ownerEmployeeLastActivity(leader, data?.sessions ?? [])}
      </details>
        <button style={buttonStyle} onClick={() => openRole(leader)}>角色管理</button>
        {leader.status === 'draft'
          ? <button style={primaryButtonStyle} disabled={busy} onClick={() => { void publishRole(leader) }}>确认发布草案</button>
          : <button style={primaryButtonStyle} disabled={busy} onClick={() => { void open(leader) }}>对话 →</button>}
      </div>

    </section>}
    <div className="ai-filters">
      <Filter hint="搜索专家、技能或系统" value={expertQuery} change={setExpertQuery} />
      <select aria-label="专家状态筛选" value={expertStatus} onChange={e => setExpertStatus(e.target.value)}>
        <option value="">全部状态</option><option value="published">已发布</option><option value="draft">草案</option>
      </select>
    </div>
    {employees.length === 0
      ? <div style={emptyStyle}><p>还没有 AI 员工。可在 Boss Agent 对话中创建，或进入高级配置手动创建。</p></div>
      : experts.length === 0 ? <div style={emptyStyle}>{expertQuery || expertStatus ? '没有匹配的专家' : '暂无其他专家'}</div>
      : <div className="ai-grid" aria-label="业务专家列表。这里只展示可管理的业务专家" style={gridStyle}>{experts.map(employee => {
        const related = connections.filter(connection => employee.connectionIds.includes(connection.connectionId))
        const displayName = employee.name
        return <article key={employee.employeeId} data-employee-id={employee.employeeId}
          data-boss-agent-owner-role="employee"
          style={{ ...cardStyle, padding: 17, gap: 13 }}>
          <div style={cardHeaderStyle}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 11, minWidth: 0 }}>
              {employee.avatar ? <span className="tile azure">{employee.avatar}</span> : <Tile n="chart" />}
              <div style={{ minWidth: 0 }}>
                <h2 style={cardTitleStyle}>{displayName}</h2>
                <p style={cardDescriptionStyle}>{employee.description || '暂无简介'}</p>
              </div>
            </div>
            <StatusBadge kind="employee" status={employee.status} />
          </div>
          <dl style={detailsStyle}>
            <dt style={detailLabelStyle}>已用系统</dt><dd style={detailValueStyle}>{related.length ? related.map(connection => connection.connectionId).join('、') : '尚未绑定'}</dd>
            <dt style={detailLabelStyle}>数据范围</dt><dd style={detailValueStyle}>{ownerScopesSummary(employee.scopes)}</dd>
            <dt style={detailLabelStyle}>关联技能</dt><dd style={detailValueStyle}>{employee.skills.join('、') || '暂无'}</dd>
            <dt style={detailLabelStyle}>最近活动</dt><dd style={detailValueStyle}>{ownerEmployeeLastActivity(employee, data?.sessions ?? [])}</dd>
          </dl>
          {employee.status === 'published' && grantableConnections.length > 0
            && <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, alignItems: 'center' }}>
              <small style={{ color: 'var(--boss-agent-owner-shell-muted)', fontSize: 10 }}>启用数据：</small>
              {grantableConnections.map(connection => <button key={connection.connectionId}
                style={{ ...buttonStyle, fontSize: 10, padding: '4px 8px' }} disabled={busy}
                title={`授权 ${employee.name} 通过 ${connection.connectionId} 读取表格数据`}
                onClick={() => { void grantData(employee, connection.connectionId, `${connection.connectionId}:read`) }}>
                授权 {connection.connectionId}
              </button>)}
            </div>}
          <div style={{ display: 'flex', gap: 8, marginTop: 'auto' }}>
            <button style={{ ...buttonStyle, flex: 1 }} onClick={() => openRole(employee)}>角色管理</button>
            {employee.status === 'draft'
              ? <button style={{ ...primaryButtonStyle, flex: 1 }} disabled={busy}
                  onClick={() => { void publishRole(employee) }}>确认发布草案</button>
              : <button style={{ ...primaryButtonStyle, flex: 1 }} disabled={busy}
                  onClick={() => { void open(employee) }}>对话</button>}
          </div>
        </article>
      })}</div>}
    {selected && <div key={selected.employeeId} role="dialog" aria-modal="true" aria-label={`${selected.name} 角色管理`}
      style={{ position: 'fixed', inset: 0, background: '#20284538', zIndex: 40,
        display: 'grid', placeItems: 'center', padding: 'min(3vw, 20px)', gridTemplateColumns: 'minmax(0,1fr)' }}>
      <section style={{ width: 'min(620px, 93vw)', maxHeight: '90vh', overflow: 'auto',
        background: 'var(--boss-agent-owner-shell-surface)', borderRadius: 16, boxShadow: 'var(--boss-agent-owner-shell-shadow)' }}>
        <header style={{ padding: '18px 20px', borderBottom: '1px solid var(--boss-agent-owner-shell-border)',
          display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 16 }}>
          <div>
            <p style={eyebrowStyle}>AI Expert / Role management</p>
            <h2 style={{ margin: 0, fontSize: 18, color: 'var(--boss-agent-owner-shell-ink)' }}>角色管理</h2>
            <p style={{ margin: '5px 0 0', color: 'var(--boss-agent-owner-shell-muted)', fontSize: 11 }}>
              编辑当前专家角色；保存后立即生效（新版本直接发布）。
            </p>
          </div>
          <button style={buttonStyle} onClick={() => setSelectedId(null)} aria-label="关闭角色管理">✕</button>
        </header>
        <div style={{ padding: '18px 20px', display: 'grid', gap: 13 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, border: '1px solid var(--boss-agent-owner-shell-border)',
            borderRadius: 10, padding: 10, background: 'var(--boss-agent-owner-shell-subtle, #f7f8f5)' }}>
            <span aria-hidden="true" style={{ width: 38, height: 38, borderRadius: 12, flex: 'none',
              background: '#e8f1ee', color: 'var(--boss-agent-owner-shell-accent)', display: 'grid',
              placeItems: 'center', fontWeight: 600, fontSize: 15 }}>
              <span id="role-preview-avatar" style={{ display: 'grid', placeItems: 'center' }}>{rolePreviewAvatar ?? selected.name.slice(0, 1)}</span>
            </span>
            <div>
              <strong style={{ fontSize: 13 }}>{selected.name}</strong>
              <p style={{ margin: 0, color: 'var(--boss-agent-owner-shell-muted)', fontSize: 10 }}>
                {selected.description || selected.persona || '暂无简介'}
              </p>
            </div>
          </div>
          <form style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 200px),1fr))', gap: 12 }}
            onSubmit={event => { event.preventDefault(); void saveRole(selected, event.currentTarget) }}>
            <label style={roleFieldStyle}>头像
              <input name="avatar" maxLength={2} defaultValue={selected.avatar}
                style={roleInputStyle}
                onInput={event => { setRolePreviewAvatar(event.currentTarget.value.trim() || null) }} />
              <small style={roleHintStyle}>一个汉字、字母或图标标识；留空则用名称首字</small>
            </label>
            <label style={roleFieldStyle}>名称
              <input name="name" defaultValue={selected.name} style={roleInputStyle} />
              <small style={roleHintStyle}>主用户端展示名称</small>
            </label>
            <label style={{ ...roleFieldStyle, gridColumn: '1/-1' }}>描述
              <textarea name="description" defaultValue={selected.description ?? ''} style={{ ...roleInputStyle, minHeight: 60 }} />
              <small style={roleHintStyle}>一句话简介，展示在总览 AI 团队与专家卡</small>
            </label>
            <label style={{ ...roleFieldStyle, gridColumn: '1/-1' }}>人格（soul.md）
              <textarea name="persona" defaultValue={selected.persona} style={{ ...roleInputStyle, minHeight: 84 }} />
              <small style={roleHintStyle}>对模型的角色设定与约束（运行时提示），不在界面直接展示</small>
            </label>
            <fieldset style={{ ...roleFieldStyle, gridColumn: '1/-1', border: 0, margin: 0, padding: 0 }}>
              关联系统（可多选）
              <div style={{ display: 'grid', gap: 5, marginTop: 2 }}>
                {connections.map(connection => {
                  const bound = selected.connectionIds.includes(connection.connectionId)
                  const usable = connection.status !== 'draft'
                  return <label key={connection.connectionId} style={{
                    display: 'flex', alignItems: 'flex-start', gap: 7, fontSize: 11, fontWeight: 400,
                    color: 'var(--boss-agent-owner-shell-ink2)', border: '1px solid var(--boss-agent-owner-shell-border)',
                    borderRadius: 9, padding: '7px 9px', background: '#fff', cursor: usable ? 'pointer' : 'not-allowed',
                    opacity: usable ? undefined : 0.55, lineHeight: '16px',
                  }}>
                    <input type="checkbox" name="connection" value={connection.connectionId}
                      defaultChecked={bound} disabled={!usable}
                      style={{ accentColor: 'var(--boss-agent-owner-shell-accent)', margin: '2px 0 0', flex: 'none' }} />
                    <span style={{ minWidth: 0 }}>
                      <strong style={{ fontWeight: 600, color: 'var(--boss-agent-owner-shell-ink)' }}>{connection.connectionId}</strong>
                      <span style={{ color: 'var(--boss-agent-owner-shell-muted)', fontSize: 10 }}>
                        · {ownerTypeLabels[connection.type]} · {ownerStatusLabels.connection[connection.status]}
                      </span>
                    </span>
                  </label>
                })}
                {connections.length === 0 && <span style={{ ...roleHintStyle, padding: '4px 0' }}>还没有系统连接；先在企业系统页接入一个数据源。</span>}
              </div>
              <small style={roleHintStyle}>多选当前企业系统中已建立的连接。勾选即自动获得该系统的只读数据范围；还要在专家卡点「授权 连接」写入单次查询许可，缺任一项都会 out-of-scope。</small>
            </fieldset>
            <fieldset style={{ ...roleFieldStyle, gridColumn: '1/-1', border: 0, margin: 0, padding: 0 }}>
              数据范围（可多选）
              <div style={{ display: 'grid', gap: 5, marginTop: 2 }}>
                {allScopes.map(scope => {
                  const option = ownerScopeOption(scope)
                  return <label key={scope} style={{
                    display: 'flex', alignItems: 'flex-start', gap: 7, fontSize: 11, fontWeight: 400,
                    color: 'var(--boss-agent-owner-shell-ink2)', border: '1px solid var(--boss-agent-owner-shell-border)',
                    borderRadius: 9, padding: '7px 9px', background: '#fff', cursor: 'pointer', lineHeight: '16px',
                  }}>
                    <input type="checkbox" name="scope" value={scope} defaultChecked={selected.scopes.includes(scope)}
                      style={{ accentColor: 'var(--boss-agent-owner-shell-accent)', margin: '2px 0 0', flex: 'none' }} />
                    <span style={{ minWidth: 0 }}>
                      <strong style={{ fontWeight: 600, color: 'var(--boss-agent-owner-shell-ink)' }}>{option.label}</strong>
                      <span style={{ color: 'var(--boss-agent-owner-shell-muted)', fontSize: 10 }}> · {option.description}</span>
                    </span>
                  </label>
                })}
                {allScopes.length === 0 && <span style={{ ...roleHintStyle, padding: '4px 0' }}>暂无可选数据范围；先在企业系统卡中连接数据源。</span>}
              </div>
              <small style={roleHintStyle}>这里只选不依赖系统的独立能力；各系统的只读范围随上方「关联系统」自动勾选，无需在此重复</small>
            </fieldset>
            <div style={{ gridColumn: '1/-1', display: 'flex', gap: 9, justifyContent: 'flex-end' }}>
              <button type="button" style={buttonStyle} onClick={() => setSelectedId(null)}>取消</button>
              <button type="submit" style={primaryButtonStyle} disabled={busy || selected.status !== 'published'}>
                保存（立即生效）
              </button>
            </div>
          </form>
        </div>
      </section>
    </div>}
    </div>
  </section>
}

/** Mockup §view-approvals decision-grid: up to three decision cards per row. */
const decisionGridStyle: CSSProperties = {
  display: 'grid',
  gridTemplateColumns: 'repeat(auto-fill, minmax(min(100%, 280px), 1fr))',
  gap: 14,
  marginBottom: 22,
}

/** Mockup .decision-card：白卡、左侧 Boss 绿竖条（非警示黄——黄只属于徽标）。 */
const decisionCardStyle: CSSProperties = {
  border: '1px solid var(--boss-agent-owner-shell-border)',
  borderLeft: '3px solid var(--boss-agent-owner-shell-accent)',
  borderRadius: 12,
  background: 'var(--boss-agent-owner-shell-surface)',
  boxShadow: 'var(--boss-agent-owner-shell-shadow)',
  padding: 16,
  display: 'grid',
  gap: 8,
  color: 'var(--boss-agent-owner-shell-ink)',
}

/** Mockup .diff：白底浅棕边圆角盒，两条变更说明。 */
const decisionDiffStyle: CSSProperties = {
  display: 'grid',
  gap: 5,
  margin: '4px 0',
  padding: '9px 10px',
  borderRadius: 8,
  background: '#fff',
  border: '1px solid #ede5d6',
  fontSize: 11,
  color: 'var(--boss-agent-owner-shell-ink2)',
}

/** Mockup role-modal 的 .field / input / small。 */
const roleFieldStyle: CSSProperties = {
  display: 'flex', flexDirection: 'column', gap: 5, fontSize: 11,
  fontWeight: 600, color: 'var(--boss-agent-owner-shell-ink2)',
} as const
const roleInputStyle: CSSProperties = {
  minHeight: 38, border: '1px solid var(--boss-agent-owner-shell-border)', borderRadius: 8,
  padding: '8px 10px', font: 'inherit', fontSize: 12, fontWeight: 400,
  color: 'var(--boss-agent-owner-shell-ink)', background: '#fff',
} as const
const roleHintStyle: CSSProperties = {
  color: 'var(--boss-agent-owner-shell-muted)', fontSize: 10, fontWeight: 400,
} as const

const sectionHeadStyle: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'space-between',
  margin: '0 0 10px',
}

function ConnectionDetails({ connection }: { connection: OwnerConnection }) {
  const config = connection.config
  const target = typeof config.dbPath === 'string'
    ? config.dbPath
    : typeof config.url === 'string'
      ? config.url
      : [typeof config.host === 'string' ? config.host : null,
        typeof config.port === 'number' ? String(config.port) : null,
        typeof config.database === 'string' ? config.database : null,
      ].filter(part => part !== null).join(':') || '已在高级配置中保存'
  const rows: readonly [string, string][] = [
    ['数据源类型', ownerTypeLabels[connection.type]],
    ['连接状态', ownerStatusLabels.connection[connection.status]],
    ['技术目标', target],
    ['凭据', connection.credentialRef ? '已由独立秘密通道保存' : '未配置'],
  ]
  return <dl style={boxedDetailsStyle}>{rows.map(([label, value]) => <div key={label} style={{ display: 'contents' }}>
    <dt style={detailLabelStyle}>{label}</dt><dd style={detailValueStyle}>{value}</dd>
  </div>)}</dl>
}

/** 启动/关闭连接的滑动开关：左右图例标出两个状态，圆点滑到哪边、哪边点亮。
 * 点击即在「启动连接」与「关闭连接」之间切换（启动走确认链，关闭立即生效）。
 * compact 用于卡片右上角：只留开关本体，状态由图例徽标与开关位置表达。 */
function ConnectionToggle({ enabled, busy, onToggle, compact = false }: {
  enabled: boolean; busy: boolean; onToggle: () => void; compact?: boolean
}): ReactNode {
  const labelStyle = (active: boolean): CSSProperties => ({
    fontSize: 11, fontWeight: active ? 750 : 400, whiteSpace: 'nowrap',
    color: active ? 'var(--boss-agent-owner-shell-accent)' : 'var(--boss-agent-owner-shell-muted)',
    transition: 'color .18s ease',
  })
  return <div style={{ display: 'inline-flex', alignItems: 'center', gap: 7 }}>
    {!compact && <span style={labelStyle(!enabled)}>关闭连接</span>}
    <button type="button" role="switch" aria-checked={enabled}
      aria-label={enabled ? '关闭连接' : '启动连接'} title={enabled ? '关闭连接' : '启动连接'}
      disabled={busy} onClick={onToggle}
      style={{
        width: 42, height: 23, borderRadius: 10, flex: 'none', position: 'relative',
        background: enabled ? 'var(--boss-agent-owner-shell-accent)' : '#c3d0ca',
        border: 'none', cursor: 'pointer', padding: 0,
        transition: 'background .18s ease',
      }}>
      <span aria-hidden="true" style={{
        position: 'absolute', top: 3, left: enabled ? 22 : 3, width: 17, height: 17,
        borderRadius: '50%', background: '#fff', boxShadow: '0 1px 3px rgba(15,40,32,.3)',
        transition: 'left .18s ease',
      }} />
    </button>
    {!compact && <span style={labelStyle(enabled)}>启动连接</span>}
  </div>
}

/** 删除连接失败时把错误码翻成主用户看得懂的一句话（原始码不回显给用户）。 */
function deleteConnectionMessage(connectionId: string, cause: unknown): string {
  const code = cause instanceof Error ? cause.message : 'owner-request-failed'
  if (code === 'connection-ontology-published') {
    return `连接 ${connectionId} 的本体已经发布过，不能直接删除；请换一条连接重新接入，或先处理已发布版本。`
  }
  if (code.startsWith('connection-bound-to-employee:')) {
    return `连接 ${connectionId} 还绑定着已发布的专家（${code.slice('connection-bound-to-employee:'.length)}），解绑没有完成；请刷新后重试，或先在「AI 专家」里手动解绑。`
  }
  if (code.startsWith('connection-ontology-version-referenced:')) {
    return `连接 ${connectionId} 发布的本体版本仍被其它连接引用（${code.slice('connection-ontology-version-referenced:'.length)}）；先处理引用它的连接，再回来删除。`
  }
  if (code === 'connection-not-found') return `连接 ${connectionId} 已经不存在了，刷新一下即可。`
  return code
}

/** Card-based enterprise-system workspace backed by connection/list and connection/test.
 * Mockup v0.7 §view-systems: system-identity row (32px avatar + type badge) and a
 * system-meta dl above the action pair. 管理连接 opens the connection's management
 * dialog; the sliding switch starts/stops the connection in place. */
const connectionSummaryBoxStyle: CSSProperties = {
  display: 'grid',
  gap: 7,
  padding: '10px 11px',
  borderRadius: 10,
  border: '1px solid var(--boss-agent-owner-shell-border)',
  background: 'var(--boss-agent-owner-shell-subtle)',
}

const connectionSummaryTextStyle: CSSProperties = {
  margin: 0,
  color: 'var(--boss-agent-owner-shell-ink)',
  fontSize: 11,
  lineHeight: 1.65,
  whiteSpace: 'pre-wrap',
}

function connectionTestMessage(result: {
  status: string
  reason: string | null
  response?: { status?: string; rowCount?: number } | null
}): string {
  if (result.status === 'succeeded' && result.response?.status === 'ok') {
    return '连接正常，只读访问通道可用。'
  }
  if (result.status === 'succeeded') return '连接测试已完成。'
  if (result.status === 'unknown') return '暂时无法确认连接结果，请稍后重试。'
  return '连接测试未通过，请检查连接配置后重试。'
}

function connectionSummaryFailureText(errorCode: string | null | undefined): string {
  if (errorCode === 'connection-summary-not-configured') {
    return 'AI 总结服务尚未配置，暂时无法生成业务说明。'
  }
  if (errorCode === 'connection-summary-schema-failed') {
    return '暂时无法读取数据结构，请确认连接正常且具备结构读取权限后重试。'
  }
  return 'AI 业务说明暂时不可用，请稍后重试。'
}

export function OwnerSystemsPanel({ api, openOwnerConversation }: OwnerProductPageProps) {
  const { busy, data, status, error } = useOwnerProduct()
  const [connectionQuery, setConnectionQuery] = useState('')
  const [connectionFilter, setConnectionFilter] = useState('全部连接')
  const [testResults, setTestResults] = useState<Readonly<Record<string, string>>>({})
  const [testingId, setTestingId] = useState<string | null>(null)
  const [summaryBusy, setSummaryBusy] = useState<Readonly<Record<string, boolean>>>({})
  const [summaryErrors, setSummaryErrors] = useState<Readonly<Record<string, string>>>({})
  const summaryRequestedRef = useRef<Set<string>>(new Set())
  const [detailId, setDetailId] = useState<string | null>(null)
  const [rotationOpen, setRotationOpen] = useState(false)
  const [rotationSecret, setRotationSecret] = useState('')
  // 对齐事实来自持久的 session/list：每条会话自带 runtimeGeneration。
  // 与当前 harness 代际相同即已对齐，无需用户在状态卡上再点一次按钮。
  // 删除走确认弹窗（与企业知识「删除空间」同款），不在这里直接执行。
  const [deleting, setDeleting] = useState<OwnerConnection | null>(null)
  const connections = data?.connections ?? []
  const employees = data?.employees ?? []
  const detail = connections.find(connection => connection.connectionId === detailId) ?? null
  const detailFlows = data?.integrationFlows ?? []
  const readiness = deriveOnboardingReadiness({
    connection: detail,
    flows: detailFlows,
  })

  const alignExpertSessions = (connection: OwnerConnection) => runOwnerOperation(async () => {
    const related = employees.filter(employee =>
      employee.connectionIds.includes(connection.connectionId) && employee.status === 'published')
    if (related.length === 0) throw new Error('请先关联并发布至少一个 AI 专家')
    for (const employee of related) {
      const session = await prepareEmployeeSession(api, employee)
      if (!session.workspaceId) throw new Error(`${employee.name} 的会话尚未就绪，请重试`)
    }
    await reloadOwnerProduct()
  })

  // 服务发布后关联专家仍绑定旧 harness 代际时，在管理连接页自动执行一次
  // employee/project + session/reconcile。该过程对用户透明，不进入状态卡。
  const autoAlignedRef = useRef('')
  useEffect(() => {
    if (!detail || !data?.runtimeGeneration || readiness.status !== 'ready') return
    const related = employees.filter(employee =>
      employee.connectionIds.includes(detail.connectionId) && employee.status === 'published')
    if (related.length === 0) return
    const key = `${detail.connectionId}:${data.runtimeGeneration}`
    if (autoAlignedRef.current === key) return
    autoAlignedRef.current = key
    void alignExpertSessions(detail)
  }, [detail?.connectionId, data?.runtimeGeneration, readiness.status])

  const generateSummary = useCallback(async (connection: OwnerConnection, force = false) => {
    const connectionId = connection.connectionId
    setSummaryBusy(current => current[connectionId] ? current : { ...current, [connectionId]: true })
    setSummaryErrors(current => {
      if (!current[connectionId]) return current
      const next = { ...current }
      delete next[connectionId]
      return next
    })
    try {
      await api.request<OwnerConnection>('connection/summary', { connectionId, force })
      await reloadOwnerProduct()
    } catch (cause) {
      setSummaryErrors(current => ({ ...current, [connectionId]: ownerErrorText(cause) }))
    } finally {
      setSummaryBusy(current => ({ ...current, [connectionId]: false }))
    }
  }, [api])

  // 存量连接在首次打开企业系统时补生成；失败只显示重试入口，不循环调用模型。
  useEffect(() => {
    if (!data) return
    for (const connection of data.connections) {
      const status = connection.aiSummary?.status ?? 'missing'
      if (status !== 'missing' && status !== 'pending') continue
      if (summaryRequestedRef.current.has(connection.connectionId)) continue
      summaryRequestedRef.current.add(connection.connectionId)
      void generateSummary(connection)
    }
  }, [data, generateSummary])

  const test = (connection: OwnerConnection) => {
    setTestingId(connection.connectionId)
    void runOwnerOperation(async () => {
      const result = await api.request<{
        status: string
        reason: string | null
        response?: { status?: string; rowCount?: number } | null
      }>('connection/test', {
        connectionId: connection.connectionId,
        idempotencyKey: crypto.randomUUID(),
      })
      const message = connectionTestMessage(result)
      setTestResults(current => ({ ...current, [connection.connectionId]: message }))
      setOwnerStatus(message)
    }).finally(() => setTestingId(current => current === connection.connectionId ? null : current))
  }

  const confirm = async (action: string, resourceId: string, resourceVersion: number,
    params: Record<string, unknown>): Promise<{ confirmationId: string; nonce: string }> => {
    const challenge = await api.request<{ confirmation: { confirmationId: string }; nonce: string }>(
      'confirmation/request', { action, resourceId, resourceVersion, params })
    await api.request('confirmation/approve', {
      confirmationId: challenge.confirmation.confirmationId,
      nonce: challenge.nonce,
    })
    return { confirmationId: challenge.confirmation.confirmationId, nonce: challenge.nonce }
  }

  const enable = (connection: OwnerConnection) => runOwnerOperation(async () => {
    const params = { connectionId: connection.connectionId, version: connection.version, enabled: true }
    const challenge = await confirm('connection.enable', connection.connectionId, connection.version, params)
    await api.request('connection/enable', {
      connectionId: connection.connectionId,
      resourceVersion: connection.version,
      confirmationId: challenge.confirmationId,
      nonce: challenge.nonce,
      idempotencyKey: crypto.randomUUID(),
    })
    setOwnerStatus(`连接 ${connection.connectionId} 已启用`)
  })

  const disable = (connection: OwnerConnection) => runOwnerOperation(async () => {
    await api.request('connection/disable', { connectionId: connection.connectionId })
    setOwnerStatus(`连接 ${connection.connectionId} 已停用；专家调用会全部拒绝，直到重新启用`)
  })

  const rotate = (connection: OwnerConnection) => runOwnerOperation(async () => {
    const secret = rotationSecret.trim()
    if (!secret) throw new Error('请先填写新密码')
    await api.request('connection/rotate', {
      connectionId: connection.connectionId,
      secret,
      idempotencyKey: crypto.randomUUID(),
    })
    setRotationSecret('')
    setRotationOpen(false)
    setOwnerStatus(`连接 ${connection.connectionId} 的密码已轮换`)
  })

  const remove = (connection: OwnerConnection, cascade: boolean) => runOwnerOperation(async () => {
    try {
      const result = await api.request<{ removed?: { flows?: number; mappings?: number; unboundEmployees?: number } }>('connection/delete', {
        connectionId: connection.connectionId,
        cascade,
      })
      setDetailId(current => current === connection.connectionId ? null : current)
      const removed = result?.removed
      const unbound = removed?.unboundEmployees ?? 0
      setOwnerStatus(`连接 ${connection.connectionId} 已删除${unbound > 0
        ? `（已解除 ${unbound} 个专家的连接绑定）`
        : ''}${removed
        ? `；清理接入流程 ${removed.flows ?? 0} 条、候选本体映射 ${removed.mappings ?? 0} 条`
        : ''}；可以重新接入。`)
    } catch (cause) {
      throw new Error(deleteConnectionMessage(connection.connectionId, cause))
    } finally {
      // 失败也关弹窗：错误由页面状态栏给出，否则提示会被遮罩挡住。
      setDeleting(null)
    }
  })

  const visibleConnections = connections.filter(c =>
    (connectionFilter === '全部连接' || (connectionFilter === '已启用' ? c.status === 'enabled' : c.status === 'disabled'))
    && [c.connectionId, c.type, ownerTypeLabels[c.type]].join(' ').toLowerCase().includes(connectionQuery.trim().toLowerCase()))
  return <section aria-label="企业系统" data-aurora-page="OwnerProductPanels" style={productStyle}>
    <div style={productViewStyle}>
    <div className="ai-banner">
      <Network /><Waves />
      <h1>企业系统</h1>
      <p>已启用 {connections.filter(c => c.status === 'enabled').length} 个连接，共 {connections.length} 个。连接统一通过 Boss Agent 对话框接入，凭据通过独立通道配置。</p>
      <div style={toolbarStyle}>
        <button style={primaryButtonStyle} disabled={busy}
          onClick={() => openOwnerConversation('guide:system')}><Icon n="plus" size={16} /> 让 Boss Agent 接入新系统</button>
      </div>
    </div>
    <div className="ai-filters ai-tools">
      <div className="ai-line">{['全部连接', '已启用', '已停用'].map(label =>
        <button key={label} aria-pressed={label === connectionFilter} onClick={() => setConnectionFilter(label)}>{label}</button>)}</div>
      <Filter hint="搜索连接名称或类型" value={connectionQuery} change={setConnectionQuery} />
    </div>
    {(status || error) && <p role="status" style={{ ...statusStyle, color: error ? 'var(--boss-agent-owner-shell-bad)' : undefined }}>
      {error || status}
    </p>}
    {connections.length === 0
      ? <div style={emptyStyle}><p>还没有企业系统。点击「让 Boss Agent 接入新系统」开始对话式配置。</p></div>
      : visibleConnections.length === 0 ? <div style={emptyStyle}>没有匹配的连接</div>
      : <div className="ai-connections">{visibleConnections.map((connection, index) => {
        const related = employees.filter(employee => employee.connectionIds.includes(connection.connectionId))
        const note = connection.status === 'enabled'
          ? '◇ 连接可用不等于已放权；专家仅能在当前数据范围内执行受控只读查询。'
          : connection.status === 'draft'
            ? '◇ 连接尚未启用，任何专家都不可查询；启用后仍需要 Owner 单独管理专家授权。'
            : '◇ 连接已停用；专家授权保留，但每次调用都不会放行，直到重新启用。'
        const summary = connection.aiSummary
        const summaryStatus = summary?.status ?? 'missing'
        const summaryLoading = summaryBusy[connection.connectionId] === true
          || summaryStatus === 'pending'
        const summaryError = summaryErrors[connection.connectionId]
        const summaryText = summary?.text ?? ''
        const summaryHint = summaryLoading
          ? '正在分析数据结构并生成业务说明…'
          : summaryError
            ? summaryError
            : summaryStatus === 'failed' && !summaryText
              ? connectionSummaryFailureText(summary?.errorCode)
              : summaryStatus === 'missing'
                ? '尚未生成 AI 业务说明。'
                : ''
        return <article key={connection.connectionId} data-connection-id={connection.connectionId}>
          <div className="ai-connection">
            <Tile n="building" tone={['azure','amethyst','jade'][index % 3] ?? 'azure'} />
            <div className="ai-source"><h2>{connection.connectionId}</h2><small>{ownerTypeLabels[connection.type]}</small></div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 9, flex: 'none' }}>
              <ConnectionToggle compact enabled={connection.status === 'enabled'} busy={busy}
                onToggle={() => connection.status === 'enabled' ? disable(connection) : enable(connection)} />
              <StatusBadge kind="connection" status={connection.status} />
            </div>
            <button className="ai-link" disabled={busy} onClick={() => setDetailId(connection.connectionId)}>管理连接 <Icon n="right" size={14} /></button>
          </div>
          <details><summary>数据说明、授权与更多操作</summary>
          <section aria-label={`${connection.connectionId} AI 数据说明`} style={connectionSummaryBoxStyle}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
              <strong style={{ fontSize: 10, color: 'var(--boss-agent-owner-shell-accent)', letterSpacing: '.02em' }}>
                AI 数据说明
              </strong>
              {summaryStatus === 'ready' && summary?.tableCount !== null && summary?.tableCount !== undefined
                ? <span style={{ fontSize: 9, color: 'var(--boss-agent-owner-shell-muted)' }}>
                    依据 {summary.tableCount} 张表的结构生成
                  </span>
                : null}
            </div>
            {summaryText && <p style={connectionSummaryTextStyle} title={summaryText}>
              {ownerSummaryDisplayText(summaryText)}
            </p>}
            {summaryHint && <p role="status" style={{
              ...connectionSummaryTextStyle,
              color: summaryError || (summaryStatus === 'failed' && !summaryText)
                ? 'var(--boss-agent-owner-shell-bad)'
                : 'var(--boss-agent-owner-shell-muted)',
            }}>{summaryHint}</p>}
            <div>
              <button type="button" disabled={summaryLoading}
                aria-label={`${summaryText ? '重新生成' : summaryStatus === 'failed' ? '重试生成' : '生成'} ${connection.connectionId} 的 AI 数据说明`}
                onClick={() => void generateSummary(connection, true)}
                style={{
                  ...buttonStyle,
                  minHeight: 26,
                  padding: '0 9px',
                  fontSize: 10,
                  color: 'var(--boss-agent-owner-shell-accent)',
                  opacity: summaryLoading ? 0.6 : 1,
                }}>
                {summaryLoading ? '正在总结…' : summaryText ? '重新总结' : summaryStatus === 'failed' ? '重试生成' : '生成说明'}
              </button>
            </div>
          </section>
          <dl style={boxedDetailsStyle}>
            <dt style={detailLabelStyle}>数据源类型</dt><dd style={detailValueStyle}>{ownerTypeLabels[connection.type]}</dd>
            <dt style={detailLabelStyle}>最近测试</dt><dd role="status" style={detailValueStyle}>{testingId === connection.connectionId
              ? '正在测试…'
              : testResults[connection.connectionId] ?? '本次会话尚未测试'}</dd>
            <dt style={detailLabelStyle}>授权专家</dt><dd style={detailValueStyle}>{related.length
              ? <span style={{ display: 'inline-flex', flexWrap: 'wrap', gap: 6 }}>{related.map(employee =>
                <span key={employee.employeeId} style={{
                  display: 'inline-flex', alignItems: 'center', gap: 5,
                  border: '1px solid #cfe2db', background: '#f0f7f4', color: 'var(--boss-agent-owner-shell-accent)',
                  borderRadius: 10, padding: '3px 7px', fontSize: 9, fontWeight: 600,
                }}>{employee.name}</span>)}</span>
              : '暂无'}</dd>
          </dl>
          <p style={{ display: 'flex', gap: 6, alignItems: 'flex-start', color: 'var(--boss-agent-owner-shell-muted)',
            fontSize: 10, lineHeight: 1.45, padding: '8px 9px', borderRadius: 9, background: '#f7f8f5', margin: 0 }}>{note}</p>
          <div style={{ display: 'flex', gap: 8, marginTop: 'auto' }}>
            {/* 与企业知识的「删除空间」同一套动作按钮：等宽、次要底、危险色文字；
                点击打开同款确认弹窗，不在卡片上就地删除。 */}
            <button type="button" disabled={busy}
              aria-label={`删除连接 ${connection.connectionId}`}
              title="删除这条连接，重新接入"
              onClick={() => setDeleting(connection)}
              style={{
                ...buttonStyle, flex: 1, minHeight: 36, fontSize: 11,
                color: 'var(--boss-agent-owner-shell-bad)',
              }}>删除连接</button>
          </div>
          </details>
        </article>
      })}</div>}
    {detail && <div role="dialog" aria-modal="true" aria-label={`${detail.connectionId} 管理连接`}
      style={{ position: 'fixed', inset: 0, background: '#20284538', zIndex: 40,
        display: 'grid', placeItems: 'center', padding: 'min(3vw, 20px)', gridTemplateColumns: 'minmax(0,1fr)' }}>
      <section style={{ width: 'min(620px, 93vw)', maxHeight: '90vh', overflow: 'auto',
        background: 'var(--boss-agent-owner-shell-surface)', borderRadius: 16, boxShadow: 'var(--boss-agent-owner-shell-shadow)' }}>
        <header style={{ padding: '18px 20px', borderBottom: '1px solid var(--boss-agent-owner-shell-border)',
          display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 16 }}>
          <div>
            <p style={eyebrowStyle}>Enterprise system / Connection management</p>
            <h2 style={{ margin: 0, fontSize: 18, color: 'var(--boss-agent-owner-shell-ink)' }}>管理连接 · {detail.connectionId}</h2>
            <p style={{ margin: '5px 0 0', color: 'var(--boss-agent-owner-shell-muted)', fontSize: 11 }}>
              查看连接信息、测试连通、启动/关闭连接；凭据永远走独立秘密通道，不进对话。
            </p>
          </div>
          <button style={buttonStyle} aria-label="关闭管理连接"
            onClick={() => { setDetailId(null); setRotationOpen(false) }}>✕</button>
        </header>
        <div style={{ padding: '18px 20px', display: 'grid', gap: 14 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, border: '1px solid var(--boss-agent-owner-shell-border)',
            borderRadius: 10, padding: 10, background: 'var(--boss-agent-owner-shell-subtle, #f7f8f5)' }}>
            <span aria-hidden="true" style={{ width: 38, height: 38, borderRadius: 11, flex: 'none',
              background: '#e8f1ee', color: 'var(--boss-agent-owner-shell-accent)', display: 'grid',
              placeItems: 'center', fontWeight: 600, fontSize: 15 }}>▦</span>
            <div style={{ minWidth: 0, flex: 1 }}>
              <strong style={{ fontSize: 13, color: 'var(--boss-agent-owner-shell-ink)' }}>{detail.connectionId}</strong>
              <p style={{ margin: 0, color: 'var(--boss-agent-owner-shell-muted)', fontSize: 10 }}>{ownerTypeLabels[detail.type]}</p>
            </div>
            <StatusBadge kind="connection" status={detail.status} />
          </div>
          <ConnectionDetails connection={detail} />
          <OnboardingReadinessSection readiness={readiness} />
          <div style={{ display: 'grid', gap: 8 }}>
            <h3 style={{ margin: 0, fontSize: 14, color: 'var(--boss-agent-owner-shell-ink)' }}>连通性</h3>
            <div style={toolbarStyle}>
              <button style={primaryButtonStyle} disabled={busy || testingId === detail.connectionId}
                onClick={() => { test(detail) }}>
                {testingId === detail.connectionId ? '测试中…' : '测试连通'}
              </button>
              {detail.status === 'enabled'
                ? <button style={buttonStyle} disabled={busy} onClick={() => { void disable(detail) }}>关闭连接</button>
                : <button style={primaryButtonStyle} disabled={busy} onClick={() => { void enable(detail) }}>启动连接</button>}
            </div>
            <p role="status" data-test-connection-result={detail.connectionId}
              style={{ ...cardDescriptionStyle, color: testResults[detail.connectionId]?.startsWith('连接正常')
                ? 'var(--boss-agent-owner-shell-accent)' : undefined }}>
              {testingId === detail.connectionId
                ? '正在检查连接与只读访问通道…'
                : testResults[detail.connectionId] ?? '尚未测试；测试不会改动连接或权限。'}
            </p>
            {detail.status !== 'enabled' && <p style={warningStyle}>未启用的连接，AI 专家一个查询都跑不了；启动即代表你批准专家读取该系统。</p>}
          </div>
          <div style={{ display: 'grid', gap: 8 }}>
            <h3 style={{ margin: 0, fontSize: 14, color: 'var(--boss-agent-owner-shell-ink)' }}>凭据管理</h3>
            {!rotationOpen
              ? <div style={toolbarStyle}>
                  <button style={buttonStyle} disabled={busy || detail.type !== 'http'}
                    title={detail.type !== 'http' ? '当前数据源类型不支持更换密码；数据库密码在建立连接时配置' : undefined}
                    onClick={() => setRotationOpen(true)}>更换密码</button>
                  <span style={cardDescriptionStyle}>密码只走独立秘密通道，不进对话、不进配置。</span>
                </div>
              : <form onSubmit={(event) => { event.preventDefault(); void rotate(detail) }} style={toolbarStyle}>
                  <input type="password" value={rotationSecret} autoComplete="new-password"
                    placeholder="输入新密码" disabled={busy}
                    onChange={event => setRotationSecret(event.target.value)}
                    style={{ ...buttonStyle, minHeight: 34, width: 220 }} />
                  <button type="submit" style={primaryButtonStyle} disabled={busy || !rotationSecret.trim()}>确认更换</button>
                  <button type="button" style={buttonStyle} disabled={busy}
                    onClick={() => { setRotationOpen(false); setRotationSecret('') }}>取消</button>
                </form>}
          </div>
          <div style={{ display: 'grid', gap: 8 }}>
            <h3 style={{ margin: 0, fontSize: 14, color: 'var(--boss-agent-owner-shell-ink)' }}>关联专家</h3>
            <p style={cardDescriptionStyle}>{employees.filter(employee => employee.connectionIds.includes(detail.connectionId))
              .map(employee => employee.name).join('、') || '暂无；可在「AI 专家」的角色管理里勾选本连接'}</p>
          </div>
        </div>
      </section>
    </div>}
    {deleting !== null && (() => {
      // 级联提示：仍绑定在这条连接上的已发布专家，删除时会自动解除绑定。
      const boundEmployees = employees.filter(employee =>
        employee.status === 'published' && employee.connectionIds.includes(deleting.connectionId))
      return <div style={modalMaskStyle} role="alertdialog" aria-modal
        aria-label={`删除连接确认：${deleting.connectionId}`}
        onClick={event => { if (event.target === event.currentTarget) setDeleting(null) }}>
        <div style={{ ...modalCardStyle, width: 'min(460px, 94vw)' }}>
          <div style={modalHeadStyle}>
            <div>
              <p style={eyebrowStyle}>Boss Agent / Systems</p>
              <h3 style={modalHeadTitleStyle}>删除连接「{deleting.connectionId}」</h3>
            </div>
            <button type="button" style={modalCloseStyle} aria-label="关闭删除确认"
              onClick={() => setDeleting(null)}>✕</button>
          </div>
          <div style={{ display: 'grid', gap: 10 }}>
            <p style={{ ...warnNoteStyle, margin: 0 }}>
              <strong>⚠ 确定要删除这条连接吗？</strong>
            </p>
            {boundEmployees.length > 0 && <p style={{ margin: 0, fontSize: 12, color: 'var(--boss-agent-owner-shell-bad)' }}>
              <strong>{boundEmployees.map(employee => employee.name).join('、')}</strong>
              {' '}仍绑定这条连接。删除后这些专家将无法再查询该系统，连接绑定会自动解除；
              之后可以在专家角色管理里重新关联其他系统。
            </p>}
            <p style={{ margin: 0, fontSize: 12, color: 'var(--boss-agent-owner-shell-ink)' }}>
              删除后：这条连接的<strong>草案、候选本体映射、接入流程与授权策略会一并清除且不可恢复</strong>，
              凭据同时撤销；之后可以用同名或新名字重新接入。
              已发布过本体、或仍被其它连接引用的连接会被拦下。删除操作会记入审计日志。
            </p>
          </div>
          <div style={modalFootStyle}>
            <button type="button" style={buttonStyle} disabled={busy}
              onClick={() => setDeleting(null)}>取消</button>
            <button type="button" style={{ ...primaryButtonStyle, background: 'var(--boss-agent-owner-shell-bad)' }}
              disabled={busy} onClick={() => { void remove(deleting, boundEmployees.length > 0) }}>
              {busy ? '删除中…' : boundEmployees.length > 0 ? '确认删除并解绑专家' : '确认删除'}
            </button>
          </div>
        </div>
      </div>
    })()}
    </div>
  </section>
}

/** 接入完成度：所有事实都来自本页已加载的连接/流程/专家状态或刚完成的会话对齐。 */
function OnboardingReadinessSection({ readiness }: {
  readiness: OwnerOnboardingReadiness
}) {
  const tone = readiness.status === 'ready'
    ? { color: 'var(--boss-agent-owner-shell-good)', background: '#eaf5ef', borderColor: '#cfe7d9' }
    : { color: 'var(--boss-agent-owner-shell-muted)', background: '#f7f8f5', borderColor: 'var(--boss-agent-owner-shell-border)' }
  return <section aria-label="服务更新状态" style={{
    display: 'grid', gap: 10, padding: 12, borderRadius: 11, border: '1px solid var(--boss-agent-owner-shell-border)',
  }}>
    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap' }}>
      <h3 style={{ margin: 0, fontSize: 14, color: 'var(--boss-agent-owner-shell-ink)' }}>服务更新状态</h3>
      <span data-onboarding-status={readiness.status} style={{ ...badgeStyle, ...tone }}>{readiness.badge}</span>
    </div>
    <p style={{ margin: 0, fontSize: 12, fontWeight: 600, color: 'var(--boss-agent-owner-shell-ink2)' }}>{readiness.headline}</p>
    <ul style={{ listStyle: 'none', display: 'grid', gap: 5, margin: 0, padding: 0 }}>
      {readiness.steps.map(step => <li key={step.id} style={{ display: 'grid', gridTemplateColumns: '18px minmax(0, 1fr)', gap: 7, fontSize: 11, lineHeight: '16px' }}>
        <span aria-hidden="true" style={{ color: step.done ? 'var(--boss-agent-owner-shell-good)' : 'var(--boss-agent-owner-shell-muted)', fontWeight: 600 }}>
          {step.done ? '✓' : '○'}
        </span>
        <span style={{ color: step.done ? 'var(--boss-agent-owner-shell-ink2)' : 'var(--boss-agent-owner-shell-muted)' }}>
          {step.label}<span style={{ color: 'var(--boss-agent-owner-shell-muted)' }}> · {step.hint}</span>
        </span>
      </li>)}
    </ul>
    <p style={{ ...warnNoteStyle, margin: 0 }}>{readiness.note}</p>
  </section>
}

/** Mockup decision-card（§view-approvals）：标题 = 动词+「资源」，黄底徽标，
 * 提交者行，白底 diff 盒（变更 / 权限影响），底部 拒绝 + 查看并批准。 */
function DraftCard({
  draft, connections, employees, busy, decide, selectPanel,
}: {
  draft: OwnerButlerDraft
  connections: readonly OwnerConnection[]
  employees: readonly OwnerEmployee[]
  busy: boolean
  decide: (draftId: string, approved: boolean) => void
  selectPanel: OwnerProductInjected['selectPanel']
}) {
  const data = { connections, employees }
  const target = draft.kind === 'employee.publish' || draft.kind === 'employee.connection.bind' ? 'owner-experts' : 'owner-systems'
  const [open, setOpen] = useState(false)
  const rows: readonly (readonly [string, string])[] = [
    ['动作', draft.kind],
    ['资源', `${ownerDraftResourceLabel(draft)} · v${draft.resourceVersion}`],
    ['变更', ownerDraftChange(draft, data)],
    ['权限影响', ownerDraftPermission(draft, data)],
    ['执行方式', '批准后由服务端一次执行；结果可在对应管理页核对'],
    ['审批状态', ownerStatusLabels.draft[draft.status]],
  ]
  return <article data-draft-id={draft.draftId} style={decisionCardStyle}>
    <div style={{ display: 'flex', justifyContent: 'space-between', gap: 10, alignItems: 'flex-start' }}>
      <h3 style={draftTitleStyle}>{ownerDraftDecisionTitle(draft, data)}</h3>
      {draft.status === 'draft' && <span style={{ ...badgeStyle, ...badgeToneStyle.draft }}>待我决策</span>}
    </div>
    <p style={{ margin: 0, color: 'var(--boss-agent-owner-shell-ink2)', fontSize: 11 }}>
      {ownerDraftSubmittedLine(draft)}
    </p>
    <div style={decisionDiffStyle}>
      <div><span style={{ color: 'var(--boss-agent-owner-shell-muted)' }}>变更：</span>{ownerDraftChange(draft, data)}</div>
      <div><span style={{ color: 'var(--boss-agent-owner-shell-muted)' }}>权限影响：</span>{ownerDraftPermission(draft, data)}</div>
    </div>
    {draft.status === 'draft' && <div style={toolbarStyle}>
      <button style={buttonStyle} disabled={busy} onClick={() => decide(draft.draftId, false)}>拒绝</button>
      <button style={primaryButtonStyle} disabled={busy} onClick={() => setOpen(true)}>查看并批准</button>
    </div>}
    {open && <div role="dialog" aria-modal="true" aria-label={`${ownerDraftDecisionTitle(draft, data)} 变更详情`} style={overlayStyle}>
      <aside style={{ ...cardStyle, maxWidth: 480, width: '92vw', display: 'grid', gap: 14, padding: 18 }}>
        <header style={cardHeaderStyle}>
          <div>
            <p style={eyebrowStyle}>Owner 明确确认</p>
            <h2 style={cardTitleStyle}>查看变更</h2>
            <p style={cardDescriptionStyle}>确认前请核对资源、版本与权限影响</p>
          </div>
          <button style={buttonStyle} onClick={() => setOpen(false)} aria-label="关闭">✕</button>
        </header>
        <dl style={detailsStyle}>{rows.map(([label, value]) => <div key={label} style={{ display: 'contents' }}>
          <dt style={{ ...detailLabelStyle, fontSize: 11 }}>{label}</dt>
          <dd style={{ ...detailValueStyle, fontSize: 12 }}>{value}</dd>
        </div>)}</dl>
        <div style={toolbarStyle}>
          <button style={buttonStyle} disabled={busy} onClick={() => { setOpen(false); decide(draft.draftId, false) }}>取消</button>
          <button style={primaryButtonStyle} disabled={busy}
            onClick={() => { setOpen(false); decide(draft.draftId, true) }}>批准并执行</button>
          <button style={buttonStyle} disabled={busy} onClick={() => { setOpen(false); selectPanel(target) }}>查看对应管理页</button>
        </div>
      </aside>
    </div>}
  </article>
}

/** Frame-wide approval overlay: 右下角浮层按钮已删除（与「待我决策」页面
 * 重复，Owner 决策统一走左侧一级页面）；shell.overlay 仍需要这个 Slot 挂
 * 顶栏状态，所以组件保留但不再渲染任何浮层。 */
export function OwnerApprovalOverlay(): null {
  return null
}

/** Shared decision path: butler/draft/decide only, then reread real state. */
function makeDecide(
  api: OwnerProductInjected['api'],
  setLastResult: (message: string) => void,
): (draftId: string, approved: boolean) => void {
  return (draftId, approved) => {
    void runOwnerOperation(async () => {
      await api.request('butler/draft/decide', { draftId, approved })
      const next = await api.request<{ drafts: readonly OwnerButlerDraft[] }>('butler/state')
      const nextDraft = next.drafts.find(draft => draft.draftId === draftId)
      const message = nextDraft
        ? `${approved ? '批准' : '拒绝'}结果：${ownerStatusLabels.draft[nextDraft.status]}`
        : '审批结果：已提交，请刷新核对'
      setLastResult(message)
      setOwnerStatus(message)
    })
  }
}

/** 审批中心 (mockup #view-approvals) as a main panel: view-head + a
 * decision-grid of yellow-left-border decision cards. Same decision RPC as the
 * overlay — butler/draft/decide, then reread real state. */
export function OwnerApprovalsPanel({ api, selectPanel }: OwnerProductPageProps) {
  const { data, busy, status, error } = useOwnerProduct()
  const [lastResult, setLastResult] = useState('')
  const drafts = data?.butler.drafts ?? []
  const pending = drafts.filter(draft => draft.status === 'draft')
  const decided = drafts.filter(draft => draft.status !== 'draft')
  const decide = makeDecide(api, setLastResult)

  return <section aria-label="审批中心" data-aurora-page="OwnerProductPanels" style={productStyle}>
    <div style={productViewStyle}>
    <header style={headerStyle}>
      <div>
        <p style={eyebrowStyle}>Boss Agent / Decisions</p>
        <h1 style={titleStyle}>待我决策</h1>
        <p style={introStyle}>AI 可以提出建议；配置、权限与发布动作只能由 Owner 明确批准。只有 Owner 能批准；创建草案不等于执行成功。</p>
      </div>
      <div style={toolbarStyle}>
        <span style={{ border: '1px dashed #c5cbc5', borderRadius: 10, padding: '6px 10px',
          color: 'var(--boss-agent-owner-shell-muted)', fontSize: 11, background: 'rgba(255,255,255,.5)', whiteSpace: 'nowrap' }}>
          每张决策卡必须由你明确批准
        </span>
        <button style={buttonStyle} onClick={() => { setOwnerSurfaceState('butler'); selectPanel(null) }}>返回 Boss Agent</button>
      </div>
    </header>
    {(status || error || lastResult) && <p role="status" style={{ ...statusStyle, color: error ? 'var(--boss-agent-owner-shell-bad)' : undefined }}>
      {error || status || lastResult}
    </p>}
    <div style={sectionHeadStyle}>
      <h2 style={sectionTitleStyle}>待我决策（{pending.length}）</h2>
      <span style={{ fontSize: 11, color: 'var(--boss-agent-owner-shell-muted)' }}>批准后才执行 · 拒绝只结束草案</span>
    </div>
    {pending.length === 0
      ? <div style={emptyStyle}><p>当前没有待确认事项。AI 产生的配置草案会出现在这里，由你明确批准后才会执行。</p></div>
      : <div className="ai-decisions" style={decisionGridStyle}>{pending.map(draft => <DraftCard key={draft.draftId} draft={draft}
        connections={data?.connections ?? []} employees={data?.employees ?? []}
        busy={busy} decide={decide} selectPanel={selectPanel} />)}</div>}
    {decided.length > 0 && <div style={sectionHeadStyle}>
      <h2 style={sectionTitleStyle}>最近已处理</h2>
      <span style={{ fontSize: 11, color: 'var(--boss-agent-owner-shell-muted)' }}>批准与拒绝的配置草案</span>
    </div>}
    {decided.slice(-5).reverse().map(draft => <div className="ai-decided" key={draft.draftId} style={{ ...draftCardStyle, opacity: 0.82 }}>
      <strong style={draftTitleStyle}>{ownerDraftLabels[draft.kind]}</strong>
      <div style={{ fontSize: 12, color: 'var(--boss-agent-owner-shell-ink2)' }}>
        涉及资源：{ownerDraftResourceLabel(draft)} · {ownerStatusLabels.draft[draft.status]}
      </div>
    </div>)}
    <p style={{ ...warningStyle, marginTop: 14 }}>完整的运行记录入口还在建设中；当前以会话内记录为准。</p>
    </div>
  </section>
}

/** Product navigation in the native sidebar footer, with a non-dialog trigger. */
export function OwnerProductNav({ wide, selectPanel }: OwnerNavProps) {
  const { data } = useOwnerProduct()
  const pending = data?.butler.drafts.filter(draft => draft.status === 'draft').length ?? 0
  const activeDelegations = data?.butler.delegations.length ?? 0
  const activeTasks = data?.butler.tasks.filter(task =>
    task.status !== 'done' && task.status !== 'failed' && task.status !== 'cancelled').length ?? 0
  // The default surface is Boss Agent (butler), reached by logging in and by
  // the "返回 Boss Agent" button on the product pages. The sidebar nav therefore
  // only needs the two secondary product surfaces; a dedicated butler button
  // would duplicate the default landing and the employee/system panels.
  const entries = [
    { key: 'owner-experts' as string | null, label: 'AI 员工', glyph: '☷' },
    { key: 'owner-systems' as string | null, label: '企业系统', glyph: '◇' },
  ] as const
  const navigate = (key: string | null): void => {
    // 一级页面保持 Boss 绿（同企业系统面板的 navigate）。
    setOwnerSurfaceState('butler')
    selectPanel(key)
  }

  return <nav aria-label="Boss Agent 产品导航" style={{ width: '100%', display: 'grid', gap: 10, pointerEvents: 'auto' }}>
    <div style={{ display: 'grid', gap: 2, padding: '0 4px' }}>
      {entries.map(entry => <button key={entry.label} type="button"
        style={buttonStyle} onClick={() => navigate(entry.key)}>
        <span aria-hidden="true">{entry.glyph}</span>{wide ? <span>{entry.label}</span> : null}
      </button>)}
    </div>
    {wide && <div style={{ padding: '0 8px', display: 'grid', gap: 4, fontSize: 12, color: 'var(--boss-agent-owner-shell-muted)' }}>
      <span>待确认：{pending} 项 · 员工委派：{activeDelegations} 项 · 进行中任务：{activeTasks} 项</span>
      <span>任务状态：{data?.butler.mode === 'draft-only' ? '配置变更均待批准' : '加载中'}</span>
    </div>}
  </nav>
}

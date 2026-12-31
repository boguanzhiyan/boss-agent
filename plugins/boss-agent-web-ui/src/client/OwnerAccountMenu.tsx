import { Icon } from './Aurora.js'
import { useCallback, useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import { OwnerModelsPane } from './OwnerModelsPanel.js'
import { OwnerPresetsPanel } from './OwnerPresetsPanel.js'
import { OwnerUsersDialog } from './OwnerUsersPanel.js'
import { getCanManageUsers, subscribeCanManageUsers } from './owner-user-management.js'

/** Account and admin controls share one settings surface. */
interface OwnerProfile {
  tenantId: string
  userId: string
  displayName: string
}

const chipStyle: CSSProperties = {
  width: '100%',
  border: 0,
  borderRadius: 10,
  background: '#fff',
  color: '#101426',
  display: 'flex',
  alignItems: 'center',
  gap: 9,
  padding: '7px 10px',
  cursor: 'pointer',
  fontFamily: 'inherit',
  textAlign: 'left',
  flex: 'none',
}

const chipNameStyle: CSSProperties = {
  flex: 1,
  minWidth: 0,
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  whiteSpace: 'nowrap',
  fontSize: 12,
  fontWeight: 600,
}

const avatarStyle: CSSProperties = {
  width: 26,
  height: 26,
  flex: 'none',
  borderRadius: 9,
  background: 'var(--boss-agent-owner-shell-accent)',
  color: '#fff',
  fontSize: 12,
  fontWeight: 600,
  display: 'grid',
  placeItems: 'center',
}

const gearIcon = <svg viewBox="0 0 24 24" width={15} height={15} fill="none" stroke="currentColor" strokeWidth={1.5} aria-hidden="true">
  <circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51a1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82v0a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/>
</svg>

const logoutIcon = <svg viewBox="0 0 24 24" width={15} height={15} fill="none" stroke="currentColor" strokeWidth={1.5} aria-hidden="true">
  <path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><path d="M16 17l5-5-5-5M21 12H9"/>
</svg>

const paneStyle: CSSProperties = { padding: '16px 20px 20px', display: 'grid', gap: 12 }

const fieldStyle: CSSProperties = { display: 'flex', flexDirection: 'column', gap: 5 }

const labelStyle: CSSProperties = { fontSize: 11, fontWeight: 600, color: 'var(--boss-agent-owner-shell-ink2)' }

const inputStyle: CSSProperties = {
  minHeight: 38,
  border: '1px solid var(--boss-agent-owner-shell-border)',
  borderRadius: 8,
  padding: '8px 10px',
  font: 'inherit',
  fontSize: 12,
  color: 'var(--boss-agent-owner-shell-ink)',
  background: '#fff',
  boxSizing: 'border-box',
}

const fieldHintStyle: CSSProperties = { color: 'var(--boss-agent-owner-shell-muted)', fontSize: 10 }

const primaryBtnStyle: CSSProperties = {
  minHeight: 38,
  border: 0,
  borderRadius: 9,
  background: 'var(--boss-agent-owner-shell-accent)',
  color: '#fff',
  fontSize: 12,
  fontWeight: 600,
  cursor: 'pointer',
  fontFamily: 'inherit',
}

const saveNoteStyle: CSSProperties = {
  margin: 0,
  fontSize: 11,
  borderRadius: 9,
  padding: '8px 10px',
  lineHeight: 1.5,
}

/** 分类设置中心：账户（用户名 + 密码）、大模型与 Agent 预设三页。
 * 大模型/预设两页是原生 harness 配置功能的 Boss Agent 皮（OwnerModelsPane/
 * OwnerPresetsPanel）；账户两项走真实 RPC。 */
export function OwnerSettingsPage({ api, onClose, onRenamed, profile, canManageUsers, logout, initialTab }: {
  initialTab: 'account' | 'models'
  profile: OwnerProfile | null
  canManageUsers: boolean
  logout: () => Promise<void>
  api: { request<T>(method: string, args?: Record<string, unknown>): Promise<T> }
  onClose: () => void
  onRenamed: (profile: OwnerProfile) => void
}): ReactNode {
  const [tab, setTab] = useState<'account' | 'models' | 'presets'>(initialTab)
  const [usersOpen, setUsersOpen] = useState(false)
  const [displayName, setDisplayName] = useState('')
  const [currentPassword, setCurrentPassword] = useState('')
  const [nextPassword, setNextPassword] = useState('')
  const [confirmPassword, setConfirmPassword] = useState('')
  const [note, setNote] = useState<{ tone: 'ok' | 'bad'; text: string } | null>(null)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    api.request<OwnerProfile>('profile/me')
      .then(profile => setDisplayName(profile.displayName))
      .catch(() => {})
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape' && !document.querySelector('[aria-label=用户管理]')) onClose()
    }
    document.addEventListener('keydown', onKey)
    return () => { document.removeEventListener('keydown', onKey) }
  }, [api, onClose])

  const save = async (): Promise<void> => {
    setNote(null)
    const nameChanged = displayName.trim() !== '' // prefilled from profile/me
    const passwordFilled = currentPassword !== '' || nextPassword !== '' || confirmPassword !== ''
    if (!nameChanged && !passwordFilled) {
      setNote({ tone: 'bad', text: '先填写要修改的内容：用户名或密码，任意一项都可以。' })
      return
    }
    setBusy(true)
    try {
      if (nameChanged) {
        const profile = await api.request<OwnerProfile>('profile/rename', { displayName: displayName.trim() })
        onRenamed(profile)
      }
      if (passwordFilled) {
        if (currentPassword === '') throw new Error('请输入当前密码，确认是本人在操作。')
        if (nextPassword.length < 12) throw new Error('新密码至少 12 位，建议混合字母、数字和符号，更好记也更安全。')
        if (nextPassword !== confirmPassword) throw new Error('两次输入的新密码不一样，请再检查一下。')
        await api.request('password/change', { currentPassword, nextPassword })
      }
      setCurrentPassword('')
      setNextPassword('')
      setConfirmPassword('')
      const parts: string[] = []
      if (nameChanged) parts.push('用户名已更新')
      if (passwordFilled) parts.push('密码已保存，下次登录请用新密码（其他已登录的设备会自动退出）')
      setNote({ tone: 'ok', text: parts.join('；') })
    } catch (error) {
      const message = error instanceof Error ? error.message : ''
      const friendly = new Map<string, string>([
        ['password-too-weak', '新密码至少 12 位，建议混合字母、数字和符号，更好记也更安全。'],
        ['password-reuse-denied', '新密码不能和当前密码一样，换一个更安全的吧。'],
        ['password-invalid', '当前密码不对，请再输入一次。'],
        ['display-name-invalid', '用户名请填 1–64 个字符。'],
        ['owner-lockout', '尝试次数太多，账户暂时锁定；稍等几分钟再试。'],
      ])
      setNote({ tone: 'bad', text: friendly.get(message) ?? `没有保存成功（${message || '网络异常'}）；请检查后重试。` })
    } finally {
      setBusy(false)
    }
  }

  const users = usersOpen && canManageUsers
  return <section className="ai-settings" aria-label="设置">
    <div className="ai-settings-inner">
      <button type="button" className="ai-link" aria-label="关闭设置" onClick={onClose}><Icon n="back" /> 返回</button>
      <h1>设置</h1>
      <div className="ai-hub">
        <nav aria-label="设置分类">
          <small>个人设置</small>
          <button aria-pressed={!users && tab === 'account'} onClick={() => { setUsersOpen(false); setTab('account') }}><Icon n="edit" />账户</button>
          {canManageUsers && <><small>访问管理</small>
            <button aria-pressed={users} onClick={() => setUsersOpen(true)}><Icon n="people" />用户管理</button></>}
          <small>{gearIcon}设置模型与预设</small>
          <button aria-pressed={!users && tab === 'models'} onClick={() => { setUsersOpen(false); setTab('models') }}><Icon n="spark" />大模型</button>
          <button aria-pressed={!users && tab === 'presets'} onClick={() => { setUsersOpen(false); setTab('presets') }}><Icon n="layers" />Agent 预设</button>
          <small>登录管理</small>
          <button className="ai-logout" onClick={() => { void logout() }}>{logoutIcon}登出</button>
        </nav>
        <div className="ai-pane">
        {users ? <OwnerUsersDialog api={api} onClose={() => setUsersOpen(false)} /> : <>
      {tab === 'account' && <div style={paneStyle}>
        <div className="ai-identity"><span>{profile?.displayName.slice(0, 1)}</span><div><h2>{profile?.displayName}</h2>
          <small>{profile?.userId} · 租户 {profile?.tenantId}</small></div></div>
        {note !== null && <p role="status" style={{
          ...saveNoteStyle,
          background: note.tone === 'ok' ? '#eaf5ef' : '#fdf0ef',
          border: `1px solid ${note.tone === 'ok' ? '#cfe7d9' : '#eecfc9'}`,
          color: note.tone === 'ok' ? 'var(--boss-agent-owner-shell-good)' : 'var(--boss-agent-owner-shell-bad)',
        }}>{note.text}</p>}
        <label style={fieldStyle}>
          <span style={labelStyle}>用户名</span>
          <input style={inputStyle} value={displayName} maxLength={64}
            onChange={event => setDisplayName(event.target.value)} />
          <span style={fieldHintStyle}>主用户端的显示名称；登录账号不变。</span>
        </label>
        <label style={fieldStyle}>
          <span style={labelStyle}>当前密码</span>
          <input style={inputStyle} type="password" autoComplete="current-password"
            value={currentPassword} onChange={event => setCurrentPassword(event.target.value)} />
        </label>
        <label style={fieldStyle}>
          <span style={labelStyle}>新密码</span>
          <input style={inputStyle} type="password" autoComplete="new-password"
            value={nextPassword} onChange={event => setNextPassword(event.target.value)} />
          <span style={fieldHintStyle}>至少 12 位</span>
        </label>
        <label style={fieldStyle}>
          <span style={labelStyle}>确认新密码</span>
          <input style={inputStyle} type="password" autoComplete="new-password"
            value={confirmPassword} onChange={event => setConfirmPassword(event.target.value)} />
        </label>
        <button type="button" className="ai-save" style={primaryBtnStyle} disabled={busy} onClick={() => { void save() }}>
          {busy ? '保存中…' : '保存修改'}
        </button>
      </div>}
      {/* 大模型与 Agent 预设：原生 harness 配置功能切入（方案 v1，2026-12-02 批复）。
          数据与写入语义走原生 RPC（settings/credentials/llm/agentPresets），
          界面保持 Boss Agent 皮；假模型开关页（本地 state 不落库）已移除。 */}
      {tab === 'models' && (canManageUsers ? <OwnerModelsPane /> : <p>请联系管理员配置模型服务。</p>)}
      {tab === 'presets' && <OwnerPresetsPanel />}
        </>}
        </div>
      </div>
    </div>
  </section>
}

export function OwnerRailUser({ api, openSignal, collapsed = false }: {
  api: { request<T>(method: string, args?: Record<string, unknown>): Promise<T> }
  /** 单调递增信号：外部「打开原有管理表单」入口每触发一次 +1，打开本弹窗。 */
  openSignal?: number
  /** 折叠 rail 只有 56px：弹层改为相对视口定位，避免被原生 sidebar 的 overflow 裁掉。 */
  collapsed?: boolean
}): ReactNode {
  const [profile, setProfile] = useState<OwnerProfile | null>(null)
  const close = useCallback(() => setModalOpen(false), [])
  const [initialTab, setInitialTab] = useState<'account' | 'models'>('account')
  const [modalOpen, setModalOpen] = useState(false)
  const [canManageUsers, setCanManageUsers] = useState(getCanManageUsers)
  const rootRef = useRef<HTMLDivElement>(null)
  const lastOpenSignal = useRef(openSignal ?? 0)

  useEffect(() => {
    if (openSignal === undefined || openSignal === lastOpenSignal.current) return
    lastOpenSignal.current = openSignal
    setInitialTab('models')
    setModalOpen(true)
  }, [openSignal])

  useEffect(() => {
    setCanManageUsers(getCanManageUsers())
    return subscribeCanManageUsers(setCanManageUsers)
  }, [])

  useEffect(() => {
    api.request<OwnerProfile>('profile/me')
      .then(setProfile)
      .catch(() => {})
  }, [api])

  useEffect(() => {
    if (!modalOpen) return
    const leave = (event: MouseEvent): void => {
      if (event.target instanceof Element && event.target.closest('[data-aurora-rail] button')
        && !rootRef.current?.contains(event.target)) close()
    }
    document.addEventListener('click', leave, true)
    return () => document.removeEventListener('click', leave, true)
  }, [modalOpen, close])

  const logout = async (): Promise<void> => {
    const csrf = /(?:^|;\s*)boss-agent-csrf=([^;]*)/.exec(document.cookie)?.[1] ?? ''
    try {
      await fetch('/logout', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json', 'x-boss-agent-csrf': decodeURIComponent(csrf) },
      })
    } catch {
      // 网关不可达时Cookie清理也无法完成；仍回到登录页由登录态兜底。
    }
    window.location.assign('/login')
  }

  const name = profile?.displayName ?? '…'
  const initial = [...name][0]?.toUpperCase() ?? '?'

  return <div ref={rootRef} style={{ position: 'relative', flex: 'none', width: '100%' }}>
    <button type="button" aria-expanded={modalOpen} aria-label={`账户：${name}`}
      style={collapsed ? { ...chipStyle, width: 40, justifyContent: 'center', padding: 0 } : chipStyle}
      onClick={() => { setInitialTab('account'); setModalOpen(!modalOpen) }}>
      <span style={avatarStyle} aria-hidden="true">{initial}</span>
      {!collapsed && <><span style={chipNameStyle}>{name}</span><Icon n="down" size={14} /></>}
    </button>
    <button type="button" className="ai-account-link" aria-label="账户设置" onClick={() => { setInitialTab('account'); setModalOpen(!modalOpen) }}>{initial}</button>
    {modalOpen && <OwnerSettingsPage key={initialTab} initialTab={initialTab} api={api} onClose={close} onRenamed={setProfile}
      profile={profile} canManageUsers={canManageUsers} logout={logout} />}
  </div>
}

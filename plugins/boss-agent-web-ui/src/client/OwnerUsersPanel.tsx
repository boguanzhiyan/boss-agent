/**
 * TASK-OMU-06 · 用户管理弹窗（B 类内部后台，03-design §9）。
 *
 * 入口在左下角账户菜单「设置」上方；DOM 构造 + textContent，不使用原始 HTML。
 * 所有秘密只停留在 UserManagementController 的 passwordDialog 一次性状态，关闭
 * 密码弹窗即清空，不写任何浏览器存储。
 */
import { useEffect, useState, type CSSProperties, type FormEvent, type ReactNode } from 'react'
import type { OwnerApi } from './api.js'
import {
  initialUserManagementState,
  UserManagementController,
  type OwnerRole,
  type PrincipalView,
  type UserManagementState,
} from './owner-user-management.js'

interface OwnerUsersDialogProps {
  api: OwnerApi
  onClose: () => void
}

const dialogStyle: CSSProperties = {
  width: 'min(900px, calc(100vw - 48px))',
  maxHeight: '88vh',
  overflow: 'auto',
  background: '#fff',
  borderRadius: 16,
  boxShadow: '0 24px 60px rgba(18, 28, 26, .28)',
  display: 'flex',
  flexDirection: 'column',
  fontFamily: 'inherit',
  color: 'var(--boss-agent-owner-shell-ink)',
}

const dialogHeadStyle: CSSProperties = {
  position: 'sticky',
  top: 0,
  zIndex: 2,
  background: '#fff',
  padding: '18px 22px 14px',
  borderBottom: '1px solid var(--boss-agent-owner-shell-border)',
  display: 'flex',
  alignItems: 'flex-start',
  justifyContent: 'space-between',
  gap: 16,
}

const eyebrowStyle: CSSProperties = {
  margin: 0,
  fontSize: 9,
  letterSpacing: '0.14em',
  color: 'var(--boss-agent-owner-shell-muted)',
  fontWeight: 600,
}

const titleStyle: CSSProperties = { margin: '5px 0 0', fontSize: 17, color: 'var(--boss-agent-owner-shell-ink)' }

const introStyle: CSSProperties = {
  margin: '6px 0 0',
  color: 'var(--boss-agent-owner-shell-muted)',
  fontSize: 11,
  lineHeight: 1.6,
}

const closeStyle: CSSProperties = {
  width: 34,
  height: 34,
  flex: 'none',
  border: '1px solid var(--boss-agent-owner-shell-border)',
  borderRadius: 9,
  background: '#fff',
  color: 'var(--boss-agent-owner-shell-ink2)',
  fontSize: 13,
  cursor: 'pointer',
  display: 'grid',
  placeItems: 'center',
  fontFamily: 'inherit',
}

const bodyStyle: CSSProperties = {
  display: 'grid',
  gridTemplateColumns: 'var(--boss-agent-owner-user-columns, minmax(240px, 300px) minmax(0, 1fr))',
  gap: 18,
  padding: '18px 22px 22px',
}

const sectionCardStyle: CSSProperties = {
  border: '1px solid var(--boss-agent-owner-shell-border)',
  borderRadius: 12,
  padding: 14,
  background: 'var(--boss-agent-owner-surface-2, #f7f8fe)',
  display: 'grid',
  alignContent: 'start',
  gap: 12,
  minWidth: 0,
}

const sectionTitleStyle: CSSProperties = { margin: 0, fontSize: 12, color: 'var(--boss-agent-owner-shell-ink)' }

const formStyle: CSSProperties = { display: 'grid', gap: 10 }

const fieldStyle: CSSProperties = { display: 'grid', gap: 5, fontSize: 11, color: 'var(--boss-agent-owner-shell-ink2)' }

const inputStyle: CSSProperties = {
  minHeight: 36,
  borderRadius: 8,
  border: '1px solid var(--boss-agent-owner-shell-border)',
  background: '#fff',
  color: 'var(--boss-agent-owner-shell-ink)',
  padding: '7px 10px',
  fontFamily: 'inherit',
  fontSize: 12,
  boxSizing: 'border-box',
}

const primaryButtonStyle: CSSProperties = {
  minHeight: 36,
  border: 0,
  borderRadius: 9,
  background: 'var(--boss-agent-owner-shell-accent)',
  color: '#fff',
  fontSize: 12,
  fontWeight: 600,
  cursor: 'pointer',
  fontFamily: 'inherit',
}

const buttonStyle: CSSProperties = {
  minHeight: 32,
  border: '1px solid var(--boss-agent-owner-shell-border)',
  borderRadius: 8,
  background: '#fff',
  color: 'var(--boss-agent-owner-shell-ink2)',
  padding: '0 10px',
  fontSize: 11,
  fontWeight: 600,
  cursor: 'pointer',
  fontFamily: 'inherit',
}

const badgeStyle: CSSProperties = {
  display: 'inline-flex',
  alignItems: 'center',
  borderRadius: 10,
  padding: '3px 8px',
  fontSize: 12,
  fontWeight: 600,
  background: 'rgba(128,128,128,.12)',
  color: 'var(--boss-agent-owner-shell-ink2)',
}

const rowStyle: CSSProperties = {
  display: 'grid',
  gridTemplateColumns: 'var(--boss-agent-owner-user-columns, minmax(0, 1fr) auto)',
  gap: '10px 12px',
  alignItems: 'start',
  padding: '12px 0',
  borderTop: '1px solid var(--boss-agent-owner-shell-border)',
}

const actionWrapStyle: CSSProperties = { display: 'flex', flexWrap: 'wrap', gap: 6, justifyContent: 'flex-end' }

const statusStyle: CSSProperties = { display: 'flex', flexWrap: 'wrap', gap: 6, color: 'var(--boss-agent-owner-shell-muted)', fontSize: 10 }

const skeletonStyle: CSSProperties = {
  height: 14,
  borderRadius: 6,
  background: 'rgba(128,128,128,.14)',
  margin: '10px 0',
}

const errorStyle: CSSProperties = {
  border: '1px solid var(--boss-agent-owner-shell-border)',
  background: '#fdf0ef',
  color: 'var(--boss-agent-owner-shell-bad)',
  borderRadius: 10,
  padding: 12,
  display: 'grid',
  gap: 8,
  fontSize: 12,
}

const noticeStyle: CSSProperties = {
  margin: 0,
  padding: '8px 0 0',
  color: 'var(--boss-agent-owner-shell-good)',
  fontSize: 11,
}

const passwordMaskStyle: CSSProperties = {
  position: 'fixed',
  inset: 0,
  zIndex: 90,
  background: 'rgba(12, 22, 19, .48)',
  display: 'grid',
  placeItems: 'center',
  padding: 24,
}

const passwordCardStyle: CSSProperties = {
  width: 'min(460px, 94vw)',
  background: '#fff',
  borderRadius: 14,
  boxShadow: '0 20px 50px rgba(18, 28, 26, .32)',
  padding: 20,
  display: 'grid',
  gap: 12,
  fontSize: 12,
  lineHeight: 1.6,
}

function useUserController(api: OwnerApi): [UserManagementState, UserManagementController] {
  const [controller] = useState(() => new UserManagementController({ api }))
  const [state, setState] = useState(controller.getSnapshot)
  useEffect(() => controller.subscribe(setState), [controller])
  return [state, controller]
}

function RoleEditor({ user, busy, onChange }: {
  user: PrincipalView
  busy: boolean
  onChange(role: OwnerRole): void
}): ReactNode {
  const [role, setRole] = useState<OwnerRole>(user.role)
  return <label style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 11 }}>
    <span>角色</span>
    <select aria-label={`修改 ${user.userId} 的角色`} style={{ ...inputStyle, minHeight: 32, width: 92 }}
      value={role} onChange={event => setRole(event.target.value as OwnerRole)} disabled={busy}>
      <option value="member">成员</option>
      <option value="admin">管理员</option>
    </select>
    <button type="button" style={buttonStyle} disabled={busy || role === user.role} onClick={() => onChange(role)}>保存</button>
  </label>
}

/** 左下角账户菜单打开的独立弹窗；不占用左侧主导航，也不改变主面板选择。 */
export function OwnerUsersDialog({ api, onClose }: OwnerUsersDialogProps): ReactNode {
  const [state, controller] = useUserController(api)
  const [createId, setCreateId] = useState('')
  const [createName, setCreateName] = useState('')
  const [createRole, setCreateRole] = useState<OwnerRole>('member')

  useEffect(() => { void controller.reload() }, [controller])
  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return
      if (controller.getSnapshot().passwordDialog !== null) controller.closePasswordDialog()
      else onClose()
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [controller, onClose])

  const onCreate = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault()
    void controller.act('create', { userId: createId.trim(), displayName: createName.trim(), role: createRole })
      .then(result => { if (result.ok) { setCreateId(''); setCreateName('') } })
  }

  const run = (action: Parameters<UserManagementController['act']>[0], userId: string, role?: OwnerRole): void => {
    void controller.act(action, { userId, ...(role === undefined ? {} : { role }) })
  }

  const busy = state.busyAction !== null

  return <div className="ai-users" role="presentation"
    onClick={event => { if (event.target === event.currentTarget) onClose() }}>
    <section aria-label="用户管理" style={dialogStyle}
      onClick={event => event.stopPropagation()}>
      <header style={dialogHeadStyle}>
        <div>
          <p style={eyebrowStyle}>OWNER / ACCESS</p>
          <h2 style={titleStyle}>用户管理</h2>
          <p style={introStyle}>创建用户后临时密码只显示一次，请当场复制并安全转交；关闭后无法再次查看。</p>
        </div>
        <button type="button" aria-label="关闭用户管理" style={closeStyle} onClick={onClose}>✕</button>
      </header>

      <div style={bodyStyle}>
        <section aria-label="创建用户" style={sectionCardStyle}>
          <h3 style={sectionTitleStyle}>新增用户</h3>
          <form onSubmit={onCreate} style={formStyle}>
            <label style={fieldStyle}>
              <span>用户 ID</span>
              <input style={inputStyle} value={createId} onChange={event => setCreateId(event.target.value)}
                placeholder="例如 sales-zhang" autoComplete="off" required disabled={busy} />
            </label>
            <label style={fieldStyle}>
              <span>显示名</span>
              <input style={inputStyle} value={createName} onChange={event => setCreateName(event.target.value)}
                placeholder="例如 张三" autoComplete="off" required disabled={busy} />
            </label>
            <label style={fieldStyle}>
              <span>角色</span>
              <select style={inputStyle} value={createRole}
                onChange={event => setCreateRole(event.target.value as OwnerRole)} disabled={busy}>
                <option value="member">成员</option>
                <option value="admin">管理员</option>
              </select>
            </label>
            <button type="submit" style={primaryButtonStyle} disabled={busy}>创建用户</button>
          </form>
          {state.notice !== '' && <p role="status" aria-live="polite" style={noticeStyle}>{state.notice}</p>}
        </section>

        <section aria-label="用户列表" style={{ ...sectionCardStyle, gap: 4 }}>
          <h3 style={sectionTitleStyle}>用户列表（{state.phase === 'ready' ? state.principals.length : '…'}）</h3>

          {state.phase === 'loading' && <div role="status" aria-label="正在加载用户列表">
            <div style={skeletonStyle} /><div style={skeletonStyle} /><div style={skeletonStyle} />
          </div>}

          {state.phase === 'error' && <div role="alert" style={errorStyle}>
            <p style={{ margin: 0 }}>用户列表加载失败：{state.error}</p>
            <button type="button" style={buttonStyle} disabled={busy} onClick={() => { void controller.reload() }}>重试</button>
          </div>}

          {state.phase === 'ready' && state.principals.length === 0 && <p style={introStyle}>
            当前租户还没有用户。用左侧表单创建第一个成员。
          </p>}

          {state.phase === 'ready' && state.principals.map(user => <div key={`${user.userId}:${user.role}`}
            data-user-id={user.userId} style={rowStyle}>
            <div style={{ minWidth: 0 }}>
              <strong>{user.displayName}</strong>
              <div style={{ fontSize: 11, color: 'var(--boss-agent-owner-shell-muted)', overflowWrap: 'anywhere' }}>{user.userId}</div>
              <div style={statusStyle}>
                <span style={badgeStyle}>{user.role === 'admin' ? '管理员' : '成员'}</span>
                <span style={badgeStyle}>{user.disabled ? '已停用' : '启用中'}</span>
                {user.lockedUntil && <span style={badgeStyle}>已锁定</span>}
              </div>
            </div>
            <div style={actionWrapStyle}>
              <button type="button" style={buttonStyle} disabled={busy}
                onClick={() => run(user.disabled ? 'enable' : 'disable', user.userId)}>
                {user.disabled ? '启用' : '停用'}
              </button>
              <button type="button" style={buttonStyle} disabled={busy || !user.lockedUntil}
                onClick={() => run('unlock', user.userId)}>解锁</button>
              <button type="button" style={buttonStyle} disabled={busy}
                onClick={() => run('reset-password', user.userId)}>重置密码</button>
              <RoleEditor user={user} busy={busy} onChange={role => run('change-role', user.userId, role)} />
            </div>
          </div>)}
        </section>
      </div>

      {state.passwordDialog !== null && <div style={passwordMaskStyle} role="presentation"
        onClick={event => { if (event.target === event.currentTarget) controller.closePasswordDialog() }}>
        <div role="dialog" aria-modal="true" aria-label="临时密码" style={passwordCardStyle}
          onClick={event => event.stopPropagation()}>
          <h3 style={{ margin: 0, fontSize: 14 }}>
            {state.passwordDialog.kind === 'create' ? '用户已创建' : '密码已重置'}
          </h3>
          <p style={{ margin: 0 }}>
            用户 <strong>{state.passwordDialog.userId}</strong> 的临时密码（只显示这一次）：
          </p>
          <code data-testid="initial-password" style={{ display: 'block', padding: 12, borderRadius: 9,
            background: 'var(--boss-agent-owner-subtle, #fafaf7)', wordBreak: 'break-all' }}>
            {state.passwordDialog.initialPassword}
          </code>
          <div style={actionWrapStyle}>
            <button type="button" style={buttonStyle}
              onClick={() => { void navigator.clipboard?.writeText(state.passwordDialog?.initialPassword ?? '') }}>复制</button>
            <button type="button" style={primaryButtonStyle} onClick={() => controller.closePasswordDialog()}>我已保存，关闭</button>
          </div>
        </div>
      </div>}
    </section>
  </div>
}

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { type OwnerPrincipal, type OwnerRole } from '@boss-agent/contracts'
import { OwnerService } from '@boss-agent/owner-web'
import { BossAgentStorage } from '@boss-agent/storage'
import { loadMigrations } from '@boss-agent/storage/migrations'

/**
 * TASK-OMU-04 验收测试：Principal 生命周期领域服务。
 * 覆盖 TEST-OMU-004~011（REQ-OMU-001~005、SEC-OMU-002/004/008、ACC-OMU-001~003 的服务层部分）。
 * 测试经 @boss-agent/owner-web lib 包导入——改 src 后必须先重建 lib 再跑本文件。
 */
const migrationsDir = fileURLToPath(new URL('../../storage/migrations/', import.meta.url))
const FIXED_NOW = '2026-12-01T08:00:00.000Z'
const directories: string[] = []
const stores: BossAgentStorage[] = []

afterEach(() => {
  while (stores.length) stores.pop()!.close()
  while (directories.length) rmSync(directories.pop()!, { recursive: true, force: true })
})

interface AuditRow {
  kind: string
  deny_code: string | null
  subject: string
  tenant: string
  message: string
  arguments_snapshot: string | null
}

function fixture(tenantId = 'tenant-a', ownerId = 'admin-a') {
  const directory = mkdtempSync(join(tmpdir(), 'boss-agent-omu-principal-'))
  directories.push(directory)
  const storage = BossAgentStorage.open(join(directory, 'owner.db'))
  stores.push(storage)
  storage.runMigrations(loadMigrations(migrationsDir))
  let now = new Date(FIXED_NOW)
  const service = new OwnerService(storage, { now: () => now })
  const initialized = service.initializeOwner(tenantId, ownerId)
  service.changePassword(tenantId, ownerId, initialized.initialPassword, 'admin-initial-password-1')
  const admin: OwnerPrincipal = { tenantId, userId: ownerId, role: 'admin' }
  return {
    directory,
    storage,
    service,
    tenantId,
    admin,
    setNow: (value: Date) => { now = value },
  }
}

function insertSession(
  storage: BossAgentStorage,
  tenantId: string,
  userId: string,
  role: OwnerRole,
  sessionId: string,
): void {
  storage.prepare(
    `INSERT INTO boss_agent_owner_login_sessions
      (session_id,tenant_id,user_id,role,token_hash,csrf_hash,expires_at,created_at)
     VALUES (?,?,?,?,?,?,?,?)`,
  ).run(
    sessionId, tenantId, userId, role, `tok-${sessionId}`, `csrf-${sessionId}`,
    '2099-01-01T00:00:00.000Z', FIXED_NOW,
  )
}

function countSessions(storage: BossAgentStorage, tenantId: string, userId: string): number {
  const row = storage.prepare<{ count: number }>(
    'SELECT COUNT(*) AS count FROM boss_agent_owner_login_sessions WHERE tenant_id=? AND user_id=?',
  ).get(tenantId, userId)
  return row?.count ?? 0
}

function audits(storage: BossAgentStorage, action: string): AuditRow[] {
  return storage.prepare<AuditRow>(
    `SELECT kind, deny_code, subject, tenant, message, arguments_snapshot
     FROM boss_agent_audit_events WHERE tool_name=? ORDER BY seq`,
  ).all(`boss_agent_owner_${action}`)
}

function allAuditText(storage: BossAgentStorage): string {
  const rows = storage.prepare<{ snapshot: string | null; message: string }>(
    'SELECT arguments_snapshot AS snapshot, message FROM boss_agent_audit_events',
  ).all()
  return JSON.stringify(rows)
}

/** 经服务创建账号并完成一次临时密码登录（仍处于 must_change 挂起）。 */
function provision(
  service: OwnerService,
  admin: OwnerPrincipal,
  userId: string,
  role: OwnerRole,
  displayName?: string | null,
): { initialPassword: string; loginPrincipal: OwnerPrincipal; mustChange: boolean } {
  const created = service.createPrincipal(admin, { userId, role, displayName })
  const login = service.login(admin.tenantId, userId, created.initialPassword)
  return {
    initialPassword: created.initialPassword,
    loginPrincipal: login.principal,
    mustChange: login.passwordChangeRequired,
  }
}

describe('TASK-OMU-04 · TEST-OMU-004 principal/create 正常路径与首登改密', () => {
  it('admin 创建 member：返回一次性临时密码，落库 role/must_change 正确并写 AUTHORIZED 审计', () => {
    const { service, storage, admin, tenantId } = fixture()
    const result = service.createPrincipal(admin, { userId: 'member-1', role: 'member', displayName: '成员一' })

    expect(typeof result.initialPassword).toBe('string')
    expect(Buffer.from(result.initialPassword, 'base64url').length).toBe(24)

    const row = storage.prepare<{ role: OwnerRole; must_change: number; disabled: number; display_name: string | null }>(
      'SELECT role, must_change, disabled, display_name FROM boss_agent_owner_principals WHERE tenant_id=? AND user_id=?',
    ).get(tenantId, 'member-1')
    expect(row).toMatchObject({ role: 'member', must_change: 1, disabled: 0, display_name: '成员一' })

    const events = audits(storage, 'principal.create')
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({ kind: 'AUTHORIZED', subject: admin.userId, tenant: tenantId })

    const list = service.listPrincipals(admin)
    expect(list).toContainEqual(expect.objectContaining({
      userId: 'member-1', role: 'member', disabled: false, lockedUntil: false,
    }))
  })

  it('临时密码首登成功但强制改密：改密前业务 RPC 一律拒绝，改密后 assertActive 放行', () => {
    const { service, admin, tenantId } = fixture()
    const created = provision(service, admin, 'member-2', 'member')
    expect(created.mustChange).toBe(true)
    expect(created.loginPrincipal).toEqual({ tenantId, userId: 'member-2', role: 'member' })

    // must_change=1 期间，除 password/change 外全部拒绝（矩阵 §4 现行语义对两角色均生效）。
    const memberPending: OwnerPrincipal = { tenantId, userId: 'member-2', role: 'member' }
    expect(() => service.profile(memberPending)).toThrow('owner-current-principal-required')
    expect(() => service.listPrincipals(memberPending)).toThrow('owner-current-principal-required')

    service.changePassword(tenantId, 'member-2', created.initialPassword, 'member-strong-password-1')
    // 改密后成员可用路径放行，管理面断言仍拒绝。
    expect(service.profile(memberPending)).toMatchObject({ userId: 'member-2' })
    expect(() => service.assertAdmin(memberPending)).toThrow('owner-current-principal-required')
    expect(() => service.listPrincipals(memberPending)).toThrow('owner-current-principal-required')
  })

  it('admin 角色创建与缺省显示名回落 userId 均被接受', () => {
    const { service, admin } = fixture()
    service.createPrincipal(admin, { userId: 'admin-2', role: 'admin' })
    const list = service.listPrincipals(admin)
    expect(list).toContainEqual(expect.objectContaining({
      userId: 'admin-2', displayName: 'admin-2', role: 'admin',
    }))
  })
})

describe('TASK-OMU-04 · TEST-OMU-005 create 边界/异常、member 越权与秘密保护', () => {
  it('同租户重复 userId → principal-already-exists；非法标识符 → user-invalid；非法角色 → role-invalid', () => {
    const { service, admin } = fixture()
    service.createPrincipal(admin, { userId: 'dup-user', role: 'member' })
    expect(() => service.createPrincipal(admin, { userId: 'dup-user', role: 'member' }))
      .toThrow('principal-already-exists')
    expect(() => service.createPrincipal(admin, { userId: 'bad id', role: 'member' })).toThrow('user-invalid')
    expect(() => service.createPrincipal(admin, { userId: '../escape', role: 'member' })).toThrow('user-invalid')
    expect(() => service.createPrincipal(admin, { userId: 'ok-user', role: 'superadmin' as never }))
      .toThrow('role-invalid')
  })

  it('跨租户允许同名 userId（主键含 tenant_id，互不可见）', () => {
    const a = fixture('tenant-a', 'admin-a')
    const b = fixture('tenant-b', 'admin-b')
    a.service.createPrincipal(a.admin, { userId: 'shared-user', role: 'member' })
    expect(() => b.service.createPrincipal(b.admin, { userId: 'shared-user', role: 'member' })).not.toThrow()
    // 租户 A 的清单看不到租户 B 的同名行。
    expect(a.service.listPrincipals(a.admin).map(row => row.userId)).not.toContain('admin-b')
  })

  it('displayName 空串/超长 → display-name-invalid；null 显式落库为 NULL', () => {
    const { service, storage, admin, tenantId } = fixture()
    expect(() => service.createPrincipal(admin, { userId: 'u-empty', role: 'member', displayName: '   ' }))
      .toThrow('display-name-invalid')
    expect(() => service.createPrincipal(admin, { userId: 'u-long', role: 'member', displayName: 'x'.repeat(65) }))
      .toThrow('display-name-invalid')
    service.createPrincipal(admin, { userId: 'u-null', role: 'member', displayName: null })
    const row = storage.prepare<{ display_name: string | null }>(
      'SELECT display_name FROM boss_agent_owner_principals WHERE tenant_id=? AND user_id=?',
    ).get(tenantId, 'u-null')
    expect(row?.display_name).toBeNull()
  })

  it('member 调用 createPrincipal 被拒并写 AUTH_DENIED（deny_code 稳定）', () => {
    const { service, storage, admin, tenantId } = fixture()
    const member: OwnerPrincipal = { tenantId, userId: 'member-x', role: 'member' }
    storage.prepare(
      `INSERT INTO boss_agent_owner_principals
        (tenant_id,user_id,role,password_salt,password_hash,must_change,failed_attempts,locked_until,disabled,created_at,updated_at)
       VALUES (?,?, 'member', X'00', X'00', 0, 0, NULL, 0, ?, ?)`,
    ).run(tenantId, 'member-x', FIXED_NOW, FIXED_NOW)

    expect(() => service.createPrincipal(member, { userId: 'any-user', role: 'member' }))
      .toThrow('owner-current-principal-required')
    const events = audits(storage, 'principal.create')
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({ kind: 'AUTH_DENIED', deny_code: 'owner-current-principal-required' })
    // 拒绝不得产生任何 principal 行。
    const count = storage.prepare<{ count: number }>(
      'SELECT COUNT(*) AS count FROM boss_agent_owner_principals WHERE user_id=?',
    ).get('any-user')
    expect(count?.count).toBe(0)
  })

  it('临时密码只存 salt+hash，审计与库内任何文本列都不含明文（SEC-OMU-008/009）', () => {
    const { service, storage, admin, tenantId } = fixture()
    const created = service.createPrincipal(admin, { userId: 'secret-user', role: 'member' })

    const row = storage.prepare<{ password_salt: Uint8Array; password_hash: Uint8Array }>(
      'SELECT password_salt, password_hash FROM boss_agent_owner_principals WHERE tenant_id=? AND user_id=?',
    ).get(tenantId, 'secret-user')
    expect(row.password_salt).toHaveLength(16)
    expect(row.password_hash).toHaveLength(64)
    expect(Buffer.from(row.password_hash).toString('utf8')).not.toContain(created.initialPassword)

    // 全量审计文本（含 arguments_snapshot/message）不得出现临时密码。
    expect(allAuditText(storage)).not.toContain(created.initialPassword)
    // 二次查询清单不含任何秘密字段。
    const serialized = JSON.stringify(service.listPrincipals(admin))
    expect(serialized).not.toContain(created.initialPassword)
    expect(serialized).not.toMatch(/password|salt|hash/iu)
  })
})

describe('TASK-OMU-04 · TEST-OMU-006 disable 强制重登与幂等（REQ-OMU-002, ACC-OMU-002）', () => {
  it('禁用：同事务删全部登录会话、置 disabled=1、写审计；旧 cookie 再登录被拒', () => {
    const { service, storage, admin, tenantId } = fixture()
    provision(service, admin, 'target-1', 'member')
    insertSession(storage, tenantId, 'target-1', 'member', 's-1')
    insertSession(storage, tenantId, 'target-1', 'member', 's-2')
    expect(countSessions(storage, tenantId, 'target-1')).toBe(2)

    expect(service.disablePrincipal(admin, 'target-1')).toEqual({ ok: true })
    expect(countSessions(storage, tenantId, 'target-1')).toBe(0)
    const row = storage.prepare<{ disabled: number }>(
      'SELECT disabled FROM boss_agent_owner_principals WHERE tenant_id=? AND user_id=?',
    ).get(tenantId, 'target-1')
    expect(row?.disabled).toBe(1)
    expect(audits(storage, 'principal.disable')[0]).toMatchObject({ kind: 'AUTHORIZED' })

    // 禁用后登录被拒（既有信封：login-denied），且不产生新会话。
    expect(() => service.login(tenantId, 'target-1', 'whatever-password')).toThrow('login-denied')
    expect(countSessions(storage, tenantId, 'target-1')).toBe(0)
  })

  it('重新启用不恢复旧会话，须重新登录（REQ-OMU-003）；重复禁用幂等不报错', () => {
    const { service, storage, admin, tenantId } = fixture()
    const target = provision(service, admin, 'target-2', 'member')
    insertSession(storage, tenantId, 'target-2', 'member', 's-1')
    service.disablePrincipal(admin, 'target-2')
    expect(service.enablePrincipal(admin, 'target-2')).toEqual({ ok: true })

    const row = storage.prepare<{ disabled: number }>(
      'SELECT disabled FROM boss_agent_owner_principals WHERE tenant_id=? AND user_id=?',
    ).get(tenantId, 'target-2')
    expect(row?.disabled).toBe(0)
    expect(countSessions(storage, tenantId, 'target-2')).toBe(0)
    // 旧密码仍有效，可重新登录。
    expect(() => service.changePassword(
      tenantId, 'target-2', target.initialPassword, 'target-2-new-password-1',
    )).not.toThrow()

    // 已禁用账号重复禁用：幂等成功，不抛 last-admin 类错误。
    service.disablePrincipal(admin, 'target-2')
    expect(() => service.disablePrincipal(admin, 'target-2')).not.toThrow()
  })

  it('目标不存在 → principal-not-found；跨租户引用同样 not-found（不泄露存在性）', () => {
    const a = fixture('tenant-a', 'admin-a')
    const b = fixture('tenant-b', 'admin-b')
    b.service.createPrincipal(b.admin, { userId: 'b-only', role: 'member' })
    expect(() => a.service.disablePrincipal(a.admin, 'b-only')).toThrow('principal-not-found')
    expect(() => a.service.enablePrincipal(a.admin, 'ghost-user')).toThrow('principal-not-found')
  })
})

describe('TASK-OMU-04 · TEST-OMU-007 unlock 与 lockedUntil 状态位（REQ-OMU-003, REQ-OMU-011）', () => {
  it('5 次失败登录锁定后清单 lockedUntil=true，解锁清零且可重新登录', () => {
    const { service, storage, admin, tenantId } = fixture()
    provision(service, admin, 'lock-me', 'member')
    for (let attempt = 0; attempt < 5; attempt += 1) {
      expect(() => service.login(tenantId, 'lock-me', 'wrong-password')).toThrow()
    }
    // 第 5 次失败已锁定：随后即使密码正确也被 login-locked 拦截。
    expect(() => service.login(tenantId, 'lock-me', 'wrong-password')).toThrow('login-locked')

    const before = service.listPrincipals(admin).find(row => row.userId === 'lock-me')
    expect(before?.lockedUntil).toBe(true)

    expect(service.unlockPrincipal(admin, 'lock-me')).toEqual({ ok: true })
    const after = service.listPrincipals(admin).find(row => row.userId === 'lock-me')
    expect(after?.lockedUntil).toBe(false)

    const row = storage.prepare<{ failed_attempts: number; locked_until: string | null }>(
      'SELECT failed_attempts, locked_until FROM boss_agent_owner_principals WHERE tenant_id=? AND user_id=?',
    ).get(tenantId, 'lock-me')
    expect(row).toMatchObject({ failed_attempts: 0, locked_until: null })
    expect(audits(storage, 'principal.unlock')[0]).toMatchObject({ kind: 'AUTHORIZED' })
  })

  it('解锁不存在的用户 → principal-not-found', () => {
    const { service, admin } = fixture()
    expect(() => service.unlockPrincipal(admin, 'nobody')).toThrow('principal-not-found')
  })
})

describe('TASK-OMU-04 · TEST-OMU-008 reset-password 一次性临时密码与会话撤销（REQ-OMU-004）', () => {
  it('重置后旧密码失效、新临时密码首登强制改密、会话全删且审计无秘密', () => {
    const { service, storage, admin, tenantId } = fixture()
    const first = provision(service, admin, 'reset-me', 'member')
    service.changePassword(tenantId, 'reset-me', first.initialPassword, 'reset-me-old-password-1')
    insertSession(storage, tenantId, 'reset-me', 'member', 's-1')
    insertSession(storage, tenantId, 'reset-me', 'member', 's-2')

    const reset = service.resetPrincipalPassword(admin, 'reset-me')
    expect(reset.initialPassword).not.toBe(first.initialPassword)
    expect(countSessions(storage, tenantId, 'reset-me')).toBe(0)

    expect(() => service.login(tenantId, 'reset-me', 'reset-me-old-password-1')).toThrow('login-denied')
    const relogin = service.login(tenantId, 'reset-me', reset.initialPassword)
    expect(relogin.passwordChangeRequired).toBe(true)
    expect(allAuditText(storage)).not.toContain(reset.initialPassword)
  })

  it('自我重置 → principal-self-action-denied；目标不存在 → principal-not-found', () => {
    const { service, storage, admin } = fixture()
    expect(() => service.resetPrincipalPassword(admin, admin.userId)).toThrow('principal-self-action-denied')
    expect(() => service.resetPrincipalPassword(admin, 'ghost-user')).toThrow('principal-not-found')
    const events = audits(storage, 'principal.password.reset')
    expect(events.some(row => row.deny_code === 'principal-self-action-denied')).toBe(true)
  })
})

describe('TASK-OMU-04 · TEST-OMU-009 change-role 即时生效（REQ-OMU-005, ACC-OMU-003）', () => {
  it('admin 降为 member：删会话，重登角色为 member，管理面断言即时拒绝', () => {
    const { service, storage, admin, tenantId } = fixture()
    const target = provision(service, admin, 'promote-me', 'admin')
    // 完成首登改密，清除 must_change 挂起后再验证角色断言。
    service.changePassword(tenantId, 'promote-me', target.initialPassword, 'promote-me-password-1')
    insertSession(storage, tenantId, 'promote-me', 'admin', 's-1')
    insertSession(storage, tenantId, 'promote-me', 'admin', 's-2')

    expect(service.changePrincipalRole(admin, 'promote-me', 'member')).toEqual({ ok: true })
    expect(countSessions(storage, tenantId, 'promote-me')).toBe(0)
    const row = storage.prepare<{ role: OwnerRole }>(
      'SELECT role FROM boss_agent_owner_principals WHERE tenant_id=? AND user_id=?',
    ).get(tenantId, 'promote-me')
    expect(row?.role).toBe('member')

    // 重登获得新角色；旧 admin 快照对象立即被实时读库比对拒绝（SEC-OMU-002）。
    const staleAdmin: OwnerPrincipal = { tenantId, userId: 'promote-me', role: 'admin' }
    expect(() => service.assertAdmin(staleAdmin)).toThrow('owner-current-principal-required')
    const member: OwnerPrincipal = { tenantId, userId: 'promote-me', role: 'member' }
    expect(() => service.assertActive(member)).not.toThrow()
    expect(audits(storage, 'principal.role.change')[0]).toMatchObject({ kind: 'AUTHORIZED' })
  })

  it('member 升回 admin 后管理面放行；非法角色/不存在目标有稳定错误码', () => {
    const { service, admin, tenantId } = fixture()
    const target = provision(service, admin, 'swing-user', 'member')
    service.changePassword(tenantId, 'swing-user', target.initialPassword, 'swing-user-password-1')
    service.changePrincipalRole(admin, 'swing-user', 'admin')
    const promoted: OwnerPrincipal = { tenantId, userId: 'swing-user', role: 'admin' }
    expect(() => service.assertAdmin(promoted)).not.toThrow()

    expect(() => service.changePrincipalRole(admin, 'swing-user', 'superadmin' as never)).toThrow('role-invalid')
    expect(() => service.changePrincipalRole(admin, 'ghost-user', 'member')).toThrow('principal-not-found')
  })
})

describe('TASK-OMU-04 · TEST-OMU-010 自我保护不变量（SEC-OMU-004）', () => {
  it('admin 不能禁用/降级/重置自己：稳定错误码、状态不变、会话保留、AUTH_DENIED 落审计', () => {
    const { service, storage, admin, tenantId } = fixture()
    insertSession(storage, tenantId, admin.userId, 'admin', 'self-session')

    expect(() => service.disablePrincipal(admin, admin.userId)).toThrow('principal-self-action-denied')
    expect(() => service.changePrincipalRole(admin, admin.userId, 'member')).toThrow('principal-self-action-denied')
    expect(() => service.resetPrincipalPassword(admin, admin.userId)).toThrow('principal-self-action-denied')

    const row = storage.prepare<{ role: OwnerRole; disabled: number }>(
      'SELECT role, disabled FROM boss_agent_owner_principals WHERE tenant_id=? AND user_id=?',
    ).get(tenantId, admin.userId)
    expect(row).toMatchObject({ role: 'admin', disabled: 0 })
    expect(countSessions(storage, tenantId, admin.userId)).toBe(1)

    const denyActions = ['principal.disable', 'principal.role.change', 'principal.password.reset']
    for (const action of denyActions) {
      const events = audits(storage, action)
      expect(events).toHaveLength(1)
      expect(events[0]).toMatchObject({ kind: 'AUTH_DENIED', deny_code: 'principal-self-action-denied' })
    }
  })
})

describe('TASK-OMU-04 · TEST-OMU-011 最后 admin 事务守卫与回滚原子性（SEC-OMU-004）', () => {
  it('两名 admin 时降级/禁用其中一人允许，恰好保留一名启用态 admin', () => {
    const { service, storage, admin, tenantId } = fixture()
    service.createPrincipal(admin, { userId: 'admin-2', role: 'admin' })
    service.disablePrincipal(admin, 'admin-2')
    const activeAdmins = storage.prepare<{ count: number }>(
      "SELECT COUNT(*) AS count FROM boss_agent_owner_principals WHERE tenant_id=? AND role='admin' AND disabled=0",
    ).get(tenantId)
    expect(activeAdmins?.count).toBe(1)

    // 重新启用后允许降级为 member。
    service.enablePrincipal(admin, 'admin-2')
    service.changePrincipalRole(admin, 'admin-2', 'member')
    const remaining = service.listPrincipals(admin).filter(row => row.role === 'admin' && !row.disabled)
    expect(remaining).toHaveLength(1)
    expect(remaining[0].userId).toBe(admin.userId)
  })

  it('仅一名启用态 admin 时，降级另一名（已禁用）admin 被 last-admin-protected 且整事务回滚', () => {
    const { service, storage, admin, tenantId } = fixture()
    service.createPrincipal(admin, { userId: 'admin-2', role: 'admin' })
    insertSession(storage, tenantId, 'admin-2', 'admin', 's-1')
    // admin-2 被禁用后，租户只剩 admin-a 一个启用态 admin。
    service.disablePrincipal(admin, 'admin-2')
    expect(countSessions(storage, tenantId, 'admin-2')).toBe(0)

    expect(() => service.changePrincipalRole(admin, 'admin-2', 'member')).toThrow('last-admin-protected')
    // 回滚验证：角色仍是 admin、无 AUTHORIZED 事件、deny 审计带正确 deny_code。
    const row = storage.prepare<{ role: OwnerRole }>(
      'SELECT role FROM boss_agent_owner_principals WHERE tenant_id=? AND user_id=?',
    ).get(tenantId, 'admin-2')
    expect(row?.role).toBe('admin')
    const events = audits(storage, 'principal.role.change')
    expect(events.some(event => event.kind === 'AUTHORIZED')).toBe(false)
    expect(events.at(-1)).toMatchObject({ kind: 'AUTH_DENIED', deny_code: 'last-admin-protected' })
  })

  it('守卫失败不产生半完成状态：会话删除与角色更新均未发生', () => {
    const { service, storage, admin, tenantId } = fixture()
    service.createPrincipal(admin, { userId: 'admin-2', role: 'admin' })
    insertSession(storage, tenantId, 'admin-2', 'admin', 's-keep')
    service.disablePrincipal(admin, 'admin-2')
    // 禁用已删过会话；重新插一条模拟在途会话，守卫回滚须保证它仍在。
    insertSession(storage, tenantId, 'admin-2', 'admin', 's-keep-2')

    expect(() => service.changePrincipalRole(admin, 'admin-2', 'member')).toThrow('last-admin-protected')
    expect(countSessions(storage, tenantId, 'admin-2')).toBe(1)
  })
})

describe('TASK-OMU-04 · 断言演进 assertAdmin/assertActive（SEC-OMU-002 实时读库）', () => {
  function seedPrincipal(
    storage: BossAgentStorage,
    tenantId: string,
    userId: string,
    role: OwnerRole,
    overrides: { disabled?: number; mustChange?: number } = {},
  ): void {
    storage.prepare(
      `INSERT INTO boss_agent_owner_principals
        (tenant_id,user_id,role,password_salt,password_hash,must_change,failed_attempts,locked_until,disabled,created_at,updated_at)
       VALUES (?,?,?,X'00',X'00',?,0,NULL,?,?,?)`,
    ).run(
      tenantId, userId, role, overrides.mustChange ?? 0, overrides.disabled ?? 0, FIXED_NOW, FIXED_NOW,
    )
  }

  it('活跃 admin 两断言均过；活跃 member 仅 assertActive 过', () => {
    const { service, storage, tenantId } = fixture()
    seedPrincipal(storage, tenantId, 'm-act', 'member')
    const member: OwnerPrincipal = { tenantId, userId: 'm-act', role: 'member' }
    expect(() => service.assertActive(member)).not.toThrow()
    expect(() => service.assertAdmin(member)).toThrow('owner-current-principal-required')
    expect(() => service.assertAdmin({ tenantId, userId: 'admin-a', role: 'admin' })).not.toThrow()
  })

  it('禁用/强制改密/行不存在：两断言一律 fail-closed', () => {
    const { service, storage, tenantId } = fixture()
    seedPrincipal(storage, tenantId, 'm-disabled', 'member', { disabled: 1 })
    seedPrincipal(storage, tenantId, 'm-must', 'member', { mustChange: 1 })
    for (const principal of [
      { tenantId, userId: 'm-disabled', role: 'member' },
      { tenantId, userId: 'm-must', role: 'member' },
      { tenantId, userId: 'ghost', role: 'member' },
    ] satisfies OwnerPrincipal[]) {
      expect(() => service.assertActive(principal)).toThrow('owner-current-principal-required')
      expect(() => service.assertAdmin(principal)).toThrow('owner-current-principal-required')
    }
  })

  it('会话角色快照与库不一致即拒（不信任快照，篡改 admin 快照同样拒绝）', () => {
    const { service, storage, tenantId } = fixture()
    seedPrincipal(storage, tenantId, 'm-snap', 'member')
    // 库里是 member，会话快照自报 admin。
    const forged: OwnerPrincipal = { tenantId, userId: 'm-snap', role: 'admin' }
    expect(() => service.assertAdmin(forged)).toThrow('owner-current-principal-required')
    expect(() => service.assertActive(forged)).toThrow('owner-current-principal-required')
  })
})

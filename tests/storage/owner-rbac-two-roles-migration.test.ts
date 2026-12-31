import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { BossAgentStorage } from '@boss-agent/storage'
import { loadMigrations } from '@boss-agent/storage/migrations'

// TASK-OMU-03 / 迁移 OMU-1（物理编号 0057，ISSUE-OMU-009 开工复核目录最大序号 0056）
// TEST-OMU-001：新 role CHECK 语义（admin/member 合法，旧值 owner 与任意值拒绝）
// TEST-OMU-002：owner → admin 回填、行数守恒、0033 display_name 与索引保留
// TEST-OMU-003：boss-agent:rebuild-table 指令识别、版本登记与迁移幂等

const migrationsDir = fileURLToPath(new URL('../../storage/migrations/', import.meta.url))
const ALL = loadMigrations(migrationsDir)
const MIGRATION_0057 = ALL.find((migration) => migration.version === 57)
const directories: string[] = []

afterEach(() => {
  while (directories.length) rmSync(directories.pop()!, { recursive: true, force: true })
})

function openStorage(): BossAgentStorage {
  const dir = mkdtempSync(join(tmpdir(), 'omu1-rbac-'))
  directories.push(dir)
  return BossAgentStorage.open(join(dir, 'owner.db'))
}

const LEGACY_PRINCIPAL_SQL = `
  INSERT INTO boss_agent_owner_principals
    (tenant_id,user_id,role,password_salt,password_hash,must_change,failed_attempts,
     locked_until,disabled,created_at,updated_at,display_name)
  VALUES (?,?,'owner',X'01',X'02',0,0,NULL,0,'2026-12-01T00:00:00.000Z','2026-12-01T00:00:00.000Z',?)`

const LEGACY_SESSION_SQL = `
  INSERT INTO boss_agent_owner_login_sessions
    (token_hash,session_id,tenant_id,user_id,role,csrf_hash,created_at,expires_at)
  VALUES (?,?,?,?,'owner','csrf','2026-12-01T00:00:00.000Z','2099-01-01T00:00:00.000Z')`

describe('迁移 0057（OMU-1）：平台角色 owner → admin|member 双表重建', () => {
  it('TEST-OMU-003 加载器识别 rebuild 指令且版本/名称正确登记', () => {
    expect(MIGRATION_0057).toBeDefined()
    expect(MIGRATION_0057?.name).toBe('owner-rbac-two-roles')
    expect(MIGRATION_0057?.rebuild).toBe(true)
    expect(ALL.filter((migration) => migration.version === 57)).toHaveLength(1)
  })

  it('TEST-OMU-001 全量迁移后两表 role CHECK 接受 admin/member、拒绝 owner 与未知值', () => {
    const storage = openStorage()
    try {
      expect(storage.runMigrations(ALL)).toBe(ALL.length)
      storage.prepare(
        `INSERT INTO boss_agent_owner_principals
          (tenant_id,user_id,role,password_salt,password_hash,must_change,failed_attempts,
           locked_until,disabled,created_at,updated_at)
         VALUES ('t1','admin-user','admin',X'01',X'02',0,0,NULL,0,'now','now')`,
      ).run()
      storage.prepare(
        `INSERT INTO boss_agent_owner_principals
          (tenant_id,user_id,role,password_salt,password_hash,must_change,failed_attempts,
           locked_until,disabled,created_at,updated_at)
         VALUES ('t1','member-user','member',X'01',X'02',0,0,NULL,0,'now','now')`,
      ).run()
      expect(() => storage.prepare(
        `INSERT INTO boss_agent_owner_principals
          (tenant_id,user_id,role,password_salt,password_hash,must_change,failed_attempts,
           locked_until,disabled,created_at,updated_at)
         VALUES ('t1','legacy-user','owner',X'01',X'02',0,0,NULL,0,'now','now')`,
      ).run()).toThrow(/CHECK/u)
      expect(() => storage.prepare(
        `INSERT INTO boss_agent_owner_principals
          (tenant_id,user_id,role,password_salt,password_hash,must_change,failed_attempts,
           locked_until,disabled,created_at,updated_at)
         VALUES ('t1','rogue-user','superadmin',X'01',X'02',0,0,NULL,0,'now','now')`,
      ).run()).toThrow(/CHECK/u)

      storage.prepare(
        `INSERT INTO boss_agent_owner_login_sessions
          (token_hash,session_id,tenant_id,user_id,role,csrf_hash,created_at,expires_at)
         VALUES ('th-admin','s-admin','t1','admin-user','admin','c','now','later')`,
      ).run()
      storage.prepare(
        `INSERT INTO boss_agent_owner_login_sessions
          (token_hash,session_id,tenant_id,user_id,role,csrf_hash,created_at,expires_at)
         VALUES ('th-member','s-member','t1','member-user','member','c','now','later')`,
      ).run()
      expect(() => storage.prepare(
        `INSERT INTO boss_agent_owner_login_sessions
          (token_hash,session_id,tenant_id,user_id,role,csrf_hash,created_at,expires_at)
         VALUES ('th-legacy','s-legacy','t1','legacy-user','owner','c','now','later')`,
      ).run()).toThrow(/CHECK/u)

      const principalRoles = storage
        .prepare("SELECT DISTINCT role FROM boss_agent_owner_principals ORDER BY role")
        .all() as Array<{ role: string }>
      expect(principalRoles.map((row) => row.role)).toEqual(['admin', 'member'])
    } finally {
      storage.close()
    }
  })

  it('TEST-OMU-002 存量 owner 行回填 admin，行数守恒且 display_name/索引保留', () => {
    const storage = openStorage()
    try {
      storage.runMigrations(ALL.filter((migration) => migration.version <= 56))
      // 旧 CHECK 下构造 3 个 principal（含 display_name 空值与非空值）与 2 条登录会话
      storage.prepare(LEGACY_PRINCIPAL_SQL).run('t1', 'u1', null)
      storage.prepare(LEGACY_PRINCIPAL_SQL).run('t1', 'u2', '二号管理员')
      storage.prepare(LEGACY_PRINCIPAL_SQL).run('t2', 'u3', '跨租户用户')
      storage.prepare(LEGACY_SESSION_SQL).run('th1', 's1', 't1', 'u1')
      storage.prepare(LEGACY_SESSION_SQL).run('th2', 's2', 't2', 'u3')
      const beforePrincipals = storage
        .prepare('SELECT COUNT(*) AS c FROM boss_agent_owner_principals').get() as { c: number }
      const beforeSessions = storage
        .prepare('SELECT COUNT(*) AS c FROM boss_agent_owner_login_sessions').get() as { c: number }
      expect(beforePrincipals.c).toBe(3)
      expect(beforeSessions.c).toBe(2)

      const applied = storage.runMigrations(ALL.filter(migration => migration.version <= 57))
      expect(applied).toBe(1)

      const afterPrincipals = storage
        .prepare('SELECT COUNT(*) AS c FROM boss_agent_owner_principals').get() as { c: number }
      const afterSessions = storage
        .prepare('SELECT COUNT(*) AS c FROM boss_agent_owner_login_sessions').get() as { c: number }
      expect(afterPrincipals.c).toBe(beforePrincipals.c)
      expect(afterSessions.c).toBe(beforeSessions.c)

      const distinctPrincipalRoles = storage
        .prepare("SELECT DISTINCT role FROM boss_agent_owner_principals").all() as Array<{ role: string }>
      const distinctSessionRoles = storage
        .prepare("SELECT DISTINCT role FROM boss_agent_owner_login_sessions").all() as Array<{ role: string }>
      expect(distinctPrincipalRoles).toEqual([{ role: 'admin' }])
      expect(distinctSessionRoles).toEqual([{ role: 'admin' }])
      expect(storage.prepare(
        "SELECT COUNT(*) AS c FROM boss_agent_owner_principals WHERE role='owner'",
      ).get()).toEqual({ c: 0 })

      // 0033 display_name 随表重建完整保留
      const displayNames = storage.prepare(
        'SELECT user_id, display_name FROM boss_agent_owner_principals ORDER BY user_id',
      ).all() as Array<{ user_id: string; display_name: string | null }>
      expect(displayNames).toEqual([
        { user_id: 'u1', display_name: null },
        { user_id: 'u2', display_name: '二号管理员' },
        { user_id: 'u3', display_name: '跨租户用户' },
      ])

      // 登录会话索引重建
      const indexes = storage
        .prepare("PRAGMA index_list('boss_agent_owner_login_sessions')").all() as Array<{ name: string }>
      expect(indexes.map((index) => index.name))
        .toContain('idx_owner_login_sessions_principal')

      // 回填后行可被新枚举的服务端查询命中
      const row = storage.prepare(
        "SELECT tenant_id, user_id, role FROM boss_agent_owner_login_sessions WHERE role='admin' AND session_id='s1'",
      ).get()
      expect(row).toEqual({ tenant_id: 't1', user_id: 'u1', role: 'admin' })
    } finally {
      storage.close()
    }
  })

  it('TEST-OMU-003 迁移幂等：二次执行零应用且版本行只登记一次', () => {
    const storage = openStorage()
    try {
      storage.runMigrations(ALL)
      expect(storage.runMigrations(ALL)).toBe(0)
      const versionRows = storage.prepare(
        'SELECT version, name FROM boss_agent_schema_migrations WHERE version=57',
      ).all()
      expect(versionRows).toEqual([{ version: 57, name: 'owner-rbac-two-roles' }])
    } finally {
      storage.close()
    }
  })
})

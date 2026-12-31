import { mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { BossAgentStorage } from '@boss-agent/storage'
import { loadMigrations } from '@boss-agent/storage/migrations'

const MIGRATIONS = loadMigrations(fileURLToPath(new URL('../../storage/migrations/', import.meta.url)))

describe('BossAgentStorage 与迁移', () => {
  let dbPath: string
  let storage: BossAgentStorage

  beforeEach(() => {
    dbPath = join(mkdtempSync(join(tmpdir(), 'boss-agent-db-')), 'boss-agent.db')
    storage = BossAgentStorage.open(dbPath)
  })
  afterEach(() => {
    storage.close()
    rmSync(dbPath, { force: true })
  })

  function migrate(): number {
    return storage.runMigrations(MIGRATIONS)
  }

  it('首次迁移建表，重复执行幂等', () => {
    expect(migrate()).toBe(MIGRATIONS.length)
    expect(migrate()).toBe(0)
    const version = storage.prepare<{ version: number }>('SELECT MAX(version) AS version FROM boss_agent_schema_migrations').get()
    expect(version?.version).toBe(MIGRATIONS.at(-1)?.version)
  })

  it('迁移失败整体回滚（坏 SQL 不落半套表）', () => {
    expect(() =>
      storage.runMigrations([{ version: 99, name: 'broken', sql: 'CREATE TABLE x(a); INSERT INTO missing_table VALUES (1);' }]),
    ).toThrow()
    expect(storage.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='x'").get()).toBeUndefined()
  })

  it('事务回滚：中途异常不留数据', () => {
    migrate()
    expect(() =>
      storage.transaction((tx) => {
        tx.prepare("INSERT INTO boss_agent_tasks (task_id, call_id, root_call_id, subject, tenant, tool_name, status, created_at) VALUES ('t1','c1','r1','u','te','tool','running','2026-01-01')").run()
        throw new Error('boom')
      }),
    ).toThrow('boom')
    expect(storage.prepare('SELECT COUNT(*) c FROM boss_agent_tasks').get() as { c: number }).toMatchObject({ c: 0 })
  })

  it('审计表 UPDATE/DELETE 被触发器拒绝，INSERT 正常', () => {
    migrate()
    storage.prepare(
      `INSERT INTO boss_agent_audit_events (event_id, seq, kind, at, subject, tool_name, call_id, root_call_id)
       VALUES ('e1', 1, 'AUTHORIZED', '2026-01-01', 'u', 'tool', 'c1', 'r1')`,
    ).run()
    expect(() => storage.prepare('UPDATE boss_agent_audit_events SET kind = ?').run('X')).toThrow(/append-only/)
    expect(() => storage.prepare('DELETE FROM boss_agent_audit_events').run()).toThrow(/append-only/)
    expect(storage.prepare('SELECT COUNT(*) c FROM boss_agent_audit_events').get() as { c: number }).toMatchObject({ c: 1 })
  })

  it('数据库文件以 0600 创建（非 umask 默认 0644）', () => {
    const mode = statSync(dbPath).mode & 0o777
    expect(mode).toBe(0o600)
  })

  it('嵌套目录自动创建，文件以 0600 打开', () => {
    const nested = join(dirname(dbPath), 'sub', 'boss-agent.db')
    const s = BossAgentStorage.open(nested)
    s.close()
    expect(statSync(nested).mode & 0o777).toBe(0o600)
  })
})

import { mkdtempSync, rmSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { BossAgentStorage } from '@boss-agent/storage'
import { loadMigrations } from '@boss-agent/storage/migrations'

const migrationsDir = new URL('../../storage/migrations/', import.meta.url).pathname

describe('0002 request_id：旧库升级与 append-only 保持', () => {
  let dir: string
  let dbPath: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'boss-agent-mig2-'))
    dbPath = join(dir, 'boss-agent.db')
  })
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  it('仅有 0001 的旧库自动升级到 0002：旧审计数据可读且 request_id 为 NULL', () => {
    // 模拟旧版本库：只跑 0001（不含 0002/0003）
    const old = BossAgentStorage.open(dbPath)
    expect(old.runMigrations(loadMigrations(migrationsDir).filter((m) => m.version === 1))).toBe(1)
    old.exec(`INSERT INTO boss_agent_tasks
      (task_id, call_id, root_call_id, session_id, subject, tenant, tool_name, status, idempotency_key, failure_reason, created_at, ended_at)
      VALUES ('t1','c1','r1','s1','emp-old','t-dev','boss_agent_query_stock','succeeded',NULL,NULL,'2026-01-01T00:00:00.000Z','2026-01-01T00:00:01.000Z')`)
    old.exec(`INSERT INTO boss_agent_audit_events
      (event_id, task_id, seq, kind, at, subject, tenant, tool_name, call_id, root_call_id, session_id, deny_code, message, arguments_snapshot, arguments_hash)
      VALUES ('e1','t1',1,'AUTHORIZED','2026-01-01T00:00:00.000Z','emp-old','t-dev','boss_agent_query_stock','c1','r1','s1',NULL,NULL,NULL,NULL)`)
    old.close()

    // 重新打开（模拟升级重启）：只应用 0002（本用例专门验证 0001→0002 单步）
    const all = loadMigrations(migrationsDir)
    const upgraded = BossAgentStorage.open(dbPath)
    expect(upgraded.runMigrations(all.filter((m) => m.version === 2))).toBe(1)
    expect(upgraded.runMigrations(all.filter((m) => m.version === 2))).toBe(0)

    const row = upgraded
      .prepare<{ subject: string; request_id: string | null }>(
        'SELECT subject, request_id FROM boss_agent_audit_events WHERE call_id = ?',
      )
      .get('c1')
    expect(row?.subject).toBe('emp-old')
    expect(row?.request_id).toBeNull()

    // 升级后可写入带 request_id 的新事件
    upgraded.exec(`INSERT INTO boss_agent_audit_events
      (event_id, task_id, seq, kind, at, subject, tenant, tool_name, call_id, root_call_id, session_id, deny_code, message, arguments_snapshot, arguments_hash, request_id)
      VALUES ('e2','t1',2,'TOOL_SUCCEEDED','2026-01-02T00:00:00.000Z','emp-old','t-dev','boss_agent_query_stock','c1','r1','s1',NULL,NULL,NULL,NULL,'req-xyz')`)
    const fresh = upgraded
      .prepare<{ request_id: string | null }>('SELECT request_id FROM boss_agent_audit_events WHERE event_id = ?')
      .get('e2')
    expect(fresh?.request_id).toBe('req-xyz')
    upgraded.close()
  })

  it('append-only 触发器在升级后仍然生效（UPDATE/DELETE 被拒绝）', () => {
    const storage = BossAgentStorage.open(dbPath)
    storage.runMigrations(loadMigrations(migrationsDir))
    storage.exec(`INSERT INTO boss_agent_tasks
      (task_id, call_id, root_call_id, session_id, subject, tenant, tool_name, status, idempotency_key, failure_reason, created_at, ended_at)
      VALUES ('t1','c1','r1','s1','u','t','boss_agent_query_stock','succeeded',NULL,NULL,'2026-01-01T00:00:00.000Z',NULL)`)
    storage.exec(`INSERT INTO boss_agent_audit_events
      (event_id, task_id, seq, kind, at, subject, tenant, tool_name, call_id, root_call_id, session_id, deny_code, message, arguments_snapshot, arguments_hash, request_id)
      VALUES ('e1','t1',1,'AUTHORIZED','2026-01-01T00:00:00.000Z','u','t','boss_agent_query_stock','c1','r1','s1',NULL,NULL,NULL,NULL,'r1')`)
    expect(() => storage.exec("UPDATE boss_agent_audit_events SET request_id='forged' WHERE event_id='e1'")).toThrow(/append-only/)
    expect(() => storage.exec("DELETE FROM boss_agent_audit_events WHERE event_id='e1'")).toThrow(/append-only/)
    storage.close()
  })

  it('迁移文件内容确认包含 ADD COLUMN 与索引', () => {
    const sql = readFileSync(join(migrationsDir, '0002-audit-request-id.sql'), 'utf8')
    expect(sql).toMatch(/ALTER TABLE boss_agent_audit_events ADD COLUMN request_id/)
    expect(sql).toMatch(/idx_audit_request/)
  })
})

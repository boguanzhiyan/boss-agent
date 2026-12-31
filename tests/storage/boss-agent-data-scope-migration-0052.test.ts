import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { BossAgentStorage } from '@boss-agent/storage'
import { loadMigrations } from '@boss-agent/storage/migrations'

const migrationsDir = fileURLToPath(new URL('../../storage/migrations/', import.meta.url))
const ALL = loadMigrations(migrationsDir)
const directories: string[] = []

afterEach(() => {
  while (directories.length) rmSync(directories.pop()!, { recursive: true, force: true })
})

function openStorage(): BossAgentStorage {
  const dir = mkdtempSync(join(tmpdir(), 'm0052-'))
  directories.push(dir)
  return BossAgentStorage.open(join(dir, 'owner.db'))
}

function insertButler(storage: BossAgentStorage, version: number, scopes: string): void {
  storage.prepare(
    `INSERT INTO boss_agent_owner_employee_definitions
      (tenant_id,employee_id,version,name,description,persona,avatar,skills_json,connection_ids_json,
       tools_json,scopes_json,status,created_at)
     VALUES ('tenant-r1','ai-butler',?,'Boss Agent','desc','persona','BA','["analysis"]',
       '["boss-agent-erp-pg","retail-mysql"]','["connection.query","data.analyze"]',?,'published','2026-11-28T00:00:00.000Z')`,
  ).run(version, scopes)
}

describe('迁移 0052：Boss Agent 行级范围管理版本', () => {
  it('从缺 butler.status 的已发布版本复制出新版本，并保留旧版本和数据范围', () => {
    const storage = openStorage()
    try {
      storage.runMigrations(ALL.filter(migration => migration.version < 52))
      insertButler(storage, 4, '["boss-agent-erp-pg:read","metrics:read","retail-mysql:read"]')

      expect(storage.runMigrations(ALL.filter(migration => migration.version === 52))).toBe(1)
      const rows = storage.prepare(
        `SELECT version, tools_json, scopes_json, status FROM boss_agent_owner_employee_definitions
          WHERE tenant_id='tenant-r1' AND employee_id='ai-butler' ORDER BY version`,
      ).all() as Array<{ version: number; tools_json: string; scopes_json: string; status: string }>
      expect(rows.map(row => row.version)).toEqual([4, 5])
      expect(rows[0]!.scopes_json).toBe('["boss-agent-erp-pg:read","metrics:read","retail-mysql:read"]')
      const next = rows[1]!
      expect(next.status).toBe('published')
      expect(JSON.parse(next.scopes_json)).toEqual(expect.arrayContaining([
        'butler.connection.draft', 'butler.employee.draft', 'butler.connection.bind',
        'butler.status', 'butler.task.dispatch',
        'boss-agent-erp-pg:read', 'metrics:read', 'retail-mysql:read',
      ]))
      expect(JSON.parse(next.tools_json)).toEqual(expect.arrayContaining([
        'connection.query', 'data.analyze',
        'boss_agent_butler_data_scope_draft', 'boss_agent_butler_data_scope_publish', 'boss_agent_butler_data_scope_revoke',
      ]))
      // 0053–0056 是后续既有演进迁移；0052 只验证自身幂等即可。
      expect(storage.runMigrations(ALL.filter(migration => migration.version <= 52))).toBe(0)
    } finally {
      storage.close()
    }
  })

  it('已有下一版本或新版本已有 butler.status 时不重复插入', () => {
    const storage = openStorage()
    try {
      storage.runMigrations(ALL.filter(migration => migration.version < 52))
      insertButler(storage, 4, '["retail-mysql:read"]')
      insertButler(storage, 5, '["retail-mysql:read","butler.status"]')

      expect(storage.runMigrations(ALL.filter(migration => migration.version === 52))).toBe(1)
      expect(storage.prepare(
        "SELECT COUNT(*) AS c FROM boss_agent_owner_employee_definitions WHERE tenant_id='tenant-r1' AND employee_id='ai-butler'",
      ).get()).toEqual({ c: 2 })
    } finally {
      storage.close()
    }
  })
})

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { BossAgentStorage } from '@boss-agent/storage'
import { loadMigrations } from '@boss-agent/storage/migrations'

const migrationsDir = fileURLToPath(new URL('../../storage/migrations/', import.meta.url))
const directories: string[] = []

afterEach(() => {
  while (directories.length) rmSync(directories.pop()!, { recursive: true, force: true })
})

function insertButler(storage: BossAgentStorage, tenant: string, toolsJson: string, scopesJson: string): void {
  storage.prepare(
    `INSERT INTO boss_agent_owner_employee_definitions
      (tenant_id,employee_id,version,name,persona,skills_json,connection_ids_json,
       tools_json,scopes_json,status,created_at)
     VALUES (?,'ai-butler',1,'Butler','persona','[]','[]',?,?,'published','now')`,
  ).run(tenant, toolsJson, scopesJson)
}

function insertSnapshot(storage: BossAgentStorage, tenant: string, snapshotJson: string): void {
  storage.prepare(
    `INSERT INTO boss_agent_owner_employee_projections
      (tenant_id,employee_definition_id,employee_definition_version,preset_id,snapshot_json,projected_at)
     VALUES (?,'ai-butler',1,'standard',?,'now')`,
  ).run(tenant, snapshotJson)
}

const EXPECTED_TOOLS = [
  'butler.connection.draft', 'butler.employee.draft', 'butler.connection.bind',
  'butler.status', 'butler.task.dispatch',
  'connection.query', 'data.analyze',
  // W5.3：知识四件中只读两件进 butler 目录；write 两件（ingest/retry）按
  // v0.2 §8.4 不进默认集（需要时经员工配置界面显式加 scope 授予）。
  'knowledge.search', 'knowledge.read',
]
const EXPECTED_SCOPES = [
  'butler.connection.draft', 'butler.employee.draft', 'butler.connection.bind',
  'butler.status', 'butler.task.dispatch',
  'knowledge.search', 'knowledge.read',
]

describe('migration 0044 butler knowledge tools', () => {
  it('fills knowledge.search/read into butler tools+scopes and syncs projections, idempotent', () => {
    const directory = mkdtempSync(join(tmpdir(), 'boss-agent-owner-kb-tools-'))
    directories.push(directory)
    const storage = BossAgentStorage.open(join(directory, 'owner.db'))
    try {
      storage.runMigrations(loadMigrations(migrationsDir).filter(migration => migration.version <= 43))
      // Shape 1: post-0025 butler（2026-11-20 演示库实态）——无 knowledge.*
      insertButler(storage, 'tenant',
        '["butler.connection.draft","butler.employee.draft","butler.connection.bind","butler.status","butler.task.dispatch","connection.query","data.analyze"]',
        '["butler.connection.draft","butler.employee.draft","butler.connection.bind","butler.status","butler.task.dispatch"]')
      // Shape 2: 更老形态（scopes 缺 connection.query 等工具面）——只补 knowledge.*
      // 不重排既有字段
      insertButler(storage, 'tenant-2', '["connection.query","data.analyze"]', '["task.report"]')
      // Expert: 绝不动（readOnlyTools 白名单与独立 scopes 不受迁移波及）
      storage.prepare(
        `INSERT INTO boss_agent_owner_employee_definitions
          (tenant_id,employee_id,version,name,persona,skills_json,connection_ids_json,
           tools_json,scopes_json,status,created_at)
         VALUES ('tenant','finance-expert',1,'Finance','persona','[]','[]',
           '["connection.query","data.analyze"]','["task.report"]','published','now')`,
      ).run()
      insertSnapshot(storage, 'tenant', '{"tools":["connection.query","data.analyze"],"scopes":["butler.status"]}')
      insertSnapshot(storage, 'tenant-2', '{"tools":[],"scopes":[]}')
      storage.prepare(
        `INSERT INTO boss_agent_owner_employee_projections
          (tenant_id,employee_definition_id,employee_definition_version,preset_id,snapshot_json,projected_at)
         VALUES ('tenant','finance-expert',1,'standard','{"tools":["connection.query","data.analyze"],"scopes":["task.report"]}','now')`,
      ).run()

      const migrations = loadMigrations(migrationsDir).filter(migration => migration.version <= 44)
      expect(storage.runMigrations(migrations)).toBe(1)
      expect(storage.runMigrations(migrations)).toBe(0)

      const rows = storage.prepare<{ tenant_id: string; tools_json: string; scopes_json: string }>(
        "SELECT tenant_id,tools_json,scopes_json FROM boss_agent_owner_employee_definitions WHERE employee_id='ai-butler'",
      ).all()
      const shape1 = rows.find(row => row.tenant_id === 'tenant')!
      const shape2 = rows.find(row => row.tenant_id === 'tenant-2')!
      expect(JSON.parse(shape1.tools_json)).toEqual(EXPECTED_TOOLS)
      expect(JSON.parse(shape1.scopes_json)).toEqual(EXPECTED_SCOPES)
      // 形态 2 同样落到统一目标态（迁移是收敛到单一 butler 形态，非增量拼接）
      expect(JSON.parse(shape2.tools_json)).toEqual(EXPECTED_TOOLS)
      expect(JSON.parse(shape2.scopes_json)).toEqual(EXPECTED_SCOPES)
      // write 工具永不进默认集
      for (const row of [shape1, shape2]) {
        expect(row.tools_json).not.toContain('knowledge.ingest')
        expect(row.scopes_json).not.toContain('knowledge.ingest')
        expect(row.tools_json).not.toContain('knowledge.retry')
        expect(row.scopes_json).not.toContain('knowledge.retry')
      }
      // Expert 不动
      const expert = storage.prepare<{ tools_json: string; scopes_json: string }>(
        "SELECT tools_json,scopes_json FROM boss_agent_owner_employee_definitions WHERE employee_id='finance-expert'",
      ).get()!
      expect(expert).toEqual({
        tools_json: '["connection.query","data.analyze"]',
        scopes_json: '["task.report"]',
      })

      // 投影快照同步：butler 两行 tools+scopes 均含 knowledge.*；expert 快照不动
      const projections = storage.prepare<{ tenant_id: string; employee_definition_id: string; snapshot_json: string }>(
        'SELECT tenant_id,employee_definition_id,snapshot_json FROM boss_agent_owner_employee_projections',
      ).all()
      const butlerSnapshots = projections.filter(p => p.employee_definition_id === 'ai-butler')
        .map(p => JSON.parse(p.snapshot_json) as { tools: string[]; scopes: string[] })
      expect(butlerSnapshots).toHaveLength(2)
      for (const snapshot of butlerSnapshots) {
        expect(snapshot.tools).toEqual(EXPECTED_TOOLS)
        expect(snapshot.scopes).toEqual(EXPECTED_SCOPES)
      }
      const expertSnapshot = JSON.parse(
        projections.find(p => p.employee_definition_id === 'finance-expert')!.snapshot_json,
      ) as { tools: string[]; scopes: string[] }
      expect(expertSnapshot).toEqual({ tools: ['connection.query', 'data.analyze'], scopes: ['task.report'] })
    } finally {
      storage.close()
    }
  })

  it('leaves draft butler rows and already-migrated rows untouched (NOT LIKE guard)', () => {
    const directory = mkdtempSync(join(tmpdir(), 'boss-agent-owner-kb-tools-guard-'))
    directories.push(directory)
    const storage = BossAgentStorage.open(join(directory, 'owner.db'))
    try {
      storage.runMigrations(loadMigrations(migrationsDir).filter(migration => migration.version <= 43))
      // draft 状态不迁移（迁移只收敛 published）
      storage.prepare(
        `INSERT INTO boss_agent_owner_employee_definitions
          (tenant_id,employee_id,version,name,persona,skills_json,connection_ids_json,
           tools_json,scopes_json,status,created_at)
         VALUES ('tenant','ai-butler',2,'Butler','persona','[]','[]','["butler.status"]','[]','draft','now')`,
      ).run()
      storage.runMigrations(loadMigrations(migrationsDir).filter(migration => migration.version <= 44))
      const draft = storage.prepare<{ tools_json: string; scopes_json: string; status: string }>(
        "SELECT tools_json,scopes_json,status FROM boss_agent_owner_employee_definitions WHERE employee_id='ai-butler' AND status='draft'",
      ).get()!
      expect(draft).toEqual({ tools_json: '["butler.status"]', scopes_json: '[]', status: 'draft' })
    } finally {
      storage.close()
    }
  })
})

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

function insertButler(storage: BossAgentStorage, toolsJson: string, scopesJson: string): void {
  storage.prepare(
    `INSERT INTO boss_agent_owner_employee_definitions
      (tenant_id,employee_id,version,name,persona,skills_json,connection_ids_json,
       tools_json,scopes_json,status,created_at)
     VALUES ('tenant','ai-butler',1,'Butler','persona','[]','[]',?,?,'published','now')`,
  ).run(toolsJson, scopesJson)
}

function insertSnapshot(storage: BossAgentStorage, snapshotJson: string): void {
  storage.prepare(
    `INSERT INTO boss_agent_owner_employee_projections
      (tenant_id,employee_definition_id,employee_definition_version,preset_id,snapshot_json,projected_at)
     VALUES ('tenant','ai-butler',1,'standard',?,'now')`,
  ).run(snapshotJson)
}

describe('migration 0025 butler task dispatch tools', () => {
  it('fills the tools/scopes dispatch gap for every pre-0025 butler shape and syncs projections', () => {
    const directory = mkdtempSync(join(tmpdir(), 'boss-agent-owner-butler-dispatch-'))
    directories.push(directory)
    const storage = BossAgentStorage.open(join(directory, 'owner.db'))
    try {
      storage.runMigrations(loadMigrations(migrationsDir).filter(migration => migration.version <= 23))
      // Shape 1: pre-0024 butler — 0024 repaired scopes but short-circuited its
      // own tools UPDATE (scopes NOT LIKE guard), leaving tools without dispatch.
      insertButler(storage, '["butler.connection.draft","butler.employee.draft","butler.connection.bind","butler.status"]',
        '["butler.connection.draft","butler.employee.draft","butler.connection.bind","butler.status","butler.task.dispatch"]')
      // Shape 2: post-0024 initializeOwner butler — neither field has dispatch.
      storage.prepare(
        `INSERT INTO boss_agent_owner_employee_definitions
          (tenant_id,employee_id,version,name,persona,skills_json,connection_ids_json,
           tools_json,scopes_json,status,created_at)
         VALUES ('tenant-2','ai-butler',1,'Butler','persona','[]','[]',
           '["butler.connection.draft","butler.employee.draft","butler.connection.bind","butler.status"]','[]','published','now')`,
      ).run()
      // Shape 3: expert must stay untouched (readOnlyTools whitelist intact).
      storage.prepare(
        `INSERT INTO boss_agent_owner_employee_definitions
          (tenant_id,employee_id,version,name,persona,skills_json,connection_ids_json,
           tools_json,scopes_json,status,created_at)
         VALUES ('tenant','finance-expert',1,'Finance','persona','[]','[]',
           '["connection.query","data.analyze"]','["task.report"]','published','now')`,
      ).run()
      insertSnapshot(storage, '{"tools":["butler.connection.draft","butler.employee.draft","butler.connection.bind","butler.status"],"scopes":[]}')
      storage.prepare(
        `INSERT INTO boss_agent_owner_employee_projections
          (tenant_id,employee_definition_id,employee_definition_version,preset_id,snapshot_json,projected_at)
         VALUES ('tenant-2','ai-butler',1,'standard','{"tools":[],"scopes":["butler.task.dispatch"]}','now')`,
      ).run()
      storage.prepare(
        `INSERT INTO boss_agent_owner_employee_projections
          (tenant_id,employee_definition_id,employee_definition_version,preset_id,snapshot_json,projected_at)
         VALUES ('tenant','finance-expert',1,'standard','{"tools":["connection.query","data.analyze"],"scopes":["task.report"]}','now')`,
      ).run()

      const migrations = loadMigrations(migrationsDir).filter(migration => migration.version <= 25)
      expect(storage.runMigrations(migrations)).toBe(2)
      expect(storage.runMigrations(migrations)).toBe(0)

      const rows = storage.prepare<{ tenant_id: string; employee_id: string; tools_json: string; scopes_json: string }>(
        "SELECT tenant_id,employee_id,tools_json,scopes_json FROM boss_agent_owner_employee_definitions WHERE employee_id='ai-butler'",
      ).all()
      const butlerButler = rows.find(row => row.tenant_id === 'tenant')!
      const postInit = rows.find(row => row.tenant_id === 'tenant-2')!
      const expectedTools = '["butler.connection.draft","butler.employee.draft","butler.connection.bind","butler.status","butler.task.dispatch"]'
      // Both butler shapes end with dispatch on tools.
      expect(butlerButler.tools_json).toBe(expectedTools)
      expect(postInit.tools_json).toBe(expectedTools)
      // Shape 1 keeps its repaired scopes; shape 2's scopes were already
      // repaired by 0024 (its NOT LIKE guard matches '[]'), 0025 only fills
      // the tools gap. Both carry the dispatch scope.
      expect(JSON.parse(butlerButler.scopes_json)).toContain('butler.task.dispatch')
      expect(JSON.parse(postInit.scopes_json)).toContain('butler.task.dispatch')
      // Expert untouched.
      const expert = storage.prepare<{ tools_json: string; scopes_json: string }>(
        "SELECT tools_json,scopes_json FROM boss_agent_owner_employee_definitions WHERE employee_id='finance-expert'",
      ).get()!
      expect(expert).toEqual({
        tools_json: '["connection.query","data.analyze"]',
        scopes_json: '["task.report"]',
      })
      // Projection snapshots: tools filled wherever dispatch was missing,
      // scopes filled where empty; the expert snapshot untouched.
      const projections = storage.prepare<{ employee_definition_id: string; snapshot_json: string }>(
        'SELECT employee_definition_id,snapshot_json FROM boss_agent_owner_employee_projections ORDER BY rowid',
      ).all()
      const butlerSnapshots = projections.filter(p => p.employee_definition_id === 'ai-butler')
        .map(p => JSON.parse(p.snapshot_json) as { tools: string[]; scopes: string[] })
      expect(butlerSnapshots).toHaveLength(2)
      for (const snapshot of butlerSnapshots) {
        expect(snapshot.tools).toContain('butler.task.dispatch')
        expect(snapshot.scopes).toContain('butler.task.dispatch')
      }
      const expertSnapshot = JSON.parse(
        projections.find(p => p.employee_definition_id === 'finance-expert')!.snapshot_json,
      ) as { tools: string[]; scopes: string[] }
      expect(expertSnapshot).toEqual({ tools: ['connection.query', 'data.analyze'], scopes: ['task.report'] })
    } finally {
      storage.close()
    }
  })
})

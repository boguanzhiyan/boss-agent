import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { BossAgentStorage } from '@boss-agent/storage'
import { loadMigrations } from '@boss-agent/storage/migrations'

const migrationsDir = fileURLToPath(new URL('../../storage/migrations/', import.meta.url))
const directories: string[] = []
const tools = '["butler.connection.draft","butler.employee.draft","butler.connection.bind","butler.status"]'

afterEach(() => {
  while (directories.length) rmSync(directories.pop()!, { recursive: true, force: true })
})

describe('migration 0022 owner butler runtime projection', () => {
  it('repairs published butler versions already migrated past 0020', () => {
    const directory = mkdtempSync(join(tmpdir(), 'boss-agent-owner-butler-runtime-projection-'))
    directories.push(directory)
    const storage = BossAgentStorage.open(join(directory, 'owner.db'))
    try {
      const migrations = loadMigrations(migrationsDir)
      const targetMigrations = migrations.filter((migration) => migration.version <= 22)
      storage.runMigrations(migrations.filter(migration => migration.version <= 20))
      storage.prepare(
        `INSERT INTO boss_agent_owner_employee_definitions
          (tenant_id,employee_id,version,name,persona,skills_json,connection_ids_json,
           tools_json,scopes_json,status,created_at)
         VALUES
          ('tenant','ai-butler',1,'Butler','persona','[\"analysis\"]','[]',
            '[]','[]','published','now'),
          ('tenant','ai-butler',2,'Butler','persona','[\"analysis\"]','[\"metrics\"]',
            '[]','[]','published','now')`,
      ).run()
      storage.prepare(
        `INSERT INTO boss_agent_owner_employee_projections
          (tenant_id,employee_definition_id,employee_definition_version,preset_id,snapshot_json,projected_at)
         VALUES ('tenant','ai-butler',1,'standard','{\"tools\":[]}','now')`,
      ).run()
      expect(storage.runMigrations(targetMigrations)).toBe(
        targetMigrations.filter((migration) => migration.version > 20).length,
      )
      expect(storage.runMigrations(targetMigrations)).toBe(0)
      expect(storage.prepare(
        `SELECT tools_json FROM boss_agent_owner_employee_definitions WHERE employee_id='ai-butler' ORDER BY version`,
      ).all()).toEqual([{ tools_json: tools }, { tools_json: tools }])
      const projections = storage.prepare(
        `SELECT employee_definition_version, snapshot_json FROM boss_agent_owner_employee_projections
         WHERE employee_definition_id='ai-butler' ORDER BY employee_definition_version`,
      ).all() as Array<{ employee_definition_version: number; snapshot_json: string }>
      expect(projections).toHaveLength(2)
      for (const projection of projections) {
        expect(JSON.parse(projection.snapshot_json)).toMatchObject({ tools: JSON.parse(tools) })
      }
    } finally {
      storage.close()
    }
  })
})

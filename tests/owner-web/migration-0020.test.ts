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

describe('migration 0020 owner butler native tools', () => {
  it('updates only the built-in butler definition and projection', () => {
    const directory = mkdtempSync(join(tmpdir(), 'boss-agent-owner-butler-tools-migration-'))
    directories.push(directory)
    const storage = BossAgentStorage.open(join(directory, 'owner.db'))
    try {
      const migrations = loadMigrations(migrationsDir)
      storage.runMigrations(migrations.filter(migration => migration.version <= 19))
      storage.prepare(
        `INSERT INTO boss_agent_owner_employee_definitions
          (tenant_id,employee_id,version,name,persona,skills_json,connection_ids_json,
           tools_json,scopes_json,status,created_at)
         VALUES
          ('tenant','ai-butler',1,'Butler','persona','[\"analysis\"]','[]','[]','[]','published','now'),
          ('tenant','custom',1,'Custom','persona','[\"analysis\"]','[]','[]','[]','published','now')`,
      ).run()
      storage.prepare(
        `INSERT INTO boss_agent_owner_employee_projections
          (tenant_id,employee_definition_id,employee_definition_version,preset_id,snapshot_json,projected_at)
         VALUES ('tenant','ai-butler',1,'preset','{\"tools\":[]}', 'now')`,
      ).run()
      const targetMigrations = migrations.filter(migration => migration.version <= 21)
      expect(storage.runMigrations(targetMigrations)).toBe(
        targetMigrations.filter((migration) => migration.version > 19).length,
      )
      expect(storage.runMigrations(targetMigrations)).toBe(0)
      expect(storage.prepare(
        'SELECT tools_json FROM boss_agent_owner_employee_definitions WHERE employee_id=\'ai-butler\'',
      ).get()).toMatchObject({ tools_json: '["butler.connection.draft","butler.employee.draft","butler.connection.bind","butler.status"]' })
      expect(storage.prepare(
        'SELECT tools_json FROM boss_agent_owner_employee_definitions WHERE employee_id=\'custom\'',
      ).get()).toMatchObject({ tools_json: '[]' })
      expect(storage.prepare('SELECT snapshot_json FROM boss_agent_owner_employee_projections').get())
        .toMatchObject({ snapshot_json: '{"tools":["butler.connection.draft","butler.employee.draft","butler.connection.bind","butler.status"]}' })
    } finally {
      storage.close()
    }
  })
})

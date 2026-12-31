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

describe('migration 0019 owner session workspace', () => {
  it('adds workspace binding without rewriting existing employee sessions', () => {
    const directory = mkdtempSync(join(tmpdir(), 'boss-agent-owner-workspace-migration-'))
    directories.push(directory)
    const storage = BossAgentStorage.open(join(directory, 'owner.db'))
    try {
      const migrations = loadMigrations(migrationsDir)
      storage.runMigrations(migrations.filter(migration => migration.version <= 18))
      storage.prepare(
        `INSERT INTO boss_agent_owner_employee_sessions
          (employee_session_id,harness_session_id,previous_harness_session_id,tenant_id,user_id,
           employee_definition_id,employee_definition_version,preset_id,runtime_generation,
           profile_version,harness_commit,state,created_at,updated_at)
         VALUES ('employee-session','native-session',NULL,'tenant','owner','ai-butler',1,
           'preset','generation','profile','commit','active','now','now')`,
      ).run()
      expect(storage.runMigrations(migrations)).toBe(migrations.filter((migration) => migration.version > 18).length)
      expect(storage.runMigrations(migrations)).toBe(0)
      expect(storage.prepare(
        'SELECT harness_session_id,workspace_id FROM boss_agent_owner_employee_sessions',
      ).get()).toEqual({ harness_session_id: 'native-session', workspace_id: null })
    } finally {
      storage.close()
    }
  })
})

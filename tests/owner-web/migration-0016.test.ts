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

describe('migration 0016 owner runtime', () => {
  it('persists hashed login sessions, employee mappings and single-use ticket constraints', () => {
    const directory = mkdtempSync(join(tmpdir(), 'boss-agent-owner-runtime-migration-'))
    directories.push(directory)
    const storage = BossAgentStorage.open(join(directory, 'owner.db'))
    try {
      const migrations = loadMigrations(migrationsDir)
      expect(storage.runMigrations(migrations)).toBe(migrations.length)
      expect(storage.runMigrations(migrations)).toBe(0)
      storage.prepare(
        `INSERT INTO boss_agent_owner_employee_sessions
          (employee_session_id,harness_session_id,tenant_id,user_id,employee_definition_id,
           employee_definition_version,preset_id,runtime_generation,profile_version,harness_commit,
           state,created_at,updated_at)
         VALUES ('employee-session','native-session','tenant','owner','employee',1,'preset','generation',
                 'profile','commit','active','now','now')`,
      ).run()
      expect(() => storage.prepare(
        `INSERT INTO boss_agent_owner_employee_sessions
          (employee_session_id,harness_session_id,tenant_id,user_id,employee_definition_id,
           employee_definition_version,preset_id,runtime_generation,profile_version,harness_commit,
           state,created_at,updated_at)
         VALUES ('other-employee-session','native-session','tenant','owner','employee',1,'preset','generation',
                 'profile','commit','active','now','now')`,
      ).run()).toThrow(/UNIQUE/u)
      const tables = storage.prepare<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'boss_agent_owner_%' ORDER BY name",
      ).all().map((row) => row.name)
      expect(tables).toContain('boss_agent_owner_login_sessions')
      expect(tables).toContain('boss_agent_owner_capability_tickets')
    } finally {
      storage.close()
    }
  })
})

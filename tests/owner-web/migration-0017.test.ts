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

describe('migration 0017 owner capability policy', () => {
  it('persists independent capability approval and skill state', () => {
    const directory = mkdtempSync(join(tmpdir(), 'boss-agent-owner-policy-migration-'))
    directories.push(directory)
    const storage = BossAgentStorage.open(join(directory, 'owner.db'))
    try {
      const migrations = loadMigrations(migrationsDir)
      expect(storage.runMigrations(migrations)).toBe(migrations.length)
      expect(storage.runMigrations(migrations)).toBe(0)
      storage.prepare(
        `INSERT INTO boss_agent_owner_capability_current_policy
          (tenant_id,user_id,employee_id,connection_id,scope,active,updated_at)
         VALUES ('tenant','owner','employee','connection','scope',1,'now')`,
      ).run()
      expect(() => storage.prepare(
        `INSERT INTO boss_agent_owner_capability_current_policy
          (tenant_id,user_id,employee_id,connection_id,scope,active,updated_at)
         VALUES ('tenant','owner','employee','connection','scope',2,'now')`,
      ).run()).toThrow(/CHECK/u)
      const tables = storage.prepare<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'boss_agent_owner_%' ORDER BY name",
      ).all().map((row) => row.name)
      expect(tables).toContain('boss_agent_owner_capability_current_policy')
      expect(tables).toContain('boss_agent_owner_query_approvals')
      expect(tables).toContain('boss_agent_owner_skill_switches')
    } finally {
      storage.close()
    }
  })
})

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

describe('migration 0018 owner butler workflow', () => {
  it('persists butler drafts and delegations with immutable butler ownership', () => {
    const directory = mkdtempSync(join(tmpdir(), 'boss-agent-owner-butler-migration-'))
    directories.push(directory)
    const storage = BossAgentStorage.open(join(directory, 'owner.db'))
    try {
      const migrations = loadMigrations(migrationsDir)
      expect(storage.runMigrations(migrations)).toBe(migrations.length)
      expect(storage.runMigrations(migrations)).toBe(0)
      storage.prepare(
        `INSERT INTO boss_agent_owner_butler_drafts
          (draft_id,tenant_id,user_id,kind,resource_id,resource_version,payload_json,
           status,approval_id,created_by_butler,created_at,updated_at)
         VALUES ('draft','tenant','owner','employee.publish','employee',1,'{}','draft',NULL,1,'now','now')`,
      ).run()
      expect(() => storage.prepare(
        `INSERT INTO boss_agent_owner_butler_drafts
          (draft_id,tenant_id,user_id,kind,resource_id,resource_version,payload_json,
           status,approval_id,created_by_butler,created_at,updated_at)
         VALUES ('fake','tenant','owner','employee.publish','employee',1,'{}','draft',NULL,0,'now','now')`,
      ).run()).toThrow(/CHECK/u)
      const tables = storage.prepare<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'boss_agent_owner_butler_%' ORDER BY name",
      ).all().map((row) => row.name)
      expect(tables).toEqual([
        'boss_agent_owner_butler_delegations', 'boss_agent_owner_butler_draft_confirmations', 'boss_agent_owner_butler_drafts',
        'boss_agent_owner_butler_task_events', 'boss_agent_owner_butler_tasks',
      ])
    } finally {
      storage.close()
    }
  })
})

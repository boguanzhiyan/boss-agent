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

describe('migration 0021 owner butler draft confirmations', () => {
  it('binds each approved draft to one durable confirmation record', () => {
    const directory = mkdtempSync(join(tmpdir(), 'boss-agent-owner-butler-confirmation-migration-'))
    directories.push(directory)
    const storage = BossAgentStorage.open(join(directory, 'owner.db'))
    try {
      const migrations = loadMigrations(migrationsDir)
      storage.runMigrations(migrations.filter(migration => migration.version <= 20))
      storage.prepare(
        `INSERT INTO boss_agent_owner_butler_drafts
          (draft_id,tenant_id,user_id,kind,resource_id,resource_version,payload_json,
           status,approval_id,created_by_butler,created_at,updated_at)
         VALUES ('draft','tenant','owner','connection.enable','metrics',1,'{}','approved','approval',1,'now','now')`,
      ).run()
      storage.prepare(
        `INSERT INTO boss_agent_owner_confirmations
          (confirmation_id,tenant_id,user_id,action,resource_id,resource_version,
           parameter_hash,nonce_hash,actor_session_id,expires_at,status,created_at,approved_at,used_at)
         VALUES ('confirmation','tenant','owner','connection.enable','metrics',1,
           'hash','nonce','session','2999-01-01','used','now','now','now')`,
      ).run()
      const targetMigrations = migrations.filter(migration => migration.version <= 21)
      expect(storage.runMigrations(targetMigrations)).toBe(
        targetMigrations.filter((migration) => migration.version > 20).length,
      )
      expect(storage.runMigrations(targetMigrations)).toBe(0)
      storage.prepare(
        `INSERT INTO boss_agent_owner_butler_draft_confirmations
          (draft_id,confirmation_id,nonce_hash,actor_session_id,created_at)
         VALUES ('draft','confirmation','nonce','session','now')`,
      ).run()
      expect(() => storage.prepare(
        `INSERT INTO boss_agent_owner_butler_draft_confirmations
          (draft_id,confirmation_id,nonce_hash,actor_session_id,created_at)
         VALUES ('draft','confirmation','nonce','session','now')`,
      ).run()).toThrow(/UNIQUE/u)
    } finally {
      storage.close()
    }
  })
})

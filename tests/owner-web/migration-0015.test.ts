import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { BossAgentStorage } from '@boss-agent/storage'
import { loadMigrations } from '@boss-agent/storage/migrations'

const migrationsDir = fileURLToPath(new URL('../../storage/migrations/', import.meta.url))
const migrations = loadMigrations(migrationsDir)
const directories: string[] = []

afterEach(() => {
  while (directories.length) rmSync(directories.pop()!, { recursive: true, force: true })
})

function open() {
  const directory = mkdtempSync(join(tmpdir(), 'boss-agent-owner-migration-'))
  directories.push(directory)
  return BossAgentStorage.open(join(directory, 'migration.db'))
}

describe('migration 0015 owner web', () => {
  it('adds owner tables without changing existing audit facts and applies once', () => {
    const storage = open()
    try {
      storage.runMigrations(migrations.filter((migration) => migration.version <= 14))
      storage.prepare(
        `INSERT INTO boss_agent_tasks
          (task_id,call_id,root_call_id,subject,tenant,tool_name,status,created_at)
         VALUES ('task-1','call-1','call-1','owner-a','tenant-a','tool','succeeded','now')`,
      ).run()
      const ownerMigrations = migrations.filter((migration) => migration.version <= 15)
      expect(storage.runMigrations(ownerMigrations)).toBe(1)
      expect(storage.runMigrations(ownerMigrations)).toBe(0)
      expect(storage.prepare('SELECT status FROM boss_agent_tasks WHERE task_id=?').get('task-1'))
        .toEqual({ status: 'succeeded' })
      const tables = storage.prepare<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'boss_agent_owner_%' ORDER BY name",
      ).all().map((row) => row.name)
      expect(tables).toEqual([
        'boss_agent_owner_confirmations',
        'boss_agent_owner_connections',
        'boss_agent_owner_employee_definitions',
        'boss_agent_owner_messages',
        'boss_agent_owner_operations',
        'boss_agent_owner_principals',
      ])
    } finally {
      storage.close()
    }
  })

  it('enforces one draft per employee and valid confirmation transitions', () => {
    const storage = open()
    try {
      storage.runMigrations(migrations.filter((migration) => migration.version <= 15))
      const insertEmployee = (version: number, status: string) => storage.prepare(
        `INSERT INTO boss_agent_owner_employee_definitions
          (tenant_id,employee_id,version,name,persona,skills_json,connection_ids_json,
           tools_json,scopes_json,status,created_at)
         VALUES ('tenant-a','analyst',?,'Analyst','','[]','[]','[]','[]',?,'now')`,
      ).run(version, status)
      insertEmployee(1, 'draft')
      expect(() => insertEmployee(2, 'draft')).toThrow(/UNIQUE/u)
      insertEmployee(2, 'published')
      expect(() => storage.prepare(
        `INSERT INTO boss_agent_owner_confirmations
          (confirmation_id,tenant_id,user_id,action,resource_id,resource_version,
           parameter_hash,nonce_hash,actor_session_id,expires_at,status,created_at)
         VALUES ('confirmation-1','tenant-a','owner-a','connection.enable','metrics',1,
                 'parameter','nonce','session','later','used','now')`,
      ).run()).toThrow(/CHECK/u)
    } finally {
      storage.close()
    }
  })
})

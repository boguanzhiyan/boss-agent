import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { BossAgentStorage } from '@boss-agent/storage'
import { loadMigrations } from '@boss-agent/storage/migrations'

const migrationsDir = fileURLToPath(new URL('../../storage/migrations/', import.meta.url))
const ALL = loadMigrations(migrationsDir)
const directories: string[] = []

afterEach(() => {
  while (directories.length) rmSync(directories.pop()!, { recursive: true, force: true })
})

function openStorage(): BossAgentStorage {
  const dir = mkdtempSync(join(tmpdir(), 'plugin-instances-'))
  directories.push(dir)
  return BossAgentStorage.open(join(dir, 'owner.db'))
}

describe('迁移 0055/0056：用户级插件实例与确认卡动作', () => {
  it('创建用户私有实例表并支持重复执行迁移', () => {
    const storage = openStorage()
    try {
      expect(storage.runMigrations(ALL)).toBeGreaterThan(0)
      const columns = storage.prepare("PRAGMA table_info('boss_agent_user_plugin_instances')").all() as Array<{ name: string }>
      expect(columns.map(column => column.name)).toEqual(expect.arrayContaining([
        'tenant_id', 'user_id', 'instance_id', 'status', 'config_ref', 'credential_ref',
      ]))
      storage.prepare(
        `INSERT INTO boss_agent_user_plugin_instances
          (tenant_id,user_id,instance_id,package_name,version,source,status,installed_at,updated_at)
         VALUES ('t1','u1','i1','sample','1.0','registry','installed','2026-12-01T00:00:00.000Z','2026-12-01T00:00:00.000Z')`,
      ).run()
      expect(storage.runMigrations(ALL)).toBe(0)
      expect(storage.prepare('SELECT COUNT(*) AS c FROM boss_agent_user_plugin_instances').get()).toEqual({ c: 1 })
    } finally {
      storage.close()
    }
  })

  it('确认卡接受 plugin.* 动作且拒绝未知动作', () => {
    const storage = openStorage()
    try {
      storage.runMigrations(ALL)
      expect(() => storage.prepare(
        `INSERT INTO boss_agent_owner_confirmations
          (confirmation_id,tenant_id,user_id,action,resource_id,resource_version,
           parameter_hash,nonce_hash,confirmation_nonce,actor_session_id,expires_at,
           status,created_at,approved_at)
         VALUES ('c1','t1','u1','plugin.install','target',1,'h','h','n','s',
           '2099-01-01T00:00:00.000Z','approved','2026-12-01T00:00:00.000Z','2026-12-01T00:00:00.000Z')`,
      ).run()).not.toThrow()
      expect(() => storage.prepare(
        `INSERT INTO boss_agent_owner_confirmations
          (confirmation_id,tenant_id,user_id,action,resource_id,resource_version,
           parameter_hash,nonce_hash,confirmation_nonce,actor_session_id,expires_at,
           status,created_at,approved_at)
         VALUES ('c2','t1','u1','plugin.unknown','target',1,'h','h','n','s',
           '2099-01-01T00:00:00.000Z','approved','2026-12-01T00:00:00.000Z','2026-12-01T00:00:00.000Z')`,
      ).run()).toThrow()
    } finally {
      storage.close()
    }
  })
})

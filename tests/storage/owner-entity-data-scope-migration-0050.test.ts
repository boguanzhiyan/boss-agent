import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { BossAgentStorage } from '@boss-agent/storage'
import { loadMigrations } from '@boss-agent/storage/migrations'

/**
 * 迁移 0050：Owner 行级范围配置表。
 *
 * 阶段 B 只落存储：新表、合法值/空值/越界值、重复配置、租户隔离、旧库升级；
 * 不接入查询链路、不改已发布本体或现有数据。
 */

const migrationsDir = fileURLToPath(new URL('../../storage/migrations/', import.meta.url))
const ALL = loadMigrations(migrationsDir)
const directories: string[] = []

afterEach(() => {
  while (directories.length) rmSync(directories.pop()!, { recursive: true, force: true })
})

function openStorage(): BossAgentStorage {
  const dir = mkdtempSync(join(tmpdir(), 'm0050-'))
  directories.push(dir)
  return BossAgentStorage.open(join(dir, 'owner.db'))
}

function insertScope(
  storage: BossAgentStorage,
  overrides: Partial<{
    tenant: string
    user: string
    employee: string
    connection: string
    scopeName: string
    entity: string
    property: string
    values: string
    mode: string
    status: string
    version: number
  }> = {},
) {
  return storage
    .prepare(
      `INSERT INTO boss_agent_owner_entity_data_scope
        (tenant_id,user_id,employee_id,connection_id,capability_scope,entity_name,
         scope_property,scope_values_json,mode,status,source_ontology_version,published_by,updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    )
    .run(
      overrides.tenant ?? 'tenant-a',
      overrides.user ?? 'owner-1',
      overrides.employee ?? 'finance-expert',
      overrides.connection ?? 'retail-mysql',
      overrides.scopeName ?? 'retail-mysql:read',
      overrides.entity ?? 'customer_order',
      overrides.property ?? 'channel_code',
      overrides.values ?? '["PC","MA","AP","MP"]',
      overrides.mode ?? 'explicit-values',
      overrides.status ?? 'draft',
      overrides.version ?? 3,
      'owner-1',
      '2026-11-28T00:00:00Z',
    )
}

describe('迁移 0050：行级范围配置表', () => {
  it('干净库一次迁移到位：表结构与索引存在，重建标记不受影响', () => {
    const storage = openStorage()
    try {
      expect(storage.runMigrations(ALL)).toBe(ALL.length)
      const columns = storage.prepare('PRAGMA table_info(boss_agent_owner_entity_data_scope)').all() as Array<{ name: string }>
      expect(columns.map((c) => c.name)).toEqual([
        'tenant_id', 'user_id', 'employee_id', 'connection_id', 'capability_scope', 'entity_name',
        'scope_property', 'scope_values_json', 'mode', 'status', 'source_ontology_version',
        'published_by', 'updated_at',
      ])
      const indexes = storage.prepare('PRAGMA index_list(boss_agent_owner_entity_data_scope)').all() as Array<{ name: string }>
      expect(indexes.map((i) => i.name)).toContain('idx_owner_entity_data_scope_lookup')
      expect(ALL.find((m) => m.version === 50)?.rebuild).toBeUndefined()
      expect(storage.runMigrations(ALL)).toBe(0)
    } finally {
      storage.close()
    }
  })

  it('从 0049 旧库升级：现有表与数据不变，只新增空的配置表', () => {
    const storage = openStorage()
    try {
      const before = ALL.filter((m) => m.version <= 49)
      storage.runMigrations(before)
      storage.prepare(
        `INSERT INTO boss_agent_owner_employee_definitions
          (tenant_id,employee_id,version,name,persona,skills_json,connection_ids_json,tools_json,scopes_json,status,created_at)
         VALUES ('tenant-a','finance-expert',3,'Finance','persona','[]','["retail-mysql"]',
           '["connection.query"]','["retail-mysql:read"]','published','before-0050')`,
      ).run()
      const existingTables = (storage.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all() as Array<{ name: string }>)
        .map((r) => r.name).sort()

      expect(storage.runMigrations(ALL)).toBe(ALL.length - before.length)

      const employee = storage.prepare(
        "SELECT scopes_json FROM boss_agent_owner_employee_definitions WHERE tenant_id='tenant-a' AND employee_id='finance-expert'",
      ).get() as { scopes_json: string }
      expect(employee.scopes_json).toBe('["retail-mysql:read"]')
      const afterTables = (storage.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all() as Array<{ name: string }>)
        .map((r) => r.name).sort()
      // 0050 的升级契约是“保留既有表与数据，新增本迁移的表”；后续迁移创建的表属于正常演进。
      expect(afterTables).toEqual(expect.arrayContaining([...existingTables, 'boss_agent_owner_entity_data_scope'].sort()))
      expect(storage.prepare('SELECT COUNT(*) AS c FROM boss_agent_owner_entity_data_scope').get()).toEqual({ c: 0 })
      expect(storage.runMigrations(ALL)).toBe(0)
    } finally {
      storage.close()
    }
  })

  it('合法值与合法模式可写入并读回；能力 scope 与范围值保持分列', () => {
    const storage = openStorage()
    try {
      storage.runMigrations(ALL)
      insertScope(storage)
      const row = storage.prepare(
        `SELECT capability_scope, scope_values_json, mode, status, source_ontology_version
           FROM boss_agent_owner_entity_data_scope WHERE tenant_id='tenant-a'`,
      ).get() as {
        capability_scope: string
        scope_values_json: string
        mode: string
        status: string
        source_ontology_version: number
      }
      expect(row.capability_scope).toBe('retail-mysql:read')
      expect(JSON.parse(row.scope_values_json)).toEqual(['PC', 'MA', 'AP', 'MP'])
      expect(row.mode).toBe('explicit-values')
      expect(row.status).toBe('draft')
      expect(row.source_ontology_version).toBe(3)

      insertScope(storage, { employee: 'all-rows-expert', mode: 'all', values: '[]', status: 'active' })
      expect(storage.prepare(
        "SELECT scope_values_json FROM boss_agent_owner_entity_data_scope WHERE employee_id='all-rows-expert'",
      ).get()).toEqual({ scope_values_json: '[]' })
    } finally {
      storage.close()
    }
  })

  it('空值、越界值、非法模式与版本均被约束拒绝', () => {
    const storage = openStorage()
    try {
      storage.runMigrations(ALL)
      const cases: Array<[string, Parameters<typeof insertScope>[1]]> = [
        ['explicit 空数组', { values: '[]' }],
        ['含空格', { values: '["bad value"]' }],
        ['含 SQL 注入字符', { values: '["PC\';DROP TABLE boss_agent_owner_entity_data_scope;--"]' }],
        ['非字符串', { values: '[1]' }],
        ['空字符串', { values: '[""]' }],
        ['超 64 字符', { values: `["${'a'.repeat(65)}"]` }],
        ['非 JSON 数组', { values: '"PC"' }],
        ['非法 mode', { mode: 'anything' }],
        ['非法 status', { status: 'published' }],
        ['版本为 0', { version: 0 }],
      ]
      for (const [name, overrides] of cases) {
        expect(() => insertScope(storage, overrides), name).toThrow()
      }
      expect(storage.prepare('SELECT COUNT(*) AS c FROM boss_agent_owner_entity_data_scope').get()).toEqual({ c: 0 })
      expect(storage.prepare("SELECT COUNT(*) AS c FROM sqlite_master WHERE name='boss_agent_owner_entity_data_scope'").get()).toEqual({ c: 1 })
    } finally {
      storage.close()
    }
  })

  it('UPDATE 也不能写入越界值', () => {
    const storage = openStorage()
    try {
      storage.runMigrations(ALL)
      insertScope(storage, { status: 'active' })
      expect(() => storage.prepare(
        "UPDATE boss_agent_owner_entity_data_scope SET scope_values_json='[\"bad value\"]' WHERE tenant_id='tenant-a'",
      ).run()).toThrow(/scope-values-invalid/)
      expect(storage.prepare(
        'SELECT scope_values_json FROM boss_agent_owner_entity_data_scope',
      ).get()).toEqual({ scope_values_json: '["PC","MA","AP","MP"]' })
    } finally {
      storage.close()
    }
  })

  it('重复配置被主键拒绝；租户、员工、连接维度的配置互相隔离', () => {
    const storage = openStorage()
    try {
      storage.runMigrations(ALL)
      insertScope(storage)
      expect(() => insertScope(storage)).toThrow()

      insertScope(storage, { tenant: 'tenant-b' })
      insertScope(storage, { employee: 'other-expert' })
      insertScope(storage, { connection: 'warehouse-mysql' })
      const rows = storage.prepare(
        `SELECT tenant_id, employee_id, connection_id FROM boss_agent_owner_entity_data_scope
          ORDER BY tenant_id, employee_id, connection_id`,
      ).all()
      expect(rows).toEqual([
        { tenant_id: 'tenant-a', employee_id: 'finance-expert', connection_id: 'retail-mysql' },
        { tenant_id: 'tenant-a', employee_id: 'finance-expert', connection_id: 'warehouse-mysql' },
        { tenant_id: 'tenant-a', employee_id: 'other-expert', connection_id: 'retail-mysql' },
        { tenant_id: 'tenant-b', employee_id: 'finance-expert', connection_id: 'retail-mysql' },
      ])
      expect(storage.prepare(
        "SELECT COUNT(*) AS c FROM boss_agent_owner_entity_data_scope WHERE tenant_id='tenant-a' AND status='draft'",
      ).get()).toEqual({ c: 3 })
    } finally {
      storage.close()
    }
  })
})

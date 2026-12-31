import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { BossAgentStorage } from '@boss-agent/storage'
import { loadMigrations } from '@boss-agent/storage/migrations'

const migrationsDir = fileURLToPath(new URL('../../storage/migrations/', import.meta.url))
const migrationPath = join(migrationsDir, '0060-boss-default-connection-read.sql')
const directories: string[] = []

afterEach(() => {
  while (directories.length) rmSync(directories.pop()!, { recursive: true, force: true })
})

function openStorage(): BossAgentStorage {
  const directory = mkdtempSync(join(tmpdir(), 'boss-agent-boss-connection-read-'))
  directories.push(directory)
  const storage = BossAgentStorage.open(join(directory, 'owner.db'))
  storage.runMigrations(loadMigrations(migrationsDir).filter(migration => migration.version <= 59))
  return storage
}

function insertEmployee(
  storage: BossAgentStorage,
  tenantId: string,
  employeeId: string,
  version: number,
  status: 'published' | 'draft',
  values: { skills?: string[]; connections?: string[]; tools?: string[]; scopes?: string[] } = {},
): void {
  const skills = values.skills ?? []
  const connections = values.connections ?? []
  const tools = values.tools ?? []
  const scopes = values.scopes ?? []
  storage.prepare(
    `INSERT INTO boss_agent_owner_employee_definitions
      (tenant_id,employee_id,version,name,persona,skills_json,connection_ids_json,tools_json,scopes_json,status,created_at)
     VALUES (?,?,?,?, 'persona',?,?,?,?,?, 'now')`,
  ).run(
    tenantId, employeeId, version, `${employeeId}-${version}`,
    JSON.stringify(skills), JSON.stringify(connections), JSON.stringify(tools),
    JSON.stringify(scopes), status,
  )
  storage.prepare(
    `INSERT INTO boss_agent_owner_employee_projections
      (tenant_id,employee_definition_id,employee_definition_version,preset_id,snapshot_json,projected_at)
     VALUES (?,?,?,'standard',?,'now')`,
  ).run(tenantId, employeeId, version, JSON.stringify({
    name: `${employeeId}-${version}`, persona: 'persona', skills,
    connectionIds: connections, tools, scopes, untouched: 'keep',
  }))
}

function insertPrincipal(
  storage: BossAgentStorage,
  tenantId: string,
  userId: string,
  role: 'admin' | 'member',
  disabled = 0,
): void {
  storage.prepare(
    `INSERT INTO boss_agent_owner_principals
      (tenant_id,user_id,role,password_salt,password_hash,must_change,failed_attempts,disabled,created_at,updated_at)
     VALUES (?,?,?,X'00',X'00',0,0,?,'now','now')`,
  ).run(tenantId, userId, role, disabled)
}

function insertConnection(
  storage: BossAgentStorage,
  tenantId: string,
  connectionId: string,
  status: 'enabled' | 'draft' | 'disabled',
  published: boolean,
): void {
  storage.prepare(
    `INSERT INTO boss_agent_owner_connections
      (tenant_id,connection_id,type,config_json,credential_ref,status,version,created_at,updated_at)
     VALUES (?,?,'mysql','{}',?, ?,1,'now','now')`,
  ).run(tenantId, connectionId, `credential:test:${connectionId}`, status)
  if (!published) return
  const nextVersion = storage.prepare<{ version: number }>(
    `SELECT COALESCE(MAX(version),0)+1 AS version FROM boss_agent_ontology_versions WHERE tenant=?`,
  ).get(tenantId)!.version
  storage.prepare(
    `INSERT INTO boss_agent_ontology_versions
      (version_id,tenant,version,entity_type_ids,snapshot_json,published_by,published_at,source_connection_id)
     VALUES (?,?,?,'[]','{}','test','now',?)`,
  ).run(`version-${tenantId}-${connectionId}`, tenantId, nextVersion, connectionId)
}

function jsonArray(value: unknown): string[] {
  return JSON.parse(String(value)) as string[]
}

describe('migration 0060 Boss default connection read', () => {
  it('provisions only published enabled connections for active admins and preserves prior decisions', () => {
    const storage = openStorage()
    insertPrincipal(storage, 'tenant-a', 'owner-a', 'admin')
    insertPrincipal(storage, 'tenant-a', 'owner-disabled', 'admin', 1)
    insertPrincipal(storage, 'tenant-a', 'member-a', 'member')
    insertPrincipal(storage, 'tenant-b', 'owner-b', 'admin')
    insertPrincipal(storage, 'tenant-c', 'owner-c1', 'admin')
    insertPrincipal(storage, 'tenant-c', 'owner-c2', 'admin')

    insertEmployee(storage, 'tenant-a', 'ai-butler', 1, 'published', {
      skills: ['analysis'],
      connections: ['existing-db'],
      tools: ['butler.status'],
      scopes: ['existing-db:read', 'butler.status'],
    })
    insertEmployee(storage, 'tenant-a', 'ai-butler', 2, 'draft', {
      connections: ['existing-db'], tools: ['butler.status'], scopes: ['butler.status'],
    })
    insertEmployee(storage, 'tenant-a', 'finance-expert', 1, 'published', {
      skills: ['analysis'], connections: ['inventory-mysql'], tools: ['data.analyze'], scopes: ['inventory-mysql:read'],
    })
    insertEmployee(storage, 'tenant-b', 'ai-butler', 1, 'published')
    insertEmployee(storage, 'tenant-c', 'ai-butler', 1, 'published')

    insertConnection(storage, 'tenant-a', 'inventory-mysql', 'enabled', true)
    insertConnection(storage, 'tenant-a', 'retail-mysql', 'enabled', false)
    insertConnection(storage, 'tenant-a', 'erp-db', 'disabled', true)
    insertConnection(storage, 'tenant-a', 'revoked-db', 'enabled', true)
    insertConnection(storage, 'tenant-b', 'inventory-mysql', 'enabled', true)
    insertConnection(storage, 'tenant-c', 'inventory-mysql', 'enabled', true)

    storage.exec(
      `INSERT INTO boss_agent_owner_capability_current_policy
        (tenant_id,user_id,employee_id,connection_id,scope,active,updated_at)
       VALUES ('tenant-a','owner-a','ai-butler','revoked-db','revoked-db:read',0,'earlier');
       INSERT INTO boss_agent_owner_query_approvals
        (tenant_id,user_id,employee_id,connection_id,scope,status,updated_at)
       VALUES ('tenant-a','owner-a','ai-butler','revoked-db','revoked-db:read','revoked','earlier');
       INSERT INTO boss_agent_owner_skill_switches
        (tenant_id,employee_id,skill,active,updated_at)
       VALUES ('tenant-a','ai-butler','analysis',0,'earlier');`,
    )

    storage.runMigrations(loadMigrations(migrationsDir))

    for (const version of [1, 2]) {
      const definition = storage.prepare<{
        skills: string; connections: string; tools: string; scopes: string
      }>(
        `SELECT skills_json AS skills,connection_ids_json AS connections,
                tools_json AS tools,scopes_json AS scopes
         FROM boss_agent_owner_employee_definitions
         WHERE tenant_id='tenant-a' AND employee_id='ai-butler' AND version=?`,
      ).get(version)!
      expect(jsonArray(definition.skills)).toEqual(expect.arrayContaining(['analysis', 'boss-agent-ontology-generation']))
      expect(jsonArray(definition.tools)).toEqual(expect.arrayContaining(['connection.query', 'data.analyze', 'butler.status']))
      expect(jsonArray(definition.connections)).toEqual(expect.arrayContaining(['inventory-mysql']))
      expect(jsonArray(definition.scopes)).toEqual(expect.arrayContaining(['inventory-mysql:read']))
      expect(jsonArray(definition.connections)).not.toEqual(expect.arrayContaining(['retail-mysql', 'erp-db']))
      for (const key of ['skills', 'connections', 'tools', 'scopes'] as const) {
        expect(new Set(jsonArray(definition[key])).size).toBe(jsonArray(definition[key]).length)
      }

      const projection = storage.prepare<{ snapshot: string }>(
        `SELECT snapshot_json AS snapshot FROM boss_agent_owner_employee_projections
         WHERE tenant_id='tenant-a' AND employee_definition_id='ai-butler' AND employee_definition_version=?`,
      ).get(version)!
      const snapshot = JSON.parse(projection.snapshot) as Record<string, unknown>
      expect(snapshot['skills']).toEqual(jsonArray(definition.skills))
      expect(snapshot['connectionIds']).toEqual(jsonArray(definition.connections))
      expect(snapshot['tools']).toEqual(jsonArray(definition.tools))
      expect(snapshot['scopes']).toEqual(jsonArray(definition.scopes))
      expect(snapshot['untouched']).toBe('keep')
    }

    const expert = storage.prepare<{
      skills: string; connections: string; tools: string; scopes: string
    }>(
      `SELECT skills_json AS skills,connection_ids_json AS connections,
              tools_json AS tools,scopes_json AS scopes
       FROM boss_agent_owner_employee_definitions
       WHERE tenant_id='tenant-a' AND employee_id='finance-expert'`,
    ).get()!
    expect(jsonArray(expert.connections)).toEqual(['inventory-mysql'])
    expect(jsonArray(expert.tools)).toEqual(['data.analyze'])

    expect(storage.prepare(
      `SELECT active FROM boss_agent_owner_skill_switches
       WHERE tenant_id='tenant-a' AND employee_id='ai-butler' AND skill='analysis'`,
    ).get()).toEqual({ active: 0 })
    expect(storage.prepare(
      `SELECT active FROM boss_agent_owner_skill_switches
       WHERE tenant_id='tenant-a' AND employee_id='ai-butler' AND skill='boss-agent-ontology-generation'`,
    ).get()).toEqual({ active: 1 })

    const grant = storage.prepare<{ active: number; status: string }>(
      `SELECT policy.active, approval.status
       FROM boss_agent_owner_capability_current_policy policy
       JOIN boss_agent_owner_query_approvals approval
         ON approval.tenant_id=policy.tenant_id AND approval.user_id=policy.user_id
        AND approval.employee_id=policy.employee_id AND approval.connection_id=policy.connection_id
        AND approval.scope=policy.scope
       WHERE policy.tenant_id='tenant-a' AND policy.user_id='owner-a'
         AND policy.connection_id='inventory-mysql'`,
    ).get()
    expect(grant).toEqual({ active: 1, status: 'approved' })
    expect(storage.prepare(
      `SELECT COUNT(*) AS count FROM boss_agent_owner_capability_current_policy
       WHERE connection_id IN ('retail-mysql','erp-db')`,
    ).get()).toEqual({ count: 0 })
    expect(storage.prepare(
      `SELECT COUNT(*) AS count FROM boss_agent_owner_capability_current_policy
       WHERE user_id IN ('owner-disabled','member-a')`,
    ).get()).toEqual({ count: 0 })
    expect(storage.prepare(
      `SELECT active FROM boss_agent_owner_capability_current_policy
       WHERE tenant_id='tenant-a' AND user_id='owner-a' AND connection_id='revoked-db'`,
    ).get()).toEqual({ active: 0 })
    expect(storage.prepare(
      `SELECT status FROM boss_agent_owner_query_approvals
       WHERE tenant_id='tenant-a' AND user_id='owner-a' AND connection_id='revoked-db'`,
    ).get()).toEqual({ status: 'revoked' })

    expect(storage.prepare(
      `SELECT active FROM boss_agent_owner_capability_current_policy
       WHERE tenant_id='tenant-b' AND user_id='owner-b' AND connection_id='inventory-mysql'`,
    ).get()).toEqual({ active: 1 })
    expect(storage.prepare(
      `SELECT COUNT(*) AS count FROM boss_agent_owner_capability_current_policy
       WHERE tenant_id='tenant-b' AND user_id='owner-a'`,
    ).get()).toEqual({ count: 0 })
    expect(storage.prepare(
      `SELECT COUNT(*) AS count FROM boss_agent_owner_capability_current_policy
       WHERE tenant_id='tenant-c'`,
    ).get()).toEqual({ count: 0 })
    expect(jsonArray(storage.prepare<{ connections: string }>(
      `SELECT connection_ids_json AS connections FROM boss_agent_owner_employee_definitions
       WHERE tenant_id='tenant-c' AND employee_id='ai-butler'`,
    ).get()!.connections)).toContain('inventory-mysql')

    const beforeRepeat = storage.prepare(
      `SELECT * FROM boss_agent_owner_capability_current_policy ORDER BY tenant_id,user_id,connection_id,scope`,
    ).all()
    const sql = readFileSync(migrationPath, 'utf8')
    storage.exec(sql)
    storage.exec(sql)
    expect(storage.prepare(
      `SELECT * FROM boss_agent_owner_capability_current_policy ORDER BY tenant_id,user_id,connection_id,scope`,
    ).all()).toEqual(beforeRepeat)
    const repeated = storage.prepare<{ connections: string }>(
      `SELECT connection_ids_json AS connections FROM boss_agent_owner_employee_definitions
       WHERE tenant_id='tenant-a' AND employee_id='ai-butler' AND version=1`,
    ).get()!
    expect(jsonArray(repeated.connections).filter(id => id === 'inventory-mysql')).toHaveLength(1)
  })
})

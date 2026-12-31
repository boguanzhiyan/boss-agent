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

function openStorage(): BossAgentStorage {
  const directory = mkdtempSync(join(tmpdir(), 'boss-agent-analysis-skill-'))
  directories.push(directory)
  const storage = BossAgentStorage.open(join(directory, 'owner.db'))
  storage.runMigrations(loadMigrations(migrationsDir).filter(migration => migration.version <= 47))
  return storage
}

describe('migration 0048 data.analyze skill repair', () => {
  it('restores the analysis skill on published experts that kept the tool but lost the skill', () => {
    const storage = openStorage()
    storage.prepare(
      `INSERT INTO boss_agent_owner_employee_definitions
        (tenant_id,employee_id,version,name,persona,skills_json,connection_ids_json,tools_json,scopes_json,status,created_at)
       VALUES ('tenant-r1','finance-expert',9,'Finance','persona','[]','["retail-mysql"]',
         '["connection.query","data.analyze"]','["retail-mysql:read"]','published','now')`,
    ).run()
    storage.prepare(
      `INSERT INTO boss_agent_owner_employee_projections
        (tenant_id,employee_definition_id,employee_definition_version,preset_id,snapshot_json,projected_at)
       VALUES ('tenant-r1','finance-expert',9,'standard',?,'now')`,
    ).run(JSON.stringify({
      name: 'Finance', persona: 'persona', skills: [], connectionIds: ['retail-mysql'],
      tools: ['connection.query', 'data.analyze'], scopes: ['retail-mysql:read'],
    }))

    storage.runMigrations(loadMigrations(migrationsDir))

    const definition = storage.prepare<{ skills: string }>(
      "SELECT skills_json AS skills FROM boss_agent_owner_employee_definitions WHERE employee_id='finance-expert' AND version=9",
    ).get()!
    expect(JSON.parse(definition.skills)).toEqual(['analysis'])
    const projection = storage.prepare<{ snapshot: string }>(
      "SELECT snapshot_json AS snapshot FROM boss_agent_owner_employee_projections WHERE employee_definition_id='finance-expert'",
    ).get()!
    expect(JSON.parse(projection.snapshot).skills).toEqual(['analysis'])
    expect(storage.prepare<{ active: number }>(
      "SELECT active FROM boss_agent_owner_skill_switches WHERE tenant_id='tenant-r1' AND employee_id='finance-expert' AND skill='analysis'",
    ).get()).toEqual({ active: 1 })
  })

  it('advances published ontology flows past the hidden capability-draft step', () => {
    const storage = openStorage()
    storage.prepare(
      `INSERT INTO boss_agent_integration_flows
        (tenant_id,connection_id,status,step,created_by,created_at,updated_at)
       VALUES ('tenant-r1','retail-mysql','mapped','ontology-published','owner-a','now','now')`,
    ).run()
    storage.prepare(
      `INSERT INTO boss_agent_ontology_versions
        (version_id,tenant,version,entity_type_ids,relationship_type_ids,metric_ids,snapshot_json,deps_json,published_by,published_at,source_connection_id)
       VALUES ('version-r1','tenant-r1',1,'[]','[]','[]','{}','[]','owner-a','now','retail-mysql')`,
    ).run()
    storage.runMigrations(loadMigrations(migrationsDir))
    expect(storage.prepare<{ step: string }>(
      "SELECT step FROM boss_agent_integration_flows WHERE tenant_id='tenant-r1' AND connection_id='retail-mysql'",
    ).get()?.step).toBe('capabilities-published')
  })

  it('leaves skill-less employees without data.analyze untouched', () => {
    const storage = openStorage()
    storage.prepare(
      `INSERT INTO boss_agent_owner_employee_definitions
        (tenant_id,employee_id,version,name,persona,skills_json,connection_ids_json,tools_json,scopes_json,status,created_at)
       VALUES ('tenant-r1','writer',1,'Writer','persona','[]','[]',
         '["connection.query"]','[]','published','now')`,
    ).run()
    storage.runMigrations(loadMigrations(migrationsDir))
    expect(storage.prepare<{ skills: string }>(
      "SELECT skills_json AS skills FROM boss_agent_owner_employee_definitions WHERE employee_id='writer'",
    ).get()!.skills).toBe('[]')
    expect(storage.prepare<{ count: number }>('SELECT COUNT(*) AS count FROM boss_agent_owner_skill_switches').get())
      .toEqual({ count: 0 })
  })
})

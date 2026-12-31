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

describe('migration 0024 owner butler task cards', () => {
  it('creates task tables and repairs published-expert and butler scopes', () => {
    const directory = mkdtempSync(join(tmpdir(), 'boss-agent-owner-butler-task-cards-'))
    directories.push(directory)
    const storage = BossAgentStorage.open(join(directory, 'owner.db'))
    try {
      const migrations = loadMigrations(migrationsDir)
      const targetMigrations = migrations.filter((migration) => migration.version <= 24)
      // Seed pre-0024 state: an expert published with empty scopes and a butler
      // published without the dispatch scope, plus one projection snapshot each.
      storage.runMigrations(migrations.filter(migration => migration.version <= 23))
      storage.prepare(
        `INSERT INTO boss_agent_owner_employee_definitions
          (tenant_id,employee_id,version,name,persona,skills_json,connection_ids_json,
           tools_json,scopes_json,status,created_at)
         VALUES
          ('tenant','finance-expert',1,'Finance','persona','[]','[]','[]','[]','published','now'),
          ('tenant','ai-butler',1,'Butler','persona','[]','[]',
           '[]','[]','published','now')`,
      ).run()
      storage.prepare(
        `INSERT INTO boss_agent_owner_employee_projections
          (tenant_id,employee_definition_id,employee_definition_version,preset_id,snapshot_json,projected_at)
         VALUES
          ('tenant','finance-expert',1,'standard','{\"tools\":[],\"scopes\":[]}','now'),
          ('tenant','ai-butler',1,'standard','{\"tools\":[],\"scopes\":[]}','now')`,
      ).run()
      expect(storage.runMigrations(targetMigrations)).toBe(1)
      expect(storage.runMigrations(targetMigrations)).toBe(0)

      const tables = storage.prepare<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'boss_agent_owner_butler_task%' ORDER BY name",
      ).all().map((row) => row.name)
      expect(tables).toEqual(['boss_agent_owner_butler_task_events', 'boss_agent_owner_butler_tasks'])

      // Status CHECK constraints fence the state machine.
      storage.prepare(
        `INSERT INTO boss_agent_owner_butler_tasks
          (task_id,tenant_id,user_id,title,brief,deliverable,acceptance_criteria_json,
           priority,status,assigned_employee_id,assigned_employee_session_id,
           created_by_butler,result_json,idempotency_key,created_at,updated_at)
         VALUES ('t1','tenant','owner','title','brief','deliverable','[]',0,'open',
                 NULL,NULL,1,NULL,'key-1','now','now')`,
      ).run()
      expect(() => storage.prepare(
        `INSERT INTO boss_agent_owner_butler_tasks
          (task_id,tenant_id,user_id,title,brief,deliverable,acceptance_criteria_json,
           priority,status,assigned_employee_id,assigned_employee_session_id,
           created_by_butler,result_json,idempotency_key,created_at,updated_at)
         VALUES ('t2','tenant','owner','title','brief','deliverable','[]',0,'stopped',
                 NULL,NULL,1,NULL,'key-2','now','now')`,
      ).run()).toThrow(/CHECK/u)
      // Idempotency uniqueness per tenant+user.
      expect(() => storage.prepare(
        `INSERT INTO boss_agent_owner_butler_tasks
          (task_id,tenant_id,user_id,title,brief,deliverable,acceptance_criteria_json,
           priority,status,assigned_employee_id,assigned_employee_session_id,
           created_by_butler,result_json,idempotency_key,created_at,updated_at)
         VALUES ('t3','tenant','owner','title','brief','deliverable','[]',0,'open',
                 NULL,NULL,1,NULL,'key-1','now','now')`,
      ).run()).toThrow(/UNIQUE/u)

      // Published expert repaired with the task.report scope.
      expect(storage.prepare(
        `SELECT scopes_json FROM boss_agent_owner_employee_definitions WHERE employee_id='finance-expert'`,
      ).get()).toEqual({ scopes_json: '["task.report"]' })
      // Butler repaired with the dispatch scope.
      expect(JSON.parse(String(
        (storage.prepare(
          `SELECT scopes_json FROM boss_agent_owner_employee_definitions WHERE employee_id='ai-butler'`,
        ).get() as { scopes_json: string }).scopes_json,
      ))).toContain('butler.task.dispatch')
      // Projection snapshots carry the same scopes.
      const projections = storage.prepare<{ employee_definition_id: string; snapshot_json: string }>(
        'SELECT employee_definition_id, snapshot_json FROM boss_agent_owner_employee_projections ORDER BY employee_definition_id',
      ).all()
      for (const projection of projections) {
        const snapshot = JSON.parse(projection.snapshot_json) as { scopes: string[] }
        expect(projection.employee_definition_id === 'ai-butler'
          ? snapshot.scopes : snapshot.scopes).toEqual(projection.employee_definition_id === 'ai-butler'
          ? expect.arrayContaining(['butler.task.dispatch']) : ['task.report'])
      }
    } finally {
      storage.close()
    }
  })
})

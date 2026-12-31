import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { BossAgentStorage } from '@boss-agent/storage'
import { loadMigrations } from '@boss-agent/storage/migrations'

const migrationsDir = fileURLToPath(new URL('../../storage/migrations/', import.meta.url))
const directories: string[] = []
const officeSkills = [
  'boss-agent-meeting-minutes',
  'boss-agent-weekly-report',
  'boss-agent-business-email',
  'boss-agent-document-brief',
] as const

afterEach(() => {
  while (directories.length) rmSync(directories.pop()!, { recursive: true, force: true })
})

function openStorage(): BossAgentStorage {
  const directory = mkdtempSync(join(tmpdir(), 'boss-agent-boss-office-skills-'))
  directories.push(directory)
  const storage = BossAgentStorage.open(join(directory, 'owner.db'))
  storage.runMigrations(loadMigrations(migrationsDir).filter(migration => migration.version <= 57))
  return storage
}

function insertEmployee(
  storage: BossAgentStorage,
  tenantId: string,
  employeeId: string,
  skills: string[],
  projectionSkills: unknown,
): void {
  storage.prepare(
    `INSERT INTO boss_agent_owner_employee_definitions
      (tenant_id,employee_id,version,name,persona,skills_json,connection_ids_json,tools_json,scopes_json,status,created_at)
     VALUES (?,?,1,?,'persona',?,'[]','[]','[]','published','now')`,
  ).run(tenantId, employeeId, employeeId, JSON.stringify(skills))
  storage.prepare(
    `INSERT INTO boss_agent_owner_employee_projections
      (tenant_id,employee_definition_id,employee_definition_version,preset_id,snapshot_json,projected_at)
     VALUES (?,?,1,'standard',?,'now')`,
  ).run(tenantId, employeeId, JSON.stringify({
    name: employeeId, persona: 'persona', skills: projectionSkills,
    connectionIds: [], tools: [], scopes: [],
  }))
}

function skillsIn(row: { skills: string } | undefined): string[] {
  return JSON.parse(row?.skills ?? '[]') as string[]
}

describe('migration 0058 Boss office skills', () => {
  it('updates every Boss definition and projection, enables missing switches and preserves explicit disable', () => {
    const storage = openStorage()
    insertEmployee(storage, 'tenant-a', 'ai-butler', ['analysis', 'boss-agent-meeting-minutes'], ['analysis'])
    insertEmployee(storage, 'tenant-b', 'ai-butler', [], 'not-an-array')
    insertEmployee(storage, 'tenant-a', 'finance-expert', [], [])
    storage.prepare(
      `INSERT INTO boss_agent_owner_skill_switches (tenant_id,employee_id,skill,active,updated_at)
       VALUES ('tenant-a','ai-butler','boss-agent-weekly-report',0,'now')`,
    ).run()

    storage.runMigrations(loadMigrations(migrationsDir).filter(migration => migration.version <= 58))

    for (const tenantId of ['tenant-a', 'tenant-b']) {
      const definition = storage.prepare<{ skills: string }>(
        `SELECT skills_json AS skills FROM boss_agent_owner_employee_definitions
         WHERE tenant_id=? AND employee_id='ai-butler' AND version=1`,
      ).get(tenantId)
      expect(skillsIn(definition)).toEqual(expect.arrayContaining(['analysis', ...officeSkills].filter(
        skill => tenantId === 'tenant-a' || skill !== 'analysis',
      )))
      expect(new Set(skillsIn(definition)).size).toBe(skillsIn(definition).length)

      const projection = storage.prepare<{ snapshot: string }>(
        `SELECT snapshot_json AS snapshot FROM boss_agent_owner_employee_projections
         WHERE tenant_id=? AND employee_definition_id='ai-butler'`,
      ).get(tenantId)
      const projectedSkills = (JSON.parse(projection?.snapshot ?? '{}') as { skills: string[] }).skills
      expect(projectedSkills).toEqual(expect.arrayContaining([...officeSkills]))
      expect(new Set(projectedSkills).size).toBe(projectedSkills.length)
    }

    const switches = storage.prepare<{ skill: string; active: number }>(
      `SELECT skill,active FROM boss_agent_owner_skill_switches
       WHERE tenant_id='tenant-a' AND employee_id='ai-butler' ORDER BY skill`,
    ).all()
    expect(switches).toHaveLength(4)
    expect(switches.find(row => row.skill === 'boss-agent-weekly-report')?.active).toBe(0)
    expect(switches.filter(row => row.active === 1).map(row => row.skill).sort())
      .toEqual(officeSkills.filter(skill => skill !== 'boss-agent-weekly-report').sort())

    const expert = storage.prepare<{ skills: string }>(
      `SELECT skills_json AS skills FROM boss_agent_owner_employee_definitions
       WHERE tenant_id='tenant-a' AND employee_id='finance-expert'`,
    ).get()
    expect(skillsIn(expert)).toEqual([])
    expect(storage.prepare(
      `SELECT COUNT(*) AS count FROM boss_agent_owner_skill_switches
       WHERE employee_id='finance-expert'`,
    ).get()).toEqual({ count: 0 })

    const beforeRepeat = storage.prepare(
      `SELECT tenant_id,employee_id,skill,active FROM boss_agent_owner_skill_switches
       ORDER BY tenant_id,employee_id,skill`,
    ).all()
    const sql = readFileSync(join(migrationsDir, '0058-boss-office-skills.sql'), 'utf8')
    storage.exec(sql)
    storage.exec(sql)

    expect(storage.prepare(
      `SELECT tenant_id,employee_id,skill,active FROM boss_agent_owner_skill_switches
       ORDER BY tenant_id,employee_id,skill`,
    ).all()).toEqual(beforeRepeat)
    const repeatedDefinition = storage.prepare<{ skills: string }>(
      `SELECT skills_json AS skills FROM boss_agent_owner_employee_definitions
       WHERE tenant_id='tenant-a' AND employee_id='ai-butler'`,
    ).get()
    expect(skillsIn(repeatedDefinition)).toHaveLength(5)
  })
})

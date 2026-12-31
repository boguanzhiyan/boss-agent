import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { BossAgentStorage } from '@boss-agent/storage'
import { loadMigrations } from '@boss-agent/storage/migrations'
import { WorkflowRepository } from '@boss-agent/workflow'

/**
 * 迁移 0012（H3-2 提交 1）：补偿状态机。
 * 重建 steps（compensation_json）与 instances（放开 status CHECK），
 * 新增补偿三表。重点：既有数据/外键完整保留、新状态可写、迁移幂等。
 */
const migrationsDir = fileURLToPath(new URL('../../storage/migrations/', import.meta.url))
const MIGRATIONS = loadMigrations(migrationsDir)

describe('迁移 0012：补偿状态机三表 + steps/instances 重建', () => {
  let dir: string
  let storage: BossAgentStorage

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'mig-0012-'))
    storage = BossAgentStorage.open(join(dir, 'wf.db'))
  })
  afterEach(() => {
    storage.close()
    rmSync(dir, { recursive: true, force: true })
  })

  it('0012 声明为重建迁移；三表就位', () => {
    const m = MIGRATIONS.find((x) => x.version === 12)
    expect(m?.rebuild).toBe(true)
    storage.runMigrations(MIGRATIONS)
    const tables = storage
      .prepare<{ name: string }>("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'boss_agent_workflow_compensation%'")
      .all()
      .map((r) => r.name)
      .sort()
    expect(tables).toEqual([
      'boss_agent_workflow_compensation_actions',
      'boss_agent_workflow_compensation_attempts',
      'boss_agent_workflow_compensation_plans',
    ])
  })

  it('从 0011 旧库升级：实例/步骤/尝试/审批行全部保留，compensation_json 为 NULL', () => {
    storage.runMigrations(MIGRATIONS.filter((m) => m.version <= 11))
    const wf = new WorkflowRepository(storage)
    const w = wf.createWorkflow({ workflowDef: 'legacy@1#abcdefgh', defVersion: '1', subject: 'u', tenant: 't' })
    storage.prepare(
      `INSERT INTO boss_agent_workflow_steps
        (step_id,workflow_id,seq,step_type,depends_on,tool_name,arguments_hash,status,created_at,updated_at)
       VALUES ('s1',?,1,'domain-tool','[]','tool','h','completed','a','a')`,
    ).run(w.workflowId)
    storage.prepare(
      `INSERT INTO boss_agent_workflow_attempts
        (attempt_id,workflow_id,step_id,call_id,attempt_no,dispatch_state,created_at,updated_at)
       VALUES ('a1',?,'s1','c1',1,'confirmed_succeeded','a','a')`,
    ).run(w.workflowId)

    expect(storage.runMigrations(MIGRATIONS)).toBe(MIGRATIONS.filter((m) => m.version > 11).length)
    const step = wf.listSteps(w.workflowId)[0]!
    expect(step.stepId).toBe('s1')
    expect(step.status).toBe('completed')
    expect(step.compensation).toBeNull()
    expect(storage.prepare('SELECT call_id FROM boss_agent_workflow_attempts WHERE attempt_id=?').get('a1')).toBeTruthy()
    // 旧步骤可补写补偿声明
    storage.prepare('UPDATE boss_agent_workflow_steps SET compensation_json=? WHERE step_id=?')
      .run(JSON.stringify({ tool: 'rev' }), 's1')
    expect(wf.getStep('s1')?.compensation?.tool).toBe('rev')
  })

  it('实例可写 compensating/compensated；CHECK 拒绝未知状态', () => {
    storage.runMigrations(MIGRATIONS)
    const wf = new WorkflowRepository(storage)
    const w = wf.createWorkflow({ workflowDef: 'd@1#abcdefgh', defVersion: '1', subject: 'u', tenant: 't' })
    storage.prepare("UPDATE boss_agent_workflow_instances SET status='compensating' WHERE workflow_id=?").run(w.workflowId)
    expect(wf.getWorkflow(w.workflowId)?.status).toBe('compensating')
    storage.prepare("UPDATE boss_agent_workflow_instances SET status='compensated' WHERE workflow_id=?").run(w.workflowId)
    expect(wf.getWorkflow(w.workflowId)?.status).toBe('compensated')
    expect(() =>
      storage.prepare("UPDATE boss_agent_workflow_instances SET status='bogus' WHERE workflow_id=?").run(w.workflowId),
    ).toThrow()
  })

  it('补偿表约束：每工作流至多一个计划；动作 UNIQUE(wf,step,origCallId)、幂等键唯一', () => {
    storage.runMigrations(MIGRATIONS)
    const wf = new WorkflowRepository(storage)
    const w = wf.createWorkflow({ workflowDef: 'd@1#abcdefgh', defVersion: '1', subject: 'u', tenant: 't' })
    const ts = '2026-10-21T00:00:00Z'
    storage.prepare(
      `INSERT INTO boss_agent_workflow_compensation_plans (plan_id,workflow_id,trigger,status,created_at,updated_at)
       VALUES ('p1',?,'failure','awaiting_confirmation',?,?)`,
    ).run(w.workflowId, ts, ts)
    expect(() =>
      storage.prepare(
        `INSERT INTO boss_agent_workflow_compensation_plans (plan_id,workflow_id,trigger,status,created_at,updated_at)
         VALUES ('p2',?,'cancellation','awaiting_confirmation',?,?)`,
      ).run(w.workflowId, ts, ts),
    ).toThrow(/UNIQUE/)
    storage.prepare(
      `INSERT INTO boss_agent_workflow_steps
        (step_id,workflow_id,seq,step_type,depends_on,tool_name,arguments_hash,status,created_at,updated_at)
       VALUES ('s1',?,1,'domain-tool','[]','t','h','completed',?,?)`,
    ).run(w.workflowId, ts, ts)
    const insertAction = (id: string, key: string) =>
      storage.prepare(
        `INSERT INTO boss_agent_workflow_compensation_actions
          (action_id,plan_id,workflow_id,step_id,original_attempt_call_id,original_external_ref,
           plan_seq,reverse_tool,idempotency_key,state,attempt_count,created_at,updated_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,0,?,?)`,
      ).run(id, 'p1', w.workflowId, 's1', 'orig-1', 'PO-1', 1, 'rev', key, 'awaiting_confirmation', ts, ts)
    insertAction('a1', 'k1')
    expect(() => insertAction('a2', 'k1')).toThrow(/UNIQUE/) // 幂等键唯一
  })

  it('重复执行迁移幂等（应用 0 次）', () => {
    storage.runMigrations(MIGRATIONS)
    expect(storage.runMigrations(MIGRATIONS)).toBe(0)
  })
})

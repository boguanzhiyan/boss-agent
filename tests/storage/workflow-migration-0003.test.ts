import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { BossAgentStorage } from '@boss-agent/storage'
import { loadMigrations } from '@boss-agent/storage/migrations'

const MIGRATIONS = loadMigrations(fileURLToPath(new URL('../../storage/migrations/', import.meta.url)))
const NOW = '2026-10-15T00:00:00.000Z'

function openFresh() {
  const dir = mkdtempSync(join(tmpdir(), 'wf-mig-'))
  const storage = BossAgentStorage.open(join(dir, 'wf.db'))
  return { dir, storage }
}

/** 执行到指定版本（含），用于模拟旧库。 */
function migrateTo(storage: BossAgentStorage, version: number) {
  storage.runMigrations(MIGRATIONS.filter((m) => m.version <= version))
}

/** 尝试执行 SQL，返回是否被约束拒绝。 */
function rejected(storage: BossAgentStorage, sql: string): boolean {
  try {
    storage.exec(sql)
    return false
  } catch {
    return true
  }
}

describe('0003 工作流持久化迁移', () => {
  let dir: string
  let storage: BossAgentStorage

  beforeEach(() => {
    ;({ dir, storage } = openFresh())
  })
  afterEach(() => {
    storage.close()
    rmSync(dir, { recursive: true, force: true })
  })

  it('干净库 1/2/3 顺序迁移，四张工作流表与审计新列就位', () => {
    const applied = storage.runMigrations(MIGRATIONS)
    expect(applied).toBe(MIGRATIONS.length)
    const tables = storage
      .prepare("SELECT name FROM sqlite_master WHERE type='table'")
      .all()
      .map((r) => (r as { name: string }).name)
    for (const t of [
      'boss_agent_workflow_instances',
      'boss_agent_workflow_steps',
      'boss_agent_workflow_attempts',
      'boss_agent_workflow_reconciliations',
    ]) {
      expect(tables).toContain(t)
    }
    const auditCols = storage.prepare('PRAGMA table_info(boss_agent_audit_events)').all().map((c) => (c as { name: string }).name)
    expect(auditCols).toContain('workflow_id')
    expect(auditCols).toContain('step_id')
  })

  it('从 0002 旧库升级：旧数据保留、新列可读为 NULL，再应用 0003 不重复', () => {
    migrateTo(storage, 2)
    storage.exec(`INSERT INTO boss_agent_tasks
      (task_id,call_id,root_call_id,session_id,subject,tenant,tool_name,status,idempotency_key,failure_reason,created_at,ended_at)
      VALUES ('t1','c1','r1',NULL,'u','t-dev','boss_agent_query_stock','succeeded',NULL,NULL,'${NOW}','${NOW}')`)
    storage.exec(`INSERT INTO boss_agent_audit_events
      (event_id,task_id,seq,kind,at,subject,tenant,tool_name,call_id,root_call_id,session_id,deny_code,message,arguments_snapshot,arguments_hash,request_id)
      VALUES ('e1','t1',1,'TOOL_SUCCEEDED','${NOW}','u','t-dev','tool','c1','r1',NULL,NULL,NULL,NULL,NULL,NULL)`)

    // 0003 前没有工作流列；升级后旧行新列均为 NULL
    expect(storage.runMigrations(MIGRATIONS)).toBe(MIGRATIONS.filter((m) => m.version > 2).length)
    expect(storage.runMigrations(MIGRATIONS)).toBe(0) // 幂等

    const before = storage.prepare('SELECT workflow_id, step_id FROM boss_agent_audit_events WHERE event_id=?').get('e1')
    expect(before).toEqual({ workflow_id: null, step_id: null })

    const oldTask = storage.prepare('SELECT status FROM boss_agent_tasks WHERE call_id=?').get('c1')
    expect(oldTask).toEqual({ status: 'succeeded' })
  })

  it('迁移失败整体回滚：0003 内含坏 SQL 时不留半张表，重启可重试', () => {
    migrateTo(storage, 2)
    // 用同版本号、CREATE 后接坏语句模拟 0003 落盘失败
    const broken0003 = MIGRATIONS.map((m) =>
      m.version === 3 ? { ...m, sql: `${m.sql}; BROKEN SQL;` } : m,
    )
    expect(() => storage.runMigrations(broken0003)).toThrow()
    const tables = storage.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => (r as { name: string }).name)
    expect(tables).not.toContain('boss_agent_workflow_instances')
    expect(tables).not.toContain('boss_agent_workflow_steps')
    expect(storage.prepare('SELECT version FROM boss_agent_schema_migrations').all().map((r) => (r as { version: number }).version)).not.toContain(3)
    // 重试：应用此前失败的 0003 与随后所有迁移（版本数以目录为准）
    expect(storage.runMigrations(MIGRATIONS)).toBe(MIGRATIONS.filter((m) => m.version > 2).length)
    expect(storage.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => (r as { name: string }).name)).toContain('boss_agent_workflow_instances')
  })

  it('复合外键：attempt 的 workflow/step 归属不一致被拒；RESTRICT 阻止删除被引用步骤', () => {
    storage.runMigrations(MIGRATIONS)
    storage.exec(`INSERT INTO boss_agent_workflow_instances
      (workflow_id,workflow_def,def_version,subject,tenant,status,cancel_requested,created_at,updated_at)
      VALUES ('w1','d','v1','u','t-dev','running',0,'${NOW}','${NOW}')`)
    storage.exec(`INSERT INTO boss_agent_workflow_steps
      (step_id,workflow_id,seq,step_type,arguments_hash,status,created_at,updated_at)
      VALUES ('s1','w1',1,'domain-tool','h','completed','${NOW}','${NOW}')`)
    storage.exec(`INSERT INTO boss_agent_workflow_attempts
      (attempt_id,workflow_id,step_id,call_id,attempt_no,dispatch_state,created_at,updated_at)
      VALUES ('a1','w1','s1','call-1',1,'confirmed_succeeded','${NOW}','${NOW}')`)

    // workflow_id 与 step 实际归属不符
    expect(
      rejected(storage, `INSERT INTO boss_agent_workflow_attempts
        (attempt_id,workflow_id,step_id,call_id,attempt_no,created_at,updated_at)
        VALUES ('a2','OTHER','s1','call-2',1,'dispatched','${NOW}','${NOW}')`),
    ).toBe(true)

    // 重复 call_id 被唯一约束拒绝
    expect(
      rejected(storage, `INSERT INTO boss_agent_workflow_attempts
        (attempt_id,workflow_id,step_id,call_id,attempt_no,created_at,updated_at)
        VALUES ('a3','w1','s1','call-1',2,'dispatched','${NOW}','${NOW}')`),
    ).toBe(true)

    // RESTRICT：step 被 attempt 引用，不可删
    expect(rejected(storage, `DELETE FROM boss_agent_workflow_steps WHERE step_id='s1'`)).toBe(true)
    expect(rejected(storage, `DELETE FROM boss_agent_workflow_instances WHERE workflow_id='w1'`)).toBe(true)
  })

  it('对账 CHECK：resolved 必须有结论+非空证据+时间；open 不得带结论', () => {
    storage.runMigrations(MIGRATIONS)
    storage.exec(`INSERT INTO boss_agent_workflow_instances
      (workflow_id,workflow_def,def_version,subject,tenant,status,cancel_requested,created_at,updated_at)
      VALUES ('w1','d','v1','u','t-dev','running',0,'${NOW}','${NOW}')`)
    storage.exec(`INSERT INTO boss_agent_workflow_steps
      (step_id,workflow_id,seq,step_type,arguments_hash,status,created_at,updated_at)
      VALUES ('s1','w1',1,'domain-tool','h','blocked_uncertain','${NOW}','${NOW}')`)

    const cols = `(reconciliation_id,workflow_id,step_id,attempt_call_id,external_system,status,owner,due_at,created_at)`
    const values = (extra: string) =>
      `INSERT INTO boss_agent_workflow_reconciliations ${cols} VALUES ('r1','w1','s1','call-1','erp',${extra},'owner',1,'${NOW}')`

    // open 可建
    storage.exec(values("'open'"))
    // 无证据不能 resolved
    expect(rejected(storage, `UPDATE boss_agent_workflow_reconciliations
      SET status='resolved', resolution='confirmed_succeeded', resolved_at='${NOW}' WHERE reconciliation_id='r1'`)).toBe(true)
    // 非法结论枚举
    expect(rejected(storage, `UPDATE boss_agent_workflow_reconciliations
      SET status='resolved', resolution='made_up', evidence='ev', resolved_at='${NOW}' WHERE reconciliation_id='r1'`)).toBe(true)
    // 空白证据不算
    expect(rejected(storage, `UPDATE boss_agent_workflow_reconciliations
      SET status='resolved', resolution='confirmed_succeeded', evidence='   ', resolved_at='${NOW}' WHERE reconciliation_id='r1'`)).toBe(true)
    // 齐全则可关闭
    storage.exec(`UPDATE boss_agent_workflow_reconciliations
      SET status='resolved', resolution='confirmed_succeeded', evidence='ext-doc#9', resolved_at='${NOW}' WHERE reconciliation_id='r1'`)
    const row = storage.prepare('SELECT status, resolution FROM boss_agent_workflow_reconciliations').get()
    expect(row).toEqual({ status: 'resolved', resolution: 'confirmed_succeeded' })

    // 同一 (workflow,step,attempt) 唯一
    expect(rejected(storage, values("'open'").replace("'r1'", "'r2'"))).toBe(true)
  })

  it('审计 append-only 触发器在新列存在时仍拒绝 UPDATE/DELETE', () => {
    storage.runMigrations(MIGRATIONS)
    storage.exec(`INSERT INTO boss_agent_audit_events
      (event_id,task_id,seq,kind,at,subject,tenant,tool_name,call_id,root_call_id,session_id,deny_code,message,arguments_snapshot,arguments_hash,request_id,workflow_id,step_id)
      VALUES ('e1',NULL,1,'AUTHORIZED','${NOW}','u','t','tool','c1','r1', NULL,NULL,NULL,NULL,NULL,NULL,'w1','s1')`)
    expect(rejected(storage, `UPDATE boss_agent_audit_events SET workflow_id='x' WHERE event_id='e1'`)).toBe(true)
    expect(rejected(storage, `DELETE FROM boss_agent_audit_events WHERE event_id='e1'`)).toBe(true)
    const got = storage.prepare('SELECT workflow_id FROM boss_agent_audit_events').get()
    expect(got).toEqual({ workflow_id: 'w1' })
  })
})

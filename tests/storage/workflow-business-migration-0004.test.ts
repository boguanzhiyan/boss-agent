import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { BossAgentStorage } from '@boss-agent/storage'
import { loadMigrations } from '@boss-agent/storage/migrations'

const MIGRATIONS = loadMigrations(fileURLToPath(new URL('../../storage/migrations/', import.meta.url)))
const NOW = '2026-10-19T00:00:00.000Z'

function openFresh() {
  const dir = mkdtempSync(join(tmpdir(), 'wf-mig4-'))
  const storage = BossAgentStorage.open(join(dir, 'wf.db'))
  return { dir, storage }
}
function migrateTo(storage: BossAgentStorage, version: number) {
  storage.runMigrations(MIGRATIONS.filter((m) => m.version <= version))
}

describe('0004 WorkflowService 业务化迁移', () => {
  let dir: string
  let storage: BossAgentStorage

  beforeEach(() => {
    ;({ dir, storage } = openFresh())
  })
  afterEach(() => {
    storage.close()
    rmSync(dir, { recursive: true, force: true })
  })

  it('干净库顺序迁移，0004 四张服务表就位，全量迁移版本数与目录一致', () => {
    const applied = storage.runMigrations(MIGRATIONS)
    expect(applied).toBe(MIGRATIONS.length)
    const tables = storage
      .prepare("SELECT name FROM sqlite_master WHERE type='table'")
      .all()
      .map((r) => (r as { name: string }).name)
    for (const t of [
      'boss_agent_workflow_intents',
      'boss_agent_workflow_audit_events',
      'boss_agent_workflow_audit_gaps',
      'boss_agent_workflow_worker_lease',
    ]) {
      expect(tables).toContain(t)
    }
  })

  it('从 0003 旧库升级：旧工作流数据保留，再应用 0004 只升一次（幂等）', () => {
    migrateTo(storage, 3)
    storage.exec(`INSERT INTO boss_agent_workflow_instances
      (workflow_id,workflow_def,def_version,subject,tenant,session_id,status,cancel_requested,created_at,updated_at)
      VALUES ('w1','d','v1','u1','t-dev',NULL,'running',0,'${NOW}','${NOW}')`)

    expect(storage.runMigrations(MIGRATIONS)).toBe(MIGRATIONS.filter((m) => m.version > 3).length)
    // 旧实例行仍可读
    const row = storage.prepare('SELECT workflow_def, tenant FROM boss_agent_workflow_instances WHERE workflow_id=?').get('w1')
    expect(row).toEqual({ workflow_def: 'd', tenant: 't-dev' })
    // 重复运行不重复应用
    expect(storage.runMigrations(MIGRATIONS)).toBe(0)
  })

  it('phase CHECK 只接受六值，非法 phase 被拒绝', () => {
    storage.runMigrations(MIGRATIONS)
    const ok = () => storage.exec(`INSERT INTO boss_agent_workflow_intents
      (intent_id,def_name,def_version,tenant,subject,created_by,arguments_hash,phase,created_at)
      VALUES ('i1','d','v1','t','u1','u1','h','created','${NOW}')`)
    expect(ok).not.toThrow()
    expect(() => storage.exec(`INSERT INTO boss_agent_workflow_intents
      (intent_id,def_name,def_version,tenant,subject,created_by,arguments_hash,phase,created_at)
      VALUES ('i2','d','v1','t','u1','u1','h','bogus','${NOW}')`)).toThrow()
  })

  it('幂等键：同 tenant+created_by+key 冲突拒绝；NULL 键不冲突；跨租户/主体不冲突', () => {
    storage.runMigrations(MIGRATIONS)
    const insert = (id: string, tenant: string, by: string, key: string | null) =>
      storage.prepare(`INSERT INTO boss_agent_workflow_intents
        (intent_id,def_name,def_version,tenant,subject,created_by,arguments_hash,phase,idempotency_key,created_at)
        VALUES (?, 'd','v1', ?, ?, ?, 'h','created', ?, '${NOW}')`).run(id, tenant, by, by, key)

    insert('i1', 'tA', 'alice', 'k1')
    expect(() => insert('i2', 'tA', 'alice', 'k1')).toThrow() // 同键冲突
    expect(() => insert('i3', 'tB', 'alice', 'k1')).not.toThrow() // 跨租户
    expect(() => insert('i4', 'tA', 'bob', 'k1')).not.toThrow() // 跨主体
    expect(() => insert('i5', 'tA', 'alice', null)).not.toThrow()
    expect(() => insert('i6', 'tA', 'alice', null)).not.toThrow() // 多个 NULL 不冲突
  })

  it('物化租约 T3/T4 持有者字段可存储（owner/token/until），迁移只建结构不限值', () => {
    storage.runMigrations(MIGRATIONS)
    storage.exec(`INSERT INTO boss_agent_workflow_intents
      (intent_id,def_name,def_version,tenant,subject,created_by,arguments_hash,phase,
       materializing_owner,materializing_token,materializing_until,created_at)
      VALUES ('i1','d','v1','t','u1','u1','h','materializing','ownerA','tokA',123,'${NOW}')`)
    const row = storage.prepare(
      'SELECT materializing_owner AS o, materializing_token AS tok, materializing_until AS u FROM boss_agent_workflow_intents WHERE intent_id=?',
    ).get('i1')
    expect(row).toEqual({ o: 'ownerA', tok: 'tokA', u: 123 })
  })

  it('工作流审计事件 append-only：UPDATE/DELETE 均被触发器拒绝', () => {
    storage.runMigrations(MIGRATIONS)
    storage.exec(`INSERT INTO boss_agent_workflow_audit_events
      (event_key,intent_id,tenant,subject,kind,occurred_at,reconstructed)
      VALUES ('lifecycle:i1:created','i1','t','u1','WORKFLOW_CREATED','${NOW}',0)`)
    expect(() => storage.exec(`UPDATE boss_agent_workflow_audit_events SET kind='X' WHERE event_key='lifecycle:i1:created'`)).toThrow()
    expect(() => storage.exec(`DELETE FROM boss_agent_workflow_audit_events WHERE event_key='lifecycle:i1:created'`)).toThrow()
    // 行仍在
    const n = storage.prepare("SELECT COUNT(*) AS c FROM boss_agent_workflow_audit_events WHERE event_key='lifecycle:i1:created'").get() as { c: number }
    expect(n.c).toBe(1)
  })

  it('event_key 主键去重：同键重建插入被拒绝（对账靠它不重复）', () => {
    storage.runMigrations(MIGRATIONS)
    const ins = storage.prepare(`INSERT INTO boss_agent_workflow_audit_events
      (event_key,intent_id,tenant,subject,kind,occurred_at,reconstructed)
      VALUES ('step:s1:c1:confirmed_succeeded','i1','t','u1','STEP_OUTCOME','${NOW}', ?)`)
    ins.run(0)
    // 同键再来一条（即使 reconstructed 不同）也冲突
    expect(() => ins.run(1)).toThrow()
  })

  it('审计缺口 UNIQUE(intent,event_key,reason) 去重，status CHECK open/acknowledged', () => {
    storage.runMigrations(MIGRATIONS)
    const ins = (id: string, status: string) =>
      storage.prepare(`INSERT INTO boss_agent_workflow_audit_gaps
        (gap_id,intent_id,expected_event_key,scope,reason,detected_at,status)
        VALUES (?, 'i1','step:s1:x','intent','unexplained-step-terminal','${NOW}', ?)`).run(id, status)
    ins('g1', 'open')
    expect(() => ins('g2', 'open')).toThrow() // 同三元组冲突
    expect(() => ins('g3', 'bogus')).toThrow()
  })

  it('worker 租约表双 lock_key 可共存（worker-loop / global-recovery）', () => {
    storage.runMigrations(MIGRATIONS)
    storage.prepare(`INSERT INTO boss_agent_workflow_worker_lease (lock_key,owner,token,lease_until,acquired_at)
      VALUES ('worker-loop','o1','t1',1,'${NOW}')`).run()
    storage.prepare(`INSERT INTO boss_agent_workflow_worker_lease (lock_key,owner,token,lease_until,acquired_at)
      VALUES ('global-recovery','o2','t2',2,'${NOW}')`).run()
    const rows = storage.prepare('SELECT lock_key FROM boss_agent_workflow_worker_lease ORDER BY lock_key').all() as Array<{ lock_key: string }>
    expect(rows.map((r) => r.lock_key)).toEqual(['global-recovery', 'worker-loop'])
    // 同 lock_key 再插冲突
    expect(() => storage.prepare(`INSERT INTO boss_agent_workflow_worker_lease (lock_key,owner,token,lease_until,acquired_at)
      VALUES ('worker-loop','o3','t3',3,'${NOW}')`).run()).toThrow()
  })

  it('intent 外键引用不存在的引擎实例被拒绝（ON DELETE RESTRICT）', () => {
    storage.runMigrations(MIGRATIONS)
    expect(() => storage.exec(`INSERT INTO boss_agent_workflow_intents
      (intent_id,def_name,def_version,tenant,subject,created_by,arguments_hash,phase,engine_workflow_id,created_at)
      VALUES ('i1','d','v1','t','u1','u1','h','started','no-such-wf','${NOW}')`)).toThrow()
  })
})

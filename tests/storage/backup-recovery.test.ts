import { copyFileSync, existsSync, mkdtempSync, rmSync, statSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { BossAgentStorage } from '@boss-agent/storage'
import { loadMigrations } from '@boss-agent/storage/migrations'
import { AuditService } from '@boss-agent/audit'
import { TaskService } from '@boss-agent/workflow'

const migrationsDir = new URL('../../storage/migrations/', import.meta.url).pathname
const MIGRATIONS = loadMigrations(migrationsDir)

describe('数据库迁移与备份恢复（阶段三验收）', () => {
  let dir: string
  let dbPath: string
  let storage: BossAgentStorage
  let tasks: TaskService
  let audit: AuditService

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'boss-agent-backup-'))
    dbPath = join(dir, 'boss-agent.db')
    storage = BossAgentStorage.open(dbPath)
    storage.runMigrations(MIGRATIONS)
    audit = new AuditService(storage)
    tasks = new TaskService(storage, audit, {})
  })
  afterEach(() => {
    storage.close()
    rmSync(dir, { recursive: true, force: true })
  })

  it('迁移版本可查询，重复应用幂等（boss_agent_schema_migrations）', () => {
    const versions = storage
      .prepare<{ version: number }>('SELECT version FROM boss_agent_schema_migrations ORDER BY version')
      .all()
      .map((r) => r.version)
    expect(versions).toEqual(MIGRATIONS.map((migration) => migration.version))
    expect(storage.runMigrations(MIGRATIONS)).toBe(0)
  })

  it('在线备份（VACUUM INTO）后从备份恢复，任务与事件完整可读', () => {
    tasks.start({
      callId: 'b-1', rootCallId: 'b-1', sessionId: 's1',
      subject: 'u', tenant: 't', toolName: 'boss_agent_describe_region',
    })
    tasks.finishSuccess('b-1')
    tasks.start({
      callId: 'b-2', rootCallId: 'b-2', sessionId: 's1',
      subject: 'u', tenant: 't', toolName: 'boss_agent_describe_region',
    })
    storage.exec("VACUUM INTO '" + join(dir, 'backup.db').replace(/'/g, "''") + "'")
    expect(existsSync(join(dir, 'backup.db'))).toBe(true)

    // 模拟主库丢失后从备份恢复：关闭、删除主库、拷贝备份回主路径。
    storage.close()
    unlinkSync(dbPath)
    for (const suffix of ['-wal', '-shm']) {
      const f = `${dbPath}${suffix}`
      if (existsSync(f)) unlinkSync(f)
    }
    copyFileSync(join(dir, 'backup.db'), dbPath)
    expect(statSync(dbPath).size).toBeGreaterThan(0)

    const restored = BossAgentStorage.open(dbPath)
    const restoredAudit = new AuditService(restored)
    const restoredTasks = new TaskService(restored, restoredAudit, {})

    // schema 迁移版本随备份保留，不重复建表。
    expect(restored.runMigrations(MIGRATIONS)).toBe(0)
    const chain = restoredAudit.findByCallId('b-1')
    expect(chain.task?.status).toBe('succeeded')
    expect(chain.events.map((e) => e.kind)).toEqual(['AUTHORIZED', 'TASK_RUNNING', 'TOOL_SUCCEEDED'])
    // 恢复后遗留 running 任务仍可被恢复流程处理，且不会重放已成功任务。
    expect(restoredTasks.recoverInterrupted()).toBe(1)
    expect(restoredAudit.findByCallId('b-1').task?.status).toBe('succeeded')
    expect(restoredAudit.findByCallId('b-2').task?.status).toBe('failed')
    restored.close()
  })

  it('重复执行恢复流程不产生重复副作用（幂等、事件不重复）', () => {
    tasks.start({
      callId: 'r-1', rootCallId: 'r-1', sessionId: null,
      subject: 'u', tenant: 't', toolName: 'boss_agent_describe_region',
    })
    expect(tasks.recoverInterrupted()).toBe(1)
    const eventCountAfterFirst = storage
      .prepare<{ c: number }>("SELECT COUNT(*) c FROM boss_agent_audit_events WHERE kind='TASK_INTERRUPTED' AND call_id='r-1'")
      .get()!.c
    expect(eventCountAfterFirst).toBe(1)
    // 第二次与第三次恢复：无 running 任务，0 改动、无新增中断事件、已失败任务状态不变。
    expect(tasks.recoverInterrupted()).toBe(0)
    expect(tasks.recoverInterrupted()).toBe(0)
    const finalTask = audit.findByCallId('r-1').task
    const finalEvents = audit.findByCallId('r-1').events
    expect(finalTask?.status).toBe('failed')
    expect(finalEvents.filter((e) => e.kind === 'TASK_INTERRUPTED')).toHaveLength(1)
    expect(storage.prepare<{ c: number }>("SELECT COUNT(*) c FROM boss_agent_tasks WHERE call_id='r-1'").get()!.c).toBe(1)
  })
})

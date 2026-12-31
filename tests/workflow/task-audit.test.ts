import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { BossAgentStorage } from '@boss-agent/storage'
import { loadMigrations } from '@boss-agent/storage/migrations'
import { AuditService } from '@boss-agent/audit'
import { TaskService } from '@boss-agent/workflow'
import { canTransition } from '@boss-agent/workflow'

function openContext() {
  const dir = mkdtempSync(join(tmpdir(), 'boss-agent-db-'))
  const dbPath = join(dir, 'boss-agent.db')
  const storage = BossAgentStorage.open(dbPath)
  const migrationsDir = new URL('../../storage/migrations/', import.meta.url).pathname
  storage.runMigrations(loadMigrations(migrationsDir))
  const allowlist = { boss_agent_describe_region: ['code'] }
  const audit = new AuditService(storage)
  const tasks = new TaskService(storage, audit, allowlist)
  return { storage, audit, tasks, cleanup: () => { storage.close(); rmSync(dir, { recursive: true, force: true }) } }
}

const startInput = {
  callId: 'call-1',
  rootCallId: 'root-1',
  sessionId: 'sess-1',
  subject: 'u1',
  tenant: 'te',
  toolName: 'boss_agent_describe_region',
  arguments: { code: 'CN-NORTH', secret: 'should-not-appear' },
}

describe('状态机纯函数', () => {
  it('仅允许 running → 终态，终态不可再迁移', () => {
    expect(canTransition('running', 'succeeded')).toBe(true)
    expect(canTransition('succeeded', 'failed')).toBe(false)
    expect(canTransition('failed', 'running')).toBe(false)
  })
})

describe('TaskService 与 AuditService', () => {
  let ctx: ReturnType<typeof openContext>
  beforeEach(() => { ctx = openContext() })
  afterEach(() => ctx.cleanup())

  it('start：任务与 AUTHORIZED/TASK_RUNNING 同事务落盘', () => {
    const task = ctx.tasks.start(startInput)
    expect(task.status).toBe('running')
    const events = ctx.audit.listByTask(task.taskId).map((e) => e.kind)
    expect(events).toEqual(['AUTHORIZED', 'TASK_RUNNING'])
  })

  it('start 事务中途失败时任务与事件都不存在', () => {
    const broken = { ...startInput, callId: 'call-x' }
    jestSpyOnAuditThrow(ctx)
    expect(() => ctx.tasks.start(broken)).toThrow()
    expect(ctx.audit.findByCallId('call-x').task).toBeNull()
    expect(ctx.audit.findByCallId('call-x').events).toHaveLength(0)
  })

  it('US-11 终态事件写入故障：任务保持 running、无孤立终态事件，重试一致落盘', () => {
    ctx.tasks.start({ ...startInput, callId: 'call-terminal-fail' })

    const spy = vi.spyOn(ctx.audit, 'append').mockImplementation(() => {
      throw new Error('terminal event write failed')
    })
    expect(() => ctx.tasks.finishSuccess('call-terminal-fail')).toThrow('terminal event write failed')
    spy.mockRestore()

    const during = ctx.audit.findByCallId('call-terminal-fail')
    expect(during.task?.status).toBe('running')
    expect(during.events.map((e) => e.kind)).not.toContain('TOOL_SUCCEEDED')

    const retried = ctx.tasks.finishSuccess('call-terminal-fail')
    expect(retried?.status).toBe('succeeded')
    const after = ctx.audit.findByCallId('call-terminal-fail')
    expect(after.task?.status).toBe('succeeded')
    expect(after.events.map((e) => e.kind)).toEqual(['AUTHORIZED', 'TASK_RUNNING', 'TOOL_SUCCEEDED'])
  })

  it('成功/失败终态原子更新并写事件；重复终态幂等跳过', () => {
    const task = ctx.tasks.start(startInput)
    const finished = ctx.tasks.finishSuccess('call-1')
    expect(finished?.status).toBe('succeeded')
    const again = ctx.tasks.finishFailure('call-1', 'late error')
    expect(again).toBeNull()
    const kinds = ctx.audit.listByTask(task.taskId).map((e) => e.kind)
    expect(kinds).toEqual(['AUTHORIZED', 'TASK_RUNNING', 'TOOL_SUCCEEDED'])
  })

  it('失败记录原因，取消记录 ABORTED', () => {
    ctx.tasks.start({ ...startInput, callId: 'c-fail' })
    const failed = ctx.tasks.finishFailure('c-fail', 'boom', 'E1')
    expect(failed?.failureReason).toBe('boom')
    ctx.tasks.start({ ...startInput, callId: 'c-cancel' })
    const cancelled = ctx.tasks.cancel('c-cancel')
    expect(cancelled?.status).toBe('cancelled')
    const event = ctx.audit.listByTask(cancelled!.taskId).at(-1)
    expect(event).toMatchObject({ kind: 'TOOL_CANCELLED', denyCode: 'ABORTED' })
  })

  it('打磨 1c：finishFailure 带 trace 时审计 message 结构化为 query-failure-trace；无 trace 保持原文', () => {
    ctx.tasks.start({ ...startInput, callId: 'c-trace' })
    ctx.tasks.finishFailure('c-trace', '字段不在已发布能力目录', 'E1', new Date(), null, undefined, {
      stage: 'discovery', entity: 'customer_order', fields: ['total_amount'],
    })
    const traced = ctx.audit.findByCallId('c-trace').events.at(-1)
    expect(traced?.message).toBeTruthy()
    const parsed = JSON.parse(traced!.message!) as { kind: string; stage: string; entity: string; fields: string[]; reason: string }
    expect(parsed).toMatchObject({
      kind: 'query-failure-trace', stage: 'discovery', entity: 'customer_order', fields: ['total_amount'],
    })
    expect(parsed.reason).toBe('字段不在已发布能力目录')

    // 无 trace 参数：message 保持原始 reason 文本（既有调用方零变化）
    ctx.tasks.start({ ...startInput, callId: 'c-plain' })
    ctx.tasks.finishFailure('c-plain', 'plain boom', 'E2')
    const plain = ctx.audit.findByCallId('c-plain').events.at(-1)
    expect(plain?.message).toBe('plain boom')

    // trace 全空字段：等同无 trace，不产生 JSON 包裹
    ctx.tasks.start({ ...startInput, callId: 'c-empty' })
    ctx.tasks.finishFailure('c-empty', 'still plain', 'E3', new Date(), null, undefined, {})
    const empty = ctx.audit.findByCallId('c-empty').events.at(-1)
    expect(empty?.message).toBe('still plain')
  })

  it('恢复：遗留 running 标记 failed+TASK_INTERRUPTED，第二次执行幂等', () => {
    ctx.tasks.start({ ...startInput, callId: 'c-1' })
    ctx.tasks.start({ ...startInput, callId: 'c-2' })
    ctx.tasks.finishSuccess('c-2')
    expect(ctx.tasks.recoverInterrupted()).toBe(1)
    expect(ctx.tasks.recoverInterrupted()).toBe(0)
    const { task, events } = ctx.audit.findByCallId('c-1')
    expect(task?.status).toBe('failed')
    expect(task?.failureReason).toBe('interrupted-on-restart')
    expect(events.at(-1)?.kind).toBe('TASK_INTERRUPTED')
  })

  it('参数白名单快照只含 code，未登记字段不入快照；hash 覆盖完整参数', () => {
    const task = ctx.tasks.start(startInput)
    const authorized = ctx.audit.listByTask(task.taskId)[0]!
    expect(authorized.argumentsSnapshot).toContain('CN-NORTH')
    expect(authorized.argumentsSnapshot).not.toContain('should-not-appear')
    expect(authorized.argumentsHash).toMatch(/^[0-9a-f]{64}$/)
  })

  it('findByCallId 可按 callId 取回任务与完整事件链', () => {
    ctx.tasks.start(startInput)
    ctx.tasks.finishSuccess('call-1')
    const result = ctx.audit.findByCallId('call-1')
    expect(result.task?.callId).toBe('call-1')
    expect(result.events.map((e) => e.seq)).toEqual([1, 2, 3])
  })

  it('孤儿结果写 task_id 为空的 ORPHAN_RESULT，不伪造任务', () => {
    ctx.tasks.recordOrphan({
      callId: 'ghost', rootCallId: 'ghost-root', sessionId: null,
      toolName: 'boss_agent_describe_region', message: 'no task',
    })
    const { events } = ctx.audit.findByCallId('ghost')
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({ kind: 'ORPHAN_RESULT', taskId: null })
  })

  it('listBySession：按 sessionId 返回任务与完整事件链', () => {
    ctx.tasks.start({ ...startInput, callId: 's-1', sessionId: 'sess-A' })
    ctx.tasks.finishSuccess('s-1')
    ctx.tasks.start({ ...startInput, callId: 's-2', sessionId: 'sess-A' })
    ctx.tasks.start({ ...startInput, callId: 's-3', sessionId: 'sess-B' })
    const result = ctx.audit.listBySession('sess-A')
    expect(result).toHaveLength(2)
    expect(result.map((r) => r.task.callId)).toEqual(['s-1', 's-2'])
    expect(result[0]!.events.map((e) => e.kind)).toContain('TOOL_SUCCEEDED')
  })

  it('重复 callId 建任务被唯一约束拒绝，不产生第二条任务', () => {
    ctx.tasks.start(startInput)
    expect(() => ctx.tasks.start(startInput)).toThrow(/UNIQUE|unique/i)
    expect(ctx.audit.listBySession('sess-1')).toHaveLength(1)
  })
})

function jestSpyOnAuditThrow(ctx: ReturnType<typeof openContext>): void {
  const original = ctx.audit.append.bind(ctx.audit)
  let calls = 0
  ctx.audit.append = ((...args: Parameters<typeof original>) => {
    calls++
    if (calls === 2) throw new Error('event write failed')
    return original(...args)
  }) as typeof ctx.audit.append
}

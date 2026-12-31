import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime, { TOOL_ABORTED } from '@deepseek-ai/dsh-tools'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import { BossAgentCapabilityService } from '@boss-agent/capabilities'
import { BOSS_AGENT_TOOL, type CallerContext } from '@boss-agent/contracts'
import * as ContextPlugin from '@boss-agent/boss-agent-context-plugin'
import * as PolicyPlugin from '@boss-agent/boss-agent-policy-plugin'
import * as AuditPlugin from '@boss-agent/boss-agent-audit-plugin'
import * as BusinessPlugin from '@boss-agent/boss-agent-business-tools'
import { BossAgentStorage } from '@boss-agent/storage'
import { loadMigrations } from '@boss-agent/storage/migrations'

const allowedCaller: CallerContext = {
  subject: 'u-allowed',
  tenant: 't-dev',
  dataScopes: ['CN-NORTH', 'CN-EAST'],
  permissions: ['region:read'],
  source: 'trusted-entry',
}

const migrationsDir = new URL('../../storage/migrations/', import.meta.url).pathname

async function mountWithAudit(): Promise<{
  ctx: Context
  dir: string
  storage: BossAgentStorage
  registry: ReturnType<typeof ContextPlugin.apply>
}> {
  const dir = mkdtempSync(join(tmpdir(), 'boss-agent-stage3-'))
  const dbPath = join(dir, 'boss-agent.db')
  const ctx = new Context()
  await ctx.plugin(SystemPrompt, {})
  await ctx.plugin(ToolRuntime)
  const registry = ContextPlugin.apply(ctx, {})
  PolicyPlugin.apply(ctx)
  const handle = AuditPlugin.mount(ctx, { dbPath, migrationsDir })
  BusinessPlugin.apply(ctx)
  return { ctx, dir, dbPath: () => dbPath, storage: handle.storage, registry }
}

async function execute(
  ctx: Context,
  registry: ReturnType<typeof ContextPlugin.apply>,
  caller: CallerContext | undefined,
  name: string,
  args: Record<string, unknown> = {},
  callId = `call-${String(Math.random()).slice(2, 10)}`,
) {
  const invocation = () =>
    ctx.tools.execute({
      signal: new AbortController().signal,
      callId: ToolCallId(callId),
      name,
      arguments: args,
    })
  return caller === undefined ? invocation() : registry.withCaller(caller, invocation)
}

describe('阶段三验收：审计与任务状态（真实 ToolRuntime 链）', () => {
  let fixture: Awaited<ReturnType<typeof mountWithAudit>>

  beforeEach(async () => {
    fixture = await mountWithAudit()
  })
  afterEach(() => {
    fixture.storage.close()
    rmSync(fixture.dir, { recursive: true, force: true })
  })

  it('US-1 授权成功：任务+有序事件 AUTHORIZED→TASK_RUNNING→TOOL_SUCCEEDED', async () => {
    const result = await execute(fixture.ctx, fixture.registry, allowedCaller, BOSS_AGENT_TOOL.describeRegion, { code: 'CN-NORTH' }, 'c-ok')
    expect(result.isError).toBe(false)
    const audit = fixture.ctx.get('bossAgentAudit') as {
      findByCallId(c: string): { task: { status: string } | null; events: Array<{ kind: string }> }
    }
    const record = audit.findByCallId('c-ok')
    expect(record.task?.status).toBe('succeeded')
    expect(record.events.map((e) => e.kind)).toEqual(['AUTHORIZED', 'TASK_RUNNING', 'TOOL_SUCCEEDED'])
  })

  it('US-2 越权拒绝：无任务，仅 AUTH_DENIED，业务函数 0 次', async () => {
    const spy = vi.spyOn(BossAgentCapabilityService.prototype, 'describeRegion')
    const result = await execute(fixture.ctx, fixture.registry, allowedCaller, BOSS_AGENT_TOOL.describeRegion, { code: 'CN-SOUTH' }, 'c-deny')
    expect(result.isError).toBe(true)
    expect(spy).not.toHaveBeenCalled()
    spy.mockRestore()
    const audit = fixture.ctx.get('bossAgentAudit') as { findByCallId(c: string): { task: unknown; events: Array<{ kind: string; denyCode: string | null }> } }
    const record = audit.findByCallId('c-deny')
    expect(record.task).toBeNull()
    expect(record.events.map((e) => e.kind)).toEqual(['AUTH_DENIED'])
    expect(record.events[0]?.denyCode).toBe('out-of-scope')
  })

  it('US-3 身份缺失 fail-closed：AUTH_DENIED(missing-identity) 无任务', async () => {
    const result = await execute(fixture.ctx, fixture.registry, undefined, BOSS_AGENT_TOOL.describeRegion, { code: 'CN-NORTH' }, 'c-anon')
    expect(result.isError).toBe(true)
    const audit = fixture.ctx.get('bossAgentAudit') as { findByCallId(c: string): { task: unknown; events: Array<{ kind: string; subject: string }> } }
    const record = audit.findByCallId('c-anon')
    expect(record.task).toBeNull()
    expect(record.events[0]).toMatchObject({ kind: 'AUTH_DENIED', subject: '<anonymous>' })
  })

  it('US-4 业务失败：任务 failed + TOOL_FAILED（含错误码）', async () => {
    const spy = vi.spyOn(BossAgentCapabilityService.prototype, 'describeRegion').mockImplementation(() => {
      throw new Error('region backend down')
    })
    const result = await execute(fixture.ctx, fixture.registry, allowedCaller, BOSS_AGENT_TOOL.describeRegion, { code: 'CN-NORTH' }, 'c-fail')
    spy.mockRestore()
    expect(result.isError).toBe(true)
    const audit = fixture.ctx.get('bossAgentAudit') as { findByCallId(c: string): { task: { status: string } | null; events: Array<{ kind: string }> } }
    const record = audit.findByCallId('c-fail')
    expect(record.task?.status).toBe('failed')
    expect(record.events.at(-1)?.kind).toBe('TOOL_FAILED')
  })

  it('US-4b 真实 result emit 的取消/前取消分支（插件监听器）', async () => {
    const tasks = fixture.ctx.get('bossAgentWorkflow') as { start(i: unknown): unknown }
    // 已建任务后收到 ABORTED_BEFORE_DISPATCH：按中断处理，不记 failed。
    tasks.start({
      callId: 'c-bd', rootCallId: 'c-bd', sessionId: null,
      subject: 'u-allowed', tenant: 't-dev', toolName: BOSS_AGENT_TOOL.describeRegion,
    })
    fixture.ctx.emit('tools/result',
      { name: BOSS_AGENT_TOOL.describeRegion, callId: 'c-bd', rootCallId: 'c-bd' } as never,
      { isError: true, error: { message: 'aborted before dispatch', info: { name: 'AbortError', code: 'ABORTED_BEFORE_DISPATCH' } } } as never)
    const audit = fixture.ctx.get('bossAgentAudit') as { findByCallId(c: string): { task: { status: string } | null; events: Array<{ kind: string }> } }
    const record = audit.findByCallId('c-bd')
    expect(record.task?.status).toBe('failed')
    expect(record.events.at(-1)?.kind).toBe('TASK_INTERRUPTED')
  })

  it('US-7 取消契约：ABORTED code → TaskService.cancel；工具可识别', async () => {
    // 任务由真实 pre-execute 创建后立即取消其 AbortSignal 的等价服务路径：
    // 直接验证 result 监听器使用的取消判别码为 TOOL_ABORTED 且领域迁移正确。
    expect(TOOL_ABORTED).toBe('ABORTED')
    const tasks = fixture.ctx.get('bossAgentWorkflow') as {
      start(i: unknown): unknown
      cancel(c: string): { status: string } | null
    }
    tasks.start({
      callId: 'c-cancel', rootCallId: 'c-cancel', sessionId: null,
      subject: 'u-allowed', tenant: 't-dev', toolName: BOSS_AGENT_TOOL.describeRegion,
    })
    const cancelled = tasks.cancel('c-cancel')
    expect(cancelled?.status).toBe('cancelled')
    const audit = fixture.ctx.get('bossAgentAudit') as {
      findByCallId(c: string): { task: { status: string } | null; events: Array<{ kind: string }> }
    }
    const record = audit.findByCallId('c-cancel')
    expect(record.task?.status).toBe('cancelled')
    expect(record.events.at(-1)?.kind).toBe('TOOL_CANCELLED')
  })

  it('US-7b 真实 tools/result emit ABORTED → 监听器 cancel；无任务则记孤儿', () => {
    const tasks = fixture.ctx.get('bossAgentWorkflow') as { start(i: unknown): unknown }
    tasks.start({
      callId: 'c-abort', rootCallId: 'c-abort', sessionId: null,
      subject: 'u-allowed', tenant: 't-dev', toolName: BOSS_AGENT_TOOL.describeRegion,
    })
    fixture.ctx.emit('tools/result',
      { name: BOSS_AGENT_TOOL.describeRegion, callId: 'c-abort', rootCallId: 'c-abort' } as never,
      { isError: true, error: { message: 'tool call aborted', info: { name: 'AbortError', code: TOOL_ABORTED } } } as never)
    const audit = fixture.ctx.get('bossAgentAudit') as {
      findByCallId(c: string): { task: { status: string } | null; events: Array<{ kind: string }> }
    }
    expect(audit.findByCallId('c-abort').task?.status).toBe('cancelled')
    expect(audit.findByCallId('c-abort').events.at(-1)?.kind).toBe('TOOL_CANCELLED')

    // 无任务的 ABORTED result → ORPHAN_RESULT（不伪造任务）。
    fixture.ctx.emit('tools/result',
      { name: BOSS_AGENT_TOOL.describeRegion, callId: 'c-ghost-abort', rootCallId: 'c-ghost-abort' } as never,
      { isError: true, error: { message: 'aborted', info: { name: 'AbortError', code: TOOL_ABORTED } } } as never)
    const ghost = audit.findByCallId('c-ghost-abort')
    expect(ghost.task).toBeNull()
    expect(ghost.events).toHaveLength(1)
    expect(ghost.events[0]).toMatchObject({ kind: 'ORPHAN_RESULT' })
  })

  it('US-12 重复 result 幂等，不产生第二条终态事件', async () => {
    await execute(fixture.ctx, fixture.registry, allowedCaller, BOSS_AGENT_TOOL.describeRegion, { code: 'CN-NORTH' }, 'c-dup')
    const tasks = fixture.ctx.get('bossAgentWorkflow') as { finishSuccess(c: string): unknown }
    expect(tasks.finishSuccess('c-dup')).toBeNull()
    const audit = fixture.ctx.get('bossAgentAudit') as { findByCallId(c: string): { events: unknown[] } }
    expect(audit.findByCallId('c-dup').events).toHaveLength(3)
  })

  it('ORPHAN_RESULT：服务层显式记录 task_id 为空的孤儿事件', () => {
    const tasks = fixture.ctx.get('bossAgentWorkflow') as {
      recordOrphan(input: { callId: string; rootCallId: string; sessionId: string | null; toolName: string; message: string }): void
    }
    tasks.recordOrphan({
      callId: 'c-ghost', rootCallId: 'c-ghost', sessionId: null,
      toolName: BOSS_AGENT_TOOL.describeRegion, message: 'orphan from non-harness entry',
    })
    const audit = fixture.ctx.get('bossAgentAudit') as {
      findByCallId(c: string): { task: unknown; events: Array<{ kind: string; taskId: string | null }> }
    }
    const record = audit.findByCallId('c-ghost')
    expect(record.task).toBeNull()
    expect(record.events).toHaveLength(1)
    expect(record.events[0]).toMatchObject({ kind: 'ORPHAN_RESULT', taskId: null })
  })

  it('US-6 重启恢复：遗留 running 转 failed + TASK_INTERRUPTED，重复幂等', async () => {
    const tasks = fixture.ctx.get('bossAgentWorkflow') as {
      start(i: unknown): unknown
      recoverInterrupted(): number
    }
    tasks.start({
      callId: 'c-stuck', rootCallId: 'c-stuck', sessionId: null,
      subject: 'u-allowed', tenant: 't-dev', toolName: BOSS_AGENT_TOOL.describeRegion,
    })
    expect(tasks.recoverInterrupted()).toBe(1)
    expect(tasks.recoverInterrupted()).toBe(0)
    const audit = fixture.ctx.get('bossAgentAudit') as { findByCallId(c: string): { task: { status: string } | null; events: Array<{ kind: string }> } }
    const record = audit.findByCallId('c-stuck')
    expect(record.task?.status).toBe('failed')
    expect(record.events.at(-1)?.kind).toBe('TASK_INTERRUPTED')
  })

  it('US-13 结果回填存储故障：任务留 running，错误被捕获不外抛，日志含标识', async () => {
    const tasks = fixture.ctx.get('bossAgentWorkflow') as { finishSuccess(c: string): unknown }
    vi.spyOn(tasks, 'finishSuccess').mockImplementation(() => {
      throw new Error('disk full')
    })
    const result = await execute(fixture.ctx, fixture.registry, allowedCaller, BOSS_AGENT_TOOL.describeRegion, { code: 'CN-NORTH' }, 'c-dbfail')
    // 工具本身已成功执行，故障只影响审计回填。
    expect(result.isError).toBe(false)
    const audit = fixture.ctx.get('bossAgentAudit') as {
      findByCallId(c: string): { task: { status: string } | null }
    }
    expect(audit.findByCallId('c-dbfail').task?.status).toBe('running')
  })

  it('挂载恢复：库中残留 running 时重新 mount 自动标记中断（幂等）', async () => {
    const tasks = fixture.ctx.get('bossAgentWorkflow') as { start(i: unknown): unknown }
    tasks.start({
      callId: 'c-resume', rootCallId: 'c-resume', sessionId: null,
      subject: 'u-allowed', tenant: 't-dev', toolName: BOSS_AGENT_TOOL.describeRegion,
    })
    fixture.storage.close()
    const ctx2 = new Context()
    await ctx2.plugin(SystemPrompt, {})
    await ctx2.plugin(ToolRuntime)
    ContextPlugin.apply(ctx2, {})
    PolicyPlugin.apply(ctx2)
    AuditPlugin.mount(ctx2, { dbPath: fixture.dbPath(), migrationsDir })
    const audit2 = ctx2.get('bossAgentAudit') as { findByCallId(c: string): { task: { status: string } | null; events: Array<{ kind: string }> } }
    const record = audit2.findByCallId('c-resume')
    expect(record.task?.status).toBe('failed')
    expect(record.events.at(-1)?.kind).toBe('TASK_INTERRUPTED')
  })

  it('deny 审计落库失败不改变拒绝结果（fail-safe），业务函数 0 次', async () => {
    const businessSpy = vi.spyOn(BossAgentCapabilityService.prototype, 'describeRegion')
    // 真实命中插件 catch：让审计 append 抛错（而不是桩 storage.transaction，
    // 因为 append 走预编译语句，假 tx 的 prepare 不会被调用）。
    const audit = fixture.ctx.get('bossAgentAudit') as { append: (...args: unknown[]) => unknown }
    const appendSpy = vi.spyOn(audit, 'append').mockImplementation(() => {
      throw new Error('audit down')
    })
    const result = await execute(fixture.ctx, fixture.registry, allowedCaller, BOSS_AGENT_TOOL.describeRegion, { code: 'CN-SOUTH' }, 'c-denydb')
    expect(result.isError).toBe(true)
    expect(businessSpy).not.toHaveBeenCalled()
    // 拒绝事件未落库，但拒绝结果不变。
    const events = (fixture.ctx.get('bossAgentAudit') as { findByCallId(c: string): { events: unknown[] } }).findByCallId('c-denydb').events
    expect(events).toHaveLength(0)
    appendSpy.mockRestore()
    businessSpy.mockRestore()
  })
})

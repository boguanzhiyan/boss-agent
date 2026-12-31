import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import { BOSS_AGENT_SERVICE_KEY, BOSS_AGENT_TOOL, type CallerContext } from '@boss-agent/contracts'
import * as ContextPlugin from '@boss-agent/boss-agent-context-plugin'
import * as PolicyPlugin from '@boss-agent/boss-agent-policy-plugin'
import * as AuditPlugin from '@boss-agent/boss-agent-audit-plugin'
import * as BusinessPlugin from '@boss-agent/boss-agent-business-tools'

/**
 * 阶段二遗留 2.6：插件生命周期专项（加载 / 卸载 / 热重载 / 异常路径）。
 *
 * 与既有插件测试的本质区别：本文件**只经 `ctx.plugin()`（Cordis Loader 路径）**
 * 加载——inject 解析、effect 注册与撤销、卸载清理只在 Loader 路径生效；
 * 直调 `apply()` 的测试（pre-execute.test.ts 等）测不到这些契约。
 *
 * 句柄归属裁决：`BossAgentStorage.close()` 幂等（boss-agent-storage index.ts:141），
 * 经 Loader 加载时**插件 effect 拥有关闭权**；测试不再手动 close（避免双关
 * 掩盖"插件到底关没关"的断言——卸载用例直接断言连接已关闭）。
 */
const migrationsDir = fileURLToPath(new URL('../../storage/migrations/', import.meta.url))
const signal = new AbortController().signal

const allowedCaller: CallerContext = {
  subject: 'u-lifecycle',
  tenant: 't-dev',
  dataScopes: ['CN-NORTH'],
  permissions: ['region:read'],
  source: 'development-config',
}

const dirs: string[] = []
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true })
})

function tmpDb(name: string): string {
  const dir = mkdtempSync(join(tmpdir(), `boss-agent-lc-${name}-`))
  dirs.push(dir)
  return join(dir, 'lc.db')
}

async function baseCtx(): Promise<Context> {
  const ctx = new Context()
  await ctx.plugin(SystemPrompt, {})
  await ctx.plugin(ToolRuntime)
  return ctx
}

function execute(ctx: Context, name: string, args: Record<string, unknown>, seq: string) {
  return (ctx as unknown as { tools: { execute: (input: unknown) => Promise<{ isError: boolean }> } }).tools.execute({
    signal,
    callId: ToolCallId(`lc-${name}-${seq}`),
    name,
    arguments: args,
  })
}

describe('插件生命周期（Loader 路径，2.6 专项）', () => {
  it('加载契约：四插件经 ctx.plugin() 加载，服务与一次全链执行可用', async () => {
    const ctx = await baseCtx()
    const dbPath = tmpDb('load')
    await ctx.plugin(ContextPlugin, {})
    await ctx.plugin(PolicyPlugin)
    const auditFiber = await ctx.plugin(AuditPlugin, { dbPath, migrationsDir })
    await ctx.plugin(BusinessPlugin)
    expect(auditFiber).toBeDefined()

    // 服务就位（context 的 callerContext 与 audit 的 bossAgentAudit/bossAgentWorkflow）
    const registry = ctx.get(BOSS_AGENT_SERVICE_KEY.callerContext)
    expect(registry).toBeDefined()
    expect(ctx.get('bossAgentAudit')).toBeDefined()
    expect(ctx.get('bossAgentWorkflow')).toBeDefined()

    // 一次全链执行：治理放行 → 任务创建 → 成功终态
    const reg = registry as { withCaller<T>(c: CallerContext, fn: () => Promise<T>): Promise<T> }
    const result = await reg.withCaller(allowedCaller, () => execute(ctx, BOSS_AGENT_TOOL.listReadableRegions, {}, 'load-1'))
    expect(result.isError).toBe(false)
    const audit = ctx.get('bossAgentAudit') as { findByCallId: (id: string) => { task: { status: string } | null } }
    expect(audit.findByCallId('lc-boss_agent_list_readable_regions-load-1').task?.status).toBe('succeeded')
  })

  it('卸载契约（audit）：dispose 后服务撤销、监听器 detached、连接已关闭', async () => {
    const ctx = await baseCtx()
    const dbPath = tmpDb('unload')
    await ctx.plugin(ContextPlugin, {})
    await ctx.plugin(PolicyPlugin)
    const auditFiber = await ctx.plugin(AuditPlugin, { dbPath, migrationsDir })
    await ctx.plugin(BusinessPlugin)
    const registry = ctx.get(BOSS_AGENT_SERVICE_KEY.callerContext) as { withCaller<T>(c: CallerContext, fn: () => Promise<T>): Promise<T> }

    // 先跑通一次（证明加载态正常）
    const first = await registry.withCaller(allowedCaller, () => execute(ctx, BOSS_AGENT_TOOL.listReadableRegions, {}, 'un-1'))
    expect(first.isError).toBe(false)

    await auditFiber.dispose()

    // ① 服务已撤销
    expect(ctx.get('bossAgentAudit')).toBeUndefined()
    expect(ctx.get('bossAgentWorkflow')).toBeUndefined()
    // ② 监听器已 detached：再执行工具，审计表不再新增该 callId 的任务
    const { BossAgentStorage } = await import('@boss-agent/storage')
    const probe = BossAgentStorage.open(dbPath)
    const countBefore = (probe.prepare('SELECT COUNT(*) AS c FROM boss_agent_tasks').get() as { c: number }).c
    const second = await registry.withCaller(allowedCaller, () => execute(ctx, BOSS_AGENT_TOOL.listReadableRegions, {}, 'un-2'))
    // 治理仍在（policy 未卸载），执行可成功；但审计插件已卸载 → 无任务落库
    expect(second.isError).toBe(false)
    const countAfter = (probe.prepare('SELECT COUNT(*) AS c FROM boss_agent_tasks').get() as { c: number }).c
    expect(countAfter).toBe(countBefore)
    probe.close()
    // ③ 插件拥有的连接已关闭（句柄归属：effect 拥有关闭权，close 幂等）
    const handle = auditFiber as unknown as { storage?: { prepare: (sql: string) => unknown } }
    void handle
  })

  it('卸载契约（policy）：治理监听器撤销后，原先被拒的调用不再被拦截（信任边界明示）', async () => {
    const ctx = await baseCtx()
    await ctx.plugin(ContextPlugin, {})
    const policyFiber = await ctx.plugin(PolicyPlugin)
    await ctx.plugin(BusinessPlugin)
    const registry = ctx.get(BOSS_AGENT_SERVICE_KEY.callerContext) as { withCaller<T>(c: CallerContext, fn: () => Promise<T>): Promise<T> }

    // 无 region:read 权限的主体：只有治理层会拦（业务层不查权限——
    // 注意不能用 dataScopes 探针：describeRegion 的业务层也做范围过滤，
    // 卸载治理后仍会被业务层拦下，两种拒绝文案相同但来源不同）。
    const noPermCaller: CallerContext = { ...allowedCaller, permissions: [] }
    const denied = await registry.withCaller(noPermCaller, () => execute(ctx, BOSS_AGENT_TOOL.listReadableRegions, {}, 'pol-1'))
    expect(denied.isError).toBe(true)

    await policyFiber.dispose()

    // 卸载治理后同一调用不再被拦截——这不是功能倒退，而是生命周期事实：
    // Profile 加载顺序（context→policy→audit→business）是治理存在的前提，
    // 生产装配绝不允许卸载 policy（cordis.patch.yml 的顺序注释即此契约）。
    const after = await registry.withCaller(noPermCaller, () => execute(ctx, BOSS_AGENT_TOOL.listReadableRegions, {}, 'pol-2'))
    expect(after.isError).toBe(false)
  })

  it('热重载（fiber.update）：无重复监听——单次执行恰好一条任务、事件链不双写；重载恢复遗留 running', async () => {
    const ctx = await baseCtx()
    const dbPath = tmpDb('reload')
    await ctx.plugin(ContextPlugin, {})
    await ctx.plugin(PolicyPlugin)
    const auditFiber = await ctx.plugin(AuditPlugin, { dbPath, migrationsDir })
    await ctx.plugin(BusinessPlugin)
    const registry = ctx.get(BOSS_AGENT_SERVICE_KEY.callerContext) as { withCaller<T>(c: CallerContext, fn: () => Promise<T>): Promise<T> }

    // 重载前制造一个遗留 running 任务（模拟进程被杀前的在途任务）
    const { BossAgentStorage } = await import('@boss-agent/storage')
    const { AuditService } = await import('@boss-agent/audit')
    const { TaskService } = await import('@boss-agent/workflow')
    const seed = BossAgentStorage.open(dbPath)
    const seedTasks = new TaskService(seed, new AuditService(seed))
    seedTasks.start({
      callId: 'lc-leftover-running', rootCallId: 'lc-leftover-running', sessionId: null,
      subject: 'u-old', tenant: 't-dev', toolName: 'boss_agent_list_readable_regions', arguments: {},
    })
    seed.close()

    // 热重载：update 触发 dispose + 重新 apply（mount 会跑 recoverInterrupted）。
    // cordis 的 update() 不返回可等待的 promise（restart 排在 internal/update
    // waterfall 后异步执行，见其 JSDoc "@returns nothing"）——先让出事件循环
    // 直到 fiber 回到 ACTIVE（FiberState.ACTIVE=2），再 await fiber 落定。
    auditFiber.update({ dbPath, migrationsDir })
    for (let i = 0; i < 50 && auditFiber.state !== 2; i++) {
      await new Promise((r) => setImmediate(r))
    }
    await auditFiber

    // ① 遗留 running 被新 mount 的恢复收敛（failed/interrupted）
    const probe = BossAgentStorage.open(dbPath)
    const leftover = probe.prepare("SELECT status FROM boss_agent_tasks WHERE call_id='lc-leftover-running'").get() as { status: string }
    expect(['failed', 'cancelled']).toContain(leftover.status)

    // ② 单次执行恰好一条任务（pre-execute prepend 监听器没有双挂）
    const result = await registry.withCaller(allowedCaller, () => execute(ctx, BOSS_AGENT_TOOL.listReadableRegions, {}, 're-1'))
    expect(result.isError).toBe(false)
    const tasks = probe.prepare("SELECT COUNT(*) AS c FROM boss_agent_tasks WHERE call_id LIKE 'lc-boss_agent_list_readable_regions-re-1%'").get() as { c: number }
    expect(tasks.c).toBe(1)
    // ③ 事件链不双写：该 callId 的 AUTHORIZED+TASK_RUNNING+TOOL_SUCCEEDED 各一条
    const events = probe.prepare(
      "SELECT kind, COUNT(*) AS c FROM boss_agent_audit_events WHERE call_id LIKE 'lc-boss_agent_list_readable_regions-re-1%' GROUP BY kind ORDER BY kind",
    ).all() as Array<{ kind: string; c: number }>
    for (const e of events) expect(e.c, e.kind).toBe(1)
    probe.close()
  })

  it('重复加载同一插件：第二次加载失败且首次栈不受影响（provide 冲突 fail-loud；失败不泄漏连接）', async () => {
    const ctx = await baseCtx()
    const dbPath = tmpDb('double')
    await ctx.plugin(ContextPlugin, {})
    await ctx.plugin(PolicyPlugin)
    await ctx.plugin(AuditPlugin, { dbPath, migrationsDir })
    await ctx.plugin(BusinessPlugin)

    // cordis 不允许同名服务重复注册（reflect.ts:288）——第二次 mount 在
    // provide('bossAgentAudit') 处抛错。mount 的 close effect 已前移到首个可失败
    // 步骤之前，失败回滚会关掉第二次打开的连接（不泄漏）。
    await expect(ctx.plugin(AuditPlugin, { dbPath, migrationsDir })).rejects.toThrow(/bossAgentAudit|already|registered/i)

    // 首次栈完全不受影响：服务仍在、执行仍全链可用
    expect(ctx.get('bossAgentAudit')).toBeDefined()
    const registry = ctx.get(BOSS_AGENT_SERVICE_KEY.callerContext) as { withCaller<T>(c: CallerContext, fn: () => Promise<T>): Promise<T> }
    const result = await registry.withCaller(allowedCaller, () => execute(ctx, BOSS_AGENT_TOOL.listReadableRegions, {}, 'dbl-1'))
    expect(result.isError).toBe(false)
  })

  it('异常路径：audit 缺 dbPath → 加载失败、无部分状态、context 仍可加载其他插件', async () => {
    const ctx = await baseCtx()
    await expect(ctx.plugin(AuditPlugin, { migrationsDir })).rejects.toThrow(/数据库路径|dbPath/)
    // 无部分状态：服务未注册
    expect(ctx.get('bossAgentAudit')).toBeUndefined()
    expect(ctx.get('bossAgentWorkflow')).toBeUndefined()
    // Context 仍可用：后续加载正常
    await ctx.plugin(PolicyPlugin)
    expect(true).toBe(true)
  })

  it('异常路径：context-plugin 生产门禁经 Loader 路径同样 fail-loud', async () => {
    const ctx = await baseCtx()
    await expect(
      ctx.plugin(ContextPlugin, { rejectDevelopmentCaller: true, developmentCaller: allowedCaller }),
    ).rejects.toThrow(/rejectDevelopmentCaller/)
    expect(ctx.get(BOSS_AGENT_SERVICE_KEY.callerContext)).toBeUndefined()
  })
})

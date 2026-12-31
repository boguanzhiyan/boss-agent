import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Context } from '@deepseek-ai/cordis'
import {
  TOOL_ABORTED,
  TOOL_ABORTED_BEFORE_DISPATCH,
  type PreToolDecision,
  type ToolExecution,
  type ToolExecutionResult,
} from '@deepseek-ai/dsh-tools'
import { BOSS_AGENT_SERVICE_KEY, metaFromErrorMessage, metaFromSuccessText, type CallerContext } from '@boss-agent/contracts'
import { connectorCallMessage } from '@boss-agent/audit'
import type { CallerContextRegistry } from '@boss-agent/identity'
import { AuditService } from '@boss-agent/audit'
import { BossAgentStorage } from '@boss-agent/storage'
import { loadMigrations } from '@boss-agent/storage/migrations'
import { TaskService } from '@boss-agent/workflow'

export const name = 'boss-agent-audit-plugin'
export const inject = ['tools']

export interface Config {
  dbPath?: string
  migrationsDir?: string
}

const SNAPSHOT_ALLOWLIST: Record<string, readonly string[]> = {
  // 显式白名单：登记的工具与字段才进参数快照；空数组与未登记等价（仅作文档说明）。
  boss_agent_describe_region: ['code'],
  boss_agent_list_readable_regions: [],
}

export interface AuditPluginHandle {
  storage: BossAgentStorage
  audit: AuditService
  tasks: TaskService
}

export function mount(ctx: Context, config: Config = {}): AuditPluginHandle {
  const dbPath = config.dbPath ?? process.env.BOSS_AGENT_DB_PATH
  if (dbPath === undefined) {
    throw new Error(`${name}: 未配置数据库路径，请设置 config.dbPath 或 BOSS_AGENT_DB_PATH`)
  }
  const migrationsDir = config.migrationsDir ?? defaultMigrationsDir()

  const storage = BossAgentStorage.open(dbPath)
  // 关闭效果的注册必须先于一切可失败步骤（provide 冲突、迁移失败等）：
  // apply 中途抛错时 cordis 会回滚已注册的 effect——若 close 注册得晚，
  // 失败路径会泄漏已打开的连接（2.6 生命周期专项实测：重复加载在
  // provide('bossAgentAudit') 处抛错时，旧位置（本文件尾部）的 close 从未注册）。
  ctx.effect(() => () => storage.close())
  storage.runMigrations(loadMigrations(migrationsDir))
  const audit = new AuditService(storage)
  const tasks = new TaskService(storage, audit, SNAPSHOT_ALLOWLIST)

  ctx.provide('bossAgentAudit', audit)
  ctx.provide('bossAgentWorkflow', tasks)

  const recovered = tasks.recoverInterrupted()
  if (recovered > 0) ctx.logger?.warn?.(`[${name}] 恢复 ${recovered} 个中断任务`)

  // 已记录 AUTH_DENIED（或合成 deny）的 callId：deny 在 pre-dispatch 短路，
  // 但仍会 emit tools/result（源码实证），其结果到达时必须跳过，不能记为孤儿。
  const denied = new Set<string>()

  // prepend 最外层：先执行，await next() 推进到 policy 与终端 allow，
  // 因此 allow/deny/cancel/ask 均对本监听器可见（ISSUES-1 实证）。
  ctx.effect(() =>
    ctx.on(
      'tools/pre-execute',
      async (exec: ToolExecution, next: () => Promise<PreToolDecision>): Promise<PreToolDecision> => {
        const registry = ctx.get(BOSS_AGENT_SERVICE_KEY.callerContext) as CallerContextRegistry | undefined
        const caller: CallerContext | undefined = registry?.resolve(exec.agent?.session?.id)
        const base = {
          toolName: exec.name,
          callId: exec.callId,
          rootCallId: exec.rootCallId,
          sessionId: exec.agent?.session?.id ?? null,
          arguments: exec.arguments,
        }
        const decision = await next()

        if (decision.kind === 'deny') {
          // 审计写失败不改变 deny 结果：拒绝本就成立，记录失败仅告警（fail-safe）。
          try {
            storage.transaction((tx) => {
              audit.append(tx, {
                ...base,
                kind: 'AUTH_DENIED',
                subject: caller?.subject,
                tenant: caller?.tenant,
                denyCode: decision.info?.name ?? 'denied',
                message: decision.reason,
                snapshotAllowlist: SNAPSHOT_ALLOWLIST,
              })
            })
          } catch (error) {
            ctx.logger?.error?.(`[${name}] 拒绝事件落库失败 callId=${exec.callId}: ${String(error)}`)
          }
          denied.add(exec.callId)
          return decision
        }

        // cancel：pre-dispatch 取消，不分发、不建任务。
        // ask：阶段三无审批服务，harness 已归一化为 deny，这里防御性拒绝。
        if (decision.kind === 'cancel' || decision.kind === 'ask') {
          denied.add(exec.callId)
          return { kind: 'deny', reason: `阶段三不支持 ${decision.kind} 决策`, info: { name: 'unsupported-decision', code: 'unsupported-decision' } }
        }

        try {
          tasks.start({
            ...base,
            subject: caller?.subject ?? '<anonymous>',
            tenant: caller?.tenant ?? '',
          })
        } catch (error) {
          const reason = error instanceof Error ? error.message : String(error)
          ctx.logger?.error?.(`[${name}] 任务落库失败，拒绝放行 callId=${exec.callId}: ${reason}`)
          denied.add(exec.callId)
          return {
            kind: 'deny',
            reason: `审计/任务存储不可用，拒绝执行：${reason}`,
            info: { name: 'governance-unavailable', code: 'governance-unavailable' },
          }
        }
        return decision
      },
      { prepend: true },
    ),
  )

  // tools/result 为 emit，框架容器化监听器异常，必须自包含。
  ctx.effect(() =>
    ctx.on('tools/result', (exec: ToolExecution, result: Readonly<ToolExecutionResult>) => {
      // deny 也会 emit result，但属 pre-dispatch 拒绝，不是孤儿。
      if (denied.has(exec.callId)) {
        denied.delete(exec.callId)
        return
      }
      try {
        const code = result.error?.info?.code
        const findTask = () => audit.findByCallId(exec.callId).task

        if (code === TOOL_ABORTED) {
          const done = tasks.cancel(exec.callId)
          const task = done ?? findTask()
          if (!done && task) tasks.recordOrphan(orphanInput(exec, 'abort result found non-running task'))
          if (!done && !task) tasks.recordOrphan(orphanInput(exec, 'abort result without task'))
          return
        }
        if (code === TOOL_ABORTED_BEFORE_DISPATCH) {
          // 已建任务但工具未分发：任务按中断处理（重启恢复同语义），不记 failed。
          const done = tasks.recoverOne(exec.callId)
          if (!done) tasks.recordOrphan(orphanInput(exec, 'before-dispatch abort without task'))
          return
        }
        if (result.isError) {
          // 连接器失败：error.message 是 ErrorEnvelope JSON（含 meta）；
          // 普通错误/旧工具解析为 null，回退阶段三行为。
          const meta = metaFromErrorMessage(result.error?.message)
          const message = meta
            ? connectorCallMessage(meta)
            : result.error?.message
          const done = tasks.finishFailure(exec.callId, message ?? 'tool error', code ?? null)
          if (!done && !findTask()) tasks.recordOrphan(orphanInput(exec, 'error result without task'))
          return
        }
        const firstBlock = result.content?.[0]
        const successText = firstBlock && firstBlock.type === 'text' ? firstBlock.text : ''
        const meta = metaFromSuccessText(successText)
        const done = tasks.finishSuccess(exec.callId, meta ? connectorCallMessage(meta) : undefined)
        if (!done && !findTask()) tasks.recordOrphan(orphanInput(exec, 'success result without task'))
      } catch (error) {
        const taskId = audit.findByCallId(exec.callId).task?.taskId
        ctx.logger?.error?.(
          `[${name}] 结果回填失败，任务保留 running 待恢复 taskId=${taskId ?? '<none>'} callId=${exec.callId}: ${String(error)}`,
        )
      } finally {
        denied.delete(exec.callId)
      }
    }),
  )

  return { storage, audit, tasks }
}

export function apply(ctx: Context, config: Config = {}): AuditPluginHandle {
  return mount(ctx, config)
}

function orphanInput(exec: ToolExecution, message: string) {
  return {
    callId: exec.callId,
    rootCallId: exec.rootCallId,
    sessionId: exec.agent?.session?.id ?? null,
    toolName: exec.name,
    message,
  }
}

function defaultMigrationsDir(): string {
  // dist：plugins/boss-agent-audit-plugin/lib/index.js → 企业根三层之上
  const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
  return resolve(packageRoot, '..', '..', 'storage', 'migrations')
}

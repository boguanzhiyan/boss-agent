#!/usr/bin/env node
/**
 * 阶段 F 工作流 Worker 进程入口（受控单实例自动推进）。
 *
 * 边界（契约 05 §3）：
 * - 仅 development + BOSS_AGENT_DEBUG_WORKFLOWS=on 下可用：复用调试装配中的业务
 *   ExternalCaller（真实 HTTP 连接器）与逐步授权工厂；
 * - 单进程单实例（worker-loop 租约），跨进程正确性属阶段 G；
 * - 启动先跑全局恢复（global-recovery 租约内），再 1s 节奏轮询；
 * - SIGTERM/SIGINT 优雅停止：不领新意图，等当前 tick 结束。
 *
 * 用法（与 capability-api 相同的连接器/库环境变量）：
 *   BOSS_AGENT_OPERATION_MODE=development BOSS_AGENT_DEBUG_WORKFLOWS=on \
 *   BOSS_AGENT_CONNECTOR_ALLOW_DEV_CREDENTIALS=true \
 *   node apps/capability-api/lib/worker.js
 */
import { fileURLToPath } from 'node:url'
import { ConfigError, loadConfig, type ResolvedConfig } from './config.js'
import { composeCapability } from './composition.js'
import { buildWorkflowWorker } from './workflow-worker-factory.js'

const repoRoot = new URL('../../../', import.meta.url)
const defaultDevAuditDbPath = fileURLToPath(
  new URL('profiles/supply/storages/capability-api-dev.db', repoRoot),
)
const migrationsDir = fileURLToPath(new URL('storage/migrations', repoRoot))

function main(): void {
  let config: ResolvedConfig
  try {
    config = loadConfig(process.env, { defaultDevAuditDbPath })
  } catch (error) {
    if (error instanceof ConfigError) console.error(error.message)
    else console.error('Worker 启动失败：', error)
    process.exit(1)
    return
  }
  if (!config.debugWorkflows) {
    console.error('Worker 需要 BOSS_AGENT_DEBUG_WORKFLOWS=on 且 development 模式（阶段 F 单实例装配）。')
    process.exit(1)
    return
  }

  const app = composeCapability(config, migrationsDir)
  if (!app.debugWorkflow) {
    console.error('调试工作流运行时未装配，Worker 无法启动。')
    process.exit(1)
    return
  }

  const worker = buildWorkflowWorker(
    // storage 由 composition 内部持有；通过 workflow service 的 repositories 取同一连接
    app.workflow.workflowService.repositories.storage,
    app.debugWorkflow,
    {
      systemCaller: {
        subject: 'system-worker',
        tenant: 'dev-tenant', // 实际租户取自每个意图的发起者快照（advanceFor）
        dataScopes: [],
        permissions: [],
        source: 'development-config',
      },
      intervalMs: Number(process.env.BOSS_AGENT_WORKER_INTERVAL_MS ?? '1000'),
    },
  )

  let shuttingDown = false
  // 优雅停止：只置 stopping 并等在途 tick；退出统一由 start() promise 驱动——
  // loop 结束时 finally 会先释放 worker-loop 租约，若在这里抢先 process.exit
  // 会泄漏租约（最长 leaseMs=30s），导致重启后的 Worker 静默退出。
  const shutdown = (signal: string): void => {
    if (shuttingDown) return
    shuttingDown = true
    console.warn(`[worker] 收到 ${signal}，等待当前 tick 结束后退出…`)
    void worker.stop()
  }
  process.on('SIGTERM', () => shutdown('SIGTERM'))
  process.on('SIGINT', () => shutdown('SIGINT'))

  void worker.start().then(() => {
    // 非停机状态下 start() resolve：loop 提前结束。单实例语义下最常见原因是
    // worker-loop 租约被其他（存活的）Worker 持有或丢失被接管——如实输出，
    // 不静默退出（静默消失会让演示中的实例卡在 running 无从排查）。
    // （在 app.close() 之前读：close 后 storage 已关闭，查询会抛错。）
    if (!shuttingDown) {
      const lease = worker.currentLease()
      if (lease && lease.leaseUntil > Date.now()) {
        console.warn(`[worker] worker-loop 租约由其他 Worker 持有（owner=${lease.owner}，至 ${new Date(lease.leaseUntil).toISOString()}），本实例退出。`)
      } else {
        console.warn('[worker] worker-loop 租约丢失（被接管或释放），本实例退出。')
      }
    }
    app.close()
    process.exit(0)
  })
  console.log('[worker] 单实例工作流 Worker 已启动（development；1s 轮询；启动恢复已完成）')
}

main()

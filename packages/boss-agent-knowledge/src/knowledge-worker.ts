/**
 * K2 KnowledgeWorker（v0.2 §五）：进程内租约轮询 Worker。
 *
 * 借鉴 boss-agent-workflow-service 的租约轮询模式但不泛化 workflow 引擎（单类型任务、
 * 无补偿、无人工审批）。职责：
 *   tick 前置：回置租约过期的 parsing 行 → queued（幂等，解析是纯函数）
 *   逐个处理 queued job（processNextJob 内部抢租约 → 解析 → 单事务写索引）
 *   失败结果经 onJobSettled 上抛（审计 knowledge.asset.process_failed 由
 *   装配层写——本包不依赖审计实现，保持授权在边界/事实在 Worker 的分工）。
 *
 * 单并发：同一时刻至多一个 job 在处理（SQLite 单写锁的现实约束）；tick 重入
 * 保护（上一 tick 未结束不启动下一个）。优雅停止：停表 + 等在途 tick。
 */
import type { KnowledgeFilesService, WorkerProcessResult } from './files-service.js'

export interface KnowledgeWorkerDeps {
  files: KnowledgeFilesService
  /** 轮询节奏（缺省 1s；idle 时每次 tick 只做一次过期回置扫描）。 */
  intervalMs?: number
  /** 单 tick 最多处理的 job 数（公平性/让出事件循环）。 */
  maxPerTick?: number
  /** job 终态回调（succeeded/failed 都回调；装配层据此写审计）。回调异常被吞。 */
  onJobSettled?: (result: WorkerProcessResult) => void
  now?: () => Date
  sleep?: (ms: number) => Promise<void>
}

export interface WorkerTickReport {
  /** 本 tick 过期回置条数。 */
  reclaimed: number
  /** 本 tick 处理的 job 数（不含无可处理任务的空转）。 */
  processed: number
  succeeded: number
  failed: number
}

export class KnowledgeWorker {
  private readonly intervalMs: number
  private readonly maxPerTick: number
  private readonly sleep: (ms: number) => Promise<void>
  private timer: ReturnType<typeof setTimeout> | null = null
  private inFlight: Promise<void> | null = null
  private stopping = false
  private running = false

  constructor(private readonly deps: KnowledgeWorkerDeps) {
    this.intervalMs = deps.intervalMs ?? 1_000
    this.maxPerTick = deps.maxPerTick ?? 10
    this.sleep = deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)))
  }

  /** 启动轮询（幂等：已在跑则忽略）。 */
  start(): void {
    if (this.running) return
    this.running = true
    this.stopping = false
    this.schedule()
  }

  /** 优雅停止：不再启动新 tick，等在途 tick 结束。 */
  async stop(): Promise<void> {
    this.stopping = true
    if (this.timer !== null) {
      clearTimeout(this.timer)
      this.timer = null
    }
    await this.inFlight
    this.running = false
  }

  /** 是否在跑（测试/运维观察）。 */
  get isRunning(): boolean {
    return this.running
  }

  private schedule(): void {
    if (this.stopping || !this.running) return
    this.timer = setTimeout(() => void this.tick(), this.intervalMs)
  }

  /** 单 tick：过期回置 → 逐个处理 queued（上限 maxPerTick）。 */
  async tick(): Promise<WorkerTickReport> {
    if (this.inFlight) {
      // 重入保护：上一 tick 未结束（罕见——parse 是 async）不叠加
      await this.inFlight
      return { reclaimed: 0, processed: 0, succeeded: 0, failed: 0 }
    }
    const run = this.runTick()
    this.inFlight = run.then(() => undefined)
    try {
      return await run
    } finally {
      this.inFlight = null
      // 仅常驻轮询（start()）时自动续排；手动 tick（测试/运维）不续排
      if (this.running && !this.stopping) this.schedule()
    }
  }

  private async runTick(): Promise<WorkerTickReport> {
    const report: WorkerTickReport = { reclaimed: 0, processed: 0, succeeded: 0, failed: 0 }
    report.reclaimed = this.deps.files.reclaimExpiredJobs()
    for (let i = 0; i < this.maxPerTick; i++) {
      if (this.stopping) break
      const result = await this.deps.files.processNextJob()
      if (!result) break
      report.processed += 1
      if (result.outcome === 'succeeded') report.succeeded += 1
      else report.failed += 1
      try {
        this.deps.onJobSettled?.(result)
      } catch {
        // 回调是观测增强，绝不影响 worker 控制流（失败结果已有持久 job 行）
      }
    }
    return report
  }
}

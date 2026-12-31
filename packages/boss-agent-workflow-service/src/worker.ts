import type { CallerContext } from '@boss-agent/contracts'
import type { BossAgentStorage } from '@boss-agent/storage'
import { ExecutionEntry } from './execution-entry.js'
import { WorkerLeaseRepository, type AcquiredLease } from './lease-repository.js'
import type { RecoveryService } from './recovery.js'
import type { AuditReconciler } from './audit-reconciler.js'
import { WorkflowAuditRepository } from './workflow-audit-repository.js'
import { reconcileApprovals } from './approval-reconcile.js'
import type { IntentRepository } from './intent-repository.js'
import type { WorkflowRepository } from '@boss-agent/workflow'
import {
  DERIVATION_FAILURE_HARD_THRESHOLD,
  derivationBackoffMs,
  DerivationFailureRepository,
} from './derivation-failure.js'
import type { DerivationScope } from './derivation-failure.js'
import { CompensationSupervisor } from './compensation-supervisor.js'

/**
 * 阶段 F：受控单进程自动推进器（05 §3.2）。
 *
 * 启动严格按签署的启动序列：
 *   ① 抢到 global-recovery 租约后跑一次引擎恢复 + 滞留物化对账 + 取消收敛
 *      + 全量审计对账；释放 global-recovery
 *   ② 再抢 worker-loop 租约进入轮询：发现 started 且引擎未终态的意图，
 *      每个意图一个 tick（复用 ExecutionEntry，绝不另造执行引擎）
 *   ③ 每轮续租；SIGTERM/失租后等当前 tick 结束再退出
 *
 * 边界（契约明确）：单实例、单进程；跨进程正确性仍属阶段 G。
 */
export interface WorkerDeps {
  storage: BossAgentStorage
  /**
   * H2：`setExecutionLeaseGuard` 用于把"执行权"装进执行入口——Worker 拿到
   * worker-loop 租约后安装、失租/停机时撤销。缺省时仅靠 advanceFor 的
   * leaseOwner 传参（步骤租约 fencing），没有 tick 内的执行权自检。
   */
  executionEntry: Pick<ExecutionEntry, 'advanceFor'> &
    Partial<Pick<ExecutionEntry, 'setExecutionLeaseGuard'>>
  recovery: Pick<RecoveryService, 'recoverGlobal' | 'convergeAllCancelRequested'>
  auditReconciler: Pick<AuditReconciler, 'reconcileAll'>
  intents: IntentRepository
  engineWorkflows: WorkflowRepository
  /** 每轮处理的意图数上限（公平性）。 */
  maxStepsPerLoop?: number
  /** 轮询节奏（建议 1–5s）。 */
  intervalMs?: number
  /** 单轮租约时长（建议 30s，含周期续租）。 */
  leaseMs?: number
  /**
   * 稳态审计对账频率：每 N 轮 tickAll 跑一次 reconcileAll（阶段 2）。
   * 缺省 30；与启动恢复互补——稳态期间删除/丢失的 B 类事件在此重建，
   * 缺口在此暴露，不必等重启。
   */
  reconcileEveryLoops?: number
  /** 系统执行身份（runAs 主体；阶段 F 为开发服务账号）。 */
  systemCaller: CallerContext
  /** 注入时钟/睡眠（测试用）。 */
  now?: () => Date
  sleep?: (ms: number) => Promise<void>
  /**
   * H3-2：补偿外呼绑定。缺省/null=生产装配：补偿通道零外呼
   * （动作生成期即 blocked/missing-binding；Supervisor 无执行器）。
   * 测试/开发装配注入 mock ERP caller。
   */
  compensationCaller?: import('@boss-agent/workflow').CompensationCaller | null
  /**
   * H3-2：逆向工具绑定注册表（与 WorkflowService/ExecutionEntry 同一张表）。
   * 注入 compensationCaller 时必须同时提供——派发门禁在每次外呼前查它。
   * 生产装配两者都不提供：动作生成期即 blocked，零外呼。
   */
  compensationTools?: ReadonlySet<string>
  /**
   * 阶段六 T7（I-02，加性可选）：单意图 tick 异常的即时观察接缝。
   * 在 WORKER_TICK_ERROR 审计写成功后被调用（审计写失败仍 fail-closed
   * 重抛，回调不会改变该语义）；回调自身抛错被吞——绝不影响 worker 控制流。
   * `tenant` 由本类从 intent 行解析（`intents.get(intentId).tenant`），
   * **不是** systemCaller.tenant（那是开发服务账号，多租户会错标）。
   * package 不 import app；消费方（告警收集器）由 app 层 factory 注入。
   */
  onTickError?: (ctx: { intentId: string; tenant: string; message: string }) => void
}

const ENGINE_TERMINAL = new Set(['succeeded', 'failed', 'cancelled'])

export class WorkflowWorker {
  private leases: WorkerLeaseRepository
  private intents: IntentRepository
  private engineWorkflows: WorkflowRepository
  private readonly audit: WorkflowAuditRepository
  private readonly derivationFailures: DerivationFailureRepository
  private readonly maxPerLoop: number
  private readonly intervalMs: number
  private readonly leaseMs: number
  private readonly reconcileEvery: number
  private readonly clock: () => Date
  private readonly sleep: (ms: number) => Promise<void>
  /** H2：当前持有的 worker-loop 租约 owner（步骤租约 fencing 标识）；未持锁为 null。 */
  private leaseOwner: string | null = null
  /** H2：当前租约对象（owner+token）；执行权自检按 owner+token+未过期判定。 */
  private currentLeaseRef: AcquiredLease | null = null
  private stopping = false
  private inFlight: Promise<unknown> | null = null
  private loopCount = 0

  constructor(private readonly deps: WorkerDeps) {
    this.leases = new WorkerLeaseRepository(deps.storage)
    this.intents = deps.intents
    this.engineWorkflows = deps.engineWorkflows
    this.audit = new WorkflowAuditRepository(deps.storage)
    this.derivationFailures = new DerivationFailureRepository(deps.storage)
    this.maxPerLoop = deps.maxStepsPerLoop ?? 10
    this.intervalMs = deps.intervalMs ?? 1_000
    this.leaseMs = deps.leaseMs ?? 30_000
    this.reconcileEvery = deps.reconcileEveryLoops ?? 30
    this.clock = deps.now ?? (() => new Date())
    this.sleep = deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)))
  }

  /**
   * 启动：先跑全局恢复（启动钩子语义），成功后进入轮询。
   * 拿不到 global-recovery 锁（已有恢复在跑）时跳过恢复直接尝试 worker 锁。
   */
  async start(): Promise<void> {
    await this.runStartupRecovery()
    await this.loop()
  }

  /** 启动序列①：全局恢复 + 审计对账（与 HTTP 的 /api/debug/recovery/run 同一代码路径）。 */
  async runStartupRecovery(): Promise<void> {
    const now = this.clock()
    try {
      const report = await this.deps.recovery.recoverGlobal(this.deps.systemCaller, now)
      // 审计对账在 recoverGlobal 内部已统一执行（RecoveryService 第 4 步）；
      // 这里 report 仅供调用方观察，重复跑 reconcileAll 也是幂等的。
      void report
    } catch (error) {
      // wf-recover-busy：另一个恢复在跑，启动不阻塞（下一轮 tick 会处理）
      if (!isRecoverBusy(error)) throw error
    }
  }

  private async loop(): Promise<void> {
    // 抢 worker-loop 租约：未抢到（已有 worker）直接退出，不与其他实例共跑
    let lease = this.leases.acquire('worker-loop', this.clock(), this.leaseMs, 'worker-loop')
    if (!lease) return

    // H2：步骤租约 owner = 本 Worker 的执行权标识。此前是 caller.subject，
    // 导致同一发起人的两个执行者可在租约未过期时互相抢占（见 H2 设计 §2.1）。
    this.leaseOwner = lease.owner
    this.currentLeaseRef = lease
    // 把执行权装进执行入口：此后每个 tick / 每个步骤派发前都会校验，
    // 失租时执行入口原地停止（不认领、不外呼、不提交状态迁移）。
    this.deps.executionEntry.setExecutionLeaseGuard?.(this.holdsExecutionRight)

    try {
      while (!this.stopping) {
        const now = this.clock()
        if (!this.leases.renew(lease, now, this.leaseMs)) {
          // 租约丢失（被过期接管）：本实例必须停止。
          // 先清 owner，使任何仍在途的 tick 无法用旧标识认领新步骤。
          this.leaseOwner = null
          this.currentLeaseRef = null
          this.deps.executionEntry.setExecutionLeaseGuard?.(null)
          break
        }
        await this.tickAll(now)
        if (this.stopping) break
        await this.sleep(this.intervalMs)
      }
    } finally {
      await this.drainInFlight()
      this.leaseOwner = null
      this.currentLeaseRef = null
      this.deps.executionEntry.setExecutionLeaseGuard?.(null)
      this.leases.release(lease)
    }
  }

  /**
   * H2：执行权自检（注入 ExecutionEntry 的 `executionLeaseGuard`）。
   *
   * 判定的是"执行权"而非"进程存活"：owner+token 必须仍匹配且未过期。
   * 被过期接管后即使本进程活着也返回 false，tick 与步骤派发都会原地停止。
   * 未持有租约（调试 tick / 未启动）时返回 false——Worker 路径不接受无执行权推进。
   */
  readonly holdsExecutionRight = (owner: string, now: Date): boolean => {
    const lease = this.currentLeaseRef
    if (!lease || lease.owner !== owner) return false
    return this.leases.isHeld(lease, now)
  }

  /**
   * 稳态对账（阶段 2）：与启动恢复同一 reconcileAll，但异常隔离。
   * 对账只写审计/缺口、不推进任何工作流状态，失败重试无害；
   * 但失败必须被观察到（stderr + WORKER_RECONCILE_ERROR 事件），不静默。
   */
  private runSteadyReconcile(now: Date): void {
    try {
      // H1（契约 §7.1）：审批实体对账与启动恢复同口径，定时对账也必须全量跑。
      // reconstructed=1：这是重建路径，推导写失败只开缺口不抛（不阻断整轮对账）。
      reconcileApprovals(this.deps.storage, this.audit, now, { reconstructed: 1 })
      this.deps.auditReconciler.reconcileAll(now)
    } catch (error) {
      console.error('[worker] 稳态审计对账失败（下一周期重试）：', error)
      try {
        this.audit.appendEvent({
          eventKey: `worker-error:reconcile:${now.getTime()}`,
          intentId: null,
          tenant: this.deps.systemCaller.tenant,
          subject: this.deps.systemCaller.subject,
          kind: 'WORKER_RECONCILE_ERROR',
          occurredAt: now,
          message: error instanceof Error ? error.message.slice(0, 500) : String(error).slice(0, 500),
        })
      } catch {
        // 审计面自身不可用：只剩 stderr 告警（已在上面输出），不阻塞轮询
      }
    }
  }

  /** 一轮：先收敛 cancel_requested，再跑补偿通道，最后发现并推进 started。 */
  async tickAll(now: Date = this.clock()): Promise<{ advanced: string[]; terminal: string[]; cancelled: string[]; errored: string[]; compensation?: unknown }> {
    const advanced: string[] = []
    const terminal: string[] = []
    const errored: string[] = []
    // 0) 稳态取消收敛：有在途的取消请求在证据可达时自动到 cancelled（P1）；
    //    H3-2：存在已生效写副作用时改为生成补偿计划、保持 cancel_requested。
    //    不确定时保持 cancel_requested，绝不伪造成功。
    const cancelled = await this.deps.recovery.convergeAllCancelRequested(now)
    // 0.5) H3-2 补偿通道：逆序派发已确认动作（严格在普通候选之前；无 caller=零外呼）。
    let compensation: unknown | undefined
    if (this.leaseOwner) {
      const supervisor = new CompensationSupervisor({
        storage: this.deps.storage,
        caller: this.deps.compensationCaller ?? null,
        compensationTools: this.deps.compensationTools,
        owner: this.leaseOwner,
        leaseMs: this.leaseMs,
      })
      compensation = await supervisor.runPass(now)
    }
    const candidates = this.discoverCandidates(now)
    for (const intentId of candidates.slice(0, this.maxPerLoop)) {
      if (this.stopping) break
      // H3-2 §3.2-③软阈值退避：推导连续失败但未硬停推时，跳过本轮（不外呼、
      // 不记 WORKER_TICK_ERROR），等退避窗口过去再试；其他意图照常推进。
      if (this.derivationFailures.shouldBackOff(intentId, now)) {
        continue
      }
      // 异常隔离（05 §Worker tick 异常记录）：一个意图抛错不能拖垮整轮。
      // 记 WORKER_TICK_ERROR 审计后继续下一个意图；下一轮会再尝试该意图，
      // 若持续失败每轮最多记一条事件（event_key 含 tick 序，不覆盖历史）。
      try {
        // 每个意图在本轮内连续 tick，直到终态或本轮不再推进（避免长循环占用租约）
        for (let guard = 0; guard < 64; guard++) {
          const engine = this.engineWorkflows.getWorkflow(
            this.intents.get(intentId)?.engineWorkflowId ?? '',
          )
          if (!engine || ENGINE_TERMINAL.has(engine.status)) {
            if (engine) terminal.push(intentId)
            break
          }
          const p = this.deps.executionEntry.advanceFor(
            intentId,
            this.deps.systemCaller,
            // H2：把本 Worker 的租约 owner 作为步骤租约 fencing 标识传入
            this.leaseOwner ?? undefined,
          )
          this.inFlight = p
          try {
            const view = await p
            advanced.push(intentId)
            if (view.terminal) {
              terminal.push(intentId)
              break
            }
            if (!view.tick.progressed) break
          } finally {
            this.inFlight = null
          }
        }
      } catch (error) {
        // H3-1 §4.2-4：迟到证据被接管状态围栏拦截不是任务故障。只让出本意图、
        // continue 外层 candidates 循环继续后续意图；worker-loop 租约仍由本
        // Worker 合法持有，故不清 leaseOwner/currentLeaseRef/guard（与失租分支
        // 的 break 形成对照）；不记 WORKER_TICK_ERROR、不告警、本 tickAll 不重试。
        if (isEvidenceSuperseded(error)) {
          continue
        }
        // H3-2 §3：实时推导熔断停推不是任务故障。该意图已被 discoverCandidates
        // 过滤，这里只处理"过滤后/重试竞态"：不记 WORKER_TICK_ERROR、不清租约，
        // 让出本意图等人工 resume。
        if (isDerivationParked(error)) {
          continue
        }
        // H2：执行权丢失不是"这个意图的异常"，而是本实例必须立刻停下的信号。
        // 不记 WORKER_TICK_ERROR（那是任务级故障），交给 loop 的续租失败退出。
        if (isLeaseLost(error)) {
          this.leaseOwner = null
          this.currentLeaseRef = null
          this.deps.executionEntry.setExecutionLeaseGuard?.(null)
          break
        }
        errored.push(intentId)
        this.recordTickError(intentId, now, error)
      }
    }
    // 稳态审计对账（阶段 2）：每 N 轮一次，频率受控、异常隔离——对账失败
    // 不影响本轮已推进的结果，也不影响下一轮轮询（对账不推进状态，重试无害）。
    this.loopCount++
    if (this.reconcileEvery > 0 && this.loopCount % this.reconcileEvery === 0) {
      this.runSteadyReconcile(now)
    }
    return { advanced, terminal, cancelled, errored, compensation }
  }

  /** 单意图 tick 异常落审计（C 类，不可由引擎事实重建——异常本身不是引擎状态）。 */
  private recordTickError(intentId: string, now: Date, error: unknown): void {
    const message = error instanceof Error ? `${error.name}: ${error.message.slice(0, 500)}` : String(error).slice(0, 500)
    console.error(`[worker] 意图 ${intentId} tick 异常，本轮跳过：`, error)
    try {
      this.audit.appendEvent({
        eventKey: `worker-error:${intentId}:${now.getTime()}`,
        intentId,
        tenant: this.deps.systemCaller.tenant,
        subject: this.deps.systemCaller.subject,
        kind: 'WORKER_TICK_ERROR',
        occurredAt: now,
        message,
      })
    } catch (auditError) {
      // 审计写不进去不能装作无事：fail-closed 上抛，让整轮失败、下一轮重试。
      // 审计系统故障优先于单轮吞吐（04b 原则：不把审计失败当成功）。
      throw new Error(`WORKER_TICK_ERROR 审计写入失败（原 tick 错误：${message}）`, { cause: auditError })
    }
    // 阶段六 T7（I-02）：审计落库成功后才发即时信号（顺序保证"信号不先于事实"）。
    // tenant 从 intent 行解析——systemCaller.tenant 是开发服务账号，多租户会错标。
    // 回调异常吞掉：告警是观测增强，绝不改变 worker 控制流（上面的审计写失败
    // fail-closed 语义只针对审计本身，不扩展到告警通道）。
    try {
      this.deps.onTickError?.({
        intentId,
        tenant: this.intents.get(intentId)?.tenant ?? '',
        message,
      })
    } catch {
      // 告警通道故障静默降级（持久审计行已落，重启后仍可由持久源合成）
    }
  }

  /** started 且引擎状态未终态的意图（06 §2 发现查询；按创建时间，限本轮上限）。 */
  private discoverCandidates(now: Date): string[] {
    void now
    // H1（契约 §3.6）：只排除"纯等待人工"的实例——**既无 ready/running 步骤、
    // 又存在 waiting/await_approval gate**。这类实例 tick 只会空转。
    //
    // 两个条件必须同时成立：
    //  - 新建实例的步骤初始全是 pending（首次 tick 才由调度器转 ready），若只看
    //    "无 ready/running" 会把所有刚启动的实例一起排除；
    //  - 含等待 gate 但同时还有并行可执行分支的实例必须照常拾取（评审 #7）。
    return this.deps.storage
      .prepare<{ intent_id: string }>(
        `SELECT i.intent_id
           FROM boss_agent_workflow_intents i
           JOIN boss_agent_workflow_instances w ON w.workflow_id = i.engine_workflow_id
          WHERE i.phase='started'
            AND w.status NOT IN ('succeeded','failed','cancelled')
            AND NOT EXISTS (SELECT 1 FROM boss_agent_workflow_derivation_state ds
                             WHERE ds.intent_id = i.intent_id
                               AND ds.consecutive_failures >= ?)
            AND NOT (
              NOT EXISTS (SELECT 1 FROM boss_agent_workflow_steps rs
                           WHERE rs.workflow_id = w.workflow_id
                             AND rs.status IN ('ready','running'))
              AND EXISTS (SELECT 1 FROM boss_agent_workflow_steps gs
                           WHERE gs.workflow_id = w.workflow_id
                             AND gs.status = 'waiting' AND gs.wait_reason = 'await_approval')
            )
          ORDER BY i.created_at
          LIMIT ?`,
      )
      .all(DERIVATION_FAILURE_HARD_THRESHOLD, this.maxPerLoop)
      .map((r) => r.intent_id)
  }

  /** 优雅停止：不再领新意图，等当前 tick 结束（05 §3.2 时间片上限保护）。 */
  async stop(): Promise<void> {
    this.stopping = true
    await this.drainInFlight()
  }

  private async drainInFlight(): Promise<void> {
    if (this.inFlight) {
      try {
        await this.inFlight
      } catch {
        // 单个 tick 失败不影响停机；下一轮/恢复处理
      }
      this.inFlight = null
    }
  }

  /** 测试/运维观察当前 worker 租约。 */
  currentLease(): AcquiredLease | null {
    const row = this.deps.storage
      .prepare<{ owner: string; token: string; lease_until: number }>(
        "SELECT owner, token, lease_until FROM boss_agent_workflow_worker_lease WHERE lock_key='worker-loop'",
      )
      .get()
    return row ? { lockKey: 'worker-loop', owner: row.owner, token: row.token, leaseUntil: row.lease_until } : null
  }
}

function isRecoverBusy(error: unknown): boolean {
  return !!error && typeof error === 'object' && 'code' in error && (error as { code?: string }).code === 'wf-recover-busy'
}

/** H2：执行权已丢失（worker-loop 被过期接管）。 */
function isLeaseLost(error: unknown): boolean {
  return !!error && typeof error === 'object' && 'code' in error && (error as { code?: string }).code === 'wf-lease-lost'
}

/** H3-1：迟到执行者证据被接管状态围栏拦截（区别于失租/任务错误的独立 code）。 */
function isEvidenceSuperseded(error: unknown): boolean {
  return !!error && typeof error === 'object' && 'code' in error && (error as { code?: string }).code === 'wf-evidence-superseded'
}

/** H3-2：实时推导熔断停推（不是任务故障，不记 WORKER_TICK_ERROR）。 */
function isDerivationParked(error: unknown): boolean {
  return !!error && typeof error === 'object' && 'code' in error && (error as { code?: string }).code === 'wf-derivation-parked'
}

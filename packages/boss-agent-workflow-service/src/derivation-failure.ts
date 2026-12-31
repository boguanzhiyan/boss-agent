import type { BossAgentStorage } from '@boss-agent/storage'

/**
 * 实时推导失败的作用域（ExecutionEntry.runTick 中两个 reconstructed=0 推导点，
 * H3-2 冻结设计 §3）。
 */
export type DerivationScope = 'step-events' | 'approval-reconcile'

/**
 * 实时推导熔断阈值（仅常量，不提供环境变量热配；H3-2 §3.2）。
 * SOFT：连续失败达到该值时开持久 gap + 跨阈值告警，并开始指数退避；
 * HARD：达到该值时该意图被停推（discoverCandidates 过滤），等待人工 resume。
 */
export const DERIVATION_FAILURE_SOFT_THRESHOLD = 3
export const DERIVATION_FAILURE_HARD_THRESHOLD = 5

/** 退避：5s 起指数，封顶 5 分钟。 */
export function derivationBackoffMs(consecutiveFailures: number): number {
  const exponent = Math.max(0, Math.min(consecutiveFailures - 1, 6))
  return Math.min(5_000 * 2 ** exponent, 300_000)
}

interface StateRow {
  consecutive_failures: number
  first_failed_at: string
  last_failed_at: string
  last_message: string | null
  gap_opened: number
}

export interface RecordFailureResult {
  consecutiveFailures: number
  /** 本次是否应（且已在计数行上标记）开持久 gap。 */
  gapShouldOpen: boolean
  /** 非 null 表示本次跨过敏感告警档（=3/6/9…），值为失败次数。 */
  crossedBreakerAt: number | null
  hardParked: boolean
}

/**
 * 实时推导失败计数（H3-2 §3.2-①）。
 *
 * 关键边界：所有写入都在**独立事务**中完成，与业务 tick 的提交分离——
 * 业务状态已 COMMIT 后才跑实时推导；计数/gap 失败绝不回滚业务，业务也不
 * 依赖计数事务。存储持续不可写时由调用方走 stderr + WORKER_DERIVATION_RECORD_FAILED
 * 的可观察降级（不静默），本仓储不吞错。
 */
export class DerivationFailureRepository {
  constructor(private readonly storage: BossAgentStorage) {}

  /**
   * 记录一次连续失败（UPSERT +1），返回事后的完整状态。独立事务。
   * 达软阈值的当次把 gap_opened 置 1（gap 行本身由调用方在独立事务中开，
   * 二者失败互不影响业务提交）。
   */
  recordFailure(
    intentId: string,
    scope: DerivationScope,
    message: string | null,
    now: Date = new Date(),
  ): RecordFailureResult {
    const ts = now.toISOString()
    const msg = message === null ? null : message.slice(0, 500)
    return this.storage.transaction((tx) => {
      const existing = tx
        .prepare<StateRow>(
          `SELECT consecutive_failures, first_failed_at, last_failed_at, last_message, gap_opened
             FROM boss_agent_workflow_derivation_state
            WHERE intent_id=? AND scope=?`,
        )
        .get(intentId, scope)
      let consecutiveFailures: number
      let gapOpenedBefore: number
      if (existing) {
        consecutiveFailures = existing.consecutive_failures + 1
        gapOpenedBefore = existing.gap_opened
        tx.prepare(
          `UPDATE boss_agent_workflow_derivation_state
              SET consecutive_failures=?, last_failed_at=?, last_message=?
            WHERE intent_id=? AND scope=?`,
        ).run(consecutiveFailures, ts, msg, intentId, scope)
      } else {
        consecutiveFailures = 1
        gapOpenedBefore = 0
        tx.prepare(
          `INSERT INTO boss_agent_workflow_derivation_state
             (intent_id, scope, consecutive_failures, first_failed_at, last_failed_at, last_message, gap_opened)
           VALUES (?,?,?,?,?,?,0)`,
        ).run(intentId, scope, consecutiveFailures, ts, ts, msg)
      }

      // 跨软阈值的当次标记 gap_opened（确定性 gap 由调用方 openGapTx）。
      let gapShouldOpen = false
      if (consecutiveFailures >= DERIVATION_FAILURE_SOFT_THRESHOLD && gapOpenedBefore === 0) {
        gapShouldOpen = true
        tx.prepare('UPDATE boss_agent_workflow_derivation_state SET gap_opened=1 WHERE intent_id=? AND scope=?')
          .run(intentId, scope)
      }
      const crossedBreakerAt =
        consecutiveFailures % DERIVATION_FAILURE_SOFT_THRESHOLD === 0 ? consecutiveFailures : null
      return {
        consecutiveFailures,
        gapShouldOpen,
        crossedBreakerAt,
        hardParked: consecutiveFailures >= DERIVATION_FAILURE_HARD_THRESHOLD,
      }
    })
  }

  /** 实时路径成功：删除计数行（连续失败归零）。重建路径成功不得调用本方法。 */
  clearOnRealtimeSuccess(intentId: string, scope: DerivationScope): boolean {
    return this.storage.transaction((tx) => {
      const changed = tx
        .prepare('DELETE FROM boss_agent_workflow_derivation_state WHERE intent_id=? AND scope=?')
        .run(intentId, scope)
      return changed.changes > 0
    })
  }

  /**
   * 人工 resume：显式清零计数（gap 关闭仍走独立 acknowledge，不自动关）。
   * 返回是否删除了行（无可清状态时 false，调用方据此返回 409/幂等结果）。
   */
  resumeAll(intentId: string): boolean {
    return this.storage.transaction((tx) => {
      const changed = tx
        .prepare('DELETE FROM boss_agent_workflow_derivation_state WHERE intent_id=?')
        .run(intentId)
      return changed.changes > 0
    })
  }

  get(intentId: string, scope: DerivationScope): {
    consecutiveFailures: number
    hardParked: boolean
    lastFailedAt: string
    lastMessage: string | null
  } | null {
    const row = this.storage
      .prepare<StateRow>(
        `SELECT consecutive_failures, first_failed_at, last_failed_at, last_message, gap_opened
           FROM boss_agent_workflow_derivation_state WHERE intent_id=? AND scope=?`,
      )
      .get(intentId, scope)
    if (!row) return null
    return {
      consecutiveFailures: row.consecutive_failures,
      hardParked: row.consecutive_failures >= DERIVATION_FAILURE_HARD_THRESHOLD,
      lastFailedAt: row.last_failed_at,
      lastMessage: row.last_message,
    }
  }

  /**
   * 软阈值指数退避：任一 scope 连续失败达 SOFT 且距上次失败不足退避窗口时，
   * Worker 本轮跳过该意图（不调用 advanceFor），避免 WORKER_TICK_ERROR 刷屏。
   * 硬阈值由 discoverCandidates 的 SQL 直接排除。
   */
  shouldBackOff(intentId: string, now: Date = new Date()): boolean {
    for (const scope of ['step-events', 'approval-reconcile'] as DerivationScope[]) {
      const st = this.get(intentId, scope)
      if (!st || st.consecutiveFailures < DERIVATION_FAILURE_SOFT_THRESHOLD) continue
      const dueAt = new Date(st.lastFailedAt).getTime() + derivationBackoffMs(st.consecutiveFailures)
      if (now.getTime() < dueAt) return true
    }
    return false
  }

  /** 硬阈值停推的全部意图（Worker.discoverCandidates 过滤用）。 */
  parkedIntentIds(): string[] {
    const rows = this.storage
      .prepare<{ intent_id: string }>(
        `SELECT DISTINCT intent_id FROM boss_agent_workflow_derivation_state
          WHERE consecutive_failures >= ?`,
      )
      .all(DERIVATION_FAILURE_HARD_THRESHOLD)
    return rows.map((r) => r.intent_id)
  }

  /**
   * 候选过滤 SQL 片段（供 IntentRepository 查询拼 WHERE；参数化阈值常量，
   * 不拼接用户输入）。命中表示该意图已硬停推。
   */
  static notParkedWhere(intentColumn = 'intent_id'): { sql: string; params: number[] } {
    return {
      sql: `NOT EXISTS (SELECT 1 FROM boss_agent_workflow_derivation_state ds
             WHERE ds.intent_id = ${intentColumn}
               AND ds.consecutive_failures >= ?)`,
      params: [DERIVATION_FAILURE_HARD_THRESHOLD],
    }
  }
}

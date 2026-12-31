import { randomUUID } from 'node:crypto'
import type { BossAgentStorage } from '@boss-agent/storage'

/**
 * boss_agent_workflow_worker_lease 的获取/续租/释放（05 §3.1）。
 *
 * 锁只做 fencing 与单并发，不做身份认证。owner+token 双校验，
 * 接管换发新 token；旧持有者续租失败必须停止。
 */

export type LeaseKey = 'worker-loop' | 'global-recovery'

export interface AcquiredLease {
  lockKey: LeaseKey
  owner: string
  token: string
  leaseUntil: number
}

export class WorkerLeaseRepository {
  constructor(private readonly storage: BossAgentStorage) {}

  /**
   * 原子获取：无行 INSERT-ignore；行存在且过期则条件 UPDATE 接管（换发 token）。
   * 两语句在同一事务；未过期/被他人抢先 → null。
   */
  acquire(
    lockKey: LeaseKey,
    now: Date = new Date(),
    leaseMs: number = 30_000,
    ownerHint = 'recovery',
  ): AcquiredLease | null {
    const owner = `${ownerHint}:${process.pid ?? 0}:${randomUUID()}`
    const token = randomUUID()
    const until = now.getTime() + leaseMs
    const ts = now.toISOString()
    return this.storage.transaction(() => {
      const inserted = this.storage
        .prepare(
          `INSERT INTO boss_agent_workflow_worker_lease (lock_key,owner,token,lease_until,acquired_at)
           VALUES (?,?,?,?,?)
           ON CONFLICT(lock_key) DO NOTHING`,
        )
        .run(lockKey, owner, token, until, ts)
      if (inserted.changes === 1) {
        return { lockKey, owner, token, leaseUntil: until }
      }
      const taken = this.storage
        .prepare(
          `UPDATE boss_agent_workflow_worker_lease
             SET owner=?, token=?, lease_until=?, acquired_at=?
           WHERE lock_key=? AND lease_until<=?`,
        )
        .run(owner, token, until, ts, lockKey, now.getTime())
      if (taken.changes !== 1) return null
      return { lockKey, owner, token, leaseUntil: until }
    })
  }

  /** 续租：仅持有者；false 表示已失租，调用方必须停止。 */
  renew(lease: AcquiredLease, now: Date = new Date(), leaseMs: number = 30_000): boolean {
    const changed = this.storage
      .prepare(
        `UPDATE boss_agent_workflow_worker_lease
           SET lease_until=?
         WHERE lock_key=? AND owner=? AND token=? AND lease_until>?`,
      )
      .run(now.getTime() + leaseMs, lease.lockKey, lease.owner, lease.token, now.getTime())
    if (changed.changes === 1) {
      lease.leaseUntil = now.getTime() + leaseMs
      return true
    }
    return false
  }

  /**
   * 执行权是否仍由该租约持有（H2 fencing 的判定原语）。
   *
   * 这是"执行权"而非"进程存活"：被过期接管后 owner/token 都不再匹配，
   * 即使旧进程还活着也返回 false。调度器在派发每个步骤前调用它，
   * 保证失租的 Worker 不会产生新的外部副作用。
   */
  isHeld(lease: AcquiredLease, now: Date = new Date()): boolean {
    const row = this.storage
      .prepare<{ x: number }>(
        `SELECT 1 AS x FROM boss_agent_workflow_worker_lease
          WHERE lock_key=? AND owner=? AND token=? AND lease_until>?`,
      )
      .get(lease.lockKey, lease.owner, lease.token, now.getTime())
    return row !== undefined
  }

  /**
   * 同上，但只按 owner 判定（执行者标识已含每次获取时新生成的 UUID，
   * 接管必然换 owner）。供只持有 owner 字符串的执行入口做派发前自检。
   */
  isOwnerHeld(owner: string, now: Date = new Date()): boolean {
    const row = this.storage
      .prepare<{ x: number }>(
        "SELECT 1 AS x FROM boss_agent_workflow_worker_lease WHERE lock_key='worker-loop' AND owner=? AND lease_until>?",
      )
      .get(owner, now.getTime())
    return row !== undefined
  }

  /** 释放：owner+token 双校验；被接管后 DELETE 0 行是正常情况。 */
  release(lease: AcquiredLease): void {
    this.storage
      .prepare('DELETE FROM boss_agent_workflow_worker_lease WHERE lock_key=? AND owner=? AND token=?')
      .run(lease.lockKey, lease.owner, lease.token)
  }
}

import type { BossAgentStorage } from '@boss-agent/storage'
import { timeOrderedId } from '@boss-agent/contracts'
import type { Tx } from '@boss-agent/audit'
import { EVIDENCE_FAILURE_CODES } from './retry-safety.js'
import type { DispatchState } from './workflow-types.js'

/**
 * 补偿外呼尝试（H3-2 §5.3）。结构对齐正向 attempts，但作用于独立表，
 * 不进入 listRecoverable/审计正向推导等共享扫描。
 *
 * origin CAS 与正向 AttemptRepository 同构：补偿执行器持派发令牌回报，
 * 只接受 dispatched；恢复器/人工各有独立 origin。
 */

export interface CompensationAttemptRow {
  attemptId: string
  actionId: string
  callId: string
  attemptNo: number
  dispatchState: DispatchState
  dispatchLeaseToken: string | null
  externalRef: string | null
  resultRef: string | null
  failureCode: string | null
  createdAt: string
  updatedAt: string
}

interface DbRow {
  attempt_id: string
  action_id: string
  call_id: string
  attempt_no: number
  dispatch_state: DispatchState
  dispatch_lease_token: string | null
  external_ref: string | null
  result_ref: string | null
  failure_code: string | null
  created_at: string
  updated_at: string
}

function rowToAttempt(r: DbRow): CompensationAttemptRow {
  return {
    attemptId: r.attempt_id,
    actionId: r.action_id,
    callId: r.call_id,
    attemptNo: r.attempt_no,
    dispatchState: r.dispatch_state,
    dispatchLeaseToken: r.dispatch_lease_token,
    externalRef: r.external_ref,
    resultRef: r.result_ref,
    failureCode: r.failure_code,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  }
}

/**
 * 幂等键不在此表：它属于动作（`boss_agent_workflow_compensation_actions.idempotency_key`），
 * 有界重试与崩溃重放共用同一个键、只换 callId——本表按 action_id 可回连。
 */
export interface CreateCompensationAttemptInput {
  actionId: string
  leaseToken: string
}

export class CompensationAttemptRepository {
  constructor(private readonly storage: BossAgentStorage) {}

  listByAction(actionId: string): CompensationAttemptRow[] {
    return this.storage
      .prepare<DbRow>('SELECT * FROM boss_agent_workflow_compensation_attempts WHERE action_id=? ORDER BY attempt_no')
      .all(actionId)
      .map(rowToAttempt)
  }

  getByCallId(callId: string): CompensationAttemptRow | null {
    const row = this.storage
      .prepare<DbRow>('SELECT * FROM boss_agent_workflow_compensation_attempts WHERE call_id=?')
      .get(callId)
    return row ? rowToAttempt(row) : null
  }

  /** 该动作是否已有在途尝试（dispatched/uncertain）。 */
  hasInflight(actionId: string): boolean {
    const row = this.storage
      .prepare<{ c: number }>(
        `SELECT COUNT(*) AS c FROM boss_agent_workflow_compensation_attempts
          WHERE action_id=? AND dispatch_state IN ('dispatched','uncertain')`,
      )
      .get(actionId)
    return (row?.c ?? 0) > 0
  }

  /** 可被恢复扫描的在途补偿尝试（按外部系统）。 */
  listRecoverable(onlyActionIds?: string[]): CompensationAttemptRow[] {
    if (onlyActionIds && onlyActionIds.length === 0) return []
    if (onlyActionIds) {
      const placeholders = onlyActionIds.map(() => '?').join(',')
      return this.storage
        .prepare<DbRow>(
          `SELECT * FROM boss_agent_workflow_compensation_attempts
            WHERE dispatch_state IN ('dispatched','uncertain') AND action_id IN (${placeholders})`,
        )
        .all(...onlyActionIds)
        .map(rowToAttempt)
    }
    return this.storage
      .prepare<DbRow>(
        "SELECT * FROM boss_agent_workflow_compensation_attempts WHERE dispatch_state IN ('dispatched','uncertain')",
      )
      .all()
      .map(rowToAttempt)
  }

  /**
   * 认领动作后创建第 N 次补偿尝试：not_dispatched→dispatched CAS。
   * 已有在途尝试时返回 null（调用方不外呼）。
   */
  createAndDispatch(input: CreateCompensationAttemptInput, now: Date = new Date()): CompensationAttemptRow | null {
    return this.storage.transaction((tx) => this.createAndDispatchTx(tx, input, now))
  }

  /** 事务内版本：与动作置 dispatched 同事务，避免"attempt 已建但动作未更新"裂缝。 */
  createAndDispatchTx(tx: Tx, input: CreateCompensationAttemptInput, now: Date = new Date()): CompensationAttemptRow | null {
    if (this.inflightTx(tx, input.actionId)) return null
    const maxNo = tx
      .prepare<{ n: number | null }>('SELECT MAX(attempt_no) AS n FROM boss_agent_workflow_compensation_attempts WHERE action_id=?')
      .get(input.actionId)?.n ?? 0
    const attemptNo = maxNo + 1
    const attemptId = timeOrderedId(now.getTime())
    const callId = timeOrderedId(now.getTime() + attemptNo + 1)
    const ts = now.toISOString()
    tx.prepare(
      `INSERT INTO boss_agent_workflow_compensation_attempts
        (attempt_id,action_id,call_id,attempt_no,dispatch_state,dispatch_lease_token,
         external_ref,result_ref,failure_code,created_at,updated_at)
       VALUES (?,?,?,?,'dispatched',?,NULL,NULL,NULL,?,?)`,
    ).run(attemptId, input.actionId, callId, attemptNo, input.leaseToken, ts, ts)
    return this.getTx(tx, attemptId)
  }

  // ── origin CAS ──────────────────────────────────────────────────────

  /** 补偿执行器持令牌回报；CAS 只接受 dispatched 且令牌匹配。0 行=superseded。 */
  markEvidenceAsExecutorTx(
    tx: Tx,
    input: {
      attemptId: string
      leaseToken: string
      evidence:
        | { state: 'confirmed_succeeded'; resultRef?: string | null }
        | { state: 'confirmed_failed'; failureCode: string }
        | { state: 'uncertain'; reason: string }
    },
    externalRef: string | null,
    now: Date,
  ): { outcome: 'written' | 'superseded'; currentState: string; currentExternalRef: string | null } {
    const ts = now.toISOString()
    const { state, externalRef: ref, resultRef, failureCode } = (() => {
      switch (input.evidence.state) {
        case 'confirmed_succeeded':
          return { state: 'confirmed_succeeded', externalRef, resultRef: input.evidence.resultRef ?? null, failureCode: null }
        case 'confirmed_failed':
          return { state: 'confirmed_failed', externalRef: null, resultRef: null, failureCode: input.evidence.failureCode }
        case 'uncertain':
          return { state: 'uncertain', externalRef, resultRef: null, failureCode: input.evidence.reason }
      }
    })()
    const changed = tx.prepare(
      `UPDATE boss_agent_workflow_compensation_attempts
          SET dispatch_state=?, external_ref=COALESCE(?,external_ref), result_ref=?, failure_code=?, updated_at=?
        WHERE attempt_id=? AND dispatch_state='dispatched' AND dispatch_lease_token=?`,
    ).run(state, ref, resultRef, failureCode, ts, input.attemptId, input.leaseToken)
    if (changed.changes === 1) return { outcome: 'written', currentState: state, currentExternalRef: ref }
    const current = tx
      .prepare<{ dispatch_state: DispatchState; external_ref: string | null }>(
        'SELECT dispatch_state, external_ref FROM boss_agent_workflow_compensation_attempts WHERE attempt_id=?',
      )
      .get(input.attemptId)
    return {
      outcome: 'superseded',
      currentState: current?.dispatch_state ?? 'missing',
      currentExternalRef: current?.external_ref ?? null,
    }
  }

  /**
   * manual origin 证据（H3-2 §6.4，与正向 markEvidenceAsManualTx 同构）：
   * 经 workflow:resolve 权限的人工决议，或按已记录决议的 replay。
   * CAS 只接受 uncertain（补偿动作的 dispatched 由执行器/恢复器持令牌收敛）；
   * failure_code 由 basis 绑定命名空间，调用方无法传入自由码。
   */
  markEvidenceAsManualTx(
    tx: Tx,
    input: {
      attemptId: string
      basis: 'resolve' | 'replay'
      evidence:
        | { state: 'confirmed_succeeded' }
        | { state: 'confirmed_failed'; resolution: 'confirmed_failed' | 'compensated' }
      externalRef?: string | null
    },
    now: Date,
  ): { outcome: 'written' | 'superseded'; currentState: string } {
    const failureCode =
      input.evidence.state === 'confirmed_failed'
        ? input.basis === 'replay'
          ? EVIDENCE_FAILURE_CODES.manualCompensationReplayConfirmedFailed
          : input.evidence.resolution === 'compensated'
            ? EVIDENCE_FAILURE_CODES.manualCompensationResolveCompensated
            : EVIDENCE_FAILURE_CODES.manualCompensationResolveConfirmedFailed
        : null
    const ts = now.toISOString()
    const changed = tx
      .prepare(
        `UPDATE boss_agent_workflow_compensation_attempts
            SET dispatch_state=?, external_ref=COALESCE(?,external_ref),
                failure_code=COALESCE(?,failure_code), updated_at=?
          WHERE attempt_id=? AND dispatch_state='uncertain'`,
      )
      .run(
        input.evidence.state,
        input.evidence.state === 'confirmed_succeeded' ? (input.externalRef ?? null) : null,
        failureCode,
        ts,
        input.attemptId,
      )
    if (changed.changes === 1) return { outcome: 'written', currentState: input.evidence.state }
    const current = tx
      .prepare<{ dispatch_state: DispatchState }>(
        'SELECT dispatch_state FROM boss_agent_workflow_compensation_attempts WHERE attempt_id=?',
      )
      .get(input.attemptId)
    return { outcome: 'superseded', currentState: current?.dispatch_state ?? 'missing' }
  }

  /** 恢复器（只读回查，不持动作令牌）：终态结论只接受 dispatched/uncertain。 */
  markEvidenceAsRecoveryTx(
    tx: Tx,
    input: {
      attemptId: string
      evidence:
        | { state: 'confirmed_succeeded'; externalRef?: string | null }
        | { state: 'confirmed_failed'; kind: 'found-failed-no-side-effect' | 'not-found-safe' }
        | { state: 'uncertain'; reason: string }
    },
    now: Date,
  ): { outcome: 'written' | 'superseded'; currentState: string } {
    const ts = now.toISOString()
    const ev = input.evidence
    const state = ev.state
    const ext = ev.state === 'confirmed_succeeded' ? (ev.externalRef ?? null) : null
    const code =
      ev.state === 'confirmed_failed'
        ? `compensation-recovery:${ev.kind}`
        : ev.state === 'uncertain'
          ? ev.reason
          : null
    const changed = tx.prepare(
      `UPDATE boss_agent_workflow_compensation_attempts
          SET dispatch_state=?, external_ref=COALESCE(?,external_ref), failure_code=COALESCE(?,failure_code), updated_at=?
        WHERE attempt_id=? AND dispatch_state IN ('dispatched','uncertain')`,
    ).run(state, ext, code, ts, input.attemptId)
    if (changed.changes === 1) return { outcome: 'written', currentState: state }
    const current = tx
      .prepare<{ dispatch_state: DispatchState }>('SELECT dispatch_state FROM boss_agent_workflow_compensation_attempts WHERE attempt_id=?')
      .get(input.attemptId)
    return { outcome: 'superseded', currentState: current?.dispatch_state ?? 'missing' }
  }

  // ── 内部 ────────────────────────────────────────────────────────────

  private inflightTx(tx: Tx, actionId: string): boolean {
    const row = tx
      .prepare<{ c: number }>(
        `SELECT COUNT(*) AS c FROM boss_agent_workflow_compensation_attempts
          WHERE action_id=? AND dispatch_state IN ('not_dispatched','dispatched','uncertain')`,
      )
      .get(actionId)
    return (row?.c ?? 0) > 0
  }

  private getTx(tx: Tx, attemptId: string): CompensationAttemptRow | null {
    const row = tx.prepare<DbRow>('SELECT * FROM boss_agent_workflow_compensation_attempts WHERE attempt_id=?').get(attemptId)
    return row ? rowToAttempt(row) : null
  }
}

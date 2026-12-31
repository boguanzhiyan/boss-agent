import type { BossAgentStorage } from '@boss-agent/storage'
import type { Tx } from '@boss-agent/audit'
import { timeOrderedId } from '@boss-agent/contracts'
import { EVIDENCE_FAILURE_CODES } from './retry-safety.js'
import type { CallAttempt, DispatchState } from './workflow-types.js'

interface AttemptRow {
  attempt_id: string
  workflow_id: string
  step_id: string
  call_id: string
  attempt_no: number
  dispatch_state: DispatchState
  idempotency_key: string | null
  dispatch_lease_token: string | null
  external_ref: string | null
  result_ref: string | null
  failure_code: string | null
  created_at: string
  updated_at: string
}

function rowToAttempt(r: AttemptRow): CallAttempt {
  return {
    attemptId: r.attempt_id,
    workflowId: r.workflow_id,
    stepId: r.step_id,
    callId: r.call_id,
    attemptNo: r.attempt_no,
    dispatchState: r.dispatch_state,
    idempotencyKey: r.idempotency_key,
    dispatchLeaseToken: r.dispatch_lease_token,
    externalRef: r.external_ref,
    resultRef: r.result_ref,
    failureCode: r.failure_code,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  }
}

export interface CreateAttemptInput {
  workflowId: string
  stepId: string
  /** 稳定幂等键（写操作必填）；重试同逻辑操作由调用方复制原值 */
  idempotencyKey?: string | null
}

/**
 * origin 化条件 UPDATE 的结局：
 * - written：CAS 命中 1 行，证据已写入；
 * - superseded：0 行——当前态已不是该 origin 合法的 from 态（恢复器/人工已接管
 *   或已终态）。currentState 取自同事务 SELECT，仅供消息/信号使用，不参与判定。
 */
export type EvidenceWriteResult =
  | { outcome: 'written' }
  | { outcome: 'superseded'; currentState: string; currentExternalRef: string | null }

/**
 * 调用尝试持久化。核心并发原语：
 * dispatch 只能从 not_dispatched 原子迁移到 dispatched（CAS），
 * 保证同一 attempt 只有一个执行者拿到派发资格——但不保证 HTTP 物理只发一次（见设计文档）。
 */
export class AttemptRepository {
  constructor(private readonly storage: BossAgentStorage) {}

  /**
   * 创建 attempt 并原子完成 not_dispatched→dispatched。
   * 必须在已持有步骤租约后调用；attempt_no 在事务内取 max+1。
   * 返回 null 表示已有在途 attempt（被他进程抢先），调用方不得外呼。
   */
  createAndDispatch(
    input: CreateAttemptInput,
    leaseToken: string,
    now: Date = new Date(),
  ): CallAttempt | null {
    return this.storage.transaction((tx) => {
      // 已存在未终结 attempt：不再派发新的（同一步骤同时只有一个在途）
      const inflight = tx
        .prepare(
          `SELECT 1 FROM boss_agent_workflow_attempts
            WHERE step_id=? AND dispatch_state IN ('not_dispatched','dispatched','uncertain') LIMIT 1`,
        )
        .get(input.stepId)
      if (inflight) return null

      const maxRow = tx
        .prepare<{ n: number | null }>('SELECT MAX(attempt_no) n FROM boss_agent_workflow_attempts WHERE step_id=?')
        .get(input.stepId)
      const attemptNo = (maxRow?.n ?? 0) + 1

      const attemptId = timeOrderedId(now.getTime())
      const callId = timeOrderedId(now.getTime() + 1)
      const ts = now.toISOString()
      tx.prepare(
        `INSERT INTO boss_agent_workflow_attempts
          (attempt_id,workflow_id,step_id,call_id,attempt_no,dispatch_state,idempotency_key,
           dispatch_lease_token,external_ref,result_ref,failure_code,created_at,updated_at)
         VALUES (?,?,?,?,?, 'not_dispatched', ?, ?,NULL,NULL,NULL,?,?)`,
      ).run(
        attemptId, input.workflowId, input.stepId, callId, attemptNo,
        input.idempotencyKey ?? null, leaseToken, ts, ts,
      )

      // CAS 派发：只有刚插入且仍 not_dispatched 才能转换
      const changed = tx
        .prepare(
          `UPDATE boss_agent_workflow_attempts
             SET dispatch_state='dispatched', updated_at=?
           WHERE attempt_id=? AND dispatch_state='not_dispatched'`,
        )
        .run(ts, attemptId)
      if (changed.changes !== 1) {
        throw new Error('attempt 派发 CAS 失败')
      }
      return this.getByIdTx(tx, attemptId)!
    })
  }

  /**
   * executor origin 证据（H3-1 §3.2）：持派发令牌的执行者回报本次在途调用结果。
   * CAS 只接受 dispatched——状态 CAS 与令牌校验在同一条 UPDATE 内完成；
   * 接管不改写 attempt 的 lease token，仅凭令牌挡不住迟到响应，状态 CAS 才是围栏。
   * 0 行 = 已被恢复器/人工决议取代（superseded），不抛错，由调用方读返回值处理。
   */
  markEvidenceAsExecutorTx(
    tx: Tx,
    input: {
      attemptId: string
      leaseToken: string
      evidence:
        | { state: 'confirmed_succeeded'; resultRef?: string | null }
        | { state: 'confirmed_failed'; failureCode: string }
        | { state: 'uncertain'; reason: string }
      externalRef?: string | null
    },
    now: Date = new Date(),
  ): EvidenceWriteResult {
    const failureCode =
      input.evidence.state === 'confirmed_failed'
        ? input.evidence.failureCode
        : input.evidence.state === 'uncertain'
          ? input.evidence.reason
          : null
    return this.writeEvidenceTx(tx, {
      attemptId: input.attemptId,
      state: input.evidence.state,
      expectStates: ['dispatched'],
      leaseToken: input.leaseToken,
      externalRef: input.externalRef ?? null,
      resultRef: input.evidence.state === 'confirmed_succeeded' ? (input.evidence.resultRef ?? null) : null,
      failureCode,
    }, now)
  }

  /**
   * recovery origin 证据（H3-1 §5）：系统只读身份的外部回查结论，不持派发令牌。
   * 终态结论的 CAS 接受 dispatched（5a：同事务做既有步骤收敛）与 uncertain
   * （5b：只写证据、步骤保持 blocked，所有权归人工）；uncertain 结论只接受
   * dispatched（current=uncertain + unknown 走 repair，不执行证据 UPDATE）。
   * failure_code 由本方法按 kind 绑定 recovery: 命名空间，调用方无法传入自由码。
   */
  markEvidenceAsRecoveryTx(
    tx: Tx,
    input: {
      attemptId: string
      evidence:
        | { state: 'confirmed_succeeded' }
        | {
            state: 'confirmed_failed'
            kind: 'found-failed-no-side-effect' | 'not-found-safe'
          }
        | { state: 'uncertain'; reason: string }
      externalRef?: string | null
    },
    now: Date = new Date(),
  ): EvidenceWriteResult {
    const failureCode =
      input.evidence.state === 'confirmed_failed'
        ? input.evidence.kind === 'found-failed-no-side-effect'
          ? EVIDENCE_FAILURE_CODES.recoveryFoundFailedNoSideEffect
          : EVIDENCE_FAILURE_CODES.recoveryNotFoundSafe
        : input.evidence.state === 'uncertain'
          ? input.evidence.reason
          : null
    return this.writeEvidenceTx(tx, {
      attemptId: input.attemptId,
      state: input.evidence.state,
      expectStates:
        input.evidence.state === 'uncertain'
          ? ['dispatched']
          : ['dispatched', 'uncertain'],
      externalRef: input.externalRef ?? null,
      resultRef: null,
      failureCode,
    }, now)
  }

  /**
   * manual origin 证据（H3-1 §3.2 合并事务）：经 workflow:resolve 权限的人工决议，
   * 或按已记录决议的 replay。CAS 只接受 uncertain；confirmed_failed 的命名空间码
   * 由 basis + resolution 绑定（resolve 失败族的无副作用判定由服务层必填校验保证）。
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
    now: Date = new Date(),
  ): EvidenceWriteResult {
    const failureCode =
      input.evidence.state === 'confirmed_failed'
        ? input.basis === 'replay'
          ? EVIDENCE_FAILURE_CODES.manualReplay(input.evidence.resolution)
          : input.evidence.resolution === 'compensated'
            ? EVIDENCE_FAILURE_CODES.manualCompensated
            : EVIDENCE_FAILURE_CODES.manualConfirmedFailedNoSideEffect
        : null
    return this.writeEvidenceTx(tx, {
      attemptId: input.attemptId,
      state: input.evidence.state,
      expectStates: ['uncertain'],
      externalRef: input.externalRef ?? null,
      resultRef: null,
      // COALESCE 保留 uncertain 阶段的 reason 作为历史（既有行为）
      failureCode,
      coalesceFailureCode: true,
    }, now)
  }

  private writeEvidenceTx(
    tx: Tx,
    p: {
      attemptId: string
      state: DispatchState
      expectStates: readonly DispatchState[]
      leaseToken?: string
      externalRef: string | null
      resultRef: string | null
      failureCode: string | null
      coalesceFailureCode?: boolean
    },
    now: Date,
  ): EvidenceWriteResult {
    const statePlaceholders = p.expectStates.map(() => '?').join(',')
    const sql =
      `UPDATE boss_agent_workflow_attempts
         SET dispatch_state=?, external_ref=COALESCE(?,external_ref),
             result_ref=COALESCE(?,result_ref),
             failure_code=${p.coalesceFailureCode ? 'COALESCE(?,failure_code)' : '?'},
             updated_at=?
       WHERE attempt_id=? AND dispatch_state IN (${statePlaceholders})` +
      (p.leaseToken !== undefined ? ' AND dispatch_lease_token=?' : '')
    const changed = tx
      .prepare(sql)
      .run(
        p.state,
        p.externalRef,
        p.resultRef,
        p.failureCode,
        now.toISOString(),
        p.attemptId,
        ...p.expectStates,
        ...(p.leaseToken !== undefined ? [p.leaseToken] : []),
      )
    if (changed.changes === 1) return { outcome: 'written' }
    const current = tx
      .prepare<{ dispatch_state: DispatchState; external_ref: string | null }>(
        'SELECT dispatch_state, external_ref FROM boss_agent_workflow_attempts WHERE attempt_id=?',
      )
      .get(p.attemptId)
    return {
      outcome: 'superseded',
      currentState: current?.dispatch_state ?? 'missing',
      currentExternalRef: current?.external_ref ?? null,
    }
  }

  getByCallId(callId: string): CallAttempt | null {
    const row = this.storage
      .prepare<AttemptRow>('SELECT * FROM boss_agent_workflow_attempts WHERE call_id=?')
      .get(callId)
    return row ? rowToAttempt(row) : null
  }

  /** 事务内按 callId 重 SELECT（H3-1：宿主事务内所有权/状态重读）。 */
  getByCallIdTx(tx: Tx, callId: string): CallAttempt | null {
    const row = tx.prepare<AttemptRow>('SELECT * FROM boss_agent_workflow_attempts WHERE call_id=?').get(callId)
    return row ? rowToAttempt(row) : null
  }

  listByStep(stepId: string): CallAttempt[] {
    return this.storage
      .prepare<AttemptRow>('SELECT * FROM boss_agent_workflow_attempts WHERE step_id=? ORDER BY attempt_no')
      .all(stepId)
      .map(rowToAttempt)
  }

  /** 恢复扫描：所有处于 dispatched/uncertain、需要回查分类的尝试。 */
  listRecoverable(): CallAttempt[] {
    return this.storage
      .prepare<AttemptRow>(
        "SELECT * FROM boss_agent_workflow_attempts WHERE dispatch_state IN ('dispatched','uncertain')",
      )
      .all()
      .map(rowToAttempt)
  }

  /** 事务内按 attempt_id 重 SELECT（H3-1 §5.1：宿主事务内所有权/状态重读，丢弃过期快照）。 */
  getByIdTx(tx: Tx, attemptId: string): CallAttempt | null {
    const row = tx.prepare<AttemptRow>('SELECT * FROM boss_agent_workflow_attempts WHERE attempt_id=?').get(attemptId)
    return row ? rowToAttempt(row) : null
  }
}

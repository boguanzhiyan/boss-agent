/**
 * H3-1 测试夹具：三个证据 origin 的真实写入（真实 BossAgentStorage + 条件 CAS，
 * 不 mock）。旧的 attempts.markEvidence(id, state, opts) 裸签名已删除——
 * 任何测试放置证据都必须显式选择 origin，与生产调用点同一套 CAS 与
 * failure_code 命名空间（设计 §3.1/§3.5）。
 *
 * forceLegacyAttemptState 仅供"旧库残留"场景（§3.4）：直接 SQL 放置
 * 迁移前形状的行，模拟 H3-1 之前落库的历史证据，新代码不得用它代替 origin。
 */
import type { BossAgentStorage } from '@boss-agent/storage'
import {
  AttemptRepository,
  EVIDENCE_FAILURE_CODES,
  type DispatchState,
  type EvidenceWriteResult,
} from '@boss-agent/workflow'

type ExecutorEvidence =
  | { state: 'confirmed_succeeded'; resultRef?: string | null; externalRef?: string | null }
  // failureCode 自动加 executor-failed: 前缀（与 StepExecutor 生产路径一致）
  | { state: 'confirmed_failed'; failureCode?: string | null }
  | { state: 'uncertain'; reason: string }

/** executor origin：持派发令牌回报本次在途调用（CAS 仅 dispatched）。 */
export function executorReport(
  storage: BossAgentStorage,
  attempts: AttemptRepository,
  attemptId: string,
  evidence: ExecutorEvidence,
): EvidenceWriteResult {
  return storage.transaction((tx) => {
    const att = attempts.getByIdTx(tx, attemptId)
    if (!att || !att.dispatchLeaseToken) {
      throw new Error('fixture executorReport: attempt 不存在或无派发令牌')
    }
    if (evidence.state === 'confirmed_failed') {
      return attempts.markEvidenceAsExecutorTx(
        tx,
        {
          attemptId,
          leaseToken: att.dispatchLeaseToken,
          evidence: {
            state: 'confirmed_failed',
            failureCode: EVIDENCE_FAILURE_CODES.executorFailed(evidence.failureCode ?? 'rejected'),
          },
        },
      )
    }
    if (evidence.state === 'uncertain') {
      return attempts.markEvidenceAsExecutorTx(
        tx,
        { attemptId, leaseToken: att.dispatchLeaseToken, evidence: { state: 'uncertain', reason: evidence.reason } },
      )
    }
    return attempts.markEvidenceAsExecutorTx(tx, {
      attemptId,
      leaseToken: att.dispatchLeaseToken,
      evidence: { state: 'confirmed_succeeded', resultRef: evidence.resultRef ?? null },
      externalRef: evidence.externalRef ?? null,
    })
  })
}

type RecoveryEvidence =
  | { state: 'confirmed_succeeded'; externalRef?: string | null }
  | { state: 'confirmed_failed'; kind: 'found-failed-no-side-effect' | 'not-found-safe' }
  | { state: 'uncertain'; reason: string }

/** recovery origin：系统只读身份外部回查结论（不持令牌，CAS dispatched/uncertain）。 */
export function recoveryReport(
  storage: BossAgentStorage,
  attempts: AttemptRepository,
  attemptId: string,
  evidence: RecoveryEvidence,
): EvidenceWriteResult {
  return storage.transaction((tx) => {
    if (evidence.state === 'uncertain') {
      return attempts.markEvidenceAsRecoveryTx(tx, {
        attemptId,
        evidence: { state: 'uncertain', reason: evidence.reason },
      })
    }
    if (evidence.state === 'confirmed_failed') {
      return attempts.markEvidenceAsRecoveryTx(tx, {
        attemptId,
        evidence: { state: 'confirmed_failed', kind: evidence.kind },
      })
    }
    return attempts.markEvidenceAsRecoveryTx(tx, {
      attemptId,
      evidence: { state: 'confirmed_succeeded' },
      externalRef: evidence.externalRef ?? null,
    })
  })
}

/** manual origin：人工 resolve/replay 决议（CAS 仅 uncertain）。 */
export function manualReport(
  storage: BossAgentStorage,
  attempts: AttemptRepository,
  attemptId: string,
  evidence:
    | { state: 'confirmed_succeeded'; externalRef?: string | null }
    | { state: 'confirmed_failed'; resolution: 'confirmed_failed' | 'compensated' },
  basis: 'resolve' | 'replay' = 'resolve',
): EvidenceWriteResult {
  return storage.transaction((tx) =>
    attempts.markEvidenceAsManualTx(
      tx,
      {
        attemptId,
        basis,
        evidence:
          evidence.state === 'confirmed_succeeded'
            ? { state: 'confirmed_succeeded' }
            : { state: 'confirmed_failed', resolution: evidence.resolution },
        externalRef: evidence.state === 'confirmed_succeeded' ? evidence.externalRef ?? null : null,
      },
    ),
  )
}

/**
 * 旧库残留夹具（仅 §3.4 场景）：直接 UPDATE attempt 状态/failure_code，
 * 绕过 origin CAS，模拟 H3-1 之前或外部来源写入的历史行。
 */
export function forceLegacyAttemptState(
  storage: BossAgentStorage,
  attemptId: string,
  fields: { dispatchState?: DispatchState; failureCode?: string | null },
): void {
  storage.transaction((tx) => {
    if (fields.dispatchState !== undefined) {
      tx.prepare('UPDATE boss_agent_workflow_attempts SET dispatch_state=?, updated_at=? WHERE attempt_id=?')
        .run(fields.dispatchState, new Date().toISOString(), attemptId)
    }
    if (fields.failureCode !== undefined) {
      tx.prepare('UPDATE boss_agent_workflow_attempts SET failure_code=?, updated_at=? WHERE attempt_id=?')
        .run(fields.failureCode, new Date().toISOString(), attemptId)
    }
  })
}

import type { BossAgentStorage } from '@boss-agent/storage'
import type { Tx } from '@boss-agent/audit'
import { timeOrderedId } from '@boss-agent/contracts'
import type { Reconciliation, Resolution } from './workflow-types.js'

interface ReconRow {
  reconciliation_id: string
  workflow_id: string
  step_id: string
  attempt_call_id: string
  external_system: string
  external_ref: string | null
  status: 'open' | 'resolved'
  resolution: Resolution | null
  evidence: string | null
  owner: string
  due_at: number
  created_at: string
  resolved_at: string | null
}

function rowToRecon(r: ReconRow): Reconciliation {
  return {
    reconciliationId: r.reconciliation_id,
    workflowId: r.workflow_id,
    stepId: r.step_id,
    attemptCallId: r.attempt_call_id,
    externalSystem: r.external_system,
    externalRef: r.external_ref,
    status: r.status,
    resolution: r.resolution,
    evidence: r.evidence,
    owner: r.owner,
    dueAt: r.due_at,
    createdAt: r.created_at,
    resolvedAt: r.resolved_at,
  }
}

export interface OpenReconciliationInput {
  workflowId: string
  stepId: string
  attemptCallId: string
  externalSystem: string
  externalRef?: string | null
  owner: string
  dueAt: number
}

/**
 * 对账责任持久化。
 * - 创建是 upsert：同一 (workflow,step,attempt) 只保留一条责任（UNIQUE 约束兜底）。
 * - 关闭是 CAS：open→resolved 必须带验证过的 resolution+evidence；
 *   证据真实性由调用方（系统身份回查）保证，DB CHECK 只保证字段完整。
 */
export class ReconciliationRepository {
  constructor(private readonly storage: BossAgentStorage) {}

  open(input: OpenReconciliationInput, now: Date = new Date()): Reconciliation {
    return this.openWithFlag(input, now).record
  }

  /** 同 open，但额外告知本次是否新建（恢复器用于判断"本次开启"）。 */
  openWithFlag(input: OpenReconciliationInput, now: Date = new Date()): { record: Reconciliation; created: boolean } {
    return this.storage.transaction((tx) => this.openWithFlagTx(tx, input, now))
  }

  /**
   * 事务内开启对账责任（H3-1：executor uncertain / recovery unknown 与证据同事务）。
   * upsert 语义不变：同键已存在时返回 created:false，不产生写入。
   */
  openWithFlagTx(tx: Tx, input: OpenReconciliationInput, now: Date = new Date()): { record: Reconciliation; created: boolean } {
    const existing = tx
      .prepare<ReconRow>(
        'SELECT * FROM boss_agent_workflow_reconciliations WHERE workflow_id=? AND step_id=? AND attempt_call_id=?',
      )
      .get(input.workflowId, input.stepId, input.attemptCallId)
    if (existing) return { record: rowToRecon(existing), created: false }

    const id = timeOrderedId(now.getTime())
    const ts = now.toISOString()
    tx.prepare(
      `INSERT INTO boss_agent_workflow_reconciliations
          (reconciliation_id,workflow_id,step_id,attempt_call_id,external_system,external_ref,
           status,resolution,evidence,owner,due_at,created_at,resolved_at)
         VALUES (?,?,?,?,?,?,'open',NULL,NULL,?,?,?,NULL)`,
    ).run(
      id, input.workflowId, input.stepId, input.attemptCallId,
      input.externalSystem, input.externalRef ?? null, input.owner, input.dueAt, ts,
    )
    return { record: this.getByIdTx(tx, id)!, created: true }
  }

  /** 事务内按 id 重 SELECT（H3-1：宿主事务的所有权/状态重读，不使用事务外快照）。 */
  getByIdTx(tx: Pick<BossAgentStorage, 'prepare'>, id: string): Reconciliation | null {
    const row = tx.prepare<ReconRow>('SELECT * FROM boss_agent_workflow_reconciliations WHERE reconciliation_id=?').get(id)
    return row ? rowToRecon(row) : null
  }

  /**
   * 事务内按 UNIQUE 键查 open 对账（H3-1 §5.1 步骤 2：恢复器让路给人工所有权）。
   * 含 legacy-reopen 标记行；只认 status='open'。
   */
  findOpenTx(
    tx: Pick<BossAgentStorage, 'prepare'>,
    key: { workflowId: string; stepId: string; attemptCallId: string },
  ): Reconciliation | null {
    const row = tx
      .prepare<ReconRow>(
        `SELECT * FROM boss_agent_workflow_reconciliations
          WHERE workflow_id=? AND step_id=? AND attempt_call_id=? AND status='open'`,
      )
      .get(key.workflowId, key.stepId, key.attemptCallId)
    return row ? rowToRecon(row) : null
  }

  /**
   * 事务内按 UNIQUE 键查任意状态对账行（H3-1 §5.1 步骤 5b：open 已让路，
   * 此处只可能读到 resolved 行，供恢复报告 C1/C2a/C2b 分类）。
   */
  findByKeyTx(
    tx: Pick<BossAgentStorage, 'prepare'>,
    key: { workflowId: string; stepId: string; attemptCallId: string },
  ): Reconciliation | null {
    const row = tx
      .prepare<ReconRow>(
        'SELECT * FROM boss_agent_workflow_reconciliations WHERE workflow_id=? AND step_id=? AND attempt_call_id=?',
      )
      .get(key.workflowId, key.stepId, key.attemptCallId)
    return row ? rowToRecon(row) : null
  }

  /**
   * CAS 关闭责任。只有 open 且 resolution/evidence 齐备才成功（DB CHECK 双保险）。
   * 重复关闭/证据为空返回 false。
   */
  resolve(
    reconciliationId: string,
    resolution: Resolution,
    evidence: string,
    externalRef: string | null,
    now: Date = new Date(),
  ): boolean {
    // 应用层防线：非法枚举/空证据在进入 DB CHECK 前拒绝
    const allowed: Resolution[] = ['confirmed_succeeded', 'confirmed_failed', 'compensated']
    if (!allowed.includes(resolution)) return false
    if (!evidence || !evidence.trim()) return false
    return this.storage.transaction((tx) =>
      this.resolveTx(tx, reconciliationId, resolution, evidence, externalRef, now),
    )
  }

  /**
   * 事务内 CAS 关闭责任（H3-1 §3.2：与证据 CAS、步骤收敛同一宿主事务）。
   * 只做条件 UPDATE；枚举/证据非空由宿主在事务外校验。0 行返回 false，
   * 宿主按冲突回滚整事务。
   */
  resolveTx(
    tx: Tx,
    reconciliationId: string,
    resolution: Resolution,
    evidence: string,
    externalRef: string | null,
    now: Date = new Date(),
  ): boolean {
    const changed = tx
      .prepare(
        `UPDATE boss_agent_workflow_reconciliations
           SET status='resolved', resolution=?, evidence=?, external_ref=COALESCE(?,external_ref), resolved_at=?
         WHERE reconciliation_id=? AND status='open'`,
      )
      .run(resolution, evidence.trim(), externalRef, now.toISOString(), reconciliationId)
    return changed.changes === 1
  }

  /**
   * H3-1 §3.4 C2b：resolved→open 翻案（人工冲突裁决/撤销旧 resolved 决议）。
   * 只做条件 UPDATE：CAS 仅接受 resolved；resolution/resolved_at/evidence 置 NULL
   * （0003 CHECK 要求 open 行 resolution IS NULL AND resolved_at IS NULL），
   * external_ref 保留；owner 带翻案标记。0 行返回 false，宿主按冲突回滚整事务。
   * 旧值留痕由宿主从事务内重 SELECT 的行取，写入 REOPENED 事件载荷。
   */
  reopenResolvedTx(
    tx: Tx,
    reconciliationId: string,
    owner: string,
  ): boolean {
    const changed = tx
      .prepare(
        `UPDATE boss_agent_workflow_reconciliations
           SET status='open', resolution=NULL, resolved_at=NULL, evidence=NULL, owner=?
         WHERE reconciliation_id=? AND status='resolved'`,
      )
      .run(owner, reconciliationId)
    return changed.changes === 1
  }

  listOpen(now: Date = new Date()): Reconciliation[] {
    return this.storage
      .prepare<ReconRow>('SELECT * FROM boss_agent_workflow_reconciliations WHERE status=? ORDER BY due_at')
      .all('open')
      .map(rowToRecon)
      // 应用层标注过期（不在 SQL 里改状态）
  }

  listOverdue(now: Date = new Date()): Reconciliation[] {
    return this.storage
      .prepare<ReconRow>('SELECT * FROM boss_agent_workflow_reconciliations WHERE status=? AND due_at < ?')
      .all('open', now.getTime())
      .map(rowToRecon)
  }
}

import { randomUUID } from 'node:crypto'
import type { BossAgentStorage } from '@boss-agent/storage'
import type { Tx } from '@boss-agent/audit'
import type {
  CasResult,
  CreateIntentInput,
  CreateResult,
  IntentPhase,
  IntentRow,
  MaterializationLease,
} from './types.js'

interface IntentRowDb {
  intent_id: string
  def_name: string
  def_version: string
  tenant: string
  subject: string
  created_by: string
  session_id: string | null
  arguments_hash: string
  arguments_json: string | null
  caller_context_json: string | null
  idempotency_key: string | null
  tool_bindings_json: string | null
  phase: IntentPhase
  engine_workflow_id: string | null
  failure_code: string | null
  conflict_detail: string | null
  materializing_owner: string | null
  materializing_token: string | null
  materializing_until: number | null
  created_audit_id: string | null
  created_at: string
  started_at: string | null
}

function mapRow(r: IntentRowDb): IntentRow {
  return {
    intentId: r.intent_id,
    defName: r.def_name,
    defVersion: r.def_version,
    tenant: r.tenant,
    subject: r.subject,
    createdBy: r.created_by,
    sessionId: r.session_id,
    argumentsHash: r.arguments_hash,
    argumentsJson: r.arguments_json,
    callerContextJson: r.caller_context_json,
    idempotencyKey: r.idempotency_key,
    toolBindingsJson: r.tool_bindings_json,
    phase: r.phase,
    engineWorkflowId: r.engine_workflow_id,
    failureCode: r.failure_code,
    conflictDetail: r.conflict_detail,
    materializingOwner: r.materializing_owner,
    materializingToken: r.materializing_token,
    materializingUntil: r.materializing_until,
    createdAuditId: r.created_audit_id,
    createdAt: r.created_at,
    startedAt: r.started_at,
  }
}

export const DEFAULT_MATERIALIZING_LEASE_MS = 60_000

export class IntentRepository {
  constructor(private readonly storage: BossAgentStorage) {}

  /** T1：创建意图（created）。幂等键冲突时区分同参回放与异参冲突（04 §5）。 */
  create(input: CreateIntentInput, now: Date = new Date()): CreateResult {
    return this.storage.transaction((tx) => this.createTx(tx, input, now))
  }

  /** T1 事务内版本（与 A 类审计同事务，G7）。 */
  createTx(tx: Tx, input: CreateIntentInput, now: Date = new Date()): CreateResult {
    const ts = now.toISOString()
    try {
      tx.prepare(
          `INSERT INTO boss_agent_workflow_intents
             (intent_id,def_name,def_version,tenant,subject,created_by,session_id,arguments_hash,
              arguments_json,caller_context_json,idempotency_key,tool_bindings_json,phase,created_audit_id,created_at)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,'created',?,?)`,
        )
        .run(
          input.intentId,
          input.defName,
          input.defVersion,
          input.tenant,
          input.subject,
          input.createdBy,
          input.sessionId ?? null,
          input.argumentsHash,
          input.argumentsJson ?? null,
          input.callerContextJson ?? null,
          input.idempotencyKey ?? null,
          input.toolBindingsJson ?? null,
          input.createdAuditId ?? null,
          ts,
        )
      return { outcome: 'created', intent: mapRow(this.getRowTx(tx, input.intentId)!) }
    } catch (error) {
      if (input.idempotencyKey == null) throw error
      const existing = this.findByIdempotencyKey(
        input.tenant,
        input.createdBy,
        input.idempotencyKey,
      )
      if (!existing) throw error
      if (existing.argumentsHash === input.argumentsHash) {
        return { outcome: 'idempotent-replay', intent: existing }
      }
      return {
        outcome: 'idempotency-conflict',
        existingIntentId: existing.intentId,
        existingArgumentsHash: existing.argumentsHash,
      }
    }
  }

  get(intentId: string): IntentRow | null {
    const row = this.storage
      .prepare<IntentRowDb>('SELECT * FROM boss_agent_workflow_intents WHERE intent_id=?')
      .get(intentId)
    return row ? mapRow(row) : null
  }

  /** 同租户读：不存在返回 null（不泄露跨租户存在性由 service 层统一成 404）。 */
  getInTenant(intentId: string, tenant: string): IntentRow | null {
    const row = this.storage
      .prepare<IntentRowDb>('SELECT * FROM boss_agent_workflow_intents WHERE intent_id=? AND tenant=?')
      .get(intentId, tenant)
    return row ? mapRow(row) : null
  }

  /** 按引擎实例反查意图（恢复/取消收敛用）。 */
  getByEngineWorkflowId(engineWorkflowId: string): IntentRow | null {
    const row = this.storage
      .prepare<IntentRowDb>('SELECT * FROM boss_agent_workflow_intents WHERE engine_workflow_id=?')
      .get(engineWorkflowId)
    return row ? mapRow(row) : null
  }

  /** 列出所有处于某 phase 的意图（recoverGlobal 用）。 */
  listByPhase(phase: IntentPhase): IntentRow[] {
    return this.storage
      .prepare<IntentRowDb>('SELECT * FROM boss_agent_workflow_intents WHERE phase=? ORDER BY created_at')
      .all(phase)
      .map(mapRow)
  }

  /**
   * 全部已物化意图（engine_workflow_id 非空），**含终态**（04b §4 E 项：
   * 终态意图同样可能缺步骤事件，不得跳过）。分批参数预留。
   */
  listMaterialized(opts: { limit?: number; offset?: number } = {}): IntentRow[] {
    const limit = Math.min(opts.limit ?? 500, 1000)
    const offset = opts.offset ?? 0
    return this.storage
      .prepare<IntentRowDb>(
        'SELECT * FROM boss_agent_workflow_intents WHERE engine_workflow_id IS NOT NULL ORDER BY created_at LIMIT ? OFFSET ?',
      )
      .all(limit, offset)
      .map(mapRow)
  }

  listByTenant(
    tenant: string,
    opts: { createdBy?: string; limit?: number; offset?: number; phase?: string; defName?: string } = {},
  ): IntentRow[] {
    const limit = Math.min(opts.limit ?? 50, 200)
    const offset = Math.max(opts.offset ?? 0, 0)
    // 阶段 3 C1：phase/defName 精确筛选 + offset 分页；条件动态拼接但值全部参数化
    const conds: string[] = ['tenant=?']
    const params: unknown[] = [tenant]
    if (opts.createdBy) {
      conds.push('created_by=?')
      params.push(opts.createdBy)
    }
    if (opts.phase) {
      conds.push('phase=?')
      params.push(opts.phase)
    }
    if (opts.defName) {
      conds.push('def_name=?')
      params.push(opts.defName)
    }
    params.push(limit, offset)
    return this.storage
      .prepare<IntentRowDb>(
        `SELECT * FROM boss_agent_workflow_intents WHERE ${conds.join(' AND ')} ORDER BY created_at DESC LIMIT ? OFFSET ?`,
      )
      .all(...(params as [string, ...number[]]))
      .map(mapRow)
  }

  /**
   * T2/T5：取得物化资格。
   * - fromCreated=true：created→materializing（T2）
   * - fromCreated=false：start_failed→materializing（T5，显式重试）
   * 同事务写随机 owner/token/until；不匹配返回 changed:false。
   */
  beginMaterialization(
    intentId: string,
    fromCreated: boolean,
    now: Date = new Date(),
    leaseMs: number = DEFAULT_MATERIALIZING_LEASE_MS,
  ): (CasResult & { lease?: MaterializationLease }) {
    const fromPhase = fromCreated ? 'created' : 'start_failed'
    const owner = randomUUID()
    const token = randomUUID()
    const until = now.getTime() + leaseMs
    return this.storage.transaction((tx): CasResult & { lease?: MaterializationLease } => {
      const changed = tx
        .prepare(
          `UPDATE boss_agent_workflow_intents
             SET phase='materializing', materializing_owner=?, materializing_token=?,
                 materializing_until=?, failure_code=NULL, conflict_detail=NULL
           WHERE intent_id=? AND phase=?`,
        )
        .run(owner, token, until, intentId, fromPhase)
      if (changed.changes !== 1) {
        const cur = this.getRowTx(tx, intentId)
        return { changed: false, reason: cur ? 'phase-mismatch' : 'not-found' }
      }
      return { changed: true, intent: this.get(intentId)!, lease: { owner, token, leaseUntil: until } }
    })
  }

  /** 续租：仅持有者可续；changes=0 即失租，调用方必须停止物化（04 §1.2）。 */
  renewMaterialization(
    intentId: string,
    lease: MaterializationLease,
    now: Date = new Date(),
    leaseMs: number = DEFAULT_MATERIALIZING_LEASE_MS,
  ): boolean {
    const changed = this.storage
      .prepare(
        `UPDATE boss_agent_workflow_intents
           SET materializing_until=?
         WHERE intent_id=? AND phase='materializing'
           AND materializing_owner=? AND materializing_token=?`,
      )
      .run(now.getTime() + leaseMs, intentId, lease.owner, lease.token)
    return changed.changes === 1
  }

  /** T3：持有者 CAS 完成物化 → started。 */
  completeMaterialization(
    intentId: string,
    lease: MaterializationLease,
    engineWorkflowId: string,
    now: Date = new Date(),
  ): CasResult {
    return this.storage.transaction((tx) =>
      this.completeMaterializationTx(tx, intentId, lease, engineWorkflowId, now),
    )
  }

  /** T3 事务内版本（与 WORKFLOW_STARTED 审计同事务）。 */
  completeMaterializationTx(
    tx: Tx,
    intentId: string,
    lease: MaterializationLease,
    engineWorkflowId: string,
    now: Date = new Date(),
  ): CasResult {
    const changed = tx
      .prepare(
        `UPDATE boss_agent_workflow_intents
           SET phase='started', engine_workflow_id=?, started_at=?,
               materializing_owner=NULL, materializing_token=NULL, materializing_until=NULL
         WHERE intent_id=? AND phase='materializing'
           AND materializing_owner=? AND materializing_token=?`,
      )
      .run(engineWorkflowId, now.toISOString(), intentId, lease.owner, lease.token)
    if (changed.changes !== 1) {
      const cur = this.getRowTx(tx, intentId)
      return { changed: false, reason: cur ? 'lease-mismatch' : 'not-found' }
    }
    return { changed: true, intent: mapRow(this.getRowTx(tx, intentId)!) }
  }

  /** T4：持有者 CAS 标记结构冲突 → start_failed，清租约。 */
  failMaterialization(
    intentId: string,
    lease: MaterializationLease,
    failureCode: string,
    conflictDetail: string,
    now: Date = new Date(),
  ): CasResult {
    return this.storage.transaction((tx) =>
      this.failMaterializationTx(tx, intentId, lease, failureCode, conflictDetail, now),
    )
  }

  /** T4 事务内版本（与 START_FAILED 审计同事务）。 */
  failMaterializationTx(
    tx: Tx,
    intentId: string,
    lease: MaterializationLease,
    failureCode: string,
    conflictDetail: string,
    now: Date = new Date(),
  ): CasResult {
    const changed = tx
      .prepare(
        `UPDATE boss_agent_workflow_intents
           SET phase='start_failed', failure_code=?, conflict_detail=?,
               materializing_owner=NULL, materializing_token=NULL, materializing_until=NULL
         WHERE intent_id=? AND phase='materializing'
           AND materializing_owner=? AND materializing_token=?`,
      )
      .run(failureCode, conflictDetail, intentId, lease.owner, lease.token)
    if (changed.changes !== 1) {
      const cur = this.getRowTx(tx, intentId)
      return { changed: false, reason: cur ? 'lease-mismatch' : 'not-found' }
    }
    return { changed: true, intent: mapRow(this.getRowTx(tx, intentId)!) }
  }

  /** 仅物化对账器：接管租约已过期的 materializing，换发新 owner/token（04 §3.2）。 */
  takeOverStaleMaterialization(
    intentId: string,
    now: Date = new Date(),
    leaseMs: number = DEFAULT_MATERIALIZING_LEASE_MS,
  ): (CasResult & { lease?: MaterializationLease }) {
    const owner = `reconciler:${randomUUID()}`
    const token = randomUUID()
    const until = now.getTime() + leaseMs
    return this.storage.transaction((tx): CasResult & { lease?: MaterializationLease } => {
      const changed = tx
        .prepare(
          `UPDATE boss_agent_workflow_intents
             SET materializing_owner=?, materializing_token=?, materializing_until=?
           WHERE intent_id=? AND phase='materializing' AND materializing_until < ?`,
        )
        .run(owner, token, until, intentId, now.getTime())
      if (changed.changes !== 1) {
        const cur = this.getRowTx(tx, intentId)
        return { changed: false, reason: cur ? 'lease-mismatch' : 'not-found' }
      }
      return { changed: true, intent: mapRow(this.getRowTx(tx, intentId)!), lease: { owner, token, leaseUntil: until } }
    })
  }

  listStaleMaterializing(now: Date = new Date()): IntentRow[] {
    return this.storage
      .prepare<IntentRowDb>(
        "SELECT * FROM boss_agent_workflow_intents WHERE phase='materializing' AND materializing_until < ?",
      )
      .all(now.getTime())
      .map(mapRow)
  }

  /** T6：created→cancelled（无引擎行）。 */
  cancelCreated(intentId: string): CasResult {
    return this.casPhase(intentId, 'created', 'cancelled')
  }

  /** T7：started→cancel_requested。 */
  requestStartedCancel(intentId: string): CasResult {
    return this.casPhase(intentId, 'started', 'cancel_requested')
  }

  /** T8：cancel_requested→cancelled（调用方须已确认引擎实例到达 cancelled）。 */
  completeCancel(intentId: string): CasResult {
    return this.casPhase(intentId, 'cancel_requested', 'cancelled')
  }

  private casPhase(intentId: string, from: IntentPhase, to: IntentPhase): CasResult {
    return this.storage.transaction((tx) => this.casPhaseTx(tx, intentId, from, to))
  }

  /** phase CAS 事务内版本（与 A 类取消审计同事务）。 */
  casPhaseTx(tx: Tx, intentId: string, from: IntentPhase, to: IntentPhase): CasResult {
    const changed = tx
      .prepare('UPDATE boss_agent_workflow_intents SET phase=? WHERE intent_id=? AND phase=?')
      .run(to, intentId, from)
    if (changed.changes !== 1) {
      const cur = this.getRowTx(tx, intentId)
      return { changed: false, reason: cur ? 'phase-mismatch' : 'not-found' }
    }
    return { changed: true, intent: mapRow(this.getRowTx(tx, intentId)!) }
  }

  private findByIdempotencyKey(tenant: string, createdBy: string, key: string): IntentRow | null {
    const row = this.storage
      .prepare<IntentRowDb>(
        'SELECT * FROM boss_agent_workflow_intents WHERE tenant=? AND created_by=? AND idempotency_key=?',
      )
      .get(tenant, createdBy, key)
    return row ? mapRow(row) : null
  }

  private getRowTx(tx: Pick<BossAgentStorage, 'prepare'>, intentId: string): IntentRowDb | null {
    return tx.prepare<IntentRowDb>('SELECT * FROM boss_agent_workflow_intents WHERE intent_id=?').get(intentId) ?? null
  }
}

export type { Tx }

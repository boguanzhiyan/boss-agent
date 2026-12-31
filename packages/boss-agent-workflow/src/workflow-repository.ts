import type { BossAgentStorage } from '@boss-agent/storage'
import type { Tx } from '@boss-agent/audit'
import { timeOrderedId } from '@boss-agent/contracts'
import { randomUUID } from 'node:crypto'
import type {
  StepInstance,
  StepStatus,
  StepType,
  FailurePolicy,
  WaitReason,
  WorkflowInstance,
  WorkflowStatus,
} from './workflow-types.js'

interface WorkflowRow {
  workflow_id: string
  workflow_def: string
  def_version: string
  subject: string
  tenant: string
  session_id: string | null
  status: WorkflowStatus
  cancel_requested: number
  lease_owner: string | null
  lease_until: number | null
  input_json: string | null
  created_at: string
  updated_at: string
}

interface StepRow {
  step_id: string
  workflow_id: string
  seq: number
  step_type: StepType
  depends_on: string
  tool_name: string | null
  arguments_snapshot: string | null
  arguments_hash: string
  status: StepStatus
  wait_reason: WaitReason | null
  failure_policy: FailurePolicy
  lease_owner: string | null
  lease_until: number | null
  lease_token: string | null
  input_json: string | null
  output_json: string | null
  condition_expr: string | null
  condition_result: number | null
  failure_code: string | null
  compensation_json: string | null
  created_at: string
  updated_at: string
}

export interface CreateWorkflowInput {
  workflowDef: string
  defVersion: string
  subject: string
  tenant: string
  sessionId?: string | null
}

export interface CreateStepInput {
  workflowId: string
  seq: number
  stepType: StepType
  toolName?: string | null
  dependsOn?: string[]
  argumentsSnapshot?: string | null
  argumentsHash: string
  failurePolicy?: FailurePolicy
  /** 条件守卫表达式（0008）；null/缺省 = 无条件进入。 */
  conditionExpr?: string | null
  /** H3-2 0012：逆向动作声明（已 canonicalize 的 JSON 字符串或 null）。 */
  compensationJson?: string | null
}

const LEASE_MS_DEFAULT = 60_000

function rowToWorkflow(r: WorkflowRow): WorkflowInstance {
  return {
    workflowId: r.workflow_id,
    workflowDef: r.workflow_def,
    defVersion: r.def_version,
    subject: r.subject,
    tenant: r.tenant,
    sessionId: r.session_id,
    status: r.status,
    cancelRequested: r.cancel_requested === 1,
    leaseOwner: r.lease_owner,
    leaseUntil: r.lease_until,
    inputJson: r.input_json ?? null,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  }
}

function rowToStep(r: StepRow): StepInstance {
  return {
    stepId: r.step_id,
    workflowId: r.workflow_id,
    seq: r.seq,
    stepType: r.step_type,
    dependsOn: JSON.parse(r.depends_on) as string[],
    toolName: r.tool_name,
    argumentsSnapshot: r.arguments_snapshot,
    argumentsHash: r.arguments_hash,
    status: r.status,
    waitReason: r.wait_reason,
    failurePolicy: r.failure_policy,
    leaseOwner: r.lease_owner,
    leaseUntil: r.lease_until,
    leaseToken: r.lease_token,
    inputJson: r.input_json,
    outputJson: r.output_json,
    conditionExpr: r.condition_expr,
    conditionResult: r.condition_result === null ? null : r.condition_result === 1,
    failureCode: r.failure_code,
    compensation: parseCompensation(r.compensation_json),
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  }
}

function parseCompensation(json: string | null): StepInstance['compensation'] {
  if (!json) return null
  try {
    return JSON.parse(json) as StepInstance['compensation']
  } catch {
    return null
  }
}

/**
 * 工作流与步骤持久化。所有多表写在调用方提供的同一事务/连接上；
 * 实例 status 是派生状态，写步骤/取消时在同事务重算（deriveWorkflowStatus）。
 */
export class WorkflowRepository {
  constructor(private readonly storage: BossAgentStorage) {}

  createWorkflow(input: CreateWorkflowInput, now: Date = new Date()): WorkflowInstance {
    return this.storage.transaction((tx) => {
      const id = timeOrderedId(now.getTime())
      const ts = now.toISOString()
      tx.prepare(
        `INSERT INTO boss_agent_workflow_instances
          (workflow_id,workflow_def,def_version,subject,tenant,session_id,status,cancel_requested,lease_owner,lease_until,created_at,updated_at)
         VALUES (?,?,?,?,?,?,'running',0,NULL,NULL,?,?)`,
      ).run(
        id, input.workflowDef, input.defVersion, input.subject, input.tenant,
        input.sessionId ?? null, ts, ts,
      )
      return this.getWorkflowTx(tx, id)!
    })
  }

  getWorkflow(workflowId: string): WorkflowInstance | null {
    const row = this.storage
      .prepare<WorkflowRow>('SELECT * FROM boss_agent_workflow_instances WHERE workflow_id = ?')
      .get(workflowId)
    return row ? rowToWorkflow(row) : null
  }

  private getWorkflowTx(tx: Tx, id: string): WorkflowInstance | null {
    const row = tx.prepare<WorkflowRow>('SELECT * FROM boss_agent_workflow_instances WHERE workflow_id = ?').get(id)
    return row ? rowToWorkflow(row) : null
  }

  addStep(input: CreateStepInput, now: Date = new Date()): StepInstance {
    return this.storage.transaction((tx) => {
      const id = timeOrderedId(now.getTime())
      const ts = now.toISOString()
      tx.prepare(
        `INSERT INTO boss_agent_workflow_steps
          (step_id,workflow_id,seq,step_type,depends_on,tool_name,arguments_snapshot,arguments_hash,
           status,wait_reason,failure_policy,lease_owner,lease_until,lease_token,condition_expr,compensation_json,created_at,updated_at)
         VALUES (?,?,?,?,?,?,?,?,'pending',NULL,?,NULL,NULL,NULL,?,?,?,?)`,
      ).run(
        id, input.workflowId, input.seq, input.stepType,
        JSON.stringify(input.dependsOn ?? []), input.toolName ?? null,
        input.argumentsSnapshot ?? null, input.argumentsHash,
        input.failurePolicy ?? 'abort', input.conditionExpr ?? null, input.compensationJson ?? null,
        ts, ts,
      )
      this.recomputeStatusTx(tx, input.workflowId, now)
      return this.getStepTx(tx, id)!
    })
  }

  getStep(stepId: string): StepInstance | null {    const row = this.storage
      .prepare<StepRow>('SELECT * FROM boss_agent_workflow_steps WHERE step_id = ?')
      .get(stepId)
    return row ? rowToStep(row) : null
  }

  private getStepTx(tx: Tx, id: string): StepInstance | null {
    const row = tx.prepare<StepRow>('SELECT * FROM boss_agent_workflow_steps WHERE step_id = ?').get(id)
    return row ? rowToStep(row) : null
  }

  listSteps(workflowId: string): StepInstance[] {
    return this.storage
      .prepare<StepRow>('SELECT * FROM boss_agent_workflow_steps WHERE workflow_id = ? ORDER BY seq')
      .all(workflowId)
      .map(rowToStep)
  }

  /**
   * 原子认领步骤（fencing）：仅当前可认领（ready，或本 owner 已持有的 running）
   * 且租约空闲/过期时成功。成功则写入随机唯一 lease_token，调用方须持该 token 外呼。
   * 返回 null 表示未抢到（他进程持有/状态不允许）。
   */
  claimStep(
    stepId: string,
    owner: string,
    now: Date = new Date(),
    leaseMs: number = LEASE_MS_DEFAULT,
  ): { step: StepInstance; leaseToken: string } | null {
    const token = randomUUID()
    const ts = now.toISOString()
    const until = now.getTime() + leaseMs
    return this.storage.transaction((tx) => {
      const changed = tx
        .prepare(
          `UPDATE boss_agent_workflow_steps
             SET status='running', lease_owner=?, lease_until=?, lease_token=?, updated_at=?
           WHERE step_id=?
             AND status IN ('ready','running')
             AND (lease_until IS NULL OR lease_until < ? OR lease_owner=?)`,
        )
        .run(owner, until, token, ts, stepId, now.getTime(), owner)
      if (changed.changes !== 1) return null
      this.recomputeStatusTx(tx, this.stepWorkflowIdTx(tx, stepId), now)
      const step = this.getStepTx(tx, stepId)!
      return { step, leaseToken: token }
    })
  }

  /** 让一个 pending 步骤在依赖满足后变为 ready（调度器判定依赖后调用）。 */
  markReady(stepId: string, now: Date = new Date()): boolean {    return this.storage.transaction((tx) => {
      const changed = tx
        .prepare("UPDATE boss_agent_workflow_steps SET status='ready', updated_at=? WHERE step_id=? AND status='pending'")
        .run(now.toISOString(), stepId)
      if (changed.changes !== 1) return false
      this.recomputeStatusTx(tx, this.stepWorkflowIdTx(tx, stepId), now)
      return true
    })
  }

  /** 恢复器：外部结果未知，把步骤置为 blocked_uncertain（非终态，凭证据解除）。 */
  markBlockedUncertain(stepId: string, now: Date = new Date()): boolean {
    return this.storage.transaction((tx) => {
      const changed = this.markBlockedUncertainTx(tx, stepId, now)
      if (changed) this.recomputeStatusTx(tx, this.stepWorkflowIdTx(tx, stepId), now)
      return changed
    })
  }

  /**
   * Tx-only（H3-1 §3.2"只写"约定）：running/waiting → blocked_uncertain。
   * 宿主必须在全部写之后自行恰好重算一次；0 行表示状态已变，宿主按其分支语义处理。
   */
  markBlockedUncertainTx(tx: Tx, stepId: string, now: Date = new Date()): boolean {
    const changed = tx
      .prepare("UPDATE boss_agent_workflow_steps SET status='blocked_uncertain', updated_at=? WHERE step_id=? AND status IN ('running','waiting')")
      .run(now.toISOString(), stepId)
    return changed.changes === 1
  }

  /**
   * 统一证据收敛：根据步骤最新 attempt 的证据态，幂等地把步骤置为终态/可重试态。
   * 执行器与恢复器都调用本方法，避免"attempt 已确认但步骤停留在 running"。
   *
   * - confirmed_succeeded → completed（幂等：已 completed 时无改动、不外呼）
   * - confirmed_failed     → 由调用方（调度器）按失败策略/重试决定，本方法不直接重试；
   *                          提供 settleFailed 供终态失败
   * 返回实际状态；若步骤已处于该终态，幂等返回。
   */
  settleSucceeded(stepId: string, now: Date = new Date()): StepInstance | null {
    return this.storage.transaction((tx) => {
      const step = this.settleSucceededTx(tx, stepId, now)
      this.recomputeStatusTx(tx, this.stepWorkflowIdTx(tx, stepId), now)
      return step
    })
  }

  /**
   * Tx-only（H3-1 §3.2）：running/ready → completed，清 owner/until。
   * 条件 UPDATE 本身幂等（已 completed 时 0 行）；宿主在全部写之后恰好重算一次。
   */
  settleSucceededTx(tx: Tx, stepId: string, now: Date = new Date()): StepInstance | null {
    tx.prepare("UPDATE boss_agent_workflow_steps SET status='completed', lease_owner=NULL, lease_until=NULL, updated_at=? WHERE step_id=? AND status IN ('running','ready')")
      .run(now.toISOString(), stepId)
    return this.getStepTx(tx, stepId)
  }

  /**
   * H1 approval-gate：认领后将步骤挂起为 waiting/await_approval（不派 attempt、
   * 不外呼）。CAS 只接受 running/ready；同事务重算实例状态。
   */
  holdForApproval(stepId: string, now: Date = new Date()): StepInstance | null {
    return this.storage.transaction((tx) => {
      const { changed, step } = this.holdForApprovalTx(tx, stepId, now)
      if (changed) this.recomputeStatusTx(tx, this.stepWorkflowIdTx(tx, stepId), now)
      return step
    })
  }

  /**
   * Tx-only（H3-1 §3.2）：只做 running/ready → waiting/await_approval 的条件 UPDATE，
   * 不内部重算。changed=0 时 step 为当前行（并发已变），宿主不得重算。
   */
  holdForApprovalTx(tx: Tx, stepId: string, now: Date): { changed: boolean; step: StepInstance | null } {
    const changed = tx
      .prepare(
        "UPDATE boss_agent_workflow_steps SET status='waiting', wait_reason='await_approval', "
        + "lease_owner=NULL, lease_until=NULL, lease_token=NULL, updated_at=? "
        + "WHERE step_id=? AND status IN ('running','ready')",
      )
      .run(now.toISOString(), stepId)
    return { changed: changed.changes === 1, step: this.getStepTx(tx, stepId) }
  }

  /**
   * H1 approval-gate：人工决议的唯一完成出口。CAS 只接受 waiting/await_approval，
   * 写入决议镜像 output_json 后置 completed；调用方必须在同一事务内先持久化审批行。
   * Tx-only（H3-1 §3.2）：只写不重算——宿主须在本方法返回非 null 后、审计事件写入前
   * 于同一事务恰好重算一次。返回 null 表示并发状态变化，调用方必须整事务回滚。
   */
  settleApprovalGateTx(tx: Tx, stepId: string, outputJson: string, now: Date): StepInstance | null {
    const changed = tx
      .prepare(
        "UPDATE boss_agent_workflow_steps SET status='completed', wait_reason=NULL, "
        + "lease_owner=NULL, lease_until=NULL, lease_token=NULL, output_json=?, updated_at=? "
        + "WHERE step_id=? AND status='waiting' AND wait_reason='await_approval'",
      )
      .run(outputJson, now.toISOString(), stepId)
    if (changed.changes !== 1) return null
    return this.getStepTx(tx, stepId)
  }

  /**
   * ADR-0004 v2：审批过期/撤销收敛的 gate 落点（waiting → blocked_uncertain）。
   * wait_reason 保持 'await_approval'——合法枚举零扩展（0012:29-31），实例按
   * 既有派生规则转 blocked。CAS 只接受 waiting/await_approval；Tx-only 不重算。
   */
  blockApprovalGateTx(tx: Tx, stepId: string, now: Date): StepInstance | null {
    const changed = tx
      .prepare(
        "UPDATE boss_agent_workflow_steps SET status='blocked_uncertain', wait_reason='await_approval', "
        + "lease_owner=NULL, lease_until=NULL, lease_token=NULL, updated_at=? "
        + "WHERE step_id=? AND status='waiting' AND wait_reason='await_approval'",
      )
      .run(now.toISOString(), stepId)
    if (changed.changes !== 1) return null
    return this.getStepTx(tx, stepId)
  }

  /**
   * ADR-0004 v2：重新发起端点的 gate 恢复（blocked_uncertain → waiting）。
   * CAS 只接受 blocked_uncertain/await_approval——与 holdForApproval 同族
   * （条件 UPDATE + 清租约；Tx-only 不重算，宿主在审计写入前重算）。
   */
  resumeApprovalGateTx(tx: Tx, stepId: string, now: Date): StepInstance | null {
    const changed = tx
      .prepare(
        "UPDATE boss_agent_workflow_steps SET status='waiting', wait_reason='await_approval', "
        + "lease_owner=NULL, lease_until=NULL, lease_token=NULL, updated_at=? "
        + "WHERE step_id=? AND status='blocked_uncertain' AND wait_reason='await_approval'",
      )
      .run(now.toISOString(), stepId)
    if (changed.changes !== 1) return null
    return this.getStepTx(tx, stepId)
  }

  /**
   * ADR-0004 D7：审批有效性 guard 拦截后的写步骤落点。
   * ready/running → blocked_uncertain(await_human_input)（合法枚举零扩展）；
   * 实例按既有派生转 blocked。与 claimStep 的竞争由 CAS 兜底：已被认领跑起来
   * 的步骤不在此转换（其 attempt 继续，迟到回报按既有 fencing 处理）。
   */
  blockStepForApprovalDenied(stepId: string, now: Date): StepInstance | null {
    return this.storage.transaction((tx) => {
      const changed = tx
        .prepare(
          "UPDATE boss_agent_workflow_steps SET status='blocked_uncertain', wait_reason='await_human_input', "
          + "lease_owner=NULL, lease_until=NULL, lease_token=NULL, updated_at=? "
          + "WHERE step_id=? AND status IN ('ready','running')",
        )
        .run(now.toISOString(), stepId)
      const step = this.getStepTx(tx, stepId)
      if (changed.changes === 1) this.recomputeStatusTx(tx, this.stepWorkflowIdTx(tx, stepId), now)
      return step
    })
  }

  /**
   * ADR-0004 v9（D-3）：re-confirmation 批准后写步骤恢复（唯一恢复出口）。
   * `blocked_uncertain(await_human_input) → ready` CAS——与 retryFailedStep/
   * holdForApproval 同族（条件 UPDATE + 清租约；Tx-only 不重算，宿主在审计
   * 写入前重算）。此后调度器按既有语义重新派发（D7 四点重新校验）。
   */
  settleReconfirmedWriteStepTx(tx: Tx, stepId: string, now: Date): StepInstance | null {
    const changed = tx
      .prepare(
        "UPDATE boss_agent_workflow_steps SET status='ready', wait_reason=NULL, "
        + "lease_owner=NULL, lease_until=NULL, lease_token=NULL, updated_at=? "
        + "WHERE step_id=? AND status='blocked_uncertain' AND wait_reason='await_human_input'",
      )
      .run(now.toISOString(), stepId)
    if (changed.changes !== 1) return null
    return this.getStepTx(tx, stepId)
  }

  /** 持久化步骤实际入参（引用解析后）与结构化业务结果（0007）。公开包装保持现状：只写不重算。 */
  setStepIO(stepId: string, io: { inputJson?: string | null; outputJson?: string | null }, now: Date = new Date()): void {
    this.storage.transaction((tx) => this.setStepIOTx(tx, stepId, io, now))
  }

  /**
   * Tx-only（H3-1 §3.2）：只物化 input/output，不重算；
   * 供 executor 合并证据事务在 settleSucceededTx 之前同事务写入。
   */
  setStepIOTx(tx: Tx, stepId: string, io: { inputJson?: string | null; outputJson?: string | null }, now: Date = new Date()): void {
    const sets: string[] = ['updated_at=?']
    const params: unknown[] = [now.toISOString()]
    if (io.inputJson !== undefined) {
      sets.push('input_json=?')
      params.push(io.inputJson)
    }
    if (io.outputJson !== undefined) {
      sets.push('output_json=?')
      params.push(io.outputJson)
    }
    params.push(stepId)
    tx.prepare(`UPDATE boss_agent_workflow_steps SET ${sets.join(', ')} WHERE step_id=?`).run(...params)
  }

  /** 步骤终态失败（自身执行失败或依赖失败），reason 仅记录到审计/日志，不新增状态。 */
  settleFailed(stepId: string, now: Date = new Date()): StepInstance | null {
    return this.storage.transaction((tx) => {
      tx
        .prepare("UPDATE boss_agent_workflow_steps SET status='failed', lease_owner=NULL, lease_until=NULL, updated_at=? WHERE step_id=? AND status NOT IN ('completed','cancelled','failed','skipped')")
        .run(now.toISOString(), stepId)
      this.recomputeStatusTx(tx, this.stepWorkflowIdTx(tx, stepId), now)
      return this.getStepTx(tx, stepId)
    })
  }

  /**
   * 本地失败（非外呼类）：参数引用解析失败、compute 抛错、守卫求值失败等。
   * 与 settleFailed 的区别是同时记录 failure_code，使审计对账能解释终态原因，
   * 而不是误判为 unexplained-step-terminal。skipped 步骤不可被改写为 failed。
   */
  settleFailedWithCode(stepId: string, failureCode: string, now: Date = new Date()): StepInstance | null {
    return this.storage.transaction((tx) => {
      tx
        .prepare(
          `UPDATE boss_agent_workflow_steps
              SET status='failed', failure_code=?, lease_owner=NULL, lease_until=NULL, updated_at=?
            WHERE step_id=? AND status NOT IN ('completed','cancelled','failed','skipped')`,
        )
        .run(failureCode, now.toISOString(), stepId)
      this.recomputeStatusTx(tx, this.stepWorkflowIdTx(tx, stepId), now)
      return this.getStepTx(tx, stepId)
    })
  }

  /**
   * 记录条件守卫求值结论（阶段 D）。
   * pending/ready 由调度器在授权前写入；running 由刚认领该步骤的执行器写入
   * （同一执行者，认领后立即裁决）。已完成/已跳过的步骤不会被后到的结果改写。
   */
  setConditionVerdict(stepId: string, expr: string, result: boolean, now: Date = new Date()): boolean {
    return this.storage.transaction((tx) => {
      const changed = tx
        .prepare(
          `UPDATE boss_agent_workflow_steps SET condition_expr=?, condition_result=?, updated_at=?
            WHERE step_id=? AND status IN ('pending','ready','running')`,
        )
        .run(expr, result ? 1 : 0, now.toISOString(), stepId)
      if (changed.changes !== 1) return false
      this.recomputeStatusTx(tx, this.stepWorkflowIdTx(tx, stepId), now)
      return true
    })
  }

  /**
   * 条件未命中：步骤置 skipped 终态并清空租约（不执行、不外呼、不产生 attempt）。
   * 可跳过尚未开始执行的 pending/ready；running 仅限"已确认失败、无在途派发"的
   * 重试评估路径（外呼已了结，重新求值守卫后该分支不再进入）。
   * 返回 null 表示已进入执行（无需/不可跳过）。
   */
  skipStep(stepId: string, now: Date = new Date()): StepInstance | null {
    return this.storage.transaction((tx) => {
      const changed = tx
        .prepare(
          `UPDATE boss_agent_workflow_steps
              SET status='skipped', lease_owner=NULL, lease_until=NULL, lease_token=NULL, updated_at=?
            WHERE step_id=?
              AND (status IN ('pending','ready')
                   OR (status='running' AND EXISTS (
                         SELECT 1 FROM boss_agent_workflow_attempts a
                          WHERE a.step_id=boss_agent_workflow_steps.step_id
                            AND a.dispatch_state='confirmed_failed')))`,
        )
        .run(now.toISOString(), stepId)
      if (changed.changes !== 1) return null
      this.recomputeStatusTx(tx, this.stepWorkflowIdTx(tx, stepId), now)
      return this.getStepTx(tx, stepId)
    })
  }

  /** 写入工作流级业务入参（input.<field> 引用来源）；物化时一次性写入。 */
  setWorkflowInput(workflowId: string, inputJson: string, now: Date = new Date()): void {
    this.storage
      .prepare('UPDATE boss_agent_workflow_instances SET input_json=?, updated_at=? WHERE workflow_id=?')
      .run(inputJson, now.toISOString(), workflowId)
  }

  /** 回到 ready 等待调度（重试或人工补参后），清空旧租约。 */
  settleReadyForRetry(stepId: string, now: Date = new Date()): StepInstance | null {
    return this.storage.transaction((tx) => {
      const step = this.settleReadyForRetryTx(tx, stepId, now)
      this.recomputeStatusTx(tx, this.stepWorkflowIdTx(tx, stepId), now)
      return step
    })
  }

  /**
   * Tx-only（H3-1 §3.2）：running/blocked_uncertain → ready。
   * H3-1 起本迁移只允许 confirmed_failed 重试路径在宿主事务内调用
   * （§3.5：成功证据一律走 convergeBlockedSucceededTx，绝不回 ready 再派发）。
   */
  settleReadyForRetryTx(tx: Tx, stepId: string, now: Date = new Date()): StepInstance | null {
    tx.prepare("UPDATE boss_agent_workflow_steps SET status='ready', lease_owner=NULL, lease_until=NULL, lease_token=NULL, updated_at=? WHERE step_id=? AND status IN ('running','blocked_uncertain')")
      .run(now.toISOString(), stepId)
    return this.getStepTx(tx, stepId)
  }

  /**
   * H3-1 §3.2 成功证据唯一收敛出口：blocked_uncertain → completed，
   * 且必须最新 attempt 证据为 confirmed_succeeded（SQL 内 EXISTS 守卫）。
   * 不接受其他步骤态、不创建 attempt、绝不回 ready。返回 false = 守卫未命中
   * （步骤不在 blocked_uncertain，或最新证据非成功），宿主必须整事务回滚，
   * 不得降级为其他收敛。
   */
  convergeBlockedSucceededTx(tx: Tx, stepId: string, now: Date = new Date()): boolean {
    const changed = tx
      .prepare(
        `UPDATE boss_agent_workflow_steps
            SET status='completed', lease_owner=NULL, lease_until=NULL,
                lease_token=NULL, updated_at=?
          WHERE step_id=? AND status='blocked_uncertain'
            AND EXISTS (SELECT 1 FROM boss_agent_workflow_attempts a
                         WHERE a.step_id=boss_agent_workflow_steps.step_id
                           AND a.attempt_no=(SELECT MAX(a2.attempt_no) FROM boss_agent_workflow_attempts a2
                                              WHERE a2.step_id=boss_agent_workflow_steps.step_id)
                           AND a.dispatch_state='confirmed_succeeded')`,
      )
      .run(now.toISOString(), stepId)
    return changed.changes === 1
  }

  /**
   * 人工失败重试：把终态 failed 的步骤 CAS 拨回 ready，清空旧租约。
   *
   * 与 settleReadyForRetry 并列的显式迁移（最终集中审查批复，2026-10-19）：此前
   * failed 是公开迁移方法的终态死角——自动重试耗尽/abort 策略的失败步骤只能
   * 取消重建，attempt 证据、幂等键与审计链全部作废。
   *
   * 边界（批复实现边界 1）：
   *  - 仅接受 status='failed'（前置状态由调用方——服务层 ManualOperations——依据
   *    失败来源证据现判；本方法只做状态 CAS，不改任何既有状态派生逻辑）；
   *  - 不清 failure_code（终态原因保留为历史；新 attempt 覆盖最新证据）；
   *  - 拨回后调度器自然接管：pickIdempotencyKey 复用既有幂等键、createAndDispatch
   *    按 attempt_no 追加——重试路径与自动重试完全一致，无新执行代码路径。
   * 返回 null 表示步骤不在 failed 状态（并发迁移/已被其他处置改变）。
   */
  retryFailedStep(stepId: string, now: Date = new Date()): StepInstance | null {
    return this.storage.transaction((tx) => {
      const changed = tx
        .prepare(
          "UPDATE boss_agent_workflow_steps SET status='ready', lease_owner=NULL, lease_until=NULL, lease_token=NULL, updated_at=? WHERE step_id=? AND status='failed'",
        )
        .run(now.toISOString(), stepId)
      if (changed.changes !== 1) return null
      this.recomputeStatusTx(tx, this.stepWorkflowIdTx(tx, stepId), now)
      return this.getStepTx(tx, stepId)
    })
  }

  /** 记录取消意图（不直接终止在途调用；在途由 attempt/对账处理）。 */
  requestCancel(workflowId: string, now: Date = new Date()): WorkflowInstance | null {
    return this.storage.transaction((tx) => {
      const changed = tx
        .prepare(
          `UPDATE boss_agent_workflow_instances
             SET cancel_requested=1, status='cancelling', updated_at=?
           WHERE workflow_id=? AND cancel_requested=0`,
        )
        .run(now.toISOString(), workflowId)
      if (changed.changes !== 1) return this.getWorkflowTx(tx, workflowId)
      // 未派发/等待中的步骤随取消关闭；dispatched/uncertain 不在此处理
      tx.prepare(
        `UPDATE boss_agent_workflow_steps
           SET status='cancelled', updated_at=?
         WHERE workflow_id=? AND status IN ('pending','ready','waiting')`,
      ).run(now.toISOString(), workflowId)
      // G11：取消前已确认失败且无副作用的在途步骤，与取消同事务收敛（否则永久 running/cancelling）
      this.cancelConfirmedFailedStepsTx(tx, workflowId, now)
      this.recomputeStatusTx(tx, workflowId, now)
      return this.getWorkflowTx(tx, workflowId)
    })
  }

  /**
   * G11：取消路径中 confirmed_failed 步骤的收敛。
   * 仅当实例已请求取消、步骤仍 running、且最终 attempt 证据为 confirmed_failed
   * （失败且无副作用）时，把步骤置 cancelled 并清租约。三个调用点共用同一受限 SQL：
   * requestCancel（同事务）、恢复器 found-failed 分支、执行器 failed-no-side-effect 分支。
   * 非取消实例或最终 attempt 非 confirmed_failed 时影响 0 行。
   *
   * H3-1：提升为 public Tx 变体（§3.2），供 executor/recovery 合并证据事务同事务调用；
   * 只写不重算，宿主在全部写之后恰好重算一次。
   */
  cancelConfirmedFailedSteps(workflowId: string, now: Date = new Date()): number {
    return this.storage.transaction((tx) => {
      const n = this.cancelConfirmedFailedStepsTx(tx, workflowId, now)
      if (n > 0) this.recomputeStatusTx(tx, workflowId, now)
      return n
    })
  }

  cancelConfirmedFailedStepsTx(tx: Tx, workflowId: string, now: Date): number {
    return tx.prepare(
      `UPDATE boss_agent_workflow_steps
         SET status='cancelled', lease_owner=NULL, lease_until=NULL, updated_at=?
       WHERE workflow_id=?
         AND status='running'
         AND EXISTS (SELECT 1 FROM boss_agent_workflow_instances w
                      WHERE w.workflow_id=? AND w.cancel_requested=1)
         AND EXISTS (SELECT 1 FROM boss_agent_workflow_attempts a
                      WHERE a.step_id=boss_agent_workflow_steps.step_id
                        AND a.attempt_no=(SELECT MAX(a2.attempt_no) FROM boss_agent_workflow_attempts a2
                                           WHERE a2.step_id=boss_agent_workflow_steps.step_id)
                        AND a.dispatch_state='confirmed_failed')`,
    ).run(now.toISOString(), workflowId, workflowId).changes
  }

  private stepWorkflowIdTx(tx: Tx, stepId: string): string {
    const row = tx.prepare<{ workflow_id: string }>('SELECT workflow_id FROM boss_agent_workflow_steps WHERE step_id=?').get(stepId)
    return row!.workflow_id
  }

  /** 显式重算实例派生状态（启动恢复/证据更新后由调用方触发）。 */
  recomputeStatus(workflowId: string, now: Date = new Date()): WorkflowStatus {
    return this.storage.transaction((tx) => {
      this.recomputeStatusTx(tx, workflowId, now)
      return this.getWorkflowTx(tx, workflowId)!.status
    })
  }

  /**
   * 由全部步骤状态 + 取消意图重算实例状态（纯派生，同事务）。
   * 规则见 DDL v6 §2.3；cancelling 只要还有在途/阻塞步骤就保持。
   * H3-2：补偿计划存在时由 compensationStatus() 派生 compensating/compensated。
   */
  recomputeStatusTx(tx: Tx, workflowId: string, now: Date): void {
    const wf = tx.prepare<WorkflowRow>('SELECT * FROM boss_agent_workflow_instances WHERE workflow_id=?').get(workflowId)
    if (!wf) return
    const steps = tx
      .prepare<StepRow>('SELECT * FROM boss_agent_workflow_steps WHERE workflow_id=?')
      .all(workflowId)
      .map(rowToStep)

    const is = (s: StepStatus) => steps.some((x) => x.status === s)
    // skipped 是条件分支的正常终态：不阻止 succeeded，但也不冒充 completed。
    const allCompleted = steps.length > 0 &&
      steps.every((x) => x.status === 'completed' || x.status === 'skipped')
    const inFlightOrBlocked = steps.some((x) =>
      ['running', 'blocked_uncertain'].includes(x.status) ||
      (x.status === 'waiting' && x.waitReason === 'await_external'),
    )
    // 仍可能推进：有 ready/running，或有 pending（依赖未满足但未失败/取消）
    const stillRunnable = steps.some((x) => ['ready', 'running', 'pending'].includes(x.status))
    // 已终结：成功/失败/取消/跳过之外没有"待处理或在途"步骤
    const allSettled = steps.every((x) =>
      ['completed', 'failed', 'cancelled', 'skipped'].includes(x.status),
    )

    let next: WorkflowStatus
    // H3-2：补偿计划存在时，实例状态由补偿动作派生（§5.4）。补偿进行中覆盖
    // 原 failed/succeeded；有 blocked/uncertain 动作优先暴露 blocked；取消源
    // 全部撤销后才 cancelled；失败源全部撤销→compensated，全部 skipped→blocked。
    const comp = compensationStatus(tx, workflowId, wf.cancel_requested === 1)
    if (comp) {
      next = comp
    } else if (wf.cancel_requested === 1) {
      next = inFlightOrBlocked ? 'cancelling' : 'cancelled'
    } else if (inFlightOrBlocked) {
      // 有在途/阻塞：优先暴露 blocked（需对账），否则在跑
      next = is('blocked_uncertain') ? 'blocked' : 'running'
    } else if (stillRunnable) {
      // 关键：某步骤 failed 但仍有可推进的独立步骤时，不提前 failed
      next = 'running'
    } else if (allCompleted) {
      next = 'succeeded'
    } else if (allSettled && is('failed')) {
      // 全部步骤已终结、且存在失败：此时才整体 failed
      next = 'failed'
    } else if (allSettled) {
      // 全部终结但既无失败也非全完成（防御：理论上不可达）
      next = 'succeeded'
    } else {
      next = 'waiting'
    }

    if (next !== wf.status) {
      tx.prepare('UPDATE boss_agent_workflow_instances SET status=?, updated_at=? WHERE workflow_id=?')
        .run(next, now.toISOString(), workflowId)
    }
  }
}

/**
 * H3-2 §5.4：依据补偿计划动作派生实例状态。
 * - 无计划：返回 null（沿用步骤状态机）；
 * - 有未完结动作：blocked/uncertain 优先暴露 blocked，否则 compensating；
 * - 全部 revoked/skipped：取消源→cancelled；失败源全部 revoked→compensated，
 *   含 skipped（人工显式不撤销）→ blocked（不自动 compensated）。
 */
function compensationStatus(tx: Tx, workflowId: string, cancelRequested: boolean): WorkflowStatus | null {
  const plan = tx
    .prepare<{ plan_id: string }>('SELECT plan_id FROM boss_agent_workflow_compensation_plans WHERE workflow_id=?')
    .get(workflowId)
  if (!plan) return null
  const counts = tx
    .prepare<{ state: string; n: number }>(
      `SELECT state, COUNT(*) AS n FROM boss_agent_workflow_compensation_actions
        WHERE plan_id=? GROUP BY state`,
    )
    .all(plan.plan_id)
  const n = (state: string) => counts.find((c) => c.state === state)?.n ?? 0
  const total = counts.reduce((acc, c) => acc + c.n, 0)
  if (total === 0) return null
  const revoked = n('revoked')
  const skipped = n('skipped')
  const settled = revoked + skipped
  const hasBlocked = n('blocked') + n('uncertain') > 0
  if (settled < total) {
    return hasBlocked ? 'blocked' : 'compensating'
  }
  if (cancelRequested) return 'cancelled'
  if (skipped > 0) return 'blocked'
  return 'compensated'
}

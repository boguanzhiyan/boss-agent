import type { BossAgentStorage } from '@boss-agent/storage'
import type { CallerContext } from '@boss-agent/contracts'
import { BOSS_AGENT_ACTION } from '@boss-agent/contracts'
import { WorkflowServiceError } from './errors.js'
import type { IntentRepository } from './intent-repository.js'
import type { IntentRow } from './types.js'
import type { WorkflowAuditRepository } from './workflow-audit-repository.js'
import { WorkflowRepository } from '@boss-agent/workflow'
import { ApprovalRepository, type ApprovalRow } from './approval-repository.js'
import { derivePendingSeed, deriveReconfirmationSeed } from './approval-derivation.js'

export type ApprovalDecision = 'approved' | 'rejected'

export interface ApprovalView extends ApprovalRow {
  /** 决议时实例的引擎状态（响应实时读取，不属于不可变决议）。 */
  workflowStatus: string | null
  /** gate 步骤序号（决策接口按 seq 定位；列表展示与前端按钮需要）。 */
  stepSeq: number | null
}

export interface DecideResult {
  approval: ApprovalView
  replayed: boolean
}

const INTERNAL_PREFIX = 'dec:'
const KEY_MAX = 128
const REASON_MIN = 1
const REASON_MAX = 500
const NOTE_MAX = 500

/** 决议镜像写入 gate 的 output_json（finalize compute 读此结构）。 */
export interface GateDecisionOutput {
  decision: ApprovalDecision
  approvalId: string
  decisionId: string
  approverSubject: string
  reason: string
  decidedAt: string
  selfApproved: boolean
}

/** attempt 感知的确定性事件键（ADR-0004 §8：attempt-1 与 H1 完全一致）。 */
function eventKey(base: string, stepId: string, attemptNo: number): string {
  return attemptNo <= 1 ? `${base}:${stepId}` : `${base}:${stepId}:r${attemptNo}`
}

/**
 * H1 → ADR-0004 v2 审批服务。
 * H1 不变量：decide 的全部写入在单个 storage.transaction 内完成（审批行 +
 * gate CAS + DECIDED 审计），全成或全回滚；决议未持久化前不输出"已批准"。
 * v2 扩展：SoD 派生/forbid 校验、有效期、快照比对、attempt 语义、撤销与
 * 重新发起（cancel/reissue）。JWT 验票在 HTTP 层完成，本服务只看 CallerContext。
 */
export class ApprovalService {
  private readonly approvals: ApprovalRepository

  constructor(
    private readonly storage: BossAgentStorage,
    private readonly intents: IntentRepository,
    private readonly audit: WorkflowAuditRepository,
    private readonly engineWorkflows: WorkflowRepository,
  ) {
    this.approvals = new ApprovalRepository(storage)
  }

  listApprovals(intentId: string, caller: CallerContext): ApprovalView[] {
    if (!caller.permissions.includes(BOSS_AGENT_ACTION.workflowRead)) {
      throw new WorkflowServiceError('wf-permission-denied', `操作需要权限 ${BOSS_AGENT_ACTION.workflowRead}`)
    }
    const intent = this.intents.getInTenant(intentId, caller.tenant)
    if (!intent) throw new WorkflowServiceError('wf-not-found', 'workflow not found')
    // 未物化（created / 物化中）的实例不可能有审批实体：返回空列表而不是 404，
    // 列表是巡检视图，调用方（工作台）不需要区分"还没开始"与"没有审批"。
    if (!intent.engineWorkflowId) return []
    return this.storage.transaction(() => {
      const rows = this.approvals.listByIntentTx(this.storage, intentId, caller.tenant)
      const status = this.engineWorkflows.getWorkflow(intent.engineWorkflowId!)?.status ?? null
      const seqByStepId = new Map(
        this.engineWorkflows.listSteps(intent.engineWorkflowId!).map((s) => [s.stepId, s.seq] as const),
      )
      return rows.map((a) => ({ ...a, workflowStatus: status, stepSeq: a.stepId ? (seqByStepId.get(a.stepId) ?? null) : null }))
    })
  }

  decide(
    intentId: string,
    seq: number,
    caller: CallerContext,
    input: { decision: unknown; reason: unknown; idempotencyKey?: unknown },
    now: Date = new Date(),
  ): DecideResult {
    // 1. 权限 + 租户（JWT 已在 HTTP 层验讫；这里是 service 层强制点）
    if (!caller.permissions.includes(BOSS_AGENT_ACTION.workflowApprove)) {
      throw new WorkflowServiceError('wf-permission-denied', `操作需要权限 ${BOSS_AGENT_ACTION.workflowApprove}`)
    }
    const intent = this.intents.getInTenant(intentId, caller.tenant)
    if (!intent || !intent.engineWorkflowId) throw new WorkflowServiceError('wf-not-found', 'workflow not found')

    // 2. 入参校验
    const decision = this.validateDecision(input.decision)
    const reason = this.validateReason(input.reason)
    const clientKey = this.validateKey(input.idempotencyKey)
    const step = this.requireStep(intent, seq)

    // D-3：写步骤上的决议 = re-confirmation 决议（对象=写步骤本身，独立 attempt 系列）
    if (step.stepType !== 'approval-gate') {
      return this.decideReconfirmation(intent, step, caller, decision, reason, clientKey, now, seq)
    }

    // 3. 单事务：幂等重放 → 状态检查 → v2 校验（有效期/SoD/快照）→ 审批行 → gate CAS → 审计
    const result = this.storage.transaction(() => {
      // 3a. 幂等重放优先（在取消/状态检查之前；权限/租户已过）。
      // v2（架构复审③）：重放命中行必须属于**最新 attempt**——否则 `:r2` 上以
      // `:r1` 的 decision_id 调用会静默回放旧批准，架空 attempt 语义。
      if (clientKey) {
        const existing = this.approvals.getByDecisionIdTx(this.storage, caller.tenant, clientKey)
        if (existing) {
          const latest = this.approvals.getLatestByStepTx(this.storage, step.stepId)
          if (latest === null || existing.approvalId !== latest.approvalId) {
            throw new WorkflowServiceError('wf-idempotency-conflict', 'idempotency key 命中非最新 attempt 的决议')
          }
          if (existing.stepId !== step.stepId) {
            throw new WorkflowServiceError('wf-idempotency-conflict', 'idempotency key 已用于其他审批步骤')
          }
          if (existing.status !== decision) {
            throw new WorkflowServiceError('wf-idempotency-conflict', 'idempotency key 已用于不同决议')
          }
          return { replayed: true as const, approval: existing }
        }
      }

      // 3b. 当前 gate 状态（新决议）
      // 取消相关的拒绝码优先于 phase 校验：契约 §5.4 要求"实例/步骤已 cancelled →
      // wf-approval-cancelled"、"cancelling → wf-workflow-cancelling"，而不是泛化的
      // wf-phase-invalid（那会让调用方分不清是取消还是别的原因）。
      const instance = this.engineWorkflows.getWorkflow(intent.engineWorkflowId!)
      const freshStep = this.engineWorkflows.getStep(step.stepId)
      if (!freshStep || freshStep.stepType !== 'approval-gate') {
        throw new WorkflowServiceError('wf-approval-not-found', '该步骤不是审批门')
      }
      if (freshStep.status === 'completed') {
        throw new WorkflowServiceError('wf-approval-already-decided', '审批已有终局决议')
      }
      if (freshStep.status === 'cancelled' || intent.phase === 'cancelled') {
        throw new WorkflowServiceError('wf-approval-cancelled', '审批已随实例取消')
      }
      if (instance?.cancelRequested || intent.phase === 'cancel_requested') {
        throw new WorkflowServiceError('wf-workflow-cancelling', '实例正在取消，不接受新决议')
      }
      if (intent.phase !== 'started') {
        throw new WorkflowServiceError('wf-phase-invalid', `decide requires a started workflow; got ${intent.phase}`)
      }
      if (freshStep.status !== 'waiting' || freshStep.waitReason !== 'await_approval') {
        throw new WorkflowServiceError('wf-approval-not-ready', '审批门尚未进入等待状态')
      }

      // 3c. 确保 pending 实体存在（可能先于 reconcileApprovals 到达）；
      // v2：派生字段由服务端计算（SoD 策略/快照/有效期/摘要），不经客户端。
      this.approvals.upsertPendingTx(this.storage, derivePendingSeed(this.storage, {
        intent: this.intentFact(intent),
        gateStepId: step.stepId,
        requestedAt: String(freshStep.updatedAt),
        now,
      }))
      const pending = this.approvals.getLatestByStepTx(this.storage, step.stepId)
      if (!pending || pending.status !== 'pending') {
        throw new WorkflowServiceError('wf-approval-not-ready', '审批实体不存在或已终局')
      }

      // 3c-v2-① 有效期（ADR §6）：过期 pending 上的 decide 一律 409（不形成决议）。
      if (pending.expiresAt !== null && now.getTime() > Date.parse(pending.expiresAt)) {
        throw new WorkflowServiceError('wf-approval-expired', '审批已过期，请等对账收敛后重新发起')
      }
      // 3c-v2-② required_permission（ADR §5.1，缺省 workflow:approve 已在步骤 1 校验；
      // 登记表收紧时此处生效）。
      if (!caller.permissions.includes(pending.requiredPermission)) {
        throw new WorkflowServiceError('wf-permission-denied', `操作需要权限 ${pending.requiredPermission}`)
      }
      // 3c-v2-③ SoD（ADR §5.2）：forbid 时申请人不得自决（零决议落库）。
      if (pending.selfApprovePolicy === 'forbid' && caller.subject === intent.createdBy) {
        throw new WorkflowServiceError('wf-self-approval-forbidden', '高风险操作禁止自审，请由其他持权审批人决议')
      }
      // 3c-v2-④ 快照（ADR §3.2）：0014 前既有行首次触及先补算并持久化；
      // 之后重算比对——对象被替换则原审批失效（拒绝决议，pending 保留待人工核实）。
      let snapshotHash = pending.snapshotHash
      if (snapshotHash === null) {
        snapshotHash = derivePendingSeed(this.storage, { intent: this.intentFact(intent), gateStepId: step.stepId, requestedAt: pending.requestedAt, now }).snapshotHash
        if (snapshotHash !== null) {
          this.approvals.backfillSnapshotTx(this.storage, pending.approvalId, snapshotHash, now.toISOString())
        }
      } else {
        const current = derivePendingSeed(this.storage, { intent: this.intentFact(intent), gateStepId: step.stepId, requestedAt: pending.requestedAt, now }).snapshotHash
        if (current !== snapshotHash) {
          throw new WorkflowServiceError('wf-approval-snapshot-mismatch', '被审批操作的参数已变化，原审批不再有效，请人工核实后重新发起')
        }
      }

      // 3d. decision_id：客户端键原样；空键生成内部 ID（dec: 前缀，对客户端保留）。
      // v2：approvalId 含 attempt 序号，内部键天然随 attempt 唯一。
      const decisionId = clientKey ?? `${INTERNAL_PREFIX}${pending.approvalId}`
      const nowIso = now.toISOString()
      let decided: ApprovalRow | null
      try {
        decided = this.approvals.decideTx(this.storage, {
          intentId: intent.intentId,
          workflowId: intent.engineWorkflowId!,
          stepId: step.stepId,
          approvalId: pending.approvalId,
          tenant: caller.tenant,
          applicantSubject: intent.createdBy,
          decision,
          decisionId,
          approverSubject: caller.subject,
          reason,
          selfApproved: caller.subject === intent.createdBy,
        }, nowIso)
      } catch (error) {
        if (error instanceof Error && error.message.includes('SQLITE_CONSTRAINT')) {
          throw new WorkflowServiceError('wf-idempotency-conflict', 'decision_id 在本租户内已存在')
        }
        throw error
      }
      if (!decided) {
        // 并发终局（active pending 被另一事务抢先决议）
        throw new WorkflowServiceError('wf-approval-already-decided', '并发决议冲突，审批已有终局')
      }

      // 3e. gate CAS：waiting → completed + 决议镜像（唯一完成出口）
      const output: GateDecisionOutput = {
        decision,
        approvalId: decided.approvalId,
        decisionId,
        approverSubject: caller.subject,
        reason,
        decidedAt: nowIso,
        selfApproved: caller.subject === intent.createdBy,
      }
      const settled = this.engineWorkflows.settleApprovalGateTx(
        this.storage,
        step.stepId,
        JSON.stringify(output),
        now,
      )
      if (!settled || settled.status !== 'completed') {
        throw new WorkflowServiceError('wf-approval-already-decided', '审批门并发状态变化')
      }

      // 3e-2. 实例派生状态同事务重算（H3-1 §3.2：settleApprovalGateTx 只写不重算，
      // 重算必须在审计事件之前——事件是事务内最后一个写）
      this.engineWorkflows.recomputeStatusTx(this.storage, intent.engineWorkflowId!, now)

      // 3f. DECIDED 审计（同事务；写失败整体回滚——决议不生效；v2 键带 attempt 后缀）
      this.audit.appendEventTx(this.storage, {
        eventKey: eventKey('approval:decide', step.stepId, pending.attemptNo),
        intentId: intent.intentId,
        workflowId: intent.engineWorkflowId!,
        stepId: step.stepId,
        callId: null,
        tenant: caller.tenant,
        subject: caller.subject,
        kind: 'APPROVAL_DECIDED',
        occurredAt: now,
        reconstructed: 0,
        denyCode: null,
        message: `${decision} by ${caller.subject}${caller.subject === intent.createdBy ? ' (self-approved)' : ''}; attempt=${pending.attemptNo}; reason: ${reason.slice(0, 200)}`,
      })

      return { replayed: false as const, approval: decided }
    })

    const workflowStatus = this.engineWorkflows.getWorkflow(intent.engineWorkflowId!)?.status ?? null
    return { approval: { ...result.approval, workflowStatus, stepSeq: seq }, replayed: result.replayed }
  }

  /**
   * ADR-0004 §8：申请人撤销（cancel）。
   * 单事务两动作（与过期收敛同落点）：审批行 cancelled(reason=applicant) +
   * gate waiting → blocked_uncertain(await_approval) + 实例重算 blocked。
   * 权限=申请人本人（applicant_subject，钉死 intent.createdBy）+ 租户一致。
   */
  cancel(
    intentId: string,
    approvalId: string,
    caller: CallerContext,
    now: Date = new Date(),
  ): ApprovalView {
    if (!caller.permissions.includes(BOSS_AGENT_ACTION.workflowRead)) {
      throw new WorkflowServiceError('wf-permission-denied', `操作需要权限 ${BOSS_AGENT_ACTION.workflowRead}`)
    }
    const intent = this.intents.getInTenant(intentId, caller.tenant)
    if (!intent || !intent.engineWorkflowId) throw new WorkflowServiceError('wf-not-found', 'workflow not found')

    return this.storage.transaction(() => {
      const row = this.approvals.getByApprovalIdTx(this.storage, approvalId)
      if (!row || row.intentId !== intent.intentId) {
        throw new WorkflowServiceError('wf-not-found', 'approval not found')
      }
      // 申请人本人才能撤销（applicant 钉死 intent.createdBy，不允许顶替）
      if (caller.subject !== row.applicantSubject || caller.subject !== intent.createdBy) {
        throw new WorkflowServiceError('wf-permission-denied', '只有申请人本人可以撤销审批请求')
      }
      if (row.status !== 'pending') {
        throw new WorkflowServiceError('wf-approval-already-decided', '审批已有终局，不可撤销')
      }
      const stepId = row.stepId
      if (!stepId) throw new WorkflowServiceError('wf-approval-not-found', '审批对象不是工作流步骤')

      const nowIso = now.toISOString()
      if (!this.approvals.cancelPendingTx(this.storage, approvalId, 'applicant', nowIso)) {
        throw new WorkflowServiceError('wf-approval-already-decided', '并发状态变化，审批已终局')
      }
      // gate 同步收敛（ADR v8：不收敛则 decide 竞态自愈可单方覆写撤销）
      const gate = this.engineWorkflows.getStep(stepId)
      if (gate?.status === 'waiting' && gate.waitReason === 'await_approval') {
        const blocked = this.engineWorkflows.blockApprovalGateTx(this.storage, stepId, now)
        if (!blocked) {
          throw new WorkflowServiceError('wf-approval-not-ready', '审批门并发状态变化')
        }
      }
      this.engineWorkflows.recomputeStatusTx(this.storage, intent.engineWorkflowId!, now)
      this.audit.appendEventTx(this.storage, {
        eventKey: eventKey('approval:cancel', stepId, row.attemptNo),
        intentId: intent.intentId,
        workflowId: intent.engineWorkflowId!,
        stepId,
        callId: null,
        tenant: caller.tenant,
        subject: caller.subject,
        kind: 'APPROVAL_CANCELLED',
        occurredAt: now,
        reconstructed: 0,
        denyCode: null,
        message: `cancelled by applicant ${caller.subject}; attempt=${row.attemptNo}`,
      })
      const status = this.engineWorkflows.getWorkflow(intent.engineWorkflowId!)?.status ?? null
      const seq = this.engineWorkflows.getStep(stepId)?.seq ?? null
      return { ...this.approvals.getByApprovalIdTx(this.storage, approvalId)!, workflowStatus: status, stepSeq: seq }
    })
  }

  /**
   * ADR-0004 §6：重新发起（reissue；POST .../steps/:seq/approval-requests）。
   * 单事务原子完成：幂等短路 → 前置校验 → gate blocked_uncertain→waiting CAS →
   * upsertPending（:r<n>）→ recomputeStatus → REQUESTED 审计（记录操作者）。
   * 权限 workflow:retry（重发起需运维/交付触点，申请人无自助——ADR §6 角色口径）。
   */
  reissue(
    intentId: string,
    seq: number,
    caller: CallerContext,
    input: { note?: unknown } = {},
    now: Date = new Date(),
  ): DecideResult {
    // 0. 权限与租户永远最先（无权限重放也须 403，不泄露存在性）
    if (!caller.permissions.includes(BOSS_AGENT_ACTION.workflowRetry)) {
      throw new WorkflowServiceError('wf-permission-denied', `操作需要权限 ${BOSS_AGENT_ACTION.workflowRetry}`)
    }
    const intent = this.intents.getInTenant(intentId, caller.tenant)
    if (!intent || !intent.engineWorkflowId) throw new WorkflowServiceError('wf-not-found', 'workflow not found')
    const note = this.validateNote(input.note)
    const step = this.requireStep(intent, seq)

    const result = this.storage.transaction(() => {
      const latest = this.approvals.getLatestByStepTx(this.storage, step.stepId)
      // 0.5 幂等/过期短路
      if (latest?.status === 'pending') {
        const expired = latest.expiresAt !== null && now.getTime() > Date.parse(latest.expiresAt)
        if (!expired) return { replayed: true as const, approval: latest }
        throw new WorkflowServiceError('wf-approval-pending-expired', '上一个审批请求已过期，请等对账收敛后重新发起')
      }
      // 1. 前置校验（与 D7④/decide 前置对称，fail-closed）
      const freshStep = this.engineWorkflows.getStep(step.stepId)
      const instance = this.engineWorkflows.getWorkflow(intent.engineWorkflowId!)
      if (!freshStep || freshStep.stepType !== 'approval-gate') {
        throw new WorkflowServiceError('wf-approval-not-found', '该步骤不是审批门')
      }
      if (freshStep.status !== 'blocked_uncertain' || freshStep.waitReason !== 'await_approval') {
        throw new WorkflowServiceError('wf-approval-not-ready', '审批门不在可重新发起状态（须为已收敛的 blocked_uncertain/await_approval）')
      }
      if (instance === null || ['succeeded', 'failed', 'cancelled'].includes(instance.status)) {
        throw new WorkflowServiceError('wf-phase-invalid', '实例已终态，不可重新发起')
      }
      if (instance.cancelRequested || intent.phase === 'cancel_requested') {
        throw new WorkflowServiceError('wf-workflow-cancelling', '实例正在取消，不可重新发起')
      }
      if (intent.phase !== 'started') {
        throw new WorkflowServiceError('wf-phase-invalid', `reissue requires a started workflow; got ${intent.phase}`)
      }
      if (latest === null || (latest.status !== 'cancelled' && latest.status !== 'rejected')) {
        throw new WorkflowServiceError('wf-approval-not-ready', '最新审批不是已取消/已拒绝状态，不可重新发起')
      }

      // 2. gate 恢复（CAS，与 holdForApproval 同族）
      const resumed = this.engineWorkflows.resumeApprovalGateTx(this.storage, step.stepId, now)
      if (!resumed) {
        throw new WorkflowServiceError('wf-approval-not-ready', '审批门并发状态变化')
      }
      // 3. 创建 :r<n>（attempt 事务内派生；applicant 钉死 intent.createdBy）
      const pending = this.approvals.upsertPendingTx(this.storage, derivePendingSeed(this.storage, {
        intent: this.intentFact(intent),
        gateStepId: step.stepId,
        requestedAt: now.toISOString(),
        now,
      }))
      if (!pending || pending.status !== 'pending') {
        throw new WorkflowServiceError('wf-approval-not-ready', '重新发起失败：pending 未创建')
      }
      // 4. 实例状态恢复（gate 回 waiting 后 blocked → running/waiting）
      this.engineWorkflows.recomputeStatusTx(this.storage, intent.engineWorkflowId!, now)
      // 5. REQUESTED 审计（显式记录操作者——谁重启了审批循环）
      this.audit.appendEventTx(this.storage, {
        eventKey: eventKey('approval:request', step.stepId, pending.attemptNo),
        intentId: intent.intentId,
        workflowId: intent.engineWorkflowId!,
        stepId: step.stepId,
        callId: null,
        tenant: caller.tenant,
        subject: caller.subject,
        kind: 'APPROVAL_REQUESTED',
        occurredAt: now,
        reconstructed: 0,
        denyCode: null,
        message: `reissued by ${caller.subject}; attempt=${pending.attemptNo}${note ? `; note: ${note.slice(0, 200)}` : ''}`,
      })
      return { replayed: false as const, approval: pending }
    })

    const workflowStatus = this.engineWorkflows.getWorkflow(intent.engineWorkflowId!)?.status ?? null
    return { approval: { ...result.approval, workflowStatus, stepSeq: seq }, replayed: result.replayed }
  }

  /**
   * ADR-0004 v9/D-3：re-confirmation 的决议（对象=写步骤；appr:reconf: 系列）。
   * 与 gate 决议同族校验（幂等限最新 attempt/有效期/required_permission/SoD forbid/
   * 快照重算），差异在 settle：approved → 写步骤 CAS blocked_uncertain(await_human_input)
   * →ready（同事务），随后正常经 D7 四点校验派发；rejected → 写步骤维持 blocked
   * （终局，唯一出口=取消实例+新实例）。
   */
  private decideReconfirmation(
    intent: IntentRow,
    step: { stepId: string; seq: number },
    caller: CallerContext,
    decision: ApprovalDecision,
    reason: string,
    clientKey: string | null,
    now: Date,
    seq: number,
  ): DecideResult {
    const result = this.storage.transaction(() => {
      // 幂等重放优先（限最新 attempt，与 gate 路径同型）
      if (clientKey) {
        const existing = this.approvals.getByDecisionIdTx(this.storage, caller.tenant, clientKey)
        if (existing) {
          const latest = this.approvals.getLatestByStepTx(this.storage, step.stepId)
          if (latest === null || existing.approvalId !== latest.approvalId) {
            throw new WorkflowServiceError('wf-idempotency-conflict', 'idempotency key 命中非最新 attempt 的决议')
          }
          if (existing.stepId !== step.stepId) {
            throw new WorkflowServiceError('wf-idempotency-conflict', 'idempotency key 已用于其他审批步骤')
          }
          if (existing.status !== decision) {
            throw new WorkflowServiceError('wf-idempotency-conflict', 'idempotency key 已用于不同决议')
          }
          return { replayed: true as const, approval: existing }
        }
      }

      const instance = this.engineWorkflows.getWorkflow(intent.engineWorkflowId!)
      const freshStep = this.engineWorkflows.getStep(step.stepId)
      if (!freshStep || freshStep.stepType !== 'domain-tool') {
        throw new WorkflowServiceError('wf-approval-not-found', '该步骤不是 re-confirmation 对象（写步骤）')
      }
      // H1 契约红线：从未成为审批对象的步骤 → 404 wf-approval-not-found（不是 409）。
      // 写步骤只在存在 re-confirmation 系列时才是审批对象。
      if (this.approvals.getLatestByStepTx(this.storage, step.stepId) === null) {
        throw new WorkflowServiceError('wf-approval-not-found', '该步骤不是审批对象（无 re-confirmation 系列）')
      }
      if (freshStep.status === 'cancelled' || intent.phase === 'cancelled') {
        throw new WorkflowServiceError('wf-approval-cancelled', '审批已随实例取消')
      }
      if (instance?.cancelRequested || intent.phase === 'cancel_requested') {
        throw new WorkflowServiceError('wf-workflow-cancelling', '实例正在取消，不接受新决议')
      }
      if (intent.phase !== 'started') {
        throw new WorkflowServiceError('wf-phase-invalid', `decide requires a started workflow; got ${intent.phase}`)
      }
      if (freshStep.status !== 'blocked_uncertain' || freshStep.waitReason !== 'await_human_input') {
        throw new WorkflowServiceError('wf-approval-not-ready', '写步骤不在 re-confirmation 待决议状态（须为 D7 拦截落点）')
      }

      const pending = this.latestReconfirmationTx(step.stepId)
      if (!pending || pending.status !== 'pending') {
        throw new WorkflowServiceError('wf-approval-not-ready', '无待决议的 re-confirmation（或已终局）')
      }
      // 三道 v2 校验同样适用（AC-4）
      if (pending.expiresAt !== null && now.getTime() > Date.parse(pending.expiresAt)) {
        throw new WorkflowServiceError('wf-approval-expired', 're-confirmation 已过期，请等对账收敛后重新发起')
      }
      if (!caller.permissions.includes(pending.requiredPermission)) {
        throw new WorkflowServiceError('wf-permission-denied', `操作需要权限 ${pending.requiredPermission}`)
      }
      if (pending.selfApprovePolicy === 'forbid' && caller.subject === intent.createdBy) {
        throw new WorkflowServiceError('wf-self-approval-forbidden', '高风险操作禁止自审，请由其他持权审批人决议')
      }
      // 快照：创建时按当前参数写入；决议时再重算比对——新证据不包庇旧参数
      // （re-confirmation 行快照恒非 NULL；null 按不一致处理，fail-closed）。
      const current = deriveReconfirmationSeed(this.storage, {
        intent: this.intentFact(intent),
        writeStepId: step.stepId,
        requestedAt: pending.requestedAt,
        now,
      }).snapshotHash
      if (pending.snapshotHash === null || current !== pending.snapshotHash) {
        throw new WorkflowServiceError('wf-approval-snapshot-mismatch', '被重验写步骤的参数已变化，本 re-confirmation 不再有效，请人工核实后重新发起')
      }

      const decisionId = clientKey ?? `${INTERNAL_PREFIX}${pending.approvalId}`
      const nowIso = now.toISOString()
      let decided: ApprovalRow | null
      try {
        decided = this.approvals.decideTx(this.storage, {
          intentId: intent.intentId,
          workflowId: intent.engineWorkflowId!,
          stepId: step.stepId,
          approvalId: pending.approvalId,
          tenant: caller.tenant,
          applicantSubject: intent.createdBy,
          decision,
          decisionId,
          approverSubject: caller.subject,
          reason,
          selfApproved: caller.subject === intent.createdBy,
        }, nowIso)
      } catch (error) {
        if (error instanceof Error && error.message.includes('SQLITE_CONSTRAINT')) {
          throw new WorkflowServiceError('wf-idempotency-conflict', 'decision_id 在本租户内已存在')
        }
        throw error
      }
      if (!decided) {
        throw new WorkflowServiceError('wf-approval-already-decided', '并发决议冲突，re-confirmation 已有终局')
      }

      if (decision === 'approved') {
        // settle：写步骤 CAS blocked_uncertain(await_human_input)→ready（与决议同事务，
        // 全成或全回滚；此后经 D7 四点校验派发——校验对象=本 re-confirmation 行）
        const settled = this.engineWorkflows.settleReconfirmedWriteStepTx(this.storage, step.stepId, now)
        if (!settled) {
          throw new WorkflowServiceError('wf-approval-already-decided', '写步骤并发状态变化')
        }
        this.engineWorkflows.recomputeStatusTx(this.storage, intent.engineWorkflowId!, now)
      }
      // rejected：写步骤维持 blocked_uncertain（R6：唯一出口=取消实例+新实例），不重算

      this.audit.appendEventTx(this.storage, {
        eventKey: eventKey('approval:decide', step.stepId, pending.attemptNo),
        intentId: intent.intentId,
        workflowId: intent.engineWorkflowId!,
        stepId: step.stepId,
        callId: null,
        tenant: caller.tenant,
        subject: caller.subject,
        kind: 'APPROVAL_DECIDED',
        occurredAt: now,
        reconstructed: 0,
        denyCode: null,
        message: `${decision} by ${caller.subject}${caller.subject === intent.createdBy ? ' (self-approved)' : ''}; attempt=${pending.attemptNo}; re-confirmation; reason: ${reason.slice(0, 200)}`,
      })
      return { replayed: false as const, approval: decided }
    })

    const workflowStatus = this.engineWorkflows.getWorkflow(intent.engineWorkflowId!)?.status ?? null
    return { approval: { ...result.approval, workflowStatus, stepSeq: seq }, replayed: result.replayed }
  }


  /**
   * ADR-0004 v9/D-3：D7 拦截后的原地重验（re-confirmation）。
   * 对象=被拦截的写步骤本身（appr:reconf: 前缀独立 attempt 系列）；快照=创建时
   * 按当前写步骤参数重算（裁决：新参数必须对应新的审批证据）；仅人工触发
   * （workflow:retry，与 reissue 同触点）；绝不自动重验。
   * 前置（全部 fail-closed）：写步骤 blocked_uncertain(await_human_input)（D7 拦截
   * 落点）、实例 started 未 cancelling、gate 最新 attempt=approved（原地重验是
   * "已批准基础上的重验"，不是绕过 pending/rejected gate 的通道）、无 active
   * re-confirmation（有则 200 幂等；已过期未收敛 409 等对账；已拒绝 409——
   * 拒绝是终局，唯一出口=取消实例+新实例）。
   */
  reconfirm(
    intentId: string,
    seq: number,
    caller: CallerContext,
    input: { note?: unknown } = {},
    now: Date = new Date(),
  ): DecideResult {
    // 0. 权限与租户永远最先（无权限重放也须 403，不泄露存在性）
    if (!caller.permissions.includes(BOSS_AGENT_ACTION.workflowRetry)) {
      throw new WorkflowServiceError('wf-permission-denied', `操作需要权限 ${BOSS_AGENT_ACTION.workflowRetry}`)
    }
    const intent = this.intents.getInTenant(intentId, caller.tenant)
    if (!intent || !intent.engineWorkflowId) throw new WorkflowServiceError('wf-not-found', 'workflow not found')
    const note = this.validateNote(input.note)
    const step = this.requireStep(intent, seq)

    const result = this.storage.transaction(() => {
      // 1. 前置校验（与 reissue 同型 fail-closed；stepType 最先——非写步骤上
      // 不应触碰 re-confirmation 系列读取，否则 gate 行会被误读为"对象异常"）
      const freshStep = this.engineWorkflows.getStep(step.stepId)
      const instance = this.engineWorkflows.getWorkflow(intent.engineWorkflowId!)
      if (!freshStep || freshStep.stepType !== 'domain-tool') {
        throw new WorkflowServiceError('wf-approval-not-found', '该步骤不是可重验对象（re-confirmation 只针对 D7 拦截的写步骤）')
      }
      // 取消/终态优先于步骤状态（与 reissue 同型：调用方须能区分"实例没了"与"步骤不对"）
      if (instance === null || ['succeeded', 'failed', 'cancelled'].includes(instance.status)) {
        throw new WorkflowServiceError('wf-phase-invalid', '实例已终态，不可原地重验')
      }
      if (instance.cancelRequested || intent.phase === 'cancel_requested') {
        throw new WorkflowServiceError('wf-workflow-cancelling', '实例正在取消，不可原地重验')
      }
      if (intent.phase !== 'started') {
        throw new WorkflowServiceError('wf-phase-invalid', `reconfirm requires a started workflow; got ${intent.phase}`)
      }
      if (freshStep.status !== 'blocked_uncertain' || freshStep.waitReason !== 'await_human_input') {
        throw new WorkflowServiceError('wf-approval-not-ready', '写步骤不在可重验状态（须为 D7 拦截落点 blocked_uncertain/await_human_input）')
      }

      // 1.5 幂等/终局短路（re-confirmation 系列按写步骤 stepId 独立计数）
      const latest = this.latestReconfirmationTx(step.stepId)
      if (latest?.status === 'pending') {
        const expired = latest.expiresAt !== null && now.getTime() > Date.parse(latest.expiresAt)
        if (!expired) return { replayed: true as const, approval: latest }
        throw new WorkflowServiceError('wf-approval-pending-expired', '上一个 re-confirmation 已过期，请等对账收敛后重新发起')
      }
      if (latest?.status === 'rejected') {
        // 拒绝是终局（ADR-0004 v9 R6）：不允许 :r<n> 续命，唯一出口=取消实例+新实例
        throw new WorkflowServiceError('wf-approval-not-ready', 're-confirmation 已被拒绝（终局）；唯一出口为取消实例并新建')
      }
      // latest ∈ null/cancelled/approved：允许创建（approved 已消费后被 D7 再拦截
      // ——如批准与派发之间过期——可发起 :r<n>）。

      // 2. gate 前置：被守护写步骤的 gate 最新 attempt 必须 approved——
      // 防"gate 被拒/未决议后借 re-confirmation 绕过"（裁决核心约束）。
      const gateStepId = this.gateStepOf(freshStep)
      if (gateStepId === null) {
        throw new WorkflowServiceError('wf-approval-not-ready', '写步骤不受审批门守护，无重验对象')
      }
      const gateLatest = this.approvals.getLatestByStepTx(this.storage, gateStepId)
      if (gateLatest === null || gateLatest.status !== 'approved') {
        throw new WorkflowServiceError('wf-approval-not-ready', 'gate 最新决议非 approved，原地重验不能替代首次批准')
      }

      // 3. 创建 re-confirmation（快照/SoD/TTL 全服务端派生，attempt 事务内派生）
      const pending = this.approvals.upsertPendingTx(this.storage, deriveReconfirmationSeed(this.storage, {
        intent: this.intentFact(intent),
        writeStepId: step.stepId,
        requestedAt: now.toISOString(),
        now,
      }))
      if (!pending || pending.status !== 'pending') {
        throw new WorkflowServiceError('wf-approval-not-ready', 're-confirmation 创建失败：pending 未建立')
      }
      // 4. REQUESTED 审计（显式记录操作者；message 标注 re-confirmation 与对象——
      // 审计可区分"首次批准"与"重验"，AC-4）
      this.audit.appendEventTx(this.storage, {
        eventKey: eventKey('approval:request', step.stepId, pending.attemptNo),
        intentId: intent.intentId,
        workflowId: intent.engineWorkflowId!,
        stepId: step.stepId,
        callId: null,
        tenant: caller.tenant,
        subject: caller.subject,
        kind: 'APPROVAL_REQUESTED',
        occurredAt: now,
        reconstructed: 0,
        denyCode: null,
        message: `re-confirmation requested by ${caller.subject}; attempt=${pending.attemptNo}; object=write step ${step.stepId}${note ? `; note: ${note.slice(0, 200)}` : ''}`,
      })
      return { replayed: false as const, approval: pending }
    })

    const workflowStatus = this.engineWorkflows.getWorkflow(intent.engineWorkflowId!)?.status ?? null
    return { approval: { ...result.approval, workflowStatus, stepSeq: seq }, replayed: result.replayed }
  }

  /** re-confirmation 系列最新行（按写步骤 stepId；非 appr:reconf: 前缀的行=对象模型异常，fail-closed）。 */
  private latestReconfirmationTx(writeStepId: string): ApprovalRow | null {
    const row = this.approvals.getLatestByStepTx(this.storage, writeStepId)
    if (row === null) return null
    if (!row.approvalId.startsWith('appr:reconf:')) {
      throw new WorkflowServiceError('wf-approval-not-ready', '写步骤上存在非 re-confirmation 审批行，对象模型异常，需人工核查')
    }
    return row
  }

  /** 写步骤直接依赖的 approval-gate 的 stepId（depends_on 存引擎 step_id）；无则 null。 */
  private gateStepOf(writeStep: { workflowId: string; dependsOn: string[] | null }): string | null {
    const byId = new Map(this.engineWorkflows.listSteps(writeStep.workflowId).map((s) => [s.stepId, s] as const))
    for (const depId of writeStep.dependsOn ?? []) {
      const dep = byId.get(depId)
      if (dep?.stepType === 'approval-gate') return dep.stepId
    }
    return null
  }

  private validateDecision(value: unknown): ApprovalDecision {
    if (value !== 'approved' && value !== 'rejected') {
      throw new WorkflowServiceError('wf-arguments-invalid', "decision 必须是 'approved' 或 'rejected'")
    }
    return value
  }

  private validateReason(value: unknown): string {
    if (typeof value !== 'string') throw new WorkflowServiceError('wf-arguments-invalid', 'reason 必须是字符串')
    const reason = value.trim()
    if (reason.length < REASON_MIN || reason.length > REASON_MAX) {
      throw new WorkflowServiceError('wf-arguments-invalid', `reason 长度必须为 ${REASON_MIN}–${REASON_MAX}`)
    }
    return reason
  }

  private validateKey(value: unknown): string | null {
    if (value === undefined || value === null || value === '') return null
    if (typeof value !== 'string') throw new WorkflowServiceError('wf-arguments-invalid', 'idempotencyKey 必须是字符串')
    const key = value.trim()
    if (key.length === 0) return null
    if (key.startsWith(INTERNAL_PREFIX)) {
      throw new WorkflowServiceError('wf-arguments-invalid', `idempotencyKey 不得使用保留前缀 ${INTERNAL_PREFIX}`)
    }
    if (key.length > KEY_MAX) throw new WorkflowServiceError('wf-arguments-invalid', `idempotencyKey 最长 ${KEY_MAX}`)
    return key
  }

  private validateNote(value: unknown): string | null {
    if (value === undefined || value === null || value === '') return null
    if (typeof value !== 'string') throw new WorkflowServiceError('wf-arguments-invalid', 'note 必须是字符串')
    const note = value.trim()
    if (note.length === 0) return null
    if (note.length > NOTE_MAX) throw new WorkflowServiceError('wf-arguments-invalid', `note 最长 ${NOTE_MAX}`)
    return note
  }

  private intentFact(intent: IntentRow): { intentId: string; engineWorkflowId: string; tenant: string; createdBy: string } {
    // 调用方已保证 engineWorkflowId 非空（wf-not-found 前置）
    return {
      intentId: intent.intentId,
      engineWorkflowId: intent.engineWorkflowId!,
      tenant: intent.tenant,
      createdBy: intent.createdBy,
    }
  }

  private requireStep(intent: IntentRow, seq: number) {
    if (!Number.isInteger(seq) || seq <= 0) {
      throw new WorkflowServiceError('wf-arguments-invalid', 'seq 必须是正整数')
    }
    const step = this.engineWorkflows.listSteps(intent.engineWorkflowId!).find((s) => s.seq === seq)
    if (!step) throw new WorkflowServiceError('wf-not-found', `seq ${seq} 不存在`)
    return step
  }
}

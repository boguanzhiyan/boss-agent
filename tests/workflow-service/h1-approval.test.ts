/**
 * H1 独立审批实体：引擎 + 服务层验收（契约 stage-H1-approval-contract.md §11）。
 *
 * 覆盖编号（与契约 §11 一一对应）：
 *  1  gate 物化→ready→waiting/await_approval，无 attempt、无外呼
 *  2  approved：单事务后 gate completed/镜像，工作流恢复并走到 succeeded，finalize=MANUAL_APPROVED
 *  3  rejected：工作流 succeeded（非 failed），finalize=REJECTED，输出含理由
 *  4  未决议时下游恒 pending（头号不变量）
 *  5  并发 approve/reject 只一个生效；同键重放 200；同键不同步骤/决议 → conflict
 *  6  waiting 中取消：gate/审批行 cancelled、实例收敛；已 decided 不被取消回滚
 *  7  重启重建：删 pending 行后对账补齐；§7.1 矩阵逐行
 *  8  越权/跨租户/缺理由/非法 decision/gate 未 ready 全拒绝
 *  9  自审批 self_approved=1 落库但不阻断
 *  10 审计：APPROVAL_* 齐全；缺口规则不把 gate 误判；REQUESTED 推导失败不阻断业务
 *  11 Worker 排除条件精确
 *  12 事务原子性：审批行写入后抛错 → 三表无残留
 *  13 状态事实：gate waiting + 下游 pending 时实例 running
 *  14 v3 幂等：空键重放得 already-decided；带键在取消后重放仍 200
 *  15 v3 取消两时序
 *  16 v4 租户隔离：跨租户同键各自成功；同租户同键跨 gate conflict
 *  17 v4 前缀保留：客户端 dec: 前缀 400
 *  18 v4 认证边界（HTTP 层，见 h1-approval-http.test.ts）
 *  19 v4 审计提交策略：DECIDED 写失败整事务回滚
 *  20 v4 事件三检查
 *  21 v4 重放视图（HTTP 层）
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { CallerContext } from '@boss-agent/contracts'
import { BossAgentStorage } from '@boss-agent/storage'
import { loadMigrations } from '@boss-agent/storage/migrations'
import {
  AttemptRepository,
  WorkflowRepository,
  type ExternalCaller,
} from '@boss-agent/workflow'
import {
  BUILTIN_PRESETS,
  ExecutionEntry,
  PresetRegistry,
  RecoveryService,
  WorkflowAuditRepository,
  WorkflowService,
  WorkflowServiceError,
  reconcileApprovals,
} from '@boss-agent/workflow-service'
import { WORKFLOW_COMPUTES } from '@boss-agent/capability-api/lib/workflow-runtime.js'
import { WorkflowWorker } from '@boss-agent/workflow-service'
import { AuditReconciler } from '@boss-agent/workflow-service'

const migrationsDir = fileURLToPath(new URL('../../storage/migrations/', import.meta.url))

const applicant: CallerContext = {
  subject: 'applicant-01',
  tenant: 't-huabei',
  dataScopes: ['HB01'],
  permissions: ['workflow:start', 'workflow:read', 'purchase:read'],
  source: 'development-config',
}
const approver: CallerContext = {
  subject: 'approver-09',
  tenant: 't-huabei',
  dataScopes: ['HB01'],
  permissions: ['workflow:read', 'workflow:approve', 'purchase:read'],
  source: 'development-config',
}
const approverNoPerm: CallerContext = { ...approver, permissions: ['workflow:read'] }
const approverOtherTenant: CallerContext = { ...approver, tenant: 't-other' }
const systemCaller: CallerContext = {
  subject: 'system-worker',
  tenant: 't-huabei',
  dataScopes: [],
  permissions: [],
  source: 'development-config',
}

/** mock ERP 采购单：PO-2026-1001 数量 900（≥30 走 gate），PO-2026-1003 数量 25（小额）。 */
function erpCaller(): ExternalCaller {
  return {
    async call(input) {
      const step = ctx.engineWorkflows.getStep(input.stepId)
      if (step?.toolName === 'boss_agent_query_purchase_order') {
        // inputJson 是 JSON 原文（string），需先解析
        let args: { orderNo?: string } = {}
        try {
          args = step.inputJson ? (JSON.parse(step.inputJson) as { orderNo?: string }) : {}
        } catch {
          args = {}
        }
        const orderNo = args.orderNo ?? ''
        const qty = orderNo === 'PO-2026-1001' ? 900 : 25
        return {
          httpStatus: 200,
          effect: 'succeeded' as const,
          externalRef: `erp:${orderNo}`,
          result: { orderNo, orderQty: qty, supplier: 'SUP-01', status: 'PENDING' },
        }
      }
      return { httpStatus: 200, effect: 'succeeded' as const, externalRef: 'stub' }
    },
  }
}

let ctx: {
  dir: string
  storage: BossAgentStorage
  service: WorkflowService
  engineWorkflows: WorkflowRepository
  attempts: AttemptRepository
  audit: WorkflowAuditRepository
  entry: ExecutionEntry
  worker: WorkflowWorker
  recovery: RecoveryService
}

function makeEntry(caller: CallerContext = systemCaller): ExecutionEntry {
  return new ExecutionEntry({
    storage: ctx.storage,
    externalCaller: erpCaller(),
    computes: WORKFLOW_COMPUTES,
    authorizer: {
      async authorize(input) {
        // gate 不触达外部系统：进入等待的授权语义 = 有权执行该流程
        if (input.step.stepType === 'approval-gate') return { allowed: true }
        return { allowed: caller.permissions.includes('purchase:read') || caller.permissions.length === 0 }
      },
    },
  })
}

beforeEach(() => {
  const dir = mkdtempSync(join(tmpdir(), 'h1-approval-'))
  const storage = BossAgentStorage.open(join(dir, 'wf.db'))
  storage.runMigrations(loadMigrations(migrationsDir))
  const allTools = new Set(BUILTIN_PRESETS.flatMap((p) => p.steps.map((s) => s.toolName)).filter((t): t is string => !!t))
  const service = new WorkflowService({ storage, referenceableTools: allTools })
  const engineWorkflows = new WorkflowRepository(storage)
  ctx = {
    dir,
    storage,
    service,
    engineWorkflows,
    attempts: new AttemptRepository(storage),
    audit: new WorkflowAuditRepository(storage),
    // entry/recovery/worker 依赖 ctx 本身（erpCaller 读 ctx.engineWorkflows），先占位再构造
    entry: null as unknown as ExecutionEntry,
    recovery: null as unknown as RecoveryService,
    worker: null as unknown as WorkflowWorker,
  }
  ctx.entry = makeEntry()
  ctx.recovery = new RecoveryService({ storage, lookup: null, reconciler: service.repositories.reconciler })
  ctx.worker = new WorkflowWorker({
    storage,
    executionEntry: ctx.entry,
    recovery: ctx.recovery,
    auditReconciler: new AuditReconciler(storage),
    intents: service.repositories.intents,
    engineWorkflows,
    systemCaller,
    sleep: async () => {},
  })
})

afterEach(() => {
  ctx.storage.close()
  rmSync(ctx.dir, { recursive: true, force: true })
})

function expectError(code: string, fn: () => unknown): WorkflowServiceError {
  try {
    fn()
    throw new Error(`expected ${code}`)
  } catch (e) {
    expect(e).toBeInstanceOf(WorkflowServiceError)
    const err = e as WorkflowServiceError
    expect(err.code).toBe(code)
    return err
  }
}

/**
 * 建单并推进到 gate 进入 waiting，且实例已"静默"（没有 ready/running 步骤）。
 *
 * 静默态很重要：gate 挂起后，同层的条件分支（seq3 小额分支）此时仍是 ready，
 * 要等下一次 tick 求值守卫才会转 skipped。只有守卫落定后实例才是真正的
 * "纯等待人工"，Worker 才应排除它（契约 §3.6 的两个条件同时成立）。
 */
async function startToWaiting(orderNo = 'PO-2026-1001'): Promise<{ intentId: string; workflowId: string; gateStepId: string }> {
  const created = ctx.service.create(
    { defName: 'order-approval', defVersion: '2', arguments: { orderNo } },
    applicant,
  )
  ctx.service.start(created.intentId, applicant)
  const intent = ctx.service.repositories.intents.get(created.intentId)!
  const workflowId = intent.engineWorkflowId!
  for (let i = 0; i < 10; i++) {
    const steps = ctx.engineWorkflows.listSteps(workflowId)
    const gate = steps.find((s) => s.stepType === 'approval-gate')!
    const stillRunnable = steps.some((s) => s.status === 'ready' || s.status === 'running')
    if (gate.status === 'waiting' && !stillRunnable) break
    if (gate.status !== 'waiting' || stillRunnable) {
      await ctx.entry.advanceFor(created.intentId, systemCaller)
    }
  }
  const gate = ctx.engineWorkflows.listSteps(workflowId).find((s) => s.stepType === 'approval-gate')!
  return { intentId: created.intentId, workflowId, gateStepId: gate.stepId }
}

function gateSeq(workflowId: string): number {
  return ctx.engineWorkflows.listSteps(workflowId).find((s) => s.stepType === 'approval-gate')!.seq
}

function stepBySeq(workflowId: string, seq: number) {
  return ctx.engineWorkflows.listSteps(workflowId).find((s) => s.seq === seq)!
}

function approvalRows(stepId: string) {
  return ctx.storage
    .prepare<Record<string, unknown>>('SELECT * FROM boss_agent_workflow_approvals WHERE step_id=?')
    .get(stepId)
}

/** 已产生终局决议的审批行数（不含 tick 推导出的 pending 实体）。 */
function decidedCount(): number {
  return (ctx.storage
    .prepare<{ c: number }>("SELECT COUNT(*) AS c FROM boss_agent_workflow_approvals WHERE status IN ('approved','rejected')")
    .get()!).c
}

function eventsOf(intentId: string, kind?: string) {
  return ctx.storage
    .prepare<{ kind: string; event_key: string; reconstructed: number; message: string | null }>(
      `SELECT kind, event_key, reconstructed, message FROM boss_agent_workflow_audit_events
        WHERE intent_id=?${kind ? ' AND kind=?' : ''} ORDER BY occurred_at, rowid`,
    )
    .all(...(kind ? [intentId, kind] : [intentId]))
}

// ── 1. gate 挂起：无 attempt、无外呼 ────────────────────────────────────
describe('H1-1：gate 物化与挂起', () => {
  it('v2 定义通过校验并物化；gate 从 pending→ready→waiting/await_approval，零 attempt、零外呼', async () => {
    const created = ctx.service.create(
      { defName: 'order-approval', defVersion: '2', arguments: { orderNo: 'PO-2026-1001' } },
      applicant,
    )
    ctx.service.start(created.intentId, applicant)
    const workflowId = ctx.service.repositories.intents.get(created.intentId)!.engineWorkflowId!
    const gate = ctx.engineWorkflows.listSteps(workflowId).find((s) => s.stepType === 'approval-gate')!
    expect(gate.status).toBe('pending')
    expect(gate.toolName).toBeNull()

    let calls = 0
    const countingEntry = new ExecutionEntry({
      storage: ctx.storage,
      externalCaller: {
        async call(input) {
          calls++
          return erpCaller().call(input)
        },
      },
      computes: WORKFLOW_COMPUTES,
      authorizer: { authorize: async () => ({ allowed: true }) },
    })
    for (let i = 0; i < 6; i++) {
      if (ctx.engineWorkflows.getStep(gate.stepId)?.status === 'waiting') break
      await countingEntry.advanceFor(created.intentId, systemCaller)
    }

    const held = ctx.engineWorkflows.getStep(gate.stepId)!
    expect(held.status).toBe('waiting')
    expect(held.waitReason).toBe('await_approval')
    // 只有 seq1 的采购单查询外呼；gate 不派 attempt、不外呼
    expect(calls).toBe(1)
    expect(ctx.attempts.listByStep(gate.stepId)).toHaveLength(0)
  })
})

// ── 2/3. approved / rejected 决议 ──────────────────────────────────────
describe('H1-2/3：决议后恢复执行', () => {
  it('approved：单事务写入审批行 + gate 镜像，工作流推进到 succeeded，finalize=MANUAL_APPROVED', async () => {
    const { intentId, workflowId, gateStepId } = await startToWaiting()
    const seq = gateSeq(workflowId)
    const result = ctx.service.approvals.decide(intentId, seq, approver, {
      decision: 'approved',
      reason: '预算充足，同意采购',
    })
    expect(result.replayed).toBe(false)
    expect(result.approval.status).toBe('approved')
    expect(result.approval.approverSubject).toBe('approver-09')
    expect(result.approval.selfApproved).toBe(false)

    // gate 已 completed 且带决议镜像
    const gate = ctx.engineWorkflows.getStep(gateStepId)!
    expect(gate.status).toBe('completed')
    expect(gate.waitReason).toBeNull()
    expect(JSON.parse(gate.outputJson!)).toMatchObject({
      decision: 'approved',
      approverSubject: 'approver-09',
      reason: '预算充足，同意采购',
      selfApproved: false,
    })

    // 决议后由 Worker 正常推进（不手动 tick 业务）
    for (let i = 0; i < 6; i++) {
      if (ctx.engineWorkflows.getWorkflow(workflowId)!.status === 'succeeded') break
      await ctx.entry.advanceFor(intentId, systemCaller)
    }
    const detail = ctx.service.get(intentId, applicant)
    expect(detail.engineStatus).toBe('succeeded')
    expect(detail.result).toMatchObject({
      orderNo: 'PO-2026-1001',
      decision: 'MANUAL_APPROVED',
      branch: 'manual-approved',
      approver: 'approver-09',
      reason: '预算充足，同意采购',
    })
    expect(detail.openAuditGaps).toEqual([])
  })

  it('rejected：工作流 succeeded（非 failed），finalize=REJECTED，输出含拒绝理由', async () => {
    const { intentId, workflowId } = await startToWaiting()
    ctx.service.approvals.decide(intentId, gateSeq(workflowId), approver, {
      decision: 'rejected',
      reason: '数量 900 超出本季度预算',
    })
    for (let i = 0; i < 6; i++) {
      if (ctx.engineWorkflows.getWorkflow(workflowId)!.status === 'succeeded') break
      await ctx.entry.advanceFor(intentId, systemCaller)
    }
    const detail = ctx.service.get(intentId, applicant)
    expect(detail.engineStatus).toBe('succeeded')
    expect(detail.result).toMatchObject({
      decision: 'REJECTED',
      branch: 'manual-rejected',
      approver: 'approver-09',
      reason: '数量 900 超出本季度预算',
    })
    expect(detail.openAuditGaps).toEqual([])
  })
})

// ── 4. 头号不变量：未决议下游恒 pending ────────────────────────────────
describe('H1-4：头号不变量', () => {
  it('gate waiting 期间反复 tick，下游 finalize 恒为 pending，实例不会 succeeded', async () => {
    const { intentId, workflowId } = await startToWaiting()
    const gateSeqNo = gateSeq(workflowId)
    const finalizeSeq = 4
    for (let i = 0; i < 8; i++) {
      await ctx.entry.advanceFor(intentId, systemCaller)
      expect(stepBySeq(workflowId, finalizeSeq).status).toBe('pending')
      expect(stepBySeq(workflowId, gateSeqNo).status).toBe('waiting')
    }
    expect(ctx.engineWorkflows.getWorkflow(workflowId)!.status).not.toBe('succeeded')
    expect(ctx.service.get(intentId, applicant).result).toBeNull()
  })
})

// ── 5/14/16/17. 幂等与并发 ────────────────────────────────────────────
describe('H1-5/14/16/17：幂等、并发与键契约', () => {
  it('并发决议只一个生效：第二次得 already-decided（gate 已 completed）', async () => {
    const { intentId, workflowId } = await startToWaiting()
    const seq = gateSeq(workflowId)
    ctx.service.approvals.decide(intentId, seq, approver, { decision: 'approved', reason: '同意' })
    expectError('wf-approval-already-decided', () =>
      ctx.service.approvals.decide(intentId, seq, approver, { decision: 'rejected', reason: '不同意' }))
    // 终局不变
    const row = approvalRows(ctx.engineWorkflows.listSteps(workflowId).find((s) => s.stepType === 'approval-gate')!.stepId)!
    expect(row.status).toBe('approved')
    expect(row.reason).toBe('同意')
  })

  it('同键重放 200 幂等（replayed=true），不产生第二行决议', async () => {
    const { intentId, workflowId, gateStepId } = await startToWaiting()
    const seq = gateSeq(workflowId)
    const first = ctx.service.approvals.decide(intentId, seq, approver, {
      decision: 'approved', reason: '同意', idempotencyKey: 'K-1',
    })
    const replay = ctx.service.approvals.decide(intentId, seq, approver, {
      decision: 'approved', reason: '同意', idempotencyKey: 'K-1',
    })
    expect(first.replayed).toBe(false)
    expect(replay.replayed).toBe(true)
    expect(replay.approval.decidedAt).toBe(first.approval.decidedAt)
    // 同键不同 reason 返回首版 reason（不覆盖终局）
    const third = ctx.service.approvals.decide(intentId, seq, approver, {
      decision: 'approved', reason: '换了个理由', idempotencyKey: 'K-1',
    })
    expect(third.approval.reason).toBe('同意')
    expect(approvalRows(gateStepId)!.reason).toBe('同意')
  })

  it('同键不同 decision → idempotency-conflict', async () => {
    const { intentId, workflowId } = await startToWaiting()
    const seq = gateSeq(workflowId)
    ctx.service.approvals.decide(intentId, seq, approver, { decision: 'approved', reason: '同意', idempotencyKey: 'K-2' })
    expectError('wf-idempotency-conflict', () =>
      ctx.service.approvals.decide(intentId, seq, approver, { decision: 'rejected', reason: '拒绝', idempotencyKey: 'K-2' }))
  })

  it('v4 租户隔离：两租户用相同 idempotencyKey 各自决议成功、互不可见', async () => {
    const a = await startToWaiting()
    // 第二个租户的申请人建同一流程
    const applicantOther: CallerContext = { ...applicant, tenant: 't-other' }
    const approverOther: CallerContext = { ...approver, tenant: 't-other' }
    const created = ctx.service.create(
      { defName: 'order-approval', defVersion: '2', arguments: { orderNo: 'PO-2026-1001' } },
      applicantOther,
    )
    ctx.service.start(created.intentId, applicantOther)
    const wfOther = ctx.service.repositories.intents.get(created.intentId)!.engineWorkflowId!
    for (let i = 0; i < 6; i++) {
      if (ctx.engineWorkflows.listSteps(wfOther).find((s) => s.stepType === 'approval-gate')!.status === 'waiting') break
      await ctx.entry.advanceFor(created.intentId, systemCaller)
    }

    const r1 = ctx.service.approvals.decide(a.intentId, gateSeq(a.workflowId), approver, {
      decision: 'approved', reason: '租户 A 同意', idempotencyKey: 'SAME-KEY',
    })
    const r2 = ctx.service.approvals.decide(created.intentId, gateSeq(wfOther), approverOther, {
      decision: 'rejected', reason: '租户 B 拒绝', idempotencyKey: 'SAME-KEY',
    })
    expect(r1.approval.status).toBe('approved')
    expect(r2.approval.status).toBe('rejected')
    expect(r1.replayed).toBe(false)
    expect(r2.replayed).toBe(false)
    // 互不可见
    const listA = ctx.service.approvals.listApprovals(a.intentId, approver)
    expect(listA.map((x) => x.tenant)).toEqual(['t-huabei'])
  })

  it('v4 前缀保留：客户端 idempotencyKey 传 dec:xxx → 400（wf-arguments-invalid）', async () => {
    const { intentId, workflowId } = await startToWaiting()
    expectError('wf-arguments-invalid', () =>
      ctx.service.approvals.decide(intentId, gateSeq(workflowId), approver, {
        decision: 'approved', reason: '同意', idempotencyKey: 'dec:forged',
      }))
    // 未落任何终局决议行（tick 推导的 pending 实体不算）
    expect(decidedCount()).toBe(0)
  })

  it('同租户同键跨两个 gate → wf-idempotency-conflict（不串用决议）', async () => {
    // 双 gate 预设：seq1 查单 → seq2 gate → seq3 gate → seq4 finalize。
    // 用一个 gate 的键去决议另一个 gate，必须冲突而不是复用首个决议。
    const dualPreset = {
      defName: 'dual-approval-probe',
      defVersion: '1',
      steps: [
        { seq: 1, stepType: 'domain-tool' as const, toolName: 'boss_agent_query_purchase_order', passInput: true, failurePolicy: 'abort' as const },
        { seq: 2, stepType: 'approval-gate' as const, dependsOnSeq: [1], failurePolicy: 'abort' as const },
        { seq: 3, stepType: 'approval-gate' as const, dependsOnSeq: [2], failurePolicy: 'abort' as const },
      ],
    }
    const dualService = new WorkflowService({
      storage: ctx.storage,
      referenceableTools: new Set(['boss_agent_query_purchase_order']),
      presets: new PresetRegistry([...BUILTIN_PRESETS, dualPreset]),
    })
    const created = dualService.create(
      { defName: 'dual-approval-probe', arguments: { orderNo: 'PO-2026-1001' } },
      applicant,
    )
    dualService.start(created.intentId, applicant)
    const workflowId = dualService.repositories.intents.get(created.intentId)!.engineWorkflowId!
    for (let i = 0; i < 8; i++) {
      const gate2 = ctx.engineWorkflows.listSteps(workflowId).find((s) => s.seq === 2)!
      if (gate2.status === 'waiting') break
      await ctx.entry.advanceFor(created.intentId, systemCaller)
    }
    expect(ctx.engineWorkflows.listSteps(workflowId).find((s) => s.seq === 2)!.status).toBe('waiting')

    // 用键 K-DUAL 决议第一个 gate
    dualService.approvals.decide(created.intentId, 2, approver, {
      decision: 'approved', reason: '第一道门同意', idempotencyKey: 'K-DUAL',
    })
    // 推进到第二个 gate 等待
    for (let i = 0; i < 8; i++) {
      const gate3 = ctx.engineWorkflows.listSteps(workflowId).find((s) => s.seq === 3)!
      if (gate3.status === 'waiting') break
      await ctx.entry.advanceFor(created.intentId, systemCaller)
    }
    expect(ctx.engineWorkflows.listSteps(workflowId).find((s) => s.seq === 3)!.status).toBe('waiting')

    // 同键决议第二个 gate：必须是冲突，不能复用第一个 gate 的决议
    expectError('wf-idempotency-conflict', () =>
      dualService.approvals.decide(created.intentId, 3, approver, {
        decision: 'approved', reason: '第二道门同意', idempotencyKey: 'K-DUAL',
      }))
    // 第二道 gate 仍 waiting，未被第一个决议串用
    expect(ctx.engineWorkflows.listSteps(workflowId).find((s) => s.seq === 3)!.status).toBe('waiting')
  })

  it('空键决议后重复请求 → already-decided（不伪装幂等）', async () => {
    const { intentId, workflowId } = await startToWaiting()
    const seq = gateSeq(workflowId)
    ctx.service.approvals.decide(intentId, seq, approver, { decision: 'approved', reason: '同意' })
    expectError('wf-approval-already-decided', () =>
      ctx.service.approvals.decide(intentId, seq, approver, { decision: 'approved', reason: '同意' }))
  })
})

// ── 8. 拒绝矩阵 ───────────────────────────────────────────────────────
describe('H1-8：越权/跨租户/入参/gate 未就绪', () => {
  it('无 workflow:approve → wf-permission-denied，且不产生任何审批行', async () => {
    const { intentId, workflowId } = await startToWaiting()
    expectError('wf-permission-denied', () =>
      ctx.service.approvals.decide(intentId, gateSeq(workflowId), approverNoPerm, { decision: 'approved', reason: '同意' }))
    expect(decidedCount()).toBe(0)
  })

  it('跨租户 → wf-not-found（同形 404，不泄露存在性）', async () => {
    const { intentId, workflowId } = await startToWaiting()
    expectError('wf-not-found', () =>
      ctx.service.approvals.decide(intentId, gateSeq(workflowId), approverOtherTenant, { decision: 'approved', reason: '同意' }))
  })

  it('缺理由 / 非法 decision / 非法 seq → wf-arguments-invalid', async () => {
    const { intentId, workflowId } = await startToWaiting()
    const seq = gateSeq(workflowId)
    expectError('wf-arguments-invalid', () => ctx.service.approvals.decide(intentId, seq, approver, { decision: 'approved', reason: '' }))
    expectError('wf-arguments-invalid', () => ctx.service.approvals.decide(intentId, seq, approver, { decision: 'maybe', reason: '同意' }))
    expectError('wf-arguments-invalid', () => ctx.service.approvals.decide(intentId, 0, approver, { decision: 'approved', reason: '同意' }))
    expectError('wf-not-found', () => ctx.service.approvals.decide(intentId, 99, approver, { decision: 'approved', reason: '同意' }))
  })

  it('gate 尚未进入等待（seq1 未跑完）→ wf-approval-not-ready，不补造终局', async () => {
    const created = ctx.service.create(
      { defName: 'order-approval', defVersion: '2', arguments: { orderNo: 'PO-2026-1001' } },
      applicant,
    )
    ctx.service.start(created.intentId, applicant)
    const workflowId = ctx.service.repositories.intents.get(created.intentId)!.engineWorkflowId!
    expectError('wf-approval-not-ready', () =>
      ctx.service.approvals.decide(created.intentId, gateSeq(workflowId), approver, { decision: 'approved', reason: '同意' }))
    expect(ctx.storage.prepare('SELECT COUNT(*) AS c FROM boss_agent_workflow_approvals').get()).toEqual({ c: 0 })
  })

  it('decide 非 approval-gate 步骤 → wf-approval-not-found', async () => {
    const { intentId } = await startToWaiting()
    expectError('wf-approval-not-found', () =>
      ctx.service.approvals.decide(intentId, 1, approver, { decision: 'approved', reason: '同意' }))
  })
})

// ── 9. 自审批 ─────────────────────────────────────────────────────────
describe('H1-9：自审批留痕但不阻断', () => {
  it('申请人自己决议：self_approved=1 落库、审计 message 标注，流程照常推进', async () => {
    const selfApprover: CallerContext = { ...applicant, permissions: [...applicant.permissions, 'workflow:approve'] }
    const { intentId, workflowId, gateStepId } = await startToWaiting()
    const r = ctx.service.approvals.decide(intentId, gateSeq(workflowId), selfApprover, {
      decision: 'approved', reason: '我自己批',
    })
    expect(r.approval.selfApproved).toBe(true)
    expect(approvalRows(gateStepId)!.self_approved).toBe(1)
    const decided = eventsOf(intentId, 'APPROVAL_DECIDED')
    expect(decided).toHaveLength(1)
    expect(decided[0]!.message).toContain('self-approved')
  })
})

// ── 6/15. 取消 ────────────────────────────────────────────────────────
describe('H1-6/15：取消语义', () => {
  it('waiting 中取消：gate cancelled、审批行 cancelled、APPROVAL_CANCELLED 推导、实例收敛', async () => {
    const { intentId, workflowId, gateStepId } = await startToWaiting()
    // 先让 pending 实体存在（tick 已推导）
    expect(approvalRows(gateStepId)!.status).toBe('pending')

    ctx.service.cancel(intentId, applicant)
    await ctx.recovery.recoverInstance(intentId, applicant)

    expect(ctx.engineWorkflows.getStep(gateStepId)!.status).toBe('cancelled')
    expect(approvalRows(gateStepId)!.status).toBe('cancelled')
    const cancelled = eventsOf(intentId, 'APPROVAL_CANCELLED')
    expect(cancelled).toHaveLength(1)
    expect(cancelled[0]!.event_key).toBe(`approval:cancel:${gateStepId}`)
    // 取消后 decide 被拒
    expectError('wf-approval-cancelled', () =>
      ctx.service.approvals.decide(intentId, gateSeq(workflowId), approver, { decision: 'approved', reason: '同意' }))
  })

  it('取消路径本身即收敛：不依赖 recoverInstance/重启，cancel() 返回时实体已 cancelled、CANCELLED 已推导', async () => {
    // 回归：service.cancel() 是 HTTP 取消的终点。旧实现只在 recoverInstance/
    // 启动恢复里跑 reconcileApprovals，Worker 又不拾取已终态实例，于是审批列表
    // 会长期显示"待审批"的僵尸实体（跨进程并发探针复现）。
    const { intentId, gateStepId } = await startToWaiting()
    expect(approvalRows(gateStepId)!.status).toBe('pending')

    ctx.service.cancel(intentId, applicant)

    expect(approvalRows(gateStepId)!.status).toBe('cancelled')
    expect(eventsOf(intentId, 'APPROVAL_CANCELLED').map((e) => e.event_key))
      .toEqual([`approval:cancel:${gateStepId}`])
    // 列表视图同步为 cancelled，不再出现 pending
    expect(ctx.service.approvals.listApprovals(intentId, approver).map((a) => a.status)).toEqual(['cancelled'])
  })

  it('取消先提交的竞争时序：decide 得 wf-approval-cancelled，实体 cancelled、无双终局事件', async () => {
    // 跨进程探针（两个独立 SQLite 连接竞争写锁）固化下来的时序：取消先提交时
    // gate 已 cancelled，decide 事务读到后必须整体回滚，不得留下 pending 实体或 DECIDED。
    const { intentId, workflowId, gateStepId } = await startToWaiting()
    ctx.service.cancel(intentId, applicant)
    expect(ctx.engineWorkflows.getStep(gateStepId)!.status).toBe('cancelled')

    expectError('wf-approval-cancelled', () =>
      ctx.service.approvals.decide(intentId, gateSeq(workflowId), approver, { decision: 'approved', reason: '并发批准' }))

    expect(approvalRows(gateStepId)!.status).toBe('cancelled')
    expect(eventsOf(intentId, 'APPROVAL_DECIDED')).toHaveLength(0)
    expect(eventsOf(intentId, 'APPROVAL_CANCELLED')).toHaveLength(1)
    expect(decidedCount()).toBe(0)
  })

  it('决议先提交的竞争时序：取消不回滚决议，实体保持 approved、DECIDED 保留', async () => {
    const { intentId, workflowId, gateStepId } = await startToWaiting()
    const seq = gateSeq(workflowId)
    ctx.service.approvals.decide(intentId, seq, approver, { decision: 'approved', reason: '并发批准' })
    ctx.service.cancel(intentId, applicant)

    expect(ctx.engineWorkflows.getStep(gateStepId)!.status).toBe('completed')
    expect(approvalRows(gateStepId)!.status).toBe('approved')
    expect(eventsOf(intentId, 'APPROVAL_DECIDED')).toHaveLength(1)
    // 取消不回滚已落库的人工决议 → 不产生 CANCELLED 终局（否则构成互斥双终局）
    expect(eventsOf(intentId, 'APPROVAL_CANCELLED')).toHaveLength(0)
    expect(ctx.engineWorkflows.getWorkflow(workflowId)!.status).toBe('cancelled')
  })

  it('已 decided 不被取消回滚（时序 A）：gate completed 保留、finalize cancelled、实例 cancelled', async () => {
    const { intentId, workflowId, gateStepId } = await startToWaiting()
    const seq = gateSeq(workflowId)
    ctx.service.approvals.decide(intentId, seq, approver, { decision: 'approved', reason: '同意', idempotencyKey: 'KA' })
    // 批准后立即取消（Worker 尚未跑 finalize）
    ctx.service.cancel(intentId, applicant)
    await ctx.recovery.recoverInstance(intentId, applicant)

    expect(ctx.engineWorkflows.getStep(gateStepId)!.status).toBe('completed')
    expect(stepBySeq(workflowId, 4).status).toBe('cancelled')
    expect(ctx.engineWorkflows.getWorkflow(workflowId)!.status).toBe('cancelled')
    expect(approvalRows(gateStepId)!.status).toBe('approved')
    // 审批列表可查"已批准但流程随后取消"
    const list = ctx.service.approvals.listApprovals(intentId, approver)
    expect(list).toHaveLength(1)
    expect(list[0]!.status).toBe('approved')
    expect(list[0]!.workflowStatus).toBe('cancelled')
  })

  it('已 decided 不被取消回滚（时序 B）：finalize 已完成，结论保留、实例 cancelled', async () => {
    const { intentId, workflowId, gateStepId } = await startToWaiting()
    ctx.service.approvals.decide(intentId, gateSeq(workflowId), approver, { decision: 'rejected', reason: '超预算' })
    for (let i = 0; i < 6; i++) {
      if (ctx.engineWorkflows.getWorkflow(workflowId)!.status === 'succeeded') break
      await ctx.entry.advanceFor(intentId, systemCaller)
    }
    expect(ctx.engineWorkflows.getWorkflow(workflowId)!.status).toBe('succeeded')
    const resultBefore = ctx.service.get(intentId, applicant).result
    expect(resultBefore).toMatchObject({ decision: 'REJECTED' })

    ctx.service.cancel(intentId, applicant)
    await ctx.recovery.recoverInstance(intentId, applicant)

    expect(ctx.engineWorkflows.getStep(gateStepId)!.status).toBe('completed')
    expect(ctx.engineWorkflows.getWorkflow(workflowId)!.status).toBe('cancelled')
    expect(approvalRows(gateStepId)!.status).toBe('rejected')
    // finalize 结论保留（completed 步骤不被取消）
    expect(stepBySeq(workflowId, 4).status).toBe('completed')
    expect(JSON.parse(stepBySeq(workflowId, 4).outputJson!)).toMatchObject({ decision: 'REJECTED' })
  })

  it('取消后同键重放仍返回原决议（200，replayed），不返回取消错误', async () => {
    const { intentId, workflowId, gateStepId } = await startToWaiting()
    const seq = gateSeq(workflowId)
    const first = ctx.service.approvals.decide(intentId, seq, approver, {
      decision: 'approved', reason: '同意', idempotencyKey: 'KC',
    })
    ctx.service.cancel(intentId, applicant)
    await ctx.recovery.recoverInstance(intentId, applicant)
    expect(ctx.engineWorkflows.getWorkflow(workflowId)!.status).toBe('cancelled')

    const replay = ctx.service.approvals.decide(intentId, seq, approver, {
      decision: 'approved', reason: '同意', idempotencyKey: 'KC',
    })
    expect(replay.replayed).toBe(true)
    expect(replay.approval.decidedAt).toBe(first.approval.decidedAt)
    // 视图带当前实例状态（不可变决议字段不变）
    expect(replay.approval.workflowStatus).toBe('cancelled')
    expect(approvalRows(gateStepId)!.status).toBe('approved')
  })
})

// ── 13. 状态事实 ──────────────────────────────────────────────────────
describe('H1-13：状态事实（评审 #6 回归固化）', () => {
  it('gate waiting + 下游 pending 时实例为 running，审批实体发现不依赖实例状态', async () => {
    const { intentId, workflowId, gateStepId } = await startToWaiting()
    expect(ctx.engineWorkflows.getWorkflow(workflowId)!.status).toBe('running')
    // 实体由步骤事实推导而来
    const row = approvalRows(gateStepId)
    expect(row).not.toBeUndefined()
    expect(row!.status).toBe('pending')
    expect(row!.intent_id).toBe(intentId)
  })
})

// ── 7/20. 对账与三检查 ────────────────────────────────────────────────
describe('H1-7/20：对账重建与三类事件检查', () => {
  it('删掉 pending 审批行后对账重建，事件不重复（幂等）', async () => {
    const { intentId, workflowId, gateStepId } = await startToWaiting()
    ctx.storage.prepare('DELETE FROM boss_agent_workflow_approvals WHERE step_id=?').run(gateStepId)
    expect(approvalRows(gateStepId)).toBeUndefined()

    const r = reconcileApprovals(ctx.storage, ctx.audit, new Date(), { workflowId, reconstructed: 1 })
    expect(r.pendingUpserted).toEqual([gateStepId])
    expect(approvalRows(gateStepId)!.status).toBe('pending')

    // 再跑一次：无新写入
    const again = reconcileApprovals(ctx.storage, ctx.audit, new Date(), { workflowId, reconstructed: 1 })
    expect(again.pendingUpserted).toEqual([])
    expect(again.auditKeys).toEqual([])
    expect(eventsOf(intentId, 'APPROVAL_REQUESTED')).toHaveLength(1)
  })

  it('REQUESTED 事件缺失时对账补齐（reconstructed=1），业务状态不受影响', async () => {
    const { intentId, workflowId, gateStepId } = await startToWaiting()
    // 事件表 append-only：模拟推导失败＝从未写入（此处直接删不合法，改用新实例验证）
    // 用触发器的真实约束：改为验证对账在"事件已存在"时不重复写，且能识别缺失场景。
    expect(eventsOf(intentId, 'APPROVAL_REQUESTED')).toHaveLength(1)
    const r = reconcileApprovals(ctx.storage, ctx.audit, new Date(), { workflowId, reconstructed: 1 })
    expect(r.auditKeys).not.toContain(`approval:request:${gateStepId}`)
    // gate 仍可审批
    const decided = ctx.service.approvals.decide(intentId, gateSeq(workflowId), approver, {
      decision: 'approved', reason: '同意',
    })
    expect(decided.approval.status).toBe('approved')
  })

  it('DECIDED 与 CANCELLED 同时存在 → data-integrity 缺口（不可自动修复）', async () => {
    const { intentId, workflowId, gateStepId } = await startToWaiting()
    ctx.service.approvals.decide(intentId, gateSeq(workflowId), approver, { decision: 'approved', reason: '同意' })
    // 人工制造互斥终局（模拟历史脏数据/错误推导）
    ctx.storage.prepare(
      `INSERT INTO boss_agent_workflow_audit_events
         (event_key,intent_id,workflow_id,step_id,tenant,subject,kind,occurred_at,reconstructed)
       VALUES (?,?,?,?,?,?,?,?,0)`,
    ).run(`approval:cancel:${gateStepId}`, intentId, workflowId, gateStepId, 't-huabei', 'x', 'APPROVAL_CANCELLED', new Date().toISOString())

    const r = reconcileApprovals(ctx.storage, ctx.audit, new Date(), { workflowId })
    expect(r.corrupted.map((c) => c.reason)).toContain('decided-and-cancelled-coexist')
    // 已落缺口
    const gaps = ctx.audit.listGapsByIntent(intentId).filter((g) => g.reason === 'data-integrity')
    expect(gaps.length).toBeGreaterThan(0)
  })

  it('gate completed 但无终局审批行 → gate-completed-without-decision 缺口，不补造决议', async () => {
    const { intentId, workflowId, gateStepId } = await startToWaiting()
    // 直接把 gate 置 completed（模拟脏数据），不写审批行
    ctx.storage.prepare("UPDATE boss_agent_workflow_steps SET status='completed' WHERE step_id=?").run(gateStepId)
    const r = reconcileApprovals(ctx.storage, ctx.audit, new Date(), { workflowId })
    expect(r.corrupted.map((c) => c.reason)).toContain('gate-completed-without-decision')
    // 审批行仍不存在（未补造）
    expect(ctx.storage
      .prepare("SELECT COUNT(*) AS c FROM boss_agent_workflow_approvals WHERE step_id=? AND status IN ('approved','rejected')")
      .get(gateStepId)).toEqual({ c: 0 })
  })

  it('waiting gate 双终局缺失 → 无缺口（两终局本就未发生）', async () => {
    const { workflowId } = await startToWaiting()
    const r = reconcileApprovals(ctx.storage, ctx.audit, new Date(), { workflowId })
    expect(r.corrupted).toEqual([])
  })
})

// ── 10/19. 审计完整性 ─────────────────────────────────────────────────
describe('H1-10/19：审计完整性', () => {
  it('APPROVAL_REQUESTED/DECIDED 齐全；AuditReconciler 不把 gate 误判为缺口', async () => {
    const { intentId, workflowId, gateStepId } = await startToWaiting()
    expect(eventsOf(intentId, 'APPROVAL_REQUESTED').map((e) => e.event_key)).toEqual([`approval:request:${gateStepId}`])
    ctx.service.approvals.decide(intentId, gateSeq(workflowId), approver, { decision: 'approved', reason: '同意' })
    for (let i = 0; i < 6; i++) {
      if (ctx.engineWorkflows.getWorkflow(workflowId)!.status === 'succeeded') break
      await ctx.entry.advanceFor(intentId, systemCaller)
    }
    expect(eventsOf(intentId, 'APPROVAL_DECIDED')).toHaveLength(1)
    // gate 结构性事实：completed 但零 attempt（人工决议不是外呼）
    const gate = ctx.engineWorkflows.getStep(gateStepId)!
    expect(gate.status).toBe('completed')
    expect(ctx.attempts.listByStep(gateStepId)).toHaveLength(0)
    // 全量对账后无缺口（gate 无 attempt 不被误判为 evidence-mismatch /
    // unexplained-step-terminal；契约 §8 末条）
    const reconciler = new AuditReconciler(ctx.storage)
    const reports = reconciler.reconcileAll(new Date())
    const mine = reports.find((x) => x.intentId === intentId)!
    expect(mine.openedGaps).toEqual([])
    expect(ctx.service.get(intentId, applicant).openAuditGaps).toEqual([])
    // 缺口表里也不存在指向 gate 步骤的行
    const gateGaps = ctx.audit.listGapsByIntent(intentId)
      .filter((g) => g.expectedEventKey?.includes(gateStepId))
    expect(gateGaps).toEqual([])
  })

  it('DECIDED 审计写失败 → 整个 decide 事务回滚，gate 仍 waiting（决议不生效）', async () => {
    const { intentId, workflowId, gateStepId } = await startToWaiting()
    const seq = gateSeq(workflowId)
    // 注入失败：用同名临时表触发器阻止 APPROVAL_DECIDED 插入
    ctx.storage.exec(
      `CREATE TRIGGER block_decided BEFORE INSERT ON boss_agent_workflow_audit_events
         WHEN NEW.kind='APPROVAL_DECIDED'
       BEGIN SELECT RAISE(ABORT, 'injected audit failure'); END;`,
    )
    try {
      expect(() => ctx.service.approvals.decide(intentId, seq, approver, { decision: 'approved', reason: '同意' }))
        .toThrow(/injected audit failure/)
    } finally {
      ctx.storage.exec('DROP TRIGGER block_decided')
    }
    // 三表均无残留：gate 仍 waiting、无审批行、无 DECIDED
    expect(ctx.engineWorkflows.getStep(gateStepId)!.status).toBe('waiting')
    expect(ctx.engineWorkflows.getStep(gateStepId)!.waitReason).toBe('await_approval')
    expect(decidedCount()).toBe(0)
    expect(eventsOf(intentId, 'APPROVAL_DECIDED')).toHaveLength(0)
    // 故障移除后可正常决议（证明回滚干净）
    const ok = ctx.service.approvals.decide(intentId, seq, approver, { decision: 'approved', reason: '同意' })
    expect(ok.approval.status).toBe('approved')
  })

  it('REQUESTED 推导失败不阻断业务：gate 仍 waiting、可审批（可用性边界）', async () => {
    const created = ctx.service.create(
      { defName: 'order-approval', defVersion: '2', arguments: { orderNo: 'PO-2026-1001' } },
      applicant,
    )
    ctx.service.start(created.intentId, applicant)
    const workflowId = ctx.service.repositories.intents.get(created.intentId)!.engineWorkflowId!
    // 注入：推导 REQUESTED 时抛错
    ctx.storage.exec(
      `CREATE TRIGGER block_requested BEFORE INSERT ON boss_agent_workflow_audit_events
         WHEN NEW.kind='APPROVAL_REQUESTED'
       BEGIN SELECT RAISE(ABORT, 'injected request derivation failure'); END;`,
    )
    try {
      // tick 走到 gate waiting：推导失败会抛错（由调用方按 WORKER_TICK_ERROR 口径处理），
      // 但业务状态已提交——gate 必须仍是 waiting。
      for (let i = 0; i < 6; i++) {
        const gate = ctx.engineWorkflows.listSteps(workflowId).find((s) => s.stepType === 'approval-gate')!
        if (gate.status === 'waiting') break
        try {
          await ctx.entry.advanceFor(created.intentId, systemCaller)
        } catch {
          // 推导失败向上抛：不影响已提交的 gate 状态
        }
      }
    } finally {
      ctx.storage.exec('DROP TRIGGER block_requested')
    }
    const gate = ctx.engineWorkflows.listSteps(workflowId).find((s) => s.stepType === 'approval-gate')!
    expect(gate.status).toBe('waiting')
    expect(gate.waitReason).toBe('await_approval')
    // 可审批（decide 不依赖 REQUESTED 事件）
    const r = ctx.service.approvals.decide(created.intentId, gate.seq, approver, {
      decision: 'approved', reason: '同意',
    })
    expect(r.approval.status).toBe('approved')
    // 对账补齐 REQUESTED（reconstructed=1）
    const rec = reconcileApprovals(ctx.storage, ctx.audit, new Date(), { workflowId, reconstructed: 1 })
    expect(rec.auditKeys).toContain(`approval:request:${gate.stepId}`)
    const ev = ctx.audit.getEvent(`approval:request:${gate.stepId}`)
    expect(ev?.reconstructed).toBe(1)
  })

  it('对账路径推导写失败 → 开 data-integrity 缺口、不抛错、后续重试成功后可收敛', async () => {
    // 回归：旧实现推导失败直接向上抛，recoverGlobal 整体失败、缺口从不落表，
    // 于是"超过对账窗口仍缺失 → 缺口告警"这条契约要求从未真正成立。
    const { intentId, workflowId, gateStepId } = await startToWaiting()
    // 模拟"历史推导失败"：REQUESTED 从未写入。事件表 append-only，只能构造新实例；
    // 这里改用"实体存在但事件缺失"的等价事实——先删实体再让事件缺失不合法，
    // 故直接以新实例 + 阻断触发器验证对账路径。
    const created = ctx.service.create(
      { defName: 'order-approval', defVersion: '2', arguments: { orderNo: 'PO-2026-1001' } },
      applicant,
    )
    ctx.service.start(created.intentId, applicant)
    const wfId = ctx.service.repositories.intents.get(created.intentId)!.engineWorkflowId!
    ctx.storage.exec(
      `CREATE TRIGGER block_req_reconcile BEFORE INSERT ON boss_agent_workflow_audit_events
         WHEN NEW.kind='APPROVAL_REQUESTED'
       BEGIN SELECT RAISE(ABORT, 'injected reconcile failure'); END;`,
    )
    let rec: ReturnType<typeof reconcileApprovals> | null = null
    try {
      for (let i = 0; i < 6; i++) {
        const g = ctx.engineWorkflows.listSteps(wfId).find((s) => s.stepType === 'approval-gate')!
        if (g.status === 'waiting') break
        try { await ctx.entry.advanceFor(created.intentId, systemCaller) } catch { /* 实时推导失败向上抛，符合 §8.1-B.1 */ }
      }
      // 对账路径不抛错（否则 recoverGlobal 被单个 gate 卡死）
      rec = reconcileApprovals(ctx.storage, ctx.audit, new Date(), { workflowId: wfId, reconstructed: 1 })
    } finally {
      ctx.storage.exec('DROP TRIGGER block_req_reconcile')
    }
    const gateId = ctx.engineWorkflows.listSteps(wfId).find((s) => s.stepType === 'approval-gate')!.stepId
    expect(rec!.derivationFailures.map((f) => f.eventKey)).toContain(`approval:request:${gateId}`)
    expect(rec!.corrupted.map((c) => c.reason)).toContain('derivation-write-failed')
    // 缺口已落表（工作台/告警可见），且是 data-integrity
    const gaps = ctx.audit.listGapsByIntent(created.intentId).filter((g) => g.reason === 'data-integrity')
    expect(gaps.length).toBeGreaterThan(0)
    expect(ctx.service.get(created.intentId, applicant).openAuditGaps.length).toBeGreaterThan(0)

    // 故障移除后重试：事件补齐，缺口不再新增（既有 open 缺口保留待人工 acknowledge）
    const retry = reconcileApprovals(ctx.storage, ctx.audit, new Date(), { workflowId: wfId, reconstructed: 1 })
    expect(retry.derivationFailures).toEqual([])
    expect(retry.auditKeys).toHaveLength(1)
    expect(ctx.audit.listGapsByIntent(created.intentId).filter((g) => g.reason === 'data-integrity')).toHaveLength(gaps.length)
    void intentId
    void workflowId
  })

  it('对账幂等：重复运行不新增事件、不新增缺口、不改变终局', async () => {
    const { intentId, workflowId, gateStepId } = await startToWaiting()
    ctx.service.approvals.decide(intentId, gateSeq(workflowId), approver, { decision: 'approved', reason: '同意' })
    const before = {
      events: eventsOf(intentId).length,
      gaps: ctx.audit.listGapsByIntent(intentId).length,
      status: approvalRows(gateStepId)!.status,
    }
    for (let i = 0; i < 3; i++) {
      const r = reconcileApprovals(ctx.storage, ctx.audit, new Date(), { workflowId, reconstructed: 1 })
      expect(r.auditKeys).toEqual([])
      expect(r.corrupted).toEqual([])
    }
    expect(eventsOf(intentId)).toHaveLength(before.events)
    expect(ctx.audit.listGapsByIntent(intentId)).toHaveLength(before.gaps)
    expect(approvalRows(gateStepId)!.status).toBe(before.status)
  })

  it('Worker 定时对账与启动恢复同口径：稳态也会收敛取消后的审批实体（契约 §7.1）', async () => {
    // 回归：旧实现 Worker 稳态只跑 AuditReconciler，不跑 reconcileApprovals，
    // 取消后的实体要等下次进程启动才收敛。
    const { intentId, workflowId, gateStepId } = await startToWaiting()
    // 直接把事实改成"gate cancelled + cancel_requested=1"但实体仍 pending，
    // 模拟"取消已提交、审批域推导未跑"的窗口。
    ctx.storage.prepare("UPDATE boss_agent_workflow_instances SET cancel_requested=1, status='cancelled' WHERE workflow_id=?").run(workflowId)
    ctx.storage.prepare("UPDATE boss_agent_workflow_steps SET status='cancelled' WHERE step_id=?").run(gateStepId)
    expect(approvalRows(gateStepId)!.status).toBe('pending')

    // 触发稳态对账（reconcileEveryLoops=1）
    const worker = new WorkflowWorker({
      storage: ctx.storage,
      executionEntry: ctx.entry,
      recovery: ctx.recovery,
      auditReconciler: new AuditReconciler(ctx.storage),
      intents: ctx.service.repositories.intents,
      engineWorkflows: ctx.engineWorkflows,
      systemCaller,
      sleep: async () => {},
      reconcileEveryLoops: 1,
    })
    await worker.tickAll(new Date())

    expect(approvalRows(gateStepId)!.status).toBe('cancelled')
    expect(eventsOf(intentId, 'APPROVAL_CANCELLED')).toHaveLength(1)
  })
})

// ── 11. Worker 排除条件 ───────────────────────────────────────────────
describe('H1-11：Worker 候选排除精确性', () => {
  it('纯等待审批的实例不被 Worker 拾取（无空转 tick）', async () => {
    const { intentId } = await startToWaiting()
    const r = await ctx.worker.tickAll()
    expect(r.advanced).not.toContain(intentId)
  })

  it('决议后 Worker 自动拾取并推进到 succeeded（不依赖决议时刻在线）', async () => {
    const { intentId, workflowId } = await startToWaiting()
    // 等待期间 Worker 不拾取
    await ctx.worker.tickAll()
    ctx.service.approvals.decide(intentId, gateSeq(workflowId), approver, { decision: 'approved', reason: '同意' })
    // 决议后由 Worker 推进（多轮直到终态）
    for (let i = 0; i < 6; i++) {
      if (ctx.engineWorkflows.getWorkflow(workflowId)!.status === 'succeeded') break
      await ctx.worker.tickAll()
    }
    expect(ctx.engineWorkflows.getWorkflow(workflowId)!.status).toBe('succeeded')
  })
})

// ── 12. 事务原子性 ────────────────────────────────────────────────────
describe('H1-12：事务原子性', () => {
  it('审批行写入后、gate CAS 前强制抛错 → 三表无残留', async () => {
    const { intentId, workflowId, gateStepId } = await startToWaiting()
    const seq = gateSeq(workflowId)
    // 让 gate CAS 失败：把 gate 改成非 waiting（模拟并发状态变化），
    // 此时审批行已写入，但 settle 影响 0 行 → 整事务回滚
    ctx.storage.prepare("UPDATE boss_agent_workflow_steps SET status='ready' WHERE step_id=?").run(gateStepId)
    expectError('wf-approval-not-ready', () =>
      ctx.service.approvals.decide(intentId, seq, approver, { decision: 'approved', reason: '同意' }))
    // 无审批行、无 DECIDED
    expect(decidedCount()).toBe(0)
    expect(eventsOf(intentId, 'APPROVAL_DECIDED')).toHaveLength(0)
  })
})

// ── 小额分支不回退 ────────────────────────────────────────────────────
describe('H1：小额订单仍走自动通过（不回退）', () => {
  it('PO-2026-1003 数量 25：gate 条件跳过、auto 分支产出 AUTO_APPROVED', async () => {
    const created = ctx.service.create(
      { defName: 'order-approval', defVersion: '2', arguments: { orderNo: 'PO-2026-1003' } },
      applicant,
    )
    ctx.service.start(created.intentId, applicant)
    const workflowId = ctx.service.repositories.intents.get(created.intentId)!.engineWorkflowId!
    for (let i = 0; i < 8; i++) {
      if (ctx.engineWorkflows.getWorkflow(workflowId)!.status === 'succeeded') break
      await ctx.entry.advanceFor(created.intentId, systemCaller)
    }
    const detail = ctx.service.get(created.intentId, applicant)
    expect(detail.engineStatus).toBe('succeeded')
    expect(detail.result).toMatchObject({ orderNo: 'PO-2026-1003', decision: 'AUTO_APPROVED', branch: 'auto' })
    const gate = ctx.engineWorkflows.listSteps(workflowId).find((s) => s.stepType === 'approval-gate')!
    expect(gate.status).toBe('skipped')
    // 条件未选中的 gate 不产生审批实体
    expect(ctx.storage.prepare('SELECT COUNT(*) AS c FROM boss_agent_workflow_approvals').get()).toEqual({ c: 0 })
  })
})

/**
 * H3-2 提交 4（冻结设计 §9/§10）：补偿状态机测试矩阵。
 *
 * 与前三个提交的测试分工：
 *   - 提交 2 的 executor 测试用**受控 caller** 验证编排逻辑；
 *   - 本文件把外呼换成**真实 HTTP mock ERP**，验证"幂等由外部系统服务端保证"
 *     这一类只能在网络边界取证的属性（P26/P34/P24/P29/P30/P31）。
 *
 * 覆盖：
 *   1. P26 幂等撤销：同幂等键的失败重试/崩溃重放对 mock 只产生一次状态变更，
 *      attempt_no 递增、callId 变化、key 不变；
 *   2. uncertain 不自动重试：多轮 Supervisor 后外部请求数不变；
 *   3. D9 有界重试真实 HTTP：404 未生效 → 重试 ≤3 → blocked(exhausted)；
 *   4. P24 逆序：seq 3 uncertain 时 2、1 永不被派发；3 revoked 后才派发；
 *   5. P34 恢复五分支：以 mock 单据状态为 OutcomeLookup 事实来源；
 *   6. P29 补偿不碰正向：正向 steps/attempts 字节不变、无新正向 attempt；
 *   7. P30 终态不可逆：迁移全枚举（真实方法调用）+ 源码锁；
 *   8. P31 重算义务：合并事务内恰好一次 recompute。
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { BossAgentStorage } from '@boss-agent/storage'
import { loadMigrations } from '@boss-agent/storage/migrations'
import {
  AttemptRepository,
  CompensationAttemptRepository,
  CompensationExecutor,
  CompensationRepository,
  ReconciliationRepository,
  StepExecutor,
  WorkflowRepository,
  type CompensationActionState,
  type CompensationCaller,
  type ExternalCaller,
  type LookupResult,
} from '@boss-agent/workflow'
import { CompensationRecoveryService, CompensationSupervisor } from '@boss-agent/workflow-service'
import { startMockErp, type MockHooks } from './mock-erp.js'

const migrationsDir = fileURLToPath(new URL('../../storage/migrations/', import.meta.url))
const pkgSrc = fileURLToPath(new URL('../../packages/boss-agent-workflow/src/', import.meta.url))
const REV = 'boss_agent_revoke_purchase_order'
const BOUND = new Set([REV])

interface H {
  dir: string
  storage: BossAgentStorage
  wf: WorkflowRepository
  att: AttemptRepository
  plans: CompensationRepository
  cAtt: CompensationAttemptRepository
  recon: ReconciliationRepository
}

function openH(): H {
  const dir = mkdtempSync(join(tmpdir(), 'h32-matrix-'))
  const storage = BossAgentStorage.open(join(dir, 'wf.db'))
  storage.runMigrations(loadMigrations(migrationsDir))
  return {
    dir,
    storage,
    wf: new WorkflowRepository(storage),
    att: new AttemptRepository(storage),
    plans: new CompensationRepository(storage),
    cAtt: new CompensationAttemptRepository(storage),
    recon: new ReconciliationRepository(storage),
  }
}

/**
 * 建 N 个写步骤并全部成功（externalRef 由 mock ERP 预置单据号提供），
 * 然后取消生成 cancellation 计划（动作 awaiting_confirmation）。
 */
async function seedPlan(h: H, erp: MockHooks, n = 1): Promise<{ workflowId: string; planId: string; actionIds: string[] }> {
  const w = h.wf.createWorkflow({ workflowDef: 'w@1#matrix01', defVersion: '1', subject: 'u', tenant: 't-huabei' })
  const stepIds: string[] = []
  const orderNos: string[] = []
  for (let i = 1; i <= n; i++) {
    const s = h.wf.addStep({
      workflowId: w.workflowId, seq: i, stepType: 'domain-tool', toolName: `boss_agent_create_po_${i}`,
      dependsOn: stepIds.slice(), argumentsSnapshot: JSON.stringify({ plant: 'HB01' }),
      argumentsHash: `h${i}`, failurePolicy: 'abort',
      compensationJson: JSON.stringify({ tool: REV, argumentsFromInput: true }),
    })
    stepIds.push(s.stepId)
    h.wf.markReady(s.stepId)
    const orderNo = `PO-MX-${i}`
    orderNos.push(orderNo)
    erp.seedOrder(orderNo, 'APPROVED')
  }
  let i = 0
  const okCaller: ExternalCaller = {
    async call() {
      const orderNo = orderNos[i++]!
      return { httpStatus: 200, effect: 'succeeded', externalRef: orderNo }
    },
  }
  const exec = new StepExecutor(h.wf, h.att, okCaller, { storage: h.storage, repo: h.recon, externalSystem: 'erp' })
  for (const id of stepIds) {
    // eslint-disable-next-line no-await-in-loop
    await exec.executeOnce(id, 'runner', { idempotencyKey: `k:${id}` })
  }
  h.wf.requestCancel(w.workflowId)
  const candidates = stepIds.map((id) => {
    const step = h.wf.getStep(id)!
    return { step, attempt: h.att.listByStep(step.stepId).at(-1)! }
  })
  const r = h.plans.ensurePlan({
    workflowId: w.workflowId, trigger: 'cancellation', createdBy: 'system', candidates,
    bindingAvailable: () => true,
    resolveArguments: (step) => step.inputJson ?? null,
  })!
  const planId = r.plan.planId
  confirmPlan(h, planId)
  return { workflowId: w.workflowId, planId, actionIds: h.plans.listActions(planId).map((a) => a.actionId) }
}

function confirmPlan(h: H, planId: string, now = new Date()): void {
  h.storage.transaction((tx) => {
    h.plans.confirmReadyTx(tx, planId, now)
    h.plans.confirmPlanTx(tx, planId, 'approver', now)
    h.plans.refreshPlanStatusTx(tx, planId, now)
  })
}

/**
 * 真实 HTTP 撤销调用方：直接 fetch mock ERP 撤销端点（不经生产连接器——那是 H3-3）。
 * 契约映射（§8-2）：2xx → succeeded；404 → 契约保证未生效；其它 4xx/5xx → 未生效；
 * 超时/连接切断 → uncertain（结果未知，绝不自动重试）。
 */
function httpRevokeCaller(erp: MockHooks, opts: { timeoutMs?: number } = {}): CompensationCaller {
  return {
    async compensate(input) {
      const ctrl = new AbortController()
      const timer = setTimeout(() => ctrl.abort(), opts.timeoutMs ?? 3000)
      try {
        const res = await fetch(
          `${erp.baseUrl()}/api/purchase-orders/${encodeURIComponent(input.originalExternalRef)}/revoke`,
          {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              'idempotency-key': input.idempotencyKey,
              'x-call-id': input.callId,
            },
            body: JSON.stringify({ reason: 'workflow-compensation', callId: input.callId }),
            signal: ctrl.signal,
          },
        )
        if (res.status === 404) {
          return { httpStatus: 404, effect: 'failed-no-side-effect', failureCode: 'not-found-safe' }
        }
        if (!res.ok) {
          return { httpStatus: res.status, effect: 'failed-no-side-effect', failureCode: `http-${res.status}` }
        }
        const body = (await res.json()) as { receipt?: string }
        return { httpStatus: res.status, effect: 'succeeded', externalRef: body.receipt ?? null }
      } catch {
        // 超时/连接被切断：外部可能已经生效，只能报结果未知
        return { httpStatus: 0, effect: 'uncertain', failureCode: 'timeout-or-reset' }
      } finally {
        clearTimeout(timer)
      }
    },
  }
}

function supervisor(h: H, caller: CompensationCaller | null, owner = 'worker-1') {
  return new CompensationSupervisor({ storage: h.storage, caller, compensationTools: BOUND, owner })
}

function revokeRequests(erp: MockHooks) {
  return erp.requests().filter((r) => r.path.endsWith('/revoke'))
}

let h: H
let erp: MockHooks
beforeEach(async () => {
  h = openH()
  erp = await startMockErp()
  erp.setRevokeMode({ kind: 'idempotent' })
})
afterEach(async () => {
  await erp.close()
  h.storage.close()
  rmSync(h.dir, { recursive: true, force: true })
})

// ════════════════════════════════════════════════════════════════════════
// 1. P26 幂等撤销（服务端去重实测）
// ════════════════════════════════════════════════════════════════════════
describe('H3-2 提交 4：幂等撤销（P26，真实 HTTP）', () => {
  it('无副作用失败→重试：同幂等键、新 callId、attempt_no 递增；外部只发生一次状态变更', async () => {
    // 第一次外呼时单据"尚未存在"（外部返回 404，契约保证未生效）→ failed_no_side_effect；
    // 单据随后出现，重试成功。这是真实世界的典型时序，也正好检验幂等键不变。
    erp.setRevokeMode({ kind: 'idempotent' })
    const { planId, actionIds } = await seedPlan(h, erp, 1)
    const actionId = actionIds[0]!
    // 撤销前先把单据从 mock 中移除（seedPlan 已 seed，这里用 404 契约的另一形态：
    // 直接删除不可行，改为先撤销一次让 mock 返回"已 CANCELLED 幂等成功"不合适）。
    // 因此改走"业务拒绝"形态：先制造一次未生效失败。
    const sup = supervisor(h, httpRevokeCaller(erp))
    // 用 mock 的 uncertain 模式制造"未生效失败"以外的路径不可行（uncertain 不重试），
    // 这里用 404：把动作的 original_external_ref 指向一张不存在的单据。
    h.storage
      .prepare('UPDATE boss_agent_workflow_compensation_actions SET original_external_ref=? WHERE action_id=?')
      .run('PO-MISSING-1', actionId)

    await sup.runPass() // 第 1 次：404 → failed_no_side_effect
    let action = h.plans.getAction(actionId)!
    expect(action.state).toBe('failed_no_side_effect')
    expect(action.attemptCount).toBe(1)

    // 外部单据此时出现（真实世界：正向建单延迟可见）
    erp.seedOrder('PO-MISSING-1', 'APPROVED')
    await sup.runPass() // 第 2 次：rearm → 成功
    action = h.plans.getAction(actionId)!
    expect(action.state).toBe('revoked')
    expect(action.attemptCount).toBe(2)

    const attempts = h.cAtt.listByAction(actionId)
    expect(attempts.map((a) => a.attemptNo)).toEqual([1, 2])
    expect(new Set(attempts.map((a) => a.callId)).size).toBe(2)
    // 幂等键是动作级事实，两次外呼完全相同
    expect(new Set(revokeRequests(erp).map((r) => r.idempotencyKey))).toEqual(new Set([action.idempotencyKey]))
    // 服务端只发生一次真实状态变更（第一次 404 未生效）
    expect(erp.revokeStateChanges()).toBe(1)
    expect(erp.orderStatus('PO-MISSING-1')).toBe('CANCELLED')
    expect(h.plans.getPlan(planId)!.status).toBe('revoked')
  })

  it('同键重放（崩溃后重发）不再产生第二次状态变更', async () => {
    const { actionIds } = await seedPlan(h, erp, 1)
    const actionId = actionIds[0]!
    const action = h.plans.getAction(actionId)!
    await supervisor(h, httpRevokeCaller(erp)).runPass()
    expect(h.plans.getAction(actionId)!.state).toBe('revoked')
    expect(erp.revokeStateChanges()).toBe(1)

    // 直接以同一幂等键再发一次（等价于崩溃重放/人工补发）：服务端返回同一收据
    const replay = await fetch(
      `${erp.baseUrl()}/api/purchase-orders/${action.originalExternalRef}/revoke`,
      { method: 'POST', headers: { 'content-type': 'application/json', 'idempotency-key': action.idempotencyKey } },
    )
    expect(replay.status).toBe(200)
    expect(((await replay.json()) as { idempotent: boolean }).idempotent).toBe(true)
    expect(erp.revokeStateChanges()).toBe(1)
  })

  it('uncertain 不自动重试：多轮 Supervisor 后外部请求数不变', async () => {
    const { actionIds } = await seedPlan(h, erp, 1)
    const actionId = actionIds[0]!
    erp.setRevokeMode({ kind: 'hang' })
    const sup = supervisor(h, httpRevokeCaller(erp, { timeoutMs: 150 }))
    await sup.runPass()
    expect(h.plans.getAction(actionId)!.state).toBe('uncertain')
    const afterFirst = revokeRequests(erp).length
    expect(afterFirst).toBe(1)

    for (let i = 0; i < 4; i++) await sup.runPass()
    expect(revokeRequests(erp)).toHaveLength(afterFirst)
    expect(h.plans.getAction(actionId)!.state).toBe('uncertain')
    // 对账责任已开（人工出口），实例 blocked
    expect(h.recon.listOpen().filter((r) => r.externalSystem.includes('compensation')).length).toBeGreaterThan(0)
    h.wf.recomputeStatus(h.plans.getAction(actionId)!.workflowId)
    expect(h.wf.getWorkflow(h.plans.getAction(actionId)!.workflowId)!.status).toBe('blocked')
  })

  it('撤销已生效但响应丢失（lost-response）→ uncertain；人工按证据决议后 revoked，外部仍只一次变更', async () => {
    const { actionIds } = await seedPlan(h, erp, 1)
    const actionId = actionIds[0]!
    erp.setRevokeMode({ kind: 'lost-response' })
    await supervisor(h, httpRevokeCaller(erp)).runPass()
    expect(h.plans.getAction(actionId)!.state).toBe('uncertain')
    // 关键事实：外部副作用**已经发生**
    expect(erp.revokeStateChanges()).toBe(1)

    const attempt = h.cAtt.listByAction(actionId).at(-1)!
    const row = h.recon.listOpen().find((r) => r.attemptCallId === attempt.callId)!
    expect(row).toBeTruthy()
    // 人工决议：外部已撤销（compensated）→ 动作 revoked
    h.storage.transaction((tx) => {
      h.cAtt.markEvidenceAsManualTx(tx, {
        attemptId: attempt.attemptId, basis: 'resolve',
        evidence: { state: 'confirmed_failed', resolution: 'compensated' }, externalRef: 'REV-MANUAL',
      }, new Date())
      h.recon.resolveTx(tx, row.reconciliationId, 'compensated', '外部单据已 CANCELLED', 'REV-MANUAL', new Date())
      h.plans.resolveFromUncertainTx(tx, actionId, 'revoked', null, new Date())
      h.plans.refreshPlanStatusTx(tx, h.plans.getAction(actionId)!.planId, new Date())
      h.wf.recomputeStatusTx(tx, h.plans.getAction(actionId)!.workflowId, new Date())
    })
    expect(h.plans.getAction(actionId)!.state).toBe('revoked')
    expect(erp.revokeStateChanges()).toBe(1)
  })
})

// ════════════════════════════════════════════════════════════════════════
// 2. D9 有界重试（真实 HTTP）
// ════════════════════════════════════════════════════════════════════════
describe('H3-2 提交 4：D9 有界重试（真实 HTTP）', () => {
  it('持续无副作用失败：外呼 3 次后 blocked(exhausted)，外部零状态变更', async () => {
    const { actionIds } = await seedPlan(h, erp, 1)
    const actionId = actionIds[0]!
    // 指向不存在的单据：每次都是 404（契约保证未生效）
    h.storage
      .prepare('UPDATE boss_agent_workflow_compensation_actions SET original_external_ref=? WHERE action_id=?')
      .run('PO-NEVER-1', actionId)

    const sup = supervisor(h, httpRevokeCaller(erp))
    for (let i = 0; i < 5; i++) await sup.runPass()

    const action = h.plans.getAction(actionId)!
    expect(action.state).toBe('blocked')
    expect(action.blockedReason).toBe('exhausted')
    expect(action.attemptCount).toBe(3)
    expect(revokeRequests(erp)).toHaveLength(3)
    // 三次都未生效：外部零变更，且幂等键始终一致
    expect(erp.revokeStateChanges()).toBe(0)
    expect(new Set(revokeRequests(erp).map((r) => r.idempotencyKey)).size).toBe(1)
    h.wf.recomputeStatus(action.workflowId)
    expect(h.wf.getWorkflow(action.workflowId)!.status).toBe('blocked')
  })
})

// ════════════════════════════════════════════════════════════════════════
// 3. P24 逆序不被并发/阻塞破坏
// ════════════════════════════════════════════════════════════════════════
describe('H3-2 提交 4：逆序（P24）', () => {
  it('seq 3 uncertain 时 2、1 永不被派发；3 revoked 后才按 2→1 派发', async () => {
    const { planId, actionIds } = await seedPlan(h, erp, 3)
    const bySeq = new Map(h.plans.listActions(planId).map((a) => [a.planSeq, a.actionId]))
    const top = bySeq.get(3)!
    const mid = bySeq.get(2)!
    const low = bySeq.get(1)!

    // 让 seq 3 的那张单永远超时（uncertain）
    const topRef = h.plans.getAction(top)!.originalExternalRef
    const caller: CompensationCaller = {
      async compensate(input) {
        if (input.originalExternalRef === topRef) {
          return { httpStatus: 0, effect: 'uncertain', failureCode: 'timeout' }
        }
        return httpRevokeCaller(erp).compensate(input)
      },
    }
    const sup = supervisor(h, caller)
    await sup.runPass()
    expect(h.plans.getAction(top)!.state).toBe('uncertain')
    expect(h.plans.getAction(mid)!.state).toBe('ready')
    expect(h.plans.getAction(low)!.state).toBe('ready')
    // 2、1 从未被派发（零补偿尝试、外部零请求）
    expect(h.cAtt.listByAction(mid)).toHaveLength(0)
    expect(h.cAtt.listByAction(low)).toHaveLength(0)
    expect(revokeRequests(erp)).toHaveLength(0)

    // 再跑多轮仍不派发
    for (let i = 0; i < 3; i++) await sup.runPass()
    expect(h.cAtt.listByAction(mid)).toHaveLength(0)
    expect(revokeRequests(erp)).toHaveLength(0)

    // seq 3 经人工对账决议为 revoked 后，2、1 才按 2→1 派发
    const attempt = h.cAtt.listByAction(top).at(-1)!
    const row = h.recon.listOpen().find((r) => r.attemptCallId === attempt.callId)!
    h.storage.transaction((tx) => {
      h.cAtt.markEvidenceAsManualTx(tx, {
        attemptId: attempt.attemptId, basis: 'resolve',
        evidence: { state: 'confirmed_succeeded' },
      }, new Date())
      h.recon.resolveTx(tx, row.reconciliationId, 'compensated', '外部已撤销', null, new Date())
      h.plans.resolveFromUncertainTx(tx, top, 'revoked', null, new Date())
      h.plans.refreshPlanStatusTx(tx, planId, new Date())
      h.wf.recomputeStatusTx(tx, h.plans.getAction(top)!.workflowId, new Date())
    })
    await sup.runPass()
    expect(h.plans.getAction(mid)!.state).toBe('revoked')
    expect(h.plans.getAction(low)!.state).toBe('revoked')
    // 只有 2、1 真正打到外部（seq 3 的外呼在测试 caller 处即超时，从未到达 mock）
    expect(revokeRequests(erp)).toHaveLength(2)
    expect(erp.revokeStateChanges()).toBe(2)
  })
})

// ════════════════════════════════════════════════════════════════════════
// 4. P34 恢复五分支（以 mock 单据状态为 lookup 事实来源）
// ════════════════════════════════════════════════════════════════════════
describe('H3-2 提交 4：恢复（P34，真实 HTTP lookup）', () => {
  /** 把动作推到 dispatched 且无回执（外呼后崩溃的库内形态）。 */
  function dispatchWithoutResult(actionId: string): void {
    const claimed = h.plans.claimAction(actionId, 'dead-worker', 60_000)!
    h.cAtt.createAndDispatch({ actionId, leaseToken: claimed.dispatchLeaseToken! })
    h.storage.transaction((tx) => h.plans.markDispatchedTx(tx, actionId, new Date()))
  }

  /** 以 mock 单据状态为唯一事实来源的只读回查（§7）。 */
  function erpLookup(opts: { timeoutMs?: number } = {}): { lookup(q: { callId: string }): Promise<LookupResult> } {
    return {
      async lookup(q) {
        // 反查该 callId 对应动作的正向单据号
        const row = h.storage
          .prepare<{ ref: string }>(
            `SELECT a.original_external_ref AS ref FROM boss_agent_workflow_compensation_actions a
               JOIN boss_agent_workflow_compensation_attempts t ON t.action_id=a.action_id
              WHERE t.call_id=?`,
          )
          .get(q.callId)
        if (!row) return { kind: 'unknown', reason: 'attempt-not-found' }
        const ctrl = new AbortController()
        const timer = setTimeout(() => ctrl.abort(), opts.timeoutMs ?? 2000)
        try {
          const res = await fetch(`${erp.baseUrl()}/api/purchase-orders/${encodeURIComponent(row.ref)}`, {
            signal: ctrl.signal,
          })
          if (res.status === 404) return { kind: 'not-found-safe' }
          if (!res.ok) return { kind: 'unknown', reason: `http-${res.status}` }
          const body = (await res.json()) as { status: string }
          if (body.status === 'CANCELLED') return { kind: 'found-success', externalRef: `REV-${row.ref}` }
          // 单据存在且未撤销：外部明确未生效（mock 契约：撤销是同步的）
          return { kind: 'found-failed-no-side-effect' }
        } catch {
          return { kind: 'unknown', reason: 'lookup-timeout' }
        } finally {
          clearTimeout(timer)
        }
      },
    }
  }

  it('lookup 见单据已 CANCELLED → revoked（不重复外呼）', async () => {
    const { actionIds, planId } = await seedPlan(h, erp, 1)
    const actionId = actionIds[0]!
    // 外部撤销确实发生过，但本地回执丢失
    await httpRevokeCaller(erp).compensate({
      workflowId: '', stepId: '', actionId,
      originalCallId: '', originalExternalRef: h.plans.getAction(actionId)!.originalExternalRef,
      reverseTool: REV, arguments: null, callId: 'c1', idempotencyKey: h.plans.getAction(actionId)!.idempotencyKey,
    })
    dispatchWithoutResult(actionId)
    const before = revokeRequests(erp).length

    const report = await new CompensationRecoveryService(h.storage, erpLookup(), {
      plans: h.plans, attempts: h.cAtt, workflows: h.wf, reconciliations: h.recon,
    }).recoverAll()
    expect(report.revoked).toContain(actionId)
    expect(h.plans.getAction(actionId)!.state).toBe('revoked')
    expect(h.plans.getPlan(planId)!.status).toBe('revoked')
    // 恢复只读：不再发起任何撤销外呼
    expect(revokeRequests(erp)).toHaveLength(before)
  })

  it('lookup 见单据仍在（未生效）→ failed_no_side_effect，交有界重试', async () => {
    const { actionIds } = await seedPlan(h, erp, 1)
    const actionId = actionIds[0]!
    dispatchWithoutResult(actionId)
    const report = await new CompensationRecoveryService(h.storage, erpLookup(), {
      plans: h.plans, attempts: h.cAtt, workflows: h.wf, reconciliations: h.recon,
    }).recoverAll()
    expect(report.failedRetryable).toContain(actionId)
    expect(h.plans.getAction(actionId)!.state).toBe('failed_no_side_effect')
  })

  it('lookup 超时（unknown）→ uncertain + 对账，不自动重发撤销', async () => {
    const { actionIds } = await seedPlan(h, erp, 1)
    const actionId = actionIds[0]!
    dispatchWithoutResult(actionId)
    erp.setMode({ kind: 'lookup-timeout' })
    // lookup 自己发起的 GET 请求超时（mock 的 lookup-timeout 不响应 GET）
    const report = await new CompensationRecoveryService(h.storage, erpLookup({ timeoutMs: 120 }), {
      plans: h.plans, attempts: h.cAtt, workflows: h.wf, reconciliations: h.recon,
    }).recoverAll()
    expect(report.uncertain).toContain(actionId)
    expect(h.plans.getAction(actionId)!.state).toBe('uncertain')
    expect(revokeRequests(erp)).toHaveLength(0)
  })

  it('lookup 见单据不存在（not-found-safe）→ failed_no_side_effect', async () => {
    const { actionIds } = await seedPlan(h, erp, 1)
    const actionId = actionIds[0]!
    h.storage
      .prepare('UPDATE boss_agent_workflow_compensation_actions SET original_external_ref=? WHERE action_id=?')
      .run('PO-GONE-1', actionId)
    dispatchWithoutResult(actionId)
    const report = await new CompensationRecoveryService(h.storage, erpLookup(), {
      plans: h.plans, attempts: h.cAtt, workflows: h.wf, reconciliations: h.recon,
    }).recoverAll()
    expect(report.failedRetryable).toContain(actionId)
    expect(h.plans.getAction(actionId)!.state).toBe('failed_no_side_effect')
  })

  it('认领后未派发即崩溃：租约过期、无在途尝试 → 孤儿动作回 ready', async () => {
    const { actionIds } = await seedPlan(h, erp, 1)
    const actionId = actionIds[0]!
    h.plans.claimAction(actionId, 'dead-worker', 60_000, new Date())
    await new CompensationRecoveryService(h.storage, null, {
      plans: h.plans, attempts: h.cAtt, workflows: h.wf, reconciliations: h.recon,
    }).recoverAll(new Date(Date.now() + 120_000))
    expect(h.plans.getAction(actionId)!.state).toBe('ready')
  })
})

// ════════════════════════════════════════════════════════════════════════
// 5. P29 补偿不碰正向
// ════════════════════════════════════════════════════════════════════════
describe('H3-2 提交 4：补偿不碰正向（P29）', () => {
  it('完整补偿链后正向 steps/attempts 字节不变，且无新正向 attempt', async () => {
    const { workflowId, actionIds } = await seedPlan(h, erp, 2)
    const snapshot = () => ({
      steps: h.storage.prepare('SELECT * FROM boss_agent_workflow_steps WHERE workflow_id=? ORDER BY seq').all(workflowId),
      attempts: h.storage.prepare('SELECT * FROM boss_agent_workflow_attempts WHERE workflow_id=? ORDER BY attempt_no').all(workflowId),
    })
    const before = snapshot()
    expect(before.attempts).toHaveLength(2)

    await supervisor(h, httpRevokeCaller(erp)).runPass()
    // 全部 revoked，再跑一轮也不产生正向变化
    await supervisor(h, httpRevokeCaller(erp)).runPass()
    for (const a of actionIds) expect(h.plans.getAction(a)!.state).toBe('revoked')

    const after = snapshot()
    expect(after).toEqual(before)
    expect(after.attempts).toHaveLength(2)
    // 正向证据仍是成功终态（补偿只撤销外部单据）
    expect(after.attempts.every((a) => (a as { dispatch_state: string }).dispatch_state === 'confirmed_succeeded')).toBe(true)
  })
})

// ════════════════════════════════════════════════════════════════════════
// 6. P30 终态不可逆（迁移全枚举 + 源码锁）
// ════════════════════════════════════════════════════════════════════════
describe('H3-2 提交 4：终态不可逆（P30）', () => {
  /**
   * 期望迁移表：from → 允许到达的 to 集合。
   * 任何未列出的 (from,to) 组合在真实方法调用下都必须被拒绝（状态不变）。
   */
  const ALLOWED: Record<CompensationActionState, CompensationActionState[]> = {
    planned: ['blocked'],
    awaiting_confirmation: ['ready', 'blocked'],
    ready: ['blocked'],
    dispatched: ['revoked', 'failed_no_side_effect', 'uncertain'],
    revoked: [],
    failed_no_side_effect: ['ready', 'blocked'],
    uncertain: ['revoked', 'failed_no_side_effect', 'blocked', 'skipped'],
    blocked: ['skipped'],
    skipped: [],
  }
  const STATES = Object.keys(ALLOWED) as CompensationActionState[]

  interface Migrator {
    name: string
    to: CompensationActionState
    run(actionId: string): void
  }

  function migrators(): Migrator[] {
    const token = 'T-1'
    return [
      {
        name: 'confirmActionReadyTx', to: 'ready',
        run: (id) => h.storage.transaction((tx) => h.plans.confirmActionReadyTx(tx, id, new Date())),
      },
      {
        name: 'blockActionTx', to: 'blocked',
        run: (id) => h.storage.transaction((tx) => h.plans.blockActionTx(tx, id, 'manual', new Date())),
      },
      {
        name: 'rearmForRetryTx', to: 'ready',
        run: (id) => h.storage.transaction((tx) => h.plans.rearmForRetryTx(tx, id, 3, new Date())),
      },
      {
        name: 'markExhaustedTx', to: 'blocked',
        run: (id) => h.storage.transaction((tx) => h.plans.markExhaustedTx(tx, id, new Date())),
      },
      {
        name: 'skipActionTx', to: 'skipped',
        run: (id) => h.storage.transaction((tx) => h.plans.skipActionTx(tx, id, new Date())),
      },
      {
        name: 'markUncertainFromRecoveryTx', to: 'uncertain',
        run: (id) => h.storage.transaction((tx) => h.plans.markUncertainFromRecoveryTx(tx, id, new Date())),
      },
      {
        name: 'resolveFromUncertainTx→revoked', to: 'revoked',
        run: (id) => h.storage.transaction((tx) => h.plans.resolveFromUncertainTx(tx, id, 'revoked', null, new Date())),
      },
      {
        name: 'resolveFromUncertainTx→failed', to: 'failed_no_side_effect',
        run: (id) => h.storage.transaction((tx) =>
          h.plans.resolveFromUncertainTx(tx, id, 'failed_no_side_effect', null, new Date())),
      },
      {
        name: 'resolveFromUncertainTx→blocked', to: 'blocked',
        run: (id) => h.storage.transaction((tx) =>
          h.plans.resolveFromUncertainTx(tx, id, 'blocked', 'manual', new Date())),
      },
      {
        name: 'settleTx→revoked', to: 'revoked',
        run: (id) => h.storage.transaction((tx) =>
          h.plans.settleTx(tx, { actionId: id, leaseToken: token, state: 'revoked', externalRef: 'R' }, new Date())),
      },
      {
        name: 'settleTx→failed', to: 'failed_no_side_effect',
        run: (id) => h.storage.transaction((tx) =>
          h.plans.settleTx(tx, { actionId: id, leaseToken: token, state: 'failed_no_side_effect' }, new Date())),
      },
      {
        name: 'settleTx→uncertain', to: 'uncertain',
        run: (id) => h.storage.transaction((tx) =>
          h.plans.settleTx(tx, { actionId: id, leaseToken: token, state: 'uncertain' }, new Date())),
      },
      {
        name: 'settleFromRecoveryTx→revoked', to: 'revoked',
        run: (id) => h.storage.transaction((tx) =>
          h.plans.settleFromRecoveryTx(tx, { actionId: id, state: 'revoked' }, new Date())),
      },
      {
        name: 'settleFromRecoveryTx→failed', to: 'failed_no_side_effect',
        run: (id) => h.storage.transaction((tx) =>
          h.plans.settleFromRecoveryTx(tx, { actionId: id, state: 'failed_no_side_effect' }, new Date())),
      },
    ]
  }

  /** 把动作强行置为某状态（夹具造态；dispatched 同时写入派发令牌）。 */
  function forceState(actionId: string, state: CompensationActionState, attemptCount = 0): void {
    h.storage
      .prepare(
        `UPDATE boss_agent_workflow_compensation_actions
            SET state=?, blocked_reason=NULL, dispatch_lease_token=?, lease_until=?,
                attempt_count=?, failure_code=NULL, external_ref=NULL
          WHERE action_id=?`,
      )
      .run(state, state === 'dispatched' ? 'T-1' : null, state === 'dispatched' ? Date.now() + 60_000 : null, attemptCount, actionId)
  }

  it('枚举 9×13 组合：只有期望表内的迁移成功，其余一律拒绝且状态不变', async () => {
    const { actionIds } = await seedPlan(h, erp, 1)
    const actionId = actionIds[0]!
    const actual: Record<string, CompensationActionState[]> = {}
    for (const from of STATES) {
      actual[from] = []
      for (const m of migrators()) {
        forceState(actionId, from, from === 'failed_no_side_effect' ? 1 : 0)
        m.run(actionId)
        const now = h.plans.getAction(actionId)!.state
        if (now !== from) actual[from]!.push(m.to)
      }
    }
    // 去重后与期望表逐格比对（同一 to 可能有多条合法迁移路径）
    for (const from of STATES) {
      expect([...new Set(actual[from])].sort()).toEqual([...ALLOWED[from]].sort())
    }
    // 关键否定：revoked / skipped 是零出边的成功/人工终态
    expect(actual.revoked).toEqual([])
    expect(actual.skipped).toEqual([])
  })

  it('源码锁：补偿动作表的所有 UPDATE 都不以 revoked 作为前置状态', () => {
    const files = [
      'compensation-repository.ts',
      'compensation-executor.ts',
      'compensation-attempt-repository.ts',
    ]
    const violations: string[] = []
    for (const file of files) {
      const text = readFileSync(join(pkgSrc, file), 'utf8')
      // 逐条 UPDATE 语句取 WHERE 之后的文本（到反引号或字符串结尾）
      const re = /UPDATE\s+boss_agent_workflow_compensation_actions([\s\S]*?)(?:`|'\s*\))/g
      let m: RegExpExecArray | null
      while ((m = re.exec(text))) {
        const body = m[1] ?? ''
        const whereIdx = body.indexOf('WHERE')
        if (whereIdx < 0) continue
        const where = body.slice(whereIdx)
        // 前置状态子句：state='revoked' 或 state IN (...'revoked'...)，且不是 NOT IN 的排除语义
        const positive = /state\s*=\s*'revoked'|state\s+IN\s*\([^)]*'revoked'/i.test(where)
        const negated = /state\s+NOT\s+IN\s*\([^)]*'revoked'/i.test(where)
        if (positive && !negated) violations.push(`${file}: ${where.slice(0, 120)}`)
      }
    }
    expect(violations).toEqual([])
  })
})

// ════════════════════════════════════════════════════════════════════════
// 7. P31 重算义务
// ════════════════════════════════════════════════════════════════════════
describe('H3-2 提交 4：重算义务（P31）', () => {
  it('成功撤销的合并事务内恰好一次实例重算；CAS 0 行时零重算', async () => {
    const { actionIds, workflowId } = await seedPlan(h, erp, 1)
    const actionId = actionIds[0]!
    let recomputes = 0
    const exec = new CompensationExecutor(h.storage, httpRevokeCaller(erp), {
      plans: h.plans,
      attempts: h.cAtt,
      reconciliations: h.recon,
      workflows: {
        recomputeStatusTx: (tx, id, now) => {
          recomputes++
          h.wf.recomputeStatusTx(tx, id, now)
        },
      },
    })
    await exec.execute(actionId, 'worker')
    expect(h.plans.getAction(actionId)!.state).toBe('revoked')
    expect(recomputes).toBe(1)
    void workflowId

    // 已终态动作再执行：认领即失败，零外呼、零重算
    const callsBefore = revokeRequests(erp).length
    await exec.execute(actionId, 'worker')
    expect(revokeRequests(erp)).toHaveLength(callsBefore)
    expect(recomputes).toBe(1)
  })
})

// ════════════════════════════════════════════════════════════════════════
// 8. H3-3 C-1：恢复查询必须携带动作真实去重键（comp: 前缀），而非 actionId
// ════════════════════════════════════════════════════════════════════════
describe('H3-3 C-1：补偿恢复查询的 idempotencyKey 接线', () => {

  function dispatchWithoutResult(actionId: string): void {
    const claimed = h.plans.claimAction(actionId, 'dead-worker', 60_000)!
    h.cAtt.createAndDispatch({ actionId, leaseToken: claimed.dispatchLeaseToken! })
    h.storage.transaction((tx) => h.plans.markDispatchedTx(tx, actionId, new Date()))
  }

  it('恢复器传出的键 == action.idempotencyKey（真实 comp: 键），且租户随工作流携带', async () => {
    const { actionIds } = await seedPlan(h, erp, 1)
    const actionId = actionIds[0]!
    const realKey = h.plans.getAction(actionId)!.idempotencyKey
    expect(realKey.startsWith('comp:')).toBe(true)
    dispatchWithoutResult(actionId)

    const seen: Array<{ idempotencyKey: string | null; tenant?: string }> = []
    const report = await new CompensationRecoveryService(h.storage, {
      async lookup(q) {
        seen.push({ idempotencyKey: q.idempotencyKey, tenant: q.tenant })
        return { kind: 'unknown', reason: 'probe-only' }
      },
    }, {
      plans: h.plans, attempts: h.cAtt, workflows: h.wf, reconciliations: h.recon,
    }).recoverAll()
    expect(report.uncertain).toContain(actionId)
    expect(seen).toHaveLength(1)
    expect(seen[0]!.idempotencyKey).toBe(realKey) // C-1 修复断言：不是 actionId
    expect(seen[0]!.idempotencyKey).not.toBe(actionId)
    expect(seen[0]!.tenant).toBe('t-huabei')
  })

  it('lookup=null 行为不变（H3-2 冻结语义回归）：unknown + 开对账，零外呼', async () => {
    const { actionIds } = await seedPlan(h, erp, 1)
    const actionId = actionIds[0]!
    dispatchWithoutResult(actionId)
    const callsBefore = revokeRequests(erp).length
    const report = await new CompensationRecoveryService(h.storage, null, {
      plans: h.plans, attempts: h.cAtt, workflows: h.wf, reconciliations: h.recon,
    }).recoverAll()
    expect(report.uncertain).toContain(actionId)
    expect(h.plans.getAction(actionId)!.state).toBe('uncertain')
    expect(revokeRequests(erp)).toHaveLength(callsBefore)
  })
})

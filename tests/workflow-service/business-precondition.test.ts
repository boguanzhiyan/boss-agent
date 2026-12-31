/**
 * D-4 验收：业务前提校验器端口（BusinessPreconditionValidator）语义。
 *
 * 五场景（设计 §3 + 2026-10-24 裁决修订：缺登记/不可用/不确定一律拒派发）：
 *  ① 前提成立 → 放行派发（端到端 succeeded）；
 *  ② 前提消失 → D7 同语义拦截（blocked + APPROVAL_EXECUTION_DENIED + 零外呼零 attempt）；
 *  ③ 校验器异常 → fail-closed 拦截（business-precondition-unavailable）；
 *  ④ 未登记写工具 → 拦截（business-precondition-unregistered）；门控读流程不受影响；
 *  ⑤ 反向探针：恒 ok 校验器下 ② 场景放行（证明拦截断言非空转）。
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
  BUILTIN_PRESETS,
  ExecutionEntry,
  PresetRegistry,
  WorkflowService,
  reconcileApprovals,
  WorkflowAuditRepository,
  type BusinessPreconditionValidator,
} from '@boss-agent/workflow-service'

const migrationsDir = fileURLToPath(new URL('../../storage/migrations/', import.meta.url))

const WRITE_GATED_DEF = {
  defName: 'write-gated-demo',
  defVersion: '1',
  description: 'D-4 测试定义：准备 → 审批门 → 写步骤',
  outputStepSeq: 3,
  steps: [
    { seq: 1, stepType: 'domain-tool', toolName: 'mock.read-a', arguments: {}, failurePolicy: 'abort', description: '准备' },
    { seq: 2, stepType: 'approval-gate', dependsOnSeq: [1], failurePolicy: 'abort', description: '人工审批' },
    {
      seq: 3, stepType: 'domain-tool', toolName: 'boss_agent_create_purchase_order', dependsOnSeq: [2],
      arguments: { plant: '${input.plant}', materialCode: 'M-3003', quantity: '${input.qty}' },
      failurePolicy: 'abort', description: '创建采购单（写操作）',
    },
  ],
} as const

const RECORD_GATED_DEF = {
  defName: 'record-gated-demo',
  defVersion: '1',
  description: 'D-4 测试定义：门控读流程（无写步骤）',
  outputStepSeq: 3,
  steps: [
    { seq: 1, stepType: 'domain-tool', toolName: 'mock.read-a', arguments: {}, failurePolicy: 'abort', description: '读' },
    { seq: 2, stepType: 'approval-gate', dependsOnSeq: [1], failurePolicy: 'abort', description: '人工确认' },
    { seq: 3, stepType: 'domain-tool', toolName: 'mock.read-b', dependsOnSeq: [2], arguments: {}, failurePolicy: 'abort', description: '后续只读' },
  ],
} as const

const applicant: CallerContext = {
  subject: 'op-user', tenant: 't1', dataScopes: [],
  permissions: ['workflow:start', 'workflow:read', 'workflow:approve'],
  source: 'development-config',
}
const approver: CallerContext = {
  subject: 'boss-1', tenant: 't1', dataScopes: [],
  permissions: ['workflow:read', 'workflow:approve'],
  source: 'development-config',
}
const systemCaller: CallerContext = {
  subject: 'system-worker', tenant: 't1', dataScopes: [], permissions: [],
  source: 'development-config',
}

function openHarness() {
  const dir = mkdtempSync(join(tmpdir(), 'biz-pre-'))
  const storage = BossAgentStorage.open(join(dir, 'wf.db'))
  storage.runMigrations(loadMigrations(migrationsDir))
  const allTools = new Set([
    ...BUILTIN_PRESETS.flatMap((p) => p.steps.map((s) => s.toolName)),
    'mock.read-a', 'mock.read-b', 'boss_agent_create_purchase_order',
  ])
  const service = new WorkflowService({
    storage,
    referenceableTools: allTools,
    presets: new PresetRegistry([...BUILTIN_PRESETS, WRITE_GATED_DEF as never, RECORD_GATED_DEF as never]),
  })
  const close = () => {
    storage.close()
    rmSync(dir, { recursive: true, force: true })
  }
  return { dir, storage, service, close }
}

/** 外呼计数 stub + 可选业务校验登记表的 ExecutionEntry。 */
function entry(storage: BossAgentStorage, validators?: ReadonlyMap<string, BusinessPreconditionValidator>) {
  const calls: Array<{ stepId: string }> = []
  const e = new ExecutionEntry({
    storage,
    externalCaller: {
      async call(input: { stepId: string }) {
        calls.push({ stepId: input.stepId })
        return { httpStatus: 200, effect: 'succeeded' as const, externalRef: 'PO-1' }
      },
    },
    authorizer: { authorize: async () => ({ allowed: true }) },
    ...(validators === undefined ? {} : { businessPreconditions: validators }),
  })
  return { entry: e, calls }
}

const okValidator: BusinessPreconditionValidator = { validate: async () => ({ ok: true }) }

/** 建单 → gate waiting → 批准（返回可推进状态；写步骤待下一 tick 经 D7+D4 判定）。 */
async function toApproved(
  h: ReturnType<typeof openHarness>,
  defName = 'write-gated-demo',
  args: Record<string, unknown> = { plant: 'HB03', qty: 50 },
) {
  const created = h.service.create({ defName, arguments: args }, applicant)
  h.service.start(created.intentId, applicant)
  const wfId = h.service.repositories.intents.get(created.intentId)!.engineWorkflowId!
  const probe = entry(h.storage, new Map([['boss_agent_create_purchase_order', okValidator]]))
  let gate: { stepId: string; seq: number; status: string } | undefined
  for (let i = 0; i < 6; i++) {
    await probe.entry.advanceFor(created.intentId, systemCaller).catch(() => {})
    const steps = h.service.repositories.engineWorkflows.listSteps(wfId)
    gate = steps.find((s) => s.stepType === 'approval-gate')
    if (gate?.status === 'waiting') break
  }
  reconcileApprovals(h.storage, new WorkflowAuditRepository(h.storage))
  expect(gate?.status).toBe('waiting')
  h.service.approvals.decide(created.intentId, gate!.seq, approver, { decision: 'approved', reason: 'ok' })
  return { intentId: created.intentId, wfId }
}

const rows = (h: ReturnType<typeof openHarness>, sql: string, ...p: unknown[]) =>
  h.storage.prepare(sql).all(...p) as Array<Record<string, unknown>>

describe('D-4：业务前提校验器（BusinessPreconditionValidator）', () => {
  let h: ReturnType<typeof openHarness>
  beforeEach(() => { h = openHarness() })
  afterEach(() => { h.close() })

  it('① 前提成立（validator ok）→ 放行派发，实例 succeeded', async () => {
    const { intentId, wfId } = await toApproved(h)
    const probe = entry(h.storage, new Map([['boss_agent_create_purchase_order', okValidator]]))
    await probe.entry.advanceFor(intentId, systemCaller)
    expect(h.service.repositories.engineWorkflows.getWorkflow(wfId)!.status).toBe('succeeded')
    // 写步骤真实派发（一次外呼）
    const writeStep = h.service.repositories.engineWorkflows.listSteps(wfId)
      .find((s) => s.toolName === 'boss_agent_create_purchase_order')!
    expect(probe.calls.map((c) => c.stepId)).toContain(writeStep.stepId)
  })

  it('② 前提消失（validator ok:false）→ 拦截：blocked + DENIED 审计 + 零外呼零 attempt', async () => {
    const { intentId, wfId } = await toApproved(h)
    const blocking: BusinessPreconditionValidator = {
      validate: async () => ({ ok: false as const, code: 'business-precondition-failed', detail: '缺口已补齐：可用 0 + 在途 60 ≥ 申请 50' }),
    }
    const probe = entry(h.storage, new Map([['boss_agent_create_purchase_order', blocking]]))
    const attemptsBefore = rows(h, 'SELECT COUNT(*) AS c FROM boss_agent_workflow_attempts')[0]!.c
    await probe.entry.advanceFor(intentId, systemCaller)
    const writeStep = h.service.repositories.engineWorkflows.listSteps(wfId)
      .find((s) => s.toolName === 'boss_agent_create_purchase_order')!
    expect(writeStep.status).toBe('blocked_uncertain')
    expect(writeStep.waitReason).toBe('await_human_input')
    expect(h.service.repositories.engineWorkflows.getWorkflow(wfId)!.status).toBe('blocked')
    // 零外呼、零 attempt（未派发）
    expect(probe.calls.map((c) => c.stepId)).not.toContain(writeStep.stepId)
    expect(rows(h, 'SELECT COUNT(*) AS c FROM boss_agent_workflow_attempts')[0]!.c).toBe(attemptsBefore)
    const denied = rows(h, "SELECT * FROM boss_agent_workflow_audit_events WHERE kind='APPROVAL_EXECUTION_DENIED'")
    expect(denied.length).toBeGreaterThanOrEqual(1)
    expect(String(denied[0]!.message)).toContain('business-precondition-failed')
  })

  it('③ 校验器异常 → fail-closed 拦截（business-precondition-unavailable，不静默放行）', async () => {
    const { intentId, wfId } = await toApproved(h)
    const broken: BusinessPreconditionValidator = {
      validate: async () => { throw new Error('mock ERP unreachable') },
    }
    const probe = entry(h.storage, new Map([['boss_agent_create_purchase_order', broken]]))
    await probe.entry.advanceFor(intentId, systemCaller)
    const writeStep = h.service.repositories.engineWorkflows.listSteps(wfId)
      .find((s) => s.toolName === 'boss_agent_create_purchase_order')!
    expect(writeStep.status).toBe('blocked_uncertain')
    expect(probe.calls.map((c) => c.stepId)).not.toContain(writeStep.stepId)
    const denied = rows(h, "SELECT * FROM boss_agent_workflow_audit_events WHERE kind='APPROVAL_EXECUTION_DENIED'")
    expect(String(denied[0]!.message)).toContain('business-precondition-unavailable')
  })

  it('④ 未登记写工具 → 拦截（business-precondition-unregistered）；门控读流程（无写步骤）不受影响', async () => {
    // 写流程：空登记表 → 拒派发
    const { intentId, wfId } = await toApproved(h)
    const probe = entry(h.storage) // 缺省空表
    await probe.entry.advanceFor(intentId, systemCaller)
    const writeStep = h.service.repositories.engineWorkflows.listSteps(wfId)
      .find((s) => s.toolName === 'boss_agent_create_purchase_order')!
    expect(writeStep.status).toBe('blocked_uncertain')
    expect(probe.calls.map((c) => c.stepId)).not.toContain(writeStep.stepId)
    const denied = rows(h, "SELECT * FROM boss_agent_workflow_audit_events WHERE kind='APPROVAL_EXECUTION_DENIED'")
    expect(String(denied[0]!.message)).toContain('business-precondition-unregistered')

    // 读流程（无写步骤）：零登记照常走通
    const r = await toApproved(h, 'record-gated-demo', {})
    const probe2 = entry(h.storage)
    await probe2.entry.advanceFor(r.intentId, systemCaller)
    expect(h.service.repositories.engineWorkflows.getWorkflow(r.wfId)!.status).toBe('succeeded')
  })

  it('⑤ 反向探针：② 的拦截断言在恒 ok 校验器下必然转红（证明非空转）', async () => {
    const { intentId, wfId } = await toApproved(h)
    // 探针：把 ② 的 blocking 校验器换成恒 ok ——若 ② 的断言是空转，此处同样 blocked；
    // 实际应放行 succeeded，证明 ② 的拦截确实由校验器判定驱动
    const probe = entry(h.storage, new Map([['boss_agent_create_purchase_order', okValidator]]))
    await probe.entry.advanceFor(intentId, systemCaller)
    expect(h.service.repositories.engineWorkflows.getWorkflow(wfId)!.status).toBe('succeeded')
  })
})

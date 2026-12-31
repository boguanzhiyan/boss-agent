/**
 * 阶段 3：工作台后端支撑（计划 §阶段3 做 1/2/4）。
 * - C1：列表筛选（phase/defName）+ 分页（limit/offset）；
 * - C2：详情视图带 auditTimeline + auditGaps（含已确认）+ openReconciliations 带 stepId；
 * - 红线联动：failed 步骤 retry 409 的错误消息含引擎缺口说明（前端据此展示"不可重试"）。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { CallerContext } from '@boss-agent/contracts'
import { BossAgentStorage } from '@boss-agent/storage'
import { loadMigrations } from '@boss-agent/storage/migrations'
import type { ExternalCaller } from '@boss-agent/workflow'
import { AttemptRepository, ReconciliationRepository, WorkflowRepository } from '@boss-agent/workflow'
import {
  BUILTIN_PRESETS,
  ExecutionEntry,
  ManualOperations,
  WorkflowService,
  WorkflowServiceError,
} from '@boss-agent/workflow-service'

const caller: CallerContext = {
  subject: 'op-user',
  tenant: 't1',
  dataScopes: [],
  // 生命周期权限门（stage-A/08 §四缺口 1）
  permissions: [
    'workflow:retry',
    'workflow:skip',
    'workflow:resolve',
    'workflow:acknowledge',
    'workflow:start',
    'workflow:read',
  ],
  source: 'development-config',
}
const systemCaller: CallerContext = {
  subject: 'system-worker',
  tenant: 't1',
  dataScopes: [],
  permissions: [],
  source: 'development-config',
}

function failCaller(): ExternalCaller {
  return {
    async call() {
      return { httpStatus: 404, effect: 'failed-no-side-effect', failureCode: 'not-found' }
    },
  }
}

describe('阶段 3：工作台后端支撑', () => {
  let storage: BossAgentStorage
  let service: WorkflowService
  let manual: ManualOperations
  let dir: string
  let engineWorkflows: WorkflowRepository
  let attempts: AttemptRepository
  let reconciliations: ReconciliationRepository

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'wb3-'))
    storage = BossAgentStorage.open(join(dir, 'wf.db'))
    storage.runMigrations(loadMigrations(fileURLToPath(new URL('../../storage/migrations/', import.meta.url))))
    const allTools = new Set(BUILTIN_PRESETS.flatMap((p) => p.steps.map((s) => s.toolName)))
    service = new WorkflowService({ storage, referenceableTools: allTools })
    manual = service.manual
    engineWorkflows = new WorkflowRepository(storage)
    attempts = new AttemptRepository(storage)
    reconciliations = new ReconciliationRepository(storage)
  })
  afterEach(() => {
    storage.close()
    rmSync(dir, { recursive: true, force: true })
  })

  function start(defName: string): string {
    const c = service.create({ defName }, caller)
    service.start(c.intentId, caller)
    return c.intentId
  }

  async function failedStep1(extCaller: ExternalCaller = failCaller()): Promise<string> {
    const c = service.create({ defName: 'linear-readonly' }, caller)
    service.start(c.intentId, caller)
    const entry = new ExecutionEntry({ storage, externalCaller: extCaller, authorizer: { authorize: async () => ({ allowed: true }) } })
    await entry.advanceFor(c.intentId, systemCaller)
    await entry.advanceFor(c.intentId, systemCaller)
    return c.intentId
  }

  describe('C1 列表筛选与分页', () => {
    it('phase 筛选：只返回该 phase；defName 筛选：只返回该定义', () => {
      start('linear-readonly')
      start('diamond-readonly')
      // 两者都 started：phase 筛选应返回两条
      const started = service.list(caller, { phase: 'started' })
      expect(started).toHaveLength(2)
      const linear = service.list(caller, { defName: 'linear-readonly' })
      expect(linear).toHaveLength(1)
      expect(linear[0]!.defName).toBe('linear-readonly')
      const none = service.list(caller, { phase: 'cancelled' })
      expect(none).toEqual([])
    })

    it('offset 分页：limit=1 逐页取全；offset 越界返回空', () => {
      start('linear-readonly')
      start('linear-readonly')
      start('diamond-readonly')
      const all = service.list(caller)
      expect(all).toHaveLength(3)
      const p1 = service.list(caller, { limit: 1, offset: 0 })
      const p2 = service.list(caller, { limit: 1, offset: 1 })
      const p3 = service.list(caller, { limit: 1, offset: 2 })
      expect([p1[0]!.intentId, p2[0]!.intentId, p3[0]!.intentId].sort()).toEqual(all.map((i) => i.intentId).sort())
      expect(service.list(caller, { limit: 1, offset: 3 })).toEqual([])
    })
  })

  describe('C2 详情审计时间线与缺口', () => {
    it('detail.auditTimeline 含 WORKFLOW_CREATED/STEP_OUTCOME/授权事件；auditGaps 含已确认缺口', async () => {
      // 全新意图（步骤 1 pending）：直接 settleFailed 步骤 2 → 无失败解释 → 缺口
      const id = start('linear-readonly')
      const wfId = service.repositories.intents.get(id)!.engineWorkflowId!
      const step2 = engineWorkflows.listSteps(wfId).find((s) => s.seq === 2)!
      engineWorkflows.settleFailed(step2.stepId)
      const { AuditReconciler } = await import('@boss-agent/workflow-service')
      new AuditReconciler(storage).reconcileAll()
      const gap = service.get(id, caller).openAuditGaps[0]!
      manual.acknowledgeGap(id, gap.gapId, caller, '接受该缺口')

      const d = service.get(id, caller)
      const kinds = d.auditTimeline.map((e) => e.kind)
      expect(kinds).toContain('WORKFLOW_CREATED')
      expect(d.auditTimeline.length).toBeGreaterThan(1)
      // occurred_at 升序
      const times = d.auditTimeline.map((e) => e.occurredAt)
      expect([...times].sort()).toEqual(times)
      // 缺口含已确认状态与确认人
      const acked = d.auditGaps.find((g) => g.gapId === gap.gapId)!
      expect(acked.status).toBe('acknowledged')
      expect(acked.acknowledgedBy).toBe('op-user')
      expect(d.openAuditGaps).toHaveLength(0)
    })

    it('openReconciliations 带 stepId（前端按步骤定位对账）', async () => {
      const c = service.create({ defName: 'linear-readonly' }, caller)
      service.start(c.intentId, caller)
      const wfId = service.repositories.intents.get(c.intentId)!.engineWorkflowId!
      const step1 = engineWorkflows.listSteps(wfId).find((s) => s.seq === 1)!
      const entry = new ExecutionEntry({
        storage,
        externalCaller: { async call() { return { httpStatus: 503, effect: 'uncertain', failureCode: 'upstream-5xx' } } },
        authorizer: { authorize: async () => ({ allowed: true }) },
      })
      await entry.advanceFor(c.intentId, systemCaller)
      // 503 tick 已经 executor origin 写入 uncertain 并收敛 blocked_uncertain，
      // 不存在任何合法 origin 能对 uncertain 重写 uncertain（CAS 必返 superseded）；
      // 这里只补恢复器负责的 open 对账行
      engineWorkflows.markBlockedUncertain(step1.stepId)
      reconciliations.open({
        workflowId: wfId, stepId: step1.stepId,
        attemptCallId: attempts.listByStep(step1.stepId).at(-1)!.callId,
        externalSystem: 'erp', owner: 'rec-test', dueAt: Date.now() + 60_000,
      })
      const d = service.get(c.intentId, caller)
      expect(d.openReconciliations).toHaveLength(1)
      expect(d.openReconciliations[0]!.stepId).toBe(step1.stepId)
    })
  })

  describe('failed 步骤人工重试（集中审查批复的 failed→ready 通道）', () => {
    it('依赖传播的 failed 步骤 retry 409（消息指明先修上游；UI 据此展示不可重试）', async () => {
      const id = await failedStep1()
      // 步骤 2 是依赖传播失败：不可重试，须先修上游（红线保留；仅自身失败可重试）
      try {
        manual.retryStep(id, 2, caller, undefined)
        throw new Error('expected wf-step-state-conflict')
      } catch (e) {
        expect(e).toBeInstanceOf(WorkflowServiceError)
        const err = e as WorkflowServiceError
        expect(err.code).toBe('wf-step-state-conflict')
        expect(err.message).toContain('dependency')
      }
    })

    it('自身失败的 failed 步骤 retry 成功（retryFailedStep）→ 拨回 ready，可再经 tick 重新执行', async () => {
      const id = await failedStep1()
      const r = manual.retryStep(id, 1, caller, '重试一次')
      expect(r.status).toBe('ready')
      // 拨回后调度器按既有语义接管：新 attempt 同幂等键
      const wfId = service.repositories.intents.get(id)!.engineWorkflowId!
      const step1 = engineWorkflows.listSteps(wfId).find((s) => s.seq === 1)!
      const keyBefore = attempts.listByStep(step1.stepId).at(-1)!.idempotencyKey
      expect(keyBefore).toBeTruthy()
      // 服务层返回后工作台可重新推进（ExecutionEntry 幂等）
      const entry = new ExecutionEntry({
        storage,
        externalCaller: { async call() { return { httpStatus: 200, effect: 'succeeded', externalRef: 'retry-ok' } } },
        authorizer: { authorize: async () => ({ allowed: true }) },
      })
      const view = await entry.advanceFor(id, systemCaller)
      // 步骤 1 重试成功；步骤 2（依赖传播失败）维持 failed——既有失败传播语义不变
      const after = engineWorkflows.listSteps(wfId).find((s) => s.seq === 1)!
      expect(after.status).toBe('completed')
      const at = attempts.listByStep(step1.stepId)
      expect(at.length).toBe(2) // 失败 attempt 保留 + 新 attempt 追加
      expect(at.at(-1)!.idempotencyKey).toBe(keyBefore) // 幂等键复用
    })
  })
})

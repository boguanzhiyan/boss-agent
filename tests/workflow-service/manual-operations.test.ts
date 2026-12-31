/**
 * 阶段 2：人工处置操作（契约 docs/specs/workflow-stage2-runtime-and-manual-ops.md）。
 *
 * 每类操作覆盖：权限拒绝 / 非法状态拒绝 / happy path / 并发冲突 / 审计行为。
 *
 * 引擎迁移方法接受集（最终集中审查批复后）：
 * - `settleReadyForRetry` 接受 running/blocked_uncertain；
 * - `retryFailedStep`（集中审查批复新增，2026-10-19）：failed→ready 显式人工通道，
 *   仅接受 failed；失败来源证据判定与审计先行在服务层 ManualOperations；
 * - `skipStep` 只接受 pending/ready/running(confirmed_failed)；
 * - blocked_uncertain 的解除通道：对账 resolve + origin 化证据 CAS（manual basis=resolve）
 *   + 步骤单事务收敛（成功→completed，确认无副作用失败保持 blocked 待 retry）；
 * - tick 路径的 uncertain 不建对账行（对账由恢复器 unknown 分支开启），测试用
 *   ReconciliationRepository.openWithFlag 直接构造。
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
import { AttemptRepository, EVIDENCE_FAILURE_CODES, ReconciliationRepository, WorkflowRepository } from '@boss-agent/workflow'
import { manualReport } from '../helpers/evidence.js'
import {
  AuditReconciler,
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
  // 生命周期权限门（stage-A/08 §四缺口 1）：create/start 需要 start，get/list 需要 read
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
const noPerm: CallerContext = { ...caller, permissions: [] }
// 系统驱动身份：无生命周期权限（Worker 经 advanceFor 推进，不经权限门）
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

describe('阶段 2：人工处置（ManualOperations）', () => {
  let storage: BossAgentStorage
  let service: WorkflowService
  let manual: ManualOperations
  let dir: string
  let engineWorkflows: WorkflowRepository
  let attempts: AttemptRepository
  let reconciliations: ReconciliationRepository

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'manual-ops-'))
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

  function createAndStart(): { intentId: string } {
    const allTools = new Set(BUILTIN_PRESETS.flatMap((p) => p.steps.map((s) => s.toolName)))
    const svc = new WorkflowService({ storage, referenceableTools: allTools })
    const c = svc.create({ defName: 'linear-readonly' }, caller)
    svc.start(c.intentId, caller)
    return c
  }

  function makeEntry(extCaller: ExternalCaller): ExecutionEntry {
    return new ExecutionEntry({ storage, externalCaller: extCaller, authorizer: { authorize: async () => ({ allowed: true }) } })
  }

  /** failCaller 跑两个 tick：步骤 1 收敛为自身 failed（attempt confirmed_failed），步骤 2 传播 failed。 */
  async function failedStep1(extCaller: ExternalCaller = failCaller()): Promise<string> {
    const c = createAndStart()
    const entry = makeEntry(extCaller)
    await entry.advanceFor(c.intentId, systemCaller) // tick1：外呼失败，attempt confirmed_failed，步骤 running
    await entry.advanceFor(c.intentId, systemCaller) // tick2：evaluateRetries（abort）收敛 failed + 传播步骤 2
    return c.intentId
  }

  function wfIdOf(intentId: string): string {
    return service.repositories.intents.get(intentId)!.engineWorkflowId!
  }

  function stepOf(intentId: string, seq: number) {
    return engineWorkflows.listSteps(wfIdOf(intentId)).find((s) => s.seq === seq)!
  }

  function stepIdOf(intentId: string, seq: number): string {
    return stepOf(intentId, seq).stepId
  }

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

  /** 在步骤上构造一条 open 对账（模拟恢复器 unknown 分支开启的责任行）。 */
  function openRecon(intentId: string, seq: number): string {
    return reconciliations.open({
      workflowId: wfIdOf(intentId),
      stepId: stepIdOf(intentId, seq),
      attemptCallId: attempts.listByStep(stepIdOf(intentId, seq)).at(-1)!.callId,
      externalSystem: 'test-external',
      externalRef: null,
      owner: 'recovery-test',
      dueAt: Date.now() + 60_000,
    }).reconciliationId
  }

  describe('权限与可达性（所有操作共用）', () => {
    it('缺权限 403 wf-permission-denied；跨租户 404', async () => {
      const id = await failedStep1()
      expectError('wf-permission-denied', () => manual.retryStep(id, 1, noPerm, undefined))
      const otherTenant: CallerContext = { ...caller, tenant: 't-other' }
      expectError('wf-not-found', () => manual.retryStep(id, 1, otherTenant, undefined))
    })

    it('未物化意图（created）不可处置 409', () => {
      const c = service.create({ defName: 'linear-readonly' }, caller)
      expectError('wf-phase-invalid', () => manual.retryStep(c.intentId, 1, caller, undefined))
    })
  })

  describe('retry-step（契约 §2.2）', () => {
    it('自身失败（confirmed_failed 证据）→ retryFailedStep 拨回 ready（集中审查批复通道）', async () => {
      const id = await failedStep1()
      // 引擎 failed→ready 通道已补齐（workflow-repository.retryFailedStep）：
      // 审计先行 + CAS 迁移，失败原因/attempt 证据保留。
      const r = manual.retryStep(id, 1, caller, '重新执行一次')
      expect(r.status).toBe('ready')
      const step = stepOf(id, 1)
      expect(step.status).toBe('ready')
      // attempt 证据保留（不因失败重试作废）
      expect(attempts.listByStep(stepIdOf(id, 1)).length).toBe(1)
      // MANUAL_RETRY 审计先行写入
      expect(service.get(id, caller).auditTimeline.some((e) => e.kind === 'MANUAL_RETRY')).toBe(true)
    })

    it('重试后幂等行为：新 attempt 复用原幂等键、attempt_no 递增（调度器既有语义接管）', async () => {
      const id = await failedStep1()
      const keyBefore = attempts.listByStep(stepIdOf(id, 1)).at(-1)!.idempotencyKey
      manual.retryStep(id, 1, caller, undefined)
      // 拨回 ready 后由调度器重派发：新 attempt、同幂等键（写操作去重依赖此键）
      const entry = makeEntry({ async call() { return { httpStatus: 200, effect: 'succeeded', externalRef: 'after-retry' } } })
      await entry.advanceFor(id, systemCaller)
      const at = attempts.listByStep(stepIdOf(id, 1))
      expect(at.length).toBe(2)
      expect(at.at(-1)!.attemptNo).toBe(2)
      expect(at.at(-1)!.idempotencyKey).toBe(keyBefore)
      expect(at.at(-1)!.dispatchState).toBe('confirmed_succeeded')
    })

    it('CAS 竞争：步骤已非 failed（如被并发处置/恢复改变）→ 409 零副作用', async () => {
      const id = await failedStep1()
      // 并发窗口模拟：读取步骤后、CAS 前，步骤被改为 cancelled（数据库直改）
      const wfId = service.repositories.intents.get(id)!.engineWorkflowId!
      storage.exec(`UPDATE boss_agent_workflow_steps SET status='cancelled' WHERE workflow_id='${wfId}' AND seq=1`)
      const err = expectError('wf-step-state-conflict', () => manual.retryStep(id, 1, caller, undefined))
      expect(err.message).toContain('failed or blocked_uncertain')
      expect(stepOf(id, 1).status).toBe('cancelled') // 状态零变化
    })

    it('pending/ready 等非失败状态拒绝 retry（新方法不扩大迁移接受集）', async () => {
      const c = createAndStart()
      // pending 步骤：引擎 retryFailedStep 只接受 failed；服务层先行拒绝
      const err = expectError('wf-step-state-conflict', () => manual.retryStep(c.intentId, 1, caller, undefined))
      expect(err.message).toContain('failed or blocked_uncertain')
    })

    it('本地失败（compute/参数解析，无 attempt 证据）也可重试（failureCode 即自身失败证据）', async () => {
      // 构造本地失败：步骤断言快照携带非法引用 → 参数解析失败 settleFailedWithCode
      const c = service.create({ defName: 'linear-readonly' }, caller)
      service.start(c.intentId, caller)
      const wfId = service.repositories.intents.get(c.intentId)!.engineWorkflowId!
      const step1 = engineWorkflows.listSteps(wfId).find((s) => s.seq === 1)!
      engineWorkflows.settleFailedWithCode(step1.stepId, 'compute-failed:test', new Date())
      const r = manual.retryStep(c.intentId, 1, caller, '本地失败重试')
      expect(r.status).toBe('ready')
      expect(stepOf(c.intentId, 1).status).toBe('ready')
    })

    it('blocked_uncertain 有 open 对账 → 拒绝并指明必须先 resolve（红线）', async () => {
      const c = createAndStart()
      const entry = makeEntry({ async call() { return { httpStatus: 503, effect: 'uncertain', failureCode: 'upstream-5xx' } } })
      await entry.advanceFor(c.intentId, systemCaller) // uncertain → blocked_uncertain
      openRecon(c.intentId, 1)
      const err = expectError('wf-step-state-conflict', () => manual.retryStep(c.intentId, 1, caller, undefined))
      expect(err.message).toContain('resolve them first')
      expect(service.get(c.intentId, caller).openReconciliations.length).toBeGreaterThan(0)
    })

    it('blocked_uncertain 全部对账已 resolve → 契约放行（引擎接受 blocked_uncertain→ready）', async () => {
      const c = createAndStart()
      const entry = makeEntry({ async call() { return { httpStatus: 503, effect: 'uncertain', failureCode: 'upstream-5xx' } } })
      await entry.advanceFor(c.intentId, systemCaller)
      const callId = attempts.listByStep(stepIdOf(c.intentId, 1)).at(-1)!.callId
      openRecon(c.intentId, 1)
      // 先按证据收敛：uncertain attempt → confirmed_failed（模拟人工 resolve 的
      // 无副作用决议；manual-resolve 码在 retrySafetyOf 白名单内）
      manualReport(
        storage,
        attempts,
        attempts.getByCallId(callId)!.attemptId,
        { state: 'confirmed_failed', resolution: 'confirmed_failed' },
      )
      reconciliations.resolve(openRecon(c.intentId, 1), 'confirmed_failed', '外部确认无副作用', null, new Date())
      const r = manual.retryStep(c.intentId, 1, caller, '对账确认后重试')
      expect(r.status).toBe('ready')
      expect(stepOf(c.intentId, 1).status).toBe('ready')
    })

    it('依赖传播的失败不可 retry（wf-step-state-conflict）', async () => {
      const id = await failedStep1()
      // 步骤 2 因依赖 1 失败而传播 failed：先修上游，不允许直接 retry 下游
      const err = expectError('wf-step-state-conflict', () => manual.retryStep(id, 2, caller, undefined))
      expect(err.message).toContain('dependency')
    })

    it('pending 步骤拒绝 retry（409）', async () => {
      const c = createAndStart()
      const err = expectError('wf-step-state-conflict', () => manual.retryStep(c.intentId, 2, caller, undefined))
      expect(err.message).toContain('failed or blocked_uncertain')
    })
  })

  describe('skip-step（契约 §2.3）', () => {
    it('pending 步骤可跳过（人工修正场景）：→ skipped，写 MANUAL_SKIP 审计', async () => {
      const c = createAndStart()
      const r = manual.skipStep(c.intentId, 2, caller, '人工判断无需执行')
      expect(r.status).toBe('skipped')
      expect(stepOf(c.intentId, 2).status).toBe('skipped')
      const evt = storage.prepare('SELECT kind FROM boss_agent_workflow_audit_events WHERE event_key=?').get(r.eventKey) as { kind: string }
      expect(evt.kind).toBe('MANUAL_SKIP')
      expect(evt.kind).toBe('MANUAL_SKIP')
    })

    it('ready 状态拒绝（正常待执行工作不允许人工关闭）', async () => {
      const c = createAndStart()
      // 步骤 1 ready（依赖已满足）
      const entry = makeEntry(failCaller())
      void entry
      engineWorkflows.markReady(stepIdOf(c.intentId, 1))
      expectError('wf-step-state-conflict', () => manual.skipStep(c.intentId, 1, caller, undefined))
    })

    it('failed / blocked_uncertain 不可 skip（引擎 skipStep 接受集不含，操作拒绝且状态不变）', async () => {
      const id = await failedStep1()
      const err = expectError('wf-step-state-conflict', () => manual.skipStep(id, 1, caller, undefined))
      expect(err.message).toContain('cannot be skipped')
      // 引擎 CAS 拒绝 failed → skipped：操作被拒，状态保持 failed
      expect(stepOf(id, 1).status).toBe('failed')
    })
  })

  describe('resolve-reconciliation（契约 §2.4）', () => {
    async function uncertainBlockedWithRecon(): Promise<{ intentId: string; reconId: string }> {
      const c = createAndStart()
      const entry = makeEntry({ async call() { return { httpStatus: 503, effect: 'uncertain', failureCode: 'upstream-5xx' } } })
      // 执行器路径：uncertain → 步骤 blocked_uncertain + attempt uncertain
      await entry.advanceFor(c.intentId, systemCaller)
      // 补一条 open 对账（tick 路径不建对账行；对账由恢复器 unknown 分支开启）
      const reconId = openRecon(c.intentId, 1)
      return { intentId: c.intentId, reconId }
    }

    it('confirmed_succeeded 证据 → 对账关闭、步骤收敛 completed（安全底线②：成功不回 ready）、证据落 attempt', async () => {
      const { intentId, reconId } = await uncertainBlockedWithRecon()
      const r = manual.resolveReconciliation(intentId, reconId, caller, {
        resolution: 'confirmed_succeeded',
        evidence: 'ERP 后台查询该操作已成功（工单 #123）',
        externalRef: 'erp-12345',
      })
      expect(r.resolution).toBe('confirmed_succeeded')
      // H3-1 §3.2：成功决议在同一事务内由最新 confirmed_succeeded 证据守卫
      // 收敛 blocked_uncertain→completed；绝不回 ready 再派发（无新 attempt/外呼）
      expect(r.stepStatus).toBe('completed')
      const stepId = stepIdOf(intentId, 1)
      expect(stepOf(intentId, 1).status).toBe('completed')
      expect(attempts.listByStep(stepId).at(-1)!.dispatchState).toBe('confirmed_succeeded')
      expect(attempts.listByStep(stepId).at(-1)!.externalRef).toBe('erp-12345')
      expect(attempts.listByStep(stepId)).toHaveLength(1) // 无重新派发
      expect(service.get(intentId, caller).openReconciliations).toHaveLength(0)
      const evt = storage.prepare('SELECT kind, message FROM boss_agent_workflow_audit_events WHERE event_key=?').get(r.eventKey) as { kind: string; message: string }
      expect(evt.kind).toBe('MANUAL_RESOLVE')
      expect(evt.message).toContain('#123')
    })

    it('confirmed_failed 缺 attestation → 400（fail-closed）；附 no-side-effect → attempt confirmed_failed，步骤保持 blocked', async () => {
      const { intentId: intentId0, reconId: reconId0 } = await uncertainBlockedWithRecon()
      // H3-1 §3.5：自由文本 evidence 推不出无副作用，attestation 必填且只接受字面量
      expectError('wf-arguments-invalid', () =>
        manual.resolveReconciliation(intentId0, reconId0, caller, {
          resolution: 'confirmed_failed',
          evidence: '外部系统确认该调用未产生效果',
        }))
      expect(stepOf(intentId0, 1).status).toBe('blocked_uncertain') // 零副作用
      expect(service.get(intentId0, caller).openReconciliations).toHaveLength(1)

      const { intentId, reconId } = await uncertainBlockedWithRecon()
      const r = manual.resolveReconciliation(intentId, reconId, caller, {
        resolution: 'confirmed_failed',
        evidence: '外部系统确认该调用未产生效果',
        sideEffectAttestation: 'no-side-effect',
      })
      const latest = attempts.listByStep(stepIdOf(intentId, 1)).at(-1)!
      expect(latest.dispatchState).toBe('confirmed_failed')
      expect(latest.failureCode).toBe(EVIDENCE_FAILURE_CODES.manualConfirmedFailedNoSideEffect)
      // 不自动重试：步骤保持 blocked_uncertain（不 settleFailed——failed 是引擎
      // 终态死角，会把人工 retry 通道关死）；解除由人工 retry 显式发起
      expect(r.stepStatus).toBe('blocked_uncertain')
      expect(stepOf(intentId, 1).status).toBe('blocked_uncertain')
    })

    it('resolve 后 retry 才被允许（红线验证：uncertain → resolve → retry）', async () => {
      const { intentId, reconId } = await uncertainBlockedWithRecon()
      expectError('wf-step-state-conflict', () => manual.retryStep(intentId, 1, caller, undefined))
      manual.resolveReconciliation(intentId, reconId, caller, {
        resolution: 'confirmed_failed',
        evidence: '外部确认无副作用',
        sideEffectAttestation: 'no-side-effect',
      })
      const r = manual.retryStep(intentId, 1, caller, '对账确认后重试')
      expect(r.status).toBe('ready')
    })

    it('缺 evidence 400；非法 resolution 400；跨工作流 rid 404；resolved 行重复 resolve 409', async () => {
      const { intentId, reconId } = await uncertainBlockedWithRecon()
      expectError('wf-arguments-invalid', () =>
        manual.resolveReconciliation(intentId, reconId, caller, { resolution: 'confirmed_succeeded', evidence: ' ' }))
      expectError('wf-arguments-invalid', () =>
        manual.resolveReconciliation(intentId, reconId, caller, { resolution: 'bogus', evidence: 'x' }))
      expectError('wf-not-found', () =>
        manual.resolveReconciliation(intentId, 'rec:nonexistent', caller, { resolution: 'confirmed_succeeded', evidence: 'x' }))
      manual.resolveReconciliation(intentId, reconId, caller, { resolution: 'confirmed_succeeded', evidence: 'ok' })
      // H3-1 §3.2：行存在但已 resolved → 409（区别于不存在/跨工作流的 404）；
      // 翻案走 reopen-resolved，resolve 不是第二裁决通道
      expectError('wf-step-state-conflict', () =>
        manual.resolveReconciliation(intentId, reconId, caller, { resolution: 'confirmed_succeeded', evidence: 'again' }))
    })
  })

  describe('acknowledge-gap（契约 §2.5）', () => {
    /**
     * 构造可解释缺口：pending 步骤被直接 settleFailed，无失败解释 → 审计对账开缺口。
     * 必须用全新意图（步骤 1 仍 pending）：若步骤 1 已 failed，步骤 2 的失败会被
     * "依赖失败"解释，不产生 unexplained-step-terminal 缺口。
     */
    function makeGap(intentId: string): string {
      engineWorkflows.settleFailed(stepIdOf(intentId, 2))
      new AuditReconciler(storage).reconcileAll()
      const gapId = service.get(intentId, caller).openAuditGaps[0]?.gapId
      expect(gapId).toBeTruthy()
      return gapId!
    }

    it('open 缺口可确认：CAS 成功，gap 行记录确认人与理由', async () => {
      const { intentId: id } = createAndStart()
      const gapId = makeGap(id)
      const r = manual.acknowledgeGap(id, gapId, caller, '已知历史数据问题，接受该缺口')
      expect(r.status).toBe('acknowledged')
      const row = storage.prepare('SELECT status, acknowledged_by, acknowledge_reason FROM boss_agent_workflow_audit_gaps WHERE gap_id=?').get(gapId) as {
        status: string
        acknowledged_by: string
        acknowledge_reason: string
      }
      expect(row.status).toBe('acknowledged')
      expect(row.acknowledged_by).toBe('op-user')
      expect(row.acknowledge_reason).toContain('接受')
    })

    it('缺 reason 400；重复确认 409', async () => {
      const { intentId: id } = createAndStart()
      const gapId = makeGap(id)
      expectError('wf-arguments-invalid', () => manual.acknowledgeGap(id, gapId, caller, ' '))
      manual.acknowledgeGap(id, gapId, caller, '第一次确认')
      expectError('wf-step-state-conflict', () => manual.acknowledgeGap(id, gapId, caller, '第二次'))
    })
  })

  describe('审计 fail-closed', () => {
    it('审计写入失败 → 操作不生效（零状态迁移），抛 wf-manual-operation-failed', async () => {
      // 用 resolve 后的 blocked_uncertain 步骤：契约放行、走到审计写入（failed 步骤
      // 在契约层就被引擎死角拒绝，走不到审计）
      const c = createAndStart()
      const entry = makeEntry({ async call() { return { httpStatus: 503, effect: 'uncertain', failureCode: 'upstream-5xx' } } })
      await entry.advanceFor(c.intentId, systemCaller)
      const callId = attempts.listByStep(stepIdOf(c.intentId, 1)).at(-1)!.callId
      openRecon(c.intentId, 1)
      manualReport(
        storage,
        attempts,
        attempts.getByCallId(callId)!.attemptId,
        { state: 'confirmed_failed', resolution: 'confirmed_failed' },
      )
      reconciliations.resolve(
        reconciliations.listOpen().find((r) => r.stepId === stepIdOf(c.intentId, 1))!.reconciliationId,
        'confirmed_failed', '外部确认无副作用', null, new Date(),
      )
      storage.exec(`CREATE TRIGGER inject_manual_audit_fail
        BEFORE INSERT ON boss_agent_workflow_audit_events
        WHEN NEW.kind LIKE 'MANUAL_%'
        BEGIN SELECT RAISE(ABORT, 'audit down'); END;`)
      expectError('wf-manual-operation-failed', () => manual.retryStep(c.intentId, 1, caller, undefined))
      expect(stepOf(c.intentId, 1).status).toBe('blocked_uncertain') // 零副作用
    })
  })
})

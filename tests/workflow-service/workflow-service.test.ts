import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { CallerContext } from '@boss-agent/contracts'
import { BossAgentStorage } from '@boss-agent/storage'
import { loadMigrations } from '@boss-agent/storage/migrations'
import {
  WorkflowRepository,
  AttemptRepository,
} from '@boss-agent/workflow'
import {
  EngineMaterializer,
  PresetRegistry,
  WorkflowService,
  WorkflowServiceError,
} from '@boss-agent/workflow-service'
import { BUILTIN_PRESETS } from '@boss-agent/workflow-service'

const caller: CallerContext = {
  subject: 'u1',
  tenant: 't1',
  dataScopes: [],
  permissions: ['workflow:start', 'workflow:read'],
  source: 'development-config',
}
const callerB: CallerContext = { ...caller, subject: 'u2' }
const otherTenant: CallerContext = { ...caller, tenant: 't2' }

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'svc-lifecycle-'))
  const storage = BossAgentStorage.open(join(dir, 'wf.db'))
  storage.runMigrations(loadMigrations(fileURLToPath(new URL('../../storage/migrations/', import.meta.url))))
  const allTools = new Set(BUILTIN_PRESETS.flatMap((p) => p.steps.map((s) => s.toolName)))
  const service = new WorkflowService({ storage, referenceableTools: allTools })
  return {
    dir,
    storage,
    service,
    engineWorkflows: new WorkflowRepository(storage),
    attempts: new AttemptRepository(storage),
  }
}

function expectError(code: string, fn: () => unknown) {
  try {
    fn()
    throw new Error('expected WorkflowServiceError')
  } catch (e) {
    expect(e).toBeInstanceOf(WorkflowServiceError)
    expect((e as WorkflowServiceError).code).toBe(code)
  }
}

describe('WorkflowService 生命周期（序列 3）', () => {
  let ctx: ReturnType<typeof setup>
  beforeEach(() => {
    ctx = setup()
  })
  afterEach(() => {
    ctx.storage.close()
    rmSync(ctx.dir, { recursive: true, force: true })
  })

  it('create：意图 created、引擎零行；WORKFLOW_CREATED 审计存在', () => {
    const r = ctx.service.create({ defName: 'linear-readonly' }, caller)
    expect(r.phase).toBe('created')
    expect(r.idempotentReplay).toBe(false)
    const detail = ctx.service.get(r.intentId, caller)
    expect(detail.engineWorkflowId).toBeNull()
    expect(detail.engineStatus).toBeNull()
    expect(detail.steps).toHaveLength(0)
    const audit = ctx.storage
      .prepare("SELECT * FROM boss_agent_workflow_audit_events WHERE event_key=?")
      .get(`lifecycle:${r.intentId}:created`) as { kind: string } | undefined
    expect(audit?.kind).toBe('WORKFLOW_CREATED')
    // 引擎侧无任何实例
    expect(ctx.storage.prepare('SELECT COUNT(*) AS c FROM boss_agent_workflow_instances').get()).toEqual({ c: 0 })
  })

  it('create 非法定义/参数/不可引用工具', () => {
    expectError('wf-definition-unknown', () => ctx.service.create({ defName: 'nope' }, caller))
    expectError('wf-arguments-invalid', () => ctx.service.create({ defName: 'linear-readonly', arguments: 'x' as unknown }, caller))
    const noTools = new WorkflowService({ storage: ctx.storage, referenceableTools: new Set() })
    expectError('wf-tool-not-referenceable', () => noTools.create({ defName: 'linear-readonly' }, caller))
  })

  it('幂等键：同键同参回放、异参 409、无键多实例、跨租户不冲突', () => {
    const a = ctx.service.create({ defName: 'linear-readonly', arguments: { q: 1 } }, caller, 'K1')
    const replay = ctx.service.create({ defName: 'linear-readonly', arguments: { q: 1 } }, caller, 'K1')
    expect(replay.intentId).toBe(a.intentId)
    expect(replay.idempotentReplay).toBe(true)
    expectError('wf-idempotency-conflict', () =>
      ctx.service.create({ defName: 'linear-readonly', arguments: { q: 2 } }, caller, 'K1'))
    // 无键两次 → 两个意图
    const x = ctx.service.create({ defName: 'linear-readonly' }, caller)
    const y = ctx.service.create({ defName: 'linear-readonly' }, caller)
    expect(x.intentId).not.toBe(y.intentId)
    // 跨租户同键不冲突
    expect(ctx.service.create({ defName: 'linear-readonly' }, otherTenant, 'K1').intentId).not.toBe(a.intentId)
  })

  it('start：物化引擎实例与步骤（seq/依赖/失败策略一致），T3 started；重复 start 幂等不重复加步骤', () => {
    const r = ctx.service.create({ defName: 'diamond-readonly' }, caller)
    const s = ctx.service.start(r.intentId, caller)
    expect(s.phase).toBe('started')
    expect(s.engineWorkflowId).toBeTruthy()
    const detail = ctx.service.get(r.intentId, caller)
    expect(detail.engineStatus).toBe('running') // pending 步骤仍可推进 → running
    expect(detail.steps).toHaveLength(4)
    const seq2 = detail.steps.find((x) => x.seq === 2)!
    const seq4 = detail.steps.find((x) => x.seq === 4)!
    expect(seq4.dependsOn).toHaveLength(2)
    // 依赖确实指向步骤 2、3 的引擎 id
    const depSeqs = seq4.dependsOn
      .map((id) => detail.steps.find((x) => x.stepId === id)?.seq)
      .sort()
    expect(depSeqs).toEqual([2, 3])
    // WORKFLOW_STARTED 审计
    const ev = ctx.storage
      .prepare("SELECT COUNT(*) AS c FROM boss_agent_workflow_audit_events WHERE event_key=?")
      .get(`lifecycle:${r.intentId}:started`) as { c: number }
    expect(ev.c).toBe(1)

    // 重复 start 幂等，不新增步骤
    const again = ctx.service.start(r.intentId, caller)
    expect(again.phase).toBe('started')
    expect(ctx.engineWorkflows.listSteps(s.engineWorkflowId!)).toHaveLength(4)
  })

  it('物化幂等补缺：残留零步骤/缺步骤实例经 start（重试）收敛为完整结构', () => {
    // start_failed → 显式重试路径较难自然构造；直接验证对账器对过期 materializing 的补缺：
    // 手动制造 created → 开始物化但只建了实例（无步骤）的崩溃残留
    const r = ctx.service.create({ defName: 'linear-readonly' }, caller)
    const repos = ctx.service.repositories
    const begin = repos.intents.beginMaterialization(r.intentId, true)
    expect(begin.changed).toBe(true)
    // 模拟崩溃：只建引擎实例，未建步骤
    repos.engineWorkflows.createWorkflow({
      workflowDef: `linear-readonly@1#${r.intentId}`,
      defVersion: '1',
      subject: caller.subject,
      tenant: caller.tenant,
    })
    // 未过期不接管
    expect(repos.reconciler.reconcileStale(new Date(Date.now() + 1000))).toHaveLength(0)
    // 过期后接管并补齐
    const out = repos.reconciler.reconcileStale(new Date(Date.now() + 120_000))
    expect(out).toEqual([{ intentId: r.intentId, phase: 'started' }])
    const detail = ctx.service.get(r.intentId, caller)
    expect(detail.steps).toHaveLength(2)
    expect(detail.phase).toBe('started')
  })

  it('结构冲突 → start_failed：已存同 seq 步骤字段不一致，不补不改不删', () => {
    const r = ctx.service.create({ defName: 'linear-readonly' }, caller)
    const repos = ctx.service.repositories
    const begin = repos.intents.beginMaterialization(r.intentId, true)
    expect(begin.changed && begin.lease).toBeTruthy()
    const lease = begin.changed ? begin.lease! : (() => { throw new Error('no lease') })()
    // 建实例 + 一个 seq=1 但 toolName 不同的步骤
    const wf = repos.engineWorkflows.createWorkflow({
      workflowDef: `linear-readonly@1#${r.intentId}`,
      defVersion: '1',
      subject: caller.subject,
      tenant: caller.tenant,
    })
    repos.engineWorkflows.addStep({
      workflowId: wf.workflowId,
      seq: 1,
      stepType: 'domain-tool',
      toolName: 'different.tool',
      argumentsHash: 'whatever-does-not-match',
    })
    const done = repos.reconciler.finishWithLease(repos.intents.get(r.intentId)!, lease)
    expect(done.phase).toBe('start_failed')
    expect(done.failureCode).toBe('structure-mismatch')
    expect(done.conflictDetail).toContain('seq=1')
    // 引擎行不被删改
    const steps = repos.engineWorkflows.listSteps(wf.workflowId)
    expect(steps).toHaveLength(1)
    expect(steps[0].toolName).toBe('different.tool')
  })

  it('物化防御：依赖指向缺失 seq → 受控冲突，不再抛裸 Error 500（直测 EngineMaterializer）', () => {
    // create 期守门已拒绝这类定义（见 definition-validation.test）；
    // 这里直接测物化器——它是绕过守门时的最后防线，必须受控收敛而非 500。
    const bad = {
      defName: 'bad-deps',
      defVersion: '1',
      steps: [
        {
          seq: 1,
          stepType: 'domain-tool' as const,
          toolName: 'mock.read-a',
          failurePolicy: 'abort' as const,
          dependsOnSeq: [9], // 指向不存在的 seq
        },
      ],
    }
    const wf = ctx.engineWorkflows.createWorkflow({
      workflowDef: 'bad-deps@1#directest01',
      defVersion: '1',
      subject: caller.subject,
      tenant: caller.tenant,
    })
    const materializer = new EngineMaterializer(ctx.storage, ctx.engineWorkflows)
    const outcome = materializer.materialize(
      {
        intentId: 'directest01',
        defName: 'bad-deps',
        defVersion: '1',
        argumentsJson: null,
      },
      bad as never,
    )
    expect(outcome.ok).toBe(false)
    if (!outcome.ok) {
      expect(outcome.failureCode).toBe('structure-mismatch')
      expect(outcome.conflictDetail).toContain('missing seq 9')
    }
    void wf
  })

  it('start_failed 普通 start 返回 409；显式 retryStartFailed 走 T5', () => {
    const r = ctx.service.create({ defName: 'linear-readonly' }, caller)
    const repos = ctx.service.repositories
    const begin = repos.intents.beginMaterialization(r.intentId, true)
    const lease = begin.changed ? begin.lease! : (() => { throw new Error('no lease') })()
    const wf = repos.engineWorkflows.createWorkflow({
      workflowDef: `linear-readonly@1#${r.intentId}`,
      defVersion: '1',
      subject: caller.subject,
      tenant: caller.tenant,
    })
    repos.engineWorkflows.addStep({
      workflowId: wf.workflowId, seq: 1, stepType: 'domain-tool',
      toolName: 'different.tool', argumentsHash: 'x',
    })
    repos.reconciler.finishWithLease(repos.intents.get(r.intentId)!, lease)
    expect(ctx.service.get(r.intentId, caller).phase).toBe('start_failed')
    expectError('wf-start-failed-retry-required', () => ctx.service.start(r.intentId, caller))
    // 显式重试走 T5（不再返回 409）；冲突仍在时再次 start_failed
    const retry = ctx.service.start(r.intentId, caller, { retryStartFailed: true })
    expect(retry.phase).toBe('start_failed')
    expect(retry.failureCode).toBe('structure-mismatch')
  })

  it('cancel：created 直接取消无引擎行；materializing 返回 409', () => {
    const r = ctx.service.create({ defName: 'linear-readonly' }, caller)
    const c = ctx.service.cancel(r.intentId, caller)
    expect(c.phase).toBe('cancelled')
    const ev = ctx.storage
      .prepare("SELECT COUNT(*) AS c FROM boss_agent_workflow_audit_events WHERE event_key=?")
      .get(`lifecycle:${r.intentId}:cancelled`) as { c: number }
    expect(ev.c).toBe(1)

    // materializing 中取消
    const r2 = ctx.service.create({ defName: 'linear-readonly' }, caller, 'K2')
    ctx.service.repositories.intents.beginMaterialization(r2.intentId, true)
    expectError('wf-start-in-progress', () => ctx.service.cancel(r2.intentId, caller))
  })

  it('cancel started 无在途：T7→引擎 cancelled→T8 闭环；有在途保持 cancel_requested', () => {
    const r = ctx.service.create({ defName: 'linear-readonly' }, caller)
    ctx.service.start(r.intentId, caller)
    const c = ctx.service.cancel(r.intentId, caller)
    expect(c.phase).toBe('cancelled')
    const detail = ctx.service.get(r.intentId, caller)
    expect(detail.engineStatus).toBe('cancelled')
    // 两条取消审计
    const n = ctx.storage
      .prepare("SELECT COUNT(*) AS c FROM boss_agent_workflow_audit_events WHERE intent_id=? AND kind LIKE 'WORKFLOW_CANCEL%'")
      .get(r.intentId) as { c: number }
    expect(n.c).toBe(2)
  })

  it('cancel started 有 dispatched 在途：保持 cancel_requested/cancelling，不自行终态', () => {
    const r = ctx.service.create({ defName: 'linear-readonly' }, caller)
    const s = ctx.service.start(r.intentId, caller)
    const wfId = s.engineWorkflowId!
    // 直接构造一个 dispatched 在途步骤
    const steps = ctx.engineWorkflows.listSteps(wfId)
    ctx.engineWorkflows.markReady(steps[0].stepId)
    const claim = ctx.engineWorkflows.claimStep(steps[0].stepId, 'owner1')
    ctx.attempts.createAndDispatch({ workflowId: wfId, stepId: steps[0].stepId, idempotencyKey: 'k' }, claim!.leaseToken)
    const c = ctx.service.cancel(r.intentId, caller)
    expect(c.phase).toBe('cancel_requested')
    expect(ctx.service.get(r.intentId, caller).engineStatus).toBe('cancelling')
  })

  it('租户隔离：跨租户 get 404；list 限租户', () => {
    expectError('wf-not-found', () => ctx.service.get('anything', otherTenant))
    const a = ctx.service.create({ defName: 'linear-readonly' }, caller)
    ctx.service.create({ defName: 'linear-readonly' }, otherTenant)
    expect(ctx.service.list(caller).map((x) => x.intentId)).toEqual([a.intentId])
    expect(ctx.service.list(caller)).toHaveLength(1)
    expect(ctx.service.list(otherTenant)).toHaveLength(1)
  })

  it('取消幂等：cancel_requested/cancelled 重复取消不报错', () => {
    const r = ctx.service.create({ defName: 'linear-readonly' }, caller)
    ctx.service.cancel(r.intentId, caller)
    const again = ctx.service.cancel(r.intentId, caller)
    expect(again.phase).toBe('cancelled')
  })
})

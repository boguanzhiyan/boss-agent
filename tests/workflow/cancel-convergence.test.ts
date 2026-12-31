import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { BossAgentStorage } from '@boss-agent/storage'
import { loadMigrations } from '@boss-agent/storage/migrations'
import {
  AttemptRepository,
  ReconciliationRepository,
  StepExecutor,
  WorkflowRecoveryService,
  WorkflowRepository,
  WorkflowScheduler,
  type ExternalCaller,
  type OutcomeLookup,
} from '@boss-agent/workflow'
import { executorReport } from '../helpers/evidence.js'

function makeCtx() {
  const dir = mkdtempSync(join(tmpdir(), 'wf-cancel-'))
  const storage = BossAgentStorage.open(join(dir, 'wf.db'))
  storage.runMigrations(loadMigrations(fileURLToPath(new URL('../../storage/migrations/', import.meta.url))))
  return {
    dir,
    storage,
    workflows: new WorkflowRepository(storage),
    attempts: new AttemptRepository(storage),
    reconciliations: new ReconciliationRepository(storage),
  }
}

function seedSingle(workflows: WorkflowRepository, opts: { failurePolicy?: 'retry' | 'abort' } = {}) {
  const workflow = workflows.createWorkflow({ workflowDef: 'd', defVersion: 'v1', subject: 'u1', tenant: 't-dev' })
  const step = workflows.addStep({
    workflowId: workflow.workflowId,
    seq: 1,
    stepType: 'domain-tool',
    toolName: 'tool',
    argumentsHash: 'h1',
    failurePolicy: opts.failurePolicy ?? 'abort',
  })
  return { workflow, stepId: step.stepId }
}

/** 直接把一个步骤置为 running + dispatched，模拟已派发在途。 */
function dispatchInFlight(
  ctx: ReturnType<typeof makeCtx>,
  workflowId: string,
  stepId: string,
  owner = 'owner1',
) {
  ctx.workflows.markReady(stepId)
  const claim = ctx.workflows.claimStep(stepId, owner)
  expect(claim).not.toBeNull()
  const attempt = ctx.attempts.createAndDispatch({ workflowId, stepId, idempotencyKey: 'k' }, claim!.leaseToken)
  expect(attempt).not.toBeNull()
  return attempt!
}

function recovery(ctx: ReturnType<typeof makeCtx>, lookup: OutcomeLookup | null) {
  return new WorkflowRecoveryService(ctx.storage, ctx.workflows, ctx.attempts, ctx.reconciliations, lookup)
}

const allowAuthz = { authorize: async () => ({ allowed: true }) }
function executor(ctx: ReturnType<typeof makeCtx>): StepExecutor {
  return new StepExecutor(ctx.workflows, ctx.attempts, {
    async call() { return { httpStatus: 200, effect: 'succeeded' as const } },
  }, {
    storage: ctx.storage,
    repo: ctx.reconciliations,
    externalSystem: 'test',
    dueInMs: 24 * 60 * 60 * 1000,
  })
}

describe('取消收敛：confirmed_failed 步骤的终态（G11）', () => {
  let ctx: ReturnType<typeof makeCtx>
  afterEach(() => {
    if (ctx) {
      ctx.storage.close()
      rmSync(ctx.dir, { recursive: true, force: true })
    }
  })
  beforeEach(() => {
    ctx = makeCtx()
  })

  it('CN-1 无在途调用：requestCancel 直接 cancelled', () => {
    const { workflow, stepId } = seedSingle(ctx.workflows)
    const b = ctx.workflows.addStep({
      workflowId: workflow.workflowId, seq: 2, stepType: 'domain-tool',
      toolName: 'tool', argumentsHash: 'h2', dependsOn: [stepId],
    })
    ctx.workflows.requestCancel(workflow.workflowId)
    expect(ctx.workflows.getWorkflow(workflow.workflowId)!.status).toBe('cancelled')
    expect(ctx.workflows.getStep(stepId)!.status).toBe('cancelled')
    expect(ctx.workflows.getStep(b.stepId)!.status).toBe('cancelled')
    expect(ctx.attempts.listByStep(stepId)).toHaveLength(0)
  })

  it('CN-2 外部成功：恢复后步骤 completed、实例 cancelled，成功事实保留', async () => {
    const { workflow, stepId } = seedSingle(ctx.workflows)
    const attempt = dispatchInFlight(ctx, workflow.workflowId, stepId)
    ctx.workflows.requestCancel(workflow.workflowId)
    expect(ctx.workflows.getWorkflow(workflow.workflowId)!.status).toBe('cancelling')

    const lookup = { async lookup() { return { kind: 'found-success' as const, externalRef: 'doc-1' } } }
    await recovery(ctx, lookup).recoverAsync({ externalSystem: 'ext', dueAt: Date.now() + 9999 })

    expect(ctx.attempts.getByCallId(attempt.callId)!.dispatchState).toBe('confirmed_succeeded')
    expect(ctx.workflows.getStep(stepId)!.status).toBe('completed')
    expect(ctx.workflows.getWorkflow(workflow.workflowId)!.status).toBe('cancelled')
  })

  it('CN-3 结果不确定：blocked + 对账、保持 cancelling，不重试', async () => {
    const { workflow, stepId } = seedSingle(ctx.workflows)
    const attempt = dispatchInFlight(ctx, workflow.workflowId, stepId)
    ctx.workflows.requestCancel(workflow.workflowId)

    await recovery(ctx, null).recoverAsync({ externalSystem: 'ext', dueAt: Date.now() + 9999 })

    expect(ctx.attempts.getByCallId(attempt.callId)!.dispatchState).toBe('uncertain')
    expect(ctx.workflows.getStep(stepId)!.status).toBe('blocked_uncertain')
    expect(ctx.workflows.getWorkflow(workflow.workflowId)!.status).toBe('cancelling')
    expect(ctx.reconciliations.listOpen()).toHaveLength(1)
    expect(ctx.attempts.listByStep(stepId)).toHaveLength(1) // 不新增派发
  })

  it('CN-4a 取消前证据已落：requestCancel 同事务收敛', () => {
    const { workflow, stepId } = seedSingle(ctx.workflows)
    const attempt = dispatchInFlight(ctx, workflow.workflowId, stepId)
    executorReport(ctx.storage, ctx.attempts, attempt.attemptId, { state: 'confirmed_failed' })
    // 证据已 confirmed_failed，但步骤仍 running（markEvidence 不改步骤状态）
    expect(ctx.workflows.getStep(stepId)!.status).toBe('running')

    ctx.workflows.requestCancel(workflow.workflowId)

    expect(ctx.workflows.getStep(stepId)!.status).toBe('cancelled')
    expect(ctx.workflows.getWorkflow(workflow.workflowId)!.status).toBe('cancelled')
    expect(ctx.attempts.getByCallId(attempt.callId)!.dispatchState).toBe('confirmed_failed') // 不改证据
  })

  it('CN-4b 恢复器回查确认无副作用：步骤 cancelled、实例 cancelled', async () => {
    const { workflow, stepId } = seedSingle(ctx.workflows)
    const attempt = dispatchInFlight(ctx, workflow.workflowId, stepId)
    ctx.workflows.requestCancel(workflow.workflowId)

    const lookup = { async lookup() { return { kind: 'found-failed-no-side-effect' as const } } }
    await recovery(ctx, lookup).recoverAsync({ externalSystem: 'ext', dueAt: Date.now() + 9999 })

    expect(ctx.attempts.getByCallId(attempt.callId)!.dispatchState).toBe('confirmed_failed')
    expect(ctx.workflows.getStep(stepId)!.status).toBe('cancelled')
    expect(ctx.workflows.getWorkflow(workflow.workflowId)!.status).toBe('cancelled')
  })

  it('CN-4c 执行器与外呼竞争：取消到达后 caller 返回无副作用', async () => {
    const { workflow, stepId } = seedSingle(ctx.workflows)
    ctx.workflows.markReady(stepId)

    const racingCaller: ExternalCaller = {
      async call() {
        // 外呼期间取消到达
        ctx.workflows.requestCancel(workflow.workflowId)
        return { httpStatus: 422, effect: 'failed-no-side-effect', failureCode: 'rejected' }
      },
    }
    const executor = new StepExecutor(ctx.workflows, ctx.attempts, racingCaller, {
      storage: ctx.storage,
      repo: ctx.reconciliations,
      externalSystem: 'test',
      dueInMs: 24 * 60 * 60 * 1000,
    })
    const result = await executor.executeOnce(stepId, 'owner1', { idempotencyKey: 'k' })

    expect(result.attempted).toBe(true)
    expect(result.outcome!.effect).toBe('failed-no-side-effect')
    expect(ctx.workflows.getStep(stepId)!.status).toBe('cancelled')
    expect(ctx.workflows.getWorkflow(workflow.workflowId)!.status).toBe('cancelled')
  })

  it('NC-1 非取消 + retry：confirmed_failed 仍由调度器回 ready，非 cancelled', async () => {
    const { workflow, stepId } = seedSingle(ctx.workflows, { failurePolicy: 'retry' })
    const attempt = dispatchInFlight(ctx, workflow.workflowId, stepId)
    executorReport(ctx.storage, ctx.attempts, attempt.attemptId, { state: 'confirmed_failed' })

    // 非取消实例：收敛方法影响 0 行
    expect(ctx.workflows.cancelConfirmedFailedSteps(workflow.workflowId)).toBe(0)
    expect(ctx.workflows.getStep(stepId)!.status).toBe('running')

    const scheduler = new WorkflowScheduler(ctx.workflows, ctx.attempts, ctx.reconciliations, executor(ctx))
    await scheduler.runTick(workflow.workflowId, { runAs: 'u', authorizer: allowAuthz, maxStepsPerTick: 0 })

    expect(ctx.workflows.getStep(stepId)!.status).toBe('ready') // 回 ready，非 cancelled
  })

  it('NC-2 非取消 + abort：confirmed_failed 由调度器置 failed，不出现 cancelled+attempt', async () => {
    const { workflow, stepId } = seedSingle(ctx.workflows, { failurePolicy: 'abort' })
    const attempt = dispatchInFlight(ctx, workflow.workflowId, stepId)
    executorReport(ctx.storage, ctx.attempts, attempt.attemptId, { state: 'confirmed_failed' })

    const scheduler = new WorkflowScheduler(ctx.workflows, ctx.attempts, ctx.reconciliations, executor(ctx))
    await scheduler.runTick(workflow.workflowId, { runAs: 'u', authorizer: allowAuthz, maxStepsPerTick: 0 })

    expect(ctx.workflows.getStep(stepId)!.status).toBe('failed')
    // 非取消路径不存在 cancelled + attempt 组合
    const cancelledWithAttempt = ctx.workflows.listSteps(workflow.workflowId).some((s) =>
      s.status === 'cancelled' && ctx.attempts.listByStep(s.stepId).length > 0,
    )
    expect(cancelledWithAttempt).toBe(false)
  })
})

describe('唯一生产者守卫：cancelled + attempt 只由 G11 路径产生', () => {
  let ctx: ReturnType<typeof makeCtx>
  afterEach(() => {
    if (ctx) {
      ctx.storage.close()
      rmSync(ctx.dir, { recursive: true, force: true })
    }
  })
  beforeEach(() => {
    ctx = makeCtx()
  })

  it('静态白名单：引擎源码仅两处写步骤 cancelled，且都在 workflow-repository', () => {
    const srcDir = fileURLToPath(new URL('../../packages/boss-agent-workflow/src/', import.meta.url))
    const writes: string[] = []
    for (const file of readdirSync(srcDir).filter((f) => f.endsWith('.ts'))) {
      const text = readFileSync(join(srcDir, file), 'utf8')
      text.split('\n').forEach((line, i) => {
        if (line.includes("status='cancelled'")) writes.push(`${file}:${i + 1}`)
      })
    }
    expect(writes).toHaveLength(2)
    expect(writes.every((w) => w.startsWith('workflow-repository.ts'))).toBe(true)
  })

  it('行为守卫：requestCancel 不取消 running+dispatched 步骤', () => {
    const { workflow, stepId } = seedSingle(ctx.workflows)
    dispatchInFlight(ctx, workflow.workflowId, stepId) // running + dispatched
    ctx.workflows.requestCancel(workflow.workflowId)

    // dispatched 证据（非 confirmed_failed）不满足三元组，步骤保持 running、实例 cancelling
    expect(ctx.workflows.getStep(stepId)!.status).toBe('running')
    expect(ctx.workflows.getWorkflow(workflow.workflowId)!.status).toBe('cancelling')
  })

  it('G11 产物满足三元组：cancelled 步骤的最终 attempt 必为 confirmed_failed 且实例已请求取消', () => {
    const { workflow, stepId } = seedSingle(ctx.workflows)
    const attempt = dispatchInFlight(ctx, workflow.workflowId, stepId)
    executorReport(ctx.storage, ctx.attempts, attempt.attemptId, { state: 'confirmed_failed' })
    ctx.workflows.requestCancel(workflow.workflowId)

    const step = ctx.workflows.getStep(stepId)!
    const latest = ctx.attempts.listByStep(stepId).at(-1)!
    expect(step.status).toBe('cancelled')
    expect(latest.dispatchState).toBe('confirmed_failed')
    expect(ctx.workflows.getWorkflow(workflow.workflowId)!.cancelRequested).toBe(true)
  })
})

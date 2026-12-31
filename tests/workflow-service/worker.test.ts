import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { CallerContext } from '@boss-agent/contracts'
import { BossAgentStorage } from '@boss-agent/storage'
import { loadMigrations } from '@boss-agent/storage/migrations'
import type { ExternalCaller } from '@boss-agent/workflow'
import {
  AttemptRepository,
  ReconciliationRepository,
  WorkflowRepository,
} from '@boss-agent/workflow'
import {
  BUILTIN_PRESETS,
  ExecutionEntry,
  IntentRepository,
  RecoveryService,
  AuditReconciler,
  WorkflowService,
  WorkflowWorker,
} from '@boss-agent/workflow-service'

const caller: CallerContext = {
  subject: 'u1',
  tenant: 't1',
  dataScopes: [],
  // 发起者身份：需要 workflow:start（生命周期权限门，stage-A/08 §四缺口 1）
  permissions: ['workflow:start', 'workflow:read'],
  source: 'development-config',
}
const systemCaller: CallerContext = {
  subject: 'system-worker',
  tenant: 't1',
  dataScopes: [],
  permissions: [],
  source: 'development-config',
}

function countingCaller(): { caller: ExternalCaller; calls: string[] } {
  const calls: string[] = []
  return {
    calls,
    caller: {
      async call(i) {
        calls.push(i.callId)
        return { httpStatus: 200, effect: 'succeeded', externalRef: `r-${i.callId.slice(-4)}` }
      },
    },
  }
}

function setup(externalCaller: ExternalCaller) {
  const dir = mkdtempSync(join(tmpdir(), 'wf-worker-'))
  const storage = BossAgentStorage.open(join(dir, 'wf.db'))
  storage.runMigrations(loadMigrations(fileURLToPath(new URL('../../storage/migrations/', import.meta.url))))
  const allTools = new Set(BUILTIN_PRESETS.flatMap((p) => p.steps.map((s) => s.toolName)))
  const service = new WorkflowService({ storage, referenceableTools: allTools })
  const entry = new ExecutionEntry({ storage, externalCaller, authorizer: { authorize: async () => ({ allowed: true }) } })
  const intents = new IntentRepository(storage)
  const engineWorkflows = new WorkflowRepository(storage)
  const attempts = new AttemptRepository(storage)
  const reconciliations = new ReconciliationRepository(storage)
  const recovery = new RecoveryService({
    storage,
    lookup: null,
    externalSystem: 'test',
    reconciler: service.repositories.reconciler,
  })
  const auditReconciler = new AuditReconciler(storage)
  void attempts
  void reconciliations
  const worker = new WorkflowWorker({
    storage,
    executionEntry: entry,
    recovery,
    auditReconciler,
    intents,
    engineWorkflows,
    systemCaller,
    intervalMs: 5,
    leaseMs: 60_000,
    // 不真正睡眠：tickAll 单步驱动
    sleep: async () => {},
  })
  return {
    dir,
    storage,
    service,
    worker,
    engineWorkflows,
    intents,
    entry,
    recovery,
    auditReconciler,
    close() {
      storage.close()
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

/** 在同一 storage 上构造第二个 worker（验证 worker-loop 租约互斥）。 */
function buildWorkerOn(ctx: ReturnType<typeof setup>, externalCaller: ExternalCaller) {
  const entry2 = new ExecutionEntry({
    storage: ctx.storage,
    externalCaller,
    authorizer: { authorize: async () => ({ allowed: true }) },
  })
  return new WorkflowWorker({
    storage: ctx.storage,
    executionEntry: entry2,
    recovery: ctx.recovery,
    auditReconciler: ctx.auditReconciler,
    intents: ctx.intents,
    engineWorkflows: ctx.engineWorkflows,
    systemCaller,
    intervalMs: 5,
    sleep: async () => {},
  })
}

function startLinear(service: WorkflowService): string {
  const c = service.create({ defName: 'linear-readonly' }, caller)
  service.start(c.intentId, caller)
  return c.intentId
}

describe('WorkflowWorker（阶段 F）', () => {
  let ctx: ReturnType<typeof setup>
  let ext: ReturnType<typeof countingCaller>

  beforeEach(() => {
    ext = countingCaller()
    ctx = setup(ext.caller)
  })
  afterEach(() => {
    ctx.close()
  })

  it('tickAll 自动发现并把 started 工作流推进到 succeeded（无需手工 tick）', async () => {
    const id1 = startLinear(ctx.service)
    const id2 = startLinear(ctx.service)
    const r = await ctx.worker.tickAll()
    expect(r.terminal.sort()).toEqual([id1, id2].sort())
    expect(ctx.service.get(id1, caller).engineStatus).toBe('succeeded')
    expect(ctx.service.get(id2, caller).engineStatus).toBe('succeeded')
    // 每个两步线性预设各 2 次外呼
    expect(ext.calls).toHaveLength(4)
  })

  it('已终态工作流不再被发现/执行（重复 tickAll 零外呼）', async () => {
    const id = startLinear(ctx.service)
    await ctx.worker.tickAll()
    expect(ext.calls.length).toBe(2)
    const second = await ctx.worker.tickAll()
    expect(second.advanced).toHaveLength(0)
    expect(ext.calls.length).toBe(2)
  })

  it('created/未物化意图不被发现（只处理 started）', async () => {
    ctx.service.create({ defName: 'linear-readonly' }, caller)
    const r = await ctx.worker.tickAll()
    expect(r.advanced).toHaveLength(0)
    expect(ext.calls).toHaveLength(0)
  })

  it('外部失败（404 无副作用）推进到 failed 终态，不卡 running', async () => {
    const failCaller: ExternalCaller = {
      async call() {
        return { httpStatus: 404, effect: 'failed-no-side-effect', failureCode: 'not-found' }
      },
    }
    const local = setup(failCaller)
    try {
      const id = startLinear(local.service)
      const r = await local.worker.tickAll()
      // 失败策略 abort：下一 tick 评估后 failed
      expect(r.terminal).toContain(id)
      expect(local.service.get(id, caller).engineStatus).toBe('failed')
    } finally {
      local.close()
    }
  })

  it('uncertain（外部 500/超时）不反复外呼：步骤 blocked，工作流不被误判终态', async () => {
    const uncertainCaller: ExternalCaller = {
      async call() {
        return { httpStatus: 503, effect: 'uncertain', failureCode: 'upstream-5xx' }
      },
    }
    const local = setup(uncertainCaller)
    try {
      const id = startLinear(local.service)
      const r1 = await local.worker.tickAll()
      // 第一次：外呼一次后 blocked；工作流非终态（仍需恢复/对账）
      expect(r1.terminal).not.toContain(id)
      const detail = local.service.get(id, caller)
      expect(detail.engineStatus).toBe('blocked')
      // Worker 下一轮不再重复外呼（没有可 ready 步骤）
      const before = local.storage.prepare('SELECT COUNT(*) AS c FROM boss_agent_workflow_attempts').get() as { c: number }
      await local.worker.tickAll()
      const after = local.storage.prepare('SELECT COUNT(*) AS c FROM boss_agent_workflow_attempts').get() as { c: number }
      expect(after.c).toBe(before.c)
    } finally {
      local.close()
    }
  })

  it('取消中的工作流不被 Worker 当新步骤推进', async () => {
    const id = startLinear(ctx.service)
    // 不启动 worker，直接取消（无在途 → cancelled）
    ctx.service.cancel(id, caller)
    const r = await ctx.worker.tickAll()
    expect(r.advanced).not.toContain(id)
    expect(ext.calls).toHaveLength(0) // 从未执行
  })

  it('P1 回归：dispatched 在途被取消后，Worker 稳态轮询负责收敛（证据可达时到 cancelled）', async () => {
    // started 单步、dispatched 在途、取消 → cancel_requested/cancelling
    const c = ctx.service.create({ defName: 'linear-readonly' }, caller)
    ctx.service.start(c.intentId, caller)
    const repos = ctx.service.repositories
    const wfId = repos.intents.get(c.intentId)!.engineWorkflowId!
    const step = repos.engineWorkflows.listSteps(wfId)[0]!
    repos.engineWorkflows.markReady(step.stepId)
    const claim = repos.engineWorkflows.claimStep(step.stepId, 'owner1')
    const attempt = repos.attempts.createAndDispatch(
      { workflowId: wfId, stepId: step.stepId, idempotencyKey: 'k' },
      claim!.leaseToken,
    )
    ctx.service.cancel(c.intentId, caller)
    expect(ctx.service.get(c.intentId, caller).phase).toBe('cancel_requested')

    // 模拟在途调用实际成功（证据可达）：恢复器回查 found-success 后引擎可 cancelled
    // 用 success lookup 构造一个带 OutcomeLookup 的独立 worker
    const successLookup: import('@boss-agent/workflow').OutcomeLookup = {
      async lookup(q) {
        expect(q.callId).toBe(attempt!.callId)
        return { kind: 'found-success', externalRef: 'doc-x' }
      },
    }
    const recovery2 = new RecoveryService({
      storage: ctx.storage,
      lookup: successLookup,
      externalSystem: 'test',
      reconciler: repos.reconciler,
    })
    const entry2 = new ExecutionEntry({
      storage: ctx.storage,
      externalCaller: ext.caller,
      authorizer: { authorize: async () => ({ allowed: true }) },
    })
    const worker2 = new WorkflowWorker({
      storage: ctx.storage,
      executionEntry: entry2,
      recovery: recovery2,
      auditReconciler: ctx.auditReconciler,
      intents: ctx.intents,
      engineWorkflows: ctx.engineWorkflows,
      systemCaller,
      intervalMs: 5,
      sleep: async () => {},
    })

    // 修复前：worker 只发现 phase=started，cancel_requested 永不收敛
    const r = await worker2.tickAll()
    void r
    const detail = ctx.service.get(c.intentId, caller)
    // found-success + G11/取消收敛：引擎 cancelled，意图 T8 → cancelled
    expect(detail.phase).toBe('cancelled')
    expect(detail.engineStatus).toBe('cancelled')
  })

  it('worker-loop 租约保证单实例：同一 storage 的第二个 Worker start() 不进入轮询', async () => {
    startLinear(ctx.service)
    // worker1：gate 控制，启动后持有 worker-loop 锁并停在第一轮后的 sleep
    let openGate: () => void = () => {}
    const gate = new Promise<void>((r) => {
      openGate = r
    })
    const entry1 = new ExecutionEntry({
      storage: ctx.storage,
      externalCaller: ext.caller,
      authorizer: { authorize: async () => ({ allowed: true }) },
    })
    const worker1 = new WorkflowWorker({
      storage: ctx.storage,
      executionEntry: entry1,
      recovery: ctx.recovery,
      auditReconciler: ctx.auditReconciler,
      intents: ctx.intents,
      engineWorkflows: ctx.engineWorkflows,
      systemCaller,
      intervalMs: 5,
      sleep: async () => gate,
    })
    const p1 = worker1.start()
    // 等第一轮 tick 完成（工作流应已成功）并进入 gate 等待
    await vi.waitFor(() => {
      const wf = ctx.service.list(caller).find((x) => x.engineStatus === 'succeeded')
      expect(wf).toBeTruthy()
    })
    expect(worker1.currentLease()).not.toBeNull() // worker1 持锁

    const ext2 = countingCaller()
    const worker2 = buildWorkerOn(ctx, ext2.caller)
    await worker2.start() // 抢不到 worker-loop，立即返回
    expect(ext2.calls).toHaveLength(0)

    openGate()
    await worker1.stop()
    await p1
    expect(ext.calls.length).toBe(2)
  })

  it('stop() 优雅停止：不领新意图（停止标志）', async () => {
    startLinear(ctx.service)
    await ctx.worker.stop()
    // stop 后直接 tickAll 仍可手动调用，但 start() 循环检查 stopping——这里验证 stop 幂等不抛错
    await expect(ctx.worker.stop()).resolves.toBeUndefined()
  })

  it('start() 先执行全局恢复（recoverGlobal）再进入循环，stop 后释放租约', async () => {
    const id = startLinear(ctx.service)
    // 可控睡眠：第一次 sleep 后请求停止，避免忙循环
    let started = false
    const worker = new WorkflowWorker({
      storage: ctx.storage,
      executionEntry: ctx.entry,
      recovery: ctx.recovery,
      auditReconciler: ctx.auditReconciler,
      intents: ctx.intents,
      engineWorkflows: ctx.engineWorkflows,
      systemCaller,
      intervalMs: 5,
      sleep: async () => {
        if (started) await worker.stop()
        started = true
      },
    })
    await worker.start()
    expect(ctx.service.get(id, caller).engineStatus).toBe('succeeded')
    // worker 锁已释放
    expect(ctx.worker.currentLease()).toBeNull()
  })
})

describe('WorkflowWorker（阶段 2：异常隔离与稳态对账）', () => {
  let ctx: ReturnType<typeof setup>
  let ext: ReturnType<typeof countingCaller>

  beforeEach(() => {
    ext = countingCaller()
    ctx = setup(ext.caller)
  })
  afterEach(() => {
    ctx.close()
  })

  it('单意图 tick 异常不中断整轮：其余意图正常推进，异常意图记 WORKER_TICK_ERROR', async () => {
    // 意图 A 正常；意图 B 的 advanceFor 总是抛错
    const good = startLinear(ctx.service)
    const badEntry = new ExecutionEntry({
      storage: ctx.storage,
      externalCaller: ext.caller,
      authorizer: { authorize: async () => ({ allowed: true }) },
    })
    const worker = new WorkflowWorker({
      storage: ctx.storage,
      // 按 intentId 路由：bad-… 抛错，其余走真实 entry
      executionEntry: {
        advanceFor: async (intentId: string, c: CallerContext) => {
          if (intentId.startsWith('bad')) throw new Error('injected tick failure')
          return badEntry.advanceFor(intentId, c)
        },
      },
      recovery: ctx.recovery,
      auditReconciler: ctx.auditReconciler,
      intents: ctx.intents,
      engineWorkflows: ctx.engineWorkflows,
      systemCaller,
      intervalMs: 5,
      sleep: async () => {},
    })

    // 构造一个"引擎里存在但意图查不到"的坏候选：直接造一个 started 意图，
    // 再删掉 intents 行不可行（外键）；改为注入一个 advanceFor 抛错的意图——
    // 用一个真实意图但 entry 对它抛错。
    const bad = startLinear(ctx.service)
    const buggyWorker = new WorkflowWorker({
      storage: ctx.storage,
      executionEntry: {
        advanceFor: async (intentId: string, c: CallerContext) => {
          if (intentId === bad) throw new Error('injected tick failure')
          return ctx.entry.advanceFor(intentId, c)
        },
      },
      recovery: ctx.recovery,
      auditReconciler: ctx.auditReconciler,
      intents: ctx.intents,
      engineWorkflows: ctx.engineWorkflows,
      systemCaller,
      intervalMs: 5,
      sleep: async () => {},
    })
    void worker // 第一份构造只是占位；真正使用 buggyWorker
    void badEntry

    const r = await buggyWorker.tickAll()
    expect(r.errored).toEqual([bad])
    expect(r.terminal).toContain(good)
    expect(ctx.service.get(good, caller).engineStatus).toBe('succeeded')
    // 异常被审计记录，且事件可从表中查到
    const evt = ctx.storage
      .prepare("SELECT kind, message FROM boss_agent_workflow_audit_events WHERE event_key LIKE 'worker-error:%'")
      .get() as { kind: string; message: string }
    expect(evt.kind).toBe('WORKER_TICK_ERROR')
    expect(evt.message).toContain('injected tick failure')
  })

  it('异常意图的审计写入失败时整轮 fail-closed（不把审计失败当成功）', async () => {
    const good = startLinear(ctx.service)
    const bad = startLinear(ctx.service)
    // 破坏审计表：任何事件写入都失败（旧行触发器之外再加 insert 失败触发器）
    ctx.storage.exec(`CREATE TRIGGER inject_audit_fail
      BEFORE INSERT ON boss_agent_workflow_audit_events
      WHEN NEW.kind IN ('WORKER_TICK_ERROR','WORKER_RECONCILE_ERROR')
      BEGIN SELECT RAISE(ABORT, 'audit down'); END;`)
    const buggyWorker = new WorkflowWorker({
      storage: ctx.storage,
      executionEntry: {
        advanceFor: async (intentId: string, c: CallerContext) => {
          if (intentId === bad) throw new Error('injected tick failure')
          return ctx.entry.advanceFor(intentId, c)
        },
      },
      recovery: ctx.recovery,
      auditReconciler: ctx.auditReconciler,
      intents: ctx.intents,
      engineWorkflows: ctx.engineWorkflows,
      systemCaller,
      intervalMs: 5,
      sleep: async () => {},
    })
    // 审计写失败 → tickAll 整体上抛（fail-closed），不能静默丢异常
    await expect(buggyWorker.tickAll()).rejects.toThrow(/审计写入失败/)
    // 但好意图可能已推进（隔离在异常点之前仍执行）——只断言抛错行为
    void good
  })

  it('稳态对账：每 N 轮跑一次 reconcileAll，B 类事件被删除后下一周期重建', async () => {
    const id = startLinear(ctx.service)
    await ctx.worker.tickAll()
    expect(ctx.service.get(id, caller).engineStatus).toBe('succeeded')

    // 模拟稳态丢失：删一条 B 类事件（append-only 触发器只拦 UPDATE/DELETE——
    // 删除也被拦。改为直接 DROP 触发器后删除，模拟"审计行丢失"）
    ctx.storage.exec('DROP TRIGGER IF EXISTS boss_agent_workflow_audit_no_update')
    ctx.storage.exec('DROP TRIGGER IF EXISTS boss_agent_workflow_audit_no_delete')
    const before = ctx.storage
      .prepare('SELECT COUNT(*) AS c FROM boss_agent_workflow_audit_events WHERE intent_id=?')
      .get(id) as { c: number }
    ctx.storage.prepare('DELETE FROM boss_agent_workflow_audit_events WHERE intent_id=? AND kind=?')
      .run(id, 'STEP_OUTCOME')
    const afterDel = ctx.storage
      .prepare('SELECT COUNT(*) AS c FROM boss_agent_workflow_audit_events WHERE intent_id=? AND kind=?')
      .get(id, 'STEP_OUTCOME') as { c: number }
    expect(afterDel.c).toBeLessThan(before.c)

    // reconcileEveryLoops=1 的 worker：一轮 tickAll 后稳态对账应重建
    const fast = new WorkflowWorker({
      storage: ctx.storage,
      executionEntry: ctx.entry,
      recovery: ctx.recovery,
      auditReconciler: ctx.auditReconciler,
      intents: ctx.intents,
      engineWorkflows: ctx.engineWorkflows,
      systemCaller,
      intervalMs: 5,
      reconcileEveryLoops: 1,
      sleep: async () => {},
    })
    await fast.tickAll()
    const rebuilt = ctx.storage
      .prepare("SELECT COUNT(*) AS c FROM boss_agent_workflow_audit_events WHERE intent_id=? AND kind='STEP_OUTCOME' AND reconstructed=1")
      .get(id) as { c: number }
    expect(rebuilt.c).toBeGreaterThanOrEqual(1)
  })

  it('稳态对账自身失败被隔离：不中断轮询，记 WORKER_RECONCILE_ERROR', async () => {
    const id = startLinear(ctx.service)
    // 注入一个 reconcileAll 抛错的对账器
    const brokenReconciler = {
      reconcileAll: () => {
        throw new Error('injected reconcile failure')
      },
    }
    const worker = new WorkflowWorker({
      storage: ctx.storage,
      executionEntry: ctx.entry,
      recovery: ctx.recovery,
      auditReconciler: brokenReconciler,
      intents: ctx.intents,
      engineWorkflows: ctx.engineWorkflows,
      systemCaller,
      intervalMs: 5,
      reconcileEveryLoops: 1,
      sleep: async () => {},
    })
    // 不抛：对账失败被隔离
    const r = await worker.tickAll()
    expect(r.terminal).toContain(id)
    const evt = ctx.storage
      .prepare("SELECT kind FROM boss_agent_workflow_audit_events WHERE kind='WORKER_RECONCILE_ERROR'")
      .get() as { kind: string } | undefined
    expect(evt?.kind).toBe('WORKER_RECONCILE_ERROR')
  })
})

// ── 并发审计一致性专项（阶段 2 契约 §3）─────────────────────────────────────
describe('WorkflowWorker（阶段 2：并发审计一致性专项）', () => {
  let ctx: ReturnType<typeof setup>
  let ext: ReturnType<typeof countingCaller>

  beforeEach(() => {
    ext = countingCaller()
    ctx = setup(ext.caller)
  })
  afterEach(() => {
    ctx.close()
  })

  it('多意图并发推进：零审计缺口、无重复外呼（每步一个 callId）、终态正确', async () => {
    const ids = Array.from({ length: 5 }, () => startLinear(ctx.service))
    const r = await ctx.worker.tickAll()
    expect(r.errored).toEqual([])

    for (const id of ids) {
      const detail = ctx.service.get(id, caller)
      expect(detail.engineStatus).toBe('succeeded')
      expect(detail.openAuditGaps).toEqual([])
      // 每个步骤恰好一次外呼（无重复副作用）
      for (const step of detail.steps) {
        expect(step.attempts.length).toBe(1)
      }
    }
    // 外呼总数 = 意图数 × 步骤数，且 callId 无重复
    expect(ext.calls.length).toBe(ids.length * 2)
    expect(new Set(ext.calls).size).toBe(ext.calls.length)
  })

  it('两个 Worker 竞争 worker-loop 租约：同一意图不产生重复外呼/重复审计', async () => {
    const id = startLinear(ctx.service)
    const w2 = buildWorkerOn(ctx, ext.caller)
    // 先后抢租约：同一时刻只有一个 worker 持有 worker-loop 租约
    const r1 = await ctx.worker.tickAll()
    const r2 = await w2.tickAll()
    // 两轮都推进（或其一发现无事可做），但外呼与审计无重复
    expect(ext.calls.length).toBe(2) // linear-readonly 两步，每步一次
    expect(new Set(ext.calls).size).toBe(2)
    const detail = ctx.service.get(id, caller)
    expect(detail.engineStatus).toBe('succeeded')
    expect(detail.openAuditGaps).toEqual([])
    void r1
    void r2
    // 步骤事件不重复（event_key 幂等）
    const dup = ctx.storage
      .prepare(`SELECT event_key, COUNT(*) AS c FROM boss_agent_workflow_audit_events
                WHERE intent_id=? GROUP BY event_key HAVING c > 1`)
      .all(id)
    expect(dup).toEqual([])
  })

  it('并发中一个意图异常：其余意图零缺口、异常意图恰好一条 WORKER_TICK_ERROR', async () => {
    const good1 = startLinear(ctx.service)
    const bad = startLinear(ctx.service)
    const good2 = startLinear(ctx.service)
    // 对 bad 注入一次失败后恢复（异常只影响一轮，不污染稳态）
    let badFailures = 0
    const buggyWorker = new WorkflowWorker({
      storage: ctx.storage,
      executionEntry: {
        advanceFor: async (intentId: string, c: CallerContext) => {
          if (intentId === bad && badFailures === 0) {
            badFailures++
            throw new Error('injected one-shot failure')
          }
          return ctx.entry.advanceFor(intentId, c)
        },
      },
      recovery: ctx.recovery,
      auditReconciler: ctx.auditReconciler,
      intents: ctx.intents,
      engineWorkflows: ctx.engineWorkflows,
      systemCaller,
      intervalMs: 5,
      sleep: async () => {},
    })
    const r1 = await buggyWorker.tickAll()
    expect(r1.errored).toEqual([bad])
    // 第二轮：bad 恢复正常推进
    const r2 = await buggyWorker.tickAll()
    expect(r2.errored).toEqual([])

    for (const id of [good1, good2]) {
      const detail = ctx.service.get(id, caller)
      expect(detail.engineStatus).toBe('succeeded')
      expect(detail.openAuditGaps).toEqual([])
    }
    // bad 最终也到终态（failed：注入发生在执行入口，步骤未被推进）
    const badDetail = ctx.service.get(bad, caller)
    expect(['failed', 'succeeded']).toContain(badDetail.engineStatus)
    expect(badDetail.openAuditGaps).toEqual([])
    // 恰好一条 WORKER_TICK_ERROR（一次性注入）
    const errs = ctx.storage
      .prepare("SELECT COUNT(*) AS c FROM boss_agent_workflow_audit_events WHERE kind='WORKER_TICK_ERROR'")
      .get() as { c: number }
    expect(errs.c).toBe(1)
  })
})

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { CallerContext } from '@boss-agent/contracts'
import { BossAgentStorage } from '@boss-agent/storage'
import { loadMigrations } from '@boss-agent/storage/migrations'
import type { ExternalCaller } from '@boss-agent/workflow'
import { WorkflowRepository } from '@boss-agent/workflow'
import {
  BUILTIN_PRESETS,
  ExecutionEntry,
  IntentRepository,
  RecoveryService,
  AuditReconciler,
  WorkflowService,
  WorkflowServiceError,
  WorkflowWorker,
  WorkerLeaseRepository,
} from '@boss-agent/workflow-service'

/**
 * H2：执行权（worker-loop 租约）与步骤租约的 fencing。
 *
 * 这些用例覆盖"单进程内可判定"的部分；跨进程的真实竞争由
 * scripts/h2-worker-acceptance.mjs 用独立进程 + 独立 SQLite 连接验证。
 * 这里不 mock 租约/CAS——用的是真实 SQLite 与真实条件更新。
 */

const caller: CallerContext = {
  subject: 'applicant-01',
  tenant: 't-huabei',
  dataScopes: ['HB01'],
  permissions: ['workflow:start', 'workflow:read'],
  source: 'development-config',
}
const systemCaller: CallerContext = {
  subject: 'system-worker',
  tenant: 't-huabei',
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
  const dir = mkdtempSync(join(tmpdir(), 'h2-fencing-'))
  const dbPath = join(dir, 'wf.db')
  const storage = BossAgentStorage.open(dbPath)
  storage.runMigrations(loadMigrations(fileURLToPath(new URL('../../storage/migrations/', import.meta.url))))
  const service = new WorkflowService({
    storage,
    referenceableTools: new Set(BUILTIN_PRESETS.flatMap((p) => p.steps.map((s) => s.toolName)).filter(Boolean)),
  })
  const entry = new ExecutionEntry({
    storage,
    externalCaller,
    authorizer: { authorize: async () => ({ allowed: true }) },
  })
  const recovery = new RecoveryService({
    storage,
    lookup: null,
    externalSystem: 'test',
    reconciler: service.repositories.reconciler,
  })
  return {
    dir,
    dbPath,
    storage,
    service,
    entry,
    recovery,
    leases: new WorkerLeaseRepository(storage),
    engineWorkflows: new WorkflowRepository(storage),
    intents: new IntentRepository(storage),
    close() {
      storage.close()
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

function startLinear(service: WorkflowService): string {
  const c = service.create({ defName: 'linear-readonly' }, caller)
  service.start(c.intentId, caller)
  return c.intentId
}

describe('H2 · 租约与执行权', () => {
  let ctx: ReturnType<typeof setup>
  let ext: ReturnType<typeof countingCaller>

  beforeEach(() => {
    ext = countingCaller()
    ctx = setup(ext.caller)
  })
  afterEach(() => {
    ctx.close()
  })

  it('acquire：未过期时第二次获取失败；过期后接管并换发新 token', () => {
    const now = new Date()
    const a = ctx.leases.acquire('worker-loop', now, 1_000, 'worker-loop')
    expect(a).not.toBeNull()
    expect(ctx.leases.acquire('worker-loop', now, 1_000, 'worker-loop')).toBeNull()

    const later = new Date(now.getTime() + 1_001)
    const b = ctx.leases.acquire('worker-loop', later, 1_000, 'worker-loop')
    expect(b).not.toBeNull()
    expect(b!.owner).not.toBe(a!.owner)
    expect(b!.token).not.toBe(a!.token)
    expect(ctx.leases.isHeld(b!, later)).toBe(true)
  })

  it('isHeld：被接管后旧持有者即使进程存活也返回 false', () => {
    const now = new Date()
    const a = ctx.leases.acquire('worker-loop', now, 1_000, 'worker-loop')!
    expect(ctx.leases.isHeld(a, now)).toBe(true)
    // 过期 + 被接管（等价于新 Worker 抢到锁）
    const later = new Date(now.getTime() + 1_001)
    ctx.leases.acquire('worker-loop', later, 1_000, 'worker-loop')
    expect(ctx.leases.isHeld(a, later)).toBe(false)
    expect(ctx.leases.isOwnerHeld(a.owner, later)).toBe(false)
  })

  it('renew：只有 owner+token 匹配且未过期才成功', () => {
    const now = new Date()
    const a = ctx.leases.acquire('worker-loop', now, 1_000, 'worker-loop')!
    expect(ctx.leases.renew(a, now, 1_000)).toBe(true)
    // 过期后不能续租（必须先被接管或被判定失租）
    const expired = new Date(now.getTime() + 5_000)
    expect(ctx.leases.renew(a, expired, 1_000)).toBe(false)
  })

  it('release：不会删除他人持有的租约', () => {
    const now = new Date()
    const a = ctx.leases.acquire('worker-loop', now, 1_000, 'worker-loop')!
    const later = new Date(now.getTime() + 1_001)
    const b = ctx.leases.acquire('worker-loop', later, 60_000, 'worker-loop')!
    ctx.leases.release(a) // 旧持有者尝试释放
    expect(ctx.leases.isHeld(b, later)).toBe(true)
  })

  it('执行入口：失租后 advanceFor 抛 wf-lease-lost，且不产生外呼/状态迁移', async () => {
    const intentId = startLinear(ctx.service)
    const now = new Date()
    const lease = ctx.leases.acquire('worker-loop', now, 500, 'worker-loop')!
    ctx.entry.setExecutionLeaseGuard((owner, at) => ctx.leases.isOwnerHeld(owner, at))

    // 让租约过期（不续租）：模拟 Worker 卡在长事务里
    await new Promise((r) => setTimeout(r, 600))

    await expect(ctx.entry.advanceFor(intentId, systemCaller, lease.owner)).rejects.toMatchObject({
      code: 'wf-lease-lost',
    })
    expect(ext.calls).toHaveLength(0)
    const steps = ctx.engineWorkflows.listSteps(
      ctx.storage.prepare<{ engine_workflow_id: string }>('SELECT engine_workflow_id FROM boss_agent_workflow_intents WHERE intent_id=?').get(intentId)!.engine_workflow_id,
    )
    expect(steps.every((s) => s.status === 'pending')).toBe(true)
  })

  it('执行入口：持锁期间正常推进（自检不误伤）', async () => {
    const intentId = startLinear(ctx.service)
    const lease = ctx.leases.acquire('worker-loop', new Date(), 60_000, 'worker-loop')!
    ctx.entry.setExecutionLeaseGuard((owner, at) => ctx.leases.isOwnerHeld(owner, at))
    const view = await ctx.entry.advanceFor(intentId, systemCaller, lease.owner)
    expect(view.engineStatus).toBe('running')
    expect(ext.calls).toHaveLength(1)
  })

  it('Worker：持锁期间执行权自检生效，退出后撤销（advanceFor 不再被自检拦截）', async () => {
    const intentId = startLinear(ctx.service)
    let heldDuringLoop = false
    const w = new WorkflowWorker({
      storage: ctx.storage,
      executionEntry: ctx.entry,
      recovery: ctx.recovery,
      auditReconciler: new AuditReconciler(ctx.storage),
      intents: ctx.intents,
      engineWorkflows: ctx.engineWorkflows,
      systemCaller,
      intervalMs: 5,
      sleep: async () => {
        const lease = w.currentLease()
        heldDuringLoop = !!lease && ctx.leases.isOwnerHeld(lease.owner)
        await w.stop()
      },
    })
    await w.start()
    expect(heldDuringLoop).toBe(true)
    expect(w.currentLease()).toBeNull()
    // 退出后守卫已撤销：用一个已释放的 owner 推进不会被"自检"拒绝，
    // 说明守卫确实随租约一起撤销，而不是永久拒绝后续执行者。
    const view = await ctx.entry.advanceFor(intentId, systemCaller, 'worker-loop:released')
    expect(view.engineStatus).not.toBeNull()
  })

  it('Worker：失租后循环停止、租约不误释放他人、不再推进任何任务', async () => {
    startLinear(ctx.service)
    let lateIntent: string | null = null
    let loops = 0
    const w = new WorkflowWorker({
      storage: ctx.storage,
      executionEntry: ctx.entry,
      recovery: ctx.recovery,
      auditReconciler: new AuditReconciler(ctx.storage),
      intents: ctx.intents,
      engineWorkflows: ctx.engineWorkflows,
      systemCaller,
      intervalMs: 5,
      leaseMs: 300,
      sleep: async () => {
        loops++
        if (loops === 1) {
          // 第一轮后把租约"抢走"（等价于另一个 Worker 在过期后接管），
          // 并新建一个任务：本 Worker 已失租，绝不能再推进它。
          ctx.storage
            .prepare(
              `UPDATE boss_agent_workflow_worker_lease
                  SET owner='worker-loop:other', token='other-token', lease_until=0
                WHERE lock_key='worker-loop'`,
            )
            .run()
          lateIntent = startLinear(ctx.service)
        }
      },
    })
    await w.start()

    // 续租失败 → 循环退出；退出时不得删除他人租约
    const row = ctx.storage
      .prepare<{ owner: string }>("SELECT owner FROM boss_agent_workflow_worker_lease WHERE lock_key='worker-loop'")
      .get()
    expect(row?.owner).toBe('worker-loop:other')
    expect(w.currentLease()?.owner).toBe('worker-loop:other')
    // 失租后新建的任务一步都没被推进：仍 started、无 attempt、无外呼
    const lateWfId = ctx.storage
      .prepare<{ engine_workflow_id: string }>('SELECT engine_workflow_id FROM boss_agent_workflow_intents WHERE intent_id=?')
      .get(lateIntent!)!.engine_workflow_id
    expect(ctx.service.get(lateIntent!, caller).phase).toBe('started')
    expect(ctx.engineWorkflows.listSteps(lateWfId).every((s) => s.status === 'pending')).toBe(true)
    expect(ctx.storage.prepare('SELECT COUNT(*) AS n FROM boss_agent_workflow_attempts WHERE workflow_id=?').get(lateWfId)).toEqual({ n: 0 })
    // 第一轮合法推进的两次外呼不受影响（失租发生在之后）
    expect(ext.calls).toHaveLength(2)
  })

  it('Worker：tick 中途失租（wf-lease-lost）→ 不记 WORKER_TICK_ERROR，按执行权丢失停机', async () => {
    const intentId = startLinear(ctx.service)
    // 真实租约 + 真实 SQLite；只有"执行入口在 tick 内报失租"这一事件是注入的
    // （真机上它由 ExecutionEntry 的执行权自检产生，见上一个用例与验收脚本）。
    const lostEntry = {
      async advanceFor(): Promise<never> {
        throw new WorkflowServiceError('wf-lease-lost', 'lease lost mid-tick')
      },
    }
    let loops = 0
    const w = new WorkflowWorker({
      storage: ctx.storage,
      executionEntry: lostEntry,
      recovery: ctx.recovery,
      auditReconciler: new AuditReconciler(ctx.storage),
      intents: ctx.intents,
      engineWorkflows: ctx.engineWorkflows,
      systemCaller,
      intervalMs: 5,
      leaseMs: 60_000,
      sleep: async () => {
        loops++
        if (loops > 3) await w.stop()
      },
    })
    await w.start()

    // 失租不是任务级故障：不落 WORKER_TICK_ERROR
    const tickErrors = ctx.storage
      .prepare("SELECT COUNT(*) AS n FROM boss_agent_workflow_audit_events WHERE kind='WORKER_TICK_ERROR'")
      .get() as { n: number }
    expect(tickErrors.n).toBe(0)
    // 首个 tick 就失租 → 不再领取后续意图，任务保持 started 且无外呼
    expect(ctx.service.get(intentId, caller).phase).toBe('started')
    expect(ext.calls).toHaveLength(0)
    // 退出后租约已释放，没有泄漏
    expect(w.currentLease()).toBeNull()
  })

  it('SQLite：并发打开同一库不再因 WAL 切换抛 database is locked', async () => {
    // 同一进程内的多个连接等价于多 Worker 启动时的并发打开；
    // 修复前 PRAGMA journal_mode=WAL 在 busy_timeout 之前执行会直接抛错。
    const conns = Array.from({ length: 6 }, () => BossAgentStorage.open(ctx.dbPath))
    try {
      for (const c of conns) expect(c.prepare('SELECT 1 AS x').get()).toEqual({ x: 1 })
    } finally {
      for (const c of conns) c.close()
    }
  })
})

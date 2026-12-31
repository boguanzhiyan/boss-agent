import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import type { AddressInfo, Server } from 'node:http'
import type { CallerContext } from '@boss-agent/contracts'
import { signWorkbenchToken } from '@boss-agent/authn-sign-token'
import { createCapabilityServer } from '@boss-agent/capability-api/lib/server.js'
import { composeCapability } from '@boss-agent/capability-api/lib/composition.js'
import type { ResolvedConfig } from '@boss-agent/capability-api/lib/config.js'
import type { CompositionResult } from '@boss-agent/capability-api/lib/composition.js'
import { setAdminRoutingEnabled } from '@boss-agent/capability-api/lib/admin-routes.js'
import { AlertCollector, buildAlertsView } from '@boss-agent/capability-api/lib/admin-alerts.js'
import { AdminStore } from '@boss-agent/capability-api/lib/admin-store.js'
import { buildWorkflowWorker } from '@boss-agent/capability-api/lib/workflow-worker-factory.js'
import type { DebugWorkflowRuntime } from '@boss-agent/capability-api/lib/debug-workflow-runtime.js'
import { WorkerLeaseRepository, WorkflowWorker, IntentRepository, AuditReconciler } from '@boss-agent/workflow-service'
import { WorkflowRepository } from '@boss-agent/workflow'
import type { BossAgentStorage } from '@boss-agent/storage'

/**
 * 阶段六 T7：告警端点与收集器（Spec 03 §4 / 02 US-10/18b/18c/25/26/27/28）。
 *
 * 锁定行为：
 *   - 持久源合成（derivation/gap/stuck/tick 持久记录）全部 SQL 层租户隔离；
 *   - 内存信号租户隔离（唯一例外：worker-lease-stale 全局同形）；
 *   - I-25：worker-tick-error 的持久化合成源（Worker 是独立进程，内存信号
 *     跨进程不可见；持久行 tenant 是服务账号会错标，必须 join intent 取真租户）；
 *   - 收集器：同 key 去重计数、按租户配额、入口集中 sanitize 300 字；
 *   - 健康 L3 驱动 worker-lease-stale 的 upsert/resolved；
 *   - US-25：复用 H3-2 既有推导失败机制（触发器注入），alerts 如实呈现，
 *     第 4/5 次 tick 按既有退避 skip（不改控制流）。
 */
const SECRET = 'dev-workbench-jwt-secret-0123456789abcdef'
const migrationsDir = fileURLToPath(new URL('../../storage/migrations/', import.meta.url))
const HOUR = 3600_000
const MIN = 60_000
const iso = (ms: number) => new Date(ms).toISOString()

function jwtFor(tenant: string, permissions: string[], scopes: string[] = []): string {
  return signWorkbenchToken({
    alg: 'HS256',
    kid: 'k1',
    issuer: 'boss-agent-workbench',
    audience: 'boss-agent-capability-api',
    subject: 'emp-001',
    tenant,
    clientId: 'workbench-backend',
    scopes,
    permissions,
    ttlSeconds: 300,
    secret: SECRET,
  })
}

function baseConfig(overrides: Partial<ResolvedConfig>): ResolvedConfig {
  return {
    mode: 'development',
    host: '127.0.0.1',
    port: 0,
    authnProviderId: 'workbench-jwt',
    jwtIssuer: 'boss-agent-workbench',
    jwtAudience: 'boss-agent-capability-api',
    jwtKeys: { k1: { alg: 'HS256', secret: SECRET } },
    connector: { baseUrl: 'http://127.0.0.1:8787', apiKey: 'dev-mock-key' },
    auditDbPath: '',
    debugWorkflows: true,
    adminApiEnabled: true,
    adminApiIgnored: false,
    warnings: [],
    defaulted: [],
    ...overrides,
  }
}

interface Started {
  app: CompositionResult
  server: Server
  baseUrl: string
  close: () => void
}

async function startComposed(config: ResolvedConfig): Promise<Started> {
  const app = composeCapability(config, migrationsDir)
  const server = createCapabilityServer(
    app.deps,
    { workflow: app.workflow },
    {},
    app.admin ? { admin: app.admin } : {},
  )
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  return { app, server, baseUrl, close: () => { server.close(); app.close() } }
}

async function getJson(baseUrl: string, path: string, token: string | null) {
  const headers: Record<string, string> = {}
  if (token) headers.authorization = `Bearer ${token}`
  const res = await fetch(`${baseUrl}${path}`, { method: 'GET', headers })
  const text = await res.text()
  return { status: res.status, body: text ? (JSON.parse(text) as unknown) : null }
}

type Storage = BossAgentStorage

const systemCaller: CallerContext = {
  subject: 'system-worker',
  tenant: 'dev-tenant',
  dataScopes: [],
  permissions: [],
  source: 'development-config',
}

function businessCaller(tenant: string): CallerContext {
  return {
    subject: `emp-${tenant}`,
    tenant,
    dataScopes: [],
    permissions: ['workflow:start', 'workflow:read'],
    source: 'development-config',
  }
}

function seedIntent(
  storage: Storage,
  opts: { intentId: string; tenant: string; phase?: string; createdAt?: string; engineWorkflowId?: string | null },
): void {
  storage
    .prepare(
      `INSERT INTO boss_agent_workflow_intents
         (intent_id, def_name, def_version, tenant, subject, created_by,
          arguments_hash, phase, engine_workflow_id, created_at, started_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
    )
    .run(
      opts.intentId, 'replenishment', '1.0.0', opts.tenant, 'subject-1', 'emp-001',
      'hash-1', opts.phase ?? 'started', opts.engineWorkflowId ?? null,
      opts.createdAt ?? iso(Date.now()), opts.engineWorkflowId ? iso(Date.now()) : null,
    )
}

function seedInstance(storage: Storage, opts: { workflowId: string; tenant: string; status?: string }): void {
  const ts = iso(Date.now())
  storage
    .prepare(
      `INSERT INTO boss_agent_workflow_instances
         (workflow_id, workflow_def, def_version, subject, tenant, status, created_at, updated_at)
       VALUES (?,?,?,?,?,?,?,?)`,
    )
    .run(opts.workflowId, 'replenishment', '1.0.0', 'subject-1', opts.tenant, opts.status ?? 'running', ts, ts)
}

/** 模拟生产 worker 写入的 tick 错误行（tenant 列=服务账号 dev-tenant，会错标）。 */
function seedTickErrorRow(
  storage: Storage,
  opts: { eventKey: string; intentId: string; occurredAt: string },
): void {
  storage
    .prepare(
      `INSERT INTO boss_agent_workflow_audit_events
         (event_key, intent_id, workflow_id, step_id, call_id, tenant, subject, kind, occurred_at, message)
       VALUES (?,?,?,?,?,?,?,?,?,?)`,
    )
    .run(opts.eventKey, opts.intentId, null, null, null, 'dev-tenant', 'system-worker', 'WORKER_TICK_ERROR', opts.occurredAt, 'injected tick failure')
}

function seedTask(
  storage: Storage,
  opts: { taskId: string; tenant: string; status: string; createdAt: string },
): void {
  storage
    .prepare(
      `INSERT INTO boss_agent_tasks
         (task_id, call_id, root_call_id, session_id, subject, tenant, tool_name,
          status, idempotency_key, failure_reason, created_at, ended_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
    )
    .run(opts.taskId, `call-${opts.taskId}`, `call-${opts.taskId}`, null, 'emp-001', opts.tenant, 'boss_agent_query_stock', opts.status, null, null, opts.createdAt, opts.status === 'running' ? null : opts.createdAt)
}

interface AlertItem {
  kind: string
  tenant: string
  resourceKey: string
  status: string
  count: number
  detail: string
}
type AlertsBody = { data: { items: AlertItem[] } }

const ALERTS = ['admin:alerts:read']

/** 抛错 executionEntry 的假 runtime（工厂接线的端到端验证：onTickError 由工厂注入）。 */
function fakeRuntime(throwFor: (intentId: string) => boolean): DebugWorkflowRuntime {
  return {
    executionEntry: {
      advanceFor: async (intentId: string) => {
        if (throwFor(intentId)) throw new Error('injected tick failure')
        return { terminal: true, tick: { progressed: false } }
      },
    },
    recovery: {
      recoverGlobal: async () => ({}),
      convergeAllCancelRequested: async () => [],
    },
  } as unknown as DebugWorkflowRuntime
}

describe('T7 告警端点与收集器', () => {
  const dirs: string[] = []
  afterEach(() => {
    while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true })
    setAdminRoutingEnabled(false)
  })

  async function started(overrides: Partial<ResolvedConfig> = {}): Promise<{ started: Started; storage: Storage }> {
    const dir = mkdtempSync(join(tmpdir(), 'admin-alerts-'))
    dirs.push(dir)
    const s = await startComposed(baseConfig({ auditDbPath: join(dir, 'a.db'), ...overrides }))
    return { started: s, storage: s.app.workflow.workflowService.repositories.storage as unknown as Storage }
  }

  it('US-26 + US-10/18b：同进程 worker tick 错误 → alerts 可见且按租户隔离（工厂接线）', async () => {
    const { started: s, storage } = await started()
    try {
      seedInstance(storage, { workflowId: 'wf-a', tenant: 'tenant-alpha' })
      seedIntent(storage, { intentId: 'i-a-bad', tenant: 'tenant-alpha', engineWorkflowId: 'wf-a' })
      seedInstance(storage, { workflowId: 'wf-b', tenant: 'tenant-beta' })
      seedIntent(storage, { intentId: 'i-b-bad', tenant: 'tenant-beta', engineWorkflowId: 'wf-b' })

      // 经工厂构造（注入 app.alerts）——验证工厂把 onTickError 接进 WorkerDeps
      const worker = buildWorkflowWorker(storage, fakeRuntime(() => true), {
        systemCaller,
        alerts: s.app.alerts,
      })
      const r = await worker.tickAll()
      expect(r.errored.sort()).toEqual(['i-a-bad', 'i-b-bad'])

      // 持久审计行已落（WORKER_TICK_ERROR）
      const rows = storage
        .prepare("SELECT intent_id FROM boss_agent_workflow_audit_events WHERE kind='WORKER_TICK_ERROR'")
        .all() as Array<{ intent_id: string }>
      expect(rows.map((x) => x.intent_id).sort()).toEqual(['i-a-bad', 'i-b-bad'])

      // tenant-a 只见 i-a-bad（内存+持久合并为一条，计数不重复）
      const a = await getJson(s.baseUrl, '/api/admin/alerts', jwtFor('tenant-alpha', ALERTS))
      expect(a.status).toBe(200)
      const aTick = (a.body as AlertsBody).data.items.filter((x) => x.kind === 'worker-tick-error')
      expect(aTick.map((x) => x.resourceKey)).toEqual(['i-a-bad'])
      expect(aTick[0]!.count).toBe(1)
      expect(JSON.stringify(a.body)).not.toContain('i-b-bad')

      // 内存通道本身的直接断言：onTickError 接缝确实 emit 了（持久合成源
      // 在内存通道被移除时也能让上面的合并断言变绿——必须分开锁定）
      const memA = s.app.alerts.snapshot('tenant-alpha').filter((x) => x.kind === 'worker-tick-error')
      expect(memA.map((x) => x.resourceKey)).toEqual(['i-a-bad'])
      expect(s.app.alerts.snapshot('tenant-beta').filter((x) => x.kind === 'worker-tick-error').map((x) => x.resourceKey))
        .toEqual(['i-b-bad'])

      // BR6（安全复审 B1）：异常原文"injected tick failure"绝不经管理面投影——
      // 内存通道 detail 是固定模板，整个 /alerts 响应都不含原文
      expect(JSON.stringify(a.body)).not.toContain('injected tick failure')
      expect(memA[0]!.detail).not.toContain('injected tick failure')

      // tenant-b 只见自己的
      const b = await getJson(s.baseUrl, '/api/admin/alerts', jwtFor('tenant-beta', ALERTS))
      const bTick = (b.body as AlertsBody).data.items.filter((x) => x.kind === 'worker-tick-error')
      expect(bTick.map((x) => x.resourceKey)).toEqual(['i-b-bad'])
    } finally {
      s.close()
    }
  })

  it('I-25：无内存 emit 时持久合成源仍呈现 tick 错误，且按 intent 行取真实租户', async () => {
    const { started: s, storage } = await started()
    try {
      // 模拟生产拓扑：worker 是另一个进程（本进程 collector 无任何信号），
      // 只有表里的持久行；且行的 tenant 列是服务账号 dev-tenant（错标）。
      seedIntent(storage, { intentId: 'i-a-tick', tenant: 'tenant-alpha', phase: 'started' })
      seedIntent(storage, { intentId: 'i-b-tick', tenant: 'tenant-beta', phase: 'started' })
      seedTickErrorRow(storage, { eventKey: 'worker-error:i-a-tick:1', intentId: 'i-a-tick', occurredAt: iso(Date.now() - HOUR) })
      seedTickErrorRow(storage, { eventKey: 'worker-error:i-a-tick:2', intentId: 'i-a-tick', occurredAt: iso(Date.now() - 30 * 60000) })
      seedTickErrorRow(storage, { eventKey: 'worker-error:i-b-tick:1', intentId: 'i-b-tick', occurredAt: iso(Date.now() - HOUR) })

      const a = await getJson(s.baseUrl, '/api/admin/alerts?kind=worker-tick-error', jwtFor('tenant-alpha', ALERTS))
      const items = (a.body as AlertsBody).data.items
      // dev-tenant 错标没有误导隔离：tenant-alpha 看到 i-a-tick（2 次聚合），看不到 i-b-tick
      expect(items.map((x) => x.resourceKey)).toEqual(['i-a-tick'])
      expect(items[0]!.count).toBe(2)
      expect(items[0]!.tenant).toBe('tenant-alpha')

      const b = await getJson(s.baseUrl, '/api/admin/alerts?kind=worker-tick-error', jwtFor('tenant-beta', ALERTS))
      expect((b.body as AlertsBody).data.items.map((x) => x.resourceKey)).toEqual(['i-b-tick'])
    } finally {
      s.close()
    }
  })

  it('US-25：推导连续失败 → 既有 gap → alerts 呈现；第 4/5 次 tick 按既有退避 skip', async () => {
    const { started: s, storage } = await started()
    try {
      // 真实 service 创建并启动意图（linear-readonly 预置），真实 ExecutionEntry
      const caller = businessCaller('tenant-alpha')
      const created = s.app.workflow.workflowService.create({ defName: 'linear-readonly' }, caller)
      s.app.workflow.workflowService.start(created.intentId, caller)

      // 阻断步骤类推导事件（H3-2 既有注入手法；不阻断 gap/BREAKER/WORKER_TICK_ERROR）
      storage.exec(`CREATE TRIGGER t7_block_derive
        BEFORE INSERT ON boss_agent_workflow_audit_events
        WHEN NEW.kind IN ('ATTEMPT_DISPATCHED','ATTEMPT_RESULT','STEP_OUTCOME','STEP_BLOCKED')
        BEGIN SELECT RAISE(ABORT,'derive down'); END`)

      const runtime = s.app.debugWorkflow!
      // 失败注入与 h32 验收同口径：直调 advanceFor（退避不作用于该路径），
      // 连续 3 次推导失败 → 软阈值开 gap
      for (let i = 0; i < 3; i++) {
        await runtime.executionEntry.advanceFor(created.intentId, systemCaller).catch(() => {})
      }
      const deriv = storage
        .prepare('SELECT consecutive_failures FROM boss_agent_workflow_derivation_state WHERE intent_id=?')
        .get(created.intentId) as { consecutive_failures: number }
      expect(deriv.consecutive_failures).toBe(3)
      const gaps = storage
        .prepare("SELECT reason FROM boss_agent_workflow_audit_gaps WHERE intent_id=? AND status='open'")
        .all(created.intentId) as Array<{ reason: string }>
      expect(gaps.map((g) => g.reason)).toContain('realtime-derivation-failed')

      // alerts 呈现：derivation + gap（tenant-alpha；tenant-beta 不可见）
      const a = await getJson(s.baseUrl, '/api/admin/alerts', jwtFor('tenant-alpha', ALERTS))
      const items = (a.body as AlertsBody).data.items
      const d = items.find((x) => x.kind === 'workflow-realtime-derivation')
      expect(d, 'derivation 告警').toBeDefined()
      expect(d!.count).toBe(3)
      expect(d!.resourceKey).toContain(created.intentId)
      const g = items.find((x) => x.kind === 'workflow-gap-open')
      expect(g, 'gap 告警').toBeDefined()
      const b = await getJson(s.baseUrl, '/api/admin/alerts', jwtFor('tenant-beta', ALERTS))
      expect((b.body as AlertsBody).data.items.filter((x) => x.kind.startsWith('workflow-'))).toHaveLength(0)

      // 第 4/5 次 tick（直调 tickAll，Spec 指定路径）：退避窗口内 skip——
      // 不推进、不记新的 WORKER_TICK_ERROR、推导计数不变（shouldBackOff 生效，
      // 控制流与 H3-2 既有语义一致）
      const worker = buildWorkflowWorker(storage, runtime, { systemCaller, alerts: s.app.alerts })
      const tickErrBefore = (storage.prepare("SELECT COUNT(*) AS c FROM boss_agent_workflow_audit_events WHERE kind='WORKER_TICK_ERROR'").get() as { c: number }).c
      for (let i = 0; i < 2; i++) {
        const r = await worker.tickAll()
        expect(r.errored).not.toContain(created.intentId)
        expect(r.advanced).not.toContain(created.intentId)
      }
      const tickErrAfter = (storage.prepare("SELECT COUNT(*) AS c FROM boss_agent_workflow_audit_events WHERE kind='WORKER_TICK_ERROR'").get() as { c: number }).c
      expect(tickErrAfter).toBe(tickErrBefore)
      const derivAfter = storage
        .prepare('SELECT consecutive_failures FROM boss_agent_workflow_derivation_state WHERE intent_id=?')
        .get(created.intentId) as { consecutive_failures: number }
      expect(derivAfter.consecutive_failures).toBe(3)
    } finally {
      s.close()
    }
  })

  it('US-25 续：退避窗口的 Worker 门禁——窗内 skip、过窗重试（注入时钟前拨）', async () => {
    const { started: s, storage } = await started()
    try {
      // 直接种子：started 意图 + running 实例 + 既有 derivation 失败计数（3=软阈值）。
      // 退避是 Worker 层门禁（shouldBackOff），本用例直验门禁语义；推导计数
      // 增减与"实时成功清除"的 H3-2 语义由 tests/workflow-service/h32-derivation-failure.test.ts
      // 兜底（本阶段不改那套机制，US-25 的"控制流回归"即全量回归该文件）。
      seedInstance(storage, { workflowId: 'wf-r', tenant: 'tenant-alpha' })
      seedIntent(storage, { intentId: 'i-r', tenant: 'tenant-alpha', engineWorkflowId: 'wf-r' })
      storage
        .prepare(
          `INSERT INTO boss_agent_workflow_derivation_state (intent_id, scope, consecutive_failures, first_failed_at, last_failed_at, gap_opened)
           VALUES (?,?,?,?,?,?)`,
        )
        .run('i-r', 'step-events', 3, iso(Date.now() - 10 * MIN), iso(Date.now()), 1)

      const fake = fakeRuntime(() => true)
      // 窗内（last_failed_at=now，退避窗 20s）：skip——不推进、不记 WORKER_TICK_ERROR
      const inWindow = buildWorkflowWorker(storage, fake, { systemCaller, alerts: s.app.alerts })
      const r1 = await inWindow.tickAll()
      expect(r1.errored).not.toContain('i-r')
      expect(r1.advanced).not.toContain('i-r')
      const errs1 = (storage.prepare("SELECT COUNT(*) AS c FROM boss_agent_workflow_audit_events WHERE kind='WORKER_TICK_ERROR'").get() as { c: number }).c
      expect(errs1).toBe(0)

      // 过窗（时钟前拨 10 分钟）：重试——tick 失败记 WORKER_TICK_ERROR 并发内存信号
      const later = new Date(Date.now() + 10 * MIN)
      const pastWindow = new WorkflowWorker({
        storage,
        executionEntry: fake.executionEntry as never,
        recovery: fake.recovery,
        auditReconciler: new AuditReconciler(storage),
        intents: new IntentRepository(storage),
        engineWorkflows: new WorkflowRepository(storage),
        systemCaller,
        now: () => later,
        sleep: async () => {},
        onTickError: (ctx) => s.app.alerts.emit({ kind: 'worker-tick-error', tenant: ctx.tenant, resourceKey: ctx.intentId, detail: 'worker tick 异常（即时信号；异常原文不经管理面投影）', at: later.toISOString() }),
      })
      const r2 = await pastWindow.tickAll(later)
      expect(r2.errored).toContain('i-r')
      const errs2 = (storage.prepare("SELECT COUNT(*) AS c FROM boss_agent_workflow_audit_events WHERE kind='WORKER_TICK_ERROR'").get() as { c: number }).c
      expect(errs2).toBe(1)
      // 内存信号的 tenant 来自 intent 行（tenant-alpha），不是 systemCaller 的 dev-tenant
      const a = await getJson(s.baseUrl, '/api/admin/alerts?kind=worker-tick-error', jwtFor('tenant-alpha', ALERTS))
      expect((a.body as AlertsBody).data.items.map((x) => x.resourceKey)).toEqual(['i-r'])
    } finally {
      s.close()
    }
  })

  it('US-16 告警半：卡住 running 任务出现在 alerts（任务终态后消失）', async () => {
    const { started: s, storage } = await started()
    try {
      seedTask(storage, { taskId: 't-stuck-a', tenant: 'tenant-alpha', status: 'running', createdAt: iso(Date.now() - 10 * MIN) })
      seedTask(storage, { taskId: 't-stuck-b', tenant: 'tenant-beta', status: 'running', createdAt: iso(Date.now() - 10 * MIN) })

      const a = await getJson(s.baseUrl, '/api/admin/alerts?kind=task-stuck-running', jwtFor('tenant-alpha', ALERTS))
      const items = (a.body as AlertsBody).data.items
      expect(items.map((x) => x.resourceKey)).toEqual(['t-stuck-a'])
      expect(items[0]!.detail).toContain('boss_agent_query_stock')

      // 任务转终态 → 信号消失（resolved 语义以表为准）
      storage.prepare("UPDATE boss_agent_tasks SET status='failed', ended_at=? WHERE task_id=?").run(iso(Date.now()), 't-stuck-a')
      const after = await getJson(s.baseUrl, '/api/admin/alerts?kind=task-stuck-running', jwtFor('tenant-alpha', ALERTS))
      expect((after.body as AlertsBody).data.items).toHaveLength(0)
    } finally {
      s.close()
    }
  })

  it('worker-lease-stale：健康 L3 degraded 时 upsert、恢复 resolved；全局同形可见', async () => {
    const { started: s, storage } = await started()
    try {
      // 过期租约 → GET /health → L3 degraded → upsert 内存信号
      new WorkerLeaseRepository(storage as never).acquire('worker-loop', new Date(Date.now() - 40_000), 30_000)
      const h1 = await getJson(s.baseUrl, '/api/admin/health', jwtFor('tenant-alpha', ['admin:health:read']))
      expect((h1.body as { data: { levels: { L3: { status: string } } } }).data.levels.L3.status).toBe('degraded')

      const a = await getJson(s.baseUrl, '/api/admin/alerts?kind=worker-lease-stale', jwtFor('tenant-alpha', ALERTS))
      expect((a.body as AlertsBody).data.items.map((x) => x.resourceKey)).toEqual(['worker-loop'])
      // 全局同形：tenant-beta 同样可见（基础设施信号无业务对象）
      const b = await getJson(s.baseUrl, '/api/admin/alerts?kind=worker-lease-stale', jwtFor('tenant-beta', ALERTS))
      expect((b.body as AlertsBody).data.items).toHaveLength(1)

      // 恢复：释放旧租约 + 新租约 → GET /health → L3 ok → resolved
      storage.prepare('DELETE FROM boss_agent_workflow_worker_lease').run()
      new WorkerLeaseRepository(storage as never).acquire('worker-loop', new Date(), 30_000)
      const h2 = await getJson(s.baseUrl, '/api/admin/health', jwtFor('tenant-alpha', ['admin:health:read']))
      expect((h2.body as { data: { levels: { L3: { status: string } } } }).data.levels.L3.status).toBe('ok')

      const open = await getJson(s.baseUrl, '/api/admin/alerts?kind=worker-lease-stale', jwtFor('tenant-alpha', ALERTS))
      expect((open.body as AlertsBody).data.items).toHaveLength(0)
      const resolved = await getJson(s.baseUrl, '/api/admin/alerts?kind=worker-lease-stale&status=resolved', jwtFor('tenant-alpha', ALERTS))
      expect((resolved.body as AlertsBody).data.items).toHaveLength(1)
    } finally {
      s.close()
    }
  })

  it('US-18c：注入 audit-sink 失败 → 请求 503 零半成品；alerts 出现 audit-sink-failed 且租户隔离', async () => {
    const { started: s } = await started()
    try {
      // 测试接缝：让主管线的 authorized 审计写入抛错（实例属性遮蔽原型方法）
      const audit = s.app.deps.audit as Record<string, unknown>
      const original = audit.authorized
      audit.authorized = () => { throw new Error('injected audit down') }
      try {
        const res = await getJson(
          s.baseUrl,
          '/v1/supply-chain/plants/HB03/materials/M-3003/stock',
          jwtFor('tenant-alpha', ['stock:read'], ['HB03']),
        )
        expect(res.status).toBe(503)
        expect((res.body as { error?: { code?: string } }).error?.code).toBe('audit-unavailable')
        // 零半成品业务数据
        expect(JSON.stringify(res.body)).not.toContain('availableQty')
      } finally {
        audit.authorized = original
      }

      const a = await getJson(s.baseUrl, '/api/admin/alerts?kind=audit-sink-failed', jwtFor('tenant-alpha', ALERTS))
      const items = (a.body as AlertsBody).data.items
      expect(items).toHaveLength(1)
      expect(items[0]!.tenant).toBe('tenant-alpha')
      expect(items[0]!.detail.length).toBeLessThanOrEqual(301)
      // tenant-beta 不可见
      const b = await getJson(s.baseUrl, '/api/admin/alerts?kind=audit-sink-failed', jwtFor('tenant-beta', ALERTS))
      expect((b.body as AlertsBody).data.items).toHaveLength(0)
    } finally {
      s.close()
    }
  })

  it('US-27 重启补水：同库新 collector 实例，持久源信号全部仍在（gap/stuck/derivation/tick）', async () => {
    const { started: s, storage } = await started()
    try {
      // 持久事实：open gap + stuck 任务 + derivation 行 + tick 持久行
      seedIntent(storage, { intentId: 'i-gap', tenant: 'tenant-alpha', phase: 'started' })
      storage
        .prepare(
          `INSERT INTO boss_agent_workflow_audit_gaps (gap_id, intent_id, expected_event_key, scope, reason, detected_at, status)
           VALUES (?,?,?,?,?,?,?)`,
        )
        .run('gap-1', 'i-gap', 'ev-key-1', 'step-events', 'realtime-derivation-failed', iso(Date.now() - HOUR), 'open')
      storage
        .prepare(
          `INSERT INTO boss_agent_workflow_derivation_state (intent_id, scope, consecutive_failures, first_failed_at, last_failed_at, gap_opened)
           VALUES (?,?,?,?,?,?)`,
        )
        .run('i-gap', 'step-events', 4, iso(Date.now() - 2 * HOUR), iso(Date.now() - HOUR), 1)
      seedTask(storage, { taskId: 't-stuck', tenant: 'tenant-alpha', status: 'running', createdAt: iso(Date.now() - 10 * MIN) })
      seedTickErrorRow(storage, { eventKey: 'worker-error:i-gap:9', intentId: 'i-gap', occurredAt: iso(Date.now() - HOUR) })

      // "重启" = 同库新 collector 实例（Spec US-27 的定义，不真起进程）
      const freshCollector = new AlertCollector()
      const store = new AdminStore(storage as never)
      const items = buildAlertsView({
        store,
        collector: freshCollector,
        tenant: 'tenant-alpha',
        status: 'open',
        now: new Date(),
      })
      const kinds = items.map((x) => x.kind).sort()
      expect(kinds).toEqual([
        'task-stuck-running',
        'worker-tick-error',
        'workflow-gap-open',
        'workflow-realtime-derivation',
      ])
    } finally {
      s.close()
    }
  })

  it('US-28 去重：同 key 连续 10 次 → 1 条 open、count=10', async () => {
    const collector = new AlertCollector()
    for (let i = 0; i < 10; i++) {
      collector.emit({
        kind: 'worker-tick-error',
        tenant: 'tenant-alpha',
        resourceKey: 'i-x',
        detail: 'boom',
        at: iso(Date.now() + i * 1000),
      })
    }
    const signals = collector.snapshot('tenant-alpha')
    expect(signals).toHaveLength(1)
    expect(signals[0]!.count).toBe(10)
    expect(signals[0]!.status).toBe('open')
  })

  it('配额按租户：单租户打满 200 不影响他租户；sanitize 截断 300 字并去控制字符', async () => {
    const collector = new AlertCollector({ quotaPerTenant: 3 })
    for (let i = 0; i < 5; i++) {
      collector.emit({ kind: 'worker-tick-error', tenant: 'tenant-a', resourceKey: `i-${i}`, detail: 'x', at: iso(Date.now()) })
    }
    // tenant-a 只收前 3 个（第 4/5 个新 key 被配额丢弃）
    expect(collector.snapshot('tenant-a')).toHaveLength(3)
    // tenant-b 不受 tenant-a 噪声影响
    collector.emit({ kind: 'worker-tick-error', tenant: 'tenant-b', resourceKey: 'i-b', detail: 'x', at: iso(Date.now()) })
    expect(collector.snapshot('tenant-b')).toHaveLength(1)

    // sanitize：换行/制表符清理 + 300 字截断
    collector.emit({
      kind: 'audit-sink-failed',
      tenant: 'tenant-b',
      resourceKey: 'req-1',
      detail: `line1\nline2\t${'y'.repeat(400)}`,
      at: iso(Date.now()),
    })
    const dirty = collector.snapshot('tenant-b').find((s) => s.resourceKey === 'req-1')!
    expect(dirty.detail).not.toContain('\n')
    expect(dirty.detail).not.toContain('\t')
    expect(dirty.detail.length).toBeLessThanOrEqual(301)
  })

  it('alerts 参数值域：status/kind 非法 → 400；缺省 status=open 不含 resolved', async () => {
    const { started: s } = await started()
    try {
      const token = jwtFor('tenant-alpha', ALERTS)
      for (const bad of ['/api/admin/alerts?status=bogus', '/api/admin/alerts?kind=bogus']) {
        const res = await getJson(s.baseUrl, bad, token)
        expect(res.status, bad).toBe(400)
        expect((res.body as { error?: { code?: string } }).error?.code).toBe('invalid-query')
      }
      // tasks 的 status 不受 alerts 值域影响（端点感知解析，互不卡死）
      const tasks = await getJson(s.baseUrl, '/api/admin/tasks?status=running', jwtFor('tenant-alpha', ['admin:tasks:read']))
      expect(tasks.status).toBe(200)
    } finally {
      s.close()
    }
  })

  it('列投影硬断言：alerts 的每条 SQL 无 SELECT *、租户化查询首参 tenant', async () => {
    const { started: s, storage } = await started()
    try {
      seedIntent(storage, { intentId: 'i-p', tenant: 'tenant-alpha', phase: 'started' })
      storage
        .prepare(
          `INSERT INTO boss_agent_workflow_derivation_state (intent_id, scope, consecutive_failures, first_failed_at, last_failed_at, gap_opened)
           VALUES (?,?,?,?,?,?)`,
        )
        .run('i-p', 'step-events', 2, iso(Date.now() - HOUR), iso(Date.now()), 0)

      const calls: Array<{ sql: string; params: readonly unknown[] }> = []
      const original = storage.prepare.bind(storage)
      ;(storage as unknown as { prepare: (sql: string) => unknown }).prepare = (sql: string) => {
        const stmt = original(sql) as { all?: (...p: unknown[]) => unknown; get?: (...p: unknown[]) => unknown }
        const wrap = <T>(name: 'all' | 'get') => {
          const fn = stmt[name] as ((...p: unknown[]) => T) | undefined
          return fn === undefined
            ? undefined
            : (...p: unknown[]) => { calls.push({ sql, params: p }); return fn.apply(stmt, p) }
        }
        return { all: wrap('all'), get: wrap('get') }
      }
      try {
        const res = await getJson(s.baseUrl, '/api/admin/alerts', jwtFor('tenant-alpha', ALERTS))
        expect(res.status).toBe(200)
        const selects = calls.filter((c) => /SELECT/i.test(c.sql))
        expect(selects.length).toBeGreaterThan(0)
        for (const call of selects) {
          expect(call.sql, call.sql).not.toMatch(/SELECT\s+\*/i)
          // 触达业务表的查询必须带 tenant 谓词且首参 caller.tenant
          if (/boss_agent_workflow_derivation_state|boss_agent_workflow_audit_gaps|boss_agent_tasks|boss_agent_workflow_audit_events/.test(call.sql)) {
            expect(call.sql, call.sql).toMatch(/tenant\s*=\s*\?/i)
            expect(call.params[0], call.sql).toBe('tenant-alpha')
          }
        }
      } finally {
        ;(storage as unknown as { prepare: (sql: string) => unknown }).prepare = original
      }
    } finally {
      s.close()
    }
  })
})

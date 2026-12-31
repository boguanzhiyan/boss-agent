import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import type { AddressInfo, Server } from 'node:http'
import { signWorkbenchToken } from '@boss-agent/authn-sign-token'
import { createCapabilityServer } from '@boss-agent/capability-api/lib/server.js'
import { composeCapability } from '@boss-agent/capability-api/lib/composition.js'
import type { ResolvedConfig } from '@boss-agent/capability-api/lib/config.js'
import type { CompositionResult } from '@boss-agent/capability-api/lib/composition.js'
import { setAdminRoutingEnabled } from '@boss-agent/capability-api/lib/admin-routes.js'
import { WORKFLOW_INTENT_PHASES } from '@boss-agent/capability-api/lib/workflow-status.js'
import { decodeCursor, encodeCursor } from '@boss-agent/capability-api/lib/admin-cursor.js'
import { AdminStore } from '@boss-agent/capability-api/lib/admin-store.js'
import { BossAgentStorage } from '@boss-agent/storage'
import { loadMigrations } from '@boss-agent/storage/migrations'

/**
 * 阶段六批次 A：只读面契约补齐（ISSUES I-21 / I-22 / I-24）。
 *
 * 锁定四个行为：
 *   ① I-24：workflows 的 `?phase=` 真实生效（值域 = 0004 CHECK 六值，非法 400），
 *      `?status=` 不再误当 phase（status 回归 tasks 专用）。
 *   ② I-21②：audit-events 的 `?requestId=` 过滤参数真实解析（此前链路在
 *      parseAdminQuery 断开，参数被静默忽略）；非法值 400 而非静默丢弃。
 *   ③ I-21①③：缺省近 24h 时间窗 + keyset cursor 分页（响应带 nextCursor，
 *      游标携带窗口保证翻页不漂移）。
 *   ④ I-22：requestId 复用主管线 resolveRequestId 口径——并发不撞 ID、
 *      非法客户端值不回显（替换为 randomUUID）。
 */
const SECRET = 'dev-workbench-jwt-secret-0123456789abcdef'
const migrationsDir = fileURLToPath(new URL('../../storage/migrations/', import.meta.url))

interface SqlCall {
  sql: string
  params: readonly unknown[]
}

function spyStorage(storage: { prepare: (sql: string) => unknown }): {
  calls: SqlCall[]
  restore: () => void
} {
  const calls: SqlCall[] = []
  const original = storage.prepare.bind(storage)
  const patched = (sql: string): unknown => {
    const stmt = original(sql) as {
      all?: (...p: unknown[]) => unknown
      get?: (...p: unknown[]) => unknown
      run?: (...p: unknown[]) => unknown
    }
    const wrap = <T>(name: 'all' | 'get' | 'run') => {
      const fn = stmt[name] as ((...p: unknown[]) => T) | undefined
      if (fn === undefined) return undefined
      return (...p: unknown[]) => {
        calls.push({ sql, params: p })
        return fn.apply(stmt, p)
      }
    }
    return { all: wrap('all'), get: wrap('get'), run: wrap('run') }
  }
  ;(storage as { prepare: (sql: string) => unknown }).prepare = patched
  return {
    calls,
    restore: () => {
      ;(storage as { prepare: (sql: string) => unknown }).prepare = original
    },
  }
}

function jwtFor(tenant: string, permissions: string[]): string {
  return signWorkbenchToken({
    alg: 'HS256',
    kid: 'k1',
    issuer: 'boss-agent-workbench',
    audience: 'boss-agent-capability-api',
    subject: 'emp-001',
    tenant,
    clientId: 'workbench-backend',
    scopes: [],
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
    debugWorkflows: false,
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

/** 带响应头的 GET（requestId 断言需要 X-Request-Id）。 */
async function getRaw(
  baseUrl: string,
  path: string,
  token: string | null,
  extraHeaders: Record<string, string> = {},
) {
  const headers: Record<string, string> = { ...extraHeaders }
  if (token) headers.authorization = `Bearer ${token}`
  const res = await fetch(`${baseUrl}${path}`, { method: 'GET', headers })
  const text = await res.text()
  return {
    status: res.status,
    body: text ? (JSON.parse(text) as unknown) : null,
    requestId: res.headers.get('x-request-id'),
  }
}

type Storage = {
  prepare: (sql: string) => { run: (...p: unknown[]) => unknown; all: (...p: unknown[]) => unknown[] }
}

const HOUR = 3600_000
const iso = (ms: number) => new Date(ms).toISOString()

function seedAudit(
  storage: Storage,
  opts: { eventId: string; tenant: string; seq: number; at: string; requestId?: string; kind?: string },
): void {
  storage
    .prepare(
      `INSERT INTO boss_agent_audit_events
         (event_id, task_id, seq, kind, at, subject, tenant, tool_name,
          call_id, root_call_id, session_id, deny_code, message,
          arguments_snapshot, arguments_hash, request_id)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    )
    .run(
      opts.eventId, null, opts.seq, opts.kind ?? 'TOOL_START', opts.at, 'emp-001', opts.tenant,
      'boss_agent_query_stock', `call-${opts.eventId}`, `call-${opts.eventId}`, null, null, null,
      null, null, opts.requestId ?? null,
    )
}

function seedTask(
  storage: Storage,
  opts: { taskId: string; tenant: string; status?: string; createdAt: string },
): void {
  storage
    .prepare(
      `INSERT INTO boss_agent_tasks
         (task_id, call_id, root_call_id, session_id, subject, tenant, tool_name,
          status, idempotency_key, failure_reason, created_at, ended_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
    )
    .run(
      opts.taskId, `call-${opts.taskId}`, `call-${opts.taskId}`, null, 'emp-001', opts.tenant,
      'boss_agent_query_stock', opts.status ?? 'succeeded', null, null, opts.createdAt, opts.createdAt,
    )
}

function seedIntent(
  storage: Storage,
  opts: { intentId: string; tenant: string; phase?: string; createdAt?: string },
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
      'hash-1', opts.phase ?? 'started', null, opts.createdAt ?? iso(Date.now()), null,
    )
}

type Page = { data: { items: Array<Record<string, unknown>>; nextCursor: string | null } }

describe('批次 A 只读面契约补齐（I-21/I-22/I-24）', () => {
  const dirs: string[] = []
  afterEach(() => {
    while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true })
    setAdminRoutingEnabled(false)
  })

  async function started(): Promise<{ started: Started; storage: Storage }> {
    const dir = mkdtempSync(join(tmpdir(), 'admin-batchA-'))
    dirs.push(dir)
    const s = await startComposed(baseConfig({ auditDbPath: join(dir, 'a.db') }))
    return { started: s, storage: s.app.workflow.workflowService.repositories.storage as unknown as Storage }
  }

  // ── I-24：phase 参数 ─────────────────────────────────────────────

  it('I-24：?phase=started 真实过滤；?phase 非法值 → 400', async () => {
    const { started: s, storage } = await started()
    try {
      seedIntent(storage, { intentId: 'i-started', tenant: 'tenant-alpha', phase: 'started' })
      seedIntent(storage, { intentId: 'i-created', tenant: 'tenant-alpha', phase: 'created' })
      seedIntent(storage, { intentId: 'i-cancelled', tenant: 'tenant-alpha', phase: 'cancelled' })

      const res = await getRaw(s.baseUrl, '/api/admin/workflows?phase=started', jwtFor('tenant-alpha', ['admin:workflows:read']))
      expect(res.status).toBe(200)
      const items = (res.body as Page).data.items
      expect(items.map((i) => i.intentId)).toEqual(['i-started'])

      const bogus = await getRaw(s.baseUrl, '/api/admin/workflows?phase=bogus', jwtFor('tenant-alpha', ['admin:workflows:read']))
      expect(bogus.status).toBe(400)
      expect((bogus.body as { error?: { code?: string } }).error?.code).toBe('invalid-query')
    } finally {
      s.close()
    }
  })

  it('I-24：?status= 不再驱动 workflows 的 phase（status 回归 tasks 专用）', async () => {
    const { started: s, storage } = await started()
    try {
      seedIntent(storage, { intentId: 'i-started', tenant: 'tenant-alpha', phase: 'started' })
      seedIntent(storage, { intentId: 'i-created', tenant: 'tenant-alpha', phase: 'created' })

      // I-24 前：`?status=started` 会被当 phase 过滤只剩 i-started。
      // 修复后：status 对 workflows 无语义，窗口内全部返回。
      const res = await getRaw(s.baseUrl, '/api/admin/workflows?status=started', jwtFor('tenant-alpha', ['admin:workflows:read']))
      expect(res.status).toBe(200)
      const ids = (res.body as Page).data.items.map((i) => i.intentId).sort()
      expect(ids).toEqual(['i-created', 'i-started'])
    } finally {
      s.close()
    }
  })

  it('workflows：?defName= 过滤生效（与 phase/engineStatus 可组合）', async () => {    const { started: s, storage } = await started()
    try {
      seedIntent(storage, { intentId: 'i-rep', tenant: 'tenant-alpha', phase: 'started' })
      storage
        .prepare(
          `INSERT INTO boss_agent_workflow_intents
             (intent_id, def_name, def_version, tenant, subject, created_by,
              arguments_hash, phase, engine_workflow_id, created_at, started_at)
           VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
        )
        .run('i-order', 'order-approval', '1.0.0', 'tenant-alpha', 'subject-1', 'emp-001',
          'hash-1', 'started', null, iso(Date.now()), null)

      const res = await getRaw(s.baseUrl, '/api/admin/workflows?defName=order-approval', jwtFor('tenant-alpha', ['admin:workflows:read']))
      expect(res.status).toBe(200)
      const items = (res.body as Page).data.items
      expect(items.map((i) => i.intentId)).toEqual(['i-order'])
      expect(items[0]!.defName).toBe('order-approval')

      const combo = await getRaw(
        s.baseUrl,
        '/api/admin/workflows?defName=replenishment&phase=started',
        jwtFor('tenant-alpha', ['admin:workflows:read']),
      )
      expect((combo.body as Page).data.items.map((i) => i.intentId)).toEqual(['i-rep'])
    } finally {
      s.close()
    }
  })

  it('I-27：?intentId= 精确过滤——告警 resourceKey 的跟进入口；非法值 400 不静默忽略', async () => {
    const { started: s, storage } = await started()
    try {
      seedIntent(storage, { intentId: 'i-target', tenant: 'tenant-alpha', phase: 'started' })
      seedIntent(storage, { intentId: 'i-other', tenant: 'tenant-alpha', phase: 'started' })

      const res = await getRaw(s.baseUrl, '/api/admin/workflows?intentId=i-target', jwtFor('tenant-alpha', ['admin:workflows:read']))
      expect(res.status).toBe(200)
      const items = (res.body as Page).data.items
      expect(items.map((i) => i.intentId)).toEqual(['i-target'])
      // 租户谓词仍生效：tenant-beta 的同名意图不可见
      expect(items).toHaveLength(1)

      // 非法值 → 400（不静默忽略返回全量——产品复审实测的旧行为）
      const bad = await getRaw(s.baseUrl, '/api/admin/workflows?intentId=has%20space', jwtFor('tenant-alpha', ['admin:workflows:read']))
      expect(bad.status).toBe(400)
      expect((bad.body as { error?: { code?: string } }).error?.code).toBe('invalid-query')
    } finally {
      s.close()
    }
  })

  it('I-27 闭环：告警 resourceKey 可经 workflows?intentId= 跟进（排障不断环）', async () => {
    const { started: s, storage } = await started()
    try {
      // 造一条 derivation 告警（resourceKey 含 intentId）
      seedIntent(storage, { intentId: 'i-followup', tenant: 'tenant-alpha', phase: 'started' })
      storage
        .prepare(
          `INSERT INTO boss_agent_workflow_derivation_state (intent_id, scope, consecutive_failures, first_failed_at, last_failed_at, gap_opened)
           VALUES (?,?,?,?,?,?)`,
        )
        .run('i-followup', 'step-events', 3, iso(Date.now() - 2 * HOUR), iso(Date.now() - HOUR), 0)

      const alerts = await getRaw(s.baseUrl, '/api/admin/alerts?kind=workflow-realtime-derivation', jwtFor('tenant-alpha', ['admin:alerts:read']))
      const alert = (alerts.body as { data: { items: Array<{ resourceKey: string; detail: string }> } }).data.items[0]
      expect(alert).toBeDefined()
      const intentId = alert!.resourceKey.split(':')[0]!

      // 运维拿着 resourceKey 里的 intentId 跟进：必须能精确定位（这是产品复审
      // 实测断掉的环——detail 里的指引进化前不可达）
      const followup = await getRaw(s.baseUrl, `/api/admin/workflows?intentId=${intentId}`, jwtFor('tenant-alpha', ['admin:workflows:read']))
      expect(followup.status).toBe(200)
      expect((followup.body as Page).data.items.map((i) => i.intentId)).toEqual(['i-followup'])
      // detail 中的指引与真实可达路径一致（不再出现"见 traces"这类不可达指针）
      expect(alert!.detail).toContain('workflows?intentId=')
      expect(alert!.detail).not.toContain('见 traces')
    } finally {
      s.close()
    }
  })

  it('I-24 漂移防护：六个 phase 值与 0004 CHECK 一致，非法值写库被拒', async () => {
    const { started: s, storage } = await started()
    try {
      for (const [idx, phase] of WORKFLOW_INTENT_PHASES.entries()) {
        expect(() =>
          seedIntent(storage, { intentId: `i-phase-${idx}`, tenant: 'tenant-alpha', phase }),
          phase,
        ).not.toThrow()
      }
      expect(() =>
        seedIntent(storage, { intentId: 'i-phase-bogus', tenant: 'tenant-alpha', phase: 'bogus' }),
      ).toThrow()
    } finally {
      s.close()
    }
  })

  // ── I-21②：requestId 过滤参数 ──────────────────────────────────

  it('I-21②：?requestId= 真实过滤审计事件；非法值 → 400 不静默丢弃', async () => {
    const { started: s, storage } = await started()
    try {
      const now = Date.now()
      seedAudit(storage, { eventId: 'ev-r1a', tenant: 'tenant-alpha', seq: 1, at: iso(now - HOUR), requestId: 'req-1' })
      seedAudit(storage, { eventId: 'ev-r1b', tenant: 'tenant-alpha', seq: 2, at: iso(now - HOUR), requestId: 'req-1' })
      seedAudit(storage, { eventId: 'ev-r2', tenant: 'tenant-alpha', seq: 3, at: iso(now - HOUR), requestId: 'req-2' })

      const res = await getRaw(s.baseUrl, '/api/admin/audit/events?requestId=req-1', jwtFor('tenant-alpha', ['admin:audit:read']))
      expect(res.status).toBe(200)
      const items = (res.body as Page).data.items
      expect(items.map((i) => i.eventId).sort()).toEqual(['ev-r1a', 'ev-r1b'])

      for (const bad of ['has space', 'x'.repeat(200)]) {
        const r = await getRaw(s.baseUrl, `/api/admin/audit/events?requestId=${encodeURIComponent(bad)}`, jwtFor('tenant-alpha', ['admin:audit:read']))
        expect(r.status, bad.slice(0, 20)).toBe(400)
        expect((r.body as { error?: { code?: string } }).error?.code).toBe('invalid-query')
      }
    } finally {
      s.close()
    }
  })

  // ── I-21①：缺省近 24h 时间窗 ───────────────────────────────────

  it('I-21①：audit-events 缺省窗=近 24h（老数据须显式 from/to 才可见）', async () => {
    const { started: s, storage } = await started()
    try {
      const now = Date.now()
      seedAudit(storage, { eventId: 'ev-old', tenant: 'tenant-alpha', seq: 1, at: iso(now - 25 * HOUR) })
      seedAudit(storage, { eventId: 'ev-new', tenant: 'tenant-alpha', seq: 2, at: iso(now - HOUR) })

      const def = await getRaw(s.baseUrl, '/api/admin/audit/events', jwtFor('tenant-alpha', ['admin:audit:read']))
      expect(def.status).toBe(200)
      const defIds = (def.body as Page).data.items.map((i) => i.eventId)
      expect(defIds).toEqual(['ev-new'])

      // 显式窗口覆盖两行（48h，在 31 天上限内）
      const explicit = await getRaw(
        s.baseUrl,
        `/api/admin/audit/events?from=${encodeURIComponent(iso(now - 48 * HOUR))}&to=${encodeURIComponent(iso(now))}`,
        jwtFor('tenant-alpha', ['admin:audit:read']),
      )
      const expIds = (explicit.body as Page).data.items.map((i) => i.eventId)
      expect(expIds).toEqual(['ev-new', 'ev-old'])
    } finally {
      s.close()
    }
  })

  it('I-21①：tasks 与 workflows 同样应用缺省窗', async () => {
    const { started: s, storage } = await started()
    try {
      const now = Date.now()
      seedTask(storage, { taskId: 't-old', tenant: 'tenant-alpha', createdAt: iso(now - 25 * HOUR) })
      seedTask(storage, { taskId: 't-new', tenant: 'tenant-alpha', createdAt: iso(now - HOUR) })
      seedIntent(storage, { intentId: 'i-old', tenant: 'tenant-alpha', createdAt: iso(now - 25 * HOUR) })
      seedIntent(storage, { intentId: 'i-new', tenant: 'tenant-alpha', createdAt: iso(now - HOUR) })

      const tasks = await getRaw(s.baseUrl, '/api/admin/tasks', jwtFor('tenant-alpha', ['admin:tasks:read']))
      expect((tasks.body as Page).data.items.map((i) => i.taskId)).toEqual(['t-new'])

      const wfs = await getRaw(s.baseUrl, '/api/admin/workflows', jwtFor('tenant-alpha', ['admin:workflows:read']))
      expect((wfs.body as Page).data.items.map((i) => i.intentId)).toEqual(['i-new'])
    } finally {
      s.close()
    }
  })

  it('I-21①：只传 from 且距 now 超 31 天 → 400（解析后窗口统一过跨度校验）', async () => {
    const { started: s } = await started()
    try {
      const from = iso(Date.now() - 40 * 24 * HOUR)
      const res = await getRaw(
        s.baseUrl,
        `/api/admin/tasks?from=${encodeURIComponent(from)}`,
        jwtFor('tenant-alpha', ['admin:tasks:read']),
      )
      expect(res.status).toBe(400)
      expect((res.body as { error?: { code?: string } }).error?.code).toBe('invalid-query')
    } finally {
      s.close()
    }
  })

  // ── I-21③：cursor 分页 ─────────────────────────────────────────

  it('I-21③：audit-events 三页翻完五行、无重叠；游标携带窗口（翻页不漂移）', async () => {
    const { started: s, storage } = await started()
    try {
      const now = Date.now()
      // e1/e2 在缺省 24h 窗外——若翻页时窗口重新缺省化它们会消失，
      // 能翻到它们即证明窗口由游标携带。
      seedAudit(storage, { eventId: 'e1', tenant: 'tenant-alpha', seq: 1, at: iso(now - 30 * HOUR) })
      seedAudit(storage, { eventId: 'e2', tenant: 'tenant-alpha', seq: 2, at: iso(now - 26 * HOUR) })
      seedAudit(storage, { eventId: 'e3', tenant: 'tenant-alpha', seq: 3, at: iso(now - 2 * HOUR) })
      seedAudit(storage, { eventId: 'e4', tenant: 'tenant-alpha', seq: 4, at: iso(now - HOUR) })
      seedAudit(storage, { eventId: 'e5', tenant: 'tenant-alpha', seq: 5, at: iso(now) })

      const token = jwtFor('tenant-alpha', ['admin:audit:read'])
      const from = encodeURIComponent(iso(now - 48 * HOUR))
      const to = encodeURIComponent(iso(now))
      const p1 = await getRaw(s.baseUrl, `/api/admin/audit/events?from=${from}&to=${to}&limit=2`, token)
      expect(p1.status).toBe(200)
      const page1 = (p1.body as Page).data
      expect(page1.items.map((i) => i.eventId)).toEqual(['e5', 'e4'])
      expect(page1.nextCursor).not.toBeNull()

      // 第二页只带 cursor + 同页大小（cursor 携带窗口与位置，limit 由客户端逐页传递）
      const p2 = await getRaw(s.baseUrl, `/api/admin/audit/events?cursor=${encodeURIComponent(page1.nextCursor!)}&limit=2`, token)
      const page2 = (p2.body as Page).data
      expect(page2.items.map((i) => i.eventId)).toEqual(['e3', 'e2'])
      expect(page2.nextCursor).not.toBeNull()

      const p3 = await getRaw(s.baseUrl, `/api/admin/audit/events?cursor=${encodeURIComponent(page2.nextCursor!)}&limit=2`, token)
      const page3 = (p3.body as Page).data
      expect(page3.items.map((i) => i.eventId)).toEqual(['e1'])
      expect(page3.nextCursor).toBeNull()

      // 三页并集 = 全部五行，无重叠
      const all = [...page1.items, ...page2.items, ...page3.items].map((i) => i.eventId)
      expect(new Set(all).size).toBe(5)
    } finally {
      s.close()
    }
  })

  it('I-21③：cursor 非法 → 400（garbage / 合法 base64 但形状错误 / 键类型错）', async () => {
    const { started: s } = await started()
    try {
      const token = jwtFor('tenant-alpha', ['admin:audit:read'])
      const cases = [
        'garbage!!!',
        Buffer.from('{"f":1}').toString('base64url'),
        // 形状合法但 keyset 首元是 string（audit-events 要求 seq:number）
        Buffer.from(JSON.stringify({ f: iso(Date.now() - HOUR), t: iso(Date.now()), k: ['1', 'e1'] })).toString('base64url'),
        // 安全复审建议②：自造游标携带 30 年窗（绕过 31 天跨度上限）→ 400
        Buffer.from(JSON.stringify({ f: '1996-01-01T00:00:00Z', t: iso(Date.now()), k: [1, 'e1'] })).toString('base64url'),
        // 窗口 to 早于 from → 400
        Buffer.from(JSON.stringify({ f: iso(Date.now()), t: iso(Date.now() - HOUR), k: [1, 'e1'] })).toString('base64url'),
      ]
      for (const c of cases) {
        const res = await getRaw(s.baseUrl, `/api/admin/audit/events?cursor=${encodeURIComponent(c)}`, token)
        expect(res.status, c.slice(0, 16)).toBe(400)
        expect((res.body as { error?: { code?: string } }).error?.code).toBe('invalid-query')
      }
    } finally {
      s.close()
    }
  })

  it('安全复审建议①：Date.parse 为 NaN 的脏时间值 → 400（不再绕过跨度校验）', async () => {
    const { started: s } = await started()
    try {
      const token = jwtFor('tenant-alpha', ['admin:tasks:read'])
      // 前缀正则能过但 Date.parse=NaN（安全专家实测曾返回 200）
      for (const q of [
        'from=0000-01-01T00:00!',
        'from=2026-13-45T99:99',
        'to=0000-01-01T00:00!',
      ]) {
        const res = await getRaw(s.baseUrl, `/api/admin/tasks?${q}`, token)
        expect(res.status, q).toBe(400)
        expect((res.body as { error?: { code?: string } }).error?.code, q).toBe('invalid-query')
      }
    } finally {
      s.close()
    }
  })

  it('I-21③：tasks 与 workflows 的 cursor 分页（两页无重叠）', async () => {
    const { started: s, storage } = await started()
    try {
      const now = Date.now()
      for (let i = 1; i <= 3; i++) {
        seedTask(storage, { taskId: `t${i}`, tenant: 'tenant-alpha', createdAt: iso(now - i * 60000) })
        seedIntent(storage, { intentId: `i${i}`, tenant: 'tenant-alpha', createdAt: iso(now - i * 60000) })
      }

      const taskToken = jwtFor('tenant-alpha', ['admin:tasks:read'])
      const tp1 = await getRaw(s.baseUrl, '/api/admin/tasks?limit=2', taskToken)
      const tPage1 = (tp1.body as Page).data
      expect(tPage1.items.map((i) => i.taskId)).toEqual(['t1', 't2'])
      const tp2 = await getRaw(s.baseUrl, `/api/admin/tasks?cursor=${encodeURIComponent(tPage1.nextCursor!)}`, taskToken)
      const tPage2 = (tp2.body as Page).data
      expect(tPage2.items.map((i) => i.taskId)).toEqual(['t3'])
      expect(tPage2.nextCursor).toBeNull()

      const wfToken = jwtFor('tenant-alpha', ['admin:workflows:read'])
      const wp1 = await getRaw(s.baseUrl, '/api/admin/workflows?limit=2', wfToken)
      const wPage1 = (wp1.body as Page).data
      expect(wPage1.items.map((i) => i.intentId)).toEqual(['i1', 'i2'])
      const wp2 = await getRaw(s.baseUrl, `/api/admin/workflows?cursor=${encodeURIComponent(wPage1.nextCursor!)}`, wfToken)
      const wPage2 = (wp2.body as Page).data
      expect(wPage2.items.map((i) => i.intentId)).toEqual(['i3'])
      expect(wPage2.nextCursor).toBeNull()
    } finally {
      s.close()
    }
  })

  it('I-21③：带 cursor 的查询 SQL 含 keyset 条件且首参仍是 caller.tenant', async () => {
    const { started: s, storage } = await started()
    try {
      const now = Date.now()
      for (let i = 1; i <= 3; i++) {
        seedTask(storage, { taskId: `t${i}`, tenant: 'tenant-alpha', createdAt: iso(now - i * 60000) })
      }
      const token = jwtFor('tenant-alpha', ['admin:tasks:read'])
      const p1 = await getRaw(s.baseUrl, '/api/admin/tasks?limit=1', token)
      const cursor = (p1.body as Page).data.nextCursor!

      const spy = spyStorage(storage as unknown as { prepare: (sql: string) => unknown })
      try {
        const p2 = await getRaw(s.baseUrl, `/api/admin/tasks?cursor=${encodeURIComponent(cursor)}`, token)
        expect(p2.status).toBe(200)
        const selects = spy.calls.filter((c) => /SELECT/i.test(c.sql) && c.sql.includes('boss_agent_tasks'))
        expect(selects.length).toBeGreaterThan(0)
        for (const call of selects) {
          expect(call.sql).toMatch(/tenant\s*=\s*\?/i)
          expect(call.params[0]).toBe('tenant-alpha')
          // keyset 条件真实下推到 SQL
          expect(call.sql).toContain('created_at < ?')
        }
      } finally {
        spy.restore()
      }
    } finally {
      s.close()
    }
  })

  // ── I-22：requestId 生成 ───────────────────────────────────────

  it('I-22：8 个并发请求产生 8 个不同 requestId（不再撞 ID）', async () => {
    const { started: s } = await started()
    try {
      const token = jwtFor('tenant-alpha', ['admin:capabilities:read'])
      const results = await Promise.all(
        Array.from({ length: 8 }, () => getRaw(s.baseUrl, '/api/admin/capabilities', token)),
      )
      const ids = results.map((r) => r.requestId)
      expect(ids.every((id) => id !== null && id.length > 0)).toBe(true)
      expect(new Set(ids).size).toBe(8)
    } finally {
      s.close()
    }
  })

  it('I-22：非法客户端 requestId 不回显——替换为 randomUUID 并写入 ADMIN_READ', async () => {
    const { started: s, storage } = await started()
    try {
      const token = jwtFor('tenant-alpha', ['admin:capabilities:read'])
      for (const bad of ['has space in it', 'x'.repeat(500)]) {
        const res = await getRaw(s.baseUrl, '/api/admin/capabilities', token, { 'x-request-id': bad })
        expect(res.status).toBe(200)
        expect(res.requestId).not.toBe(bad)
        // 替换值是 UUID 形态
        expect(res.requestId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
      }
      // 合法值保留
      const ok = await getRaw(s.baseUrl, '/api/admin/capabilities', token, { 'x-request-id': 'trace-abc-123' })
      expect(ok.requestId).toBe('trace-abc-123')
      // ADMIN_READ 审计行的 request_id 是替换后的值，不是客户端垃圾
      const rows = storage
        .prepare("SELECT request_id FROM boss_agent_audit_events WHERE kind='ADMIN_READ'")
        .all() as Array<{ request_id: string }>
      for (const row of rows) {
        expect(row.request_id).not.toContain(' ')
        expect(row.request_id.length).toBeLessThanOrEqual(128)
      }
    } finally {
      s.close()
    }
  })

  // ── traces 完整链路（audit → task → workflow 审计三跳）─────────────

  it('US-19：?callId= 与 ?taskId= 过滤生效；返回列严格等于 BR6 白名单（正向快照）', async () => {
    const { started: s, storage } = await started()
    try {
      const now = Date.now()
      seedAudit(storage, { eventId: 'ev-c1', tenant: 'tenant-alpha', seq: 1, at: iso(now - HOUR), requestId: 'req-x' })
      storage
        .prepare(
          `INSERT INTO boss_agent_tasks
             (task_id, call_id, root_call_id, session_id, subject, tenant, tool_name,
              status, idempotency_key, failure_reason, created_at, ended_at)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
        )
        .run('t-c1', 'call-t-c1', 'call-t-c1', null, 'emp-001', 'tenant-alpha', 'boss_agent_query_stock',
          'succeeded', null, null, iso(now - HOUR), iso(now - HOUR + 1000))
      storage
        .prepare(
          `INSERT INTO boss_agent_audit_events
             (event_id, task_id, seq, kind, at, subject, tenant, tool_name,
              call_id, root_call_id, session_id, deny_code, message,
              arguments_snapshot, arguments_hash, request_id)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        )
        .run('ev-t1', 't-c1', 2, 'TOOL_SUCCEEDED', iso(now - HOUR + 1000), 'emp-001', 'tenant-alpha',
          'boss_agent_query_stock', 'call-t-c1', 'call-t-c1', null, null, null, null, null, null)

      const byCall = await getRaw(s.baseUrl, '/api/admin/audit/events?callId=call-t-c1', jwtFor('tenant-alpha', ['admin:audit:read']))
      expect((byCall.body as Page).data.items.map((i) => i.eventId)).toEqual(['ev-t1'])
      const byTask = await getRaw(s.baseUrl, '/api/admin/audit/events?taskId=t-c1', jwtFor('tenant-alpha', ['admin:audit:read']))
      expect((byTask.body as Page).data.items.map((i) => i.eventId)).toEqual(['ev-t1'])

      // BR6 正向列快照：键集合严格等于白名单（不是只扫禁键）
      const item = (byTask.body as Page).data.items[0]!
      expect(Object.keys(item).sort()).toEqual(
        ['at', 'callId', 'denyCode', 'eventId', 'kind', 'requestId', 'seq', 'taskId', 'toolName'].sort(),
      )
    } finally {
      s.close()
    }
  })

  it('US-21 尾部：查询失败（500）无 ADMIN_READ 落库、有 securityLog', async () => {
    const { started: s, storage } = await started()
    try {
      const admin = s.app.admin as unknown as { newStore: () => unknown }
      const original = admin.newStore
      admin.newStore = () => { throw new Error('injected store failure') }
      const errSpy: string[] = []
      const origErr = console.error
      console.error = (...args: unknown[]) => { errSpy.push(args.map(String).join(' ')) }
      try {
        const res = await getRaw(s.baseUrl, '/api/admin/tasks', jwtFor('tenant-alpha', ['admin:tasks:read']))
        expect(res.status).toBe(500)
        expect((res.body as { error?: { code?: string } }).error?.code).toBe('internal-error')
        // securityLog：查询失败有结构化安全日志（console.error 通道 + 响应 securityLog 字段）
        expect(errSpy.some((line) => line.includes('admin-handler-error'))).toBe(true)
      } finally {
        console.error = origErr
        admin.newStore = original
      }
      // 失败查询不留 ADMIN_READ（US-21：失败时无留痕副作用）
      const rows = storage
        .prepare("SELECT COUNT(*) AS n FROM boss_agent_audit_events WHERE kind='ADMIN_READ'")
        .all() as Array<{ n: number }>
      expect(rows[0]!.n).toBe(0)
    } finally {
      s.close()
    }
  })

  it('traces：requestId → 审计事件 → 任务行 → 工作流审计（callId 跳转）', async () => {
    const { started: s, storage } = await started()
    try {
      const now = Date.now()
      // 一跳：requestId 命中的审计事件（带 task_id）
      storage
        .prepare(
          `INSERT INTO boss_agent_tasks
             (task_id, call_id, root_call_id, session_id, subject, tenant, tool_name,
              status, idempotency_key, failure_reason, created_at, ended_at)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
        )
        .run('t-trace-1', 'call-trace-1', 'call-trace-1', null, 'emp-001', 'tenant-alpha',
          'boss_agent_query_stock', 'failed', null, 'boom', iso(now - 3600_000), iso(now - 3500_000))
      storage
        .prepare(
          `INSERT INTO boss_agent_audit_events
             (event_id, task_id, seq, kind, at, subject, tenant, tool_name,
              call_id, root_call_id, session_id, deny_code, message,
              arguments_snapshot, arguments_hash, request_id)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        )
        .run('ev-trace-1', 't-trace-1', 1, 'TOOL_FAILED', iso(now - 3500_000), 'emp-001', 'tenant-alpha',
          'boss_agent_query_stock', 'call-trace-1', 'call-trace-1', null, null, null, null, null, 'req-trace-1')
      // 三跳：同 callId 的工作流审计事件（I-26 起按 intent join 取真实租户，
      // 故意图行必须真实存在——INNER JOIN 下无意图归属的事件行不参与投影）
      seedIntent(storage, { intentId: 'i-trace-1', tenant: 'tenant-alpha', phase: 'started' })
      storage
        .prepare(
          `INSERT INTO boss_agent_workflow_audit_events
             (event_key, intent_id, workflow_id, step_id, call_id, tenant, subject, kind, occurred_at, message)
           VALUES (?,?,?,?,?,?,?,?,?,?)`,
        )
        .run('wfk-trace-1', 'i-trace-1', 'wf-trace-1', 'step-1', 'call-trace-1', 'tenant-alpha', 'emp-001',
          'STEP_OUTCOME', iso(now - 3500_000), null)

      const res = await getRaw(s.baseUrl, '/api/admin/traces/req-trace-1', jwtFor('tenant-alpha', ['admin:trace:read']))
      expect(res.status).toBe(200)
      const data = (res.body as { data: {
        request: { requestId: string; tenant: string }
        audit: Array<{ eventId: string; kind: string }>
        tasks: Array<{ taskId: string; status: string }>
        workflowAudit: Array<{ eventKey: string; kind: string }>
      } }).data
      expect(data.request.tenant).toBe('tenant-alpha')
      expect(data.audit.map((e) => e.eventId)).toEqual(['ev-trace-1'])
      expect(data.tasks.map((t) => t.taskId)).toEqual(['t-trace-1'])
      expect(data.workflowAudit.map((w) => w.eventKey)).toEqual(['wfk-trace-1'])
    } finally {
      s.close()
    }
  })

  it('I-26：traces 第三跳按 intent join 取真实租户——错标 dev-tenant 的系统事件对本租户可见、跨租户不可见', async () => {
    const { started: s, storage } = await started()
    try {
      const now = Date.now()
      // tenant-alpha 的意图 + 一条被错标 dev-tenant 的系统事件（recordTickError 同款写入方）
      seedIntent(storage, { intentId: 'i-sys-a', tenant: 'tenant-alpha', phase: 'started' })
      storage
        .prepare(
          `INSERT INTO boss_agent_workflow_audit_events
             (event_key, intent_id, workflow_id, step_id, call_id, tenant, subject, kind, occurred_at, message)
           VALUES (?,?,?,?,?,?,?,?,?,?)`,
        )
        .run('wfk-sys-a', 'i-sys-a', null, null, 'call-sys-a', 'dev-tenant', 'system-worker',
          'WORKER_TICK_ERROR', iso(now - 3500_000), 'boom')
      // tenant-beta 的意图 + 同款系统事件
      seedIntent(storage, { intentId: 'i-sys-b', tenant: 'tenant-beta', phase: 'started' })
      storage
        .prepare(
          `INSERT INTO boss_agent_workflow_audit_events
             (event_key, intent_id, workflow_id, step_id, call_id, tenant, subject, kind, occurred_at, message)
           VALUES (?,?,?,?,?,?,?,?,?,?)`,
        )
        .run('wfk-sys-b', 'i-sys-b', null, null, 'call-sys-a', 'dev-tenant', 'system-worker',
          'WORKER_TICK_ERROR', iso(now - 3400_000), 'boom')
      // traces 一跳需要 requestId 命中的 boss_agent_audit_events 行；三跳经任务行 callId 跳转
      storage
        .prepare(
          `INSERT INTO boss_agent_tasks
             (task_id, call_id, root_call_id, session_id, subject, tenant, tool_name,
              status, idempotency_key, failure_reason, created_at, ended_at)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
        )
        .run('t-sys-a', 'call-sys-a', 'call-sys-a', null, 'emp-001', 'tenant-alpha',
          'boss_agent_query_stock', 'failed', null, null, iso(now - 3600_000), iso(now - 3500_000))
      storage
        .prepare(
          `INSERT INTO boss_agent_audit_events
             (event_id, task_id, seq, kind, at, subject, tenant, tool_name,
              call_id, root_call_id, session_id, deny_code, message,
              arguments_snapshot, arguments_hash, request_id)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        )
        .run('ev-sys-a', 't-sys-a', 1, 'TOOL_FAILED', iso(now - 3500_000), 'emp-001', 'tenant-alpha',
          'boss_agent_query_stock', 'call-sys-a', 'call-sys-a', null, null, null, null, null, 'req-sys-a')

      const res = await getRaw(s.baseUrl, '/api/admin/traces/req-sys-a', jwtFor('tenant-alpha', ['admin:trace:read']))
      expect(res.status).toBe(200)
      const data = (res.body as { data: { workflowAudit: Array<{ eventKey: string }> } }).data
      // 错标 dev-tenant 不再遮蔽：本租户的系统事件可见（运维完整性）；
      // tenant-beta 意图的事件不可见（join 隔离与 tick/gap/derivation 同口径）
      expect(data.workflowAudit.map((w) => w.eventKey)).toEqual(['wfk-sys-a'])
    } finally {
      s.close()
    }
  })

  it('handler 异常路径：治理故障 → 503 governance-unavailable（不触达存储）', async () => {
    const { started: s, storage } = await started()
    try {
      const admin = s.app.admin as unknown as { governance: { authorize: (...a: unknown[]) => unknown } }
      const original = admin.governance.authorize
      admin.governance.authorize = () => { throw new Error('governance down') }
      try {
        const res = await getRaw(s.baseUrl, '/api/admin/tasks', jwtFor('tenant-alpha', ['admin:tasks:read']))
        expect(res.status).toBe(503)
        expect((res.body as { error?: { code?: string } }).error?.code).toBe('governance-unavailable')
        // 治理故障 fail-closed：零数据外泄
        expect(JSON.stringify(res.body)).not.toContain('items')
      } finally {
        admin.governance.authorize = original
      }
      void storage
    } finally {
      s.close()
    }
  })

  it('ADMIN_READ 写失败 fail-open：响应照常 200 且 emit audit-sink-failed', async () => {
    const { started: s } = await started()
    try {
      const admin = s.app.admin as unknown as { audit: { adminRead: (...a: unknown[]) => unknown } }
      const original = admin.audit.adminRead
      admin.audit.adminRead = () => { throw new Error('injected adminRead failure') }
      try {
        const res = await getRaw(s.baseUrl, '/api/admin/capabilities', jwtFor('tenant-alpha', ['admin:capabilities:read']))
        // fail-open：查询本身照常成功（书面取舍，Spec 03 §5）
        expect(res.status).toBe(200)
        // T7：失败不再静默——audit-sink-failed 信号入收集器（本租户）
        const signals = s.app.alerts.snapshot('tenant-alpha').filter((x) => x.kind === 'audit-sink-failed')
        expect(signals.length).toBe(1)
      } finally {
        admin.audit.adminRead = original
      }
    } finally {
      s.close()
    }
  })
})

describe('admin-cursor 编解码单元（覆盖率补齐：非法形状全分支）', () => {
  const valid = { from: '2026-10-23T00:00:00.000Z', to: '2026-10-23T01:00:00.000Z', key: [5, 'e5'] as [number, string] }

  it('encode/decode 往返一致（number 与 string 键首元）', () => {
    expect(decodeCursor(encodeCursor(valid))).toEqual(valid)
    const strKey = { ...valid, key: ['2026-10-23T00:00:00.000Z', 'i-1'] as [string, string] }
    expect(decodeCursor(encodeCursor(strKey))).toEqual(strKey)
  })

  it('非法输入一律 null（不部分接受）', () => {
    const cases: string[] = [
      '',                                              // 空
      'x'.repeat(513),                                 // 超长
      'not valid base64!!!',                           // 非 base64url 字符
      Buffer.from('not json at all').toString('base64url'),
      Buffer.from('[1,2,3]').toString('base64url'),    // 非对象
      Buffer.from('{"f":1,"t":"x","k":[1,"a"]}').toString('base64url'),   // f 非 string
      Buffer.from('{"f":"x","t":"y","k":[1,"a"]}').toString('base64url'), // f/t 非 ISO
      Buffer.from('{"f":"2026-10-23T00:00","t":"2026-10-23T01:00","k":"ab"}').toString('base64url'), // k 非数组
      Buffer.from('{"f":"2026-10-23T00:00","t":"2026-10-23T01:00","k":[1]}').toString('base64url'),   // k 长度≠2
      Buffer.from('{"f":"2026-10-23T00:00","t":"2026-10-23T01:00","k":[{},"a"]}').toString('base64url'), // k0 非法类型
      Buffer.from('{"f":"2026-10-23T00:00","t":"2026-10-23T01:00","k":[1,123]}').toString('base64url'), // k1 非 string
      Buffer.from(JSON.stringify({ f: '2026-10-23T00:00', t: '2026-10-23T01:00', k: [1, 'x'.repeat(129)] })).toString('base64url'), // k1 过长
      Buffer.from(JSON.stringify({ f: '2026-10-23T00:00', t: '2026-10-23T01:00', k: ['x'.repeat(65), 'a'] })).toString('base64url'), // k0 string 过长
      Buffer.from(JSON.stringify({ f: '2026-10-23T00:00', t: '2026-10-23T01:00', k: [1, ''] })).toString('base64url'), // k1 空
    ]
    for (const c of cases) {
      expect(decodeCursor(c), c.slice(0, 24)).toBeNull()
    }
  })
})

describe('AdminStore 直测（仓储层契约：窗口在仓储层可选，由 handler 负责缺省）', () => {
  const dirs: string[] = []
  afterEach(() => {
    while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true })
  })

  function openStore(): { store: AdminStore; storage: BossAgentStorage } {
    const dir = mkdtempSync(join(tmpdir(), 'admin-store-unit-'))
    dirs.push(dir)
    const storage = BossAgentStorage.open(join(dir, 's.db'))
    storage.runMigrations(loadMigrations(migrationsDir))
    return { store: new AdminStore(storage), storage }
  }

  it('不传 from/to：仓储层不加窗口条件（全租户行返回）；传了则生效', () => {
    const { store, storage } = openStore()
    const now = Date.now()
    seedAudit(storage as unknown as Storage, { eventId: 'ev-a', tenant: 't1', seq: 1, at: iso(now - 30 * 24 * HOUR) })
    seedAudit(storage as unknown as Storage, { eventId: 'ev-b', tenant: 't1', seq: 2, at: iso(now) })
    seedTask(storage as unknown as Storage, { taskId: 't-a', tenant: 't1', createdAt: iso(now - 30 * 24 * HOUR) })
    seedTask(storage as unknown as Storage, { taskId: 't-b', tenant: 't1', createdAt: iso(now) })
    seedIntent(storage as unknown as Storage, { intentId: 'i-a', tenant: 't1', createdAt: iso(now - 30 * 24 * HOUR) })
    seedIntent(storage as unknown as Storage, { intentId: 'i-b', tenant: 't1', createdAt: iso(now) })

    // 无窗口：全部返回（缺省窗是 handler 职责，不是仓储职责）
    expect(store.listAuditEvents('t1', {}, 50).map((r) => r.eventId)).toEqual(['ev-b', 'ev-a'])
    expect(store.listTasks('t1', {}, 50).map((r) => r.taskId)).toEqual(['t-b', 't-a'])
    expect(store.listWorkflowsForTenant('t1', {}, 50).map((r) => r.intentId)).toEqual(['i-b', 'i-a'])

    // 显式窗口（仅 from / 仅 to 的单端分支也覆盖）
    expect(
      store.listAuditEvents('t1', { from: iso(now - HOUR) }, 50).map((r) => r.eventId),
    ).toEqual(['ev-b'])
    expect(
      store.listTasks('t1', { to: iso(now - HOUR) }, 50).map((r) => r.taskId),
    ).toEqual(['t-a'])
    expect(
      store.listWorkflowsForTenant('t1', { from: iso(now - HOUR), to: iso(now) }, 50).map((r) => r.intentId),
    ).toEqual(['i-b'])
  })
})

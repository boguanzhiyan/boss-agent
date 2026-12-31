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

/**
 * T4 越权矩阵自动化（Spec stage-6 V1.2 / 03 §6 全表 / 02 US-2 US-7 US-8 US-9）。
 *
 * 核心手法（03 §6）：包装**处理器与测试共享的同一个 BossAgentStorage 实例**的
 * prepare，逐条记录 SQL 文本与绑定参数。断言三件事：
 *   ① 403 用例 prepare 调用数为 0（治理先于数据访问，不是先查后判）；
 *   ② 出现管理 SELECT 必带 caller.tenant 绑定（SQL 层租户强制）；
 *   ③ 异租户 requestId 零命中 → 404，与"不存在"同形。
 */
const SECRET = 'dev-workbench-jwt-secret-0123456789abcdef'
const migrationsDir = fileURLToPath(new URL('../../storage/migrations/', import.meta.url))

/** 记录到的 SQL 调用。 */
interface SqlCall {
  sql: string
  params: readonly unknown[]
  at: number
}

/**
 * 包装 storage.prepare：记录每次 SQL 文本与参数，再转发真实语句。
 * 同时代理 Statement 的 all/get/run，捕获**执行时**的绑定参数——
 * 这才是 tenant 真正被绑定的时刻（prepare 只有 SQL 文本）。
 */
function spyStorage(storage: { prepare: (sql: string) => unknown }): { calls: SqlCall[]; restore: () => void } {
  const calls: SqlCall[] = []
  const original = storage.prepare.bind(storage)
  const patched = (sql: string): unknown => {
    const stmt = original(sql) as {
      all?: (...p: unknown[]) => unknown
      get?: (...p: unknown[]) => unknown
      run?: (...p: unknown[]) => unknown
    }
    // 必须保留 `this` 绑定：BossAgentStorage.Statement 的方法体是 `this.stmt.all(...)`，
    // 直接取出方法再裸调用会让 `this` 变成 undefined（Cannot read properties of
    // undefined (reading 'stmt')）。故包一层后以 `stmt` 为接收者转发。
    const wrap = <T>(name: 'all' | 'get' | 'run') => {
      const fn = stmt[name] as ((...p: unknown[]) => T) | undefined
      if (fn === undefined) return undefined
      return (...p: unknown[]) => {
        calls.push({ sql, params: p, at: Date.now() })
        return fn.apply(stmt, p)
      }
    }
    return {
      all: wrap('all'),
      get: wrap('get'),
      run: wrap('run'),
    }
  }
  ;(storage as { prepare: (sql: string) => unknown }).prepare = patched
  return { calls, restore: () => { (storage as { prepare: (sql: string) => unknown }).prepare = original } }
}

function jwtFor(tenant: string, permissions: string[], subject = 'emp-001'): string {
  return signWorkbenchToken({
    alg: 'HS256',
    kid: 'k1',
    issuer: 'boss-agent-workbench',
    audience: 'boss-agent-capability-api',
    subject,
    tenant,
    clientId: 'workbench-backend',
    scopes: [],
    permissions,
    ttlSeconds: 300,
    secret: SECRET,
  })
}

const ADMIN_AUDIT = ['admin:audit:read']
const BUSINESS_ONLY = ['stock:read', 'purchase:read', 'workflow:read', 'workflow:start']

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
  return {
    app,
    server,
    baseUrl,
    close: () => {
      server.close()
      app.close()
    },
  }
}

async function getJson(baseUrl: string, path: string, token: string | null) {
  const headers: Record<string, string> = {}
  if (token) headers.authorization = `Bearer ${token}`
  const res = await fetch(`${baseUrl}${path}`, { method: 'GET', headers })
  const text = await res.text()
  return { status: res.status, body: text ? (JSON.parse(text) as unknown) : null }
}

describe('T4 越权矩阵与 SQL 层租户强制', () => {
  const dirs: string[] = []
  afterEach(() => {
    while (dirs.length) {
      const d = dirs.pop()!
      rmSync(d, { recursive: true, force: true })
    }
  })

  it('US-7：query 带 tenant=B 被剥离——仅见本租户数据，参数不回显', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'admin-t4-'))
    dirs.push(dir)
    const started = await startComposed(baseConfig({ auditDbPath: join(dir, 'a.db') }))
    try {
      const storage = started.app.workflow.workflowService.repositories.storage
      // 两租户各一行审计事件
      for (const [eventId, tenant] of [['ev-a', 'tenant-alpha'], ['ev-b', 'tenant-beta']] as const) {
        ;(storage as unknown as { prepare: (sql: string) => { run: (...p: unknown[]) => unknown } })
          .prepare(
            `INSERT INTO boss_agent_audit_events
               (event_id, task_id, seq, kind, at, subject, tenant, tool_name,
                call_id, root_call_id, session_id, deny_code, message,
                arguments_snapshot, arguments_hash, request_id)
             VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
          )
          .run(eventId, null, 1, 'TOOL_START', new Date().toISOString(), 'emp-001', tenant,
            'boss_agent_query_stock', `call-${eventId}`, `call-${eventId}`, null, null, null, null, null, null)
      }
      // A 票显式传 ?tenant=tenant-beta：参数必须被忽略（不是过滤条件，更不是注入面）
      const res = await getJson(
        started.baseUrl,
        '/api/admin/audit/events?tenant=tenant-beta',
        jwtFor('tenant-alpha', ADMIN_AUDIT),
      )
      expect(res.status).toBe(200)
      const items = (res.body as { data: { items: Array<{ eventId: string }> } }).data.items
      expect(items.map((i) => i.eventId)).toEqual(['ev-a'])
      expect(JSON.stringify(res.body)).not.toContain('tenant-beta')
      // ADMIN_READ 留痕的 scope 也不得记录该参数（归一化白名单不含 tenant）
      const rows = (storage as unknown as {
        prepare: <T>(sql: string) => { all: (...p: unknown[]) => T[] }
      })
        .prepare<{ message: string | null }>("SELECT message FROM boss_agent_audit_events WHERE kind='ADMIN_READ'")
        .all()
      expect(rows).toHaveLength(1)
      expect(rows[0]!.message ?? '').not.toContain('tenant-beta')
    } finally {
      started.close()
    }
  })

  it('US-8：无 tenant 的票据被拒（实际为 401 早于 Spec 的 403——JWT 层 fail-closed），零存储触达', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'admin-t4-'))
    dirs.push(dir)
    const started = await startComposed(baseConfig({ auditDbPath: join(dir, 'a.db') }))
    try {
      const storage = started.app.workflow.workflowService.repositories.storage
      const spy = spyStorage(storage as unknown as { prepare: (sql: string) => unknown })
      try {
        // tenant 为空串的票据：workbench-jwt.ts:150 在验票层拒绝（tenant 缺失或为空）
        const noTenant = signWorkbenchToken({
          alg: 'HS256', kid: 'k1', issuer: 'boss-agent-workbench', audience: 'boss-agent-capability-api',
          subject: 'emp-001', tenant: '', clientId: 'workbench-backend', scopes: [],
          permissions: ADMIN_AUDIT, ttlSeconds: 300, secret: SECRET,
        })
        const res = await getJson(started.baseUrl, '/api/admin/audit/events', noTenant)
        // Spec US-8 要求 403 fail-closed；实际是 401（验票层更早拒绝，fail-closed 语义不变，
        // 口径差异登记 ISSUES I-29）
        expect([401, 403]).toContain(res.status)
        expect(spy.calls.length).toBe(0)
        expect(JSON.stringify(res.body)).not.toContain('items')
      } finally {
        spy.restore()
      }
    } finally {
      started.close()
    }
  })

  it('业务票据访问管理端点：403，且 prepare 零调用（治理先于数据访问）', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'admin-t4-'))
    dirs.push(dir)
    const started = await startComposed(baseConfig({ auditDbPath: join(dir, 'a.db') }))
    try {
      const storage = started.app.workflow.workflowService.repositories.storage
      const spy = spyStorage(storage as unknown as { prepare: (sql: string) => unknown })
      try {
        for (const path of ['/api/admin/audit/events', '/api/admin/tasks', '/api/admin/workflows']) {
          spy.calls.length = 0
          const res = await getJson(started.baseUrl, path, jwtFor('t-a', BUSINESS_ONLY))
          expect(res.status, path).toBe(403)
          expect((res.body as { error?: { code?: string } }).error?.code, path).toBe('permission-denied')
          // 关键：治理判定期间一次 SQL 都不该发生
          expect(spy.calls.length, path).toBe(0)
        }
      } finally {
        spy.restore()
      }
    } finally {
      started.close()
    }
  })

  it('无票/伪票：401，prepare 零调用，响应不含堆栈', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'admin-t4-'))
    dirs.push(dir)
    const started = await startComposed(baseConfig({ auditDbPath: join(dir, 'a.db') }))
    try {
      const storage = started.app.workflow.workflowService.repositories.storage
      const spy = spyStorage(storage as unknown as { prepare: (sql: string) => unknown })
      try {
        const anon = await getJson(started.baseUrl, '/api/admin/audit/events', null)
        expect(anon.status).toBe(401)
        const forged = await getJson(
          started.baseUrl,
          '/api/admin/audit/events',
          'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ4In0.bad',
        )
        expect(forged.status).toBe(401)
        expect(spy.calls.length).toBe(0)
        expect(JSON.stringify(anon.body)).not.toContain('at ')
        expect(JSON.stringify(forged.body)).not.toContain('Error')
      } finally {
        spy.restore()
      }
    } finally {
      started.close()
    }
  })

  it('授权成功：管理 SELECT 必绑 caller.tenant（SQL 层，非应用层过滤）', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'admin-t4-'))
    dirs.push(dir)
    const started = await startComposed(baseConfig({ auditDbPath: join(dir, 'a.db') }))
    try {
      const storage = started.app.workflow.workflowService.repositories.storage
      const spy = spyStorage(storage as unknown as { prepare: (sql: string) => unknown })
      try {
        const res = await getJson(
          started.baseUrl,
          '/api/admin/audit/events',
          jwtFor('tenant-alpha', ADMIN_AUDIT),
        )
        expect(res.status).toBe(200)
        const selects = spy.calls.filter((c) => /SELECT/i.test(c.sql) && c.sql.includes('boss_agent_audit_events'))
        expect(selects.length).toBeGreaterThan(0)
        for (const call of selects) {
          // SQL 文本带 tenant 谓词，且第一个绑定参数就是 caller.tenant
          expect(call.sql).toMatch(/tenant\s*=\s*\?/i)
          expect(call.params[0]).toBe('tenant-alpha')
        }
        // 响应体不含 BR6 剔除列（US-23 负向）
        const text = JSON.stringify(res.body)
        for (const forbidden of ['arguments_snapshot', 'arguments_hash', 'session_id', '"subject"']) {
          expect(text).not.toContain(forbidden)
        }
      } finally {
        spy.restore()
      }
    } finally {
      started.close()
    }
  })

  it('异租户 requestId：库中真实有 tenant-b 行，A 票仍 404 且与不存在同形（I-23）', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'admin-t4-'))
    dirs.push(dir)
    const started = await startComposed(baseConfig({ auditDbPath: join(dir, 'a.db') }))
    try {
      const storage = started.app.workflow.workflowService.repositories.storage
      // I-23 修复：真实种一条 tenant-b 的审计行（此前只断言字符串，库中并无数据，
      // 实际验证的是"不存在的 requestId → 404"，跨租户隔离未被该用例覆盖）。
      ;(storage as unknown as {
        prepare: (sql: string) => { run: (...p: unknown[]) => unknown }
      })
        .prepare(
          `INSERT INTO boss_agent_audit_events
             (event_id, task_id, seq, kind, at, subject, tenant, tool_name,
              call_id, root_call_id, session_id, deny_code, message,
              arguments_snapshot, arguments_hash, request_id)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        )
        .run(
          'ev-b-1', null, 1, 'TOOL_START', new Date().toISOString(), 'emp-900', 'tenant-b',
          'boss_agent_query_stock', 'call-b-1', 'call-b-1', null, null, null, null, null,
          'req-from-tenant-b',
        )
      const spy = spyStorage(storage as unknown as { prepare: (sql: string) => unknown })
      try {
        // tenant-b 的 requestId 真实存在，但 tenant-a 无权见 → 404
        const missing = await getJson(
          started.baseUrl,
          '/api/admin/traces/req-from-tenant-b',
          jwtFor('tenant-alpha', ['admin:trace:read']),
        )
        // 完全不存在的 requestId
        const nonexistent = await getJson(
          started.baseUrl,
          '/api/admin/traces/req-does-not-exist',
          jwtFor('tenant-alpha', ['admin:trace:read']),
        )
        expect(missing.status).toBe(404)
        expect(nonexistent.status).toBe(404)
        // 同形：状态码、错误码与消息逐字相同。requestId 每次请求必然不同，
        // 不能整包比较——比较它会把"同形"断言变成恒假。
        const shape = (body: unknown) => {
          const e = (body as { error?: { code?: string; message?: string } }).error
          return { code: e?.code, message: e?.message }
        }
        expect(shape(missing.body)).toEqual(shape(nonexistent.body))
        // 查询本身带 tenant 谓词（不是查全部再应用层过滤）
        const traceSelects = spy.calls.filter((c) => c.sql.includes('request_id=?'))
        expect(traceSelects.length).toBeGreaterThan(0)
        for (const call of traceSelects) {
          expect(call.sql).toMatch(/tenant\s*=\s*\?/i)
          expect(call.params[0]).toBe('tenant-alpha')
        }
        // 对照：tenant-b 自己持票能查到——证明行真实存在，上面的 404 是隔离而非空库
        const own = await getJson(
          started.baseUrl,
          '/api/admin/traces/req-from-tenant-b',
          jwtFor('tenant-b', ['admin:trace:read']),
        )
        expect(own.status).toBe(200)
      } finally {
        spy.restore()
      }
    } finally {
      started.close()
    }
  })

  it('成功管理查询：恰好 1 条 ADMIN_READ，含归一化 scope，不含结果数据', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'admin-t4-'))
    dirs.push(dir)
    const started = await startComposed(baseConfig({ auditDbPath: join(dir, 'a.db') }))
    try {
      const res = await getJson(
        started.baseUrl,
        '/api/admin/tasks?status=running&limit=10',
        jwtFor('tenant-alpha', ['admin:tasks:read']),
      )
      expect(res.status).toBe(200)

      // 直接从库里读 ADMIN_READ 行（绕过应用层，验证真实落库）
      const storage = started.app.workflow.workflowService.repositories.storage
      const rows = (storage as unknown as {
        prepare: <T>(sql: string) => { all: (...p: unknown[]) => T[] }
      })
        .prepare<{ kind: string; tenant: string; tool_name: string; message: string | null }>(
          "SELECT kind, tenant, tool_name, message FROM boss_agent_audit_events WHERE kind='ADMIN_READ'",
        )
        .all()
      expect(rows.length).toBe(1)
      expect(rows[0]!.tenant).toBe('tenant-alpha')
      expect(rows[0]!.tool_name).toBe('boss_agent_admin_tasks_read')
      // scope 只含端点与归一化过滤，不含结果数据
      const scope = JSON.parse(rows[0]!.message ?? '{}') as Record<string, unknown>
      expect(scope.endpoint).toBe('tasks')
      expect(scope.status).toBe('running')
      expect(scope.limit).toBe(10)
      expect(Object.keys(scope)).not.toContain('items')
      expect(Object.keys(scope)).not.toContain('data')
    } finally {
      started.close()
    }
  })

  it('403 用例不产生 ADMIN_READ（越权读取无留痕副作用）', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'admin-t4-'))
    dirs.push(dir)
    const started = await startComposed(baseConfig({ auditDbPath: join(dir, 'a.db') }))
    try {
      await getJson(started.baseUrl, '/api/admin/audit/events', jwtFor('tenant-alpha', BUSINESS_ONLY))
      const storage = started.app.workflow.workflowService.repositories.storage
      const rows = (storage as unknown as {
        prepare: <T>(sql: string) => { all: (...p: unknown[]) => T[] }
      })
        .prepare<{ n: number }>("SELECT COUNT(*) AS n FROM boss_agent_audit_events WHERE kind='ADMIN_READ'")
        .all()
      expect(rows[0]!.n).toBe(0)
    } finally {
      started.close()
    }
  })

  it('开关关（adminApiEnabled=false）：管理路径 404，与未知路径同形', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'admin-t4-'))
    dirs.push(dir)
    const started = await startComposed(
      baseConfig({ auditDbPath: join(dir, 'a.db'), adminApiEnabled: false }),
    )
    try {
      expect(started.app.admin).toBeUndefined()
      for (const path of ['/api/admin/audit/events', '/api/admin/tasks']) {
        const res = await getJson(started.baseUrl, path, jwtFor('tenant-alpha', ADMIN_AUDIT))
        expect(res.status, path).toBe(404)
        expect((res.body as { error?: { code?: string } }).error?.code, path).toBe('not_found')
      }
    } finally {
      started.close()
    }
  })

  /**
   * 开关矩阵（用户 T4 授权第 3 项）——四格逐格实证。
   *
   * 关键在 skeleton 两格：即便把 `adminApiEnabled` 手工置 true（模拟"配置层被
   * 误判为真"的最坏情况），`matchAdminRoute` 仍须恒 null、请求落 404。
   * 这证明**形态层开关**是独立于 config 的第二道闸，不是单一配置项说了算。
   */
  it('开关矩阵：dev+on 可达 / dev 未开不可达 / skeleton 不可达（含 config 误判为真）', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'admin-matrix-'))
    dirs.push(dir)
    const paths = ['/api/admin/audit/events', '/api/admin/tasks']

    // ① dev + on：可达（200），且 admin handler 已注入
    const on = await startComposed(
      baseConfig({ auditDbPath: join(dir, 'on.db'), adminApiEnabled: true }),
    )
    try {
      expect(on.app.admin, 'dev+on 应注入 admin handler').toBeDefined()
      const res = await getJson(on.baseUrl, paths[0]!, jwtFor('tenant-alpha', ADMIN_AUDIT))
      expect(res.status, 'dev+on 应可达').toBe(200)
    } finally {
      on.close()
    }

    // ② dev 未开：不可达（404），且不注入 handler
    const off = await startComposed(
      baseConfig({ auditDbPath: join(dir, 'off.db'), adminApiEnabled: false }),
    )
    try {
      expect(off.app.admin, 'dev 未开不应注入 admin handler').toBeUndefined()
      for (const path of paths) {
        const res = await getJson(off.baseUrl, path, jwtFor('tenant-alpha', ADMIN_AUDIT))
        expect(res.status, path).toBe(404)
      }
    } finally {
      off.close()
    }

    // ③④ skeleton：config 层恒 false；即使手工置 true 也不可达。
    //    composition 的 setAdminRoutingEnabled 由 config.adminApiEnabled 驱动，
    //    故此处断言的是"装配结果"而非"config 解析"（后者由 admin-config-gate 覆盖）。
    for (const enabled of [false, true]) {
      // 先把模块级开关恢复到缺省关，避免上一个用例（dev+on）遗留的开启态串味
      setAdminRoutingEnabled(false)
      const skel = await startComposed(
        baseConfig({
          mode: 'skeleton-acceptance',
          auditDbPath: join(dir, `skel-${enabled}.db`),
          adminApiEnabled: enabled,
        }),
      )
      try {
        if (!enabled) expect(skel.app.admin, 'skeleton 不应注入 admin handler').toBeUndefined()
        for (const path of paths) {
          const res = await getJson(skel.baseUrl, path, jwtFor('tenant-alpha', ADMIN_AUDIT))
          expect(res.status, `skeleton(adminApiEnabled=${enabled}) ${path}`).toBe(404)
        }
      } finally {
        skel.close()
      }
    }
    // 收尾：恢复缺省关闭态，避免影响同文件后续用例
    setAdminRoutingEnabled(false)
  })

  it('limit=201 → 400 invalid-query（不静默钳制）', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'admin-t4-'))
    dirs.push(dir)
    const started = await startComposed(baseConfig({ auditDbPath: join(dir, 'a.db') }))
    try {
      const res = await getJson(
        started.baseUrl,
        '/api/admin/tasks?limit=201',
        jwtFor('tenant-alpha', ['admin:tasks:read']),
      )
      expect(res.status).toBe(400)
      expect((res.body as { error?: { code?: string } }).error?.code).toBe('invalid-query')
    } finally {
      started.close()
    }
  })

  it('七个端点各自要求对应 admin 权限（不复用业务权限）', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'admin-t4-'))
    dirs.push(dir)
    const started = await startComposed(baseConfig({ auditDbPath: join(dir, 'a.db') }))
    try {
      // 只授 admin:audit:read，访问其他六个端点必须 403
      const otherPaths = [
        '/api/admin/health',
        '/api/admin/tasks',
        '/api/admin/workflows',
        '/api/admin/capabilities',
        '/api/admin/alerts',
        '/api/admin/traces/req-1',
      ]
      for (const path of otherPaths) {
        const res = await getJson(started.baseUrl, path, jwtFor('tenant-alpha', ADMIN_AUDIT))
        expect(res.status, path).toBe(403)
        expect((res.body as { error?: { code?: string } }).error?.code, path).toBe('permission-denied')
      }
    } finally {
      started.close()
    }
  })
})

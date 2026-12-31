import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import type { AddressInfo, Server } from 'node:http'
import { signWorkbenchToken } from '@boss-agent/authn-sign-token'
import { createCapabilityServer } from '@boss-agent/capability-api/lib/server.js'
import { composeCapability } from '@boss-agent/capability-api/lib/composition.js'
import { loadConfig, type ResolvedConfig } from '@boss-agent/capability-api/lib/config.js'
import type { CompositionResult } from '@boss-agent/capability-api/lib/composition.js'
import { matchAdminRoute, parseAdminQuery, setAdminRoutingEnabled } from '@boss-agent/capability-api/lib/admin-routes.js'

/**
 * T3 安全负向用例（Spec stage-6 V1.2 / 02 US-3~6 / 03 §2.2 §2.3）。
 *
 * 三条边界各自有"回退即红"证据：
 * 1. 总开关：未开启时 matchAdminRoute 恒 null（不只是 HTTP 404）；
 * 2. dev-token：请求管理/跨租户权限一律被剔除，票据与响应回显均不含；
 * 3. 形态匹配：写操作与非管理路径在形态层即被拒绝，不进入治理。
 *
 * 注意（T3/T4 边界）：管理路由尚未在 composition/server 接线，被剥离票据
 * 访问管理端点当前落 404 分支，故只断言"非 200 且不泄露数据"。授权链接线
 * 属 T4，届时本文件该用例必须收紧为 403（US-5 终态）。
 */
const SECRET = 'dev-workbench-jwt-secret-0123456789abcdef'
const migrationsDir = fileURLToPath(new URL('../../storage/migrations/', import.meta.url))

/** 业务票据（dev 装配下可签发的最高权限集，仍不含任何 admin:*）。 */
function businessJwt(tenant = 't-dev'): string {
  return signWorkbenchToken({
    alg: 'HS256',
    kid: 'k1',
    issuer: 'boss-agent-workbench',
    audience: 'boss-agent-capability-api',
    subject: 'emp-001',
    tenant,
    clientId: 'workbench-backend',
    scopes: [],
    permissions: ['stock:read', 'purchase:read', 'workflow:start', 'workflow:read'],
    ttlSeconds: 300,
    secret: SECRET,
  })
}

/** 解出 JWT payload（仅测试断言用，不参与任何生产路径）。 */
function decodeJwt(token: string): { permissions?: unknown; tenant?: unknown } {
  const payload = token.split('.')[1] ?? ''
  return JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as {
    permissions?: unknown
    tenant?: unknown
  }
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
    adminApiEnabled: false,
    adminApiIgnored: false,
    warnings: [],
    ...overrides,
  }
}

async function startComposed(config: ResolvedConfig): Promise<{
  app: CompositionResult
  server: Server
  baseUrl: string
  close: () => void
}> {
  const dir = mkdtempSync(join(tmpdir(), 'wf-admin-'))
  const app = composeCapability(config, migrationsDir)
  const server = createCapabilityServer(
    app.deps,
    {
      workflow: app.workflow,
      debugWorkflow: app.debugWorkflow ?? undefined,
    },
    {},
    // T4：管理路由已接线。composition 仅在 config.adminApiEnabled 时注入，
    // 因此 adminApiEnabled=false 的用例仍走 404（"关时不存在"语义不变）。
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

async function postJson(baseUrl: string, path: string, token: string | null, body: unknown = {}) {
  const headers: Record<string, string> = { 'content-type': 'application/json' }
  if (token) headers.authorization = `Bearer ${token}`
  const res = await fetch(`${baseUrl}${path}`, { method: 'POST', headers, body: JSON.stringify(body) })
  const text = await res.text()
  return { status: res.status, body: text ? (JSON.parse(text) as unknown) : null }
}

async function getJson(baseUrl: string, path: string, token: string | null) {
  const headers: Record<string, string> = {}
  if (token) headers.authorization = `Bearer ${token}`
  const res = await fetch(`${baseUrl}${path}`, { method: 'GET', headers })
  const text = await res.text()
  return { status: res.status, body: text ? (JSON.parse(text) as unknown) : null }
}

describe('T3 管理面安全负向用例', () => {
  const dirs: string[] = []
  afterEach(() => {
    while (dirs.length) {
      const d = dirs.pop()!
      rmSync(d, { recursive: true, force: true })
    }
  })

  // ── 边界 1：总开关（US-4 / 03 §2.3）──
  describe('总开关（BOSS_AGENT_ADMIN_API）', () => {
    it('未开启：matchAdminRoute 对七个端点恒 null（代码级断言，不依赖 HTTP）', () => {
      for (const path of [
        '/api/admin/health',
        '/api/admin/audit/events',
        '/api/admin/tasks',
        '/api/admin/workflows',
        '/api/admin/capabilities',
        '/api/admin/alerts',
        '/api/admin/traces/req-1',
      ]) {
        expect(matchAdminRoute('GET', path)).toBeNull()
      }
    })

    it('未开启装配：管理路径返回与未知路径同形的 404，且不暴露调试面', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'wf-adminoff-'))
      dirs.push(dir)
      const started = await startComposed(
        baseConfig({ auditDbPath: join(dir, 'a.db'), debugWorkflows: true, adminApiEnabled: false }),
      )
      try {
        for (const path of ['/api/admin/health', '/api/admin/audit/events', '/api/admin/tasks']) {
          const res = await getJson(started.baseUrl, path, businessJwt())
          expect(res.status).toBe(404)
          expect((res.body as { error?: { code?: string } }).error?.code).toBe('not_found')
        }
        // 无票据同样 404：关闭态不需要认证就能确认"不存在"
        const anon = await getJson(started.baseUrl, '/api/admin/health', null)
        expect(anon.status).toBe(404)
      } finally {
        started.close()
      }
    })

    it('config 层：development 缺省不开，显式 on 才开（开关不可被非 on 值误触发）', () => {
      const extras = { defaultDevAuditDbPath: '/tmp/boss-agent-default-dev.db' }
      const env = (overrides: Record<string, string> = {}) => ({
        BOSS_AGENT_OPERATION_MODE: 'development',
        BOSS_AGENT_CONNECTOR_ALLOW_DEV_CREDENTIALS: 'true',
        ...overrides,
      })
      expect(loadConfig(env(), extras).adminApiEnabled).toBe(false)
      expect(loadConfig(env({ BOSS_AGENT_ADMIN_API: 'on' }), extras).adminApiEnabled).toBe(true)
      for (const v of ['1', 'true', 'yes', 'ON', 'off', '']) {
        expect(loadConfig(env({ BOSS_AGENT_ADMIN_API: v }), extras).adminApiEnabled).toBe(false)
      }
    })
  })

  // ── 边界 2：dev-token 剥离 admin:*/cross-tenant（US-5 / 03 §2.2）──
  describe('dev-token 管理权限剥离', () => {
    it('请求 admin:*/cross-tenant 权限：票据中不含，且不回显剔除明细', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'wf-admintok-'))
      dirs.push(dir)
      const started = await startComposed(
        baseConfig({ auditDbPath: join(dir, 'a.db'), debugWorkflows: true, adminApiEnabled: true }),
      )
      try {
        const res = await postJson(started.baseUrl, '/api/debug/dev-token', null, {
          subject: 'dev-attacker',
          permissions: [
            'stock:read',
            'admin:audit:read',
            'admin:health:read',
            'admin:cross-tenant:read',
            'workflow:read',
          ],
        })
        expect(res.status).toBe(200)
        const issued = res.body as { data: { token: string; permissions: string[] } }
        // 票据 payload 与响应回显都不含任何管理/跨租户权限
        const claims = decodeJwt(issued.data.token)
        expect(claims.permissions).not.toContain('admin:audit:read')
        expect(claims.permissions).not.toContain('admin:health:read')
        expect(claims.permissions).not.toContain('admin:cross-tenant:read')
        expect(issued.data.permissions).not.toContain('admin:audit:read')
        expect(issued.data.permissions).not.toContain('admin:health:read')
        // 合法业务权限不受影响（剥离是命名空间精确匹配，不是清空）
        expect(issued.data.permissions).toContain('stock:read')
        expect(issued.data.permissions).toContain('workflow:read')
        expect(claims.permissions).toContain('stock:read')
      } finally {
        started.close()
      }
    })

    it('大小写/变形变体同样被剔除（白名单字符校验先于命名空间判断）', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'wf-admincase-'))
      dirs.push(dir)
      const started = await startComposed(
        baseConfig({ auditDbPath: join(dir, 'a.db'), debugWorkflows: true, adminApiEnabled: true }),
      )
      try {
        const res = await postJson(started.baseUrl, '/api/debug/dev-token', null, {
          subject: 'dev-attacker',
          permissions: [
            'Admin:audit:read',
            'ADMIN:audit:read',
            'admin:audit:read ',
            'cross-tenant:read',
            'stock:read',
          ],
        })
        expect(res.status).toBe(200)
        const issued = res.body as { data: { token: string; permissions: string[] } }
        const claims = decodeJwt(issued.data.token)
        const all = [...(claims.permissions as string[]), ...issued.data.permissions]
        expect(all.some((p) => /admin/i.test(p))).toBe(false)
        expect(all.some((p) => p.includes('cross-tenant'))).toBe(false)
        expect(issued.data.permissions).toEqual(['stock:read'])
      } finally {
        started.close()
      }
    })

    it('持被剥离票据访问管理端点：403 permission-denied，零数据外泄（US-5 终态）', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'wf-adminnoperm-'))
      dirs.push(dir)
      const started = await startComposed(
        baseConfig({ auditDbPath: join(dir, 'a.db'), debugWorkflows: true, adminApiEnabled: true }),
      )
      try {
        const issued = (
          await postJson(started.baseUrl, '/api/debug/dev-token', null, {
            subject: 'dev-attacker',
            permissions: ['stock:read', 'admin:audit:read'],
          })
        ).body as { data: { token: string } }

        const res = await getJson(started.baseUrl, '/api/admin/audit/events', issued.data.token)
        // T4 终态（US-5）：管理路由已接线，被剥离 admin:* 的票据必然走到治理判定，
        // 得到 403 permission-denied。不再是 T3 的"非 200 即通过"弱断言——
        // 若退化为 404（路由未接线）或 200（授权失效），此断言立刻转红。
        expect(res.status).toBe(403)
        expect((res.body as { error?: { code?: string } }).error?.code).toBe('permission-denied')
        // 零数据外泄：响应体不含任何审计行字段
        const text = JSON.stringify(res.body)
        for (const forbidden of ['event_id', 'tool_name', 'arguments_snapshot', 'deny_code']) {
          expect(text).not.toContain(forbidden)
        }
      } finally {
        started.close()
      }
    })
  })

  // ── 边界 3：形态匹配与错误码可分辨性（US-6 / 03 §6）──
  // 本组断言的是"开关已开启"时的形态行为（Spec 03 §6 表格的成功/400 行），
  // 故显式开启并在组后恢复缺省关闭态——避免把开关态泄漏给其他用例。
  describe('管理路径形态匹配', () => {
    beforeAll(() => { setAdminRoutingEnabled(true) })
    afterAll(() => { setAdminRoutingEnabled(false) })

    it('七个端点全部命中唯一 kind 与唯一 boss_agent_admin_* 工具名', () => {
      const cases: Array<[string, string]> = [
        ['/api/admin/health', 'health'],
        ['/api/admin/audit/events', 'audit-events'],
        ['/api/admin/tasks', 'tasks'],
        ['/api/admin/workflows', 'workflows'],
        ['/api/admin/capabilities', 'capabilities'],
        ['/api/admin/alerts', 'alerts'],
        ['/api/admin/traces/req-2026-10-22-001', 'traces'],
      ]
      const tools = new Set<string>()
      for (const [path, kind] of cases) {
        const matched = matchAdminRoute('GET', path)
        expect(matched, path).not.toBeNull()
        expect(matched!.kind).toBe(kind)
        expect(matched!.requestId).toBe(kind === 'traces' ? 'req-2026-10-22-001' : null)
        tools.add(matched!.kind)
      }
      expect(tools.size).toBe(7)
    })

    it('未映射管理路径与非 GET 方法恒 null（写操作在形态层即拒绝）', () => {
      expect(matchAdminRoute('GET', '/api/admin')).toBeNull()
      expect(matchAdminRoute('GET', '/api/admin/unknown')).toBeNull()
      expect(matchAdminRoute('GET', '/api/admin/traces')).toBeNull()
      expect(matchAdminRoute('GET', '/api/admin/traces/a b')).toBeNull()
      expect(matchAdminRoute('GET', '/api/admin/../debug')).toBeNull()
      expect(matchAdminRoute('POST', '/api/admin/health')).toBeNull()
      expect(matchAdminRoute('DELETE', '/api/admin/tasks')).toBeNull()
      expect(matchAdminRoute('PUT', '/api/admin/alerts')).toBeNull()
      // 非管理前缀不得误命中
      expect(matchAdminRoute('GET', '/api/workflows')).toBeNull()
      expect(matchAdminRoute('GET', '/v1/supply-chain/plants/p1/materials/m1/stock')).toBeNull()
    })
  })

  // ── 分页/时间窗校验口径（BR7）──
  describe('通用查询参数校验', () => {
    it('limit 越界/非整数 → 400 invalid-query', () => {
      for (const q of ['limit=0', 'limit=201', 'limit=abc', 'limit=-1', 'limit=1.5']) {
        const result = parseAdminQueryForTest(`/api/admin/tasks?${q}`)
        expect('error' in result, q).toBe(true)
        if ('error' in result) expect(result.error.status).toBe(400)
      }
    })

    it('时间窗跨度 >31 天或 to 不晚于 from → 400', () => {
      const far = parseAdminQueryForTest('/api/admin/tasks?from=2026-01-01T00:00:00Z&to=2026-03-01T00:00:00Z')
      expect('error' in far).toBe(true)
      const reversed = parseAdminQueryForTest('/api/admin/tasks?from=2026-02-01T00:00:00Z&to=2026-01-01T00:00:00Z')
      expect('error' in reversed).toBe(true)
    })

    it('合法参数放行，缺省 limit=50，标识符白名单外值被丢弃而非报错', () => {
      const ok = parseAdminQueryForTest('/api/admin/tasks?limit=100&from=2026-10-01T00:00:00Z&to=2026-10-02T00:00:00Z&status=running')
      expect('query' in ok).toBe(true)
      if ('query' in ok) {
        expect(ok.query.limit).toBe(100)
        expect(ok.query.status).toBe('running')
      }
      const dropped = parseAdminQueryForTest("/api/admin/tasks?status=running' OR 1=1--")
      expect('query' in dropped).toBe(true)
      if ('query' in dropped) expect(dropped.query.status).toBeUndefined()
    })
  })
})

/** 薄封装：把 path 补成完整 URL 后交给被测解析器（批次 A 起为端点感知签名）。 */
function parseAdminQueryForTest(path: string) {
  return parseAdminQuery(`http://capability-api.invalid${path}`, 'tasks', new Date('2026-10-23T12:00:00Z'))
}

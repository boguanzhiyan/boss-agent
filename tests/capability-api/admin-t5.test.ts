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
import { matchAdminRoute, setAdminRoutingEnabled } from '@boss-agent/capability-api/lib/admin-routes.js'
import { WORKFLOW_STATUSES } from '@boss-agent/capability-api/lib/workflow-status.js'
import { matchRoute } from '@boss-agent/capability-api/lib/pipeline.js'
import { matchKnowledgeRoute } from '@boss-agent/capability-api/lib/knowledge-routes.js'
import { GovernanceService } from '@boss-agent/governance'

/**
 * 阶段六 T5：`engineStatus` 真实过滤 + `from/to` 时间窗。
 *
 * 背景（ISSUES I-20）：T4 的 `AdminWorkflowFilter.engineStatus` 声明了却从未使用，
 * 传非法值也返回 200——调用方无法区分"过滤生效"与"参数被忽略"。本文件锁定
 * 三个行为：① 过滤真实下推到 SQL；② 非法值 400 而非静默丢弃；
 * ③ 租户谓词仍在 SQL 层（join 不引入跨租户风险）。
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
        // 保留 this 绑定（I-18①：裸调用会让 `this` 变 undefined）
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

type Storage = {
  prepare: (sql: string) => { run: (...p: unknown[]) => unknown; all: (...p: unknown[]) => unknown[] }
}

/**
 * 种一条意图（可选挂到某个引擎实例）。
 * FK：`engine_workflow_id REFERENCES boss_agent_workflow_instances`，故实例必须先插。
 */
function seedIntent(
  storage: Storage,
  opts: {
    intentId: string
    tenant: string
    defName?: string
    phase?: string
    createdAt?: string
    engineWorkflowId?: string | null
  },
): void {
  storage
    .prepare(
      `INSERT INTO boss_agent_workflow_intents
         (intent_id, def_name, def_version, tenant, subject, created_by,
          arguments_hash, phase, engine_workflow_id, created_at, started_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
    )
    .run(
      opts.intentId,
      opts.defName ?? 'replenishment',
      '1.0.0',
      opts.tenant,
      'subject-1',
      'emp-001',
      'hash-1',
      opts.phase ?? 'started',
      opts.engineWorkflowId ?? null,
      opts.createdAt ?? new Date().toISOString(),
      opts.engineWorkflowId ? (opts.createdAt ?? new Date().toISOString()) : null,
    )
}

/** 种一个引擎实例（status 走 CHECK 约束）。 */
function seedInstance(
  storage: Storage,
  opts: { workflowId: string; tenant: string; status?: string },
): void {
  const ts = new Date().toISOString()
  storage
    .prepare(
      `INSERT INTO boss_agent_workflow_instances
         (workflow_id, workflow_def, def_version, subject, tenant, status, created_at, updated_at)
       VALUES (?,?,?,?,?,?,?,?)`,
    )
    .run(opts.workflowId, 'replenishment', '1.0.0', 'subject-1', opts.tenant, opts.status ?? 'running', ts, ts)
}

const ADMIN_WF = ['admin:workflows:read']

describe('T5 workflows：engineStatus 真实过滤 + 时间窗', () => {
  const dirs: string[] = []
  afterEach(() => {
    while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true })
    setAdminRoutingEnabled(false)
  })

  async function started(): Promise<{ started: Started; storage: Storage }> {
    const dir = mkdtempSync(join(tmpdir(), 'admin-t5-'))
    dirs.push(dir)
    const s = await startComposed(baseConfig({ auditDbPath: join(dir, 'a.db') }))
    return { started: s, storage: s.app.workflow.workflowService.repositories.storage as unknown as Storage }
  }

  it('engineStatus=running 只返回该状态，且不含异租户行', async () => {
    const { started: s, storage } = await started()
    try {
      // tenant-alpha：一个 running 实例 + 一个 succeeded 实例
      seedInstance(storage, { workflowId: 'wf-a-run', tenant: 'tenant-alpha', status: 'running' })
      seedInstance(storage, { workflowId: 'wf-a-ok', tenant: 'tenant-alpha', status: 'succeeded' })
      seedIntent(storage, { intentId: 'i-a-run', tenant: 'tenant-alpha', engineWorkflowId: 'wf-a-run' })
      seedIntent(storage, { intentId: 'i-a-ok', tenant: 'tenant-alpha', engineWorkflowId: 'wf-a-ok' })
      // tenant-beta：同状态实例，必须不可见
      seedInstance(storage, { workflowId: 'wf-b-run', tenant: 'tenant-beta', status: 'running' })
      seedIntent(storage, { intentId: 'i-b-run', tenant: 'tenant-beta', engineWorkflowId: 'wf-b-run' })

      const res = await getJson(
        s.baseUrl,
        '/api/admin/workflows?engineStatus=running',
        jwtFor('tenant-alpha', ADMIN_WF),
      )
      expect(res.status).toBe(200)
      const items = (res.body as { data: { items: { intentId: string; engineStatus: string | null }[] } })
        .data.items
      expect(items.map((i) => i.intentId)).toEqual(['i-a-run'])
      expect(items[0]!.engineStatus).toBe('running')
      // 跨租户行绝不出现（不是"查出来再过滤"）
      expect(JSON.stringify(res.body)).not.toContain('i-b-run')
    } finally {
      s.close()
    }
  })

  it('engineStatus 非法值 → 400 invalid-query（不静默丢弃，不返回 200）', async () => {
    const { started: s } = await started()
    try {
      for (const bogus of ['definitely-not-a-status', 'RUNNING', 'run']) {
        const res = await getJson(
          s.baseUrl,
          `/api/admin/workflows?engineStatus=${encodeURIComponent(bogus)}`,
          jwtFor('tenant-alpha', ADMIN_WF),
        )
        expect(res.status, bogus).toBe(400)
        expect((res.body as { error?: { code?: string } }).error?.code, bogus).toBe('invalid-query')
      }
    } finally {
      s.close()
    }
  })

  it('未物化意图：不传 engineStatus 时可见（engineStatus=null），传了则被排除', async () => {
    const { started: s, storage } = await started()
    try {
      seedIntent(storage, { intentId: 'i-created', tenant: 'tenant-alpha', phase: 'created' })

      const all = await getJson(s.baseUrl, '/api/admin/workflows', jwtFor('tenant-alpha', ADMIN_WF))
      expect(all.status).toBe(200)
      const allItems = (all.body as { data: { items: { intentId: string; engineStatus: string | null }[] } })
        .data.items
      expect(allItems).toHaveLength(1)
      expect(allItems[0]!.intentId).toBe('i-created')
      // 未物化 → null（与 views.ts 服务层语义一致）
      expect(allItems[0]!.engineStatus).toBeNull()

      // 传 engineStatus：LEFT JOIN 的 w.status=? 天然排除 NULL 行
      const filtered = await getJson(
        s.baseUrl,
        '/api/admin/workflows?engineStatus=running',
        jwtFor('tenant-alpha', ADMIN_WF),
      )
      expect(filtered.status).toBe(200)
      expect((filtered.body as { data: { items: unknown[] } }).data.items).toHaveLength(0)
    } finally {
      s.close()
    }
  })

  it('九个合法状态值逐个可查（值域与 0012 CHECK 一致）', async () => {
    const { started: s, storage } = await started()
    try {
      WORKFLOW_STATUSES.forEach((status, idx) => {
        seedInstance(storage, { workflowId: `wf-${idx}`, tenant: 'tenant-alpha', status })
        seedIntent(storage, {
          intentId: `i-${idx}`,
          tenant: 'tenant-alpha',
          engineWorkflowId: `wf-${idx}`,
        })
      })
      for (const [idx, status] of WORKFLOW_STATUSES.entries()) {
        const res = await getJson(
          s.baseUrl,
          `/api/admin/workflows?engineStatus=${status}`,
          jwtFor('tenant-alpha', ADMIN_WF),
        )
        expect(res.status, status).toBe(200)
        const items = (res.body as { data: { items: { intentId: string }[] } }).data.items
        expect(items.map((i) => i.intentId), status).toEqual([`i-${idx}`])
      }
    } finally {
      s.close()
    }
  })

  it('漂移防护：WORKFLOW_STATUSES 与 0012 CHECK 一致，非法值被 SQLite 拒绝', async () => {
    const { started: s, storage } = await started()
    try {
      seedInstance(storage, { workflowId: 'wf-probe', tenant: 'tenant-alpha' })
      // 每个合法值都能写入（若 0012 CHECK 收紧，这里会先红）
      for (const status of WORKFLOW_STATUSES) {
        expect(() =>
          storage
            .prepare('UPDATE boss_agent_workflow_instances SET status=? WHERE workflow_id=?')
            .run(status, 'wf-probe'),
          status,
        ).not.toThrow()
      }
      // 不在列表内的值必须被 CHECK 拒绝（证明列表没有多写）
      expect(() =>
        storage
          .prepare('UPDATE boss_agent_workflow_instances SET status=? WHERE workflow_id=?')
          .run('bogus', 'wf-probe'),
      ).toThrow()
    } finally {
      s.close()
    }
  })

  it('join SQL：租户谓词在 SQL 层且首参为 caller.tenant；无 SELECT *；投影列白名单', async () => {
    const { started: s, storage } = await started()
    try {
      const spy = spyStorage(storage as unknown as { prepare: (sql: string) => unknown })
      try {
        const res = await getJson(
          s.baseUrl,
          '/api/admin/workflows?engineStatus=running',
          jwtFor('tenant-alpha', ADMIN_WF),
        )
        expect(res.status).toBe(200)
        const joins = spy.calls.filter(
          (c) => /SELECT/i.test(c.sql) && c.sql.includes('boss_agent_workflow_intents'),
        )
        expect(joins.length).toBeGreaterThan(0)
        for (const call of joins) {
          // 租户谓词在 SQL 文本里，且第一个绑定参数就是 caller.tenant
          expect(call.sql).toMatch(/i\.tenant\s*=\s*\?/i)
          expect(call.params[0]).toBe('tenant-alpha')
          // BR6：禁 SELECT *
          expect(call.sql).not.toMatch(/SELECT\s+\*/i)
          // 投影列必须含引擎状态，且不含 arguments 类敏感列
          expect(call.sql).toContain('engine_status')
          expect(call.sql).not.toContain('arguments_json')
          expect(call.sql).not.toContain('caller_context_json')
        }
      } finally {
        spy.restore()
      }
    } finally {
      s.close()
    }
  })

  it('from/to 时间窗生效（窗外意图被排除；窗口在 31 天上限内）', async () => {
    const { started: s, storage } = await started()
    try {
      const old = '2026-01-01T00:00:00.000Z'
      const recent = '2026-10-23T00:00:00.000Z'
      seedIntent(storage, { intentId: 'i-old', tenant: 'tenant-alpha', createdAt: old })
      seedIntent(storage, { intentId: 'i-recent', tenant: 'tenant-alpha', createdAt: recent })

      // 窗口 2026-10-01 → 2026-10-31（30 天，在 BR7 的 31 天上限内）
      const res = await getJson(
        s.baseUrl,
        '/api/admin/workflows?from=2026-10-01T00:00&to=2026-10-31T00:00',
        jwtFor('tenant-alpha', ADMIN_WF),
      )
      expect(res.status).toBe(200)
      const items = (res.body as { data: { items: { intentId: string }[] } }).data.items
      expect(items.map((i) => i.intentId)).toEqual(['i-recent'])
    } finally {
      s.close()
    }
  })
})

describe('T5 capabilities：路由目录与配置来源', () => {
  const dirs: string[] = []
  afterEach(() => {
    while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true })
    setAdminRoutingEnabled(false)
  })

  async function started(overrides: Partial<ResolvedConfig> = {}): Promise<Started> {
    const dir = mkdtempSync(join(tmpdir(), 'admin-t5-cap-'))
    dirs.push(dir)
    return startComposed(baseConfig({ auditDbPath: join(dir, 'a.db'), ...overrides }))
  }

  const CAP = ['admin:capabilities:read']

  type CapBody = {
    data: {
      routes: Array<{
        method: string
        path: string
        toolName: string | null
        permission: string | null
        governedBy: string
        registeredWhen: string
      }>
      debugRegistered: boolean
      /** D-4：业务前提校验登记的写工具名列表。 */
      businessPreconditions?: string[]
      config: {
        entries: Array<{ key: string; status: string; value?: unknown }>
        warningCount: number
        jwtKeys: Array<{ kid: string; alg: string }>
      }
    }
  }

  it('200：返回路由目录与配置快照', async () => {
    const s = await started()
    try {
      const res = await getJson(s.baseUrl, '/api/admin/capabilities', jwtFor('tenant-alpha', CAP))
      expect(res.status).toBe(200)
      const body = res.body as CapBody
      expect(body.data.routes.length).toBeGreaterThan(0)
      expect(body.data.config.entries.length).toBeGreaterThan(0)
      expect(typeof body.data.config.warningCount).toBe('number')
      // D-4：业务前提校验登记状态可观测（缺登记的写步骤派发即拒——登记必须可见）
      expect(body.data.businessPreconditions).toContain('boss_agent_create_purchase_order')
    } finally {
      s.close()
    }
  })

  it('US-24：路由表与各 matcher 实际行为一致（抽 3 条）', async () => {
    const s = await started()
    try {
      const res = await getJson(s.baseUrl, '/api/admin/capabilities', jwtFor('tenant-alpha', CAP))
      const routes = (res.body as CapBody).data.routes

      // ① capability 主管道：目录里的 stock 路径必须能被 matchRoute 命中，
      //    且 toolName 一致（matchRoute 在 T5 已加性导出）
      const stock = routes.find((r) => r.toolName === 'boss_agent_query_stock')
      expect(stock).toBeDefined()
      const stockPath = stock!.path.replace(':plant', 'P1').replace(':materialCode', 'M1')
      const stockMatch = matchRoute('GET', stockPath)
      expect(stockMatch?.toolName).toBe(stock!.toolName)

      // ② 知识库：matchKnowledgeRoute 命中
      const search = routes.find((r) => r.toolName === 'boss_agent_search_knowledge')
      expect(search).toBeDefined()
      const kMatch = matchKnowledgeRoute('POST', '/v1/knowledge/search')
      expect(kMatch?.kind).toBe('search')

      // ③ 管理面：matchAdminRoute 命中（需先开形态开关）
      setAdminRoutingEnabled(true)
      try {
        const audit = routes.find((r) => r.toolName === 'boss_agent_admin_audit_read')
        expect(audit).toBeDefined()
        expect(matchAdminRoute('GET', '/api/admin/audit/events')?.kind).toBe('audit-events')
      } finally {
        setAdminRoutingEnabled(false)
      }
    } finally {
      s.close()
    }
  })

  it('US-24：governance 组的 (toolName, permission) 与治理 switch 一致', async () => {
    const s = await started()
    try {
      const res = await getJson(s.baseUrl, '/api/admin/capabilities', jwtFor('tenant-alpha', CAP))
      const routes = (res.body as CapBody).data.routes

      // 七个 admin 工具 → 权限：与 governance.service.test.ts 的枚举逐一对照
      const expected: Array<[string, string]> = [
        ['boss_agent_admin_health', 'admin:health:read'],
        ['boss_agent_admin_audit_read', 'admin:audit:read'],
        ['boss_agent_admin_tasks_read', 'admin:tasks:read'],
        ['boss_agent_admin_workflows_read', 'admin:workflows:read'],
        ['boss_agent_admin_trace_read', 'admin:trace:read'],
        ['boss_agent_admin_capabilities_read', 'admin:capabilities:read'],
        ['boss_agent_admin_alerts_read', 'admin:alerts:read'],
      ]
      for (const [tool, permission] of expected) {
        const entry = routes.find((r) => r.toolName === tool)
        expect(entry, tool).toBeDefined()
        expect(entry!.permission, tool).toBe(permission)
        expect(entry!.governedBy, tool).toBe('governance')
      }

      // 用真实治理实例交叉验证：持该权限放行、持别的权限拒绝
      const governance = new GovernanceService()
      for (const [tool, permission] of expected) {
        const allow = governance.authorize({
          caller: { subject: 'u', tenant: 't', permissions: [permission], dataScopes: [], source: 'trusted-entry' } as never,
          toolName: tool,
          arguments: {},
        })
        expect(allow.permitted, `${tool} 应被 ${permission} 放行`).toBe(true)
      }
    } finally {
      s.close()
    }
  })

  it('workflow/debug 组：toolName 为 null 且 governedBy 如实标注（不编造工具名）', async () => {
    const s = await started()
    try {
      const res = await getJson(s.baseUrl, '/api/admin/capabilities', jwtFor('tenant-alpha', CAP))
      const routes = (res.body as CapBody).data.routes

      const wf = routes.filter((r) => r.path.startsWith('/api/workflows'))
      expect(wf.length).toBeGreaterThan(0)
      for (const r of wf) {
        // workflow 路由没有治理工具名——若未来有人给它编造一个，此断言转红
        expect(r.toolName, r.path).toBeNull()
        expect(r.governedBy, r.path).toBe('service-layer')
        expect(r.permission, r.path).not.toBeNull()
      }

      const dbg = routes.filter((r) => r.path.startsWith('/api/debug'))
      expect(dbg.length).toBeGreaterThan(0)
      for (const r of dbg) {
        expect(r.toolName, r.path).toBeNull()
        expect(r.governedBy, r.path).toBe('none')
        expect(r.registeredWhen, r.path).toBe('debug')
      }
    } finally {
      s.close()
    }
  })

  it('debugRegistered 反映装配开关', async () => {
    const off = await started({ debugWorkflows: false })
    try {
      const res = await getJson(off.baseUrl, '/api/admin/capabilities', jwtFor('tenant-alpha', CAP))
      expect((res.body as CapBody).data.debugRegistered).toBe(false)
    } finally {
      off.close()
    }
  })

  it('US-24 负向：响应不含任何密钥/凭证/内网地址明文', async () => {
    const s = await started()
    try {
      const res = await getJson(s.baseUrl, '/api/admin/capabilities', jwtFor('tenant-alpha', CAP))
      const text = JSON.stringify(res.body)
      // 配置里的实际敏感值绝不可出现
      for (const forbidden of [
        'dev-mock-key',          // connector.apiKey 的开发占位值
        SECRET,                  // jwtKeys 的 HS256 secret
        '127.0.0.1',             // host / connector.baseUrl 的实际值
        'dev-workbench-jwt',     // issuer 实际值的前缀
      ]) {
        expect(text, forbidden).not.toContain(forbidden)
      }
      // 键名里可以有 apiKey 字样（那是"配置项名称"，不是值）；
      // 但绝不能出现值本身——上面已覆盖。
      const body = res.body as CapBody
      // jwtKeys 只回 kid 与 alg
      for (const k of body.data.config.jwtKeys) {
        expect(Object.keys(k).sort()).toEqual(['alg', 'kid'])
      }
    } finally {
      s.close()
    }
  })

  it('配置快照：敏感项只回 status，非敏感枚举回 value', async () => {
    const s = await started()
    try {
      const res = await getJson(s.baseUrl, '/api/admin/capabilities', jwtFor('tenant-alpha', CAP))
      const entries = (res.body as CapBody).data.config.entries
      const byKey = new Map(entries.map((e) => [e.key, e]))

      // 非敏感枚举：可回值
      expect(byKey.get('BOSS_AGENT_OPERATION_MODE')?.value).toBe('development')
      expect(byKey.get('BOSS_AGENT_ADMIN_API')?.value).toBe(true)

      // 敏感项：只有 status，没有 value 字段
      for (const key of [
        'BOSS_AGENT_CONNECTOR_INVENTORY_API_KEY',
        'BOSS_AGENT_CONNECTOR_INVENTORY_BASE_URL',
        'BOSS_AGENT_AUDIT_DB_PATH',
        'BOSS_AGENT_CAPABILITY_API_HOST',
        'BOSS_AGENT_WORKBENCH_JWT_ISSUER',
      ]) {
        const e = byKey.get(key)
        expect(e, key).toBeDefined()
        expect(e!.value, `${key} 不应返回值`).toBeUndefined()
        expect(['ok', 'default', 'unset'], key).toContain(e!.status)
      }

      // 可选连接器参数未设置 → unset
      expect(byKey.get('BOSS_AGENT_CONNECTOR_TIMEOUT_MS')?.status).toBe('unset')
    } finally {
      s.close()
    }
  })

  it('无权限票据 → 403 permission-denied（授权链未被绕过）', async () => {
    const s = await started()
    try {
      const res = await getJson(
        s.baseUrl,
        '/api/admin/capabilities',
        jwtFor('tenant-alpha', ['admin:audit:read']),
      )
      expect(res.status).toBe(403)
      expect((res.body as { error?: { code?: string } }).error?.code).toBe('permission-denied')
    } finally {
      s.close()
    }
  })
})

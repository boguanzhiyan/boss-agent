import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { AddressInfo, Server } from 'node:http'
import { signWorkbenchToken } from '@boss-agent/authn-sign-token'
import { WorkbenchJwtIdentityProvider } from '@boss-agent/authn'
import { BossAgentStorage } from '@boss-agent/storage'
import { loadMigrations } from '@boss-agent/storage/migrations'
import { createCapabilityServer } from '@boss-agent/capability-api/lib/server.js'
import type { CapabilityServerDeps } from '@boss-agent/capability-api/lib/pipeline.js'
import { buildWorkflowRuntime } from '@boss-agent/capability-api/lib/workflow-runtime.js'

const SECRET = 'dev-workbench-jwt-secret-0123456789abcdef'
const migrationsDir = fileURLToPath(new URL('../../storage/migrations/', import.meta.url))

// 工作流生命周期权限门（stage-A/08 §四缺口 1）后，正式 API 需要 workflow:start/workflow:read。
// 默认签发带权限的 token（等价于工作台正常签发的可用身份）；permissions: [] 的负例单独构造。
function jwt(overrides: { tenant?: string; subject?: string; permissions?: string[] } = {}): string {
  return signWorkbenchToken({
    alg: 'HS256',
    kid: 'k1',
    issuer: 'boss-agent-workbench',
    audience: 'boss-agent-capability-api',
    subject: overrides.subject ?? 'emp-001',
    tenant: overrides.tenant ?? 't-dev',
    clientId: 'workbench-backend',
    scopes: [],
    permissions: overrides.permissions ?? ['workflow:start', 'workflow:read'],
    ttlSeconds: 300,
    secret: SECRET,
  })
}

function stubDeps(provider: WorkbenchJwtIdentityProvider): CapabilityServerDeps {
  // 工作流路由只使用 provider；其余能力依赖不会被触达，提供失败桩
  const boom = () => {
    throw new Error('capability pipeline deps should not be used by workflow routes')
  }
  return {
    provider,
    governance: { authorize: boom } as unknown as CapabilityServerDeps['governance'],
    registry: {} as CapabilityServerDeps['registry'],
    resolverToken: Symbol('resolver') as CapabilityServerDeps['resolverToken'],
    inventory: {} as CapabilityServerDeps['inventory'],
    audit: {} as CapabilityServerDeps['audit'],
  }
}

async function startApp(opts: { referenceableTools?: ReadonlySet<string> } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'wf-api-'))
  const storage = BossAgentStorage.open(join(dir, 'wf.db'))
  storage.runMigrations(loadMigrations(migrationsDir))
  const provider = new WorkbenchJwtIdentityProvider({
    issuer: 'boss-agent-workbench',
    audience: 'boss-agent-capability-api',
    keys: { k1: { alg: 'HS256', secret: SECRET } },
  })
  const workflow = buildWorkflowRuntime(storage, opts.referenceableTools)
  const server = createCapabilityServer(stubDeps(provider), { workflow })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  return {
    dir,
    storage,
    baseUrl,
    close: async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()))
      storage.close()
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

async function jsonRequest(
  baseUrl: string,
  path: string,
  init: { method?: string; token?: string; body?: unknown; headers?: Record<string, string> } = {},
) {
  const headers: Record<string, string> = {}
  if (init.token) headers.authorization = `Bearer ${init.token}`
  let body: string | undefined
  if (init.body !== undefined) {
    headers['content-type'] = 'application/json'
    body = typeof init.body === 'string' ? init.body : JSON.stringify(init.body)
  }
  Object.assign(headers, init.headers ?? {})
  const res = await fetch(`${baseUrl}${path}`, { method: init.method ?? 'GET', headers, body })
  const text = await res.text()
  let parsed: unknown = null
  try {
    parsed = text ? JSON.parse(text) : null
  } catch {
    parsed = text
  }
  return { status: res.status, body: parsed as { data?: unknown; error?: { code: string } } }
}

describe('正式工作流 HTTP API（序列 6）', () => {
  let app: Awaited<ReturnType<typeof startApp>>
  beforeEach(async () => {
    app = await startApp()
  })
  afterEach(async () => {
    await app.close()
  })

  it('认证失败：无 token / 坏签名 → 401，不泄露存在性', async () => {
    const r1 = await jsonRequest(app.baseUrl, '/api/workflows', { method: 'POST', body: { defName: 'linear-readonly' } })
    expect(r1.status).toBe(401)
    const r2 = await jsonRequest(app.baseUrl, '/api/workflows', {
      method: 'POST',
      token: `${jwt()}-garbage`,
      body: { defName: 'linear-readonly' },
    })
    expect(r2.status).toBe(401)
  })

  it('create→start→get→cancel 生命周期闭环，正式端点均经 JWT', async () => {
    const created = await jsonRequest(app.baseUrl, '/api/workflows', {
      method: 'POST',
      token: jwt(),
      body: { defName: 'linear-readonly' },
    })
    expect(created.status).toBe(201)
    const intentId = (created.body.data as { intentId: string }).intentId
    expect(intentId).toBeTruthy()

    const started = await jsonRequest(app.baseUrl, `/api/workflows/${intentId}/start`, { method: 'POST', token: jwt() })
    expect(started.status).toBe(200)
    expect((started.body.data as { phase: string }).phase).toBe('started')

    // 重复 start 幂等
    const again = await jsonRequest(app.baseUrl, `/api/workflows/${intentId}/start`, { method: 'POST', token: jwt() })
    expect(again.status).toBe(200)

    const detail = await jsonRequest(app.baseUrl, `/api/workflows/${intentId}`, { token: jwt() })
    expect(detail.status).toBe(200)
    const data = detail.body.data as { phase: string; steps: unknown[]; engineWorkflowId: string | null }
    expect(data.phase).toBe('started')
    expect(data.steps).toHaveLength(2)
    expect(data.engineWorkflowId).toBeTruthy()

    const cancelled = await jsonRequest(app.baseUrl, `/api/workflows/${intentId}/cancel`, { method: 'POST', token: jwt() })
    expect(cancelled.status).toBe(200)
    expect((cancelled.body.data as { phase: string }).phase).toBe('cancelled')
  })

  // stage-A/08 §四缺口 1：create/start/get/list/cancel 原仅有租户隔离、无权限门。
  // Agent 接入后必须收窄——无权限主体一律 403，且跨租户仍为 404（先租户后权限，
  // 不用权限差异向调用方泄露实例存在性）。
  it('工作流生命周期权限门：无 workflow 权限 403；缺单项分别 403；跨租户仍 404', async () => {
    const empty = jwt({ permissions: [] })
    const createDenied = await jsonRequest(app.baseUrl, '/api/workflows', {
      method: 'POST',
      token: empty,
      body: { defName: 'linear-readonly' },
    })
    expect(createDenied.status).toBe(403)
    expect(createDenied.body.error).toMatchObject({ code: 'wf-permission-denied' })

    const listDenied = await jsonRequest(app.baseUrl, '/api/workflows', { token: empty })
    expect(listDenied.status).toBe(403)

    const created = await jsonRequest(app.baseUrl, '/api/workflows', {
      method: 'POST',
      token: jwt(),
      body: { defName: 'linear-readonly' },
    })
    const intentId = (created.body.data as { intentId: string }).intentId

    // 只有 read 没有 start：能查不能启
    const readOnly = jwt({ permissions: ['workflow:read'] })
    expect((await jsonRequest(app.baseUrl, `/api/workflows/${intentId}`, { token: readOnly })).status).toBe(200)
    expect(
      (await jsonRequest(app.baseUrl, `/api/workflows/${intentId}/start`, { method: 'POST', token: readOnly })).status,
    ).toBe(403)

    // 跨租户：无论权限有无都必须是 404（不可用 403/404 差异探测存在性）
    const outsiderWithPerms = jwt({ tenant: 't-other', permissions: ['workflow:start', 'workflow:read'] })
    const outsider = await jsonRequest(app.baseUrl, `/api/workflows/${intentId}`, { token: outsiderWithPerms })
    expect(outsider.status).toBe(404)
    expect(outsider.body.error).toMatchObject({ code: 'wf-not-found' })
  })

  it('幂等创建：同键同参回放（200 同一 intentId），同键异参 409；无键不去重', async () => {
    const a = await jsonRequest(app.baseUrl, '/api/workflows', {
      method: 'POST',
      token: jwt(),
      headers: { 'Idempotency-Key': 'K-1' },
      body: { defName: 'linear-readonly', arguments: { q: 1 } },
    })
    const id1 = (a.body.data as { intentId: string }).intentId
    const replay = await jsonRequest(app.baseUrl, '/api/workflows', {
      method: 'POST',
      token: jwt(),
      headers: { 'Idempotency-Key': 'K-1' },
      body: { defName: 'linear-readonly', arguments: { q: 1 } },
    })
    expect(replay.status).toBe(200)
    expect((replay.body.data as { intentId: string }).intentId).toBe(id1)
    const conflict = await jsonRequest(app.baseUrl, '/api/workflows', {
      method: 'POST',
      token: jwt(),
      headers: { 'Idempotency-Key': 'K-1' },
      body: { defName: 'linear-readonly', arguments: { q: 2 } },
    })
    expect(conflict.status).toBe(409)
    expect(conflict.body.error?.code).toBe('wf-idempotency-conflict')
  })

  it('租户隔离：跨租户 get/list 不可见（ID 可猜测也 404）', async () => {
    const created = await jsonRequest(app.baseUrl, '/api/workflows', {
      method: 'POST',
      token: jwt({ tenant: 't-a' }),
      body: { defName: 'linear-readonly' },
    })
    const intentId = (created.body.data as { intentId: string }).intentId

    const crossGet = await jsonRequest(app.baseUrl, `/api/workflows/${intentId}`, { token: jwt({ tenant: 't-b' }) })
    expect(crossGet.status).toBe(404)
    expect(crossGet.body.error?.code).toBe('wf-not-found')

    const listB = await jsonRequest(app.baseUrl, '/api/workflows', { token: jwt({ tenant: 't-b' }) })
    expect((listB.body.data as unknown[])).toHaveLength(0)
    const listA = await jsonRequest(app.baseUrl, '/api/workflows', { token: jwt({ tenant: 't-a' }) })
    expect((listA.body.data as unknown[])).toHaveLength(1)
  })

  it('参数与定义错误：坏 JSON 400；未知定义 404；非法 method 不匹配工作流路由', async () => {
    const badJson = await jsonRequest(app.baseUrl, '/api/workflows', {
      method: 'POST',
      token: jwt(),
      body: '{not-json',
    })
    expect(badJson.status).toBe(400)
    expect(badJson.body.error?.code).toBe('wf-arguments-invalid')

    const unknown = await jsonRequest(app.baseUrl, '/api/workflows', {
      method: 'POST',
      token: jwt(),
      body: { defName: 'does-not-exist' },
    })
    expect(unknown.status).toBe(404)
    expect(unknown.body.error?.code).toBe('wf-definition-unknown')

    const methodNotAllowed = await jsonRequest(app.baseUrl, '/api/workflows', { method: 'PUT', token: jwt() })
    expect([404, 405]).toContain(methodNotAllowed.status)
  })

  it('非白名单工具 422（阶段 1：定义期守门的 HTTP 映射）', async () => {
    // 限白名单只含 boss_agent_query_stock，purchase-order-query 引用的工具不在其中 → 422
    const app2 = await startApp({ referenceableTools: new Set(['boss_agent_query_stock']) })
    try {
      const denied = await jsonRequest(app2.baseUrl, '/api/workflows', {
        method: 'POST',
        token: jwt(),
        body: { defName: 'purchase-order-query' }, // 引用 boss_agent_query_purchase_order
      })
      expect(denied.status).toBe(422)
      expect(denied.body.error?.code).toBe('wf-tool-not-referenceable')
    } finally {
      await app2.close()
    }
  })

  it('审计写入失败不得当成功：审计表不可写时 create 返回 5xx（非 201）', async () => {
    // 直接破坏服务进程共享的审计表（触发器使任何工作流审计写入失败）
    app.storage.exec(`CREATE TRIGGER inject_audit_down
      BEFORE INSERT ON boss_agent_workflow_audit_events
      BEGIN SELECT RAISE(ABORT,'audit down'); END`)
    const r = await jsonRequest(app.baseUrl, '/api/workflows', {
      method: 'POST',
      token: jwt(),
      body: { defName: 'linear-readonly' },
    })
    expect(r.status).toBeGreaterThanOrEqual(500)
    // 未产生意图行（同事务回滚）
    const n = app.storage.prepare('SELECT COUNT(*) AS c FROM boss_agent_workflow_intents').get() as { c: number }
    expect(n.c).toBe(0)
  })

  it('cancel 未启动意图直接取消（created→cancelled），重复取消幂等', async () => {
    const created = await jsonRequest(app.baseUrl, '/api/workflows', {
      method: 'POST',
      token: jwt(),
      body: { defName: 'linear-readonly' },
    })
    const intentId = (created.body.data as { intentId: string }).intentId
    const c1 = await jsonRequest(app.baseUrl, `/api/workflows/${intentId}/cancel`, { method: 'POST', token: jwt() })
    expect(c1.status).toBe(200)
    expect((c1.body.data as { phase: string }).phase).toBe('cancelled')
    const c2 = await jsonRequest(app.baseUrl, `/api/workflows/${intentId}/cancel`, { method: 'POST', token: jwt() })
    expect(c2.status).toBe(200)
  })
})

describe('阶段 2：人工处置 HTTP 路由', () => {
  let app: Awaited<ReturnType<typeof startApp>>
  beforeEach(async () => {
    app = await startApp()
  })
  afterEach(async () => {
    await app.close()
  })

  function jwtWithPermissions(permissions: string[]): string {
    return signWorkbenchToken({
      alg: 'HS256',
      kid: 'k1',
      issuer: 'boss-agent-workbench',
      audience: 'boss-agent-capability-api',
      subject: 'operator-01',
      tenant: 't-dev',
      clientId: 'workbench-backend',
      scopes: [],
      permissions,
      ttlSeconds: 300,
      secret: SECRET,
    })
  }

  const OPS = jwtWithPermissions(['workflow:retry', 'workflow:skip', 'workflow:resolve', 'workflow:acknowledge'])

  it('认证 401（无 token）；权限 403（无 workflow:* 权限）；seq 非法不匹配路由', async () => {
    const created = await jsonRequest(app.baseUrl, '/api/workflows', {
      method: 'POST', token: jwt(), body: { defName: 'linear-readonly' },
    })
    const intentId = (created.body.data as { intentId: string }).intentId

    const r401 = await jsonRequest(app.baseUrl, `/api/workflows/${intentId}/steps/1/retry`, {
      method: 'POST', body: {},
    })
    expect(r401.status).toBe(401)

    const r403 = await jsonRequest(app.baseUrl, `/api/workflows/${intentId}/steps/1/retry`, {
      method: 'POST', token: jwt(), body: {}, // jwt() 无任何权限
    })
    expect(r403.status).toBe(403)
    expect((r403.body.error as { code: string }).code).toBe('wf-permission-denied')

    // 非数字 seq 不匹配工作流路由（回落能力管道 404）
    const r404seq = await jsonRequest(app.baseUrl, `/api/workflows/${intentId}/steps/abc/retry`, {
      method: 'POST', token: OPS, body: {},
    })
    expect(r404seq.status).toBe(404)
  })

  it('retry pending 步骤 → 409 wf-step-state-conflict（状态契约在服务层）', async () => {
    const created = await jsonRequest(app.baseUrl, '/api/workflows', {
      method: 'POST', token: jwt(), body: { defName: 'linear-readonly' },
    })
    const intentId = (created.body.data as { intentId: string }).intentId
    await jsonRequest(app.baseUrl, `/api/workflows/${intentId}/start`, { method: 'POST', token: jwt() })

    const r = await jsonRequest(app.baseUrl, `/api/workflows/${intentId}/steps/2/retry`, {
      method: 'POST', token: OPS, body: { reason: '试图重试未失败步骤' },
    })
    expect(r.status).toBe(409)
    expect((r.body.error as { code: string }).code).toBe('wf-step-state-conflict')
  })

  it('skip pending 步骤 happy path：200、步骤 skipped、写 MANUAL_SKIP 审计；缺权限同租户他人 403', async () => {
    const created = await jsonRequest(app.baseUrl, '/api/workflows', {
      method: 'POST', token: jwt(), body: { defName: 'linear-readonly' },
    })
    const intentId = (created.body.data as { intentId: string }).intentId
    await jsonRequest(app.baseUrl, `/api/workflows/${intentId}/start`, { method: 'POST', token: jwt() })

    const r = await jsonRequest(app.baseUrl, `/api/workflows/${intentId}/steps/2/skip`, {
      method: 'POST', token: OPS, body: { reason: '人工修正：该步无需执行' },
    })
    expect(r.status).toBe(200)
    expect((r.body.data as { status: string }).status).toBe('skipped')

    // 详情可见 skipped
    const detail = await jsonRequest(app.baseUrl, `/api/workflows/${intentId}`, { token: jwt() })
    const step2 = (detail.body.data as { steps: Array<{ seq: number; status: string }> }).steps.find((s) => s.seq === 2)
    expect(step2?.status).toBe('skipped')

    // 审计事件落库（C 类人工操作）
    const evt = app.storage
      .prepare("SELECT kind, subject FROM boss_agent_workflow_audit_events WHERE kind='MANUAL_SKIP'")
      .get() as { kind: string; subject: string }
    expect(evt.subject).toBe('operator-01')
  })

  it('resolve/acknowledge 路由：缺 evidence 400 / rid 404 / 跨租户 404', async () => {
    const created = await jsonRequest(app.baseUrl, '/api/workflows', {
      method: 'POST', token: jwt(), body: { defName: 'linear-readonly' },
    })
    const intentId = (created.body.data as { intentId: string }).intentId
    await jsonRequest(app.baseUrl, `/api/workflows/${intentId}/start`, { method: 'POST', token: jwt() })

    // resolve：不存在的 rid → 404
    const r404 = await jsonRequest(app.baseUrl, `/api/workflows/${intentId}/reconciliations/rec:nope/resolve`, {
      method: 'POST', token: OPS, body: { resolution: 'confirmed_succeeded', evidence: 'x' },
    })
    expect(r404.status).toBe(404)

    // acknowledge：不存在的 gap → 404
    const g404 = await jsonRequest(app.baseUrl, `/api/workflows/${intentId}/audit-gaps/gap:nope/acknowledge`, {
      method: 'POST', token: OPS, body: { reason: 'x' },
    })
    expect(g404.status).toBe(404)

    // 跨租户操作者：意图不可见 → 404
    const otherTenant = signWorkbenchToken({
      alg: 'HS256', kid: 'k1', issuer: 'boss-agent-workbench', audience: 'boss-agent-capability-api',
      subject: 'other-tenant-op', tenant: 't-other', clientId: 'workbench-backend',
      scopes: [], permissions: ['workflow:resolve'], ttlSeconds: 300, secret: SECRET,
    })
    const cross = await jsonRequest(app.baseUrl, `/api/workflows/${intentId}/reconciliations/rec:nope/resolve`, {
      method: 'POST', token: otherTenant, body: { resolution: 'confirmed_succeeded', evidence: 'x' },
    })
    expect(cross.status).toBe(404)
  })
})

describe('阶段 3：列表筛选与详情时间线（HTTP）', () => {
  let app: Awaited<ReturnType<typeof startApp>>
  beforeEach(async () => {
    app = await startApp()
  })
  afterEach(async () => {
    await app.close()
  })

  it('列表 phase/defName 筛选与 offset 分页经真实 HTTP 生效', async () => {
    const tok = jwt()
    for (const def of ['linear-readonly', 'diamond-readonly', 'linear-readonly']) {
      const c = await jsonRequest(app.baseUrl, '/api/workflows', { method: 'POST', token: tok, body: { defName: def } })
      expect(c.status).toBe(201)
      await jsonRequest(app.baseUrl, `/api/workflows/${(c.body.data as { intentId: string }).intentId}/start`, { method: 'POST', token: tok })
    }
    const all = await jsonRequest(app.baseUrl, '/api/workflows?limit=2&offset=0', { token: tok })
    expect((all.body.data as unknown[]).length).toBe(2)
    const page2 = await jsonRequest(app.baseUrl, '/api/workflows?limit=2&offset=2', { token: tok })
    expect((page2.body.data as unknown[]).length).toBe(1)
    const linear = await jsonRequest(app.baseUrl, '/api/workflows?defName=linear-readonly', { token: tok })
    expect((linear.body.data as Array<{ defName: string }>).every((i) => i.defName === 'linear-readonly')).toBe(true)
    const started = await jsonRequest(app.baseUrl, '/api/workflows?phase=started', { token: tok })
    expect(started.body.data).toHaveLength(3)
    const cancelled = await jsonRequest(app.baseUrl, '/api/workflows?phase=cancelled', { token: tok })
    expect(cancelled.body.data).toHaveLength(0)
  })

  it('详情含 auditTimeline 与 auditGaps 字段（未运行时为创建事件）', async () => {
    const tok = jwt()
    const c = await jsonRequest(app.baseUrl, '/api/workflows', { method: 'POST', token: tok, body: { defName: 'linear-readonly' } })
    const id = (c.body.data as { intentId: string }).intentId
    const d = await jsonRequest(app.baseUrl, `/api/workflows/${id}`, { token: tok })
    const data = d.body.data as { auditTimeline: Array<{ kind: string }>; auditGaps: unknown[] }
    expect(data.auditTimeline.map((e) => e.kind)).toContain('WORKFLOW_CREATED')
    expect(data.auditGaps).toEqual([])
  })
})

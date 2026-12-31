import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { AddressInfo, Server } from 'node:http'
import { signWorkbenchToken } from '@boss-agent/authn-sign-token'
import { BossAgentStorage } from '@boss-agent/storage'
import { loadMigrations } from '@boss-agent/storage/migrations'
import { WorkbenchJwtIdentityProvider } from '@boss-agent/authn'
import { HttpClient } from '@boss-agent/connector-http'
import { ErpInventoryConnector } from '@boss-agent/domain-supply-chain'
import { createCapabilityServer } from '@boss-agent/capability-api/lib/server.js'
import { buildWorkflowRuntime, WORKFLOW_COMPUTES } from '@boss-agent/capability-api/lib/workflow-runtime.js'
import { buildDebugWorkflowRuntime } from '@boss-agent/capability-api/lib/debug-workflow-runtime.js'
import type { CapabilityServerDeps } from '@boss-agent/capability-api/lib/pipeline.js'
import { startMockInventoryServer, type MockInventoryServer } from '@boss-agent/mock-inventory-server'

const SECRET = 'dev-workbench-jwt-secret-0123456789abcdef'
const migrationsDir = fileURLToPath(new URL('../../storage/migrations/', import.meta.url))

/** 带库存/采购权限与工厂数据范围的令牌。 */
function token(overrides: { tenant?: string; permissions?: string[]; dataScopes?: string[] } = {}): string {
  return signWorkbenchToken({
    alg: 'HS256',
    kid: 'k1',
    issuer: 'boss-agent-workbench',
    audience: 'boss-agent-capability-api',
    subject: 'buyer-01',
    tenant: overrides.tenant ?? 't-huabei',
    clientId: 'workbench-dev',
    scopes: overrides.dataScopes ?? ['HB01','HB02','HB03'],
    permissions: overrides.permissions ?? ['stock:read', 'purchase:read', 'workflow:start', 'workflow:read'],
    ttlSeconds: 300,
    secret: SECRET,
  })
}

function stubDeps(provider: WorkbenchJwtIdentityProvider): CapabilityServerDeps {
  const boom = () => {
    throw new Error('capability pipeline deps should not be used')
  }
  return {
    provider,
    governance: { authorize: boom } as unknown as CapabilityServerDeps['governance'],
    registry: {} as CapabilityServerDeps['registry'],
    resolverToken: Symbol('r') as CapabilityServerDeps['resolverToken'],
    inventory: {} as CapabilityServerDeps['inventory'],
    audit: {} as CapabilityServerDeps['audit'],
  }
}

interface Harness {
  erp: MockInventoryServer
  baseUrl: string
  storage: BossAgentStorage
  close: () => Promise<void>
}

async function startHarness(): Promise<Harness> {
  const erp = await startMockInventoryServer()
  const dir = mkdtempSync(join(tmpdir(), 'stagee-'))
  const storage = BossAgentStorage.open(join(dir, 'wf.db'))
  storage.runMigrations(loadMigrations(migrationsDir))
  const provider = new WorkbenchJwtIdentityProvider({
    issuer: 'boss-agent-workbench',
    audience: 'boss-agent-capability-api',
    keys: { k1: { alg: 'HS256', secret: SECRET } },
  })
  const workflow = buildWorkflowRuntime(storage)
  const erpConnector = new ErpInventoryConnector(
    new HttpClient({
      connector: 'inventory-erp',
      baseUrl: erp.url,
      apiKey: 'dev-mock-key',
      timeoutMs: 4000,
      maxRetries: 0,
      totalDeadlineMs: 8000,
    }),
  )
  const debugWorkflow = buildDebugWorkflowRuntime(
    storage,
    workflow.workflowService,
    workflow.workflowService.repositories.reconciler,
    { issuer: 'boss-agent-workbench', audience: 'boss-agent-capability-api', secret: SECRET, kid: 'k1' },
    {
      erp: erpConnector,
      stub: { async call() { return { httpStatus: 200, effect: 'succeeded' as const, externalRef: 'stub' } } },
      computes: WORKFLOW_COMPUTES,
      lookup: null,
    },
  )
  const server: Server = createCapabilityServer(stubDeps(provider), { workflow, debugWorkflow })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  return {
    erp,
    baseUrl,
    storage,
    close: async () => {
      await new Promise<void>((r) => server.close(() => r()))
      await erp.close()
      storage.close()
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

async function post(baseUrl: string, path: string, tok: string | null, body: unknown) {
  const headers: Record<string, string> = { 'content-type': 'application/json' }
  if (tok) headers.authorization = `Bearer ${tok}`
  const res = await fetch(`${baseUrl}${path}`, { method: 'POST', headers, body: JSON.stringify(body) })
  return { status: res.status, body: (await res.json()) as any }
}

async function runStockQuery(h: Harness, tok: string, args: unknown) {
  const created = await post(h.baseUrl, '/api/workflows', tok, { defName: 'stock-query', arguments: args })
  const id = created.body.data.intentId as string
  await post(h.baseUrl, `/api/workflows/${id}/start`, tok, {})
  // 引擎在"评估→执行"同一 tick 中先评估后执行：confirmed_failed 的失败策略
  // 在下一 tick 收敛（既有调度器时序），故失败用例最多驱动 4 tick 到终态/阻塞。
  const ticks: Array<{ status: number; body: any }> = []
  let detail: any
  for (let i = 0; i < 4; i++) {
    const tick = await post(h.baseUrl, `/api/debug/workflows/${id}/tick`, tok, {})
    ticks.push(tick)
    const res = await fetch(`${h.baseUrl}/api/workflows/${id}`, { headers: { authorization: `Bearer ${tok}` } })
    detail = (await res.json()) as any
    const es = detail.data.engineStatus
    if (['succeeded', 'failed', 'cancelled', 'blocked'].includes(es)) break
  }
  return {
    id,
    tick: ticks[ticks.length - 1],
    ticks,
    detail,
    createdStatus: created.status,
  }
}

describe('阶段 E：真实只读业务闭环（独立模拟 ERP over HTTP）', () => {
  let h: Harness
  beforeEach(async () => {
    h = await startHarness()
  })
  afterEach(async () => {
    await h.close()
  })

  it('正常库存查询：工作流经真实 HTTP 拿到 ERP 业务数据，attempt succeeded 带 externalRef', async () => {
    const before = h.erp.requests.length
    const r = await runStockQuery(h, token(), { plant: 'HB01', materialCode: 'M-1001' })
    expect(r.createdStatus).toBe(201)
    expect(r.tick.status).toBe(200)
    expect(r.tick.body.data.engineStatus).toBe('succeeded')
    const step = r.detail.data.steps[0]
    expect(step.status).toBe('completed')
    expect(step.attempts[0].dispatchState).toBe('confirmed_succeeded')
    // 真实发生了一次对 ERP 的 HTTP 调用（带认证租户头）
    expect(h.erp.requests.length).toBe(before + 1)
    const req = h.erp.requests[h.erp.requests.length - 1]
    expect(req.path).toContain('/api/plants/HB01/materials/M-1001/stock')
    expect(req.tenant).toBe('t-huabei')
    expect(req.authorized).toBe(true)
  })

  it('正常采购订单查询返回订单数据', async () => {
    const created = await post(h.baseUrl, '/api/workflows', token(), {
      defName: 'purchase-order-query',
      arguments: { orderNo: 'PO-2026-1002' },
    })
    const id = created.body.data.intentId
    await post(h.baseUrl, `/api/workflows/${id}/start`, token(), {})
    const tick = await post(h.baseUrl, `/api/debug/workflows/${id}/tick`, token(), {})
    expect(tick.body.data.engineStatus).toBe('succeeded')
    const detail = await fetch(`${h.baseUrl}/api/workflows/${id}`, { headers: { authorization: `Bearer ${token()}` } }).then((x) => x.json()) as any
    expect(detail.data.steps[0].attempts[0].externalRef).toBe('order:PO-2026-1002')
  })

  it('越权：缺 stock:read 权限 → 授权拒绝，ERP 零调用，步骤 failed + 拒绝决策审计', async () => {
    const before = h.erp.requests.length
    // 只缺 stock:read（验步骤级授权拒绝）；生命周期权限必须保留，否则 create 即 403
    const noPerm = token({ permissions: ['purchase:read', 'workflow:start', 'workflow:read'], dataScopes: ['HB01'] })
    const r = await runStockQuery(h, noPerm, { plant: 'HB01', materialCode: 'M-1001' })
    expect(r.tick.body.data.tick.denied.map((d: { denyCode: string }) => d.denyCode)).toContain('unauthorized-tool')
    expect(h.erp.requests.length).toBe(before) // 越权在调用 ERP 之前被拦截
    const step = r.detail.data.steps[0]
    expect(step.status).toBe('failed')
    expect(step.attempts).toHaveLength(0) // 未派发、未外呼
    const decisions = h.storage
      .prepare("SELECT deny_code FROM boss_agent_workflow_audit_events WHERE kind='AUTHORIZATION_DECISION'")
      .all() as Array<{ deny_code: string | null }>
    expect(decisions.some((d) => d.deny_code === 'unauthorized-tool')).toBe(true)
  })

  it('越权：工厂不在数据范围 → out-of-scope 拒绝，ERP 零调用', async () => {
    const before = h.erp.requests.length
    // 令牌数据范围只有 F02，查询 HB01
    const r = await runStockQuery(h, token({ dataScopes: ['HB02'] }), { plant: 'HB01', materialCode: 'M-1001' })
    expect(r.tick.body.data.tick.denied.map((d: { denyCode: string }) => d.denyCode)).toContain('out-of-scope')
    expect(h.erp.requests.length).toBe(before)
  })

  it('租户隔离：华南租户查不到华北数据（ERP 按 X-BossAgent-Tenant 隔离，404→failed）', async () => {
    const huanan = token({ tenant: 't-huanan' }) // 该租户无 F01/M-1001 的华北行
    const r = await runStockQuery(h, huanan, { plant: 'HB01', materialCode: 'M-1001' })
    const step = r.detail.data.steps[0]
    // ERP 对租户不符返回 404：步骤失败（无副作用），不返回他租户数据
    expect(['failed', 'blocked_uncertain']).toContain(step.status)
    const req = h.erp.requests[h.erp.requests.length - 1]
    expect(req.tenant).toBe('t-huanan')
  })

  it('外部失败：ERP 返回 500 → 连接器重试耗尽后步骤不被当成功（failed/blocked），有失败证据', async () => {
    h.erp.setFault({ failNext: 1, status: 500 })
    const r = await runStockQuery(h, token(), { plant: 'HB01', materialCode: 'M-1001' })
    const step = r.detail.data.steps[0]
    expect(['failed', 'blocked_uncertain']).toContain(step.status)
    expect(step.status).not.toBe('completed')
    const att = step.attempts[0]
    expect(['confirmed_failed', 'uncertain']).toContain(att.dispatchState)
  })

  it('外部 404：不存在的物料 → 明确无副作用失败', async () => {
    const r = await runStockQuery(h, token(), { plant: 'HB01', materialCode: 'NO-SUCH' })
    const step = r.detail.data.steps[0]
    expect(step.status).toBe('failed')
    expect(step.attempts[0].dispatchState).toBe('confirmed_failed')
    // H3-1 §3.5：executor 失败码带命名空间前缀（前缀匹配 → 无副作用类），不再透传裸码
    expect(step.attempts[0].failureCode).toBe('executor-failed:not-found')
  })

  it('只读不写：多次重复查询不产生任何业务写请求（ERP 只收到 GET）', async () => {
    await runStockQuery(h, token(), { plant: 'HB02', materialCode: 'M-2001' })
    await runStockQuery(h, token(), { plant: 'HB02', materialCode: 'M-2001' })
    const businessRequests = h.erp.requests.filter((x) => x.path.startsWith('/api/'))
    expect(businessRequests.every((x) => x.method === 'GET')).toBe(true)
    expect(businessRequests.length).toBe(2)
  })
})

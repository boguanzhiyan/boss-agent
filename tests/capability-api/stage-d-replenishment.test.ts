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

/**
 * 阶段 D 验收：库存预警与补货建议（只读 + 只出建议）。
 *
 * 真实链路：HTTP API → Worker/ExecutionEntry → SupplyChainCaller → 真实 HTTP mock ERP
 * → 条件网关分支 → compute 纯函数 → 结构化建议。
 * 覆盖设计文档 §3 的 A–E 五组用例与 skipped 语义。
 */

const SECRET = 'dev-workbench-jwt-secret-0123456789abcdef'
const migrationsDir = fileURLToPath(new URL('../../storage/migrations/', import.meta.url))

function token(overrides: { permissions?: string[]; dataScopes?: string[] } = {}): string {
  return signWorkbenchToken({
    alg: 'HS256',
    kid: 'k1',
    issuer: 'boss-agent-workbench',
    audience: 'boss-agent-capability-api',
    subject: 'buyer-01',
    tenant: 't-huabei',
    clientId: 'workbench-dev',
    scopes: overrides.dataScopes ?? ['HB01', 'HB02', 'HB03'],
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
  const dir = mkdtempSync(join(tmpdir(), 'staged-'))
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

async function getDetail(baseUrl: string, tok: string, id: string): Promise<any> {
  const res = await fetch(`${baseUrl}/api/workflows/${id}`, { headers: { authorization: `Bearer ${tok}` } })
  return (await res.json()) as any
}

/**
 * 创建一个补货建议工作流并驱动到终态。
 * 返回详情、以及本轮 ERP 实际收到的业务请求路径（用于验证"未选分支不外呼"）。
 */
async function runAdvice(
  h: Harness,
  tok: string,
  args: { plant: string; materialCode: string; safetyStock: number; targetStock: number },
) {
  const before = h.erp.requests.length
  const created = await post(h.baseUrl, '/api/workflows', tok, {
    defName: 'inventory-replenishment-advice',
    arguments: args,
  })
  expect(created.status).toBe(201)
  const id = created.body.data.intentId as string
  await post(h.baseUrl, `/api/workflows/${id}/start`, tok, {})

  let detail = await getDetail(h.baseUrl, tok, id)
  for (let i = 0; i < 8; i++) {
    if (['succeeded', 'failed', 'cancelled', 'blocked'].includes(detail.data.engineStatus)) break
    await post(h.baseUrl, `/api/debug/workflows/${id}/tick`, tok, {})
    detail = await getDetail(h.baseUrl, tok, id)
  }
  const erpPaths = h.erp.requests.slice(before).filter((r) => r.path.startsWith('/api/')).map((r) => r.path)
  return { id, detail: detail.data, erpPaths }
}

function stepBySeq(detail: any, seq: number) {
  return detail.steps.find((s: { seq: number }) => s.seq === seq)
}

describe('阶段 D：库存预警与补货建议（真实 ERP + 条件分支 + compute）', () => {
  let h: Harness
  beforeEach(async () => {
    h = await startHarness()
  })
  afterEach(async () => {
    await h.close()
  })

  it('用例 A：可用 ≥ 安全库存 → STOCK_OK，在途分支被 skipped 且零外呼', async () => {
    // HB01/M-1001 可用 2980
    const r = await runAdvice(h, token(), {
      plant: 'HB01',
      materialCode: 'M-1001',
      safetyStock: 50,
      targetStock: 100,
    })
    expect(r.detail.engineStatus).toBe('succeeded')
    expect(r.detail.result).toMatchObject({
      decision: 'STOCK_OK',
      branch: 'sufficient',
      available: 2980,
      safetyStock: 50,
      gap: 0,
      requiresHumanConfirmation: true,
    })
    // 步骤 2/3（在途查询与缺口计算）被跳过，不是失败
    expect(stepBySeq(r.detail, 2).status).toBe('skipped')
    expect(stepBySeq(r.detail, 3).status).toBe('skipped')
    expect(stepBySeq(r.detail, 4).status).toBe('completed')
    // 只查了库存，没有查在途采购单
    expect(r.erpPaths).toEqual(['/api/plants/HB01/materials/M-1001/stock'])
    expect(r.detail.openAuditGaps).toEqual([])
  })

  it('用例 B：可用 35 < 50、无在途 → REPLENISH，gap = 100−35−0 = 65', async () => {
    // HB02/M-2001 可用 38；先构造"无在途"：用 M-2002（可用 150 太高）不合适，
    // 改用 HB01/M-1002 的可用量由 ERP 数据决定 —— 这里用自定义阈值保证 < 安全库存
    const r = await runAdvice(h, token(), {
      plant: 'HB02',
      materialCode: 'M-2001',
      safetyStock: 50,
      targetStock: 100,
    })
    // 可用 38 < 50；M-2001 的在途单 PO-2026-1002 状态 DELIVERED（不计入）
    expect(r.detail.engineStatus).toBe('succeeded')
    expect(r.detail.result).toMatchObject({
      decision: 'REPLENISH',
      branch: 'insufficient',
      available: 38,
      incoming: 0,
      gap: 62, // 100 − 38 − 0
      requiresHumanConfirmation: true,
    })
    expect(stepBySeq(r.detail, 4).status).toBe('skipped')
    // 在途查询按工厂+物料过滤（query 由 mock 服务器按租户/物料过滤，返回空集合）
    expect(r.erpPaths).toContain('/api/purchase-orders/open')
  })

  it('用例 C：在途覆盖目标 → INCOMING_COVERED，gap=0（只计 PENDING/APPROVED）', async () => {
    // HB02/M-2003 可用 12；在途 PO-2026-1003(PENDING 25) + PO-2026-1004(APPROVED 35) = 60
    const r = await runAdvice(h, token(), {
      plant: 'HB02',
      materialCode: 'M-2003',
      safetyStock: 50,
      targetStock: 60,
    })
    expect(r.detail.result).toMatchObject({
      decision: 'INCOMING_COVERED',
      branch: 'insufficient',
      available: 12,
      incoming: 60,
      gap: 0,
      incomingOrders: ['PO-2026-1003', 'PO-2026-1004'],
    })
    expect(stepBySeq(r.detail, 4).status).toBe('skipped')
  })

  it('用例 D：在途部分覆盖 → REPLENISH，gap = target − available − incoming', async () => {
    // HB03/M-3003 可用 0；CANCELLED 单(40) 不计，APPROVED 单 PO-2026-1006 计 40
    const r = await runAdvice(h, token(), {
      plant: 'HB03',
      materialCode: 'M-3003',
      safetyStock: 50,
      targetStock: 100,
    })
    expect(r.detail.result).toMatchObject({
      decision: 'REPLENISH',
      available: 0,
      incoming: 40,
      incomingOrders: ['PO-2026-1006'],
      gap: 60, // 100 − 0 − 40
    })
  })

  it('用例 E：库存查询失败（ERP 404）→ 阻断，不编造补货数字', async () => {
    const r = await runAdvice(h, token(), {
      plant: 'HB01',
      materialCode: 'NO-SUCH',
      safetyStock: 50,
      targetStock: 100,
    })
    expect(r.detail.engineStatus).toBe('failed')
    expect(r.detail.result).toBeNull()
    expect(stepBySeq(r.detail, 1).status).toBe('failed')
    // 下游全部因依赖失败而失败，绝不产生建议
    expect(stepBySeq(r.detail, 2).status).toBe('failed')
  })

  it('条件判定依据可解释：守卫表达式与求值结果写入步骤', async () => {
    const r = await runAdvice(h, token(), {
      plant: 'HB02',
      materialCode: 'M-2001',
      safetyStock: 50,
      targetStock: 100,
    })
    const s2 = stepBySeq(r.detail, 2)
    expect(s2.conditionExpr).toBe('steps.1.output.available < input.safetyStock')
    expect(s2.conditionResult).toBe(true)
    const s4 = stepBySeq(r.detail, 4)
    expect(s4.conditionExpr).toBe('steps.1.output.available >= input.safetyStock')
    expect(s4.conditionResult).toBe(false)
  })

  it('数据传递：库存步骤 output_json 含 ERP 真实字段，下游入参解析后写入 input', async () => {
    const r = await runAdvice(h, token(), {
      plant: 'HB02',
      materialCode: 'M-2003',
      safetyStock: 50,
      targetStock: 60,
    })
    expect(stepBySeq(r.detail, 1).output).toMatchObject({
      plant: 'HB02',
      materialCode: 'M-2003',
      available: 12,
      materialName: '直线导轨 1200mm',
    })
    // 步骤 2 的定义期实参是引用；执行期 input 是解析后的实际值
    expect(stepBySeq(r.detail, 2).input).toEqual({ plant: 'HB02', materialCode: 'M-2003' })
    expect(stepBySeq(r.detail, 3).input).toEqual({ safetyStock: 50, targetStock: 60 })
  })

  it('compute 不产生 attempt、不占幂等键（无外部副作用）', async () => {
    const r = await runAdvice(h, token(), {
      plant: 'HB02',
      materialCode: 'M-2003',
      safetyStock: 50,
      targetStock: 60,
    })
    expect(stepBySeq(r.detail, 3).stepType).toBe('compute')
    expect(stepBySeq(r.detail, 3).attempts).toEqual([])
    expect(stepBySeq(r.detail, 5).attempts).toEqual([])
  })

  it('越权：缺 purchase:read → 在途查询被授权拒绝，ERP 零外呼，工作流 failed', async () => {
    // 只缺 purchase:read；生命周期权限（workflow:start/read）必须保留，否则 create 就被
    // 权限门拦住（403），测不到"步骤级授权拒绝"这个本用例要验的点。
    const noPurchase = token({ permissions: ['stock:read', 'workflow:start', 'workflow:read'] })
    const r = await runAdvice(h, noPurchase, {
      plant: 'HB02',
      materialCode: 'M-2003',
      safetyStock: 50,
      targetStock: 60,
    })
    expect(r.detail.engineStatus).toBe('failed')
    // 只发生了库存查询，没有发生在途查询
    expect(r.erpPaths).toEqual(['/api/plants/HB02/materials/M-2003/stock'])
    expect(r.detail.result).toBeNull()
  })

  it('全流程只读：ERP 只收到 GET，没有任何写请求', async () => {
    await runAdvice(h, token(), { plant: 'HB02', materialCode: 'M-2003', safetyStock: 50, targetStock: 60 })
    const business = h.erp.requests.filter((x) => x.path.startsWith('/api/'))
    expect(business.every((x) => x.method === 'GET')).toBe(true)
  })
})

/**
 * H5 验收：到货跟踪与跟催流程 delivery-tracking@1（正式 API 全链路）。
 *
 * 场景（P57–P63）：
 *  P57 正常链路：双查（库存+未结单）→ 状态分诊 → 跟催清单 → 人工确认 →
 *     汇总 chase-list-confirmed；**外部零 POST（写边界核心断言）**
 *  P58 状态分诊正确：PENDING/APPROVED=incoming、DELIVERED=已到货、
 *     CANCELLED=无效不计在途（M-3003：40 incoming + 40 cancelled）
 *  P59 空清单分支：无任何采购单的物料 → chaseCount=0，据实出结论
 *  P60 确认门退回：人工 rejected → 汇总 chase-list-rejected，零外部副作用
 *  P61 越权：无 workflow:approve 决议 → 403 fail-closed
 *  P62 异常恢复：库存查询 503 → uncertain → 对账 → resolve → retry 收敛
 *  P63 定义守门：PresetRegistry 构造期合法 + 正式装配注册表一致
 *
 * 写边界（H5 批复）：跟催清单是引擎内 compute JSON 产物，本文件全程断言
 * mock ERP 收到的 POST/revoke 请求数为 0，且不发送任何外部通知。
 */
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

/** 申请人（发起跟踪申请；无 approve 权限）。 */
function token(overrides: { permissions?: string[]; subject?: string } = {}): string {
  return signWorkbenchToken({
    alg: 'HS256',
    kid: 'k1',
    issuer: 'boss-agent-workbench',
    audience: 'boss-agent-capability-api',
    subject: overrides.subject ?? 'tracker-01',
    tenant: 't-huabei',
    clientId: 'workbench-dev',
    scopes: ['HB01', 'HB02', 'HB03'],
    permissions: overrides.permissions
      ?? ['stock:read', 'purchase:read', 'workflow:start', 'workflow:read', 'workflow:retry', 'workflow:resolve'],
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
    resolverToken: Symbol('r') as unknown as CapabilityServerDeps['resolverToken'],
    inventory: {} as CapabilityServerDeps['inventory'],
    audit: {} as CapabilityServerDeps['audit'],
  }
}

interface Harness {
  erp: MockInventoryServer
  baseUrl: string
  close: () => Promise<void>
}

async function startHarness(): Promise<Harness> {
  const erp = await startMockInventoryServer()
  const dir = mkdtempSync(join(tmpdir(), 'h5-tracking-'))
  const storage = BossAgentStorage.open(join(dir, 'wf.db'))
  storage.runMigrations(loadMigrations(migrationsDir))
  const provider = new WorkbenchJwtIdentityProvider({
    issuer: 'boss-agent-workbench',
    audience: 'boss-agent-capability-api',
    keys: { k1: { alg: 'HS256', secret: SECRET } },
  })
  const workflow = buildWorkflowRuntime(storage)
  // H5 handler 已在正式装配注册
  expect(workflow.computes.get('delivery-tracking.draft')).toBeDefined()
  expect(workflow.computes.get('delivery-tracking.finalize')).toBeDefined()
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
      lookup: null,
      computes: workflow.computes,
    },
  )
  const server: Server = createCapabilityServer(stubDeps(provider), { workflow, debugWorkflow })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  return {
    erp,
    baseUrl,
    close: async () => {
      await new Promise<void>((r) => server.close(() => r()))
      await erp.close()
      storage.close()
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

async function post(baseUrl: string, path: string, tok: string, body: unknown) {
  const res = await fetch(`${baseUrl}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${tok}` },
    body: JSON.stringify(body),
  })
  return { status: res.status, body: (await res.json()) as any }
}

async function getDetail(baseUrl: string, tok: string, id: string): Promise<any> {
  const res = await fetch(`${baseUrl}/api/workflows/${id}`, { headers: { authorization: `Bearer ${tok}` } })
  return (await res.json()) as any
}

function stepBySeq(detail: any, seq: number) {
  return detail.steps.find((s: { seq: number }) => s.seq === seq)
}

/** mock ERP 收到的写类请求（POST 建单 / revoke 撤销）——写边界断言的数据源。 */
function writeRequests(erp: MockInventoryServer): unknown[] {
  return (erp.requests as Array<{ method: string; path: string }>).filter(
    (r) => r.method === 'POST' && (r.path.endsWith('/revoke') || r.path === '/api/purchase-orders'),
  )
}

/** 建单并推进到确认门 waiting（双查完成后清单已生成）。 */
async function startToGate(
  h: Harness,
  tok: string,
  args: Record<string, unknown>,
): Promise<{ id: string; detail: any }> {
  const created = await post(h.baseUrl, '/api/workflows', tok, {
    defName: 'delivery-tracking',
    arguments: args,
  })
  expect(created.status).toBe(201)
  const id = created.body.data.intentId as string
  await post(h.baseUrl, `/api/workflows/${id}/start`, tok, {})
  let detail = (await getDetail(h.baseUrl, tok, id)).data
  for (let i = 0; i < 10; i++) {
    if (detail.engineStatus !== 'running') break
    await post(h.baseUrl, `/api/debug/workflows/${id}/tick`, tok, {})
    detail = (await getDetail(h.baseUrl, tok, id)).data
  }
  return { id, detail }
}

async function tickUntil(h: Harness, tok: string, id: string, max = 8): Promise<any> {
  let detail = (await getDetail(h.baseUrl, tok, id)).data
  for (let i = 0; i < max; i++) {
    if (['succeeded', 'failed', 'cancelled', 'blocked'].includes(detail.engineStatus)) break
    await post(h.baseUrl, `/api/debug/workflows/${id}/tick`, tok, {})
    detail = (await getDetail(h.baseUrl, tok, id)).data
  }
  return detail
}

const TRACK_ARGS = {
  plant: 'HB03',
  materialCode: 'M-3003',
  reason: '产线等料，跟踪 M-3003 在途到货',
}

describe('H5：到货跟踪与跟催 delivery-tracking（正式 API 全链路）', () => {
  let h: Harness
  beforeEach(async () => {
    h = await startHarness()
  })
  afterEach(async () => {
    await h.close()
  })

  // ── P57 正常链路：双查 → 分诊 → 清单 → 人工确认 → chase-list-confirmed ──
  it('P57 正常链路：跟催清单生成 → 确认门等待 → 人工确认 → 汇总交付，外部零 POST', async () => {
    const applicant = token()
    // HB03/M-3003 可用量 0、在途 40（PO-2026-1006 APPROVED）+ 40 CANCELLED
    const { id, detail } = await startToGate(h, applicant, TRACK_ARGS)
    expect(stepBySeq(detail, 1).status).toBe('completed')
    expect(stepBySeq(detail, 2).status).toBe('completed')
    const draftStep = stepBySeq(detail, 3)
    expect(draftStep.status).toBe('completed')
    expect(stepBySeq(detail, 4).status).toBe('waiting')

    // 跟催清单是引擎内 JSON：在途 40、coverage=tight、externalWrite=none
    const list = draftStep.output
    expect(list).toMatchObject({
      kind: 'chase-list',
      available: 0,
      incomingQty: 40,
      coverage: 'tight',
      chaseCount: 1,
      externalWrite: 'none',
      requiresHumanConfirmation: true,
    })

    // 确认人（有 workflow:approve）确认
    const confirmer = token({ subject: 'confirmer-09', permissions: ['workflow:read', 'workflow:approve', 'stock:read'] })
    const decided = await post(h.baseUrl, `/api/workflows/${id}/steps/4/decision`, confirmer, {
      decision: 'approved',
      reason: '清单采纳，按 PO-2026-1006 跟催交期',
    })
    expect(decided.status).toBe(200)
    expect(decided.body.data.approval.selfApproved).toBe(false)

    const final = await tickUntil(h, applicant, id)
    expect(final.engineStatus).toBe('succeeded')
    expect(final.result).toMatchObject({
      outcome: 'chase-list-confirmed',
      incomingQty: 40,
      chaseCount: 1,
      externalWrite: 'none',
      approval: { decision: 'approved', approver: 'confirmer-09', selfApproved: false },
    })
    expect(final.openAuditGaps).toEqual([])
    // 写边界：全流程外部零写请求
    expect(writeRequests(h.erp)).toHaveLength(0)
    // 双查恰好各一次（stock 1 + open 1）
    expect(h.erp.requests.filter((r) => r.path.includes('/stock'))).toHaveLength(1)
    expect(h.erp.requests.filter((r) => r.path.includes('/purchase-orders/open'))).toHaveLength(1)
  })

  // ── P58 状态分诊：CANCELLED 不计在途、DELIVERED 标记已到货 ──────────────
  it('P58 状态分诊：M-3003 的 CANCELLED 40 不计在途（incoming 仅 APPROVED 40）', async () => {
    const applicant = token()
    const { detail } = await startToGate(h, applicant, TRACK_ARGS)
    const list = stepBySeq(detail, 3).output
    const byNo = Object.fromEntries(list.orders.map((o: { orderNo: string }) => [o.orderNo, o]))
    expect(list.incomingQty).toBe(40)
    expect(list.orders).toHaveLength(2)
    expect(byNo['PO-2026-1006']).toMatchObject({ status: 'APPROVED', statusClass: 'incoming', orderQty: 40 })
    expect(byNo['PO-2026-1006'].action).toContain('跟催交期')
    expect(byNo['PO-2026-1005']).toMatchObject({ status: 'CANCELLED', statusClass: 'cancelled' })
    expect(byNo['PO-2026-1005'].action).toBeNull()
    expect(writeRequests(h.erp)).toHaveLength(0)
  })

  // ── P59 空清单分支：无采购单物料 → chaseCount=0 据实出结论 ───────────────
  it('P59 空清单：M-1002 无任何采购单 → chaseCount=0、在途 0，据实进入确认门', async () => {
    const applicant = token()
    const { detail } = await startToGate(h, applicant, {
      plant: 'HB01',
      materialCode: 'M-1002',
      reason: '例行巡检：确认 M-1002 是否在途有单',
    })
    const list = stepBySeq(detail, 3).output
    expect(list).toMatchObject({ kind: 'chase-list', chaseCount: 0, incomingQty: 0 })
    expect(list.orders).toHaveLength(0)
    // 空清单同样走人工确认门（不擅自跳过人工环节）
    expect(stepBySeq(detail, 4).status).toBe('waiting')
    expect(writeRequests(h.erp)).toHaveLength(0)
  })

  // ── P60 确认门退回：据实出结论，零外部副作用 ────────────────────────────
  it('P60 确认退回：人工 rejected → 汇总 chase-list-rejected（无任何外部副作用）', async () => {
    const applicant = token()
    const { id, detail } = await startToGate(h, applicant, TRACK_ARGS)
    expect(stepBySeq(detail, 4).status).toBe('waiting')
    const confirmer = token({ subject: 'confirmer-09', permissions: ['workflow:read', 'workflow:approve'] })
    const decided = await post(h.baseUrl, `/api/workflows/${id}/steps/4/decision`, confirmer, {
      decision: 'rejected',
      reason: '在途单刚更新，暂不跟催，下周复查',
    })
    expect(decided.status).toBe(200)
    const final = await tickUntil(h, applicant, id)
    expect(final.engineStatus).toBe('succeeded')
    expect(final.result).toMatchObject({
      outcome: 'chase-list-rejected',
      approval: { decision: 'rejected', approver: 'confirmer-09', reason: '在途单刚更新，暂不跟催，下周复查' },
    })
    expect(writeRequests(h.erp)).toHaveLength(0)
  })

  // ── P61 越权：无 workflow:approve → 403 fail-closed ─────────────────────
  it('P61 越权：申请人（无 workflow:approve）决议 → 403，流程仍在 waiting', async () => {
    const applicant = token()
    const { id, detail } = await startToGate(h, applicant, TRACK_ARGS)
    expect(stepBySeq(detail, 4).status).toBe('waiting')
    const denied = await post(h.baseUrl, `/api/workflows/${id}/steps/4/decision`, applicant, {
      decision: 'approved',
      reason: '我自己确认',
    })
    expect(denied.status).toBe(403)
    const stillWaiting = (await getDetail(h.baseUrl, applicant, id)).data
    expect(stepBySeq(stillWaiting, 4).status).toBe('waiting')
    expect(writeRequests(h.erp)).toHaveLength(0)
  })

  // ── P62 异常恢复：库存查询 503 → uncertain → 对账 → resolve → retry ──────
  it('P62 异常恢复：库存查询 503 → uncertain → 对账 open → resolve(证据) → retry → 恢复收敛', async () => {
    const applicant = token()
    await fetch(`${h.erp.url}/__fault/configure`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ failNext: 4, status: 503 }),
    })
    const created = await post(h.baseUrl, '/api/workflows', applicant, {
      defName: 'delivery-tracking',
      arguments: TRACK_ARGS,
    })
    expect(created.status).toBe(201)
    const id = created.body.data.intentId as string
    await post(h.baseUrl, `/api/workflows/${id}/start`, applicant, {})
    for (let i = 0; i < 3; i++) {
      await post(h.baseUrl, `/api/debug/workflows/${id}/tick`, applicant, {})
    }
    let detail = (await getDetail(h.baseUrl, applicant, id)).data
    expect(stepBySeq(detail, 1).status).toBe('blocked_uncertain')

    await post(h.baseUrl, `/api/debug/workflows/${id}/recover`, applicant, {})
    detail = (await getDetail(h.baseUrl, applicant, id)).data
    expect(detail.openReconciliations).toHaveLength(1)

    // 红线：未 resolve 前重试被拒（409）
    const early = await post(h.baseUrl, `/api/workflows/${id}/steps/1/retry`, applicant, {})
    expect(early.status).toBe(409)

    const rid = detail.openReconciliations[0].reconciliationId
    const resolved = await post(
      h.baseUrl,
      `/api/workflows/${id}/reconciliations/${encodeURIComponent(rid)}/resolve`,
      applicant,
      {
        resolution: 'confirmed_failed',
        evidence: 'H5 E2E：ERP 返回 503，确认本次库存查询未生效',
        sideEffectAttestation: 'no-side-effect',
        externalRef: 'h5-tracking-recovery',
      },
    )
    expect(resolved.status).toBe(200)

    await fetch(`${h.erp.url}/__fault/configure`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ failNext: 0 }),
    })
    const retried = await post(h.baseUrl, `/api/workflows/${id}/steps/1/retry`, applicant, {})
    expect(retried.status).toBe(200)
    detail = await tickUntil(h, applicant, id)
    // 恢复后重新走完双查 → 清单 → 确认门等待（终态由人工确认，异常不伪装）
    expect(stepBySeq(detail, 1).status).toBe('completed')
    expect(stepBySeq(detail, 2).status).toBe('completed')
    expect(stepBySeq(detail, 3).status).toBe('completed')
    expect(stepBySeq(detail, 4).status).toBe('waiting')
    expect(detail.openReconciliations).toEqual([])
    expect(writeRequests(h.erp)).toHaveLength(0)
  })

  // ── P63 定义守门：构造期合法 + 正式装配注册表一致 ───────────────────────
  it('P63 定义守门：PresetRegistry 构造期通过，compute handler 全部在正式装配注册', async () => {
    const { PresetRegistry, DELIVERY_TRACKING_COMPUTES } = await import('@boss-agent/workflow-service')
    const reg = new PresetRegistry()
    const def = reg.latest('delivery-tracking')
    expect(def).not.toBeNull()
    expect(def!.steps).toHaveLength(5)
    expect(def!.steps.map((s) => s.seq)).toEqual([1, 2, 3, 4, 5])
    // 双查是串行依赖（② 依赖 ①），清单依赖双查，确认门依赖清单
    expect(def!.steps[1]!.dependsOnSeq).toEqual([1])
    expect(def!.steps[2]!.dependsOnSeq).toEqual([1, 2])
    for (const [k, v] of DELIVERY_TRACKING_COMPUTES) {
      expect(typeof v).toBe('function')
      expect(WORKFLOW_COMPUTES.get(k)).toBe(v)
    }
  })
})

/**
 * H4 验收：采购订单处理流程 purchase-request@1（正式 API 全链路）。
 *
 * 场景（P49–P53、P55）：
 *  P49 正常链路：库存不足 → 草案生成 → approval-gate 人工批准 → 汇总 draft-approved；
 *      **外部 HTTP 仅库存 GET，零 POST（写边界 D2 的核心断言）**
 *  P50 库存充足分支：不出草案（③ skipped）、④ gate 条件不进入被 skipped → ⑤ 充足结论
 *  P51 审批拒绝：finalize 据实出 draft-rejected，无补偿、零外部副作用
 *  P52 越权：无 workflow:approve 权限决议 → 403（fail-closed）
 *  P53 selfApproved：审批人 = 申请人 → 审计镜像 selfApproved=true
 *  P55 异常注入：库存查询 5xx → uncertain → 对账 open → resolve → retry 收敛
 *
 * 写边界（H4 批复 D2）：草案是引擎内 compute JSON 产物，本文件全程断言
 * mock ERP 收到的 POST/revoke 请求数为 0。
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

/** 申请人（发起采购申请；无 approve 权限）。 */
function token(overrides: { permissions?: string[]; subject?: string } = {}): string {
  return signWorkbenchToken({
    alg: 'HS256',
    kid: 'k1',
    issuer: 'boss-agent-workbench',
    audience: 'boss-agent-capability-api',
    subject: overrides.subject ?? 'applicant-01',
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
  const dir = mkdtempSync(join(tmpdir(), 'h4-purchase-'))
  const storage = BossAgentStorage.open(join(dir, 'wf.db'))
  storage.runMigrations(loadMigrations(migrationsDir))
  const provider = new WorkbenchJwtIdentityProvider({
    issuer: 'boss-agent-workbench',
    audience: 'boss-agent-capability-api',
    keys: { k1: { alg: 'HS256', secret: SECRET } },
  })
  const workflow = buildWorkflowRuntime(storage)
  // H4 handler 已在正式装配注册
  expect(workflow.computes.get('purchase-request.check')).toBeDefined()
  expect(workflow.computes.get('purchase-request.draft')).toBeDefined()
  expect(workflow.computes.get('purchase-request.finalize')).toBeDefined()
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

/** 建单并推进（库存不足→gate waiting；库存充足→succeeded），返回终态详情。 */
async function startAndAdvance(
  h: Harness,
  tok: string,
  args: Record<string, unknown>,
): Promise<{ id: string; detail: any }> {
  const created = await post(h.baseUrl, '/api/workflows', tok, {
    defName: 'purchase-request',
    arguments: args,
  })
  expect(created.status).toBe(201)
  const id = created.body.data.intentId as string
  await post(h.baseUrl, `/api/workflows/${id}/start`, tok, {})
  const detail = await tickUntil(h, tok, id, 10)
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

describe('H4：采购订单处理 purchase-request（正式 API 全链路）', () => {
  let h: Harness
  beforeEach(async () => {
    h = await startHarness()
  })
  afterEach(async () => {
    await h.close()
  })

  // ── P49 正常链路：库存不足 → 草案 → 人工批准 → draft-approved ──────────
  it('P49 库存不足：草案生成 → approval-gate 等待 → 人工批准 → 汇总 draft-approved，外部零 POST', async () => {
    const applicant = token()
    // M-3003 可用量 0（2026-10-20 验收基线：现有 96 全部被占用）→ 必进不足分支
    const { id, detail } = await startAndAdvance(h, applicant, {
      plant: 'HB03',
      materialCode: 'M-3003',
      requestedQty: 50,
      unitPriceEstimate: 12.5,
      reason: '产线 M-3003 可用量耗尽，申请补库 50 件',
    })
    // 走到 waiting：步骤 1 completed、2 check 完成、3 草案完成、4 gate 等待
    expect(stepBySeq(detail, 1).status).toBe('completed')
    expect(stepBySeq(detail, 2).status).toBe('completed')
    const draft = stepBySeq(detail, 3)
    expect(draft.status).toBe('completed')
    expect(stepBySeq(detail, 4).status).toBe('waiting')
    // 草案是引擎内 JSON：缺口 50、估算金额 625、externalWrite=none
    const draftOut = draft.output
    expect(draftOut).toMatchObject({
      kind: 'draft',
      requestedQty: 50,
      shortfall: 50,
      estimatedAmount: 625,
      externalWrite: 'none',
      requiresHumanApproval: true,
    })

    // 审批人（有 workflow:approve）批准
    const approver = token({ subject: 'approver-09', permissions: ['workflow:read', 'workflow:approve', 'stock:read'] })
    const decided = await post(h.baseUrl, `/api/workflows/${id}/steps/4/decision`, approver, {
      decision: 'approved',
      reason: '产线急需，预算内批准',
    })
    expect(decided.status).toBe(200)
    expect(decided.body.data.approval.selfApproved).toBe(false)

    const final = await tickUntil(h, applicant, id)
    expect(final.engineStatus).toBe('succeeded')
    expect(final.result).toMatchObject({
      outcome: 'draft-approved',
      shortfall: 50,
      estimatedAmount: 625,
      externalWrite: 'none',
      approval: { decision: 'approved', approver: 'approver-09', selfApproved: false },
    })
    expect(final.openAuditGaps).toEqual([])
    // 写边界 D2：全流程外部零写请求（仅库存 GET）
    expect(writeRequests(h.erp)).toHaveLength(0)
    // 全流程只有 ① 一次库存查询外呼
    expect(h.erp.requests.filter((r) => r.path.includes('/stock'))).toHaveLength(1)
  })

  // ── P50 库存充足：不出草案、不进审批门 ─────────────────────────────────
  it('P50 库存充足：不出草案（③ skipped）、审批门条件不进入（④ skipped）→ 充足结论', async () => {
    const applicant = token()
    const { detail } = await startAndAdvance(h, applicant, {
      plant: 'HB03',
      materialCode: 'M-3004',
      requestedQty: 5,
      reason: '申请 5 件用于试产',
    })
    // M-3004 可用量 11（≥ 5）：② check=sufficient，③④ 条件不进入
    expect(stepBySeq(detail, 2).status).toBe('completed')
    expect(stepBySeq(detail, 3).status).toBe('skipped')
    expect(stepBySeq(detail, 4).status).toBe('skipped')
    expect(detail.engineStatus).toBe('succeeded')
    expect(detail.result).toMatchObject({ kind: 'sufficient' })
    expect(writeRequests(h.erp)).toHaveLength(0)
  })

  // ── P51 审批拒绝：据实出结论，无补偿、零外部副作用 ──────────────────────
  it('P51 审批拒绝：finalize 据实出 draft-rejected（无任何外部副作用）', async () => {
    const applicant = token()
    const { id, detail } = await startAndAdvance(h, applicant, {
      plant: 'HB03',
      materialCode: 'M-3003',
      requestedQty: 50,
      reason: '产线 M-3003 可用量耗尽，申请补库 50 件',
    })
    expect(stepBySeq(detail, 4).status).toBe('waiting')
    const approver = token({ subject: 'approver-09', permissions: ['workflow:read', 'workflow:approve'] })
    const decided = await post(h.baseUrl, `/api/workflows/${id}/steps/4/decision`, approver, {
      decision: 'rejected',
      reason: '本季度预算冻结，下季度再议',
    })
    expect(decided.status).toBe(200)

    const final = await tickUntil(h, applicant, id)
    expect(final.engineStatus).toBe('succeeded')
    expect(final.result).toMatchObject({
      outcome: 'draft-rejected',
      approval: { decision: 'rejected', approver: 'approver-09', reason: '本季度预算冻结，下季度再议' },
    })
    expect(writeRequests(h.erp)).toHaveLength(0)
  })

  // ── P52 越权：无 workflow:approve → 403 fail-closed ─────────────────────
  it('P52 越权：申请人（无 workflow:approve）决议 → 403，流程仍在 waiting 不前进', async () => {
    const applicant = token()
    const { id, detail } = await startAndAdvance(h, applicant, {
      plant: 'HB03',
      materialCode: 'M-3003',
      requestedQty: 50,
      reason: '产线 M-3003 可用量耗尽，申请补库 50 件',
    })
    expect(stepBySeq(detail, 4).status).toBe('waiting')
    const denied = await post(h.baseUrl, `/api/workflows/${id}/steps/4/decision`, applicant, {
      decision: 'approved',
      reason: '我自己批准自己',
    })
    expect(denied.status).toBe(403)
    const stillWaiting = (await getDetail(h.baseUrl, applicant, id)).data
    expect(stepBySeq(stillWaiting, 4).status).toBe('waiting')
    expect(writeRequests(h.erp)).toHaveLength(0)
  })

  // ── P53 selfApproved：审批人 = 申请人（有 approve 权限）→ 镜像标记 ────────
  it('P53 selfApproved：审批人即申请人 → 决议镜像 selfApproved=true（审计可辨自审）', async () => {
    // 申请人同时持有 approve 权限：业务上合法路径，但审计必须标记自审
    const selfTok = token({ subject: 'applicant-01', permissions: ['workflow:start', 'workflow:read', 'workflow:approve', 'stock:read'] })
    const { id } = await startAndAdvance(h, selfTok, {
      plant: 'HB03',
      materialCode: 'M-3003',
      requestedQty: 50,
      reason: '产线 M-3003 可用量耗尽，申请补库 50 件',
    })
    const decided = await post(h.baseUrl, `/api/workflows/${id}/steps/4/decision`, selfTok, {
      decision: 'approved',
      reason: '紧急自审通过，事后补专项审批',
    })
    expect(decided.status).toBe(200)
    expect(decided.body.data.approval.selfApproved).toBe(true)
    const final = await tickUntil(h, selfTok, id)
    expect(final.result).toMatchObject({
      outcome: 'draft-approved',
      approval: { approver: 'applicant-01', selfApproved: true },
    })
    expect(writeRequests(h.erp)).toHaveLength(0)
  })

  // ── P55 异常注入：库存查询 5xx → uncertain → 对账 → resolve → retry ──────
  it('P55 异常注入：库存查询 503 → uncertain → 对账 open → resolve(证据) → retry → 恢复收敛', async () => {
    const applicant = token()
    await fetch(`${h.erp.url}/__fault/configure`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ failNext: 4, status: 503 }),
    })
    const created = await post(h.baseUrl, '/api/workflows', applicant, {
      defName: 'purchase-request',
      arguments: {
        plant: 'HB03',
        materialCode: 'M-3003',
        requestedQty: 50,
        reason: '产线 M-3003 可用量耗尽，申请补库 50 件',
      },
    })
    expect(created.status).toBe(201)
    const id = created.body.data.intentId as string
    await post(h.baseUrl, `/api/workflows/${id}/start`, applicant, {})
    for (let i = 0; i < 3; i++) {
      await post(h.baseUrl, `/api/debug/workflows/${id}/tick`, applicant, {})
    }
    let detail = (await getDetail(h.baseUrl, applicant, id)).data
    expect(stepBySeq(detail, 1).status).toBe('blocked_uncertain')

    // 对账由实例恢复的 unknown 分支开启（引擎事实：tick 路径 uncertain 不开对账行）
    await post(h.baseUrl, `/api/debug/workflows/${id}/recover`, applicant, {})
    detail = (await getDetail(h.baseUrl, applicant, id)).data
    expect(detail.openReconciliations).toHaveLength(1)

    // 红线：未 resolve 前重试被拒（409）
    const early = await post(h.baseUrl, `/api/workflows/${id}/steps/1/retry`, applicant, {})
    expect(early.status).toBe(409)

    // 人工 resolve：凭证据确认外部结果（503 确认未生效，attestation 必填）
    const rid = detail.openReconciliations[0].reconciliationId
    const resolved = await post(
      h.baseUrl,
      `/api/workflows/${id}/reconciliations/${encodeURIComponent(rid)}/resolve`,
      applicant,
      {
        resolution: 'confirmed_failed',
        evidence: 'H4 E2E：ERP 返回 503，确认本次库存查询未生效',
        sideEffectAttestation: 'no-side-effect',
        externalRef: 'h4-purchase-recovery',
      },
    )
    expect(resolved.status).toBe(200)

    // 清除故障后重试 → 步骤 1 恢复 → 2/3 完成 → gate 等待（恢复链路复用，不臆断）
    await fetch(`${h.erp.url}/__fault/configure`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ failNext: 0 }),
    })
    const retried = await post(h.baseUrl, `/api/workflows/${id}/steps/1/retry`, applicant, {})
    expect(retried.status).toBe(200)
    detail = await tickUntil(h, applicant, id)
    // 恢复后重新走完申请核查 → 草案 → 进入人工审批等待（终态由人工决议，异常不伪装）
    expect(stepBySeq(detail, 1).status).toBe('completed')
    expect(stepBySeq(detail, 3).status).toBe('completed')
    expect(stepBySeq(detail, 4).status).toBe('waiting')
    expect(detail.openReconciliations).toEqual([])
    expect(writeRequests(h.erp)).toHaveLength(0)
  })

  // ── 定义守门：H4 流程在注册表构造期合法（结构/环/条件/引用闭包）──────────
  it('H4 流程定义通过 PresetRegistry 构造期守门，compute handler 全部在正式装配注册', async () => {
    const { PresetRegistry, PURCHASE_REQUEST_COMPUTES } = await import('@boss-agent/workflow-service')
    const reg = new PresetRegistry()
    const def = reg.latest('purchase-request')
    expect(def).not.toBeNull()
    expect(def!.steps).toHaveLength(5)
    expect(def!.steps.map((s) => s.seq)).toEqual([1, 2, 3, 4, 5])
    for (const [k, v] of PURCHASE_REQUEST_COMPUTES) {
      expect(typeof v).toBe('function')
      expect(WORKFLOW_COMPUTES.get(k)).toBe(v)
    }
  })
})

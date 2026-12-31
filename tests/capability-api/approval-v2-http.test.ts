/**
 * ADR-0004 HTTP 面验收：撤销与重新发起端点。
 *
 *  - POST /api/workflows/:id/approvals/:approvalId/cancel（申请人撤销）
 *  - POST /api/workflows/:id/steps/:seq/approval-requests（重新发起，workflow:retry）
 * 认证/权限边界、前置错误映射、过期→收敛→重发起→决议→推进的全 HTTP 链路。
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
import { BUILTIN_PRESETS, PresetRegistry } from '@boss-agent/workflow-service'
import { createCapabilityServer } from '@boss-agent/capability-api/lib/server.js'
import { buildWorkflowRuntime } from '@boss-agent/capability-api/lib/workflow-runtime.js'
import { buildDebugWorkflowRuntime } from '@boss-agent/capability-api/lib/debug-workflow-runtime.js'
import type { CapabilityServerDeps } from '@boss-agent/capability-api/lib/pipeline.js'
import { startMockInventoryServer, type MockInventoryServer } from '@boss-agent/mock-inventory-server'

const SECRET = 'dev-workbench-jwt-secret-0123456789abcdef'
const migrationsDir = fileURLToPath(new URL('../../storage/migrations/', import.meta.url))

const BASE_PERMS = [
  'stock:read', 'purchase:read', 'workflow:start', 'workflow:read',
  'workflow:retry', 'workflow:skip', 'workflow:resolve', 'workflow:acknowledge',
]

function token(overrides: { subject?: string; tenant?: string; permissions?: string[] } = {}): string {
  return signWorkbenchToken({
    alg: 'HS256', kid: 'k1', issuer: 'boss-agent-workbench', audience: 'boss-agent-capability-api',
    subject: overrides.subject ?? 'applicant-01',
    tenant: overrides.tenant ?? 't-huabei',
    clientId: 'workbench-dev',
    scopes: ['HB01'],
    permissions: overrides.permissions ?? BASE_PERMS,
    ttlSeconds: 300,
    secret: SECRET,
  })
}

const approverToken = () => token({ subject: 'approver-09', permissions: [...BASE_PERMS, 'workflow:approve'] })

function stubDeps(provider: WorkbenchJwtIdentityProvider): CapabilityServerDeps {
  const boom = () => { throw new Error('capability pipeline deps should not be used') }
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

/**
 * D-3 HTTP 面用的写门控定义（准备 → 审批门 → boss_agent_create_purchase_order 写步骤）。
 * 读步骤 mock.read-a 不在 BUSINESS_TOOLS，经 debug 装配的 stub caller 成功；
 * 写步骤的派发到 D7 拦截为止（本文件不触达 mock ERP 写）。
 */
const WRITE_GATED_HTTP_DEF = {
  defName: 'write-gated-http',
  defVersion: '1',
  description: 'D-3 HTTP 测试定义：读 → 审批门 → 写步骤',
  outputStepSeq: 3,
  steps: [
    { seq: 1, stepType: 'domain-tool', toolName: 'mock.read-a', arguments: {}, failurePolicy: 'abort', description: '准备数据' },
    { seq: 2, stepType: 'approval-gate', dependsOnSeq: [1], failurePolicy: 'abort', description: '人工审批' },
    {
      seq: 3, stepType: 'domain-tool', toolName: 'boss_agent_create_purchase_order', dependsOnSeq: [2],
      arguments: { plant: '${input.plant}', materialCode: 'M-3003', quantity: '${input.qty}' },
      failurePolicy: 'abort', description: '创建采购单（写操作）',
    },
  ],
} as const

async function startHarness(): Promise<Harness> {
  const erp = await startMockInventoryServer()
  const dir = mkdtempSync(join(tmpdir(), 'appr-v2-http-'))
  const storage = BossAgentStorage.open(join(dir, 'wf.db'))
  storage.runMigrations(loadMigrations(migrationsDir))
  const provider = new WorkbenchJwtIdentityProvider({
    issuer: 'boss-agent-workbench',
    audience: 'boss-agent-capability-api',
    keys: { k1: { alg: 'HS256', secret: SECRET } },
  })
  const referenceableTools = new Set([
    ...BUILTIN_PRESETS.flatMap((p) => p.steps.map((s) => s.toolName)),
    'boss_agent_query_stock', 'boss_agent_query_purchase_order', 'boss_agent_query_open_purchase_orders',
    'mock.read-a', 'boss_agent_create_purchase_order',
  ].filter((t): t is string => typeof t === 'string'))
  const workflow = buildWorkflowRuntime(
    storage,
    referenceableTools,
    new PresetRegistry([...BUILTIN_PRESETS, WRITE_GATED_HTTP_DEF as never]),
  )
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
    storage,
    close: async () => {
      await new Promise<void>((r) => server.close(() => r()))
      await erp.close()
      storage.close()
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

async function req(baseUrl: string, method: string, path: string, tok: string | null, body?: unknown) {
  const headers: Record<string, string> = { 'content-type': 'application/json' }
  if (tok) headers.authorization = `Bearer ${tok}`
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  return { status: res.status, body: (await res.json()) as any }
}

/** 建单 → start → tick 到 gate waiting。 */
async function toWaiting(h: Harness, tok: string): Promise<{ id: string; seq: number }> {
  const created = await req(h.baseUrl, 'POST', '/api/workflows', tok, {
    defName: 'order-approval',
    defVersion: '2',
    arguments: { orderNo: 'PO-2026-1001' },
  })
  expect(created.status).toBe(201)
  const id = created.body.data.intentId as string
  await req(h.baseUrl, 'POST', `/api/workflows/${id}/start`, tok, {})
  for (let i = 0; i < 8; i++) {
    const detail = (await req(h.baseUrl, 'GET', `/api/workflows/${id}`, tok)).body.data
    const gate = detail.steps.find((s: any) => s.stepType === 'approval-gate')
    const stillRunnable = detail.steps.some((s: any) => s.status === 'ready' || s.status === 'running')
    if (gate.status === 'waiting' && !stillRunnable) return { id, seq: gate.seq }
    await req(h.baseUrl, 'POST', `/api/debug/workflows/${id}/tick`, tok, {})
  }
  throw new Error('gate 未进入 waiting')
}

describe('ADR-0004 HTTP：撤销与重新发起端点', () => {
  let h: Harness
  beforeEach(async () => { h = await startHarness() })
  afterEach(async () => { await h.close() })

  it('撤销：申请人 200（cancelled + gate blocked）；非申请人 403；终局 409；无票 401；错 id 404', async () => {
    const tok = token()
    const { id } = await toWaiting(h, tok)
    const list = (await req(h.baseUrl, 'GET', `/api/workflows/${id}/approvals`, tok)).body.data
    const approvalId = list[0].approvalId as string

    // 无票 401
    expect((await req(h.baseUrl, 'POST', `/api/workflows/${id}/approvals/${approvalId}/cancel`, null, {})).status).toBe(401)
    // 非申请人 403
    const forbidden = await req(h.baseUrl, 'POST', `/api/workflows/${id}/approvals/${approvalId}/cancel`, approverToken(), {})
    expect(forbidden.status).toBe(403)
    // 错 id 404
    expect((await req(h.baseUrl, 'POST', `/api/workflows/${id}/approvals/appr%3Ano-such/cancel`, tok, {})).status).toBe(404)

    // 申请人撤销 200
    const ok = await req(h.baseUrl, 'POST', `/api/workflows/${id}/approvals/${approvalId}/cancel`, tok, {})
    expect(ok.status).toBe(200)
    expect(ok.body.data.status).toBe('cancelled')
    expect(ok.body.data.reason).toBe('applicant')
    // gate 转 blocked_uncertain(await_approval)，实例 blocked
    const detail = (await req(h.baseUrl, 'GET', `/api/workflows/${id}`, tok)).body.data
    expect(detail.steps.find((s: any) => s.stepType === 'approval-gate').status).toBe('blocked_uncertain')
    expect(detail.engineStatus).toBe('blocked')

    // 终局再撤销 → 409
    const again = await req(h.baseUrl, 'POST', `/api/workflows/${id}/approvals/${approvalId}/cancel`, tok, {})
    expect(again.status).toBe(409)
  })

  it('重新发起：幂等 200 / 非 blocked 409 / 无 retry 403 / 全 HTTP 链路（过期→收敛→:r2→决议→推进）', async () => {
    const tok = token()

    // ① gate waiting + active pending → 幂等短路（200 返回既有）
    const w1 = await toWaiting(h, tok)
    const early = await req(h.baseUrl, 'POST', `/api/workflows/${w1.id}/steps/${w1.seq}/approval-requests`, tok, { note: 'x' })
    expect(early.status).toBe(200)
    expect(early.body.data.replayed).toBe(true)

    // ② 决议后 gate completed → 409 not-ready
    const decided0 = await req(h.baseUrl, 'POST', `/api/workflows/${w1.id}/steps/${w1.seq}/decision`, approverToken(), {
      decision: 'rejected', reason: '先拒一次',
    })
    expect(decided0.status).toBe(200)
    const notReady = await req(h.baseUrl, 'POST', `/api/workflows/${w1.id}/steps/${w1.seq}/approval-requests`, tok, {})
    expect(notReady.status).toBe(409)
    expect(notReady.body.error.code).toBe('wf-approval-not-ready')

    // ③ 无 workflow:retry → 403
    const w2 = await toWaiting(h, tok)
    const noPerm = await req(
      h.baseUrl, 'POST', `/api/workflows/${w2.id}/steps/${w2.seq}/approval-requests`,
      token({ permissions: ['workflow:read'] }), {},
    )
    expect(noPerm.status).toBe(403)

    // ④ 全链路：过期 → 未收敛 409 → debug tick 收敛 → :r2 → 决议 → 推进
    const { id, seq } = await toWaiting(h, tok)
    h.storage.prepare('UPDATE boss_agent_workflow_approvals SET expires_at=?').run(new Date(Date.now() - 1000).toISOString())
    const tooEarly = await req(h.baseUrl, 'POST', `/api/workflows/${id}/steps/${seq}/approval-requests`, tok, {})
    expect(tooEarly.status).toBe(409)
    expect(tooEarly.body.error.code).toBe('wf-approval-pending-expired')
    await req(h.baseUrl, 'POST', `/api/debug/workflows/${id}/tick`, tok, {})
    const converged = (await req(h.baseUrl, 'GET', `/api/workflows/${id}`, tok)).body.data
    expect(converged.steps.find((s: any) => s.stepType === 'approval-gate').status).toBe('blocked_uncertain')

    const reissued = await req(h.baseUrl, 'POST', `/api/workflows/${id}/steps/${seq}/approval-requests`, token({ subject: 'ops-77' }), { note: '超时重发' })
    expect(reissued.status).toBe(201)
    expect(reissued.body.data.approval.attemptNo).toBe(2)
    expect(reissued.body.data.approval.applicantSubject).toBe('applicant-01')
    expect(reissued.body.data.approval.status).toBe('pending')
    const again = await req(h.baseUrl, 'POST', `/api/workflows/${id}/steps/${seq}/approval-requests`, token({ subject: 'ops-77' }), {})
    expect(again.status).toBe(200)
    expect(again.body.data.replayed).toBe(true)

    const decided = await req(h.baseUrl, 'POST', `/api/workflows/${id}/steps/${seq}/decision`, approverToken(), {
      decision: 'approved', reason: 'r2 批准',
    })
    expect(decided.status).toBe(200)
    for (let i = 0; i < 8; i++) {
      const detail = (await req(h.baseUrl, 'GET', `/api/workflows/${id}`, tok)).body.data
      if (detail.engineStatus === 'succeeded') break
      await req(h.baseUrl, 'POST', `/api/debug/workflows/${id}/tick`, tok, {})
    }
    const final = (await req(h.baseUrl, 'GET', `/api/workflows/${id}`, tok)).body.data
    expect(final.engineStatus).toBe('succeeded')
  })

  it('序列化：重新发起的审批行含 v2 对象模型字段（summary/expiresAt/attemptNo）', async () => {
    const tok = token()
    const { id } = await toWaiting(h, tok)
    const list = (await req(h.baseUrl, 'GET', `/api/workflows/${id}/approvals`, tok)).body.data
    const row = list[0]
    expect(row.objectType).toBe('workflow-step')
    expect(row.attemptNo).toBe(1)
    expect(row.expiresAt).not.toBeNull()
    expect(row.selfApprovePolicy).toBe('record') // order-approval@2 无写步骤
    expect(typeof row.summary).toBe('string')
  })
})

describe('ADR-0004 v9/D-3 HTTP：D7 拦截写步骤的原地重验端点', () => {
  let h: Harness
  beforeEach(async () => { h = await startHarness() })
  afterEach(async () => { await h.close() })

  // 写步骤的逐步授权现判要求 purchase:write（治理写分支）+ 工厂在 dataScopes（token 缺省 HB01）
  const writeTok = () => token({ permissions: [...BASE_PERMS, 'purchase:write'] })

  /** 建单 → start → tick 到 gate waiting → 批准 → 探针过期 → tick 到 D7 拦截。 */
  async function toD7Blocked(tok: string): Promise<{ id: string; writeSeq: number }> {
    const created = await req(h.baseUrl, 'POST', '/api/workflows', tok, {
      defName: 'write-gated-http',
      defVersion: '1',
      arguments: { plant: 'HB01', qty: 50 },
    })
    expect(created.status).toBe(201)
    const id = created.body.data.intentId as string
    await req(h.baseUrl, 'POST', `/api/workflows/${id}/start`, tok, {})
    let gateSeq = 0
    for (let i = 0; i < 8; i++) {
      const detail = (await req(h.baseUrl, 'GET', `/api/workflows/${id}`, tok)).body.data
      const gate = detail.steps.find((s: any) => s.stepType === 'approval-gate')
      if (gate?.status === 'waiting') { gateSeq = gate.seq; break }
      await req(h.baseUrl, 'POST', `/api/debug/workflows/${id}/tick`, tok, {})
    }
    expect(gateSeq).toBeGreaterThan(0)
    const dec = await req(h.baseUrl, 'POST', `/api/workflows/${id}/steps/${gateSeq}/decision`, approverToken(), {
      decision: 'approved', reason: 'ok',
    })
    expect(dec.status).toBe(200)
    // 时间推移探针：批准行过期
    h.storage.prepare('UPDATE boss_agent_workflow_approvals SET expires_at=?').run(new Date(Date.now() - 1000).toISOString())
    await req(h.baseUrl, 'POST', `/api/debug/workflows/${id}/tick`, tok, {})
    const detail = (await req(h.baseUrl, 'GET', `/api/workflows/${id}`, tok)).body.data
    const write = detail.steps.find((s: any) => s.toolName === 'boss_agent_create_purchase_order')
    expect(write.status).toBe('blocked_uncertain')
    expect(detail.engineStatus).toBe('blocked')
    return { id, writeSeq: write.seq }
  }

  it('全链：reconfirm 201（v2 字段）→ 幂等 200 → 批准 200 → 写步骤 ready；gate 行只读留痕', async () => {
    const tok = token()
    const { id, writeSeq } = await toD7Blocked(writeTok())

    const rec = await req(h.baseUrl, 'POST', `/api/workflows/${id}/steps/${writeSeq}/reconfirm`, token({ subject: 'ops-77' }), {
      note: '审批过期，按当前参数重验',
    })
    expect(rec.status).toBe(201)
    expect(rec.body.data.replayed).toBe(false)
    const approval = rec.body.data.approval
    expect(approval.approvalId).toMatch(/^appr:reconf:/)
    expect(approval.attemptNo).toBe(1)
    expect(approval.selfApprovePolicy).toBe('forbid')
    expect(approval.snapshotHash).not.toBeNull()
    expect(approval.expiresAt).not.toBeNull()
    expect(approval.status).toBe('pending')

    // 幂等：未过期 active re-confirmation 重复触发 → 200 返回既有
    const again = await req(h.baseUrl, 'POST', `/api/workflows/${id}/steps/${writeSeq}/reconfirm`, token({ subject: 'ops-77' }), {})
    expect(again.status).toBe(200)
    expect(again.body.data.replayed).toBe(true)
    expect(again.body.data.approval.approvalId).toBe(approval.approvalId)

    // 决议（decide 端点同一形态，seq=写步骤）
    const dec = await req(h.baseUrl, 'POST', `/api/workflows/${id}/steps/${writeSeq}/decision`, approverToken(), {
      decision: 'approved', reason: '参数已核实',
    })
    expect(dec.status).toBe(200)
    expect(dec.body.data.approval.status).toBe('approved')

    const detail = (await req(h.baseUrl, 'GET', `/api/workflows/${id}`, tok)).body.data
    const write = detail.steps.find((s: any) => s.toolName === 'boss_agent_create_purchase_order')
    expect(write.status).toBe('ready')
    // gate 原批准行只读留痕
    const list = (await req(h.baseUrl, 'GET', `/api/workflows/${id}/approvals`, tok)).body.data
    const gateRow = list.find((a: any) => !String(a.approvalId).startsWith('appr:reconf:'))
    expect(gateRow.status).toBe('approved')
  })

  it('边界：无票 401 / 无 workflow:retry 403 / 错 seq 404 / gate 步骤 404 / 未拦截 409', async () => {
    const tok = token()
    const { id, writeSeq } = await toD7Blocked(writeTok())
    // 无票 401
    expect((await req(h.baseUrl, 'POST', `/api/workflows/${id}/steps/${writeSeq}/reconfirm`, null, {})).status).toBe(401)
    // 无 workflow:retry 403
    const noRetry = await req(h.baseUrl, 'POST', `/api/workflows/${id}/steps/${writeSeq}/reconfirm`,
      token({ permissions: BASE_PERMS.filter((p) => p !== 'workflow:retry') }), {})
    expect(noRetry.status).toBe(403)
    // 错 seq 404
    expect((await req(h.baseUrl, 'POST', `/api/workflows/${id}/steps/99/reconfirm`, tok, {})).status).toBe(404)
    // gate 步骤不是可重验对象 → 404 wf-approval-not-found
    const detail = (await req(h.baseUrl, 'GET', `/api/workflows/${id}`, tok)).body.data
    const gateSeq = detail.steps.find((s: any) => s.stepType === 'approval-gate').seq
    const onGate = await req(h.baseUrl, 'POST', `/api/workflows/${id}/steps/${gateSeq}/reconfirm`, tok, {})
    expect(onGate.status).toBe(404)
    expect(onGate.body.error.code).toBe('wf-approval-not-found')
    // 读步骤未在 D7 拦截落点 → 409 wf-approval-not-ready
    const readSeq = detail.steps.find((s: any) => s.toolName === 'mock.read-a').seq
    const onRead = await req(h.baseUrl, 'POST', `/api/workflows/${id}/steps/${readSeq}/reconfirm`, tok, {})
    expect(onRead.status).toBe(409)
    expect(onRead.body.error.code).toBe('wf-approval-not-ready')
  })
})

describe('集成契约：definitions 与公共健康探针', () => {
  let h: Harness
  beforeEach(async () => { h = await startHarness() })
  afterEach(async () => { await h.close() })

  it('GET /api/workflows/definitions：200 清单（名称/版本/描述，不含步骤结构）；401/403', async () => {
    const res = await req(h.baseUrl, 'GET', '/api/workflows/definitions', token(), undefined)
    expect(res.status).toBe(200)
    const defs = res.body.data as Array<Record<string, unknown>>
    expect(defs.length).toBeGreaterThan(0)
    // 已注册定义在列（含本夹具注册的两个）
    const keys = defs.map((d) => `${d.defName}@${d.defVersion}`)
    expect(keys).toContain('order-approval@2')
    expect(keys).toContain('write-gated-http@1')
    // 最小暴露：只有三个字段，不泄露步骤结构/条件表达式
    for (const d of defs) {
      expect(Object.keys(d).sort()).toEqual(['defName', 'defVersion', 'description'])
      expect(typeof d.description).toBe('string')
    }
    // 无票 401
    expect((await req(h.baseUrl, 'GET', '/api/workflows/definitions', null, undefined)).status).toBe(401)
    // 无 workflow:read 403
    const noRead = await req(h.baseUrl, 'GET', '/api/workflows/definitions',
      token({ permissions: BASE_PERMS.filter((p) => p !== 'workflow:read') }), undefined)
    expect(noRead.status).toBe(403)
    // 字面量优先于 :id 通配：不被误当 intentId（否则返回 404）
    expect(res.body.data).not.toHaveProperty('error')
  })

  it('GET /api/health：无认证 200，零业务数据，no-store', async () => {
    const res = await fetch(`${h.baseUrl}/api/health`)
    expect(res.status).toBe(200)
    expect(res.headers.get('cache-control')).toBe('no-store')
    const body = (await res.json()) as { data: { status: string; service: string } }
    expect(body.data.status).toBe('ok')
    expect(Object.keys(body.data).sort()).toEqual(['service', 'status'])
  })
})

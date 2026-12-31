/**
 * H1 审批 HTTP 面验收（契约 §4.2 / §5.4 / §11-18、§11-21）。
 *
 * 覆盖：
 *  - 路由形态：GET /api/workflows/:id/approvals、POST /api/workflows/:id/steps/:seq/decision
 *  - 认证边界（§11-18）：无票据/无效票据 401，且不产生审批行/审计（事务未开启）
 *  - 权限：无 workflow:approve → 403，响应体不含决议内容（重放路径也在权限之后）
 *  - 错误映射：not-found 404 / not-ready 409 / already-decided 409 / cancelled 409 /
 *    arguments-invalid 400 / idempotency-conflict 409
 *  - 重放视图（§11-21）：approved 后取消的同键重放 → 原不可变决议字段 + workflowStatus=cancelled + replayed=true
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
    alg: 'HS256',
    kid: 'k1',
    issuer: 'boss-agent-workbench',
    audience: 'boss-agent-capability-api',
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

async function startHarness(): Promise<Harness> {
  const erp = await startMockInventoryServer()
  const dir = mkdtempSync(join(tmpdir(), 'h1-http-'))
  const storage = BossAgentStorage.open(join(dir, 'wf.db'))
  storage.runMigrations(loadMigrations(migrationsDir))
  const provider = new WorkbenchJwtIdentityProvider({
    issuer: 'boss-agent-workbench',
    audience: 'boss-agent-capability-api',
    keys: { k1: { alg: 'HS256', secret: SECRET } },
  })
  const workflow = buildWorkflowRuntime(storage)
  // 真实连接器链路（与 stage4/stage-e 同款）：debug runtime 经 SupplyChainCaller 外呼 mock ERP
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

/** 建单 → start → tick 到 gate waiting（同层守卫落定）。 */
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

describe('H1 HTTP：审批路由与契约', () => {
  let h: Harness
  beforeEach(async () => { h = await startHarness() })
  afterEach(async () => { await h.close() })

  it('审批列表：pending 实体可查（需 workflow:read），字段为对外序列化形态', async () => {
    const tok = token()
    const { id } = await toWaiting(h, tok)
    const res = await req(h.baseUrl, 'GET', `/api/workflows/${id}/approvals`, tok)
    expect(res.status).toBe(200)
    expect(res.body.data).toHaveLength(1)
    expect(res.body.data[0]).toMatchObject({
      intentId: id,
      status: 'pending',
      applicantSubject: 'applicant-01',
      tenant: 't-huabei',
      decisionId: null,
      approverSubject: null,
      reason: null,
      selfApproved: null,
    })
    expect(res.body.data[0].workflowStatus).toBe('running')
    // ADR-0004 v2 加性字段：对象模型（objectType/objectId/summary/snapshotHash/
    // expiresAt/requiredPermission/selfApprovePolicy/attemptNo/authzVersion）随
    // 实体对外暴露（summary/expiresAt/attemptNo 是卡片展示字段，ADR §3.1）。
    // 不泄露 workflow_id 之外的内部结构（approvalId 可读，但不含密钥/令牌）
    expect(Object.keys(res.body.data[0]).sort()).toEqual([
      'applicantSubject', 'approvalId', 'approverSubject', 'attemptNo', 'authzVersion',
      'decidedAt', 'decisionId', 'expiresAt', 'intentId', 'objectId', 'objectType',
      'reason', 'requestedAt', 'requiredPermission', 'selfApprovePolicy', 'selfApproved',
      'snapshotHash', 'status', 'stepId', 'stepSeq', 'summary', 'tenant', 'updatedAt',
      'workflowId', 'workflowStatus',
    ].sort())
  })

  it('§11-18 认证边界：无票据 401，不产生审批行、不写审计', async () => {
    const tok = token()
    const { id, seq } = await toWaiting(h, tok)
    const before = (h.storage.prepare('SELECT COUNT(*) AS c FROM boss_agent_workflow_audit_events').get() as { c: number }).c

    const noToken = await req(h.baseUrl, 'POST', `/api/workflows/${id}/steps/${seq}/decision`, null, {
      decision: 'approved', reason: '同意',
    })
    expect(noToken.status).toBe(401)

    const badToken = await req(h.baseUrl, 'POST', `/api/workflows/${id}/steps/${seq}/decision`, 'not-a-jwt', {
      decision: 'approved', reason: '同意',
    })
    expect(badToken.status).toBe(401)

    // 事务未开启：审批行仍只有 tick 推导的 pending，审计条数不变
    const rows = h.storage.prepare('SELECT status FROM boss_agent_workflow_approvals').all() as Array<{ status: string }>
    expect(rows.map((r) => r.status)).toEqual(['pending'])
    const after = (h.storage.prepare('SELECT COUNT(*) AS c FROM boss_agent_workflow_audit_events').get() as { c: number }).c
    expect(after).toBe(before)
  })

  it('§11-18 权限先于重放：无 workflow:approve 的重放请求 403，响应不含决议内容', async () => {
    const approver = approverToken()
    const { id, seq } = await toWaiting(h, approver)
    const first = await req(h.baseUrl, 'POST', `/api/workflows/${id}/steps/${seq}/decision`, approver, {
      decision: 'approved', reason: '预算充足', idempotencyKey: 'K-HTTP-1',
    })
    expect(first.status).toBe(200)
    expect(first.body.data.replayed).toBe(false)

    // 同键重放，但用无 approve 权限的身份
    const weak = token({ subject: 'viewer-01' })
    const replay = await req(h.baseUrl, 'POST', `/api/workflows/${id}/steps/${seq}/decision`, weak, {
      decision: 'approved', reason: '预算充足', idempotencyKey: 'K-HTTP-1',
    })
    expect(replay.status).toBe(403)
    expect(replay.body.error.code).toBe('wf-permission-denied')
    // 不泄露决议内容
    expect(JSON.stringify(replay.body)).not.toContain('预算充足')
  })

  it('错误映射：缺理由 400、非法 decision 400、dec: 前缀 400', async () => {
    const approver = approverToken()
    const { id, seq } = await toWaiting(h, approver)
    const noReason = await req(h.baseUrl, 'POST', `/api/workflows/${id}/steps/${seq}/decision`, approver, {
      decision: 'approved', reason: '',
    })
    expect(noReason.status).toBe(400)
    expect(noReason.body.error.code).toBe('wf-arguments-invalid')

    const badDecision = await req(h.baseUrl, 'POST', `/api/workflows/${id}/steps/${seq}/decision`, approver, {
      decision: 'maybe', reason: 'x',
    })
    expect(badDecision.status).toBe(400)

    const forgedKey = await req(h.baseUrl, 'POST', `/api/workflows/${id}/steps/${seq}/decision`, approver, {
      decision: 'approved', reason: 'x', idempotencyKey: 'dec:forged',
    })
    expect(forgedKey.status).toBe(400)
  })

  it('错误映射：跨租户 404、非 gate 步骤 404、已决议 409、冲突 409', async () => {
    const approver = approverToken()
    const { id, seq } = await toWaiting(h, approver)

    const otherTenant = token({ subject: 'approver-x', tenant: 't-other', permissions: [...BASE_PERMS, 'workflow:approve'] })
    const crossTenant = await req(h.baseUrl, 'POST', `/api/workflows/${id}/steps/${seq}/decision`, otherTenant, {
      decision: 'approved', reason: 'x',
    })
    expect(crossTenant.status).toBe(404)
    expect(crossTenant.body.error.code).toBe('wf-not-found')

    const notGate = await req(h.baseUrl, 'POST', `/api/workflows/${id}/steps/1/decision`, approver, {
      decision: 'approved', reason: 'x',
    })
    expect(notGate.status).toBe(404)
    expect(notGate.body.error.code).toBe('wf-approval-not-found')

    const ok = await req(h.baseUrl, 'POST', `/api/workflows/${id}/steps/${seq}/decision`, approver, {
      decision: 'approved', reason: '同意', idempotencyKey: 'K-HTTP-2',
    })
    expect(ok.status).toBe(200)

    const again = await req(h.baseUrl, 'POST', `/api/workflows/${id}/steps/${seq}/decision`, approver, {
      decision: 'approved', reason: '同意',
    })
    expect(again.status).toBe(409)
    expect(again.body.error.code).toBe('wf-approval-already-decided')

    const conflict = await req(h.baseUrl, 'POST', `/api/workflows/${id}/steps/${seq}/decision`, approver, {
      decision: 'rejected', reason: '不同意', idempotencyKey: 'K-HTTP-2',
    })
    expect(conflict.status).toBe(409)
    expect(conflict.body.error.code).toBe('wf-idempotency-conflict')
  })

  it('gate 未进入等待 → 409 wf-approval-not-ready', async () => {
    const approver = approverToken()
    const created = await req(h.baseUrl, 'POST', '/api/workflows', approver, {
      defName: 'order-approval', defVersion: '2', arguments: { orderNo: 'PO-2026-1001' },
    })
    const id = created.body.data.intentId as string
    await req(h.baseUrl, 'POST', `/api/workflows/${id}/start`, approver, {})
    const res = await req(h.baseUrl, 'POST', `/api/workflows/${id}/steps/2/decision`, approver, {
      decision: 'approved', reason: '同意',
    })
    expect(res.status).toBe(409)
    expect(res.body.error.code).toBe('wf-approval-not-ready')
  })

  it('§11-21 重放视图：approved 后取消，同键重放返回原决议字段 + workflowStatus=cancelled + replayed=true', async () => {
    const approver = approverToken()
    const { id, seq } = await toWaiting(h, approver)
    const first = await req(h.baseUrl, 'POST', `/api/workflows/${id}/steps/${seq}/decision`, approver, {
      decision: 'approved', reason: '预算充足', idempotencyKey: 'K-HTTP-3',
    })
    expect(first.status).toBe(200)

    // 批准后取消（finalize 尚未执行）
    const cancelled = await req(h.baseUrl, 'POST', `/api/workflows/${id}/cancel`, approver, {})
    expect(cancelled.status).toBe(200)
    const recovered = await req(h.baseUrl, 'POST', `/api/debug/workflows/${id}/recover`, approver, {})
    expect(recovered.status).toBe(200)
    const detail = (await req(h.baseUrl, 'GET', `/api/workflows/${id}`, approver)).body.data
    expect(detail.engineStatus).toBe('cancelled')

    const replay = await req(h.baseUrl, 'POST', `/api/workflows/${id}/steps/${seq}/decision`, approver, {
      decision: 'approved', reason: '预算充足', idempotencyKey: 'K-HTTP-3',
    })
    expect(replay.status).toBe(200)
    expect(replay.body.data.replayed).toBe(true)
    expect(replay.body.data.approval).toMatchObject({
      status: 'approved',
      reason: '预算充足',
      approverSubject: 'approver-09',
      decidedAt: first.body.data.approval.decidedAt,
      workflowStatus: 'cancelled',
    })
    // 不可变决议字段与首次一致
    expect(replay.body.data.approval.decisionId).toBe(first.body.data.approval.decisionId)
    // 审批列表也能查到"已批准但流程随后取消"
    const list = await req(h.baseUrl, 'GET', `/api/workflows/${id}/approvals`, approver)
    expect(list.body.data).toHaveLength(1)
    expect(list.body.data[0]).toMatchObject({ status: 'approved', workflowStatus: 'cancelled' })
  })

  it('小额单走 v2 自动通过分支，审批列表为空', async () => {
    const tok = token()
    const created = await req(h.baseUrl, 'POST', '/api/workflows', tok, {
      defName: 'order-approval', defVersion: '2', arguments: { orderNo: 'PO-2026-1003' },
    })
    const id = created.body.data.intentId as string
    await req(h.baseUrl, 'POST', `/api/workflows/${id}/start`, tok, {})
    for (let i = 0; i < 8; i++) {
      const detail = (await req(h.baseUrl, 'GET', `/api/workflows/${id}`, tok)).body.data
      if (['succeeded', 'failed', 'cancelled'].includes(detail.engineStatus)) break
      await req(h.baseUrl, 'POST', `/api/debug/workflows/${id}/tick`, tok, {})
    }
    const detail = (await req(h.baseUrl, 'GET', `/api/workflows/${id}`, tok)).body.data
    expect(detail.engineStatus).toBe('succeeded')
    expect(detail.result).toMatchObject({ decision: 'AUTO_APPROVED', branch: 'auto' })
    // 小额单不产生审批实体
    const list = await req(h.baseUrl, 'GET', `/api/workflows/${id}/approvals`, tok)
    expect(list.status).toBe(200)
    expect(list.body.data).toEqual([])
  })
})

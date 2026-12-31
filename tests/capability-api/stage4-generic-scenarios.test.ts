/**
 * 阶段 4 验收：通用性验证——三个 mock 业务场景（批复 5 条执行要求）。
 *
 * 场景（全部走正式 API：POST /api/workflows → start → tick（Worker 等价推进）→ 详情）：
 *  1. 订单审批 order-approval：真实 ERP 查单 → 数量分档条件分支 → join 汇总；
 *     高额分支经人工 skip（MANUAL_SKIP 审计）模拟审批拒绝 → 汇总据实出 REJECTED。
 *  2. 线索处理 lead-processing：compute 路由 → enterprise/smb 双轨校验 → join 建档。
 *  3. 异常恢复 incident-recovery：ERP 5xx → uncertain → 实例恢复开对账 →
 *     人工 resolve（证据必填）→ 重试恢复 → 汇总恢复结论。
 *
 * 通用性判据（批复第 3 条）：新增场景只新增 presets.ts 常量 + generic-computes.ts
 * 纯函数表 + compute 注册表提升正式装配（一次性），不改引擎/调度器/workflow-routes。
 * 本文件全部断言走与既有场景（stock-query 等）完全相同的 API/审计/attempt 路径。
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
import { GENERIC_COMPUTES } from '@boss-agent/workflow-service'

const SECRET = 'dev-workbench-jwt-secret-0123456789abcdef'
const migrationsDir = fileURLToPath(new URL('../../storage/migrations/', import.meta.url))

function token(overrides: { permissions?: string[]; dataScopes?: string[] } = {}): string {
  return signWorkbenchToken({
    alg: 'HS256',
    kid: 'k1',
    issuer: 'boss-agent-workbench',
    audience: 'boss-agent-capability-api',
    subject: 'op-01',
    tenant: 't-huabei',
    clientId: 'workbench-dev',
    scopes: overrides.dataScopes ?? ['HB01', 'HB02', 'HB03'],
    permissions: overrides.permissions
      ?? [
        'stock:read',
        'purchase:read',
        'workflow:retry',
        'workflow:skip',
        'workflow:resolve',
        'workflow:acknowledge',
        'workflow:start',
        'workflow:read',
      ],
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
  close: () => Promise<void>
}

async function startHarness(): Promise<Harness> {
  const erp = await startMockInventoryServer()
  const dir = mkdtempSync(join(tmpdir(), 'stage4-'))
  const storage = BossAgentStorage.open(join(dir, 'wf.db'))
  storage.runMigrations(loadMigrations(migrationsDir))
  const provider = new WorkbenchJwtIdentityProvider({
    issuer: 'boss-agent-workbench',
    audience: 'boss-agent-capability-api',
    keys: { k1: { alg: 'HS256', secret: SECRET } },
  })
  // 正式装配：compute 注册表由 buildWorkflowRuntime 持有（阶段 4 提升点）
  const workflow = buildWorkflowRuntime(storage)
  expect(workflow.computes.get('approval.finalize')).toBeDefined()
  expect(workflow.computes.get('lead.route')).toBeDefined()
  expect(workflow.computes.get('incident.finalize')).toBeDefined()
  expect(workflow.computes.get('replenishment.evaluate')).toBeDefined()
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

async function createStartTick(
  h: Harness,
  tok: string,
  defName: string,
  args: unknown,
  maxTicks = 8,
  defVersion?: string,
): Promise<{ id: string; detail: any }> {
  const created = await post(h.baseUrl, '/api/workflows', tok, {
    defName,
    ...(defVersion ? { defVersion } : {}),
    arguments: args,
  })
  expect(created.status).toBe(201)
  const id = created.body.data.intentId as string
  await post(h.baseUrl, `/api/workflows/${id}/start`, tok, {})
  let detail = (await getDetail(h.baseUrl, tok, id)).data
  for (let i = 0; i < maxTicks; i++) {
    if (['succeeded', 'failed', 'cancelled', 'blocked'].includes(detail.engineStatus)) break
    await post(h.baseUrl, `/api/debug/workflows/${id}/tick`, tok, {})
    detail = (await getDetail(h.baseUrl, tok, id)).data
  }
  return { id, detail }
}

function stepBySeq(detail: any, seq: number) {
  return detail.steps.find((s: { seq: number }) => s.seq === seq)
}

describe('阶段 4：通用性验证三场景（正式 API 全链路）', () => {
  let h: Harness
  beforeEach(async () => {
    h = await startHarness()
  })
  afterEach(async () => {
    await h.close()
  })

  // ── 场景 1：订单审批 ────────────────────────────────────────────────
  it('订单审批·小额：PO-2026-1003 数量 25 → auto 分支完成、manual 分支条件跳过，汇总 AUTO_APPROVED', async () => {
    // 本用例验证 v1 的条件分支 + 人工 skip 语义（v2 起高额单改走 approval-gate），显式钉版本。
    const { detail } = await createStartTick(h, token(), 'order-approval', { orderNo: 'PO-2026-1003' }, 8, '1')
    expect(detail.engineStatus).toBe('succeeded')
    expect(stepBySeq(detail, 2).status).toBe('skipped') // manual 分支条件未选中
    expect(stepBySeq(detail, 3).status).toBe('completed') // auto 分支
    expect(detail.result).toMatchObject({
      orderNo: 'PO-2026-1003',
      orderQty: 25,
      decision: 'AUTO_APPROVED',
      branch: 'auto',
    })
    expect(detail.openAuditGaps).toEqual([])
  })

  it('订单审批·高额：PO-2026-1001 数量 900 → manual 分支产出待审批结论（无介入时的终态语义）', async () => {
    const { detail } = await createStartTick(h, token(), 'order-approval', { orderNo: 'PO-2026-1001' }, 8, '1')
    expect(detail.engineStatus).toBe('succeeded')
    expect(stepBySeq(detail, 3).status).toBe('skipped') // auto 分支条件未选中
    // 无人工介入：汇总据实出"待人工审批"，requiresHumanConfirmation 语义由结论承载
    expect(detail.result).toMatchObject({
      orderNo: 'PO-2026-1001',
      orderQty: 900,
      decision: 'MANUAL_REVIEW',
      branch: 'manual',
    })
  })

  it('订单审批·高额+人工拒绝：在 manual 分支执行前 skip（pending）→ 汇总 REJECTED + MANUAL_SKIP 审计', async () => {
    const tok = token()
    const created = await post(h.baseUrl, '/api/workflows', tok, {
      defName: 'order-approval',
      defVersion: '1', // v1 的 manual 分支是可 skip 的 compute 步骤
      arguments: { orderNo: 'PO-2026-1001' },
    })
    const id = created.body.data.intentId as string
    await post(h.baseUrl, `/api/workflows/${id}/start`, tok, {})
    // 一 tick：步骤 1 完成，分支 pending
    await post(h.baseUrl, `/api/debug/workflows/${id}/tick`, tok, {})
    // 审批人在 manual 分支执行前拒绝（skip pending 步骤；服务层合法状态 pending）
    const skipped = await post(h.baseUrl, `/api/workflows/${id}/steps/2/skip`, tok, {
      reason: '阶段 4：审批人拒绝（数量 900 超预算）',
    })
    expect(skipped.status).toBe(200)
    for (let i = 0; i < 5; i++) {
      const d = (await getDetail(h.baseUrl, tok, id)).data
      if (['succeeded', 'failed', 'cancelled'].includes(d.engineStatus)) break
      await post(h.baseUrl, `/api/debug/workflows/${id}/tick`, tok, {})
    }
    const detail = (await getDetail(h.baseUrl, tok, id)).data
    expect(detail.engineStatus).toBe('succeeded')
    // 两分支均未产出 → 汇总据实出 REJECTED（依据 MANUAL_SKIP 审计）
    expect(detail.result).toMatchObject({ orderNo: 'PO-2026-1001', decision: 'REJECTED', branch: 'rejected' })
    expect(detail.auditTimeline.some((e: any) => e.kind === 'MANUAL_SKIP')).toBe(true)
    expect(detail.openAuditGaps).toEqual([])
  })

  // ── 场景 2：线索处理 ────────────────────────────────────────────────
  it('线索处理·企业轨：来源 partner → 深校验完成、SMB 轨跳过，join 建档产出销售跟进建议', async () => {
    const { detail } = await createStartTick(h, token(), 'lead-processing', {
      company: '华北精密五金有限公司',
      contact: 'procurement@hbpw.example',
      leadSource: 'partner',
    })
    expect(detail.engineStatus).toBe('succeeded')
    expect(stepBySeq(detail, 3).status).toBe('skipped')
    expect(stepBySeq(detail, 4).status).toBe('completed') // join 依赖 [1,2,3] 部分跳过仍执行
    expect(detail.result).toMatchObject({
      company: '华北精密五金有限公司',
      route: 'enterprise',
      verified: true,
      nextAction: '分配大客户销售，48h 内完成需求调研',
      requiresHumanConfirmation: true,
    })
  })

  it('线索处理·SMB 轨：来源 web-form → 轻校验完成、企业轨跳过，join 产出自助转化', async () => {
    const { detail } = await createStartTick(h, token(), 'lead-processing', {
      company: '天津某机械加工厂',
      contact: '13800138000',
      leadSource: 'web-form',
    })
    expect(detail.engineStatus).toBe('succeeded')
    expect(stepBySeq(detail, 2).status).toBe('skipped')
    expect(detail.result).toMatchObject({ route: 'smb', nextAction: '进入自助转化流程，发送产品资料' })
  })

  it('线索处理·参数校验 fail-closed：空联系方式 → 本地失败（compute-failed），不产出建议', async () => {
    const { detail } = await createStartTick(h, token(), 'lead-processing', {
      company: '某公司',
      contact: '',
      leadSource: 'partner',
    })
    // 纯函数抛错 → 引擎本地失败（compute-failed:*），不猜测、不产出
    expect(detail.engineStatus).toBe('failed')
    expect(stepBySeq(detail, 1).failureCode).toContain('compute-failed')
    expect(detail.result).toBeNull()
  })

  // ── 场景 3：异常恢复 ────────────────────────────────────────────────
  it('异常恢复：ERP 503 → uncertain → 实例恢复开对账 → resolve(证据) → 重试 → 恢复并产出结论', async () => {
    const tok = token()
    // 故障注入：503 覆盖连接器重试 + 初始（RETRIABLE_STATUS 含 503）
    await fetch(`${h.erp.url}/__fault/configure`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ failNext: 4, status: 503 }),
    })
    const created = await post(h.baseUrl, '/api/workflows', tok, {
      defName: 'incident-recovery',
      arguments: { plant: 'HB01', materialCode: 'M-1001' },
    })
    const id = created.body.data.intentId as string
    await post(h.baseUrl, `/api/workflows/${id}/start`, tok, {})
    for (let i = 0; i < 3; i++) {
      await post(h.baseUrl, `/api/debug/workflows/${id}/tick`, tok, {})
    }
    let detail = (await getDetail(h.baseUrl, tok, id)).data
    expect(stepBySeq(detail, 1).status).toBe('blocked_uncertain')

    // 对账由实例恢复的 unknown 分支开启（引擎事实：tick 路径 uncertain 不开对账行）
    await post(h.baseUrl, `/api/debug/workflows/${id}/recover`, tok, {})
    detail = (await getDetail(h.baseUrl, tok, id)).data
    expect(detail.openReconciliations).toHaveLength(1)

    // 红线：未 resolve 前重试被拒（409）
    const early = await post(h.baseUrl, `/api/workflows/${id}/steps/1/retry`, tok, {})
    expect(early.status).toBe(409)

    // 人工 resolve：凭证据确认外部结果（503 确认未生效）
    const rid = detail.openReconciliations[0].reconciliationId
    const resolved = await post(h.baseUrl, `/api/workflows/${id}/reconciliations/${encodeURIComponent(rid)}/resolve`, tok, {
      resolution: 'confirmed_failed',
      evidence: '阶段 4 E2E：ERP 返回 503，确认本次调用未生效',
      // H3-1 §3.5：confirmed_failed 必须显式 attestation，自由文本推不出无副作用
      sideEffectAttestation: 'no-side-effect',
      externalRef: 'stage4-recovery',
    })
    expect(resolved.status).toBe(200)

    // 清除故障后重试 → 步骤 1 恢复执行 → 2/3 compute 汇总
    await fetch(`${h.erp.url}/__fault/configure`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ failNext: 0 }),
    })
    const retried = await post(h.baseUrl, `/api/workflows/${id}/steps/1/retry`, tok, {})
    expect(retried.status).toBe(200)
    for (let i = 0; i < 4; i++) {
      detail = (await getDetail(h.baseUrl, tok, id)).data
      if (detail.engineStatus === 'succeeded') break
      await post(h.baseUrl, `/api/debug/workflows/${id}/tick`, tok, {})
    }
    detail = (await getDetail(h.baseUrl, tok, id)).data
    expect(detail.engineStatus).toBe('succeeded')
    expect(detail.result).toMatchObject({
      plant: 'HB01',
      materialCode: 'M-1001',
      recovered: true,
      recoveryPath: 'uncertain-resolved-manual-retry',
    })
    expect(detail.auditTimeline.some((e: any) => e.kind === 'MANUAL_RETRY')).toBe(true)
    expect(detail.openAuditGaps).toEqual([])
  })
})

describe('阶段 4：通用性判据（批复第 3 条）', () => {
  it('注册表形态：GENERIC_COMPUTES 全部是纯函数 handler，正式装配 WORKFLOW_COMPUTES 是其与补货 handler 的并集', () => {
    expect(GENERIC_COMPUTES.size).toBe(10) // H1 增 approval.gate-finalize
    for (const [k, v] of GENERIC_COMPUTES) {
      expect(typeof v).toBe('function')
      expect(WORKFLOW_COMPUTES.get(k)).toBe(v)
    }
    // 既有场景 handler 未受影响
    expect(WORKFLOW_COMPUTES.get('replenishment.evaluate')).toBeDefined()
  })

  it('三个新场景定义在 PresetRegistry 构造期通过守门（结构/环/条件语法/引用闭包）', async () => {
    const { PresetRegistry } = await import('@boss-agent/workflow-service')
    const reg = new PresetRegistry()
    for (const name of ['order-approval', 'lead-processing', 'incident-recovery']) {
      const def = reg.latest(name)
      expect(def, name).not.toBeNull()
      expect(def!.steps.length).toBeGreaterThanOrEqual(3)
    }
  })
})

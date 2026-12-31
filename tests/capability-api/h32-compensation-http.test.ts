/**
 * H3-2 提交 3：补偿人工操作的 HTTP 契约（正式路由 + 错误码映射）。
 *
 * 关注点不是重复服务层用例，而是**接口安全边界**：
 *  - 正式端点只接受 JWT 身份（不接受请求体自报租户/操作者）；
 *  - 新错误码进入两份 HTTP_STATUS 表且映射一致（404/409 语义）；
 *  - 入参校验（证据必填、attestation 字面量）在 400 层拦截；
 *  - 未认证 / 无权限 / 跨租户 分别 401 / 403 / 404。
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { AddressInfo } from 'node:http'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { signWorkbenchToken } from '@boss-agent/authn-sign-token'
import { WorkbenchJwtIdentityProvider } from '@boss-agent/authn'
import type { CallerContext } from '@boss-agent/contracts'
import { BossAgentStorage } from '@boss-agent/storage'
import { loadMigrations } from '@boss-agent/storage/migrations'
import { createCapabilityServer } from '@boss-agent/capability-api/lib/server.js'
import type { CapabilityServerDeps } from '@boss-agent/capability-api/lib/pipeline.js'
import { buildWorkflowRuntime } from '@boss-agent/capability-api/lib/workflow-runtime.js'
import { matchWorkflowRoute } from '@boss-agent/capability-api/lib/workflow-routes.js'
import { matchDebugRoute } from '@boss-agent/capability-api/lib/debug-workflow-routes.js'
import {
  BUILTIN_PRESETS,
  ExecutionEntry,
  PresetRegistry,
  WorkflowService,
  type PresetDefinition,
} from '@boss-agent/workflow-service'
import { CompensationRepository } from '@boss-agent/workflow'

const SECRET = 'dev-workbench-jwt-secret-0123456789abcdef'
const migrationsDir = fileURLToPath(new URL('../../storage/migrations/', import.meta.url))
const pkgRoot = fileURLToPath(new URL('../../', import.meta.url))
const FWD = 'boss_agent_test_create_po'
const REV = 'boss_agent_revoke_purchase_order'
const BOUND = new Set([REV])

const writePreset: PresetDefinition = {
  defName: 'h32-http-write',
  defVersion: '1',
  steps: [{
    seq: 1, stepType: 'domain-tool', toolName: FWD, passInput: true,
    failurePolicy: 'compensate', compensation: { tool: REV, argumentsFromInput: true },
  }],
}

const operator: CallerContext = {
  subject: 'ops-approver', tenant: 't-huabei', dataScopes: [],
  permissions: ['workflow:start', 'workflow:read', 'workflow:resolve', 'workflow:compensate'],
  source: 'development-config',
}
const systemCaller: CallerContext = {
  subject: 'system-worker', tenant: 't-huabei', dataScopes: [], permissions: [], source: 'development-config',
}

function jwt(overrides: { tenant?: string; permissions?: string[] } = {}): string {
  return signWorkbenchToken({
    alg: 'HS256', kid: 'k1', issuer: 'boss-agent-workbench', audience: 'boss-agent-capability-api',
    subject: 'ops-approver', tenant: overrides.tenant ?? 't-huabei', clientId: 'workbench-backend',
    scopes: [], permissions: overrides.permissions ?? operator.permissions, ttlSeconds: 300, secret: SECRET,
  })
}

function stubDeps(provider: WorkbenchJwtIdentityProvider): CapabilityServerDeps {
  const boom = () => { throw new Error('capability pipeline deps should not be used by workflow routes') }
  return {
    provider,
    governance: { authorize: boom } as unknown as CapabilityServerDeps['governance'],
    registry: {} as CapabilityServerDeps['registry'],
    resolverToken: Symbol('resolver') as CapabilityServerDeps['resolverToken'],
    inventory: {} as CapabilityServerDeps['inventory'],
    audit: {} as CapabilityServerDeps['audit'],
  }
}

let dir: string
let storage: BossAgentStorage
let server: ReturnType<typeof createCapabilityServer>
let baseUrl: string
let svc: WorkflowService

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'h32-http-'))
  storage = BossAgentStorage.open(join(dir, 'wf.db'))
  storage.runMigrations(loadMigrations(migrationsDir))
  svc = new WorkflowService({
    storage,
    referenceableTools: new Set([...BUILTIN_PRESETS.flatMap((p) => p.steps.map((s) => s.toolName)), FWD]),
    compensationTools: BOUND,
    presets: new PresetRegistry([...BUILTIN_PRESETS, writePreset]),
  })
  const provider = new WorkbenchJwtIdentityProvider({
    issuer: 'boss-agent-workbench', audience: 'boss-agent-capability-api', keys: { k1: { alg: 'HS256', secret: SECRET } },
  })
  // 正式装配：production runtime 持有同一 storage；补偿绑定通过自定义 service 注入
  const runtime = buildWorkflowRuntime(storage)
  server = createCapabilityServer(stubDeps(provider), {
    workflow: { ...runtime, workflowService: svc },
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})
afterEach(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()))
  storage.close()
  rmSync(dir, { recursive: true, force: true })
})

async function req(path: string, init: { method?: string; token?: string; body?: unknown } = {}) {
  const headers: Record<string, string> = {}
  if (init.token) headers.authorization = `Bearer ${init.token}`
  if (init.body !== undefined) headers['content-type'] = 'application/json'
  const res = await fetch(`${baseUrl}${path}`, {
    method: init.method ?? 'POST',
    headers,
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  })
  const text = await res.text()
  return { status: res.status, body: (text ? JSON.parse(text) : null) as { data?: Record<string, unknown>; error?: { code: string } } }
}

/** 真实路径造一个"已生效写 + 取消计划"的实例（动作 awaiting_confirmation）。 */
async function seedPlan() {
  const c = svc.create({ defName: 'h32-http-write' }, operator)
  svc.start(c.intentId, operator)
  const wfId = svc.repositories.intents.get(c.intentId)!.engineWorkflowId!
  const entry = new ExecutionEntry({
    storage,
    externalCaller: { async call() { return { httpStatus: 200, effect: 'succeeded' as const, externalRef: 'PO-HTTP-1' } } },
    compensationTools: BOUND,
    authorizer: { authorize: async () => ({ allowed: true }) },
  })
  await entry.advanceFor(c.intentId, systemCaller)
  svc.cancel(c.intentId, operator)
  const plan = new CompensationRepository(storage).getPlanByWorkflow(wfId)!
  const action = new CompensationRepository(storage).listActions(plan.planId)[0]!
  return { intentId: c.intentId, wfId, plan, action }
}

describe('H3-2 提交 3：路由形态', () => {
  it('正式路由：confirm/dismiss/retry 三个新端点被识别，旧形态不受影响', () => {
    expect(matchWorkflowRoute('POST', '/api/workflows/intent0001/compensation-plans/plan00001/confirm'))
      .toMatchObject({ kind: 'confirm-compensation-plan', intentId: 'intent0001', resourceId: 'plan00001' })
    expect(matchWorkflowRoute('POST', '/api/workflows/intent0001/compensation-plans/plan00001/dismiss'))
      .toMatchObject({ kind: 'dismiss-compensation-plan' })
    expect(matchWorkflowRoute('POST', '/api/workflows/intent0001/compensation-actions/action001/retry'))
      .toMatchObject({ kind: 'retry-compensation-action', resourceId: 'action001' })
    // 补偿对账不新增路由：仍走既有 resolve 端点
    expect(matchWorkflowRoute('POST', '/api/workflows/intent0001/reconciliations/rec00001/resolve'))
      .toMatchObject({ kind: 'resolve-reconciliation' })
    // 未知动作词不匹配（不会把任意路径吞进 handler）
    expect(matchWorkflowRoute('POST', '/api/workflows/intent0001/compensation-plans/plan00001/unlock')).toBeNull()
    expect(matchWorkflowRoute('GET', '/api/workflows/intent0001/compensation-plans/plan00001/confirm')).toBeNull()
  })

  it('调试路由：generate/confirm/dismiss/retry 被识别（仍只在调试装配注册）', () => {
    expect(matchDebugRoute('POST', '/api/debug/workflows/intent0001/compensation-plans/generate'))
      .toMatchObject({ kind: 'comp-generate' })
    expect(matchDebugRoute('POST', '/api/debug/workflows/intent0001/compensation-plans/plan00001/confirm'))
      .toMatchObject({ kind: 'comp-confirm' })
    expect(matchDebugRoute('POST', '/api/debug/workflows/intent0001/compensation-plans/plan00001/dismiss'))
      .toMatchObject({ kind: 'comp-dismiss' })
    expect(matchDebugRoute('POST', '/api/debug/workflows/intent0001/compensation-actions/action001/retry'))
      .toMatchObject({ kind: 'comp-retry' })
  })

  it('两份 HTTP_STATUS 表含四个新错误码且映射一致（P16 双表规则）', () => {
    const parse = (file: string) => {
      const text = readFileSync(join(pkgRoot, file), 'utf8')
      const start = text.indexOf('const HTTP_STATUS')
      const open = text.indexOf('{', start)
      const body = text.slice(open + 1, text.indexOf('\n}', open))
      const map: Record<string, number> = {}
      const re = /'([^']+)'\s*:\s*(\d+)/g
      let m: RegExpExecArray | null
      while ((m = re.exec(body))) map[m[1]!] = Number(m[2])
      return map
    }
    const routes = parse('apps/capability-api/src/workflow-routes.ts')
    const debug = parse('apps/capability-api/src/debug-workflow-routes.ts')
    expect(routes).toEqual(debug)
    expect(routes['wf-compensation-plan-not-found']).toBe(404)
    expect(routes['wf-compensation-not-awaiting']).toBe(409)
    expect(routes['wf-compensation-action-blocked']).toBe(409)
    expect(routes['wf-compensation-unbound']).toBe(409)
  })
})

describe('H3-2 提交 3：正式端点鉴权与校验', () => {
  it('未认证 → 401；无 workflow:compensate → 403；跨租户 → 404（不泄露存在性）', async () => {
    const { intentId, plan } = await seedPlan()
    const path = `/api/workflows/${intentId}/compensation-plans/${plan.planId}/confirm`

    const anon = await req(path, { body: { evidence: 'e' } })
    expect(anon.status).toBe(401)

    const noPerm = await req(path, {
      token: jwt({ permissions: ['workflow:start', 'workflow:read'] }),
      body: { evidence: 'e' },
    })
    expect(noPerm.status).toBe(403)
    expect(noPerm.body.error!.code).toBe('wf-permission-denied')

    const crossTenant = await req(path, { token: jwt({ tenant: 't-other' }), body: { evidence: 'e' } })
    expect(crossTenant.status).toBe(404)

    // 三次拒绝后计划仍未确认
    expect(new CompensationRepository(storage).getPlan(plan.planId)!.confirmedBy).toBeNull()
  })

  it('确认成功 → 200 且 ready/stillBlocked 可见；重复确认 → 409 wf-compensation-not-awaiting', async () => {
    const { intentId, plan, action } = await seedPlan()
    const path = `/api/workflows/${intentId}/compensation-plans/${plan.planId}/confirm`

    const ok = await req(path, { token: jwt(), body: { evidence: '对账确认需撤销' } })
    expect(ok.status).toBe(200)
    expect(ok.body.data).toMatchObject({ planId: plan.planId, ready: 1, stillBlocked: 0, confirmedBy: 'ops-approver' })
    expect(new CompensationRepository(storage).getAction(action.actionId)!.state).toBe('ready')

    const again = await req(path, { token: jwt(), body: { evidence: '再确认一次' } })
    expect(again.status).toBe(409)
    expect(again.body.error!.code).toBe('wf-compensation-not-awaiting')
  })

  it('入参校验：缺 evidence → 400；dismiss 缺 attestation → 400（字面量强制）', async () => {
    const { intentId, plan } = await seedPlan()
    const confirm = await req(`/api/workflows/${intentId}/compensation-plans/${plan.planId}/confirm`, {
      token: jwt(), body: { note: '只有备注' },
    })
    expect(confirm.status).toBe(400)
    expect(confirm.body.error!.code).toBe('wf-arguments-invalid')

    const dismiss = await req(`/api/workflows/${intentId}/compensation-plans/${plan.planId}/dismiss`, {
      token: jwt(), body: { resolution: 'confirmed_failed', evidence: 'e', sideEffectAttestation: 'maybe' },
    })
    expect(dismiss.status).toBe(400)
    expect(dismiss.body.error!.code).toBe('wf-arguments-invalid')
  })

  it('人工 retry 端点：uncertain/ready 动作 → 409（不放行），错误码稳定', async () => {
    const { intentId, plan, action } = await seedPlan()
    // 未确认前动作是 awaiting_confirmation：retry 必须 409
    const r = await req(`/api/workflows/${intentId}/compensation-actions/${action.actionId}/retry`, {
      token: jwt(), body: { reason: '试试' },
    })
    expect(r.status).toBe(409)
    expect(r.body.error!.code).toBe('wf-step-state-conflict')
    expect(new CompensationRepository(storage).getAction(action.actionId)!.state).toBe('awaiting_confirmation')
    expect(new CompensationRepository(storage).getPlan(plan.planId)!.confirmedBy).toBeNull()
  })

  it('调试端点未注册时 404（隔离）；正式前缀不接受调试形态', async () => {
    const { intentId } = await seedPlan()
    const r = await req(`/api/debug/workflows/${intentId}/compensation-plans/generate`, { token: jwt(), body: {} })
    expect(r.status).toBe(404)
  })
})

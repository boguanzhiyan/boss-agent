import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import type { AddressInfo, Server } from 'node:http'
import { signWorkbenchToken } from '@boss-agent/authn-sign-token'
import { BossAgentStorage } from '@boss-agent/storage'
import { loadMigrations } from '@boss-agent/storage/migrations'
import { createCapabilityServer } from '@boss-agent/capability-api/lib/server.js'
import { WorkbenchJwtIdentityProvider } from '@boss-agent/authn'
import { buildWorkflowRuntime, WORKFLOW_COMPUTES } from '@boss-agent/capability-api/lib/workflow-runtime.js'
import { buildDebugWorkflowRuntime } from '@boss-agent/capability-api/lib/debug-workflow-runtime.js'
import { ErpInventoryConnector } from '@boss-agent/domain-supply-chain'
import { HttpClient } from '@boss-agent/connector-http'
import type { CapabilityServerDeps } from '@boss-agent/capability-api/lib/pipeline.js'

const SECRET = 'dev-workbench-jwt-secret-0123456789abcdef'
const migrationsDir = fileURLToPath(new URL('../../storage/migrations/', import.meta.url))
const dirs: string[] = []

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

async function start(debug: boolean) {
  const dir = mkdtempSync(join(tmpdir(), 'wf-stagec-'))
  dirs.push(dir)
  const storage = BossAgentStorage.open(join(dir, 'wf.db'))
  storage.runMigrations(loadMigrations(migrationsDir))
  const provider = new WorkbenchJwtIdentityProvider({
    issuer: 'boss-agent-workbench',
    audience: 'boss-agent-capability-api',
    keys: { k1: { alg: 'HS256', secret: SECRET } },
  })
  const workflow = buildWorkflowRuntime(storage)
  const debugWorkflow = debug
    ? buildDebugWorkflowRuntime(
        storage,
        workflow.workflowService,
        workflow.workflowService.repositories.reconciler,
        {
          issuer: 'boss-agent-workbench',
          audience: 'boss-agent-capability-api',
          secret: SECRET,
          kid: 'k1',
        },
        {
          // stage C 仅走 mock.read-* 桩；业务工具不被调用，连接器指向无效地址即可
          erp: new ErpInventoryConnector(
            new HttpClient({ connector: 'inventory-erp', baseUrl: 'http://127.0.0.1:1', apiKey: 'x' }),
          ),
          stub: { async call(input) { return { httpStatus: 200, effect: 'succeeded' as const, externalRef: `debug:${input.callId.slice(-6)}` } } },
          lookup: null,
        },
      )
    : null
  const server = createCapabilityServer(stubDeps(provider), {
    workflow,
    debugWorkflow: debugWorkflow ?? undefined,
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  return {
    baseUrl,
    close: async () => {
      await new Promise<void>((r) => server.close(() => r()))
      storage.close()
    },
  }
}

async function post(baseUrl: string, path: string, token: string | null, body: unknown = {}) {
  const headers: Record<string, string> = { 'content-type': 'application/json' }
  if (token) headers.authorization = `Bearer ${token}`
  const res = await fetch(`${baseUrl}${path}`, { method: 'POST', headers, body: JSON.stringify(body) })
  return { status: res.status, body: (await res.json()) as any }
}

async function get(baseUrl: string, path: string, token?: string) {
  const headers: Record<string, string> = {}
  if (token) headers.authorization = `Bearer ${token}`
  const res = await fetch(`${baseUrl}${path}`, { headers })
  const text = await res.text()
  return { status: res.status, text, contentType: res.headers.get('content-type') ?? '' }
}

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true })
})

describe('阶段 C：浏览器工作台与开发令牌', () => {
  it('工作台页面仅调试装配提供：开启 200 HTML，关闭 404', async () => {
    const on = await start(true)
    try {
      const page = await get(on.baseUrl, '/workbench')
      expect(page.status).toBe(200)
      expect(page.contentType).toContain('text/html')
      expect(page.text).toContain('Boss Agent 工作流工作台')
      expect(page.text).toContain('/api/debug/workflows')
    } finally {
      await on.close()
    }
    const off = await start(false)
    try {
      const page = await get(off.baseUrl, '/workbench')
      expect(page.status).toBe(404)
      expect(page.contentType).toContain('application/json')
    } finally {
      await off.close()
    }
  })

  it('dev-token：调试装配签发的令牌可直接通过正式 API 认证（端到端往返）', async () => {
    const app = await start(true)
    try {
      const minted = await post(app.baseUrl, '/api/debug/dev-token', null, {
        subject: 'alice',
        tenant: 't-stagec',
      })
      expect(minted.status).toBe(200)
      const token: string = minted.body.data.token
      // 用该令牌调正式 API
      const created = await post(app.baseUrl, '/api/workflows', token, { defName: 'linear-readonly' })
      expect(created.status).toBe(201)
      expect(created.body.data.intentId).toBeTruthy()
      const listed = await get(app.baseUrl, '/api/workflows', token)
      expect(listed.status).toBe(200)
      const data = JSON.parse(listed.text).data as Array<{ intentId: string }>
      expect(data.map((x) => x.intentId)).toContain(created.body.data.intentId)
      // 租户隔离：另一租户看不到（带 read 权限，确保 403 不会掩盖为"权限不足"）
      const other = signWorkbenchToken({
        alg: 'HS256', kid: 'k1', issuer: 'boss-agent-workbench', audience: 'boss-agent-capability-api',
        subject: 'bob', tenant: 'other-tenant', clientId: 'c', scopes: [],
        permissions: ['workflow:read'], ttlSeconds: 300, secret: SECRET,
      })
      const otherList = JSON.parse((await get(app.baseUrl, '/api/workflows', other)).text).data as unknown[]
      expect(otherList).toHaveLength(0)
    } finally {
      await app.close()
    }
  })

  it('dev-token：未开调试装配时 404（生产不暴露无认证签发面）', async () => {
    const app = await start(false)
    try {
      const r = await post(app.baseUrl, '/api/debug/dev-token', null, { subject: 'x', tenant: 'y' })
      expect(r.status).toBe(404)
      // 即使自行伪造开发密钥的令牌，调试 tick 仍 404（路由未注册）
      const forged = signWorkbenchToken({
        alg: 'HS256', kid: 'k1', issuer: 'boss-agent-workbench', audience: 'boss-agent-capability-api',
        subject: 'x', tenant: 'y', clientId: 'c', ttlSeconds: 300, secret: SECRET,
      })
      const tick = await post(app.baseUrl, '/api/debug/recovery/run', forged)
      expect(tick.status).toBe(404)
    } finally {
      await app.close()
    }
  })

  it('工作台演示闭环：dev-token→create→start→调试 tick→get→cancel 全部经真实 HTTP', async () => {
    const app = await start(true)
    try {
      const token = (await post(app.baseUrl, '/api/debug/dev-token', null, { subject: 'demo', tenant: 't-demo' })).body.data.token
      const created = await post(app.baseUrl, '/api/workflows', token, { defName: 'linear-readonly' })
      const id = created.body.data.intentId
      expect((await post(app.baseUrl, `/api/workflows/${id}/start`, token)).status).toBe(200)
      const t1 = await post(app.baseUrl, `/api/debug/workflows/${id}/tick`, token)
      const t2 = await post(app.baseUrl, `/api/debug/workflows/${id}/tick`, token)
      expect([t1.body.data.engineStatus, t2.body.data.engineStatus]).toContain('succeeded')
      const detail = await get(app.baseUrl, `/api/workflows/${id}`, token)
      expect(detail.status).toBe(200)
      expect(detail.text).toContain('"completed"')
      // 终态工作流取消（幂等返回当前态）
      const cancel = await post(app.baseUrl, `/api/workflows/${id}/cancel`, token)
      expect(cancel.status).toBe(200)
    } finally {
      await app.close()
    }
  })

  it('流程定义只读端点：返回节点/依赖/条件/最终产出，且随调试装配一起消失', async () => {
    const app = await start(true)
    try {
      const defs = await get(app.baseUrl, '/api/debug/definitions')
      expect(defs.status).toBe(200)
      const parsed = JSON.parse(defs.text) as { data: Array<{ defName: string; outputStepSeq: number | null; steps: Array<any> }> }
      const replenish = parsed.data.find((d) => d.defName === 'inventory-replenishment-advice')!
      expect(replenish.outputStepSeq).toBe(5)
      // 节点拓扑与预设同源：依赖、条件守卫、compute 类型都要能看到
      expect(replenish.steps.map((s) => s.seq)).toEqual([1, 2, 3, 4, 5])
      expect(replenish.steps[1]).toMatchObject({ seq: 2, dependsOnSeq: [1], stepType: 'domain-tool' })
      expect(replenish.steps[1].conditionExpr).toBe('steps.1.output.available < input.safetyStock')
      expect(replenish.steps[2].stepType).toBe('compute')
      expect(replenish.steps[2].dependsOnSeq).toEqual([1, 2])
      // 每个节点都带业务含义说明（工作台要讲清"这一步在业务上做什么"）
      expect(typeof replenish.description).toBe('string')
      expect(replenish.description.length).toBeGreaterThan(0)
      for (const s of replenish.steps) {
        expect(typeof s.description, `seq ${s.seq} 缺少业务说明`).toBe('string')
        expect(s.description.length).toBeGreaterThan(0)
      }
      // stock-query 是单节点、透传入参、无最终产出步骤
      const stock = parsed.data.find((d) => d.defName === 'stock-query')!
      expect(stock.steps).toHaveLength(1)
      expect(stock.steps[0].passInput).toBe(true)
      expect(stock.outputStepSeq).toBeNull()
    } finally {
      await app.close()
    }

    const off = await start(false)
    try {
      expect((await get(off.baseUrl, '/api/debug/definitions')).status).toBe(404)
    } finally {
      await off.close()
    }
  })

  it('工作台开发令牌默认带工作流生命周期权限（避免权限门自锁 403）', async () => {
    const on = await start(true)
    try {
      const page = await get(on.baseUrl, '/workbench')
      expect(page.status).toBe(200)
      // 工作台令牌权限列表显式联动（syncPermissions）：缺 workflow:start/read 会被
      // 生命周期权限门拒绝（stage-A/08 缺口 1），页面所有 create/start 按钮将自锁在 403。
      expect(page.text).toContain('workflow:start')
      expect(page.text).toContain('workflow:read')
      expect(page.text).toContain('LIFECYCLE_PERMS')
    } finally {
      await on.close()
    }
  })

  it('工作台页面提供节点拓扑容器与定义加载入口（避免与后端预设漂移）', async () => {
    const app = await start(true)
    try {
      const page = await get(app.baseUrl, '/workbench')
      expect(page.status).toBe(200)
      expect(page.text).toContain('id="topology"')
      expect(page.text).toContain('/api/debug/definitions')
      expect(page.text).toContain('function renderTopology')
      // 自动刷新不得回写流程下拉框（否则用户切换定义会在 1.5s 内被拽回原值）：
      // loadDetail 只有显式选择时才同步定义，定时器调用不带参数。
      expect(page.text).toContain('loadDetail(syncDef = false)')
      expect(page.text).toContain('if (selected) loadDetail().catch')
    } finally {
      await app.close()
    }
  })
})

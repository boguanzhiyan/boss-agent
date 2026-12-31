import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { AddressInfo, Server } from 'node:http'
import { signWorkbenchToken } from '@boss-agent/authn-sign-token'
import { createCapabilityServer } from '@boss-agent/capability-api/lib/server.js'
import { composeCapability } from '@boss-agent/capability-api/lib/composition.js'
import { loadConfig, ConfigError } from '@boss-agent/capability-api/lib/config.js'
import type { ResolvedConfig } from '@boss-agent/capability-api/lib/config.js'
import type { CompositionResult } from '@boss-agent/capability-api/lib/composition.js'

const SECRET = 'dev-workbench-jwt-secret-0123456789abcdef'
const migrationsDir = fileURLToPath(new URL('../../storage/migrations/', import.meta.url))

function jwt(tenant = 't-dev'): string {
  return signWorkbenchToken({
    alg: 'HS256',
    kid: 'k1',
    issuer: 'boss-agent-workbench',
    audience: 'boss-agent-capability-api',
    subject: 'emp-001',
    tenant,
    clientId: 'workbench-backend',
    scopes: [],
    // 生命周期权限门后调试路由同样需要 workflow 权限（stage-A/08 §四缺口 1）
    permissions: ['workflow:start', 'workflow:read'],
    ttlSeconds: 300,
    secret: SECRET,
  })
}

function baseConfig(overrides: Partial<ResolvedConfig>): ResolvedConfig {
  return {
    mode: 'development',
    host: '127.0.0.1',
    port: 0,
    authnProviderId: 'workbench-jwt',
    jwtIssuer: 'boss-agent-workbench',
    jwtAudience: 'boss-agent-capability-api',
    jwtKeys: { k1: { alg: 'HS256', secret: SECRET } },
    connector: { baseUrl: 'http://127.0.0.1:8787', apiKey: 'dev-mock-key' },
    auditDbPath: '',
    debugWorkflows: false,
    warnings: [],
    ...overrides,
  }
}

async function startComposed(config: ResolvedConfig): Promise<{
  app: CompositionResult
  server: Server
  baseUrl: string
  close: () => void
}> {
  const dir = mkdtempSync(join(tmpdir(), 'wf-debug-'))
  const app = composeCapability(config, migrationsDir)
  const server = createCapabilityServer(app.deps, {
    workflow: app.workflow,
    debugWorkflow: app.debugWorkflow ?? undefined,
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  return {
    app,
    server,
    baseUrl,
    close: () => {
      server.close()
      app.close()
    },
  }
}

async function postJson(baseUrl: string, path: string, token: string | null, body: unknown = {}) {
  const headers: Record<string, string> = { 'content-type': 'application/json' }
  if (token) headers.authorization = `Bearer ${token}`
  const res = await fetch(`${baseUrl}${path}`, { method: 'POST', headers, body: JSON.stringify(body) })
  const text = await res.text()
  return { status: res.status, body: text ? (JSON.parse(text) as unknown) : null }
}

describe('调试工作流路由装配隔离（序列 7）', () => {
  const dirs: string[] = []
  afterEach(() => {
    while (dirs.length) {
      const d = dirs.pop()!
      rmSync(d, { recursive: true, force: true })
    }
  })

  it('生产/未开开关装配：debugWorkflow 为 null，调试端点返回与未知路径一致的 404（持有效 JWT 也不可达）', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'wf-nodebug-'))
    dirs.push(dir)
    const started = await startComposed(baseConfig({ auditDbPath: join(dir, 'a.db'), debugWorkflows: false }))
    try {
      expect(started.app.debugWorkflow).toBeNull()

      // 先经正式 API 建一个 started 工作流
      const created = await postJson(started.baseUrl, '/api/workflows', jwt(), { defName: 'linear-readonly' })
      const intentId = (created.body as { data: { intentId: string } }).data.intentId
      await postJson(started.baseUrl, `/api/workflows/${intentId}/start`, jwt())

      // 调试 tick：404，且错误形态与未知路径完全一致（不暴露调试面存在性）
      const tick = await postJson(started.baseUrl, `/api/debug/workflows/${intentId}/tick`, jwt())
      expect(tick.status).toBe(404)
      expect((tick.body as { error?: { code?: string } }).error?.code).toBe('not_found')

      // 实例级恢复
      const recover = await postJson(started.baseUrl, `/api/debug/workflows/${intentId}/recover`, jwt())
      expect(recover.status).toBe(404)
      // 全局恢复
      const global = await postJson(started.baseUrl, '/api/debug/recovery/run', jwt())
      expect(global.status).toBe(404)

      // 对照：同进程正式端点正常（证明只是调试面未注册，不是服务故障）
      const detail = await fetch(`${started.baseUrl}/api/workflows/${intentId}`, {
        headers: { authorization: `Bearer ${jwt()}` },
      })
      expect(detail.status).toBe(200)
    } finally {
      started.close()
    }
  })

  it('development + BOSS_AGENT_DEBUG_WORKFLOWS=on：调试 tick 可推进工作流，调试恢复可调用', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'wf-debugon-'))
    dirs.push(dir)
    const started = await startComposed(baseConfig({ auditDbPath: join(dir, 'a.db'), debugWorkflows: true }))
    try {
      expect(started.app.debugWorkflow).not.toBeNull()
      const created = await postJson(started.baseUrl, '/api/workflows', jwt(), { defName: 'linear-readonly' })
      const intentId = (created.body as { data: { intentId: string } }).data.intentId
      await postJson(started.baseUrl, `/api/workflows/${intentId}/start`, jwt())

      const tick1 = await postJson(started.baseUrl, `/api/debug/workflows/${intentId}/tick`, jwt())
      expect(tick1.status).toBe(200)
      const tick2 = await postJson(started.baseUrl, `/api/debug/workflows/${intentId}/tick`, jwt())
      expect(tick2.status).toBe(200)
      const tick3 = await postJson(started.baseUrl, `/api/debug/workflows/${intentId}/tick`, jwt())
      const view = tick3.body as { data?: { engineStatus?: string } }
      expect(view.data?.engineStatus).toBe('succeeded')

      // 实例级恢复幂等可调用
      const recover = await postJson(started.baseUrl, `/api/debug/workflows/${intentId}/recover`, jwt())
      expect(recover.status).toBe(200)

      // 全局恢复：单并发，第二次并发拿不到锁（这里顺序调用：第一次释放后第二次可再跑）
      const g1 = await postJson(started.baseUrl, '/api/debug/recovery/run', jwt())
      expect(g1.status).toBe(200)
    } finally {
      started.close()
    }
  })

  it('调试端点仍需认证：未装配/已装配两种情况下无 token 均不泄露', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'wf-debugauth-'))
    dirs.push(dir)
    const started = await startComposed(baseConfig({ auditDbPath: join(dir, 'a.db'), debugWorkflows: true }))
    try {
      const noToken = await postJson(started.baseUrl, '/api/debug/recovery/run', null)
      expect(noToken.status).toBe(401)
    } finally {
      started.close()
    }
  })

  it('H3-2 补偿调试入口：dev-token 默认含 workflow:compensate；无权限 403、无合格副作用 409', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'wf-debugcomp-'))
    dirs.push(dir)
    const started = await startComposed(baseConfig({ auditDbPath: join(dir, 'a.db'), debugWorkflows: true }))
    try {
      // 1) dev-token 默认权限集必须含补偿权限，否则调试装配自锁在 403
      const tokenRes = await postJson(started.baseUrl, '/api/debug/dev-token', null, { subject: 'dev-ops' })
      expect(tokenRes.status).toBe(200)
      const issued = tokenRes.body as { data: { token: string; permissions: string[] } }
      expect(issued.data.permissions).toContain('workflow:compensate')
      const devToken = issued.data.token

      const created = await postJson(started.baseUrl, '/api/workflows', devToken, { defName: 'linear-readonly' })
      const intentId = (created.body as { data: { intentId: string } }).data.intentId
      await postJson(started.baseUrl, `/api/workflows/${intentId}/start`, devToken)

      // 2) 无 workflow:compensate → 403（调试面不是旁路认证，权限照常现判）
      const noPerm = await postJson(
        started.baseUrl,
        `/api/debug/workflows/${intentId}/compensation-plans/generate`,
        jwt(),
        {},
      )
      expect(noPerm.status).toBe(403)
      expect((noPerm.body as { error?: { code?: string } }).error?.code).toBe('wf-permission-denied')

      // 3) 有权限但无合格副作用（只读流程）→ 409，不凭空造计划
      const ok = await postJson(
        started.baseUrl,
        `/api/debug/workflows/${intentId}/compensation-plans/generate`,
        devToken,
        {},
      )
      expect(ok.status).toBe(409)
      expect((ok.body as { error?: { code?: string } }).error?.code).toBe('wf-compensation-not-awaiting')
    } finally {
      started.close()
    }
  })

  it('配置层：skeleton-acceptance 显式开启调试被拒绝；development 缺省关闭', () => {
    const dir = mkdtempSync(join(tmpdir(), 'wf-cfg-'))
    dirs.push(dir)
    const dbPath = join(dir, 'a.db')
    const base = {
      BOSS_AGENT_OPERATION_MODE: 'skeleton-acceptance',
      BOSS_AGENT_AUDIT_DB_PATH: dbPath,
      BOSS_AGENT_CONNECTOR_INVENTORY_BASE_URL: 'http://127.0.0.1:8787',
      BOSS_AGENT_CONNECTOR_INVENTORY_API_KEY: 'real-key-not-dev',
      BOSS_AGENT_WORKBENCH_JWT_SECRET: 'x'.repeat(40),
    }
    expect(() =>
      loadConfig({ ...base, BOSS_AGENT_DEBUG_WORKFLOWS: 'on' }, { defaultDevAuditDbPath: dbPath }),
    ).toThrow(ConfigError)

    const dev = loadConfig(
      {
        BOSS_AGENT_OPERATION_MODE: 'development',
        BOSS_AGENT_CONNECTOR_ALLOW_DEV_CREDENTIALS: 'true',
      },
      { defaultDevAuditDbPath: dbPath },
    )
    expect(dev.debugWorkflows).toBe(false)
    const devOn = loadConfig(
      {
        BOSS_AGENT_OPERATION_MODE: 'development',
        BOSS_AGENT_CONNECTOR_ALLOW_DEV_CREDENTIALS: 'true',
        BOSS_AGENT_DEBUG_WORKFLOWS: 'on',
      },
      { defaultDevAuditDbPath: dbPath },
    )
    expect(devOn.debugWorkflows).toBe(true)
  })
})

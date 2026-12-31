import { afterEach, describe, expect, it, vi } from 'vitest'
import { OWNER_CONFIRMATION_ACTION } from '@boss-agent/contracts'
import { OwnerNativeToolService } from '@boss-agent/owner-web'
// applyHostRuntime 是插件包（@boss-agent/owner-ui）导出，宿主运行时行为测试同锚定该包。
import { applyHostRuntime } from '@boss-agent/owner-ui'

/**
 * REQ-PLG-016 用户级工具/Slot 加载过滤：投影桥的插件可见性真相源。
 *
 * 边界：投影由会话行派生身份（nativeRuntimeProjection 内部），本文件聚焦
 * 插件清单派生层——只读白名单、fail-closed、跨用户不泄露、字段最小化。
 * 会话身份链路（session → tenant/user）由 session-adapter 既有测试锁定。
 */

class FakeInstances {
  constructor(private readonly rows: Array<{
    tenantId: string
    userId: string
    instanceId: string
    packageName: string
    version: string
    enabled: boolean
    status: string
  }>) {}

  list(principal: { tenantId: string; userId: string }): Array<{
    instanceId: string
    packageName: string
    version: string
    enabled: boolean
    status: string
  }> {
    return this.rows
      .filter(row => row.tenantId === principal.tenantId && row.userId === principal.userId)
      .map(row => ({
        instanceId: row.instanceId,
        packageName: row.packageName,
        version: row.version,
        enabled: row.enabled,
        status: row.status,
      }))
  }
}

function serviceWith(instances: unknown): OwnerNativeToolService {
  // 会话身份链路本文件不测：直接以最小组件构造，projection 走 mapped=false 短路。
  return new OwnerNativeToolService(
    { nativeRuntimeProjection: () => undefined } as never,
    {} as never,
    {} as never,
    {} as never,
    undefined,
    instances as never,
  )
}

// TEST-PLG-034：投影只带当前用户启用实例；停用/removed/其他用户实例一律不出现（REQ-PLG-016）。
describe('projection plugin load filter', () => {
  it('TEST-PLG-034: derives enabled plugins for the session owner only', () => {
    const service = serviceWith(new FakeInstances([
      { tenantId: 't1', userId: 'u1', instanceId: 'inst-a', packageName: 'orders-plugin', version: '1.0.0', enabled: true, status: 'enabled' },
      { tenantId: 't1', userId: 'u1', instanceId: 'inst-b', packageName: 'report-plugin', version: '2.0.0', enabled: false, status: 'disabled' },
      { tenantId: 't1', userId: 'u1', instanceId: 'inst-c', packageName: 'old-plugin', version: '0.9.0', enabled: true, status: 'removed' },
      { tenantId: 't1', userId: 'u2', instanceId: 'inst-d', packageName: 'private-plugin', version: '1.1.0', enabled: true, status: 'enabled' },
      { tenantId: 't2', userId: 'u1', instanceId: 'inst-e', packageName: 'cross-tenant-plugin', version: '3.0.0', enabled: true, status: 'enabled' },
    ]))
    const visible = service['visiblePlugins' as never] as (p: unknown) => Array<Record<string, string>>
    const result = visible.call(service, { tenantId: 't1', userId: 'u1', role: 'admin' })
    expect(result).toEqual([
      { instanceId: 'inst-a', packageName: 'orders-plugin', version: '1.0.0' },
    ])
  })

  // TEST-PLG-035：真相源缺失或抛错一律空清单（fail-closed），不抛异常不让模型看到部分清单。
  it('TEST-PLG-035: fails closed to an empty plugin list when the source is missing or throwing', () => {
    const withoutSource = serviceWith(undefined)
    const visibleNone = withoutSource['visiblePlugins' as never] as (p: unknown) => unknown[]
    expect(visibleNone.call(withoutSource, { tenantId: 't', userId: 'u', role: 'admin' })).toEqual([])
    const throwing = serviceWith({ list: () => { throw new Error('store-unavailable') } })
    const visibleThrow = throwing['visiblePlugins' as never] as (p: unknown) => unknown[]
    expect(visibleThrow.call(throwing, { tenantId: 't', userId: 'u', role: 'admin' })).toEqual([])
  })

  // TEST-PLG-036：投影响应携带 plugins 字段且不含凭证/配置引用；未映射会话不带 plugins。
  it('TEST-PLG-036: projection carries sanitized plugin facts and omits them for unmapped sessions', () => {
    const service = serviceWith(new FakeInstances([
      { tenantId: 't1', userId: 'u1', instanceId: 'inst-a', packageName: 'orders-plugin', version: '1.0.0', enabled: true, status: 'enabled' },
    ]))
    // 未映射会话：mapped=false 短路，无 plugins 字段（模型看到的是"无投影"而非空插件清单）。
    const unmapped = service.projection('session-x')
    expect(unmapped).toEqual({ mapped: false })
    expect('plugins' in unmapped).toBe(false)
    // 映射形态由 FakeHarnessRuntime 全链测试覆盖；此处锁定派生函数的字段最小化。
    const visible = service['visiblePlugins' as never] as (p: unknown) => Array<Record<string, unknown>>
    const mapped = visible.call(service, { tenantId: 't1', userId: 'u1', role: 'admin' })
    for (const entry of mapped) {
      expect(Object.keys(entry).sort()).toEqual(['instanceId', 'packageName', 'version'])
      expect(entry).not.toHaveProperty('configRef')
      expect(entry).not.toHaveProperty('credentialRef')
    }
  })
})

// TEST-PLG-037：host-runtime 消费投影 plugins 字段——系统提示只声明服务端清单，
// 历史里的其他用户插件名被明确禁止；字段缺失/形状非法按空清单处理（fail-closed）。
describe('host-runtime projection plugin visibility', () => {
  const originalEnvironment = { ...process.env }

  afterEach(() => {
    process.env = { ...originalEnvironment }
    vi.unstubAllGlobals()
  })

  function harnessFixture(projectionValue: Record<string, unknown>) {
    process.env.BOSS_AGENT_OWNER_TOOL_BRIDGE_URL = 'http://127.0.0.1:8789'
    process.env.BOSS_AGENT_OWNER_TOOL_BRIDGE_TOKEN = 'synthetic-host-runtime-token-abcdefghijklmnopqrstuvwxyz-1234567890'
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      const value = url.endsWith('/projection')
        ? projectionValue
        : {}
      return new Response(JSON.stringify({ result: { ok: true, value } }), {
        status: 200, headers: { 'content-type': 'application/json' },
      })
    }))
    const listeners = new Map<string, (...args: any[]) => any>()
    const tools: Record<string, any> = {}
    const agent: any = {
      session: { id: 'native-plugin-session' },
      ctx: {
        tools: {
          register: (definition: any) => {
            tools[definition.name] = definition
            return () => { delete tools[definition.name] }
          },
          schemas: (scope: unknown) => scope === agent ? Object.keys(tools).map(toolName => ({ name: toolName })) : [],
        },
        get: (name: string) => name === 'skills' ? { registerProvider: () => () => {} } : name === 'systemPrompt' ? { section: () => () => {} } : name === 'tools' ? {
          schemas: (scope: unknown) => scope === agent ? Object.keys(tools).map(toolName => ({ name: toolName })) : [],
        } : undefined,
        on: (name: string, listener: (...args: any[]) => any) => { listeners.set(name, listener); return () => {} },
      },
    }
    applyHostRuntime({
      agents: { list: () => [agent] },
      on: (name: string, listener: (...args: any[]) => any) => { listeners.set(name, listener) },
      effect: () => {},
    } as never)
    return async (): Promise<string> => {
      const assembly = {
        tools: [] as unknown,
        sections: [{ name: 'boss-agent:employee-projection', text: 'stale' }] as Array<{ name: string; text: string }>,
      }
      await listeners.get('system-prompt/assemble')!(assembly, { agent }, async () => assembly)
      return assembly.sections.find(section => section.name === 'boss-agent:employee-projection')?.text ?? ''
    }
  }

  it('TEST-PLG-037: declares only server-derived enabled plugins and forbids history names', async () => {
    const readSection = harnessFixture({
      mapped: true, employeeDefinitionId: 'analyst', employeeDefinitionVersion: 2,
      runtimeGeneration: 'generation-1',
      snapshot: { persona: 'Analyst', skills: [], tools: [], scopes: [] },
      plugins: [
        { instanceId: 'inst-a', packageName: 'orders-plugin', version: '1.0.0' },
      ],
    })
    const text = await readSection()
    expect(text).toContain('Plugins visible to this Owner in this request are exactly: orders-plugin (inst-a)')
    expect(text).toContain('never describe, invoke, or promise capabilities for it')
  })

  it('TEST-PLG-038: missing or malformed plugin field fails closed to the empty declaration', async () => {
    // 字段缺失（旧桥/未装配真相源）。
    const readMissing = harnessFixture({
      mapped: true, employeeDefinitionId: 'analyst', employeeDefinitionVersion: 2,
      runtimeGeneration: 'generation-1',
      snapshot: { persona: 'Analyst', skills: [], tools: [], scopes: [] },
    })
    expect(await readMissing()).toContain('No plugins are enabled for this Owner')
    // 形状非法（半残条目）不炸、不进清单。
    const readMalformed = harnessFixture({
      mapped: true, employeeDefinitionId: 'analyst', employeeDefinitionVersion: 2,
      runtimeGeneration: 'generation-1',
      snapshot: { persona: 'Analyst', skills: [], tools: [], scopes: [] },
      plugins: [null, { packageName: 'no-instance-id' }, { instanceId: 'inst-ok', packageName: 'good-plugin', version: '1.0.0' }],
    })
    const text = await readMalformed()
    expect(text).toContain('good-plugin (inst-ok)')
    expect(text).not.toContain('no-instance-id')
  })
})

// TEST-PLG-039：真实全链——native 桥 + PluginInstanceService。用户 A 启用私有插件，
// 用户 B 的投影不带 A 的插件（REQ-PLG-016 验收第一条）。
describe('projection bridge full-chain plugin isolation', () => {
  it('TEST-PLG-039: projects only the session owner enabled plugin instances', async () => {
    const { mkdirSync, mkdtempSync, rmSync } = await import('node:fs')
    const { tmpdir } = await import('node:os')
    const { join } = await import('node:path')
    const { fileURLToPath } = await import('node:url')
    const { DatabaseSync } = await import('node:sqlite')
    const {
      OwnerConnectionService, OwnerOperationJournal,
      OwnerService, OwnerSessionAdapter, PluginInstanceService,
      ReadOnlyConnectionExecutor,
    } = await import('@boss-agent/owner-web')
    const { CredentialVault } = await import('@boss-agent/credential-vault')
    const { OwnerReadOnlyService } = await import('@boss-agent/capability-api/lib/owner-readonly.js')
    const { BossAgentStorage } = await import('@boss-agent/storage')
    const { loadMigrations } = await import('@boss-agent/storage/migrations')
    const { FakeHarnessRuntime } = await import('../helpers/fake-harness-runtime.js')
    const { FakeKms } = await import('../helpers/fake-kms.js')

    const directory = mkdtempSync(join(tmpdir(), 'boss-agent-plugin-load-filter-'))
    const migrationsDir = fileURLToPath(new URL('../../storage/migrations/', import.meta.url))
    const storage = BossAgentStorage.open(join(directory, 'owner.db'))
    storage.runMigrations(loadMigrations(migrationsDir))
    const owners = new OwnerService(storage)
    const first = owners.initializeOwner('tenant-a', 'owner-a')
    owners.changePassword('tenant-a', 'owner-a', first.initialPassword, 'password-owner-a-long')
    // 第二用户（同租户）按既有测试口径直接落 principals 行（plugin-confirmation.test.ts 先例）。
    storage.prepare(
      `INSERT INTO boss_agent_owner_principals
        (tenant_id,user_id,role,password_salt,password_hash,must_change,failed_attempts,locked_until,disabled,created_at,updated_at)
       VALUES ('tenant-a','owner-b','admin',X'00',X'00',0,0,NULL,0,'2026-12-01T00:00:00.000Z','2026-12-01T00:00:00.000Z')`,
    ).run()
    const principalA = { tenantId: 'tenant-a', userId: 'owner-a', role: 'admin' as const }
    const principalB = { tenantId: 'tenant-a', userId: 'owner-b', role: 'admin' as const }
    // TASK-07：dirname(runtime.home) 是工作区根，home 嵌套进独占临时目录，避免共享 OS 临时目录污染。
    const runtimeHome = join(directory, 'harness-home')
    mkdirSync(runtimeHome, { recursive: true, mode: 0o700 })
    const runtime = new FakeHarnessRuntime(runtimeHome, {
      runtimeGeneration: 'generation-1', authority: '127.0.0.1:3000',
      profileVersion: 'owner-v1', harnessCommit: '46a7f68',
    })
    const sessions = new OwnerSessionAdapter(storage, owners, runtime)
    const vault = CredentialVault.open(join(directory, 'credentials.db'), new FakeKms(), 'data-source')
    const journal = new OwnerOperationJournal(storage)
    const connections = new OwnerConnectionService(
      owners, vault,
      new ReadOnlyConnectionExecutor({ sqliteRoots: [directory] }),
      journal, { sqliteRoots: [directory] },
    )
    const analysis = new OwnerReadOnlyService(storage, owners, sessions, connections, journal)
    const instances = new PluginInstanceService(storage)
    instances.install(principalA, {
      instanceId: 'inst-0001-private-plugin-0000000001',
      packageName: 'private-plugin', version: '1.0.0', source: 'controlled-registry',
    })
    instances.setEnabled(principalA, 'inst-0001-private-plugin-0000000001', true)
    // 用户 B 同名插件保持停用——同名 bundle 在 profile 层共享，实例启停按用户隔离。
    instances.install(principalB, {
      instanceId: 'inst-0002-private-plugin-0000000002',
      packageName: 'private-plugin', version: '1.0.0', source: 'controlled-registry',
    })
    // 最小库面：各用户建自己的员工定义并发布（员工定义按用户私有）。
    const dbPath = join(directory, 'empty.db')
    new DatabaseSync(dbPath).close()
    const actor = { kind: 'human-owner', channel: 'owner-ui', sessionId: 'login-load-filter' } as const
    const provision = async (
      principal: typeof principalA,
      key: string,
      employeeId: string,
    ): Promise<number> => {
      await connections.createConnection(principal, {
        connectionId: 'empty', type: 'sqlite', config: { dbPath, sql: 'SELECT 1' },
        idempotencyKey: `create-empty-${key}`,
      })
      owners.createEmployee(principal, {
        employeeId, name: 'Analyst', skills: [], tools: [], scopes: [],
        idempotencyKey: `create-analyst-${key}`,
      })
      const challenge = owners.requestConfirmation(principal, actor, {
        action: OWNER_CONFIRMATION_ACTION.publishEmployee,
        resourceId: employeeId, resourceVersion: 1,
        params: { employeeId, version: 1, publish: true },
      })
      owners.approveConfirmation(principal, actor, challenge.confirmation.confirmationId, challenge.nonce)
      owners.publishEmployee(principal, {
        employeeId, resourceVersion: 1,
        actor, idempotencyKey: `publish-analyst-${key}`,
        confirmationId: challenge.confirmation.confirmationId, nonce: challenge.nonce,
      })
      await sessions.projectEmployee(principal, { employeeDefinitionId: employeeId, employeeDefinitionVersion: 1 })
      return owners.getEmployee(principal, employeeId, 1)
    }
    await provision(principalA, 'a', 'analyst-a')
    await provision(principalB, 'b', 'analyst-b')
    const nativeA = await sessions.createSession(principalA, { employeeDefinitionId: 'analyst-a', employeeDefinitionVersion: 1 })
    const nativeB = await sessions.createSession(principalB, { employeeDefinitionId: 'analyst-b', employeeDefinitionVersion: 1 })
    const nativeTools = new OwnerNativeToolService(sessions, analysis, owners, connections, undefined, instances)
    const projectionA = nativeTools.projection(nativeA.sessionId)
    const projectionB = nativeTools.projection(nativeB.sessionId)
    expect(projectionA).toMatchObject({
      mapped: true,
      plugins: [{ instanceId: 'inst-0001-private-plugin-0000000001', packageName: 'private-plugin', version: '1.0.0' }],
    })
    // REQ-PLG-016 核心断言：用户 B 的投影不含用户 A 的私有插件（同名也不行——B 未启用）。
    expect(projectionB).toMatchObject({ mapped: true, plugins: [] })
    expect(JSON.stringify(projectionB)).not.toContain('inst-0001-private-plugin-0000000001')
    vault.close()
    storage.close()
    rmSync(directory, { recursive: true, force: true })
  })
})

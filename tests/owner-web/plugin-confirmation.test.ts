import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { BossAgentStorage } from '@boss-agent/storage'
import { loadMigrations } from '@boss-agent/storage/migrations'
import { OwnerService } from '../../apps/owner-web/src/domain/owner-service.js'
import { PluginInstanceService } from '../../apps/owner-web/src/domain/plugin-instance-service.js'
import {
  PluginManagementService,
  PluginDataGateway,
  findProtectedPanelConflict,
  OWNER_FIXED_PANEL_KEYS,
} from '../../apps/owner-web/src/server/plugin-management-service.js'

const migrationsDir = new URL('../../storage/migrations/', import.meta.url)
const principal = { tenantId: 't1', userId: 'u1', role: 'admin' as const }
const actor = { kind: 'human-owner' as const, channel: 'owner-ui' as const, sessionId: 's1' }

function fixture(runtimeRpc?: (
  method: string,
  args: unknown,
  beforeForward?: () => void,
) => Promise<unknown>) {
  const dir = mkdtempSync(join(tmpdir(), 'plugin-confirm-'))
  const storage = BossAgentStorage.open(join(dir, 'owner.db'))
  storage.runMigrations(loadMigrations(migrationsDir.pathname))
  storage.prepare(
    `INSERT INTO boss_agent_owner_principals
      (tenant_id,user_id,role,password_salt,password_hash,must_change,failed_attempts,locked_until,disabled,created_at,updated_at)
     VALUES ('t1','u1','admin',X'00',X'00',0,0,NULL,0,'2026-12-01T00:00:00.000Z','2026-12-01T00:00:00.000Z')`,
  ).run()
  storage.prepare(
    `INSERT INTO boss_agent_owner_login_sessions
      (session_id,tenant_id,user_id,role,token_hash,csrf_hash,expires_at,created_at)
     VALUES ('s1','t1','u1','admin','t','c','2099-01-01T00:00:00.000Z','2026-12-01T00:00:00.000Z')`,
  ).run()
  const owners = new OwnerService(storage, { now: () => new Date('2026-12-01T00:00:00.000Z') })
  const instances = new PluginInstanceService(storage)
  const audits: string[] = []
  const rpcCalls: { method: string; args: unknown }[] = []
  const runtime = {
    rpc: async (method: string, args: unknown, beforeForward?: () => void) => {
      rpcCalls.push({ method, args })
      if (runtimeRpc) return await runtimeRpc(method, args, beforeForward) as never
      return { httpStatus: 200, value: [] } as never
    },
    // 生产 VaultedHarnessRuntime.rpc 消费方（list()）读取 profileVersion。
    metadata: () => ({ runtimeGeneration: 'test-gen', authority: '127.0.0.1:18891', profileVersion: 'owner-web-test', harnessCommit: 'test' }),
  } as never
  const deps = {
    storage, owners, instances,
    runtime,
    now: () => new Date('2026-12-01T00:00:00.000Z'),
    audit: (_p: unknown, action: string) => { audits.push(action) },
  }
  return {
    dir, storage, owners,
    service: new PluginManagementService(deps),
    gateway: new PluginDataGateway({ owners, instances, audit: deps.audit }),
    audits, rpcCalls,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  }
}

async function approvedConfirmation(
  f: ReturnType<typeof fixture>,
  action: string,
  params: Record<string, unknown>,
  resourceId = 'sample-plugin',
) {
  const issued = f.owners.requestConfirmation(principal, actor, {
    action: action as never, resourceId, resourceVersion: 1, params,
  })
  f.owners.approveConfirmation(principal, actor, issued.confirmation.confirmationId, issued.nonce)
  return { confirmationId: issued.confirmation.confirmationId, nonce: issued.nonce }
}

async function installManaged(f: ReturnType<typeof fixture>, requestId: string): Promise<string> {
  const params = { spec: 'managed-plugin', profileId: 'owner-web' }
  const confirm = await approvedConfirmation(f, 'plugin.install', params, 'managed-plugin')
  const installed = await f.service.install(principal, actor, {
    ...params, requestId, confirmationId: confirm.confirmationId, nonce: confirm.nonce,
    enableAfterInstall: false,
    capabilities: [{ id: 'orders.read', kind: 'read', resource: 'business-row', explanation: '读取订单' }],
  })
  expect(installed.ok).toBe(true)
  return f.storage.prepare<{ instance_id: string }>(
    'SELECT instance_id FROM boss_agent_plugin_install_requests WHERE request_id=?',
  ).get(requestId)!.instance_id
}

/** TEST-PLG-021：findProtectedPanelConflict 必须同时命中 key 形态与 main[key] 括号形态。 */
describe('protected panel conflict detection (production helper)', () => {
  it('detects protected keys in plain and bracketed forms', () => {
    expect(findProtectedPanelConflict([{ id: 'sidebar' }])).toBe('sidebar')
    expect(findProtectedPanelConflict([{ id: 'main[owner-overview]' }])).toBe('owner-overview')
    expect(findProtectedPanelConflict([{ key: 'main.conversation' }])).toBe('main.conversation')
    expect(findProtectedPanelConflict([{ panelId: 'owner-plugins' }])).toBe('owner-plugins')
    expect(findProtectedPanelConflict([{ id: 'third-party-panel' }])).toBeNull()
    expect(findProtectedPanelConflict([])).toBeNull()
  })

  it('protects slot keys and every Boss Agent fixed panel key', () => {
    for (const key of OWNER_FIXED_PANEL_KEYS) {
      expect(findProtectedPanelConflict([{ id: key }])).not.toBeNull()
    }
  })
})

describe('harness write bridge behavior', () => {
  it('TEST-PLG-022: install calls pluginManager/installBundle with enabled:false and requestId', async () => {
    const f = fixture()
    try {
      const confirmParams = { spec: 'bridge-plugin', profileId: 'owner-web' }
      const confirm = await approvedConfirmation(f, 'plugin.install', confirmParams, 'bridge-plugin')
      const result = await f.service.install(principal, actor, {
        ...confirmParams, requestId: 'req-bridge-1', confirmationId: confirm.confirmationId,
        nonce: confirm.nonce, enableAfterInstall: false,
      })
      expect(result.ok).toBe(true)
      const installCall = f.rpcCalls.find(call => call.method === 'pluginManager/installBundle')
      expect(installCall).toBeDefined()
      expect(installCall?.args).toMatchObject({
        spec: 'bridge-plugin',
        options: { enabled: false, requestId: 'req-bridge-1' },
      })
    } finally { f.storage.close(); f.cleanup() }
  })

  it('TEST-PLG-041: install confirmation snapshot excludes requestId — card without requestId matches install args with requestId (回退即红：快照混入 requestId 即红)', async () => {
    // UI 确认卡 params 只含 {spec, registry?, profileId}；install 调用才生成 requestId。
    // 快照若混入 requestId，参数 hash 永不匹配，安装必然 confirmation-required。
    const f = fixture()
    try {
      const confirmParams = { spec: 'snapshot-plugin', profileId: 'owner-web' }
      const confirm = await approvedConfirmation(f, 'plugin.install', confirmParams, 'snapshot-plugin')
      const result = await f.service.install(principal, actor, {
        ...confirmParams, requestId: 'req-generated-after-card',
        confirmationId: confirm.confirmationId,
        nonce: confirm.nonce, enableAfterInstall: false,
      })
      expect(result.ok).toBe(true)
    } finally { f.storage.close(); f.cleanup() }
  })

  it('TEST-PLG-023: deterministic install failure maps to installation-failed without instance record', async () => {
    const f = fixture(async (_method, args) => {
      const spec = (args as { spec?: string }).spec
      if (spec === 'bad-plugin') {
        return { httpStatus: 200, errorCode: 'resolution-failed' }
      }
      return { httpStatus: 200, value: [] }
    })
    try {
      const confirmParams = { spec: 'bad-plugin', profileId: 'owner-web' }
      const confirm = await approvedConfirmation(f, 'plugin.install', confirmParams, 'bad-plugin')
      const result = await f.service.install(principal, actor, {
        ...confirmParams, requestId: 'req-bridge-2', confirmationId: confirm.confirmationId,
        nonce: confirm.nonce, enableAfterInstall: false,
      })
      expect(result.ok).toBe(false)
      if (!result.ok) expect(result.error.code).toBe('installation-failed')
      expect(f.audits).toContain('plugin.install.failed')
    } finally { f.storage.close(); f.cleanup() }
  })

  it('TEST-OMU-108plugin: install 转发前撤权向上抛出，不写 failed 状态或业务失败审计', async () => {
    const f = fixture(async (method, _args, beforeForward) => {
      if (method === 'pluginManager/installBundle') {
        // 模拟 vault/decrypt 等待期间另一连接完成禁用；guard 由生产 bridge 注入。
        f.storage.prepare('UPDATE boss_agent_owner_principals SET disabled=1 WHERE tenant_id=? AND user_id=?')
          .run('t1', 'u1')
        beforeForward?.()
      }
      return { httpStatus: 200, value: {} } as never
    })
    try {
      const confirmParams = { spec: 'revoked-plugin', profileId: 'owner-web' }
      const confirm = await approvedConfirmation(f, 'plugin.install', confirmParams, 'revoked-plugin')
      const pending = f.service.install(principal, actor, {
        ...confirmParams, requestId: 'req-revoked-1', confirmationId: confirm.confirmationId,
        nonce: confirm.nonce, enableAfterInstall: false,
      })
      await expect(pending).rejects.toThrow('owner-current-principal-required')
      expect(f.storage.prepare(
        'SELECT status FROM boss_agent_plugin_install_requests WHERE request_id=?',
      ).get('req-revoked-1')).toMatchObject({ status: 'installing' })
      expect(f.storage.prepare(
        'SELECT COUNT(*) AS count FROM boss_agent_user_plugin_instances WHERE tenant_id=? AND user_id=?',
      ).get('t1', 'u1')).toMatchObject({ count: 0 })
      expect(f.audits).not.toContain('plugin.install.failed')
      expect(f.audits).not.toContain('plugin.install.succeeded')
    } finally { f.storage.close(); f.cleanup() }
  })

  it.each([
    ['成功', { httpStatus: 200, value: {} }],
    ['普通失败', { httpStatus: 200, errorCode: 'resolution-failed' }],
  ] as const)('TEST-OMU-111install: %s响应返回后、continuation 恢复前禁用，不写实例/grants/状态/审计', async (_label, nativeResult) => {
    let markEntered!: () => void
    const entered = new Promise<void>(resolve => { markEntered = resolve })
    let release!: () => void
    const barrier = new Promise<void>(resolve => { release = resolve })
    let armed = true
    const f = fixture(async (method) => {
      if (armed && method === 'pluginManager/installBundle') {
        armed = false
        markEntered()
        await barrier
      }
      return nativeResult as never
    })
    try {
      const confirmParams = { spec: 'post-response-plugin', profileId: 'owner-web' }
      const confirm = await approvedConfirmation(f, 'plugin.install', confirmParams, 'post-response-plugin')
      const pending = f.service.install(principal, actor, {
        ...confirmParams, requestId: 'req-post-response-1', confirmationId: confirm.confirmationId,
        nonce: confirm.nonce, enableAfterInstall: false,
        capabilities: [{ id: 'orders.read', kind: 'read', resource: 'business-row', explanation: '读取订单' }],
      })
      await entered
      f.storage.prepare('UPDATE boss_agent_owner_principals SET disabled=1 WHERE tenant_id=? AND user_id=?')
        .run('t1', 'u1')
      release()
      await expect(pending).rejects.toThrow('owner-current-principal-required')
      expect(f.storage.prepare(
        'SELECT status FROM boss_agent_plugin_install_requests WHERE request_id=?',
      ).get('req-post-response-1')).toMatchObject({ status: 'installing' })
      expect(f.storage.prepare(
        'SELECT COUNT(*) AS count FROM boss_agent_user_plugin_instances WHERE tenant_id=? AND user_id=?',
      ).get('t1', 'u1')).toMatchObject({ count: 0 })
      expect(f.storage.prepare(
        'SELECT COUNT(*) AS count FROM boss_agent_user_plugin_grants WHERE tenant_id=? AND user_id=?',
      ).get('t1', 'u1')).toMatchObject({ count: 0 })
      expect(f.audits).not.toContain('plugin.install.failed')
      expect(f.audits).not.toContain('plugin.install.succeeded')
      expect(f.audits).not.toContain('plugin.install.uncertain')
    } finally {
      release()
      f.storage.close()
      f.cleanup()
    }
  })

  it('TEST-OMU-111tx: 响应后检查与 BEGIN IMMEDIATE 之间禁用，事务内守卫回滚实例/grants/状态/审计', async () => {
    const f = fixture(async () => ({ httpStatus: 200, value: {} }) as never)
    try {
      const original = f.owners.assertAdmin.bind(f.owners)
      let nonTransactionChecks = 0
      vi.spyOn(f.owners, 'assertAdmin').mockImplementation((value, tx) => {
        const result = original(value, tx)
        if (tx === undefined) {
          nonTransactionChecks += 1
          // 第一次是服务入口；第二次是 native 响应后检查。让该检查先通过，
          // 随后在管理写事务开始前提交禁用，专门证明事务内实时守卫不可删。
          if (nonTransactionChecks === 2) {
            f.storage.prepare('UPDATE boss_agent_owner_principals SET disabled=1 WHERE tenant_id=? AND user_id=?')
              .run('t1', 'u1')
          }
        }
        return result
      })
      const confirmParams = { spec: 'tx-guard-plugin', profileId: 'owner-web' }
      const confirm = await approvedConfirmation(f, 'plugin.install', confirmParams, 'tx-guard-plugin')
      await expect(f.service.install(principal, actor, {
        ...confirmParams, requestId: 'req-tx-guard-1', confirmationId: confirm.confirmationId,
        nonce: confirm.nonce, enableAfterInstall: false,
        capabilities: [{ id: 'orders.read', kind: 'read', resource: 'business-row', explanation: '读取订单' }],
      })).rejects.toThrow('owner-current-principal-required')
      expect(f.storage.prepare(
        'SELECT status FROM boss_agent_plugin_install_requests WHERE request_id=?',
      ).get('req-tx-guard-1')).toMatchObject({ status: 'installing' })
      expect(f.storage.prepare(
        'SELECT COUNT(*) AS count FROM boss_agent_user_plugin_instances WHERE tenant_id=? AND user_id=?',
      ).get('t1', 'u1')).toMatchObject({ count: 0 })
      expect(f.storage.prepare(
        'SELECT COUNT(*) AS count FROM boss_agent_user_plugin_grants WHERE tenant_id=? AND user_id=?',
      ).get('t1', 'u1')).toMatchObject({ count: 0 })
      expect(f.audits).not.toContain('plugin.install.failed')
      expect(f.audits).not.toContain('plugin.install.succeeded')
    } finally { f.storage.close(); f.cleanup() }
  })

  it.each(['enable', 'disable', 'remove'] as const)('TEST-OMU-112%s: 上游响应后禁用，实例与审计保持禁用前状态', async (operation) => {
    let blockMethod: string | null = null
    let markEntered!: () => void
    const entered = new Promise<void>(resolve => { markEntered = resolve })
    let release!: () => void
    const barrier = new Promise<void>(resolve => { release = resolve })
    let armed = true
    const f = fixture(async (method) => {
      if (method === 'pluginManager/listBundles') {
        return {
          httpStatus: 200,
          value: [{ name: 'managed-plugin', enabled: false, installed: true, removable: true, rows: [] }],
        } as never
      }
      if (method === blockMethod && armed) {
        armed = false
        markEntered()
        await barrier
      }
      return { httpStatus: 200, value: {} } as never
    })
    try {
      const installParams = { spec: 'managed-plugin', profileId: 'owner-web' }
      const installConfirm = await approvedConfirmation(f, 'plugin.install', installParams, 'managed-plugin')
      const installed = await f.service.install(principal, actor, {
        ...installParams, requestId: `req-managed-${operation}`, confirmationId: installConfirm.confirmationId,
        nonce: installConfirm.nonce, enableAfterInstall: false,
        capabilities: [{ id: 'orders.read', kind: 'read', resource: 'business-row', explanation: '读取订单' }],
      })
      expect(installed.ok).toBe(true)
      const instanceId = f.storage.prepare<{ instance_id: string }>(
        'SELECT instance_id FROM boss_agent_plugin_install_requests WHERE request_id=?',
      ).get(`req-managed-${operation}`)!.instance_id
      if (operation === 'disable') {
        f.storage.prepare("UPDATE boss_agent_user_plugin_instances SET enabled=1,status='enabled' WHERE instance_id=?")
          .run(instanceId)
      }
      const before = f.storage.prepare(
        'SELECT enabled,status,updated_at FROM boss_agent_user_plugin_instances WHERE instance_id=?',
      ).get(instanceId)
      f.audits.length = 0
      const action = operation === 'remove' ? 'plugin.remove' : `plugin.${operation}`
      const params = { instanceId, profileId: 'owner-web', expectedRevision: '1', confirmed: true }
      const confirm = await approvedConfirmation(f, action, params, instanceId)
      blockMethod = operation === 'remove' ? 'pluginManager/removeBundle' : 'pluginManager/setBundleEnabled'
      const pending = operation === 'remove'
        ? f.service.remove(principal, actor, {
          ...params, confirmationId: confirm.confirmationId, nonce: confirm.nonce,
        })
        : f.service.setEnabled(principal, actor, operation === 'enable', {
          ...params, confirmationId: confirm.confirmationId, nonce: confirm.nonce,
        })
      await entered
      f.storage.prepare('UPDATE boss_agent_owner_principals SET disabled=1 WHERE tenant_id=? AND user_id=?')
        .run('t1', 'u1')
      release()
      await expect(pending).rejects.toThrow('owner-current-principal-required')
      expect(f.storage.prepare(
        'SELECT enabled,status,updated_at FROM boss_agent_user_plugin_instances WHERE instance_id=?',
      ).get(instanceId)).toEqual(before)
      expect(f.storage.prepare(
        'SELECT COUNT(*) AS count FROM boss_agent_user_plugin_grants WHERE instance_id=?',
      ).get(instanceId)).toMatchObject({ count: 1 })
      expect(f.audits).not.toContain('plugin.enabled')
      expect(f.audits).not.toContain('plugin.disabled')
      expect(f.audits).not.toContain('plugin.removed')
    } finally {
      release()
      f.storage.close()
      f.cleanup()
    }
  })

  it('TEST-OMU-116status: 安装状态查询的 listBundles 返回后禁用，不更新安装状态', async () => {
    let markEntered!: () => void
    const entered = new Promise<void>(resolve => { markEntered = resolve })
    let release!: () => void
    const barrier = new Promise<void>(resolve => { release = resolve })
    let armed = false
    const f = fixture(async (method) => {
      if (method === 'pluginManager/listBundles') {
        if (armed) {
          armed = false
          markEntered()
          await barrier
        }
        // installed:false 使响应后不会进入安装状态写事务，单独钉住 listBundles
        // 返回后的 admin guard；否则事务内守卫会替代被删检查造成假阴性。
        return {
          httpStatus: 200,
          value: [{ name: 'managed-plugin', enabled: false, installed: false, removable: true, rows: [] }],
        } as never
      }
      return { httpStatus: 200, value: {} } as never
    })
    try {
      const requestId = 'req-status-replay-1'
      await installManaged(f, requestId)
      f.storage.prepare("UPDATE boss_agent_plugin_install_requests SET status='installing' WHERE request_id=?")
        .run(requestId)
      f.audits.length = 0
      armed = true
      const pending = f.service.install(principal, actor, {
        spec: 'managed-plugin', profileId: 'owner-web', requestId,
        confirmationId: 'already-consumed', nonce: 'already-consumed', enableAfterInstall: false,
      })
      await entered
      f.storage.prepare('UPDATE boss_agent_owner_principals SET disabled=1 WHERE tenant_id=? AND user_id=?')
        .run('t1', 'u1')
      release()
      await expect(pending).rejects.toThrow('owner-current-principal-required')
      expect(f.storage.prepare(
        'SELECT status FROM boss_agent_plugin_install_requests WHERE request_id=?',
      ).get(requestId)).toMatchObject({ status: 'installing' })
      expect(f.audits).not.toContain('plugin.install.succeeded')
      expect(f.audits).not.toContain('plugin.install.failed')
    } finally {
      release()
      f.storage.close()
      f.cleanup()
    }
  })

  it.each([
    ['enable', '确定失败', { httpStatus: 200, errorCode: 'resolution-failed' }],
    ['enable', '超时', { httpStatus: 504, errorCode: 'harness-timeout' }],
    ['disable', '确定失败', { httpStatus: 200, errorCode: 'resolution-failed' }],
    ['disable', '超时', { httpStatus: 504, errorCode: 'harness-timeout' }],
    ['remove', '确定失败', { httpStatus: 200, errorCode: 'resolution-failed' }],
    ['remove', '超时', { httpStatus: 504, errorCode: 'harness-timeout' }],
  ] as const)('TEST-OMU-116errors: %s %s响应返回后禁用，优先撤权拒绝且不写业务状态/审计', async (operation, _label, nativeResult) => {
    let markEntered!: () => void
    const entered = new Promise<void>(resolve => { markEntered = resolve })
    let release!: () => void
    const barrier = new Promise<void>(resolve => { release = resolve })
    let armed = true
    const blockMethod = operation === 'remove' ? 'pluginManager/removeBundle' : 'pluginManager/setBundleEnabled'
    const f = fixture(async (method) => {
      if (method === 'pluginManager/listBundles') {
        return {
          httpStatus: 200,
          value: [{ name: 'managed-plugin', enabled: false, installed: true, removable: true, rows: [] }],
        } as never
      }
      if (method === blockMethod) {
        if (armed) {
          armed = false
          markEntered()
          await barrier
        }
        return nativeResult as never
      }
      return { httpStatus: 200, value: {} } as never
    })
    try {
      const requestId = `req-error-${operation}`
      const instanceId = await installManaged(f, requestId)
      if (operation === 'disable') {
        f.storage.prepare("UPDATE boss_agent_user_plugin_instances SET enabled=1,status='enabled' WHERE instance_id=?")
          .run(instanceId)
      }
      const before = f.storage.prepare(
        'SELECT enabled,status,updated_at FROM boss_agent_user_plugin_instances WHERE instance_id=?',
      ).get(instanceId)
      f.audits.length = 0
      const action = operation === 'remove' ? 'plugin.remove' : `plugin.${operation}`
      const params = { instanceId, profileId: 'owner-web', expectedRevision: '1', confirmed: true }
      const confirm = await approvedConfirmation(f, action, params, instanceId)
      const pending = operation === 'remove'
        ? f.service.remove(principal, actor, {
          ...params, confirmationId: confirm.confirmationId, nonce: confirm.nonce,
        })
        : f.service.setEnabled(principal, actor, operation === 'enable', {
          ...params, confirmationId: confirm.confirmationId, nonce: confirm.nonce,
        })
      await entered
      f.storage.prepare('UPDATE boss_agent_owner_principals SET disabled=1 WHERE tenant_id=? AND user_id=?')
        .run('t1', 'u1')
      release()
      await expect(pending).rejects.toThrow('owner-current-principal-required')
      expect(f.storage.prepare(
        'SELECT enabled,status,updated_at FROM boss_agent_user_plugin_instances WHERE instance_id=?',
      ).get(instanceId)).toEqual(before)
      expect(f.storage.prepare(
        'SELECT COUNT(*) AS count FROM boss_agent_user_plugin_grants WHERE instance_id=?',
      ).get(instanceId)).toMatchObject({ count: 1 })
      expect(f.audits).not.toContain('plugin.enabled')
      expect(f.audits).not.toContain('plugin.disabled')
      expect(f.audits).not.toContain('plugin.removed')
    } finally {
      release()
      f.storage.close()
      f.cleanup()
    }
  })

  it('TEST-PLG-024: install timeout enters uncertain state and refuses blind retry', async () => {
    const f = fixture(async (method) => {
      if (method === 'pluginManager/installBundle') {
        return { httpStatus: 504, value: undefined, errorCode: 'harness-timeout' }
      }
      return { httpStatus: 200, value: [] }
    })
    try {
      const confirmParams = { spec: 'slow-plugin', profileId: 'owner-web' }
      const confirm = await approvedConfirmation(f, 'plugin.install', confirmParams, 'slow-plugin')
      const result = await f.service.install(principal, actor, {
        ...confirmParams, requestId: 'req-bridge-3', confirmationId: confirm.confirmationId,
        nonce: confirm.nonce, enableAfterInstall: false,
      })
      expect(result.ok).toBe(false)
      if (!result.ok) expect(result.error.code).toBe('uncertain-install-state')
      expect(f.audits).toContain('plugin.install.uncertain')
      // SEC-PLG-005：状态查询可恢复，但同一 requestId 不允许盲重试。
      const replay = await f.service.install(principal, actor, {
        ...confirmParams, requestId: 'req-bridge-3', confirmationId: confirm.confirmationId,
        nonce: confirm.nonce, enableAfterInstall: false,
      })
      expect(replay.ok && replay.idempotentReplay).toBe(true)
      const installCalls = f.rpcCalls.filter(call => call.method === 'pluginManager/installBundle')
      expect(installCalls).toHaveLength(1)
    } finally { f.storage.close(); f.cleanup() }
  })

  it('TEST-PLG-025: enable and remove call their bridge methods; management-protected remove stays rejected', async () => {
    const f = fixture(async (method, args) => {
      if (method === 'pluginManager/installBundle') {
        return { httpStatus: 200, value: {} }
      }
      if (method === 'pluginManager/listBundles') {
        // 真实形状：零参数 Remote，返回裸 BundleInfo[]（03-design §8.2）。任何参数都应拒绝。
        if (args && typeof args === 'object' && Object.keys(args).length > 0) {
          return { httpStatus: 200, errorCode: 'gateway/arguments-invalid' }
        }
        return {
          httpStatus: 200,
          value: [{ name: 'bridge-plugin', enabled: false, installed: true, removable: true, rows: [] }],
        }
      }
      if (method === 'pluginManager/setBundleEnabled') {
        return { httpStatus: 200, value: { enabled: true } }
      }
      if (method === 'pluginManager/removeBundle') {
        const target = (args as { name?: string }).name
        if (target === 'protected-bundle') {
          return { httpStatus: 200, errorCode: 'management-required' }
        }
        return { httpStatus: 200, value: {} }
      }
      return { httpStatus: 200, value: [] }
    })
    try {
      // 安装 bridge-plugin（停用形态）。
      const installParams = { spec: 'bridge-plugin', profileId: 'owner-web' }
      const installConfirm = await approvedConfirmation(f, 'plugin.install', installParams, 'bridge-plugin')
      const installed = await f.service.install(principal, actor, {
        ...installParams, requestId: 'req-bridge-4', confirmationId: installConfirm.confirmationId,
        nonce: installConfirm.nonce, enableAfterInstall: false,
      })
      expect(installed.ok).toBe(true)
      const instanceId = f.storage.prepare<{ instance_id: string }>(
        'SELECT instance_id FROM boss_agent_plugin_install_requests WHERE request_id=?',
      ).get('req-bridge-4')?.instance_id
      expect(instanceId).toBeTruthy()
      const instanceCount = () => f.storage.prepare<{ n: number }>(
        'SELECT COUNT(*) AS n FROM boss_agent_user_plugin_instances WHERE tenant_id=? AND user_id=?',
      ).get('t1', 'u1')?.n

      // 启用：必须经 setBundleEnabled 桥接。
      const enableParams = {
        instanceId: instanceId!, profileId: 'owner-web', expectedRevision: '1',
        confirmed: true,
      }
      const enableConfirm = await approvedConfirmation(f, 'plugin.enable', enableParams as Record<string, unknown>, instanceId!)
      const enabled = await f.service.setEnabled(principal, actor, true, {
        ...enableParams, confirmationId: enableConfirm.confirmationId, nonce: enableConfirm.nonce,
      })
      expect(enabled.ok).toBe(true)
      expect(f.rpcCalls.some(call =>
        call.method === 'pluginManager/setBundleEnabled'
        && (call.args as { name?: string; enabled?: boolean }).name === 'bridge-plugin'
        && (call.args as { enabled?: boolean }).enabled === true,
      )).toBe(true)

      // 停用：同样经桥接。
      const disableConfirm = await approvedConfirmation(f, 'plugin.disable', enableParams as Record<string, unknown>, instanceId!)
      const disabled = await f.service.setEnabled(principal, actor, false, {
        ...enableParams, confirmationId: disableConfirm.confirmationId, nonce: disableConfirm.nonce,
      })
      expect(disabled.ok).toBe(true)
      expect(f.rpcCalls.some(call =>
        call.method === 'pluginManager/setBundleEnabled'
        && (call.args as { enabled?: boolean }).enabled === false,
      )).toBe(true)

      // 卸载：管理组件被 Harness readOnlyReason 拒绝 → plugin-incompatible，实例保留。
      // 保护场景通过覆盖 packageName 模拟管理组件 bundle 名。
      f.storage.prepare('UPDATE boss_agent_user_plugin_instances SET package_name=? WHERE instance_id=?')
        .run('protected-bundle', instanceId!)
      const removeProtectedParams = {
        instanceId: instanceId!, profileId: 'owner-web', expectedRevision: '1', confirmed: true,
      }
      const removeProtectedConfirm = await approvedConfirmation(f, 'plugin.remove', removeProtectedParams as Record<string, unknown>, instanceId!)
      const removedProtected = await f.service.remove(principal, actor, {
        ...removeProtectedParams, confirmationId: removeProtectedConfirm.confirmationId, nonce: removeProtectedConfirm.nonce,
      })
      expect(removedProtected.ok).toBe(false)
      if (!removedProtected.ok) expect(removedProtected.error.code).toBe('plugin-incompatible')
      expect(instanceCount()).toBe(1)
    } finally { f.storage.close(); f.cleanup() }
  })

  it('TEST-PLG-026: remove calls pluginManager/removeBundle and deletes the instance on success', async () => {
    const f = fixture(async (method) => {
      if (method === 'pluginManager/installBundle' || method === 'pluginManager/removeBundle') {
        return { httpStatus: 200, value: {} }
      }
      return { httpStatus: 200, value: [] }
    })
    try {
      const installParams = { spec: 'removable-plugin', profileId: 'owner-web' }
      const installConfirm = await approvedConfirmation(f, 'plugin.install', installParams, 'removable-plugin')
      const installed = await f.service.install(principal, actor, {
        ...installParams, requestId: 'req-bridge-7', confirmationId: installConfirm.confirmationId,
        nonce: installConfirm.nonce, enableAfterInstall: false,
      })
      expect(installed.ok).toBe(true)
      const instanceId = f.storage.prepare<{ instance_id: string }>(
        'SELECT instance_id FROM boss_agent_plugin_install_requests WHERE request_id=?',
      ).get('req-bridge-7')?.instance_id
      expect(instanceId).toBeTruthy()
      const removeParams = {
        instanceId: instanceId!, profileId: 'owner-web', expectedRevision: '1', confirmed: true,
      }
      const removeConfirm = await approvedConfirmation(f, 'plugin.remove', removeParams as Record<string, unknown>, instanceId!)
      const removed = await f.service.remove(principal, actor, {
        ...removeParams, confirmationId: removeConfirm.confirmationId, nonce: removeConfirm.nonce,
      })
      expect(removed.ok).toBe(true)
      expect(f.rpcCalls.some(call =>
        call.method === 'pluginManager/removeBundle'
        && (call.args as { name?: string }).name === 'removable-plugin',
      )).toBe(true)
      expect(f.audits).toContain('plugin.removed')
    } finally { f.storage.close(); f.cleanup() }
  })

  it('TEST-PLG-040: list reads runtime.rpc single-layer envelope and zero-arg bare BundleInfo array (回退即红：双层信封/传参即红)', async () => {
    // 生产 VaultedHarnessRuntime.rpc 契约：HTTP server-response 信封已在内部解开，
    // 成功返回 {httpStatus:200, value:<业务值>}，失败返回 {errorCode}。任何按双层
    // {result:{ok,value}} 解包或给 listBundles 传参的实现都让本用例变红。
    const f = fixture(async (method, args) => {
      if (method === 'pluginManager/listBundles') {
        if (args && typeof args === 'object' && Object.keys(args).length > 0) {
          return { httpStatus: 200, errorCode: 'gateway/arguments-invalid' }
        }
        return {
          httpStatus: 200,
          value: [
            { name: '@deepseek-ai/dsh-base', enabled: true, installed: true, removable: false, rows: [] },
            { name: 'sample-third-party', enabled: false, installed: false, removable: false, rows: [] },
          ],
        }
      }
      return { httpStatus: 200, value: [] }
    })
    try {
      const envelope = await f.service.list(principal, {})
      expect(envelope.ok).toBe(true)
      if (!envelope.ok) return
      expect(envelope.facts.bundles.map(b => b.packageName)).toEqual(['@deepseek-ai/dsh-base', 'sample-third-party'])
      expect(f.rpcCalls.some(call => call.method === 'pluginManager/listBundles'
        && call.args && typeof call.args === 'object' && Object.keys(call.args).length === 0)).toBe(true)
    } finally { f.storage.close(); f.cleanup() }
  })
})

describe('plugin confirmation and data gateway', () => {
  // TEST-PLG-011：无已批准确认卡的安装被拒（SEC-PLG-003/REQ-PLG-004）。
  it('TEST-PLG-011: rejects plugin install without an approved confirmation', async () => {
    const f = fixture()
    try {
      const result = await f.service.install(principal, actor, {
        spec: 'sample-plugin', requestId: 'req-1', profileId: 'owner-web', confirmationId: 'missing',
      })
      expect(result.ok).toBe(false)
      if (!result.ok) expect(result.error.code).toBe('confirmation-required')
    } finally { f.storage.close(); f.cleanup() }
  })

  // TEST-PLG-012：批准后安装成功 + requestId 幂等重放；返回人话摘要（SEC-PLG-005）。
  it('TEST-PLG-012: installs only after confirmation and preserves human-readable envelope', async () => {
    const f = fixture()
    try {
      const confirmParams = {
        spec: 'sample-plugin', profileId: 'owner-web',
      }
      const confirm = await approvedConfirmation(f, 'plugin.install', confirmParams)
      const result = await f.service.install(principal, actor, {
        ...confirmParams, requestId: 'req-2', confirmationId: confirm.confirmationId,
        nonce: confirm.nonce, enableAfterInstall: false,
      })
      expect(result.ok).toBe(true)
      if (result.ok) {
        expect(result.facts.status).toBe('installed-disabled')
        expect(result.summary).toContain('已安装插件')
        const replay = await f.service.install(principal, actor, {
          ...confirmParams, requestId: 'req-2', confirmationId: confirm.confirmationId,
          nonce: confirm.nonce, enableAfterInstall: false,
        })
        expect(replay.ok && replay.idempotentReplay).toBe(true)
      }
    } finally { f.storage.close(); f.cleanup() }
  })

  // TEST-PLG-018b：数据请求伪造身份字段被拒（SEC-PLG-010）。
  it('TEST-PLG-018b: rejects forged data request identity fields', async () => {
    const f = fixture()
    try {
      const result = await f.gateway.dataAccess(principal, actor, {
        capabilityId: 'orders.read', tenantId: 't2', userId: 'u2',
      })
      expect(result.ok).toBe(false)
      if (!result.ok) expect(result.error.code).toBe('plugin-data-gateway-required')
    } finally { f.storage.close(); f.cleanup() }
  })
})

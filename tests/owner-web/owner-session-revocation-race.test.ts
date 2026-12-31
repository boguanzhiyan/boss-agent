import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { OWNER_CONFIRMATION_ACTION, type HumanOwnerActor, type OwnerPrincipal } from '@boss-agent/contracts'
import { OwnerService, OwnerSessionAdapter } from '@boss-agent/owner-web'
import { BossAgentStorage } from '@boss-agent/storage'
import { loadMigrations } from '@boss-agent/storage/migrations'
import { FakeHarnessRuntime } from '../helpers/fake-harness-runtime.js'

const migrationsDir = fileURLToPath(new URL('../../storage/migrations/', import.meta.url))
const directories: string[] = []
const stores: BossAgentStorage[] = []

afterEach(() => {
  vi.restoreAllMocks()
  while (stores.length) stores.pop()!.close()
  while (directories.length) rmSync(directories.pop()!, { recursive: true, force: true })
})

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), 'boss-agent-omu-session-race-'))
  directories.push(directory)
  let now = new Date('2026-12-03T00:00:00.000Z')
  const dbPath = join(directory, 'owner.db')
  const storage = BossAgentStorage.open(dbPath)
  stores.push(storage)
  storage.runMigrations(loadMigrations(migrationsDir))
  const owners = new OwnerService(storage, { now: () => now })
  const initialized = owners.initializeOwner('tenant-race', 'admin-a')
  owners.changePassword('tenant-race', 'admin-a', initialized.initialPassword, 'probe-password-a-1')
  const principal: OwnerPrincipal = { tenantId: 'tenant-race', userId: 'admin-a', role: 'admin' }
  const actor: HumanOwnerActor = { kind: 'human-owner', channel: 'owner-ui', sessionId: 'login-a' }
  const provisioned = owners.createPrincipal(principal, {
    userId: 'admin-b', role: 'admin', displayName: 'Admin B',
  })
  owners.changePassword('tenant-race', 'admin-b', provisioned.initialPassword, 'probe-password-b-1')

  const disabledStorage = BossAgentStorage.open(dbPath)
  stores.push(disabledStorage)
  const disabledOwners = new OwnerService(disabledStorage, { now: () => now })
  const disableActor: OwnerPrincipal = { tenantId: 'tenant-race', userId: 'admin-b', role: 'admin' }
  const disablePrincipal = () => disabledOwners.disablePrincipal(disableActor, principal.userId)

  const runtimeHome = join(directory, 'harness-home')
  mkdirSync(runtimeHome, { recursive: true, mode: 0o700 })
  const runtime = new FakeHarnessRuntime(runtimeHome, {
    runtimeGeneration: 'generation-1', authority: '127.0.0.1:3000',
    profileVersion: 'owner-v1', harnessCommit: '46a7f68',
  })
  const sessions = new OwnerSessionAdapter(storage, owners, runtime, { now: () => now })
  return {
    directory, storage, owners, principal, actor, runtime, sessions, disablePrincipal,
    setNow: (value: Date) => { now = value },
  }
}

async function publishAnalystV1(
  owners: OwnerService,
  principal: OwnerPrincipal,
  actor: HumanOwnerActor,
): Promise<void> {
  owners.createEmployee(principal, {
    employeeId: 'analyst', name: 'Analyst', persona: 'Read only', skills: ['analysis'],
    tools: ['connection.query'], scopes: ['metrics:read'], idempotencyKey: 'create-analyst-race',
  })
  const params = { employeeId: 'analyst', version: 1, publish: true }
  const confirmation = owners.requestConfirmation(principal, actor, {
    action: OWNER_CONFIRMATION_ACTION.publishEmployee,
    resourceId: 'analyst', resourceVersion: 1, params,
  })
  owners.approveConfirmation(principal, actor, confirmation.confirmation.confirmationId, confirmation.nonce)
  owners.publishEmployee(principal, {
    employeeId: 'analyst', resourceVersion: 1,
    confirmationId: confirmation.confirmation.confirmationId, nonce: confirmation.nonce,
    actor, idempotencyKey: 'publish-analyst-race',
  })
}

async function publishAnalystV2(
  owners: OwnerService,
  principal: OwnerPrincipal,
  actor: HumanOwnerActor,
): Promise<void> {
  const draft = owners.updateEmployee(principal, {
    employeeId: 'analyst', resourceVersion: 1, name: 'Analyst', persona: 'Read only v2',
    skills: ['analysis'], tools: ['connection.query'], scopes: ['metrics:read'],
    idempotencyKey: 'update-analyst-race-v2',
  })
  const params = { employeeId: 'analyst', version: draft.version, publish: true }
  const confirmation = owners.requestConfirmation(principal, actor, {
    action: OWNER_CONFIRMATION_ACTION.publishEmployee,
    resourceId: 'analyst', resourceVersion: draft.version, params,
  })
  owners.approveConfirmation(principal, actor, confirmation.confirmation.confirmationId, confirmation.nonce)
  owners.publishEmployee(principal, {
    employeeId: 'analyst', resourceVersion: draft.version,
    confirmationId: confirmation.confirmation.confirmationId, nonce: confirmation.nonce,
    actor, idempotencyKey: 'publish-analyst-race-v2',
  })
}

/**
 * 在指定原生 RPC 已返回、async 调用尚未恢复时设置屏障。测试随后从另一 SQLite
 * 连接提交禁用，再释放 continuation，精确覆盖 await 后、下一次转发/写入前。
 */
function gateAfterRpc(runtime: FakeHarnessRuntime, method: string) {
  let markEntered!: () => void
  const entered = new Promise<void>((resolve) => { markEntered = resolve })
  let release!: () => void
  const barrier = new Promise<void>((resolve) => { release = resolve })
  let armed = true
  const original = runtime.rpc.bind(runtime)
  vi.spyOn(runtime, 'rpc').mockImplementation(async (rpcMethod, args, beforeForward) => {
    const result = await original(rpcMethod, args, beforeForward)
    if (armed && rpcMethod === method) {
      armed = false
      markEntered()
      await barrier
    }
    return result
  })
  return { entered, release }
}

/**
 * 模拟真实 runtime 在 vault/decrypt await 后才执行发送前 guard。屏障停在
 * 原始 RPC 记录/upstream 创建之前；禁用释放后若 guard 缺失，原始调用会继续。
 */
function gateBeforeForward(runtime: FakeHarnessRuntime, method: string) {
  let markEntered!: () => void
  const entered = new Promise<void>((resolve) => { markEntered = resolve })
  let release!: () => void
  const barrier = new Promise<void>((resolve) => { release = resolve })
  let armed = true
  const original = runtime.rpc.bind(runtime)
  vi.spyOn(runtime, 'rpc').mockImplementation(async (rpcMethod, args, beforeForward) => {
    if (armed && rpcMethod === method) {
      armed = false
      markEntered()
      await barrier
      beforeForward?.()
    }
    return original(rpcMethod, args, beforeForward)
  })
  return { entered, release }
}

async function expectRevokedAfterAwait(
  pending: Promise<unknown>,
  gate: { entered: Promise<void>; release: () => void },
  disablePrincipal: () => unknown,
): Promise<void> {
  await gate.entered
  expect(disablePrincipal()).toEqual({ ok: true })
  gate.release()
  await expect(pending).rejects.toThrow('owner-current-principal-required')
}

function sessionRow(storage: BossAgentStorage, employeeSessionId: string) {
  return storage.prepare<{
    harness_session_id: string
    workspace_id: string | null
    employee_definition_version: number
    runtime_generation: string
    archived_at: string | null
    updated_at: string
  }>(
    'SELECT * FROM boss_agent_owner_employee_sessions WHERE employee_session_id=?',
  ).get(employeeSessionId)
}

describe('OMU ACC-002 异步会话路径撤权竞态', () => {
  it('TEST-OMU-090: stablePreset await 后禁止写 employee projection/default', async () => {
    const { storage, sessions, principal, runtime, disablePrincipal } = fixture()
    const gate = gateAfterRpc(runtime, 'agentPresets/list')
    const pending = sessions.projectEmployee(principal, {
      employeeDefinitionId: 'ai-butler', employeeDefinitionVersion: 1,
    })
    await expectRevokedAfterAwait(pending, gate, disablePrincipal)
    expect(storage.prepare('SELECT COUNT(*) AS count FROM boss_agent_owner_employee_projections').get())
      .toMatchObject({ count: 0 })
    expect(storage.prepare('SELECT COUNT(*) AS count FROM boss_agent_owner_employee_defaults').get())
      .toMatchObject({ count: 0 })
  })

  it('TEST-OMU-091: 复用既有会话时，openNative await 后禁止 UPDATE 映射', async () => {
    const { storage, sessions, principal, runtime, setNow, disablePrincipal } = fixture()
    const created = await sessions.createSession(principal)
    const before = sessionRow(storage, created.employeeSessionId)!
    setNow(new Date('2026-12-03T01:00:00.000Z'))
    const gate = gateAfterRpc(runtime, 'session/create')
    const pending = sessions.createSession(principal, {
      sessionId: created.sessionId, workspaceId: created.workspaceId,
    })
    await expectRevokedAfterAwait(pending, gate, disablePrincipal)
    expect(sessionRow(storage, created.employeeSessionId)).toEqual(before)
  })

  it('TEST-OMU-092: 新建会话在工作区 await 后禁止 INSERT 映射并停止后续原生创建', async () => {
    const { storage, sessions, principal, runtime, disablePrincipal } = fixture()
    const gate = gateAfterRpc(runtime, 'workspace/create')
    const pending = sessions.createSession(principal)
    await expectRevokedAfterAwait(pending, gate, disablePrincipal)
    expect(storage.prepare('SELECT COUNT(*) AS count FROM boss_agent_owner_employee_sessions').get())
      .toMatchObject({ count: 0 })
    expect(runtime.calls.filter(call => call.method === 'session/create')).toHaveLength(0)
  })

  it('TEST-OMU-093: resume 换绑在原生创建 await 后禁止 UPDATE', async () => {
    const { storage, owners, sessions, principal, actor, runtime, disablePrincipal } = fixture()
    await publishAnalystV1(owners, principal, actor)
    await sessions.projectEmployee(principal, {
      employeeDefinitionId: 'analyst', employeeDefinitionVersion: 1,
    })
    const created = await sessions.createSession(principal, {
      employeeDefinitionId: 'analyst', employeeDefinitionVersion: 1,
    })
    storage.prepare("UPDATE boss_agent_owner_employee_sessions SET workspace_id='workspace-owner' WHERE employee_session_id=?")
      .run(created.employeeSessionId)
    const before = sessionRow(storage, created.employeeSessionId)!
    const gate = gateAfterRpc(runtime, 'session/create')
    const pending = sessions.resumeSession(principal, created.employeeSessionId)
    await expectRevokedAfterAwait(pending, gate, disablePrincipal)
    expect(sessionRow(storage, created.employeeSessionId)).toEqual(before)
  })

  it('TEST-OMU-094: upgrade 在原生创建 await 后禁止版本/映射 UPDATE', async () => {
    const { storage, owners, sessions, principal, actor, runtime, disablePrincipal } = fixture()
    await publishAnalystV1(owners, principal, actor)
    await sessions.projectEmployee(principal, {
      employeeDefinitionId: 'analyst', employeeDefinitionVersion: 1,
    })
    const created = await sessions.createSession(principal, {
      employeeDefinitionId: 'analyst', employeeDefinitionVersion: 1,
    })
    await publishAnalystV2(owners, principal, actor)
    const before = sessionRow(storage, created.employeeSessionId)!
    const gate = gateAfterRpc(runtime, 'session/create')
    const pending = sessions.upgradeSession(principal, created.employeeSessionId)
    await expectRevokedAfterAwait(pending, gate, disablePrincipal)
    expect(sessionRow(storage, created.employeeSessionId)).toEqual(before)
  })

  it('TEST-OMU-095: reconcile 在 session/list await 后停止 openNative 并禁止 UPDATE', async () => {
    const { storage, sessions, principal, runtime, disablePrincipal } = fixture()
    const created = await sessions.createSession(principal)
    runtime.restart('generation-2')
    const before = sessionRow(storage, created.employeeSessionId)!
    const gate = gateAfterRpc(runtime, 'session/list')
    const pending = sessions.reconcileSession(principal, created.employeeSessionId)
    await expectRevokedAfterAwait(pending, gate, disablePrincipal)
    expect(sessionRow(storage, created.employeeSessionId)).toEqual(before)
    expect(runtime.calls.filter(call => call.method === 'session/create')).toHaveLength(1)
  })

  it('TEST-OMU-096: replaceRecoveredSession 在原生创建 await 后禁止跨身份 UPDATE', async () => {
    const { storage, sessions, principal, runtime, disablePrincipal } = fixture()
    const created = await sessions.createSession(principal)
    const before = sessionRow(storage, created.employeeSessionId)!
    const gate = gateAfterRpc(runtime, 'session/create')
    const pending = sessions.replaceRecoveredSession(principal, created.employeeSessionId)
    await expectRevokedAfterAwait(pending, gate, disablePrincipal)
    expect(sessionRow(storage, created.employeeSessionId)).toEqual(before)
  })

  it('TEST-OMU-097: adoptHarnessSession 在工作区 await 后禁止 INSERT', async () => {
    const { storage, owners, sessions, principal, runtime, disablePrincipal } = fixture()
    const created = await sessions.createSession(principal)
    storage.prepare('DELETE FROM boss_agent_owner_employee_sessions WHERE employee_session_id=?')
      .run(created.employeeSessionId)
    const adopting = new OwnerSessionAdapter(storage, owners, runtime)
    const gate = gateAfterRpc(runtime, 'workspace/create')
    const pending = adopting.adoptHarnessSession(principal, created.sessionId)
    await expectRevokedAfterAwait(pending, gate, disablePrincipal)
    expect(storage.prepare('SELECT COUNT(*) AS count FROM boss_agent_owner_employee_sessions').get())
      .toMatchObject({ count: 0 })
  })

  it.each([
    { mode: 'archive' as const },
    { mode: 'unarchive' as const },
  ])('TEST-OMU-098$mode: session/list 后禁用，阻止第二个原生$mode RPC 与本地写入', async ({ mode }) => {
    const { storage, sessions, principal, runtime, disablePrincipal } = fixture()
    const created = await sessions.createSession(principal)
    const archivedAt = mode === 'unarchive' ? '2026-12-03T00:30:00.000Z' : null
    if (archivedAt) {
      storage.prepare('UPDATE boss_agent_owner_employee_sessions SET archived_at=? WHERE employee_session_id=?')
        .run(archivedAt, created.employeeSessionId)
    }
    const before = sessionRow(storage, created.employeeSessionId)!
    // 屏障必须设在第一个 session/list 返回后。设在 $method 返回后只能证明
    // 本地 archived_at 被拒绝，不能证明禁用后第二个原生写 RPC 未发出。
    const gate = gateAfterRpc(runtime, 'session/list')
    const pending = mode === 'archive'
      ? sessions.archiveSession(principal, created.employeeSessionId)
      : sessions.unarchiveSession(principal, created.employeeSessionId)
    await expectRevokedAfterAwait(pending, gate, disablePrincipal)
    expect(vi.mocked(runtime.rpc).mock.calls.map(([rpcMethod]) => rpcMethod)).toEqual(['session/list'])
    expect(sessionRow(storage, created.employeeSessionId)).toEqual(before)
  })

  it.each([
    { mode: 'archive' as const, method: 'workspace/archiveSession' },
    { mode: 'unarchive' as const, method: 'workspace/unarchiveSession' },
  ])('TEST-OMU-108$mode: 第二 RPC 凭据等待后撤权，发送前 guard 阻止 upstream 调用', async ({ mode, method }) => {
    const { storage, sessions, principal, runtime, disablePrincipal } = fixture()
    const created = await sessions.createSession(principal)
    if (mode === 'unarchive') {
      storage.prepare('UPDATE boss_agent_owner_employee_sessions SET archived_at=? WHERE employee_session_id=?')
        .run('2026-12-03T00:30:00.000Z', created.employeeSessionId)
    }
    const before = sessionRow(storage, created.employeeSessionId)!
    const gate = gateBeforeForward(runtime, method)
    const pending = mode === 'archive'
      ? sessions.archiveSession(principal, created.employeeSessionId)
      : sessions.unarchiveSession(principal, created.employeeSessionId)
    await gate.entered
    expect(disablePrincipal()).toEqual({ ok: true })
    gate.release()
    await expect(pending).rejects.toThrow('owner-current-principal-required')
    expect(runtime.calls.filter(call => call.method === method)).toHaveLength(0)
    expect(sessionRow(storage, created.employeeSessionId)).toEqual(before)
  })

  it('TEST-OMU-108title: 标题容错不得吞掉底层发送前撤权拒绝', async () => {
    const { sessions, principal, runtime, disablePrincipal } = fixture()
    const created = await sessions.createSession(principal)
    const renamesBefore = runtime.calls.filter(call => call.method === 'workspace/rename').length
    const gate = gateBeforeForward(runtime, 'workspace/rename')
    const normalize = (sessions as unknown as {
      normalizeOwnerWorkspaceTitle(value: OwnerPrincipal, workspaceId: string): Promise<void>
    }).normalizeOwnerWorkspaceTitle(principal, created.workspaceId)
    await gate.entered
    expect(disablePrincipal()).toEqual({ ok: true })
    gate.release()
    await expect(normalize).rejects.toThrow('owner-current-principal-required')
    expect(runtime.calls.filter(call => call.method === 'workspace/rename')).toHaveLength(renamesBefore)
  })
})

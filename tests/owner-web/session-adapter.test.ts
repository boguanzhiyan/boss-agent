import { chmodSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { OWNER_CONFIRMATION_ACTION, type HumanOwnerActor, type OwnerPrincipal } from '@boss-agent/contracts'
import { OwnerService, OwnerSessionAdapter } from '@boss-agent/owner-web'
import { BossAgentStorage } from '@boss-agent/storage'
import { loadMigrations } from '@boss-agent/storage/migrations'
import { FakeHarnessRuntime } from '../helpers/fake-harness-runtime.js'

const migrationsDir = fileURLToPath(new URL('../../storage/migrations/', import.meta.url))
const directories: string[] = []
const stores: BossAgentStorage[] = []

afterEach(() => {
  while (stores.length) stores.pop()!.close()
  while (directories.length) rmSync(directories.pop()!, { recursive: true, force: true })
})

function fixture(tenantId = 'tenant-a') {
  const directory = mkdtempSync(join(tmpdir(), 'boss-agent-owner-sessions-'))
  directories.push(directory)
  let now = new Date('2026-11-10T12:00:00.000Z')
  const storage = BossAgentStorage.open(join(directory, 'owner.db'))
  stores.push(storage)
  storage.runMigrations(loadMigrations(migrationsDir))
  const owners = new OwnerService(storage, { now: () => now })
  const initialized = owners.initializeOwner(tenantId, 'owner-a')
  owners.changePassword(tenantId, 'owner-a', initialized.initialPassword, 'new-owner-password')
  const principal: OwnerPrincipal = { tenantId, userId: 'owner-a', role: 'admin' }
  const actor: HumanOwnerActor = { kind: 'human-owner', channel: 'owner-ui', sessionId: 'login-session-a' }
  owners.createEmployee(principal, {
    employeeId: 'analyst', name: 'Analyst', persona: 'Read only', skills: ['analysis'],
    tools: ['connection.query', 'data.analyze'], scopes: ['metrics:read'], idempotencyKey: 'create-analyst',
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
    actor, idempotencyKey: 'publish-analyst',
  })
  const runtimeHome = join(directory, 'harness-home')
  mkdirSync(runtimeHome, { recursive: true, mode: 0o700 })
  const runtime = new FakeHarnessRuntime(runtimeHome, {
    runtimeGeneration: 'generation-1', authority: '127.0.0.1:3000',
    profileVersion: 'owner-v1', harnessCommit: '46a7f68',
  })
  const sessions = new OwnerSessionAdapter(storage, owners, runtime, { now: () => now, ticketTtlMs: 60_000 })
  return {
    directory, storage, owners, principal, actor, runtime, sessions,
    setNow: (value: Date) => { now = value },
  }
}

describe('OwnerSessionAdapter', () => {
  it('projects a published employee onto one stable preset and fences session ownership', async () => {
    const { storage, sessions, principal, runtime } = fixture()
    const projected = await sessions.projectEmployee(principal, {
      employeeDefinitionId: 'analyst', employeeDefinitionVersion: 1,
    })
    expect(projected.presetId).toBe('owner-stable')
    const created = await sessions.createSession(principal, {
      employeeDefinitionId: 'analyst', employeeDefinitionVersion: 1,
      tenantId: 'forged-tenant',
    } as never)
    expect(created).toMatchObject({
      employeeDefinitionId: 'analyst', employeeDefinitionVersion: 1,
      presetId: 'owner-stable', runtimeGeneration: 'generation-1', state: 'active',
    })
    expect(created.workspaceId).not.toBe('workspace-owner')
    expect(sessions.listSessions(principal)).toEqual([created])
    expect(runtime.calls.filter((call) => call.method === 'agentPresets/list')).toHaveLength(1)
    expect(storage.prepare('SELECT preset_id,snapshot_json FROM boss_agent_owner_employee_projections').get())
      .toMatchObject({ preset_id: 'owner-stable' })
    expect(JSON.stringify(storage.prepare('SELECT snapshot_json FROM boss_agent_owner_employee_projections').get()))
      .toContain('Read only')
    expect(runtime.calls.some((call) => call.method === 'workspace/create'
      && String((call.args as { request?: { path?: string } }).request?.path)
        .includes('Boss Agent-AI-员工工作区/tenant-a/owner-a/Analyst'))).toBe(true)
    expect(runtime.calls.some((call) => call.method === 'workspace/rename'
      && (call.args as { request?: { title?: string } }).request?.title === 'AI 员工-Analyst')).toBe(true)
    expect(runtime.calls.some((call) => call.method === 'session/create'
      && JSON.stringify(call.args).includes('"cwd"'))).toBe(false)
    expect(sessions.assertCurrentSession(principal, created.employeeSessionId).tenant_id).toBe('tenant-a')
    expect(() => sessions.assertCurrentSession(
      { tenantId: 'tenant-b', userId: 'owner-b', role: 'admin' }, created.employeeSessionId,
    )).toThrow('owner-current-principal-required')
    expect(() => sessions.recoverBusinessTasks(principal, 'missing-session')).toThrow('session-ownership-denied')
  })

  it('reuses the newest blank session for the same principal, role, version and workspace', async () => {
    const { sessions, principal, runtime } = fixture()
    await sessions.projectEmployee(principal, {
      employeeDefinitionId: 'analyst', employeeDefinitionVersion: 1,
    })
    const input = {
      employeeDefinitionId: 'analyst', employeeDefinitionVersion: 1, reuseBlank: true as const,
    }
    const created = await sessions.createSession(principal, input)
    runtime.sessionMetadata.set(created.sessionId, { blank: true })

    const reused = await sessions.createSession(principal, input)

    expect(reused).toMatchObject({
      sessionId: created.sessionId, employeeSessionId: created.employeeSessionId,
      workspaceId: created.workspaceId,
    })
    expect(sessions.listSessions(principal)).toHaveLength(1)
    expect(runtime.created.size).toBe(1)
  })

  it.each([
    ['already has messages', { blank: false }],
    ['has unknown blank metadata', {}],
  ])('creates another session when the candidate %s', async (_label, metadata) => {
    const { sessions, principal, runtime } = fixture()
    await sessions.projectEmployee(principal, {
      employeeDefinitionId: 'analyst', employeeDefinitionVersion: 1,
    })
    const input = {
      employeeDefinitionId: 'analyst', employeeDefinitionVersion: 1, reuseBlank: true as const,
    }
    const created = await sessions.createSession(principal, input)
    runtime.sessionMetadata.set(created.sessionId, metadata)

    const next = await sessions.createSession(principal, input)

    expect(next.sessionId).not.toBe(created.sessionId)
    expect(next.employeeSessionId).not.toBe(created.employeeSessionId)
    expect(sessions.listSessions(principal)).toHaveLength(2)
  })

  it.each([
    ['employee version', 'employee_definition_version=2', 2],
    ['workspace', "workspace_id='other-workspace'", 2],
    ['owner', "user_id='other-user'", 1],
    ['tenant', "tenant_id='other-tenant'", 1],
  ])('does not reuse a blank session with a different %s', async (_label, assignment, visibleCount) => {
    const { sessions, principal, runtime, storage } = fixture()
    await sessions.projectEmployee(principal, {
      employeeDefinitionId: 'analyst', employeeDefinitionVersion: 1,
    })
    const input = {
      employeeDefinitionId: 'analyst', employeeDefinitionVersion: 1, reuseBlank: true as const,
    }
    const created = await sessions.createSession(principal, input)
    runtime.sessionMetadata.set(created.sessionId, { blank: true })
    storage.prepare(
      `UPDATE boss_agent_owner_employee_sessions SET ${assignment} WHERE employee_session_id=?`,
    ).run(created.employeeSessionId)

    const next = await sessions.createSession(principal, input)

    expect(next.sessionId).not.toBe(created.sessionId)
    expect(next.employeeSessionId).not.toBe(created.employeeSessionId)
    expect(sessions.listSessions(principal)).toHaveLength(visibleCount)
  })

  it('coalesces concurrent blank-session requests into one mapping', async () => {
    const { sessions, principal, runtime } = fixture()
    await sessions.projectEmployee(principal, {
      employeeDefinitionId: 'analyst', employeeDefinitionVersion: 1,
    })
    const input = {
      employeeDefinitionId: 'analyst', employeeDefinitionVersion: 1, reuseBlank: true as const,
    }
    const created = await sessions.createSession(principal, input)
    runtime.sessionMetadata.set(created.sessionId, { blank: true })

    const [first, second] = await Promise.all([
      sessions.createSession(principal, input),
      sessions.createSession(principal, input),
    ])

    expect(first.employeeSessionId).toBe(created.employeeSessionId)
    expect(second.employeeSessionId).toBe(created.employeeSessionId)
    expect(sessions.listSessions(principal)).toHaveLength(1)
    expect(runtime.created.size).toBe(1)
  })

  it('fences an old generation and reconciles only an existing native session', async () => {
    const { sessions, principal, runtime } = fixture()
    await sessions.projectEmployee(principal, { employeeDefinitionId: 'analyst', employeeDefinitionVersion: 1 })
    const created = await sessions.createSession(principal)
    runtime.restart('generation-2')
    // 2026-11-22 主用户裁决：列表不再投影 generation_fenced——状态标签退役，
    // 发消息层的 fail-closed 门禁保留（assertCurrentSession 仍拦旧代）。
    expect(sessions.listSessions(principal)[0]!.state).toBe('active')
    expect(() => sessions.assertCurrentSession(principal, created.sessionId)).toThrow('runtime-generation-fenced')
    const reconciled = await sessions.reconcileSession(principal, created.employeeSessionId)
    expect(runtime.calls.find((call) => call.method === 'session/list')?.args).toEqual({ _request: {} })
    expect(reconciled).toMatchObject({ runtimeGeneration: 'generation-2', state: 'reconciled' })
    expect(reconciled.sessionId).toBe(created.sessionId)
  })

  it('upgrades a session to the latest employee version while keeping its session id', async () => {
    const { sessions, principal, runtime, owners, actor } = fixture()
    await sessions.projectEmployee(principal, { employeeDefinitionId: 'analyst', employeeDefinitionVersion: 1 })
    const created = await sessions.createSession(principal)
    const draft = owners.updateEmployee(principal, {
      employeeId: 'analyst', resourceVersion: 1, name: 'Analyst', persona: 'Read only v2',
      skills: ['analysis'], tools: ['connection.query', 'data.analyze'], scopes: ['metrics:read'],
      idempotencyKey: 'update-analyst-v2',
    })
    const challenge = owners.requestConfirmation(principal, actor, {
      action: OWNER_CONFIRMATION_ACTION.publishEmployee,
      resourceId: 'analyst', resourceVersion: draft.version,
      params: { employeeId: 'analyst', version: draft.version, publish: true },
    })
    owners.approveConfirmation(principal, actor, challenge.confirmation.confirmationId, challenge.nonce)
    owners.publishEmployee(principal, {
      employeeId: 'analyst', resourceVersion: draft.version,
      confirmationId: challenge.confirmation.confirmationId, nonce: challenge.nonce,
      actor, idempotencyKey: 'publish-analyst-v2',
    })
    const upgraded = await sessions.upgradeSession(principal, created.employeeSessionId)
    expect(upgraded.employeeSessionId).toBe(created.employeeSessionId)
    expect(upgraded.employeeDefinitionVersion).toBe(2)
    expect(upgraded.previousSessionId).toBe(created.sessionId)
    expect(upgraded.sessionId).not.toBe(created.sessionId)
    expect(sessions.listSessions(principal)).toHaveLength(1)
    expect(sessions.projectionForSession(upgraded.sessionId).employeeDefinitionVersion).toBe(2)
    expect(runtime.created.has(upgraded.sessionId)).toBe(true)
  })

  it('keeps workspace selection attached across native session reuse and recovery', async () => {
    const { sessions, principal, runtime } = fixture()
    // R3 R-1 契约（TEST-OMU-084）：外部传入的 workspaceId 必须先归属本 Principal。
    // 先经无参创建取得本人托管工作区 id（持久化行进入归属集），再验证挂载/复用/
    // 恢复语义；本用例的保证对象是工作区选择随会话复用保持，不是授权判据，
    // 负向 403 由 gateway-capability-matrix TEST-OMU-081/084 专项承担。
    const seed = await sessions.createSession(principal)
    const ownedWorkspaceId = seed.workspaceId
    expect(ownedWorkspaceId).toBeTruthy()
    const created = await sessions.createSession(principal, { workspaceId: ownedWorkspaceId })
    const createdCall = runtime.calls
      .filter((call) => call.method === 'session/create')
      .find((call) => (call.args as { request: { sessionId: string } }).request.sessionId === created.sessionId)
    expect(createdCall?.args).toEqual({
      request: {
        sessionId: created.sessionId, workspaceId: ownedWorkspaceId, agentPreset: 'owner-stable',
      },
    })
    const reused = await sessions.createSession(principal, {
      sessionId: created.sessionId, workspaceId: ownedWorkspaceId,
    })
    expect(reused.employeeSessionId).toBe(created.employeeSessionId)
    expect(sessions.listSessions(principal)).toHaveLength(2)
    await expect(sessions.createSession(principal, {
      sessionId: 'unowned-session', workspaceId: ownedWorkspaceId,
    })).rejects.toThrow('session-ownership-denied')
    runtime.restart('generation-2')
    const reconciled = await sessions.createSession(principal, {
      sessionId: created.sessionId, workspaceId: ownedWorkspaceId,
    })
    expect(reconciled).toMatchObject({ runtimeGeneration: 'generation-2', state: 'reconciled' })
    expect(runtime.calls.filter((call) => call.method === 'session/create').at(-1)?.args).toEqual({
      request: {
        sessionId: created.sessionId, workspaceId: ownedWorkspaceId, agentPreset: 'owner-stable',
      },
    })
  })

  it('creates a workspace-bound default butler session and does not reuse legacy unbound sessions', async () => {
    const { sessions, principal, runtime, storage } = fixture()
    const legacy = storage.prepare(
      `INSERT INTO boss_agent_owner_employee_sessions
        (employee_session_id,harness_session_id,previous_harness_session_id,workspace_id,tenant_id,user_id,
         employee_definition_id,employee_definition_version,preset_id,runtime_generation,
         profile_version,harness_commit,state,created_at,updated_at)
       VALUES ('legacy-butler','legacy-native',NULL,NULL,'tenant-a','owner-a','ai-butler',2,
         'owner-stable','generation-1','owner-v1','46a7f68','active','2026-11-12T00:00:00.000Z','2026-11-12T00:00:00.000Z'),
       ('misbound-butler','misbound-native',NULL,'workspace-employee','tenant-a','owner-a','ai-butler',1,
         'owner-stable','generation-1','owner-v1','46a7f68','active','2026-11-13T00:00:00.000Z','2026-11-13T00:00:00.000Z')`,
    )
    legacy.run()
    const legacySessionId = 'legacy-native'
    const callCountBefore = runtime.calls.length
    await sessions.ensureButlerSession(principal)
    expect(runtime.calls.length).toBeGreaterThan(callCountBefore)
    const butler = (await sessions.currentButlerSession(principal))
    expect(butler).toMatchObject({ employeeDefinitionId: 'ai-butler', workspaceId: 'workspace-owner' })
    expect(butler.sessionId).not.toBe(legacySessionId)
    const stable = await sessions.currentButlerSession(principal)
    expect(stable.sessionId).toBe(butler.sessionId)
    await sessions.createSession(principal, {
      employeeDefinitionId: 'ai-butler', employeeDefinitionVersion: 1, workspaceId: 'workspace-owner',
    })
    const afterDuplicate = await sessions.currentButlerSession(principal)
    expect(afterDuplicate.sessionId).toBe(butler.sessionId)
  })

  it('keeps employee sessions usable when harness title normalization hits a global name conflict', async () => {
    const { sessions, principal, runtime } = fixture()
    await sessions.projectEmployee(principal, { employeeDefinitionId: 'analyst', employeeDefinitionVersion: 1 })
    runtime.failWorkspaceRenameCode = 'workspace/name-conflict'
    const created = await sessions.createSession(principal, {
      employeeDefinitionId: 'analyst', employeeDefinitionVersion: 1,
    })
    expect(created).toMatchObject({
      employeeDefinitionId: 'analyst',
      employeeDefinitionVersion: 1,
      state: 'active',
    })
    expect(created.workspaceId).toMatch(/^workspace-employee-/)
    expect(sessions.listSessions(principal)).toEqual([created])
    expect(runtime.calls.some((call) => call.method === 'session/create')).toBe(true)
  })

  it('reconciles the current butler session after a runtime restart and replaces lost native material', async () => {
    const { sessions, principal, runtime } = fixture()
    const created = await sessions.currentButlerSession(principal)
    runtime.restart('generation-2')
    const resumeProjections: string[] = []
    runtime.onSessionCreate = (sessionId) => {
      const projection = sessions.nativeRuntimeProjection(sessionId)
      if (projection) resumeProjections.push(projection.projection.employeeDefinitionId)
      expect(() => sessions.nativeRuntimeContext(sessionId)).toThrow('runtime-generation-fenced')
    }
    const reconciled = await sessions.currentButlerSession(principal)
    expect(resumeProjections).toEqual(['ai-butler'])
    runtime.onSessionCreate = undefined
    expect(reconciled.sessionId).toBe(created.sessionId)
    expect(reconciled).toMatchObject({ runtimeGeneration: 'generation-2', state: 'reconciled' })
    runtime.created.delete(created.sessionId)
    runtime.restart('generation-3')
    const replaced = await sessions.currentButlerSession(principal)
    expect(replaced.sessionId).not.toBe(created.sessionId)
    // 状态标签退役（2026-11-22 裁决）：换绑后统一 reconciled。
    expect(replaced).toMatchObject({ runtimeGeneration: 'generation-3', state: 'reconciled' })
  })

  it('TEST-OMU-022 keys Boss and employee workspace paths by tenant and principal', async () => {
    const first = fixture()
    const second = fixture('tenant-b')
    const third = fixture()
    const adminA = first.principal
    const adminB = second.principal
    const employeeWorkspaceId = (path: string) => path.includes('Boss Agent-AI-员工工作区')
      ? `workspace-employee:${path}`
      : undefined
    first.runtime.workspaceIdForPath = employeeWorkspaceId
    second.runtime.workspaceIdForPath = employeeWorkspaceId

    const bossA = await first.sessions.currentButlerSession(adminA)
    const bossB = await second.sessions.currentButlerSession(adminB)
    expect(bossA.workspaceId).toBe('workspace-owner')
    expect(bossB.workspaceId).toBe('workspace-owner')
    const bossPaths = first.runtime.calls
      .filter((call) => call.method === 'workspace/create')
      .map((call) => String((call.args as { request: { path: string } }).request.path))
    expect(bossPaths[0]).toContain('Boss Agent-租户工作区/tenant-a/owner-a/Boss Agent 默认工作区')
    expect(second.runtime.calls
      .filter((call) => call.method === 'workspace/create')
      .map((call) => String((call.args as { request: { path: string } }).request.path))[0])
      .toContain('Boss Agent-租户工作区/tenant-b/owner-a/Boss Agent 默认工作区')

    await first.sessions.projectEmployee(adminA, { employeeDefinitionId: 'analyst', employeeDefinitionVersion: 1 })
    await second.sessions.projectEmployee(adminB, { employeeDefinitionId: 'analyst', employeeDefinitionVersion: 1 })
    const employeeA = await first.sessions.createSession(adminA, {
      employeeDefinitionId: 'analyst', employeeDefinitionVersion: 1,
    })
    const employeeB = await second.sessions.createSession(adminB, {
      employeeDefinitionId: 'analyst', employeeDefinitionVersion: 1,
    })
    expect(employeeA.workspaceId).not.toBe(employeeB.workspaceId)
    expect(first.runtime.calls.some((call) => call.method === 'workspace/create'
      && String((call.args as { request?: { path?: string } }).request?.path)
        .includes('Boss Agent-AI-员工工作区/tenant-a/owner-a/Analyst'))).toBe(true)
    expect(second.runtime.calls.some((call) => call.method === 'workspace/create'
      && String((call.args as { request?: { path?: string } }).request?.path)
        .includes('Boss Agent-AI-员工工作区/tenant-b/owner-a/Analyst'))).toBe(true)
    expect(third.directory).not.toBe(first.directory)
  })

  it('TEST-OMU-023 rejects traversal segments and enforces 0700 workspace directories', async () => {
    const { sessions, principal } = fixture()
    const secureFixture = fixture()
    const { sessions: secureSessions } = secureFixture
    const securePrincipal = secureFixture.principal
    const traversalEmployee = fixture()
    const escapePrincipal = traversalEmployee.principal
    const escapeActor = traversalEmployee.actor
    const escapeOwners = traversalEmployee.owners
    escapeOwners.createEmployee(escapePrincipal, {
      employeeId: 'escape', name: '../../escape', persona: 'Read only', skills: ['analysis'],
      tools: ['connection.query', 'data.analyze'], scopes: ['metrics:read'], idempotencyKey: 'create-escape',
    })
    const escapeParams = { employeeId: 'escape', version: 1, publish: true }
    const escapeConfirmation = escapeOwners.requestConfirmation(escapePrincipal, escapeActor, {
      action: OWNER_CONFIRMATION_ACTION.publishEmployee,
      resourceId: 'escape', resourceVersion: 1, params: escapeParams,
    })
    escapeOwners.approveConfirmation(escapePrincipal, escapeActor, escapeConfirmation.confirmation.confirmationId, escapeConfirmation.nonce)
    escapeOwners.publishEmployee(escapePrincipal, {
      employeeId: 'escape', resourceVersion: 1,
      confirmationId: escapeConfirmation.confirmation.confirmationId, nonce: escapeConfirmation.nonce,
      actor: escapeActor, idempotencyKey: 'publish-escape',
    })
    await traversalEmployee.sessions.projectEmployee(escapePrincipal, { employeeDefinitionId: 'escape', employeeDefinitionVersion: 1 })
    const escaped = await traversalEmployee.sessions.createSession(escapePrincipal, {
      employeeDefinitionId: 'escape', employeeDefinitionVersion: 1,
    })
    expect(escaped.workspaceId).toMatch(/^workspace-employee-/)
    const path = traversalEmployee.runtime.calls
      .filter((call) => call.method === 'workspace/create')
      .map((call) => String((call.args as { request: { path: string } }).request.path))
      .find((candidate) => candidate.includes('Boss Agent-AI-员工工作区'))
    expect(path).toContain('Boss Agent-AI-员工工作区/tenant-a/owner-a/------escape')

    const forgedTenant = { ...principal, tenantId: '..' }
    const forgedUser = { ...principal, userId: 'a/b' }
    await expect(sessions.createSession(forgedTenant, {
      employeeDefinitionId: 'analyst', employeeDefinitionVersion: 1,
    })).rejects.toThrow('owner-current-principal-required')
    await expect(sessions.createSession(forgedUser, {
      employeeDefinitionId: 'analyst', employeeDefinitionVersion: 1,
    })).rejects.toThrow('owner-current-principal-required')
    await expect(secureSessions.currentButlerSession({ tenantId: '..', userId: 'owner-a', role: 'admin' }))
      .rejects.toThrow('owner-current-principal-required')
    await expect(secureSessions.currentButlerSession({ tenantId: 'tenant-a', userId: 'a/b', role: 'admin' }))
      .rejects.toThrow('owner-current-principal-required')

    const bossPath = join(secureFixture.directory, 'Boss Agent-租户工作区/tenant-a/owner-a/Boss Agent 默认工作区')
    mkdirSync(bossPath, { recursive: true, mode: 0o777 })
    chmodSync(bossPath, 0o777)
    await expect(secureSessions.currentButlerSession(securePrincipal)).rejects
      .toThrow('workspace-directory-permission-denied')
  })

  it('TEST-OMU-024 keeps old workspace mappings usable for resume and archive', async () => {
    const { sessions, principal, runtime, storage, owners, actor } = fixture()
    await sessions.projectEmployee(principal, {
      employeeDefinitionId: 'analyst', employeeDefinitionVersion: 1,
    }, { setDefault: false })
    storage.prepare(
      `INSERT INTO boss_agent_owner_employee_sessions
        (employee_session_id,harness_session_id,previous_harness_session_id,workspace_id,tenant_id,user_id,
         employee_definition_id,employee_definition_version,preset_id,runtime_generation,
         profile_version,harness_commit,state,created_at,updated_at)
       VALUES ('legacy-employee','legacy-native-session',NULL,'workspace-legacy','tenant-a','owner-a',
         'analyst',1,'owner-stable','generation-1','owner-v1','46a7f68','active',
         '2026-11-12T00:00:00.000Z','2026-11-12T00:00:00.000Z')`,
    ).run()
    runtime.created.add('legacy-native-session')
    const resumed = await sessions.resumeSession(principal, 'legacy-employee')
    expect(resumed.workspaceId).toBe('workspace-legacy')
    expect(resumed.sessionId).toBe('legacy-native-session')
    const archived = await sessions.archiveSession(principal, 'legacy-employee')
    expect(archived).toBeUndefined()
    expect(sessions.archiveState(principal)).toMatchObject({ archivedSessionIds: ['legacy-native-session'] })
    const unarchived = await sessions.unarchiveSession(principal, 'legacy-employee')
    expect(unarchived).toBeUndefined()
    expect(sessions.archiveState(principal).archivedSessionIds).toEqual([])
    expect(runtime.calls.some((call) => call.method === 'session/create'
      && JSON.stringify(call.args).includes('workspace-legacy'))).toBe(true)
  })

  it('TEST-OMU-025 caches boss workspaces per principal and generation', async () => {
    const { sessions, principal, runtime, owners } = fixture()
    const adminB: OwnerPrincipal = { tenantId: 'tenant-a', userId: 'owner-b', role: 'admin' }
    const issued = owners.createPrincipal(principal, { userId: 'owner-b', role: 'admin', displayName: 'Owner B' })
    owners.changePassword('tenant-a', 'owner-b', issued.initialPassword, 'owner-b-password-1')

    const workspaceA = await sessions.currentButlerSession(principal)
    await sessions.currentButlerSession(principal)
    const workspaceB = await sessions.currentButlerSession(adminB)
    expect(workspaceA.workspaceId).toBe('workspace-owner')
    expect(workspaceB.workspaceId).toBe('workspace-owner')
    const bossCreates = runtime.calls.filter((call) => call.method === 'workspace/create'
      && String((call.args as { request: { path: string } }).request.path).includes('Boss Agent 默认工作区'))
    expect(bossCreates).toHaveLength(2)
    const paths = bossCreates.map((call) => String((call.args as { request: { path: string } }).request.path))
    expect(paths[0]).toContain('/tenant-a/owner-a/')
    expect(paths[1]).toContain('/tenant-a/owner-b/')
    runtime.restart('generation-2')
    await sessions.currentButlerSession(principal)
    const afterRestart = runtime.calls.filter((call) => call.method === 'workspace/create'
      && String((call.args as { request: { path: string } }).request.path).includes('Boss Agent 默认工作区'))
    expect(afterRestart).toHaveLength(3)
  })

  it('auto-replaces lost native material without a user-visible recovery state', async () => {
    const { sessions, principal, runtime } = fixture()
    await sessions.projectEmployee(principal, { employeeDefinitionId: 'analyst', employeeDefinitionVersion: 1 })
    const created = await sessions.createSession(principal)
    runtime.created.clear()
    // 2026-11-22 主用户裁决：原生会话丢失不再卡 recovery_required 等显式替换，
    // reconcile 自动换绑新原生会话（业务数据在 boss_agent_tasks 从未删除）。
    const replaced = await sessions.reconcileSession(principal, created.employeeSessionId)
    expect(replaced.previousSessionId).toBe(created.sessionId)
    expect(replaced.sessionId).not.toBe(created.sessionId)
    expect(replaced.state).toBe('reconciled')
    expect(sessions.listSessions(principal)[0]!.state).not.toBe('recovery_required')
  })

  it('binds capability tickets to session turn call and generation and consumes them once', async () => {
    const { sessions, principal, runtime, setNow } = fixture()
    await sessions.projectEmployee(principal, { employeeDefinitionId: 'analyst', employeeDefinitionVersion: 1 })
    const created = await sessions.createSession(principal)
    const input = {
      employeeSessionId: created.employeeSessionId,
      turnRequestId: 'turn-1', runtimeCallId: 'call-1',
    }
    const issued = sessions.issueCapabilityTicket(principal, input)
    expect(sessions.authorizeCapabilityTicket(principal, { ticket: issued.ticket, ...input }))
      .toMatchObject({ runtimeGeneration: 'generation-1', runtimeCallId: 'call-1' })
    expect(() => sessions.authorizeCapabilityTicket(principal, { ticket: issued.ticket, ...input }))
      .toThrow('capability-ticket-replayed')
    const second = sessions.issueCapabilityTicket(principal, { ...input, runtimeCallId: 'call-2' })
    expect(() => sessions.authorizeCapabilityTicket(principal, {
      ticket: second.ticket, ...input, runtimeCallId: 'forged-call',
    })).toThrow('capability-ticket-binding-denied')
    runtime.restart('generation-2')
    expect(() => sessions.authorizeCapabilityTicket(principal, {
      ticket: second.ticket, ...input, runtimeCallId: 'call-2',
    })).toThrow('runtime-generation-fenced')
    await sessions.reconcileSession(principal, created.employeeSessionId)
    const third = sessions.issueCapabilityTicket(principal, { ...input, runtimeCallId: 'call-3' })
    setNow(new Date('2026-11-10T12:02:00.000Z'))
    expect(() => sessions.authorizeCapabilityTicket(principal, {
      ticket: third.ticket, ...input, runtimeCallId: 'call-3',
    })).toThrow('capability-ticket-expired')
  })

  it('fails closed when the native preset selection does not match', async () => {
    const { sessions, principal, runtime } = fixture()
    await sessions.projectEmployee(principal, { employeeDefinitionId: 'analyst', employeeDefinitionVersion: 1 })
    runtime.failPresetSelection = true
    await expect(sessions.createSession(principal)).rejects.toThrow('harness-stable-preset-select-failed')
    expect(sessions.listSessions(principal)).toEqual([])
  })

  // K2-EVAL-02 L1 回归：ensureButlerProjection 不得无条件覆写用户显式选择的
  // 默认员工。四条关键路径：无参创建、显式指定员工、默认缺失、defaults 指向
  // 已删除投影。
  function defaultsRow(storage: BossAgentStorage): { employee_definition_id: string; employee_definition_version: number } | undefined {
    return storage.prepare<{ employee_definition_id: string; employee_definition_version: number }>(
      'SELECT employee_definition_id,employee_definition_version FROM boss_agent_owner_employee_defaults',
    ).get()
  }

  it('resolves a parameterless createSession to the explicitly projected employee', async () => {
    const { storage, sessions, principal } = fixture()
    await sessions.projectEmployee(principal, { employeeDefinitionId: 'analyst', employeeDefinitionVersion: 1 })
    expect(defaultsRow(storage)).toMatchObject({ employee_definition_id: 'analyst' })
    const created = await sessions.createSession(principal)
    expect(created).toMatchObject({ employeeDefinitionId: 'analyst', employeeDefinitionVersion: 1 })
    expect(defaultsRow(storage)).toMatchObject({ employee_definition_id: 'analyst', employee_definition_version: 1 })
  })

  it('does not rewrite defaults when the caller passes an explicit employee', async () => {
    const { storage, sessions, principal } = fixture()
    await sessions.projectEmployee(principal, { employeeDefinitionId: 'analyst', employeeDefinitionVersion: 1 })
    const created = await sessions.createSession(principal, {
      employeeDefinitionId: 'ai-butler', employeeDefinitionVersion: 1,
    })
    expect(created).toMatchObject({ employeeDefinitionId: 'ai-butler' })
    expect(defaultsRow(storage)).toMatchObject({ employee_definition_id: 'analyst' })
  })

  it('falls back to the butler only when defaults are missing', async () => {
    const { storage, sessions, principal } = fixture()
    const created = await sessions.createSession(principal)
    expect(created).toMatchObject({ employeeDefinitionId: 'ai-butler', employeeDefinitionVersion: 1 })
    expect(defaultsRow(storage)).toMatchObject({ employee_definition_id: 'ai-butler' })
  })

  it('falls back to the butler when defaults point at a deleted projection', async () => {
    const { storage, sessions, principal } = fixture()
    await sessions.projectEmployee(principal, { employeeDefinitionId: 'analyst', employeeDefinitionVersion: 1 })
    storage.prepare('DELETE FROM boss_agent_owner_employee_projections').run()
    const created = await sessions.createSession(principal)
    expect(created).toMatchObject({ employeeDefinitionId: 'ai-butler', employeeDefinitionVersion: 1 })
    expect(defaultsRow(storage)).toMatchObject({ employee_definition_id: 'ai-butler' })
  })
})

/**
 * R3 安全复审 F2/F3 收口：归属工作区集合（workspace/follow 过滤与外部
 * session/create 谓词的数据源）与托管根禁闭（外部 workspace/create 路径判定）。
 */
describe('TEST-OMU-080/081/082 托管工作区归属集合与根禁闭', () => {
  it('ownedWorkspaceIds 合并持久化会话行与进程内托管缓存', async () => {
    const { sessions, principal } = fixture()
    expect([...sessions.ownedWorkspaceIds(principal)]).toEqual([])
    const created = await sessions.createSession(principal)
    expect(created.workspaceId).toBeTruthy()
    const ids = [...sessions.ownedWorkspaceIds(principal)]
    // 持久化行与缓存指向同一 harness 工作区，集合去重后仅一个 id。
    expect(ids).toEqual([created.workspaceId])
  })

  it('ownedWorkspaceIds 跨 Principal 互斥，根禁闭按 Principal 分段', async () => {
    const { sessions, owners, storage, principal: principalA, directory } = fixture()
    const createdA = await sessions.createSession(principalA)

    // 同租户第二 Principal：经 OMU createPrincipal 建档并完成首登改密（assertActive 放行）。
    const provisioned = owners.createPrincipal(principalA, {
      userId: 'owner-b', role: 'member', displayName: 'Owner B',
    })
    owners.changePassword('tenant-a', 'owner-b', provisioned.initialPassword, 'owner-b-password')
    const principalB: OwnerPrincipal = { tenantId: 'tenant-a', userId: 'owner-b', role: 'member' }
    storage.prepare(
      `INSERT INTO boss_agent_owner_employee_sessions
        (employee_session_id,harness_session_id,previous_harness_session_id,workspace_id,tenant_id,user_id,
         employee_definition_id,employee_definition_version,preset_id,runtime_generation,
         profile_version,harness_commit,state,created_at,updated_at)
       VALUES ('es-b-1','hs-b-1',NULL,'workspace-b-only','tenant-a','owner-b','ai-butler',1,
         'owner-stable','generation-1','owner-v1','46a7f68','active',
         '2026-11-12T00:00:00.000Z','2026-11-12T00:00:00.000Z')`,
    ).run()

    const idsA = [...sessions.ownedWorkspaceIds(principalA)]
    const idsB = [...sessions.ownedWorkspaceIds(principalB)]
    expect(idsA).toEqual([createdA.workspaceId])
    expect(idsA).not.toContain('workspace-b-only')
    expect(idsB).toContain('workspace-b-only')
    expect(idsB).not.toContain(createdA.workspaceId)

    // 根禁闭同步按 Principal 分段：B 的托管根不接受 A 的 boss 目录，反之亦然。
    const bossA = join(directory, 'Boss Agent-租户工作区', 'tenant-a', 'owner-a', 'Boss Agent 默认工作区')
    const bossB = join(directory, 'Boss Agent-租户工作区', 'tenant-a', 'owner-b', 'Boss Agent 默认工作区')
    expect(sessions.isManagedWorkspacePath(principalB, bossA)).toBe(false)
    expect(sessions.isManagedWorkspacePath(principalB, bossB)).toBe(true)
    expect(sessions.isManagedWorkspacePath(principalA, bossB)).toBe(false)
  })

  it('isManagedWorkspacePath 仅接受本 Principal 两个托管根内路径', () => {
    const { sessions, principal, directory } = fixture()
    const boss = join(directory, 'Boss Agent-租户工作区', 'tenant-a', 'owner-a', 'Boss Agent 默认工作区')
    const employee = join(directory, 'Boss Agent-AI-员工工作区', 'tenant-a', 'owner-a', 'Analyst')
    const escape = join(
      directory, 'Boss Agent-租户工作区', 'tenant-a', 'owner-a', '..', '..', 'tenant-b', 'owner-b', 'x',
    )
    const siblingUser = join(directory, 'Boss Agent-租户工作区', 'tenant-a', 'owner-b', 'x')
    expect(sessions.isManagedWorkspacePath(principal, boss)).toBe(true)
    expect(sessions.isManagedWorkspacePath(principal, employee)).toBe(true)
    expect(sessions.isManagedWorkspacePath(principal, escape)).toBe(false)
    expect(sessions.isManagedWorkspacePath(principal, siblingUser)).toBe(false)
    expect(sessions.isManagedWorkspacePath(principal, '/etc/passwd')).toBe(false)
    expect(sessions.isManagedWorkspacePath(principal, '')).toBe(false)
    expect(sessions.isManagedWorkspacePath(principal, undefined)).toBe(false)
    expect(sessions.isManagedWorkspacePath(principal, 42)).toBe(false)
  })
})

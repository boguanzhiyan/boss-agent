import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import {
  Agent,
  createServer,
  request as httpRequest,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type Server,
} from 'node:http'
import { createRequire } from 'node:module'
import { afterEach, describe, expect, it } from 'vitest'
import { OWNER_CONFIRMATION_ACTION } from '@boss-agent/contracts'
import { CredentialVault } from '@boss-agent/credential-vault'
import { OwnerReadOnlyService } from '@boss-agent/capability-api/lib/owner-readonly.js'
import {
  BUILTIN_SKILL_PACKAGES,
  OwnerConnectionService,
  OwnerGateway,
  OwnerNativeToolService,
  OwnerOperationJournal,
  OwnerService,
  OwnerSessionAdapter,
  ReadOnlyConnectionExecutor,
  SkillSourceImporter,
} from '@boss-agent/owner-web'
import { computeIntegrity, SkillService, type SkillFile } from '@boss-agent/skills'
import { BossAgentStorage } from '@boss-agent/storage'
import { loadMigrations } from '@boss-agent/storage/migrations'
import { FakeHarnessRuntime } from '../helpers/fake-harness-runtime.js'
import { FakeKms } from '../helpers/fake-kms.js'

// ws 仅从 owner-web 应用的依赖树可解析（仓库根未直接依赖），与矩阵测试同口径加载。
const require = createRequire(import.meta.url)
const wsModule = require('../../apps/owner-web/node_modules/ws') as typeof import('ws')
  & { default?: typeof import('ws') }
const ws = wsModule.default ?? wsModule
const { WebSocket, WebSocketServer } = ws
const migrationsDir = fileURLToPath(new URL('../../storage/migrations/', import.meta.url))
const directories: string[] = []
const cleanups: Array<() => void | Promise<void>> = []
const upstreamServers: Array<{ close(): void }> = []

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!()
  for (const server of upstreamServers.splice(0)) server.close()
  while (directories.length) rmSync(directories.pop()!, { recursive: true, force: true })
})

interface HandoffBodyDescriptor {
  readonly state: 'absent' | 'opaque' | 'malformed'
  readonly expiresAt: string | null
}

/** Inspect only the response-body envelope; never print the nonce. */
function handoffBodyDescriptor(body: Record<string, unknown>): HandoffBodyDescriptor {
  const handoff = body.handoff
  if (typeof handoff !== 'object' || handoff === null) return { state: 'absent', expiresAt: null }
  const value = handoff as Record<string, unknown>
  return {
    state: typeof value.nonce === 'string' && /^[A-Za-z0-9_-]{43}$/u.test(value.nonce)
      ? 'opaque' : 'malformed',
    expiresAt: typeof value.expiresAt === 'string' ? value.expiresAt : null,
  }
}

async function fixture(localSetup?: 'enabled' | 'disabled') {
  const directory = mkdtempSync(join(tmpdir(), 'boss-agent-owner-gateway-'))
  directories.push(directory)
  const businessPath = join(directory, 'owner.db')
  const storage = BossAgentStorage.open(businessPath)
  storage.runMigrations(loadMigrations(migrationsDir))
  const owners = new OwnerService(storage)
  const initialized = owners.initializeOwner('tenant-a', 'owner-a')
  const otherInitial = owners.initializeOwner('tenant-b', 'owner-b')
  owners.changePassword('tenant-b', 'owner-b', otherInitial.initialPassword, 'other-owner-password')
  // TASK-07：SessionAdapter 以 dirname(runtime.home) 为工作区根，home 必须嵌套在
  // 用例独占临时目录内，生成的 Boss Agent-租户工作区/Boss Agent-AI-员工工作区 才不会落到共享 OS 临时目录。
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
    owners, vault, new ReadOnlyConnectionExecutor({ sqliteRoots: [directory] }),
    journal, { sqliteRoots: [directory] },
  )
  const analysis = new OwnerReadOnlyService(storage, owners, sessions, connections, journal)
  const nativeTools = new OwnerNativeToolService(sessions, analysis, owners, connections)
  const localOwner = localSetup && owners.initializeOwner('tenant-local', 'owner')
  const gateway = new OwnerGateway(storage, {
    owners, connections, sessions, runtime, analysis, capabilities: analysis, nativeTools,
  }, {
    toolBridgeToken: 'synthetic-native-bridge-token-abcdefghijklmnopqrstuvwxyz-1234567890',
    showInitialLogin: localSetup === 'enabled' && !!localOwner && owners.hasInitialPassword(localOwner.initialPassword),
  })
  const origin = await gateway.listen()
  cleanups.push(async () => {
    await gateway.close()
    vault.close()
    storage.close()
  })

  async function request(
    path: string,
    options: {
      method?: string
      body?: unknown
      cookie?: string
      csrf?: string
      origin?: string
      host?: string
      contentType?: string
      authorization?: string
      signal?: AbortSignal
    } = {},
  ) {
    return fetch(`${origin}${path}`, {
      method: options.method ?? 'GET',
      headers: {
        ...options.body === undefined ? {} : {
          'content-type': options.contentType ?? 'application/json',
        },
        ...(options.body !== undefined && options.authorization === undefined) || options.origin !== undefined ? {
          origin: options.origin ?? origin,
        } : {},
        ...options.cookie ? { cookie: options.cookie } : {},
        ...options.csrf ? { 'x-boss-agent-csrf': options.csrf } : {},
        ...options.host ? { host: options.host } : {},
        ...options.authorization ? { authorization: options.authorization } : {},
      },
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
      redirect: 'manual',
      signal: options.signal,
    })
  }

  async function login(tenantId = 'tenant-a', userId = 'owner-a', password = initialized.initialPassword) {
    const response = await request('/login', {
      method: 'POST', body: { tenantId, userId, password },
    })
    const body = await response.json() as Record<string, unknown>
    const setCookieEntries = (response.headers as Headers & { getSetCookie?: () => string[] })
      .getSetCookie?.() ?? [response.headers.get('set-cookie') ?? '']
    const setCookie = setCookieEntries.join('; ')
    const session = /boss-agent-session=([^;]+)/u.exec(setCookie)?.[1]
    const csrfCookie = /boss-agent-csrf=([^;]+)/u.exec(setCookie)?.[1]
    return {
      response, body, session, csrfCookie,
      handoffDescriptor: handoffBodyDescriptor(body),
      cookie: session && csrfCookie ? `boss-agent-session=${session}; boss-agent-csrf=${csrfCookie}` : '',
      csrf: String(body.csrf ?? ''),
    }
  }

  async function rpc(
    auth: { cookie: string; csrf: string },
    method: string,
    args: Record<string, unknown> = {},
    owner = true,
  ) {
    const body = owner
      ? { payload: { args } }
      : { type: 'client-request', rpcId: `call-${method}`, method, payload: { args } }
    const response = await request(`/api/${owner ? 'boss-agent/owner/' : ''}${method}`, {
      method: 'POST', body, cookie: auth.cookie, csrf: auth.csrf,
    })
    return { response, body: await response.json() as Record<string, any> }
  }

  return {
    directory, businessPath, storage, owners, connections, sessions, analysis,
    initialized, localOwner, runtime, gateway, origin, request, login, rpc,
  }
}

/**
 * 多来源技能导入 RPC 夹具：沿用 fixture 的登录/会话装配，额外挂载真实
 * SkillService（同库迁移 + 独立包存储）与指向临时包目录的 SkillSourceImporter。
 */
async function skillImportFixture(options: { withBuiltinSkills?: boolean } = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'boss-agent-owner-skill-import-'))
  directories.push(directory)
  const businessPath = join(directory, 'owner.db')
  const storage = BossAgentStorage.open(businessPath)
  storage.runMigrations(loadMigrations(migrationsDir))
  const skills = new SkillService({
    storage,
    storeRoot: join(directory, 'skill-store'),
    ...(options.withBuiltinSkills === true ? { builtin: BUILTIN_SKILL_PACKAGES } : {}),
  })
  const owners = new OwnerService(storage)
  const initialized = owners.initializeOwner('tenant-a', 'owner-a')
  owners.initializeOwner('tenant-b', 'owner-b')
  // TASK-07：SessionAdapter 以 dirname(runtime.home) 为工作区根，home 必须嵌套在
  // 用例独占临时目录内，生成的 Boss Agent-租户工作区/Boss Agent-AI-员工工作区 才不会落到共享 OS 临时目录。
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
    owners, vault, new ReadOnlyConnectionExecutor({ sqliteRoots: [directory] }),
    journal, { sqliteRoots: [directory] },
  )
  const analysis = new OwnerReadOnlyService(storage, owners, sessions, connections, journal)
  const nativeTools = new OwnerNativeToolService(sessions, analysis, owners, connections)
  const importRoot = join(directory, 'imports')
  mkdirSync(importRoot, { recursive: true })
  const toolBridgeToken = 'synthetic-native-bridge-token-abcdefghijklmnopqrstuvwxyz-1234567890'
  const gateway = new OwnerGateway(storage, {
    owners, connections, sessions, runtime, analysis, capabilities: analysis, nativeTools, skills,
  }, {
    toolBridgeToken,
    skillImportRoot: importRoot,
    skillImporter: new SkillSourceImporter({
      localRoot: importRoot,
      enableSecurityScan: false,
      commandTemplates: [{
        id: 'generate-demo',
        label: '生成演示技能包',
        argv: ['/usr/bin/true', '{{profile}}'],
        args: { profile: { type: 'enum', values: ['demo'] } },
      }],
    }),
  })
  const origin = await gateway.listen()
  cleanups.push(async () => {
    await gateway.close()
    vault.close()
    storage.close()
  })

  async function request(path: string, options: {
    method?: string
    body?: unknown
    cookie?: string
    csrf?: string
    origin?: string
  } = {}) {
    return fetch(`${origin}${path}`, {
      method: options.method ?? 'GET',
      headers: {
        ...options.body === undefined ? {} : { 'content-type': 'application/json' },
        ...options.origin !== undefined || options.body !== undefined ? { origin: options.origin ?? origin } : {},
        ...options.cookie ? { cookie: options.cookie } : {},
        ...options.csrf ? { 'x-boss-agent-csrf': options.csrf } : {},
      },
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
      redirect: 'manual',
    })
  }

  async function login(tenantId = 'tenant-a', userId = 'owner-a', password = initialized.initialPassword) {
    const response = await request('/login', {
      method: 'POST', body: { tenantId, userId, password },
    })
    const body = await response.json() as Record<string, unknown>
    const entries = (response.headers as Headers & { getSetCookie?: () => string[] })
      .getSetCookie?.() ?? [response.headers.get('set-cookie') ?? '']
    const setCookie = entries.join('; ')
    const session = /boss-agent-session=([^;]+)/u.exec(setCookie)?.[1]
    const csrfCookie = /boss-agent-csrf=([^;]+)/u.exec(setCookie)?.[1]
    return {
      response, body,
      cookie: session && csrfCookie ? `boss-agent-session=${session}; boss-agent-csrf=${csrfCookie}` : '',
      csrf: String(body.csrf ?? ''),
    }
  }

  async function rpc(
    auth: { cookie: string; csrf: string },
    method: string,
    args: Record<string, unknown> = {},
  ) {
    const response = await request(`/api/boss-agent/owner/${method}`, {
      method: 'POST',
      body: { payload: { args } },
      cookie: auth.cookie,
      csrf: auth.csrf,
    })
    return { response, body: await response.json() as Record<string, any> }
  }

  function writePackage(directoryName: string, name = 'boss-agent-import-demo', description = '受控导入测试包'): void {
    const packageDir = join(importRoot, directoryName)
    const body = `---\nname: ${name}\ndescription: ${description}\n---\n\n演示技能正文。\n`
    const files: SkillFile[] = [{ path: 'SKILL.md', bytes: Buffer.from(body, 'utf8') }]
    mkdirSync(packageDir, { recursive: true })
    writeFileSync(join(packageDir, 'SKILL.md'), body)
    writeFileSync(join(packageDir, 'skill.json'), JSON.stringify({
      skillId: name, name, version: '1.0.0', publisher: 'boss-agent-test', description,
      displayName: '导入演示', integrity: computeIntegrity(files),
      createdAt: '2026-11-28T00:00:00.000Z',
      requires: { capabilities: ['knowledge.read'] },
    }))
  }

  return {
    directory, storage, skills, owners, initialized, gateway, importRoot, request, login, rpc, writePackage,
    origin, sessions, toolBridgeToken,
    async authenticated() {
      const auth = await login()
      const changed = await rpc(auth, 'password/change', {
        currentPassword: initialized.initialPassword, nextPassword: 'new-owner-password',
      })
      expect(changed.response.status).toBe(200)
      return auth
    },
  }
}

function skillRows(storage: BossAgentStorage, tenantId: string): Array<Record<string, unknown>> {
  return storage.prepare('SELECT tenant_id, name, skill_id, version FROM boss_agent_skills WHERE tenant_id=?')
    .all(tenantId) as Array<Record<string, unknown>>
}

function skillImportAudits(storage: BossAgentStorage): Array<Record<string, unknown>> {
  return storage.prepare(
    "SELECT tenant, subject, tool_name, arguments_snapshot FROM boss_agent_audit_events WHERE tool_name='boss_agent_owner_skill.import' ORDER BY seq",
  ).all() as Array<Record<string, unknown>>
}

async function approvedSkillImport(
  f: Awaited<ReturnType<typeof skillImportFixture>>,
  auth: { cookie: string; csrf: string },
  preview: Record<string, any>,
) {
  const previewDigest = preview.contentDigest
  const requestFingerprint = preview.requestFingerprint
  const requested = await f.rpc(auth, 'confirmation/request', {
    action: OWNER_CONFIRMATION_ACTION.importSkill,
    resourceId: requestFingerprint,
    resourceVersion: 1,
    // 与 Gateway.consumeConfirmationForSkillImport 的 params 保持一致：
    // 生产前端额外带 name/version/sourceLabel/requires，会触发 snapshot-mismatch。
    params: { previewDigest, requestFingerprint },
  })
  expect(requested.response.status, JSON.stringify(requested.body)).toBe(200)
  const challenge = requested.body.result.value
  const approved = await f.rpc(auth, 'confirmation/approve', {
    confirmationId: challenge.confirmation.confirmationId,
    nonce: challenge.nonce,
  })
  expect(approved.response.status).toBe(200)
  return {
    confirmationId: challenge.confirmation.confirmationId,
    nonce: challenge.nonce,
    requestFingerprint,
  }
}

describe('OwnerGateway skill import over HTTP RPC', () => {
  it('reports local import sources without leaking paths or argv', async () => {
    const f = await skillImportFixture()
    const auth = await f.authenticated()
    const result = await f.rpc(auth, 'skill/import-sources')
    expect(result.response.status).toBe(200)
    expect(result.body.result.value).toMatchObject({
      localConfigured: true,
      commandTemplates: [{ id: 'generate-demo', label: '生成演示技能包' }],
    })
    expect(result.body.result.value.commandTemplates[0]).not.toHaveProperty('argv')
    const serialized = JSON.stringify(result.body.result.value)
    expect(serialized).not.toContain(f.importRoot)
    expect(serialized).not.toContain('/usr/bin/true')
  })

  it('serves office skill content to Boss Agent only while its employee switch is active', async () => {
    const f = await skillImportFixture({ withBuiltinSkills: true })
    const auth = await f.authenticated()
    const opened = await f.rpc(auth, 'butler/session')
    expect(opened.response.status, JSON.stringify(opened.body)).toBe(200)
    const sessionId = opened.body.result.value.sessionId as string

    const readContent = async () => {
      const response = await fetch(`${f.origin}/internal/boss-agent/runtime/skill-content`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${f.toolBridgeToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ sessionId, name: 'boss-agent-meeting-minutes' }),
      })
      expect(response.status).toBe(200)
      return (await response.json() as {
        result: { ok: true; value: { available: boolean; content?: string; version?: string } }
      }).result.value
    }

    await expect(readContent()).resolves.toMatchObject({
      available: true, version: '1.0.0', content: expect.stringContaining('# 会议纪要整理'),
    })
    const disabled = await f.rpc(auth, 'authorization/skill', {
      employeeId: 'ai-butler', skill: 'boss-agent-meeting-minutes', active: false,
    })
    expect(disabled.response.status, JSON.stringify(disabled.body)).toBe(200)
    await expect(readContent()).resolves.toEqual({ available: false })
  })

  it('previews a local package without installing it', async () => {
    const f = await skillImportFixture()
    const auth = await f.authenticated()
    f.writePackage('boss-agent-import-demo')
    const result = await f.rpc(auth, 'skill/import-preview', {
      sourceKind: 'local', directory: 'boss-agent-import-demo',
    })
    expect(result.response.status).toBe(200)
    expect(result.body.result.value).toMatchObject({
      sourceKind: 'local', name: 'boss-agent-import-demo', version: '1.0.0',
      requires: ['knowledge.read'],
    })
    expect(result.body.result.value.contentDigest).toMatch(/^[0-9a-f]{64}$/u)
    expect(result.body.result.value.requestFingerprint).toMatch(/^[0-9a-f]{64}$/u)
    expect(result.body.result.value.files).toContain('SKILL.md')
    expect((await f.rpc(auth, 'skill/list')).body.result.value).toEqual([])
    expect(skillRows(f.storage, 'tenant-a')).toEqual([])
  })

  it('rejects import without an approved confirmation and leaves no install', async () => {
    const f = await skillImportFixture()
    const auth = await f.authenticated()
    f.writePackage('boss-agent-import-demo')
    const preview = (await f.rpc(auth, 'skill/import-preview', {
      sourceKind: 'local', directory: 'boss-agent-import-demo',
    })).body.result.value
    const result = await f.rpc(auth, 'skill/import', {
      sourceKind: 'local', directory: 'boss-agent-import-demo',
      previewDigest: preview.contentDigest,
      requestFingerprint: preview.requestFingerprint,
      confirmationId: 'not-a-confirmation',
      nonce: 'not-a-nonce',
    })
    expect(result.response.status).toBe(403)
    expect(result.body.error.code).toBe('confirmation-required')
    expect((await f.rpc(auth, 'skill/list')).body.result.value).toEqual([])
    expect(skillRows(f.storage, 'tenant-a')).toEqual([])
  })

  it('installs an approved import, activates it, and audits sourceKind local', async () => {
    const f = await skillImportFixture()
    const auth = await f.authenticated()
    f.writePackage('boss-agent-import-demo')
    const preview = (await f.rpc(auth, 'skill/import-preview', {
      sourceKind: 'local', directory: 'boss-agent-import-demo',
    })).body.result.value
    const args = { sourceKind: 'local', directory: 'boss-agent-import-demo' }
    const challenge = await approvedSkillImport(f, auth, preview)
    const result = await f.rpc(auth, 'skill/import', {
      ...args,
      previewDigest: preview.contentDigest,
      ...challenge,
    })
    expect(result.response.status, JSON.stringify(result.body)).toBe(200)
    expect(result.body.result.value).toMatchObject({
      name: 'boss-agent-import-demo', version: '1.0.0',
      sourceKind: 'local', idempotentReplay: false,
      installed: true, activated: true,
    })
    const skills = (await f.rpc(auth, 'skill/list')).body.result.value
    expect(skills).toMatchObject([{ name: 'boss-agent-import-demo', active: { version: '1.0.0', enabled: true } }])
    expect(skillRows(f.storage, 'tenant-a')).toHaveLength(1)
    expect(skillImportAudits(f.storage)).toMatchObject([{
      tenant: 'tenant-a',
      subject: 'owner-a',
      tool_name: 'boss_agent_owner_skill.import',
      arguments_snapshot: expect.stringContaining('"sourceKind":"local"'),
    }])
  })

  it('fails closed when the previewed package changes before install', async () => {
    const f = await skillImportFixture()
    const auth = await f.authenticated()
    f.writePackage('boss-agent-import-demo')
    const preview = (await f.rpc(auth, 'skill/import-preview', {
      sourceKind: 'local', directory: 'boss-agent-import-demo',
    })).body.result.value
    const args = { sourceKind: 'local', directory: 'boss-agent-import-demo' }
    const challenge = await approvedSkillImport(f, auth, preview)
    // 正文与清单 integrity 同步更新，包本身仍合法；摘要失配必须单独被拒。
    const mutatedBody = '---\nname: boss-agent-import-demo\ndescription: 受控导入测试包\n---\n\n被篡改的正文。\n'
    const packageDir = join(f.importRoot, 'boss-agent-import-demo')
    writeFileSync(join(packageDir, 'SKILL.md'), mutatedBody)
    const manifestPath = join(packageDir, 'skill.json')
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as Record<string, unknown>
    manifest['integrity'] = computeIntegrity([{ path: 'SKILL.md', bytes: Buffer.from(mutatedBody, 'utf8') }])
    writeFileSync(manifestPath, JSON.stringify(manifest))
    const stale = await f.rpc(auth, 'skill/import', {
      ...args,
      previewDigest: preview.contentDigest,
      ...challenge,
    })
    expect(stale.response.status).toBe(400)
    expect(stale.body.error.code).toBe('skill-preview-stale')
    expect(skillRows(f.storage, 'tenant-a')).toEqual([])
    expect(skillImportAudits(f.storage)).toEqual([])
  })

  it('rejects import when the request differs from the confirmation snapshot', async () => {
    const f = await skillImportFixture()
    const auth = await f.authenticated()
    f.writePackage('boss-agent-import-demo', 'boss-agent-import-demo', '受控导入测试包')
    f.writePackage('boss-agent-import-other', 'boss-agent-import-other', '受控导入测试包')
    const previewOriginal = (await f.rpc(auth, 'skill/import-preview', {
      sourceKind: 'local', directory: 'boss-agent-import-demo',
    })).body.result.value
    const previewOther = (await f.rpc(auth, 'skill/import-preview', {
      sourceKind: 'local', directory: 'boss-agent-import-other',
    })).body.result.value
    const challenge = await approvedSkillImport(f, auth, previewOriginal)
    const swapped = await f.rpc(auth, 'skill/import', {
      sourceKind: 'local',
      directory: 'boss-agent-import-other',
      previewDigest: previewOther.contentDigest,
      requestFingerprint: previewOther.requestFingerprint,
      ...challenge,
    })
    expect(swapped.response.status).toBe(400)
    expect(swapped.body.error.code).toBe('confirmation-snapshot-mismatch')
    expect(skillRows(f.storage, 'tenant-a')).toEqual([])
    expect(skillImportAudits(f.storage)).toEqual([])
  })

  it('ignores forged tenantId and actor arguments on the owner import RPC', async () => {
    const f = await skillImportFixture()
    const auth = await f.authenticated()
    f.writePackage('boss-agent-import-demo')
    const preview = (await f.rpc(auth, 'skill/import-preview', {
      sourceKind: 'local', directory: 'boss-agent-import-demo',
    })).body.result.value
    const args = { sourceKind: 'local', directory: 'boss-agent-import-demo' }
    const challenge = await approvedSkillImport(f, auth, preview)
    const result = await f.rpc(auth, 'skill/import', {
      ...args,
      previewDigest: preview.contentDigest,
      ...challenge,
      tenantId: 'tenant-b',
      userId: 'owner-b',
      actor: { kind: 'model', sessionId: 'forged' },
    })
    expect(result.response.status).toBe(200)
    expect(result.body.result.value).toMatchObject({ sourceKind: 'local', installed: true })
    expect(skillRows(f.storage, 'tenant-a')).toHaveLength(1)
    expect(skillRows(f.storage, 'tenant-b')).toEqual([])
    expect(skillImportAudits(f.storage)).toMatchObject([{
      tenant: 'tenant-a', subject: 'owner-a',
    }])
  })
})

describe('Local owner setup', () => {
  const nextPassword = 'local-owner-test-password'
  const setup = { method: 'POST', body: { userId: 'owner', nextPassword } }

  it('requires the initial password even when the Docker welcome page is enabled', async () => {
    const { request, localOwner, storage, login, rpc, owners } = await fixture('enabled')
    const first = await (await request('/login')).text()
    expect(first).toContain('value="owner" readonly')
    expect(first).toContain('name="password"')
    expect(first).toContain('docker compose exec app cat /app/.runtime/data/initial-password.txt')
    expect(first).not.toContain(localOwner!.initialPassword)
    expect(first).not.toContain('/login/setup')
    for (const denied of [
      await request('/login/setup', setup),
      await request('/login', setup),
      await request('/login', { method: 'POST', body: { userId: 'owner', password: 'wrong' } }),
    ]) {
      expect(denied.ok).toBe(false)
      expect(denied.headers.has('set-cookie')).toBe(false)
    }
    expect(storage.prepare('SELECT * FROM boss_agent_owner_login_sessions').all()).toHaveLength(0)
    const auth = await login('tenant-local', 'owner', localOwner!.initialPassword)
    expect(auth.body.passwordChangeRequired).toBe(true)
    expect((await rpc(auth, 'connection/list')).response.status).toBe(403)
    const changed = await rpc(auth, 'password/change', { currentPassword: localOwner!.initialPassword, nextPassword })
    expect(changed.response.status).toBe(200)
    expect(owners.hasInitialPassword(localOwner!.initialPassword)).toBe(false)
    expect(await (await request('/login')).text()).not.toContain('initial-password.txt')
    expect((await login('tenant-local', 'owner', localOwner!.initialPassword)).response.ok).toBe(false)
    const regular = await request('/login', { method: 'POST', body: { userId: 'owner', password: nextPassword } })
    expect(await regular.json()).toMatchObject({ userId: 'owner', tenantId: 'tenant-local', passwordChangeRequired: false })
  })

  it('never enables setup for ordinary initial credentials without a local setup secret', async () => {
    const { request } = await fixture('disabled')
    expect(await (await request('/login')).text()).toContain('name="password"')
    expect((await request('/login/setup', setup)).status).toBe(401)
  })

  it('rejects the old bootstrap secret even when an admin reset requires another password change', async () => {
    const { request, owners, localOwner } = await fixture('enabled')
    const owner = owners.changePassword('tenant-local', 'owner', localOwner!.initialPassword, nextPassword).principal
    const admin = owners.createPrincipal(owner, { userId: 'second', role: 'admin' })
    const actor = owners.changePassword('tenant-local', 'second', admin.initialPassword, 'second-test-password').principal
    const reset = owners.resetPrincipalPassword(actor, 'owner')
    expect(owners.hasInitialPassword(localOwner!.initialPassword)).toBe(false)
    expect(await (await request('/login')).text()).toContain('name="password"')
    expect((await request('/login/setup', setup)).status).toBe(401)
    const result = await request('/login', { method: 'POST', body: { userId: 'owner', password: reset.initialPassword } })
    expect(await result.json()).toMatchObject({ passwordChangeRequired: true })
  })
})

describe('OwnerGateway login handoff', () => {
  const loginPage = readFileSync(
    fileURLToPath(new URL('../../apps/owner-web/src/server/login-page.ts', import.meta.url)),
    'utf8',
  )
  const opaqueHandoff = { state: 'opaque' } as const

  it('keeps the handoff nonce and Session truth off the browser login page', async () => {
    const { request, initialized, login, rpc } = await fixture()
    expect(await (await request('/login')).text()).toContain('Boss Agent Owner 登录')
    expect(loginPage).not.toMatch(/sessionStorage|localStorage/u)
    expect(loginPage).not.toContain("sessionStorage.setItem('boss-agent-owner-butler-session'")
    expect(loginPage).not.toMatch(/butler\.sessionId/u)
    const first = await login()
    expect(first.body.passwordChangeRequired).toBe(true)
    expect(first.handoffDescriptor).toMatchObject({ state: 'absent' })
    expect(first.response.headers.get('set-cookie') ?? '').not.toContain('boss-agent-owner-handoff')
    const changed = await rpc(first, 'password/change', {
      currentPassword: initialized.initialPassword, nextPassword: 'new-owner-password',
    })
    expect(changed.response.status).toBe(200)
    expect(handoffBodyDescriptor(changed.body)).toMatchObject(opaqueHandoff)
    expect(changed.response.headers.get('set-cookie') ?? '').not.toContain('boss-agent-owner-handoff')
    const enter = await rpc(first, 'butler/enter')
    expect(enter.response.status).toBe(200)
    expect(handoffBodyDescriptor(enter.body)).toMatchObject(opaqueHandoff)
    const butler = await rpc(first, 'butler/session')
    expect(butler.response.status).toBe(200)
    expect(handoffBodyDescriptor(butler.body)).toMatchObject(opaqueHandoff)
    const unrelated = await rpc(first, 'connection/list')
    expect(unrelated.response.status).toBe(200)
    expect(handoffBodyDescriptor(unrelated.body)).toMatchObject({ state: 'absent' })
  })

  it('issues a new opaque handoff on login without a required password change', async () => {
    const { initialized, login, rpc } = await fixture()
    const initial = await login()
    const changed = await rpc(initial, 'password/change', {
      currentPassword: initialized.initialPassword, nextPassword: 'new-owner-password',
    })
    expect(changed.response.status).toBe(200)
    const second = await login('tenant-a', 'owner-a', 'new-owner-password')
    expect(second.body.passwordChangeRequired).toBe(false)
    expect(second.handoffDescriptor).toMatchObject(opaqueHandoff)
    expect(second.response.headers.get('set-cookie') ?? '').not.toContain('boss-agent-owner-handoff')
  })
})

describe('OwnerGateway', () => {
  it('streams harness plugin events as a persistent SSE response', async () => {
    const { request, login, runtime, owners, initialized, origin } = await fixture()
    owners.changePassword('tenant-a', 'owner-a', initialized.initialPassword, 'event-stream-owner-password')
    const authenticated = await login('tenant-a', 'owner-a', 'event-stream-owner-password')
    runtime.nativeCalls.length = 0
    const controller = new AbortController()
    const response = await request('/plugins/events', {
      cookie: authenticated.cookie,
      csrf: authenticated.csrf,
      origin,
      host: origin.replace('http://', ''),
      method: 'GET',
      contentType: 'text/event-stream',
      signal: controller.signal,
    })
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toContain('text/event-stream')
    expect(runtime.nativeCalls).toContain('/plugins/events')
    controller.abort()
    await new Promise<void>((resolve) => setTimeout(resolve, 50))
  })

  it('isolates concurrent same-name employees sessions and idempotency keys across tenants', async () => {
    const {
      directory, owners, initialized, connections, sessions, analysis,
    } = await fixture()
    owners.changePassword('tenant-a', 'owner-a', initialized.initialPassword, 'new-owner-password')
    const dbPath = join(directory, 'metrics.db')
    const db = new DatabaseSync(dbPath)
    db.exec("CREATE TABLE metrics(region_code TEXT, amount INTEGER); INSERT INTO metrics VALUES ('metrics_read',10),('metrics_read',20),('metrics_read',30)")
    db.close()

    async function provision(tenantId: string, userId: string) {
      const principal = { tenantId, userId, role: 'admin' as const }
      const actor = { kind: 'human-owner' as const, channel: 'owner-ui' as const, sessionId: `login-${tenantId}` }
      await connections.createConnection(principal, {
        connectionId: 'metrics', type: 'sqlite',
        config: { dbPath, sql: 'SELECT amount FROM metrics ORDER BY amount' },
        idempotencyKey: 'create-metrics',
      })
      const enable = owners.requestConfirmation(principal, actor, {
        action: OWNER_CONFIRMATION_ACTION.enableConnection,
        resourceId: 'metrics', resourceVersion: 1,
        params: { connectionId: 'metrics', version: 1, enabled: true },
      })
      owners.approveConfirmation(principal, actor, enable.confirmation.confirmationId, enable.nonce)
      owners.enableConnection(principal, {
        connectionId: 'metrics', resourceVersion: 1,
        confirmationId: enable.confirmation.confirmationId, nonce: enable.nonce,
        actor, idempotencyKey: 'enable-metrics',
      })
      owners.createEmployee(principal, {
        employeeId: 'analyst', name: 'Analyst', persona: 'Read only', skills: ['analysis'],
        tools: ['connection.query', 'data.analyze'], scopes: ['metrics:read'],
        idempotencyKey: 'create-analyst',
      })
      const publish = owners.requestConfirmation(principal, actor, {
        action: OWNER_CONFIRMATION_ACTION.publishEmployee,
        resourceId: 'analyst', resourceVersion: 1,
        params: { employeeId: 'analyst', version: 1, publish: true },
      })
      owners.approveConfirmation(principal, actor, publish.confirmation.confirmationId, publish.nonce)
      owners.publishEmployee(principal, {
        employeeId: 'analyst', resourceVersion: 1,
        confirmationId: publish.confirmation.confirmationId, nonce: publish.nonce,
        actor, idempotencyKey: 'publish-analyst',
      })
      const bind = owners.requestConfirmation(principal, actor, {
        action: OWNER_CONFIRMATION_ACTION.bindEmployeeConnection,
        resourceId: 'analyst', resourceVersion: 1,
        params: {
          employeeId: 'analyst', fromVersion: 1, connectionId: 'metrics', connectionVersion: 1,
        },
      })
      owners.approveConfirmation(principal, actor, bind.confirmation.confirmationId, bind.nonce)
      owners.bindEmployeeConnection(principal, {
        employeeId: 'analyst', resourceVersion: 1, connectionId: 'metrics', connectionVersion: 1,
        confirmationId: bind.confirmation.confirmationId, nonce: bind.nonce,
        actor, idempotencyKey: 'bind-analyst-metrics',
      })
      analysis.grant(principal, { employeeId: 'analyst', connectionId: 'metrics', scope: 'metrics:read' })
      await sessions.projectEmployee(principal, { employeeDefinitionId: 'analyst', employeeDefinitionVersion: 2 })
      return {
        principal,
        session: await sessions.createSession(principal, {
          employeeDefinitionId: 'analyst', employeeDefinitionVersion: 2,
        }),
      }
    }

    const [tenantA, tenantB] = await Promise.all([
      provision('tenant-a', 'owner-a'), provision('tenant-b', 'owner-b'),
    ])
    const input = (employeeSessionId: string, idempotencyKey = 'shared-analysis-key') => ({
      employeeSessionId, connectionId: 'metrics', scope: 'metrics:read', field: 'amount', idempotencyKey,
    })
    const [resultA, resultB] = await Promise.all([
      analysis.execute(tenantA.principal, input(tenantA.session.employeeSessionId)),
      analysis.execute(tenantB.principal, input(tenantB.session.employeeSessionId)),
    ]) as any[]
    expect(resultA).toMatchObject({ status: 'succeeded', response: { analysis: { sum: 60 } } })
    expect(resultB).toMatchObject({ status: 'succeeded', response: { analysis: { sum: 60 } } })
    expect(resultA.response.provenance.employeeSessionId).toBe(tenantA.session.employeeSessionId)
    expect(resultB.response.provenance.employeeSessionId).toBe(tenantB.session.employeeSessionId)
    expect(tenantA.session.employeeSessionId).not.toBe(tenantB.session.employeeSessionId)
    expect(sessions.listSessions(tenantA.principal).map((session) => session.employeeSessionId))
      .toEqual([tenantA.session.employeeSessionId])
    expect(sessions.listSessions(tenantB.principal).map((session) => session.employeeSessionId))
      .toEqual([tenantB.session.employeeSessionId])

    analysis.revoke(tenantB.principal, {
      employeeId: 'analyst', connectionId: 'metrics', scope: 'metrics:read', kind: 'capability',
    })
    await expect(analysis.execute(
      tenantB.principal, input(tenantB.session.employeeSessionId, 'tenant-b-after-revoke'),
    )).rejects.toThrow('capability-current-policy-denied')
    await expect(analysis.execute(
      tenantA.principal, input(tenantA.session.employeeSessionId, 'tenant-a-after-peer-revoke'),
    )).resolves.toMatchObject({ status: 'succeeded', response: { analysis: { sum: 60 } } })
  })

  it('authenticates with server-issued sessions and enforces password change, origin and CSRF', async () => {
    const { businessPath, initialized, origin, request, login, rpc } = await fixture()
    expect((await request('/login')).status).toBe(200)
    const expiredPage = await fetch(`${origin}/`, {
      headers: { accept: 'text/html' }, redirect: 'manual',
    })
    expect(expiredPage.status).toBe(303)
    expect(expiredPage.headers.get('location')).toBe('/login')
    expect(await (await request('/login')).text()).toContain('Boss Agent Owner 登录')
    expect((await request('/login', {
      method: 'POST', origin: 'https://evil.example',
      body: { tenantId: 'tenant-a', userId: 'owner-a', password: initialized.initialPassword },
    })).status).toBe(403)
    const auth = await login()
    expect(auth.response.status, JSON.stringify(auth.body)).toBe(200)
    expect(auth.body.passwordChangeRequired).toBe(true)
    expect(auth.response.headers.get('set-cookie') ?? '').not.toContain('dsh-auth')
    const duplicate = await login()
    const other = await login('tenant-b', 'owner-b', 'other-owner-password')
    expect(other.response.status).toBe(200)
    expect((await rpc(auth, 'connection/list')).response.status).toBe(403)
    expect((await rpc({ ...auth, csrf: '' }, 'password/change', {
      currentPassword: initialized.initialPassword, nextPassword: 'new-owner-password',
    })).response.status).toBe(403)
    const changed = await rpc(auth, 'password/change', {
      currentPassword: initialized.initialPassword, nextPassword: 'new-owner-password',
    })
    expect(changed.response.status).toBe(200)
    expect((await request('/', { cookie: auth.cookie })).status).toBe(200)
    expect((await request('/', { cookie: duplicate.cookie })).status).toBe(401)
    expect((await request('/', { cookie: other.cookie })).status).toBe(200)
    const forgedHostStatus = await new Promise<number>((resolve, reject) => {
      const req = httpRequest(`${origin}/`, {
        headers: { host: 'evil.example', cookie: auth.cookie },
      }, (response) => {
        response.resume()
        resolve(response.statusCode ?? 0)
      })
      req.once('error', reject)
      req.end()
    })
    expect(forgedHostStatus).toBe(403)
    expect((await request('/', { cookie: auth.cookie, origin: 'https://evil.example' })).status).toBe(403)
    expect((await request('/api/session/list', {
      method: 'POST', body: {
        type: 'client-request', rpcId: 'native-boot-list', method: 'session/list', payload: { args: {} },
      }, cookie: auth.cookie,
    })).status).toBe(200)
    expect((await request('/api/session/list', {
      method: 'POST', body: {
        type: 'client-request', rpcId: 'native-boot-forged', method: 'session/list', payload: { args: {} },
      }, cookie: auth.cookie, csrf: 'forged-csrf',
    })).status).toBe(403)
    const persisted = readFileSync(businessPath, 'utf8')
    expect(persisted).not.toContain(auth.session!)
    expect(persisted).not.toContain(auth.csrf)
    expect(persisted).not.toContain(initialized.initialPassword)
  })

  it('runs the Owner connection employee and native session workflow without self-reported identity', async () => {
    const { directory, storage, initialized, runtime, request, login, rpc } = await fixture()
    const auth = await login()
    await rpc(auth, 'password/change', {
      currentPassword: initialized.initialPassword, nextPassword: 'new-owner-password',
    })
    const butlerSessions = await rpc(auth, 'session/list', {})
    const butlerNativeSessionId = butlerSessions.body.result.value.find((item: Record<string, unknown>) =>
      item.employeeDefinitionId === 'ai-butler' && typeof item.sessionId === 'string')?.sessionId
    expect(typeof butlerNativeSessionId).toBe('string')
    const dbPath = join(directory, 'metrics.db')
    const db = new DatabaseSync(dbPath)
    db.exec("CREATE TABLE metrics(region_code TEXT, amount INTEGER); INSERT INTO metrics VALUES ('metrics_read',10),('metrics_read',20),('metrics_read',30)")
    db.close()
    expect((await rpc(auth, 'connection/create', {
      connectionId: 'metrics', type: 'sqlite',
      config: { dbPath, sql: 'SELECT region_code, amount FROM metrics ORDER BY amount' },
      idempotencyKey: 'create-metrics', tenantId: 'forged-tenant',
    })).body.result.value).toMatchObject({ tenantId: 'tenant-a', connectionId: 'metrics' })
    expect((await rpc(auth, 'connection/test', {
      connectionId: 'metrics', idempotencyKey: 'test-metrics',
    })).body.result.value).toMatchObject({ status: 'succeeded', response: { rowCount: 3 } })
    const enabling = await rpc(auth, 'confirmation/request', {
      action: OWNER_CONFIRMATION_ACTION.enableConnection,
      resourceId: 'metrics', resourceVersion: 1,
      params: { connectionId: 'metrics', version: 1, enabled: true },
    })
    const enableChallenge = enabling.body.result.value
    await rpc(auth, 'confirmation/approve', {
      confirmationId: enableChallenge.confirmation.confirmationId, nonce: enableChallenge.nonce,
    })
    expect((await rpc(auth, 'connection/enable', {
      connectionId: 'metrics', resourceVersion: 1,
      confirmationId: enableChallenge.confirmation.confirmationId, nonce: enableChallenge.nonce,
      idempotencyKey: 'enable-metrics', actor: { kind: 'model', sessionId: 'forged' },
    })).body.result.value.status).toBe('enabled')
    await rpc(auth, 'employee/create', {
      employeeId: 'analyst', name: 'Analyst', persona: 'Read only', skills: ['analysis'],
      tools: ['connection.query', 'data.analyze'], scopes: ['metrics:read'], idempotencyKey: 'create-analyst',
    })
    const publishing = await rpc(auth, 'confirmation/request', {
      action: OWNER_CONFIRMATION_ACTION.publishEmployee,
      resourceId: 'analyst', resourceVersion: 1,
      params: { employeeId: 'analyst', version: 1, publish: true },
    })
    const publishChallenge = publishing.body.result.value
    await rpc(auth, 'confirmation/approve', {
      confirmationId: publishChallenge.confirmation.confirmationId, nonce: publishChallenge.nonce,
    })
    await rpc(auth, 'employee/publish', {
      employeeId: 'analyst', resourceVersion: 1,
      confirmationId: publishChallenge.confirmation.confirmationId, nonce: publishChallenge.nonce,
      idempotencyKey: 'publish-analyst',
    })
    const binding = await rpc(auth, 'confirmation/request', {
      action: OWNER_CONFIRMATION_ACTION.bindEmployeeConnection,
      resourceId: 'analyst', resourceVersion: 1,
      params: {
        employeeId: 'analyst', fromVersion: 1,
        connectionId: 'metrics', connectionVersion: 1,
      },
    })
    const bindChallenge = binding.body.result.value
    await rpc(auth, 'confirmation/approve', {
      confirmationId: bindChallenge.confirmation.confirmationId, nonce: bindChallenge.nonce,
    })
    const bound = await rpc(auth, 'employee/bind', {
      employeeId: 'analyst', resourceVersion: 1, connectionId: 'metrics', connectionVersion: 1,
      confirmationId: bindChallenge.confirmation.confirmationId, nonce: bindChallenge.nonce,
      idempotencyKey: 'bind-analyst-metrics',
    })
    expect(bound.body.result.value).toMatchObject({ version: 2, connectionIds: ['metrics'] })
    const updated = await rpc(auth, 'employee/update', {
      employeeId: 'analyst', resourceVersion: 2,
      name: 'Analyst v3', persona: 'Read only v3', skills: ['analysis'],
      tools: ['connection.query', 'data.analyze'], scopes: ['metrics:read'],
      idempotencyKey: 'update-analyst-v3',
    })
    expect(updated.body.result.value).toMatchObject({
      version: 3, status: 'draft', connectionIds: ['metrics'], persona: 'Read only v3',
    })
    const publishingV3 = await rpc(auth, 'confirmation/request', {
      action: OWNER_CONFIRMATION_ACTION.publishEmployee,
      resourceId: 'analyst', resourceVersion: 3,
      params: { employeeId: 'analyst', version: 3, publish: true },
    })
    const publishV3Challenge = publishingV3.body.result.value
    await rpc(auth, 'confirmation/approve', {
      confirmationId: publishV3Challenge.confirmation.confirmationId, nonce: publishV3Challenge.nonce,
    })
    expect((await rpc(auth, 'employee/publish', {
      employeeId: 'analyst', resourceVersion: 3,
      confirmationId: publishV3Challenge.confirmation.confirmationId, nonce: publishV3Challenge.nonce,
      idempotencyKey: 'publish-analyst-v3',
    })).body.result.value).toMatchObject({ version: 3, status: 'published' })
    await rpc(auth, 'employee/project', { employeeDefinitionId: 'analyst', employeeDefinitionVersion: 2 })
    const created = await rpc(auth, 'session/create', { tenantId: 'forged-tenant' }, false)
    expect(created.body.result.value).toMatchObject({
      employeeDefinitionId: 'analyst', employeeDefinitionVersion: 2, presetId: 'owner-stable',
      workspaceId: expect.stringMatching(/^workspace-employee/),
    })
    const butler = await rpc(auth, 'butler/session')
    expect(butler.body.result.value).toMatchObject({
      employeeDefinitionId: 'ai-butler', workspaceId: 'workspace-owner',
    })
    const employeeSessionId = created.body.result.value.employeeSessionId
    const nativeSessionId = created.body.result.value.sessionId
    storage.exec(`
      INSERT INTO boss_agent_ontology_entity_types (entity_type_id, tenant, name, display_name, review_status, created_by, created_at, updated_at)
        VALUES ('entity-metrics','tenant-a','metrics','Metrics','published','admin:owner-a','2026-11-25T00:00:00.000Z','2026-11-25T00:00:00.000Z');
      INSERT INTO boss_agent_ontology_properties (property_id, tenant, entity_type_id, name, property_type, sensitivity, review_status, created_at, updated_at)
        VALUES ('prop-region','tenant-a','entity-metrics','region_code','string','internal','published','2026-11-25T00:00:00.000Z','2026-11-25T00:00:00.000Z'),
               ('prop-amount','tenant-a','entity-metrics','amount','number','internal','published','2026-11-25T00:00:00.000Z','2026-11-25T00:00:00.000Z');
      INSERT INTO boss_agent_ontology_entity_mappings (mapping_id, tenant, entity_type_id, connection_id, connector_kind, source_id, table_name, review_status, evidence, created_at, updated_at)
        VALUES ('map-metrics','tenant-a','entity-metrics','metrics','sqlite','metrics','metrics','published','[{"scopeColumn":"region_code"}]','2026-11-25T00:00:00.000Z','2026-11-25T00:00:00.000Z');
      INSERT INTO boss_agent_ontology_property_mappings (mapping_id, tenant, entity_mapping_id, property_id, column_name, review_status, created_at, updated_at)
        VALUES ('map-metrics-region','tenant-a','map-metrics','prop-region','region_code','published','2026-11-25T00:00:00.000Z','2026-11-25T00:00:00.000Z'),
               ('map-metrics-amount','tenant-a','map-metrics','prop-amount','amount','published','2026-11-25T00:00:00.000Z','2026-11-25T00:00:00.000Z');
      INSERT INTO boss_agent_ontology_versions (version_id, tenant, version, entity_type_ids, snapshot_json, published_by, published_at, source_connection_id)
        VALUES ('version-metrics','tenant-a',1,'["entity-metrics"]','{}','owner-a','2026-11-25T00:00:00.000Z','metrics');
      INSERT INTO boss_agent_ontology_schema_snapshots (snapshot_id, tenant, connection_id, connector_kind, source_id, snapshot_json, table_count, captured_at, created_at)
        VALUES ('snapshot-metrics','tenant-a','metrics','sqlite','metrics','{"tables":[{"name":"metrics","columns":[{"name":"region_code","dataType":"varchar"},{"name":"amount","dataType":"integer"}]}]}',1,'2026-11-25T00:00:00.000Z','2026-11-25T00:00:00.000Z');
      INSERT INTO boss_agent_owner_entity_data_scope
        (tenant_id, user_id, employee_id, connection_id, capability_scope, entity_name,
         scope_property, scope_values_json, mode, status, source_ontology_version, published_by, updated_at)
        VALUES ('tenant-a','owner-a','analyst','metrics','metrics:read','metrics',
          'region_code','["metrics_read"]','explicit-values','active',1,'owner-a','2026-11-25T00:00:00.000Z');
    `)
    // R3 F3 / TEST-OMU-081 契约：外部 session/create 只能锚定本人托管工作区，
    // 非拥有 id 一律 native-workspace-ownership-denied（403）。此处复用上方
    // butler/session 已为本 Principal 登记的 workspace-owner 验证转发形状。
    const workspaceSession = await rpc(auth, 'session/create', {
      request: { workspaceId: 'workspace-owner' },
    }, false)
    expect(workspaceSession.response.status).toBe(200)
    expect(runtime.calls.filter((call) => call.method === 'session/create').at(-1)?.args).toEqual({
      request: {
        sessionId: workspaceSession.body.result.value.sessionId,
        workspaceId: 'workspace-owner',
        agentPreset: 'owner-stable',
      },
    })
    expect((await rpc(auth, 'authorization/grant', {
      employeeId: 'analyst', connectionId: 'metrics', scope: 'metrics:read',
    })).body.result.value).toMatchObject({ status: 'approved', skills: ['analysis'] })
    const projection = await request('/internal/boss-agent/runtime/projection', {
      method: 'POST',
      authorization: 'Bearer synthetic-native-bridge-token-abcdefghijklmnopqrstuvwxyz-1234567890',
      body: { sessionId: nativeSessionId },
    })
    expect(projection.status).toBe(200)
    expect((await projection.json() as any).result.value).toMatchObject({
      mapped: true, employeeDefinitionId: 'analyst', employeeDefinitionVersion: 2,
      snapshot: { skills: ['analysis'], tools: ['connection.query', 'data.analyze'] },
    })
    expect((await request('/internal/boss-agent/runtime/projection', {
      method: 'POST', body: { sessionId: nativeSessionId },
    })).status).toBe(403)
    const nativeCapabilities = await request('/internal/boss-agent/runtime/data-capabilities', {
      method: 'POST',
      authorization: 'Bearer synthetic-native-bridge-token-abcdefghijklmnopqrstuvwxyz-1234567890',
      body: { sessionId: nativeSessionId },
    })
    expect(nativeCapabilities.status).toBe(200)
    expect((await nativeCapabilities.json() as any).result.value).toMatchObject({
      employeeId: 'analyst',
      connections: [{ connectionId: 'metrics', type: 'sqlite', status: 'enabled' }],
      activeGrants: [{
        connectionId: 'metrics', scope: 'metrics:read',
        capabilityActive: true, approvalActive: true, skillActive: true, analysisSkillBound: true,
      }],
      fieldCount: 2,
      matchCount: 2,
      detail: 'summary',
    })
    expect((await request('/internal/boss-agent/runtime/data-capabilities', {
      method: 'POST', body: { sessionId: nativeSessionId },
    })).status).toBe(403)
    const nativeAnalysisInput = {
      sessionId: nativeSessionId, turn: 1, callId: 'native-call-1',
      connectionId: 'metrics', scope: 'metrics:read', field: 'amount',
    }
    const nativeAnalyzed = await request('/internal/boss-agent/runtime/data-analyze', {
      method: 'POST',
      authorization: 'Bearer synthetic-native-bridge-token-abcdefghijklmnopqrstuvwxyz-1234567890',
      body: nativeAnalysisInput,
    })
    expect(nativeAnalyzed.status).toBe(200)
    expect((await nativeAnalyzed.json() as any).result.value).toMatchObject({
      status: 'succeeded', response: { analysis: { count: 3, sum: 60, average: 20 } },
    })
    const nativeReplay = await request('/internal/boss-agent/runtime/data-analyze', {
      method: 'POST',
      authorization: 'Bearer synthetic-native-bridge-token-abcdefghijklmnopqrstuvwxyz-1234567890',
      body: nativeAnalysisInput,
    })
    expect((await nativeReplay.json() as any).result.value).toMatchObject({
      status: 'succeeded', replayed: true,
    })
    expect((await request('/internal/boss-agent/runtime/data-analyze', {
      method: 'POST',
      authorization: 'Bearer synthetic-native-bridge-token-abcdefghijklmnopqrstuvwxyz-1234567890',
      body: { ...nativeAnalysisInput, callId: 'native-call-cross-session', sessionId: 'unowned-session' },
    })).status).toBe(403)
    const nativeQueryInput = {
      sessionId: nativeSessionId, turn: 2, callId: 'native-query-call-1',
      connectionId: 'metrics', query: { entity: 'metrics', metrics: [{ field: 'amount', aggregate: 'sum' }], limit: 10 },
    }
    const bridgedDataQuery = await request('/internal/boss-agent/runtime/data-query', {
      method: 'POST',
      authorization: 'Bearer synthetic-native-bridge-token-abcdefghijklmnopqrstuvwxyz-1234567890',
      body: nativeQueryInput,
    })
    expect(bridgedDataQuery.status).toBe(200)
    const bridgedDataQueryBody = await bridgedDataQuery.json() as any
    expect(bridgedDataQueryBody.result.ok).toBe(true)
    expect(bridgedDataQueryBody.result.value.rows).toEqual([{ 'sum_1': 60 }])
    expect((await request('/internal/boss-agent/runtime/data-query', {
      method: 'POST',
      authorization: 'Bearer synthetic-native-bridge-token-abcdefghijklmnopqrstuvwxyz-1234567890',
      body: { ...nativeQueryInput, callId: 'native-query-unowned', sessionId: 'unowned-session' },
    })).status).toBe(403)
    const butlerConnectionInput = {
      sessionId: butlerNativeSessionId, turn: 1, callId: 'butler-connection-call-1',
      connectionId: 'chat-metrics', type: 'sqlite',
      config: { dbPath, sql: 'SELECT amount FROM metrics ORDER BY amount' },
    }
    const butlerConnection = await request('/internal/boss-agent/runtime/butler-connection-draft', {
      method: 'POST',
      authorization: 'Bearer synthetic-native-bridge-token-abcdefghijklmnopqrstuvwxyz-1234567890',
      body: butlerConnectionInput,
    })
    expect(butlerConnection.status).toBe(200)
    expect((await butlerConnection.json() as any).result.value).toMatchObject({
      connection: { connectionId: 'chat-metrics', status: 'draft' },
      draft: { kind: 'connection.enable', resourceId: 'chat-metrics', status: 'draft' },
      approvalRequired: true,
    })
    const butlerConnectionReplay = await request('/internal/boss-agent/runtime/butler-connection-draft', {
      method: 'POST',
      authorization: 'Bearer synthetic-native-bridge-token-abcdefghijklmnopqrstuvwxyz-1234567890',
      body: butlerConnectionInput,
    })
    expect(butlerConnectionReplay.status).toBe(200)
    const butlerEmployee = await request('/internal/boss-agent/runtime/butler-employee-draft', {
      method: 'POST',
      authorization: 'Bearer synthetic-native-bridge-token-abcdefghijklmnopqrstuvwxyz-1234567890',
      body: {
        sessionId: butlerNativeSessionId, turn: 1, callId: 'butler-employee-call-1',
        employeeId: 'chat-employee', name: 'Chat Employee', persona: 'Draft only',
        skills: ['analysis'], tools: ['connection.query', 'data.analyze'], scopes: ['metrics:read'],
      },
    })
    expect(butlerEmployee.status).toBe(200)
    expect((await butlerEmployee.json() as any).result.value).toMatchObject({
      employee: { employeeId: 'chat-employee', status: 'draft' },
      draft: { kind: 'employee.publish', resourceId: 'chat-employee', status: 'draft' },
    })
    expect((await request('/internal/boss-agent/runtime/butler-status', {
      method: 'POST',
      authorization: 'Bearer synthetic-native-bridge-token-abcdefghijklmnopqrstuvwxyz-1234567890',
      body: { sessionId: nativeSessionId, turn: 1, callId: 'butler-status-denied' },
    })).status).toBe(403)
    const analyzed = await rpc(auth, 'analysis/execute', {
      employeeSessionId, connectionId: 'metrics', scope: 'metrics:read', field: 'amount',
      idempotencyKey: 'analyze-metrics',
    })
    expect(analyzed.body.result.value).toMatchObject({
      status: 'succeeded', response: { analysis: { count: 3, sum: 60, average: 20 } },
    })
    expect((await rpc(auth, 'business/recovery', { employeeSessionId })).body.result.value[0])
      .toMatchObject({ status: 'succeeded', operationStatus: 'succeeded' })
    await rpc(auth, 'authorization/revoke', {
      employeeId: 'analyst', connectionId: 'metrics', scope: 'metrics:read', kind: 'approval',
    })
    expect((await request('/internal/boss-agent/runtime/data-analyze', {
      method: 'POST',
      authorization: 'Bearer synthetic-native-bridge-token-abcdefghijklmnopqrstuvwxyz-1234567890',
      body: { ...nativeAnalysisInput, callId: 'native-call-after-revoke' },
    })).status).toBe(403)
    expect((await rpc(auth, 'analysis/execute', {
      employeeSessionId, connectionId: 'metrics', scope: 'metrics:read', field: 'amount',
      idempotencyKey: 'analyze-after-revoke',
    })).response.status).toBe(403)
    const nativePrompt = await rpc(auth, 'session/prompt', {
      request: {
        requestId: 'native-request-1', sessionId: nativeSessionId, mode: 'queue',
        content: [{ type: 'text', text: 'hello' }],
      },
    }, false)
    expect(nativePrompt.response.status).toBe(200)
    expect(nativePrompt.body.type).toBe('server-response')
    expect(nativePrompt.body.result.value).toMatchObject({ accepted: true })
    const projected = runtime.rawCalls.at(-1)?.body as { payload: { args: { request: { content: unknown[] } } } }
    expect(projected.payload.args.request.content).toEqual([{ type: 'text', text: 'hello' }])
    expect(JSON.stringify(projected.payload.args.request.content)).not.toContain('Boss Agent EmployeeSession')
    const butlerPrompt = await rpc(auth, 'session/prompt', {
      request: {
        requestId: 'native-butler-request-1', sessionId: butlerNativeSessionId, mode: 'queue',
        content: [{ type: 'text', text: 'current butler remains available' }],
      },
    }, false)
    expect(butlerPrompt.response.status).toBe(200)
    expect(butlerPrompt.body.result.value).toMatchObject({ accepted: true })
    expect((await rpc(auth, 'skills/list', {
      request: { sessionId: nativeSessionId },
    }, false)).response.status).toBe(200)
    const forgedIdentity = await rpc(auth, 'skills/list', {
      request: { sessionId: nativeSessionId }, tenantId: 'tenant-b', userId: 'owner-b',
    }, false)
    expect(forgedIdentity.response.status).toBe(403)
    expect(forgedIdentity.body.error.code).toBe('native-rpc-identity-forged')
    expect((await rpc(auth, 'agentPresets/update', {}, false)).response.status).toBe(403)
    runtime.restart('generation-2')
    expect((await rpc(auth, 'session/page', {
      request: { address: { kind: 'session', sessionId: nativeSessionId }, throughSeq: 10 },
    }, false)).response.status).toBe(200)
    expect((await rpc(auth, 'session/projections', {
      request: { sessionId: nativeSessionId },
    }, false)).response.status).toBe(200)
    const fencedPrompt = await rpc(auth, 'session/prompt', {
      request: {
        requestId: 'native-request-after-restart', sessionId: nativeSessionId, mode: 'queue',
        content: [{ type: 'text', text: 'must remain fenced' }],
      },
    }, false)
    expect(fencedPrompt.response.status).toBe(403)
    expect(fencedPrompt.body.error.code).toBe('runtime-generation-fenced')
    const fencedButlerPrompt = await rpc(auth, 'session/prompt', {
      request: {
        requestId: 'native-butler-request-after-restart', sessionId: butlerNativeSessionId, mode: 'queue',
        content: [{ type: 'text', text: 'stale butler must remain fenced' }],
      },
    }, false)
    expect(fencedButlerPrompt.response.status).toBe(403)
    expect(fencedButlerPrompt.body.error.code).toBe('runtime-generation-fenced')
    const reusedWorkspaceSession = await rpc(auth, 'session/create', {
      request: {
        sessionId: workspaceSession.body.result.value.sessionId,
        workspaceId: 'workspace-owner',
      },
    }, false)
    expect(reusedWorkspaceSession.response.status).toBe(200)
    expect(reusedWorkspaceSession.body.result.value).toMatchObject({
      runtimeGeneration: 'generation-2', state: 'reconciled',
    })
    const other = await login('tenant-b', 'owner-b', 'other-owner-password')
    expect((await rpc(other, 'session/resume', { sessionId: employeeSessionId }, false)).response.status).toBe(403)
    const nativeCalls = runtime.nativeCalls.length
    expect((await request('/?token=one-time-secret', { cookie: auth.cookie })).status).toBe(403)
    expect(runtime.nativeCalls.length).toBe(nativeCalls)
    expect((await request('/logout', {
      method: 'POST', body: {}, cookie: auth.cookie,
    })).status).toBe(200)
    expect((await request('/', { cookie: auth.cookie })).status).toBe(401)
  })

  it('keeps colon-bearing integration flow codes instead of downgrading to owner-request-failed', async () => {
    const { storage, login, rpc, initialized } = await fixture()
    const auth = await login()
    await rpc(auth, 'password/change', {
      currentPassword: initialized.initialPassword, nextPassword: 'new-owner-password',
    })
    const now = new Date().toISOString()
    storage.prepare(
      `INSERT INTO boss_agent_integration_flows
        (flow_id, tenant_id, connection_id, status, step, created_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run('flow-erp', 'tenant-a', 'erp', 'proposed', 'schema-discovered', 'butler:test', now, now)
    const blocked = await rpc(auth, 'confirmation/request', {
      action: OWNER_CONFIRMATION_ACTION.publishOntology,
      resourceId: 'erp', resourceVersion: 1,
      params: { connectionId: 'erp' },
    })
    // 403：errorCode 含 required，按既有权限类映射；重点是 code 未被降级。
    expect(blocked.response.status).toBe(403)
    expect(blocked.body.error.code).toBe('integration-flow-step-required:mapping-proposed')
  })

  it('deletes a scratch connection over RPC and then reports connection-not-found', async () => {
    const { directory, initialized, login, rpc } = await fixture()
    const auth = await login()
    await rpc(auth, 'password/change', {
      currentPassword: initialized.initialPassword, nextPassword: 'new-owner-password',
    })
    const dbPath = join(directory, 'scratch.db')
    const db = new DatabaseSync(dbPath)
    db.exec('CREATE TABLE scratch(id INTEGER)')
    db.close()
    await rpc(auth, 'connection/create', {
      connectionId: 'scratch', type: 'sqlite',
      config: { dbPath, sql: 'SELECT id FROM scratch' },
      idempotencyKey: 'create-scratch',
    })
    expect((await rpc(auth, 'connection/list')).body.result.value
      .map((item: { connectionId: string }) => item.connectionId)).toContain('scratch')
    expect((await rpc(auth, 'connection/delete', { connectionId: 'scratch' })).body.result.value)
      .toMatchObject({ connectionId: 'scratch', deleted: true })
    expect((await rpc(auth, 'connection/list')).body.result.value
      .map((item: { connectionId: string }) => item.connectionId)).not.toContain('scratch')
    const again = await rpc(auth, 'connection/delete', { connectionId: 'scratch' })
    expect(again.body.error.code).toBe('connection-not-found')
  })

  it('adjusts a connection-level rate threshold over the governed RPC and wires preview to the flow error', async () => {
    const { initialized, login, rpc } = await fixture()
    const auth = await login()
    await rpc(auth, 'password/change', {
      currentPassword: initialized.initialPassword, nextPassword: 'new-owner-password',
    })
    await rpc(auth, 'connection/create', {
      connectionId: 'erp-mysql', type: 'mysql',
      config: { host: 'db.example.internal', database: 'erp', user: 'ro' },
      secret: 'erp-mysql-secret',
      idempotencyKey: 'create-erp-mysql',
    })
    const enabling = await rpc(auth, 'confirmation/request', {
      action: OWNER_CONFIRMATION_ACTION.enableConnection,
      resourceId: 'erp-mysql', resourceVersion: 1,
      params: { connectionId: 'erp-mysql', version: 1, enabled: true },
    })
    const enableChallenge = enabling.body.result.value
    await rpc(auth, 'confirmation/approve', {
      confirmationId: enableChallenge.confirmation.confirmationId, nonce: enableChallenge.nonce,
    })
    await rpc(auth, 'connection/enable', {
      connectionId: 'erp-mysql', resourceVersion: 1,
      confirmationId: enableChallenge.confirmation.confirmationId, nonce: enableChallenge.nonce,
      idempotencyKey: 'enable-erp-mysql',
    })

    // 越界值在出卡阶段即拒（不会生成一张注定被消费失败的卡）
    const invalid = await rpc(auth, 'confirmation/request', {
      action: OWNER_CONFIRMATION_ACTION.rateThresholds,
      resourceId: 'erp-mysql', resourceVersion: 1,
      params: { connectionId: 'erp-mysql', version: 1, minSampleRows: 0 },
    })
    expect(invalid.body.error.code).toBe('rate-threshold-invalid')

    const requested = await rpc(auth, 'confirmation/request', {
      action: OWNER_CONFIRMATION_ACTION.rateThresholds,
      resourceId: 'erp-mysql', resourceVersion: 1,
      params: { connectionId: 'erp-mysql', version: 1, minSampleRows: 3 },
    })
    const challenge = requested.body.result.value
    await rpc(auth, 'confirmation/approve', {
      confirmationId: challenge.confirmation.confirmationId, nonce: challenge.nonce,
    })
    const updated = await rpc(auth, 'connection/rate-thresholds', {
      connectionId: 'erp-mysql', minSampleRows: 3,
      confirmationId: challenge.confirmation.confirmationId, nonce: challenge.nonce,
      idempotencyKey: 'threshold-erp-mysql',
    })
    expect(updated.body.result.value.config.ontologyRateThresholds).toMatchObject({ minSampleRows: 3 })
    expect(updated.body.result.value.version).toBe(1)

    // 预演 RPC 已接线：本 fixture 未装配接入流程，错误码原样透出（不降级成 owner-request-failed）
    const preview = await rpc(auth, 'integration/preview-ontology', { connectionId: 'erp-mysql' })
    expect(preview.body.error.code).toBe('integration-flow-disabled')
  })
})

/**
 * TASK-OMU-12 / TEST-OMU-087：有界关停回归（红→绿锁定）。
 *
 * 生产缺陷（ISSUES.md ISSUE-OMU-018）：旧关停链路无确定上界——wss.close 等待
 * 全部在连客户端；SSE/WS 可在关停快照后逃逸注册；不配合对端（不回应关闭帧、
 * 半开 TCP）令 server.close 永不回调，生产 smoke 网关独立重启实测进程挂死。
 * 修复契约四条：
 * ① 关停准入冻结：closing 置位后新 HTTP 请求一律 503 owner-gateway-closing
 *   （Connection: close），新 WS 升级一律原始 503；
 * ② 流层 STREAM_CLOSE_GRACE_MS=2s 宽限后 terminate 强制回收；
 * ③ HTTP 层 SERVER_CLOSE_GRACE_MS=5s 宽限后 closeAllConnections 兜底；
 * ④ close() 幂等，重复调用复用同一关停承诺。
 * 旧用例“空闲 keep-alive 套接字阻塞 server.close”的前提已被 Node 22.23 实测
 * 证伪（探针记录见任务证据目录），保留修正后的 keep-alive 回收断言但不再作为
 * 挂起根因。
 */
class CloseProbeUpstream {
  readonly server: InstanceType<typeof WebSocketServer>
  readonly http: Server
  readonly sockets = new Set<InstanceType<typeof WebSocket>>()
  private port = 0

  constructor() {
    this.server = new WebSocketServer({ noServer: true })
    this.http = createServer()
    this.http.on('upgrade', (request, socket, head) => {
      this.server.handleUpgrade(request, socket, head, (client) => {
        this.sockets.add(client)
        client.on('close', () => this.sockets.delete(client))
      })
    })
  }

  async listen(): Promise<string> {
    await new Promise<void>((resolve, reject) => {
      this.http.once('error', reject)
      this.http.listen(0, '127.0.0.1', resolve)
    })
    this.port = (this.http.address() as { port: number }).port
    return `127.0.0.1:${this.port}`
  }

  close(): void {
    for (const socket of this.sockets) socket.terminate()
    this.sockets.clear()
    this.server.close()
    this.http.close()
  }
}

interface CloseTestAuth {
  cookie: string
  csrf: string
  handoff: string
}

type CloseFixture = Awaited<ReturnType<typeof fixture>>

/** 创建 member 并完成首登改密，返回带可用 handoff nonce 的活跃会话。 */
async function provisionCloseMember(f: CloseFixture, userId: string): Promise<CloseTestAuth> {
  // 夹具 owner-a 停在初始密码的 must_change 挂起态，该态仅放行 password/change；
  // 先改密取得活跃 admin 会话，再做 principal/create。
  const initial = await f.login()
  await f.rpc(initial, 'password/change', {
    currentPassword: f.initialized.initialPassword,
    nextPassword: 'admin-close-password-1',
  })
  const admin = await f.login('tenant-a', 'owner-a', 'admin-close-password-1')
  const created = await f.rpc(admin, 'principal/create', {
    userId, role: 'member', displayName: `${userId}-关停测试`,
  })
  expect(created.response.status, `${userId} principal/create 应成功`).toBe(200)
  const initialPassword = String(created.body.result.value.initialPassword)
  const pending = await f.login('tenant-a', userId, initialPassword)
  const changed = await f.rpc(pending, 'password/change', {
    currentPassword: initialPassword, nextPassword: `member-close-${userId}-123`,
  })
  expect(changed.response.status).toBe(200)
  const member = await f.login('tenant-a', userId, `member-close-${userId}-123`)
  const handoff = typeof member.body.handoff === 'object' && member.body.handoff !== null
    ? String((member.body.handoff as { nonce?: unknown }).nonce ?? '') : ''
  expect(handoff, '登录响应必须携带 handoff nonce').toMatch(/^[A-Za-z0-9_-]{43}$/u)
  return { cookie: member.cookie, csrf: member.csrf, handoff }
}

/** 经 handoff nonce 打开 /api/remote.mux 客户端 WS（Node 测试走 x-boss-agent-handoff 头）。 */
function openMuxSocket(origin: string, auth: CloseTestAuth): {
  socket: InstanceType<typeof WebSocket>
  opened: Promise<void>
} {
  const socket = new WebSocket(`${origin.replace('http://', 'ws://')}/api/remote.mux`, {
    headers: {
      host: new URL(origin).host,
      origin,
      cookie: auth.cookie,
      'x-boss-agent-csrf': auth.csrf,
      'x-boss-agent-handoff': auth.handoff,
      'sec-fetch-site': 'same-origin',
    },
  })
  const opened = new Promise<void>((resolve, reject) => {
    socket.once('open', () => resolve())
    socket.once('error', error => reject(error))
    socket.once('unexpected-response', (_request, response) => {
      response.resume()
      reject(new Error(`upgrade-denied:${response.statusCode ?? 0}`))
    })
  })
  void opened.catch(() => {})
  return { socket, opened }
}

/**
 * 模拟半开/停滞对端：暂停 ws 客户端底层套接字的数据读取，客户端不处理服务端
 * 关闭帧因而不会回送 close 握手。真实对应：对端内核存活但进程不调度、网络半开。
 * ws 内部自身也使用 _socket.pause()（node_modules/ws/lib/websocket.js:356）。
 * 注意：暂停同样会暂缓对端 FIN 在本地的 close 事件，验证客户端终态前需先 resume。
 */
function pauseClientTransport(socket: InstanceType<typeof WebSocket>): { resume(): void } {
  const transport = (socket as unknown as { _socket?: { pause(): void; resume(): void } })._socket
  expect(transport, '前置条件：ws 客户端底层套接字存在').toBeTruthy()
  transport!.pause()
  return { resume: () => transport!.resume() }
}

/** 关停期发起无 nonce 的 WS 升级：closing 闸门先于 handoff 校验，必须回原始 503。 */
function expectUpgradeServiceUnavailable(origin: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('upgrade-probe-timeout')), 3_000)
    const socket = new WebSocket(`${origin.replace('http://', 'ws://')}/api/remote.mux`, {
      headers: { host: new URL(origin).host, origin },
    })
    socket.on('unexpected-response', (_request, response) => {
      clearTimeout(timer)
      response.resume()
      resolve(response.statusCode ?? 0)
    })
    socket.on('open', () => {
      clearTimeout(timer)
      socket.terminate()
      reject(new Error('upgrade-unexpectedly-accepted-during-shutdown'))
    })
    // unexpected-response 已覆盖拒绝路径；error 监听防止未处理异常噪音。
    socket.on('error', () => {})
  })
}

/** 原始 http 客户端：fetch 会归一化连接管理头，Connection: close 需在此锁定。 */
function rawGet(origin: string, path: string): Promise<{
  status: number
  headers: IncomingHttpHeaders
}> {
  return new Promise((resolve, reject) => {
    const request = httpRequest(new URL(path, origin), (response) => {
      response.resume()
      response.on('end', () => resolve({ status: response.statusCode ?? 0, headers: response.headers }))
      response.on('error', reject)
    })
    request.on('error', reject)
    request.end()
  })
}

async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  label: string,
): Promise<void> {
  const deadline = Date.now() + 3_000
  let lastError: unknown
  while (Date.now() < deadline) {
    try {
      if (await predicate()) return
    } catch (error) {
      lastError = error
    }
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  throw new Error(`wait-for-timeout:${label}${lastError ? ` (last error: ${String(lastError)})` : ''}`)
}

function raceTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  return Promise.race([
    promise,
    new Promise<T>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${label}: exceeded ${ms}ms`)), ms)
    }),
  ]).finally(() => {
    if (timer) clearTimeout(timer)
  })
}

function freeSocketCount(agent: Agent): number {
  return Object.values(agent.freeSockets).reduce(
    (total, sockets) => total + (Array.isArray(sockets) ? sockets.length : 0), 0,
  )
}

describe('OwnerGateway 有界关停 (TASK-OMU-12 · TEST-OMU-087)', () => {
  it('TEST-OMU-087a: 不配合 WS 对端下关停仍有界完成，期间新 HTTP/WS 连接被 503 闸门拒绝', async () => {
    const f = await fixture()
    const upstream = new CloseProbeUpstream()
    upstreamServers.push(upstream)
    f.runtime.setAuthority(await upstream.listen())
    const member = await provisionCloseMember(f, 'member-close-a')
    const mux = openMuxSocket(f.origin, member)
    await mux.opened
    expect(upstream.sockets.size).toBe(1)
    const stalled = pauseClientTransport(mux.socket)

    const started = Date.now()
    const closed = f.gateway.close()

    // 准入冻结在 shutdown 首行同步置位；轮询等待闸门对外可见（兼容事件循环抖动）。
    await waitFor(async () => (await f.request('/login')).status === 503, 'closing-http-gate')
    const denied = await f.request('/login')
    expect(denied.status).toBe(503)
    const deniedBody = await denied.json() as { error?: { code?: string } }
    expect(deniedBody.error?.code).toBe('owner-gateway-closing')
    const raw = await rawGet(f.origin, '/login')
    expect(raw.status).toBe(503)
    expect(raw.headers.connection).toBe('close')

    // 关停期新 WS 升级：closing 闸门先于 handoff 校验，原始 503。
    expect(await expectUpgradeServiceUnavailable(f.origin)).toBe(503)

    // 有界上界：流层 2s 宽限 + 收尾余量。旧实现此处无限挂起（回退即红）。
    await expect(raceTimeout(closed, 8_000, 'gateway-close-hung')).resolves.toBeUndefined()
    const elapsed = Date.now() - started
    // 下界锁定：确实走进 2s 宽限+terminate 路径，防止用例在配合型毫秒关停下空转。
    expect(elapsed).toBeGreaterThanOrEqual(1_800)
    expect(elapsed).toBeLessThan(6_000)

    // 服务端 terminate 兜底已由有界关停兑现间接证明（无 terminate 时 close 永不返回）。
    // 恢复读取后，服务端关停期间下发的 close/FIN 必须把客户端 WS 带到 CLOSED；
    // upstream 侧连接同步回收。
    stalled.resume()
    await waitFor(() => mux.socket.readyState === WebSocket.CLOSED, 'client-socket-reaped')
    expect(upstream.sockets.size).toBe(0)
    // 端口确定停止监听：新连接被拒而非挂起。
    await expect(fetch(`${f.origin}/login`)).rejects.toThrow()
    mux.socket.terminate()
  }, 15_000)

  it('TEST-OMU-087b: close() 幂等，重复调用复用同一关停承诺且端口停止监听', async () => {
    const f = await fixture()
    const first = f.gateway.close()
    const second = f.gateway.close()
    expect(second).toBe(first)
    await expect(Promise.all([first, second])).resolves.toEqual([undefined, undefined])
    await expect(fetch(`${f.origin}/login`)).rejects.toThrow()
  }, 10_000)

  it('TEST-OMU-087c: 空闲 keep-alive 套接字不阻塞关停，关停后复用被拒且端口停止监听', async () => {
    const f = await fixture()
    const agent = new Agent({ keepAlive: true, maxSockets: 1 })
    const response = await new Promise<IncomingMessage>((resolve, reject) => {
      const request = httpRequest(new URL('/login', f.origin), { agent }, resolve)
      request.on('error', reject)
      request.end()
    })
    expect(response.statusCode).toBe(200)
    await new Promise<void>((resolve, reject) => {
      response.on('end', resolve)
      response.on('error', reject)
      response.resume()
    })
    // 前置条件：确实存在一个空闲 keep-alive 套接字，否则断言无意义。
    expect(freeSocketCount(agent)).toBe(1)

    // Node 22.23 实测（probe-keepalive.mjs）：空闲 keep-alive 不阻塞 server.close，
    // 回调毫秒级兑现且池内套接字延迟到复用时才销毁——旧用例“close 被 keep-alive
    // 挂起”的前提已证伪。真正要锁定的是：关停有界、残留套接字无法继续服务、
    // 监听套接字确定关闭。
    await expect(
      raceTimeout(f.gateway.close(), 3_000, 'keep-alive-close-hung'),
    ).resolves.toBeUndefined()

    // 复用池内残留套接字发请求：服务端已关停，必须以连接错误兑现，不能得到响应。
    const reuse = new Promise<IncomingMessage>((resolve, reject) => {
      const request = httpRequest(new URL('/login', f.origin), { agent }, resolve)
      request.on('error', reject)
      request.end()
    })
    await expect(reuse).rejects.toThrow()
    expect(freeSocketCount(agent)).toBe(0)
    agent.destroy()
    // 全新 TCP 连接（agent:false 不走池）：监听已关闭，确定 ECONNREFUSED。
    await expect(new Promise<void>((resolve, reject) => {
      const request = httpRequest(new URL('/login', f.origin), { agent: false }, () => resolve())
      request.on('error', reject)
      request.end()
    })).rejects.toMatchObject({ code: 'ECONNREFUSED' })
  }, 10_000)

  it('TEST-OMU-087d: 长持 SSE 在关停时被全量撤销，响应流有界结束且关停不挂起', async () => {
    const f = await fixture()
    const member = await provisionCloseMember(f, 'member-close-d')
    const controller = new AbortController()
    const sse = await f.request('/plugins/events', {
      cookie: member.cookie, csrf: member.csrf, signal: controller.signal,
    })
    expect(sse.status).toBe(200)
    expect(sse.body, 'SSE 必须携带可读响应体').toBeTruthy()
    // 等待 SSE 注册越过 await 窗口（关停快照逃逸的根因窗口）。
    await new Promise(resolve => setTimeout(resolve, 200))

    const closed = f.gateway.close()
    // closeSseConnections 对存活响应调 response.end()：body 流必须干净结束而非挂起。
    await expect(
      raceTimeout(sse.text(), 3_000, 'sse-revoke-hung'),
    ).resolves.toEqual(expect.any(String))
    await expect(
      raceTimeout(closed, 5_000, 'sse-close-hung'),
    ).resolves.toBeUndefined()
    controller.abort()
    await expect(fetch(`${f.origin}/login`)).rejects.toThrow()
  }, 10_000)
})

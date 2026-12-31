import { createServer, type Server } from 'node:http'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { createRequire } from 'node:module'
import { CredentialVault } from '@boss-agent/credential-vault'
import { OwnerReadOnlyService } from '@boss-agent/capability-api/lib/owner-readonly.js'
import {
  ADMIN_ONLY_RPC,
  MEMBER_RPC_ALLOWED,
  NATIVE_RPC_ALLOWLIST,
  NATIVE_STREAM_ALLOWLIST,
  OWNER_RPC_REGISTRY,
  OwnerConnectionService,
  OwnerGateway,
  OwnerNativeToolService,
  OwnerOperationJournal,
  OwnerService,
  OwnerSessionAdapter,
  ReadOnlyConnectionExecutor,
} from '@boss-agent/owner-web'
import { SkillService } from '@boss-agent/skills'
import { BossAgentStorage } from '@boss-agent/storage'
import { loadMigrations } from '@boss-agent/storage/migrations'
import { FakeHarnessRuntime } from '../helpers/fake-harness-runtime.js'
import { FakeKms } from '../helpers/fake-kms.js'

/**
 * TASK-OMU-05 R3 专项安全门禁：网关 capability matrix 与强制重登。
 * 覆盖 TEST-OMU-012~018（SEC-OMU-001/002/003/004/007/010、ACC-OMU-002/003）。
 * 经 @boss-agent/owner-web lib 包导入——改 src 后必须先重建 lib 再跑本文件。
 * 断言纪律（铁律 11）：权限/审计断言不弱化，负向用例逐方法锁定稳定错误码。
 *
 * TASK-OMU-10（member 越权矩阵负向，TEST-OMU-031~035）追溯锚点——场景在本文件与
 * native-rpc.test.ts 已负向用例化，ID 与具体 it() 对应如下（不重复造断言，仅锁追溯）：
 * - TEST-OMU-031 native 写方法 admin-only 负向：见本文件「member 调 native 租户配置写方法
 *   403 native-rpc-admin-only 且落 AUTH_DENIED，不到达 harness」（TEST-015 段）。
 * - TEST-OMU-032 SSE/WS handoff 绑定旁路：本文件 TEST-015 的 SSE admitted / handoff 升级 WS
 *   正路径 + TEST-016 撤流三原因码；旁路负向（required/replay/binding-denied）在
 *   gateway-governance.test.ts TEST-OMU-026~028。
 * - TEST-OMU-033 伪造身份组合：本文件「伪造身份键 native-rpc-identity-forged」（TEST-015）+
 *   TEST-014 principal 入参白名单/剥离 + 「native 信封调 principal/* 一律 native-rpc-invalid」。
 * - TEST-OMU-034 未登记方法返回会话数组整值拒绝：native-rpc.test.ts 同名 describe（含变异抽查）。
 * - TEST-OMU-035 新增方法漏登记矩阵门禁红：本文件 TEST-013「switch case 未登记矩阵即红」
 *   静态源码解析断言 + 未登记方法 admin/member 均 403 owner-rpc-not-allowed。
 */
const require = createRequire(import.meta.url)
const wsModule = require('../../apps/owner-web/node_modules/ws') as typeof import('ws')
  & { default?: typeof import('ws') }
const ws = wsModule.default ?? wsModule
const { WebSocket, WebSocketServer } = ws
const migrationsDir = fileURLToPath(new URL('../../storage/migrations/', import.meta.url))
const gatewaySourcePath = fileURLToPath(
  new URL('../../apps/owner-web/src/server/owner-gateway.ts', import.meta.url),
)
const directories: string[] = []
const cleanups: Array<() => void | Promise<void>> = []
const upstreamServers: Array<{ close(): void }> = []

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!()
  for (const server of upstreamServers.splice(0)) server.close()
  while (directories.length) rmSync(directories.pop()!, { recursive: true, force: true })
})

/** 矩阵闸稳定拒绝码：未登记=owner-rpc-not-allowed；成员触 admin 断言=owner-current-principal-required。 */
const MATRIX_DENY_CODES = new Set(['owner-rpc-not-allowed', 'owner-current-principal-required'])

/**
 * 分级快照（R3 门禁）：新增 switch case 而不登记 → 源码解析断言红；
 * 向登记表加方法而不改快照 → 尺寸/快照断言红。两处独立，杜绝静默扩张。
 */
const EXPECTED_MEMBER_METHODS = [
  'answer-review/status',
  'business/recovery',
  'butler/enter',
  'butler/session',
  'butler/state',
  'capability/authorize',
  'capability/issue',
  'confirmation/pending',
  'employee/list',
  'knowledge/self-join',
  'knowledge/ticket',
  'profile/me',
  'profile/rename',
  'session/archived',
  'session/catalog',
  'session/create',
  'session/list',
  'session/reconcile',
  'session/resume',
  'session/upgrade',
  'skill/inspect',
  'skill/list',
]

const EXPECTED_ADMIN_METHODS = [
  'analysis/execute',
  'answer-review/stats',
  'authorization/grant',
  'authorization/revoke',
  'authorization/skill',
  'butler/draft/create',
  'butler/draft/decide',
  'confirmation/approve',
  'confirmation/nonce',
  'confirmation/request',
  'confirmation/revoke',
  'connection/create',
  'connection/delete',
  'connection/disable',
  'connection/enable',
  'connection/list',
  'connection/rate-thresholds',
  'connection/revoke',
  'connection/rotate',
  'connection/summary',
  'connection/test',
  'employee/bind',
  'employee/create',
  'employee/project',
  'employee/publish',
  'employee/update',
  'integration/checkup',
  'integration/flows',
  'integration/preview-ontology',
  'integration/publish-ontology',
  'integration/reidentify',
  'integration/save-draft',
  'plugin/data-access',
  'plugin/grants',
  'plugin/inspect',
  'plugin/install',
  'plugin/install-status',
  'plugin/list',
  'plugin/remove',
  'plugin/set-enabled',
  'principal/change-role',
  'principal/create',
  'principal/disable',
  'principal/enable',
  'principal/list',
  'principal/reset-password',
  'principal/unlock',
  'skill/disable',
  'skill/enable',
  'skill/import',
  'skill/import-preview',
  'skill/import-sources',
  'skill/install',
  'skill/revoke',
  'skill/rollback',
]

class UpstreamMux {
  readonly server: InstanceType<typeof WebSocketServer>
  readonly http: Server
  readonly sockets = new Set<InstanceType<typeof WebSocket>>()
  readonly messages: string[] = []
  port = 0

  constructor() {
    this.server = new WebSocketServer({ noServer: true })
    this.http = createServer()
    this.http.on('upgrade', (request, socket, head) => {
      this.server.handleUpgrade(request, socket, head, (client: InstanceType<typeof WebSocket>) => {
        this.sockets.add(client)
        client.on('message', (data: Buffer | string) => this.messages.push(data.toString('utf8')))
        client.on('close', () => this.sockets.delete(client))
      })
    })
  }

  async listen(): Promise<number> {
    await new Promise<void>((resolve, reject) => {
      this.http.once('error', reject)
      this.http.listen(0, '127.0.0.1', resolve)
    })
    this.port = (this.http.address() as { port: number }).port
    return this.port
  }

  send(text: string): void {
    for (const socket of this.sockets) socket.send(text)
  }

  close(): void {
    for (const socket of this.sockets) socket.close()
    this.sockets.clear()
    this.server.close()
    this.http.close()
  }
}

interface Auth {
  cookie: string
  csrf: string
  handoff: string
  passwordChangeRequired: boolean
}

async function fixture() {
  const directory = mkdtempSync(join(tmpdir(), 'boss-agent-omu-matrix-'))
  directories.push(directory)
  const storage = BossAgentStorage.open(join(directory, 'owner.db'))
  storage.runMigrations(loadMigrations(migrationsDir))
  const owners = new OwnerService(storage)
  const initialized = owners.initializeOwner('tenant-a', 'owner-a')
  owners.changePassword('tenant-a', 'owner-a', initialized.initialPassword, 'admin-matrix-password-1')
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
    owners, vault, new ReadOnlyConnectionExecutor({ sqliteRoots: [directory] }), journal,
  )
  const analysis = new OwnerReadOnlyService(storage, owners, sessions, connections, journal, {})
  const nativeTools = new OwnerNativeToolService(sessions, analysis, owners, connections)
  // skill/list 与 skill/inspect 是 member 登记方法，夹具须装配真实 SkillService，
  // 否则 skillService() 抛 skills-not-configured（400），正路径无法验证矩阵放行。
  const skills = new SkillService({ storage, storeRoot: join(directory, 'skill-store') })
  const gateway = new OwnerGateway(storage, {
    owners, connections, sessions, runtime, analysis, capabilities: analysis, nativeTools, skills,
  }, { toolBridgeToken: 'synthetic-native-bridge-token' })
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
      signal?: AbortSignal
    } = {},
  ) {
    const headers: Record<string, string> = {
      ...(options.body !== undefined || options.origin !== undefined) ? { origin: options.origin ?? origin } : {},
      ...options.body !== undefined ? { 'content-type': 'application/json' } : {},
      ...options.cookie ? { cookie: options.cookie } : {},
      ...options.csrf ? { 'x-boss-agent-csrf': options.csrf } : {},
    }
    return fetch(`${origin}${path}`, {
      method: options.method ?? 'GET',
      headers,
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
      signal: options.signal,
      redirect: 'manual',
    })
  }

  async function login(tenantId: string, userId: string, password: string): Promise<Auth> {
    const response = await request('/login', { method: 'POST', body: { tenantId, userId, password } })
    const body = await response.json() as Record<string, unknown>
    const entries = (response.headers as Headers & { getSetCookie?: () => string[] }).getSetCookie?.()
      ?? [response.headers.get('set-cookie') ?? '']
    const cookie = (name: string): string => entries
      .find(entry => entry.startsWith(`${name}=`))?.split(';')[0].slice(name.length + 1) ?? ''
    return {
      cookie: `boss-agent-session=${cookie('boss-agent-session')}; boss-agent-csrf=${cookie('boss-agent-csrf')}`,
      csrf: String(body.csrf ?? ''),
      handoff: typeof body.handoff === 'object' && body.handoff !== null
        && typeof (body.handoff as { nonce?: unknown }).nonce === 'string'
        ? (body.handoff as { nonce: string }).nonce : '',
      passwordChangeRequired: body.passwordChangeRequired === true,
    }
  }

  /** owner 面 RPC（/api/boss-agent/owner/<method>）；owner=false 走 native 信封（/api/<method>）。 */
  async function rpc(
    auth: { cookie: string; csrf: string },
    method: string,
    args: Record<string, unknown> = {},
    owner = true,
  ) {
    const body = owner
      ? { payload: { args } }
      : { type: 'client-request', rpcId: `call-${method}-${Math.random().toString(36).slice(2, 8)}`, method, payload: { args } }
    const response = await request(`/api/${owner ? 'boss-agent/owner/' : ''}${method}`, {
      method: 'POST', body, cookie: auth.cookie, csrf: auth.csrf,
    })
    return { response, body: await response.json() as Record<string, any> }
  }

  function auditRows(toolName?: string): Array<Record<string, unknown>> {
    return storage.prepare<Record<string, unknown>>(
      `SELECT kind, tool_name, deny_code, subject, tenant, arguments_snapshot
       FROM boss_agent_audit_events${toolName ? ' WHERE tool_name=?' : ''} ORDER BY seq`,
    ).all(...(toolName ? [toolName] : []))
  }

  return {
    directory, storage, owners, connections, sessions, analysis, runtime, gateway, origin,
    request, login, rpc, auditRows,
  }
}

type Fixture = Awaited<ReturnType<typeof fixture>>

/** admin 经 owner 面创建 principal；可只创建不激活（停在 must_change 挂起态）。 */
async function provisionPrincipal(
  f: Fixture,
  admin: Auth,
  userId: string,
  role: 'admin' | 'member' = 'member',
): Promise<{ initialPassword: string; pending: Auth }> {
  const created = await f.rpc(admin, 'principal/create', { userId, role, displayName: `${userId}-显示名` })
  expect(created.response.status, `principal/create ${userId} 应成功`).toBe(200)
  const initialPassword = String(created.body.result.value.initialPassword)
  const pending = await f.login('tenant-a', userId, initialPassword)
  expect(pending.passwordChangeRequired).toBe(true)
  return { initialPassword, pending }
}

/** 创建 member 并完成首登改密，返回活跃会话（含可用 handoff）。 */
async function provisionActiveMember(f: Fixture, admin: Auth, userId: string): Promise<{
  auth: Auth
  userId: string
}> {
  const { initialPassword, pending } = await provisionPrincipal(f, admin, userId, 'member')
  const changed = await f.rpc(pending, 'password/change', {
    currentPassword: initialPassword, nextPassword: `member-secret-${userId}-123`,
  })
  expect(changed.response.status).toBe(200)
  const body = changed.body as Record<string, unknown>
  const handoff = body.handoff as { nonce?: string } | undefined
  expect(handoff?.nonce).toMatch(/^[A-Za-z0-9_-]{43}$/u)
  expect(changed.response.headers.get('set-cookie') ?? '').not.toContain('boss-agent-owner-handoff')
  return { auth: { ...pending, handoff: handoff?.nonce ?? '' }, userId }
}

function countLoginSessions(f: Fixture, userId: string): number {
  const row = f.storage.prepare<{ count: number }>(
    'SELECT COUNT(*) AS count FROM boss_agent_owner_login_sessions WHERE tenant_id=? AND user_id=?',
  ).get('tenant-a', userId)
  return row?.count ?? 0
}

function waitUntil(predicate: () => boolean, label: string): Promise<void> {
  return new Promise((resolve, reject) => {
    let attempts = 0
    const timer = setInterval(() => {
      if (predicate()) {
        clearInterval(timer)
        resolve()
      } else if (attempts++ > 100) {
        clearInterval(timer)
        reject(new Error(`timed-out:${label}`))
      }
    }, 20)
  })
}

function socketHeaders(origin: string, cookie: string, csrf?: string, nonce?: string): Record<string, string> {
  return {
    host: new URL(origin).host,
    origin,
    cookie,
    ...csrf ? { 'x-boss-agent-csrf': csrf } : {},
    ...nonce !== undefined ? { 'x-boss-agent-handoff': nonce } : {},
    'sec-fetch-site': 'same-origin',
  }
}

async function openClientSocket(
  origin: string,
  auth: { cookie: string; handoff: string; csrf?: string },
): Promise<{
  socket: InstanceType<typeof WebSocket>
  opened: Promise<void>
  closed: Promise<{ code: number; reason: string }>
  messages: string[]
}> {
  const socket = new WebSocket(
    `${origin.replace('http://', 'ws://')}/api/remote.mux`,
    { headers: socketHeaders(origin, auth.cookie, auth.csrf, auth.handoff) },
  )
  const denial = (status: number, cause?: unknown): Error => new Error(
    `upgrade-denied:${status}`, cause === undefined ? undefined : { cause },
  )
  const messages: string[] = []
  socket.on('message', (data: Buffer | string) => messages.push(data.toString('utf8')))
  const opened = new Promise<void>((resolve, reject) => {
    socket.once('open', () => resolve())
    socket.once('error', error => reject(denial(0, error)))
    socket.once('unexpected-response', (_request, response) => {
      response.resume()
      reject(denial(response.statusCode ?? 0))
    })
  })
  const closed = new Promise<{ code: number; reason: string }>((resolve, reject) => {
    socket.once('close', (code, reason) => resolve({ code, reason: reason.toString('utf8') }))
    socket.once('error', reject)
    socket.once('unexpected-response', (_request, response) => {
      response.resume()
      resolve({ code: response.statusCode ?? 0, reason: 'http-denied' })
    })
  })
  void opened.catch(() => {})
  void closed.catch(() => {})
  return { socket, opened, closed, messages }
}

describe('TASK-OMU-05 · TEST-OMU-012 member 对全部 admin-only 方法越权稳定拒绝并审计', () => {
  it('55 个 ADMIN_ONLY_RPC 方法对 member 一律 403 owner-current-principal-required + AUTH_DENIED', async () => {
    const f = await fixture()
    const admin = await f.login('tenant-a', 'owner-a', 'admin-matrix-password-1')
    const { auth: member } = await provisionActiveMember(f, admin, 'member-012')

    expect(ADMIN_ONLY_RPC.size).toBe(55)
    for (const method of [...ADMIN_ONLY_RPC].sort()) {
      const denied = await f.rpc(member, method, {})
      expect(denied.response.status, `${method} 越权状态码`).toBe(403)
      expect(denied.body.error?.code, `${method} 越权错误码`).toBe('owner-current-principal-required')
      // 夹具预置阶段 admin 可能已对同名方法落过 AUTHORIZED 审计，按 member 主体+拒绝类收敛。
      const audit = f.auditRows(`boss_agent_owner_owner.rpc.${method}`)
        .filter(row => row.subject === 'member-012' && row.kind === 'AUTH_DENIED')
      expect(audit.length, `${method} 应落一条 member 拒绝审计`).toBe(1)
      expect(audit[0]).toMatchObject({ kind: 'AUTH_DENIED', deny_code: 'owner-current-principal-required' })
      // 负向用例零秘密：快照里不得出现会话 cookie/CSRF。
      expect(String(audit[0].arguments_snapshot ?? '')).not.toContain(member.csrf)
    }
    // 同一轮 member 对登记在矩阵内的 RPC 没有任何 AUTHORIZED 审计；
    // password/change 是矩阵前特判（不入 REGISTRY），预置期改密允许 AUTHORIZED。
    const memberAllowed = f.auditRows().filter((row) => {
      if (row.subject !== 'member-012' || row.kind !== 'AUTHORIZED') return false
      const method = String(row.tool_name).replace('boss_agent_owner_owner.rpc.', '')
      return OWNER_RPC_REGISTRY.has(method)
    })
    expect(memberAllowed).toEqual([])
  })
})

describe('TASK-OMU-05 · TEST-OMU-013 未登记默认拒绝与矩阵静态完整性', () => {
  it('未登记方法对 admin/member 均 403 owner-rpc-not-allowed 并审计', async () => {
    const f = await fixture()
    const admin = await f.login('tenant-a', 'owner-a', 'admin-matrix-password-1')
    const { auth: member } = await provisionActiveMember(f, admin, 'member-013')

    for (const method of ['not/registered', 'principal/evil', 'zzz/not-a-method']) {
      for (const actor of [admin, member] as const) {
        const denied = await f.rpc(actor, method, {})
        expect(denied.response.status, `${method} 默认拒绝状态码`).toBe(403)
        expect(denied.body.error?.code).toBe('owner-rpc-not-allowed')
      }
      const audit = f.auditRows(`boss_agent_owner_owner.rpc.${method}`)
      expect(audit.length, `${method} 两个角色各落一条拒绝审计`).toBe(2)
      expect(audit.every(row => row.kind === 'AUTH_DENIED'
        && row.deny_code === 'owner-rpc-not-allowed')).toBe(true)
    }
  })

  it('登记表尺寸/不相交/快照与 switch case 精确一致，default 兜底默认拒绝', () => {
    expect([...MEMBER_RPC_ALLOWED].sort()).toEqual(EXPECTED_MEMBER_METHODS)
    expect([...ADMIN_ONLY_RPC].sort()).toEqual(EXPECTED_ADMIN_METHODS)
    expect(MEMBER_RPC_ALLOWED.size).toBe(22)
    expect(ADMIN_ONLY_RPC.size).toBe(55)
    expect(OWNER_RPC_REGISTRY.size).toBe(77)
    expect([...MEMBER_RPC_ALLOWED].filter(method => ADMIN_ONLY_RPC.has(method))).toEqual([])
    expect([...OWNER_RPC_REGISTRY].sort()).toEqual([...EXPECTED_MEMBER_METHODS, ...EXPECTED_ADMIN_METHODS].sort())
    // password/change 是矩阵前特判，不入登记表。
    expect(OWNER_RPC_REGISTRY.has('password/change')).toBe(false)

    const source = readFileSync(gatewaySourcePath, 'utf8')
    const dispatchSlice = source
      .slice(source.indexOf('private async dispatchOwner'), source.indexOf('private async nativeRpc'))
    expect(dispatchSlice).toContain("throw new Error('owner-rpc-not-allowed')")
    const switchCases = [...dispatchSlice.matchAll(/case '([^']+)'/gu)].map(match => match[1])
    expect(new Set(switchCases).size).toBe(77)
    // switch 的每个 case 都必须在登记表内：漏登记即红（默认拒绝 fail-closed 的静态证据）。
    for (const method of switchCases) {
      expect(OWNER_RPC_REGISTRY.has(method), `switch case ${method} 未登记矩阵`).toBe(true)
    }
    // 反向：登记表不得有 switch 不存在的幽灵方法。
    for (const method of OWNER_RPC_REGISTRY) {
      expect(switchCases, `登记表 ${method} 在 switch 无 case`).toContain(method)
    }
  })

  it('SEC-OMU-010 native 面零租户管理方法，allowlist 尺寸快照锁定（50+5）', () => {
    expect(NATIVE_RPC_ALLOWLIST.size).toBe(50)
    expect(NATIVE_STREAM_ALLOWLIST.size).toBe(5)
    for (const method of OWNER_RPC_REGISTRY) {
      if (method.startsWith('principal/')) expect(NATIVE_RPC_ALLOWLIST.has(method)).toBe(false)
    }
    expect([...NATIVE_RPC_ALLOWLIST].some(method => method.startsWith('principal/'))).toBe(false)
    expect(NATIVE_RPC_ALLOWLIST.has('connection/create')).toBe(false)
    expect(NATIVE_RPC_ALLOWLIST.has('authorization/grant')).toBe(false)
  })
})

describe('TASK-OMU-05 · TEST-OMU-014 principal/* 分发、入参白名单与 native 面隔离', () => {
  it('6 个 principal RPC 全链可用，入参校验与伪造身份剥离生效', async () => {
    const f = await fixture()
    const admin = await f.login('tenant-a', 'owner-a', 'admin-matrix-password-1')

    // 入参白名单：非法角色/缺 userId 在网关层拒绝。
    const badRole = await f.rpc(admin, 'principal/create', { userId: 'member-bad', role: 'superadmin' })
    expect(badRole.response.status).toBe(403)
    expect(badRole.body.error?.code).toBe('role-invalid')
    const missingUser = await f.rpc(admin, 'principal/create', { role: 'member' })
    expect(missingUser.response.status).toBe(403)
    expect(missingUser.body.error?.code).toBe('user-invalid')

    // 伪造身份字段剥离：tenantId/principal/runtimeGeneration 根本不进服务层，
    // 账号必须落在调用者所属租户 tenant-a。
    const forged = await f.rpc(admin, 'principal/create', {
      userId: 'member-forge', role: 'member',
      tenantId: 'tenant-b', principal: { role: 'admin' }, runtimeGeneration: 'generation-9',
    })
    expect(forged.response.status).toBe(200)
    const rows = f.storage.prepare<{ tenant_id: string; role: string }>(
      'SELECT tenant_id, role FROM boss_agent_owner_principals WHERE user_id=?',
    ).all('member-forge')
    expect(rows).toEqual([{ tenant_id: 'tenant-a', role: 'member' }])
    expect(f.storage.prepare(
      'SELECT COUNT(*) AS count FROM boss_agent_owner_principals WHERE tenant_id=?',
    ).get('tenant-b') as { count: number }).toMatchObject({ count: 0 })

    // 完整生命周期：disable → enable → unlock → reset-password → change-role 往返。
    const lifecycle = await f.rpc(admin, 'principal/disable', { userId: 'member-forge' })
    expect(lifecycle.response.status).toBe(200)
    expect((await f.rpc(admin, 'principal/enable', { userId: 'member-forge' })).response.status).toBe(200)
    expect((await f.rpc(admin, 'principal/unlock', { userId: 'member-forge' })).response.status).toBe(200)
    const reset = await f.rpc(admin, 'principal/reset-password', { userId: 'member-forge' })
    expect(reset.response.status).toBe(200)
    expect(typeof reset.body.result.value.initialPassword).toBe('string')
    // member-forge → admin（此时租户有 2 个 admin，最后 admin 守卫放行）→ 降回 member。
    expect((await f.rpc(admin, 'principal/change-role', {
      userId: 'member-forge', role: 'admin',
    })).response.status).toBe(200)
    expect((await f.rpc(admin, 'principal/change-role', {
      userId: 'member-forge', role: 'member',
    })).response.status).toBe(200)

    // 重复 userId → principal-already-exists。
    const duplicate = await f.rpc(admin, 'principal/create', { userId: 'member-forge', role: 'member' })
    expect(duplicate.response.status).toBe(400)
    expect(duplicate.body.error?.code).toBe('principal-already-exists')

    // listPrincipals 视图不含凭据字段。
    const list = await f.rpc(admin, 'principal/list', {})
    expect(list.response.status).toBe(200)
    const listed = list.body.result.value as Array<Record<string, unknown>>
    const forgeView = listed.find(row => row.userId === 'member-forge')
    expect(forgeView).toBeDefined()
    expect(JSON.stringify(forgeView)).not.toMatch(/password|salt|hash/u)
  })

  it('native 信封调用 principal/* 一律 native-rpc-invalid，不进 owner 分发', async () => {
    const f = await fixture()
    const admin = await f.login('tenant-a', 'owner-a', 'admin-matrix-password-1')
    const { auth: member } = await provisionActiveMember(f, admin, 'member-014')

    for (const actor of [admin, member] as const) {
      for (const method of ['principal/list', 'principal/disable', 'principal/create']) {
        const denied = await f.rpc(actor, method, { userId: 'owner-a' }, false)
        expect(denied.response.status, `${method} native 面拒绝状态码`).toBe(403)
        expect(denied.body.error?.code).toBe('native-rpc-invalid')
      }
    }
  })

  it('returns a safe model discovery error without forwarding provider diagnostics', async () => {
    const f = await fixture()
    const admin = await f.login('tenant-a', 'owner-a', 'admin-matrix-password-1')
    const method = 'llm/discoverModels'
    const secret = 'synthetic-key-that-must-stay-private'
    f.runtime.rawRpc = async (_path, body) => ({
      status: 200, contentType: 'application/json',
      body: Buffer.from(JSON.stringify({
        type: 'server-response', rpcId: (body as { rpcId: string }).rpcId,
        result: { ok: false, error: {
          code: 'llm/model-discovery-rejected', message: secret + ' answered 401',
          data: { url: secret },
        } },
      })),
    })
    const reply = await f.rpc(admin, method, { settingsNs: 'llm-pi-ai', request: { apiKey: secret } }, false)
    expect(reply.response.status).toBe(200)
    expect(reply.body.result).toEqual({
      ok: false, error: { code: 'model-discovery-401', message: 'model-discovery-401' },
    })
    expect(JSON.stringify([reply.body, f.auditRows('boss_agent_owner_harness.rpc.' + method)])).not.toContain(secret)
  })

  it('member 调 native 租户配置写方法 403 native-rpc-admin-only 且落 AUTH_DENIED，不到达 harness', async () => {
    const f = await fixture()
    const admin = await f.login('tenant-a', 'owner-a', 'admin-matrix-password-1')
    const { auth: member } = await provisionActiveMember(f, admin, 'member-016')

    const writeAttempts: Array<[string, Record<string, unknown>]> = [
      ['settings/mutate', { ns: 'llm-pi-ai', ops: [{ op: 'set', path: ['providers', 'x'], value: {} }] }],
      ['credentials/set', { ref: 'X_API_KEY', value: 'sk-secret' }],
      ['llm/discoverModels', { settingsNs: 'llm-pi-ai', request: { provider: 'deepseek-official' } }],
    ]
    for (const [method, args] of writeAttempts) {
      const before = f.runtime.rawCalls.length
      const denied = await f.rpc(member, method, args, false)
      expect(denied.response.status, `${method} 拒绝状态码`).toBe(403)
      expect(denied.body.error?.code).toBe('native-rpc-admin-only')
      // 闸口短路：越权写不能到达 harness 运行时。
      expect(f.runtime.rawCalls.length, `${method} 不应转发上游`).toBe(before)
      const audit = f.auditRows(`boss_agent_owner_harness.rpc.${method}`)
      expect(audit.some(row => row.kind === 'AUTH_DENIED'
        && row.deny_code === 'native-rpc-admin-only' && row.subject === 'member-016')).toBe(true)
    }

    // member 读面仍放行（假运行时支持 agentPresets/list）。
    const roster = await f.rpc(member, 'agentPresets/list', {}, false)
    expect(roster.response.status).toBe(200)
    expect(roster.body.result?.ok).toBe(true)
  })
})

describe('TASK-OMU-05 · TEST-OMU-015 member native 对话面可用、伪造身份拒绝、SSE/WS 可建连', () => {
  it('member native session/list 200，伪造身份键 native-rpc-identity-forged', async () => {
    const f = await fixture()
    const admin = await f.login('tenant-a', 'owner-a', 'admin-matrix-password-1')
    const { auth: member } = await provisionActiveMember(f, admin, 'member-015')

    const allowed = await f.rpc(member, 'session/list', {}, false)
    expect(allowed.response.status).toBe(200)
    expect(allowed.body.result?.ok).toBe(true)
    const allowedAudit = f.auditRows('boss_agent_owner_harness.rpc.session/list')
    expect(allowedAudit.some(row => row.kind === 'AUTHORIZED' && row.subject === 'member-015')).toBe(true)

    const before = f.runtime.rawCalls.length
    const forged = await f.rpc(member, 'session/list', { tenantId: 'tenant-b', userId: 'owner-a' }, false)
    expect(forged.response.status).toBe(403)
    expect(forged.body.error?.code).toBe('native-rpc-identity-forged')
    // 拒绝在网关内短路，伪造身份不得到达 harness。
    expect(f.runtime.rawCalls.length).toBe(before)

    // native session/create 对 member 开放，tenantId 入参被服务端身份覆盖。
    const created = await f.rpc(member, 'session/create', { tenantId: 'forged-tenant' }, false)
    expect(created.response.status).toBe(200)
    expect(created.body.result?.ok).toBe(true)
  })

  it('member 可建立 SSE 事件流，建连审计 native.sse.admitted', async () => {
    const f = await fixture()
    const admin = await f.login('tenant-a', 'owner-a', 'admin-matrix-password-1')
    const { auth: member } = await provisionActiveMember(f, admin, 'member-015-sse')
    const controller = new AbortController()
    const response = await f.request('/plugins/events', {
      cookie: member.cookie, csrf: member.csrf, origin: f.origin, signal: controller.signal,
    })
    expect(response.status).toBe(200)
    await waitUntil(
      () => f.auditRows('boss_agent_owner_native.sse.admitted').some(row => row.subject === 'member-015-sse'),
      'sse-admitted',
    )
    expect(f.runtime.eventStreams.at(-1)!.source.destroyed).toBe(false)
    controller.abort()
  })

  it('member 可经 handoff 升级 WS（remote.mux），上游建连成功', async () => {
    const f = await fixture()
    const upstream = new UpstreamMux()
    upstreamServers.push(upstream)
    f.runtime.setAuthority(`127.0.0.1:${await upstream.listen()}`)
    const admin = await f.login('tenant-a', 'owner-a', 'admin-matrix-password-1')
    const { auth: member } = await provisionActiveMember(f, admin, 'member-015-ws')

    const client = await openClientSocket(f.origin, member)
    await client.opened
    await waitUntil(() => upstream.sockets.size === 1, 'upstream-open')
    expect(client.socket.readyState).toBe(WebSocket.OPEN)
    client.socket.close()
  })
})

describe('TASK-OMU-05 · TEST-OMU-016 禁用/改角色/重置密码即时 401 与三原因码断流', () => {
  it('disable：member WS 以 1008 native-stream-revoked 关闭，审计 principal-disabled，旧 cookie 401', async () => {
    const f = await fixture()
    const upstream = new UpstreamMux()
    upstreamServers.push(upstream)
    f.runtime.setAuthority(`127.0.0.1:${await upstream.listen()}`)
    const admin = await f.login('tenant-a', 'owner-a', 'admin-matrix-password-1')
    const { auth: member, userId } = await provisionActiveMember(f, admin, 'member-016a')
    const client = await openClientSocket(f.origin, member)
    await client.opened
    await waitUntil(() => upstream.sockets.size === 1, 'upstream-open')

    const disabled = await f.rpc(admin, 'principal/disable', { userId })
    expect(disabled.response.status).toBe(200)
    expect(await client.closed).toEqual({ code: 1008, reason: 'native-stream-revoked' })
    await waitUntil(
      () => f.auditRows('boss_agent_owner_native.stream.revoke').some(row => row.deny_code === 'principal-disabled'),
      'ws-revoke-audited',
    )
    expect(countLoginSessions(f, userId)).toBe(0)

    const stale = await f.rpc(member, 'session/list', {})
    expect(stale.response.status).toBe(401)
    expect(stale.body.error?.code).toBe('boss-agent-login-required')
  })

  it('reset-password：member SSE 连接销毁，审计 principal-password-reset，旧 cookie 401', async () => {
    const f = await fixture()
    const admin = await f.login('tenant-a', 'owner-a', 'admin-matrix-password-1')
    const { auth: member, userId } = await provisionActiveMember(f, admin, 'member-016b')
    const controller = new AbortController()
    const response = await f.request('/plugins/events', {
      cookie: member.cookie, csrf: member.csrf, origin: f.origin, signal: controller.signal,
    })
    expect(response.status).toBe(200)
    await waitUntil(
      () => f.auditRows('boss_agent_owner_native.sse.admitted').some(row => row.subject === userId),
      'sse-admitted',
    )

    const reset = await f.rpc(admin, 'principal/reset-password', { userId })
    expect(reset.response.status).toBe(200)
    await waitUntil(
      () => f.auditRows('boss_agent_owner_native.sse.revoke').some(row => row.deny_code === 'principal-password-reset'),
      'sse-revoke-audited',
    )
    expect(f.runtime.eventStreams.at(-1)!.source.destroyed).toBe(true)
    expect(countLoginSessions(f, userId)).toBe(0)
    const stale = await f.rpc(member, 'profile/me', {})
    expect(stale.response.status).toBe(401)
    expect(stale.body.error?.code).toBe('boss-agent-login-required')
    controller.abort()
  })

  it('change-role：WS 断流原因码 principal-role-changed，重登后才获得新角色', async () => {
    const f = await fixture()
    const upstream = new UpstreamMux()
    upstreamServers.push(upstream)
    f.runtime.setAuthority(`127.0.0.1:${await upstream.listen()}`)
    const admin = await f.login('tenant-a', 'owner-a', 'admin-matrix-password-1')
    const { auth: member, userId } = await provisionActiveMember(f, admin, 'member-016c')
    const client = await openClientSocket(f.origin, member)
    await client.opened

    const changed = await f.rpc(admin, 'principal/change-role', { userId, role: 'admin' })
    expect(changed.response.status).toBe(200)
    expect(await client.closed).toEqual({ code: 1008, reason: 'native-stream-revoked' })
    await waitUntil(
      () => f.auditRows('boss_agent_owner_native.stream.revoke').some(row => row.deny_code === 'principal-role-changed'),
      'role-change-revoke-audited',
    )
    // 旧会话已删；库行角色已变更，但必须重新登录才产生新会话快照。
    expect(countLoginSessions(f, userId)).toBe(0)
    const stale = await f.rpc(member, 'principal/list', {})
    expect(stale.response.status).toBe(401)
    const roleRow = f.storage.prepare<{ role: string }>(
      'SELECT role FROM boss_agent_owner_principals WHERE tenant_id=? AND user_id=?',
    ).get('tenant-a', userId)
    expect(roleRow?.role).toBe('admin')
  })

  it('裁决②：撤流抛错不影响数据库状态，旧 cookie 后续请求仍 fail-closed 401', async () => {
    const f = await fixture()
    const admin = await f.login('tenant-a', 'owner-a', 'admin-matrix-password-1')
    const { auth: member, userId } = await provisionActiveMember(f, admin, 'member-016d')

    const streams = (f.gateway as unknown as {
      streams: { revoke: (selector: unknown, reason: string) => void }
    }).streams
    const originalRevoke = streams.revoke.bind(streams)
    // 选择性注入：每请求入口的 runtime-generation 对账也调 revoke，须透传；
    // 只让 principal 撤权路径（选择器命中目标 userId）抛错，精确验证
    // commitPrincipalRevocation 的 catch——裁决②断流失败不影响数据库状态。
    streams.revoke = ((selector: { userId?: string }, reason: string) => {
      if (selector.userId === userId) throw new Error('simulated-stream-revoke-failure')
      originalRevoke(selector as never, reason)
    }) as typeof streams.revoke
    try {
      const disabled = await f.rpc(admin, 'principal/disable', { userId })
      // 服务层事务已提交：撤流失败被捕获并审计，RPC 仍成功返回。
      expect(disabled.response.status).toBe(200)
      const failureAudit = f.auditRows('boss_agent_owner_owner.principal.stream-revoke')
      expect(failureAudit).toContainEqual(expect.objectContaining({
        kind: 'AUTH_DENIED', deny_code: 'simulated-stream-revoke-failure',
      }))
    } finally {
      streams.revoke = originalRevoke
    }
    expect(countLoginSessions(f, userId)).toBe(0)
    const stale = await f.rpc(member, 'session/list', {})
    expect(stale.response.status).toBe(401)
    expect(stale.body.error?.code).toBe('boss-agent-login-required')
    // 禁用已落库：即使用正确密码也无法重新登录。
    const relogin = await f.request('/login', {
      method: 'POST',
      body: { tenantId: 'tenant-a', userId, password: `member-secret-${userId}-123` },
    })
    expect(relogin.status).toBe(403)
    expect((await relogin.json() as { error: { code: string } }).error.code).toBe('login-denied')
  })
})

describe('TASK-OMU-05 · TEST-OMU-017 快照不一致 fail-closed 与自我保护/最后 admin 不变量', () => {
  it('member 会话快照与库不一致（角色/禁用/强制改密）一律 owner-current-principal-required', async () => {
    const f = await fixture()
    const admin = await f.login('tenant-a', 'owner-a', 'admin-matrix-password-1')
    const { auth: member, userId } = await provisionActiveMember(f, admin, 'member-017')

    // 库内提权但会话快照仍是 member：实时读库比对不一致，fail-closed。
    f.storage.prepare(
      'UPDATE boss_agent_owner_principals SET role=\'admin\' WHERE tenant_id=? AND user_id=?',
    ).run('tenant-a', userId)
    let denied = await f.rpc(member, 'profile/me', {})
    expect(denied.response.status).toBe(403)
    expect(denied.body.error?.code).toBe('owner-current-principal-required')

    f.storage.prepare(
      'UPDATE boss_agent_owner_principals SET role=\'member\', disabled=1 WHERE tenant_id=? AND user_id=?',
    ).run('tenant-a', userId)
    denied = await f.rpc(member, 'session/list', {})
    expect(denied.response.status).toBe(403)
    expect(denied.body.error?.code).toBe('owner-current-principal-required')

    f.storage.prepare(
      'UPDATE boss_agent_owner_principals SET disabled=0, must_change=1 WHERE tenant_id=? AND user_id=?',
    ).run('tenant-a', userId)
    denied = await f.rpc(member, 'butler/state', {})
    expect(denied.response.status).toBe(403)
    expect(denied.body.error?.code).toBe('owner-current-principal-required')
    // 会话行仍在（直接 SQL 不动会话表），拒绝来自实时断言而非 401 认证层。
    expect(countLoginSessions(f, userId)).toBe(1)
  })

  it('admin 会话快照与库不一致同样 fail-closed，且 native 面同步拒绝', async () => {
    const f = await fixture()
    const admin = await f.login('tenant-a', 'owner-a', 'admin-matrix-password-1')
    f.storage.prepare(
      'UPDATE boss_agent_owner_principals SET role=\'member\' WHERE tenant_id=? AND user_id=?',
    ).run('tenant-a', 'owner-a')

    const deniedOwner = await f.rpc(admin, 'principal/list', {})
    expect(deniedOwner.response.status).toBe(403)
    expect(deniedOwner.body.error?.code).toBe('owner-current-principal-required')
    const deniedNative = await f.rpc(admin, 'session/list', {}, false)
    expect(deniedNative.response.status).toBe(403)
    expect(deniedNative.body.error?.code).toBe('owner-current-principal-required')

    f.storage.prepare(
      'UPDATE boss_agent_owner_principals SET role=\'admin\' WHERE tenant_id=? AND user_id=?',
    ).run('tenant-a', 'owner-a')
    const recovered = await f.rpc(admin, 'principal/list', {})
    expect(recovered.response.status).toBe(200)
  })

  it('SEC-OMU-004 自我保护：自禁用/自改角色/自重置密码网关 403 principal-self-action-denied', async () => {
    const f = await fixture()
    const admin = await f.login('tenant-a', 'owner-a', 'admin-matrix-password-1')
    for (const method of ['principal/disable', 'principal/change-role', 'principal/reset-password']) {
      const args = method === 'principal/change-role'
        ? { userId: 'owner-a', role: 'member' }
        : { userId: 'owner-a' }
      const denied = await f.rpc(admin, method, args)
      expect(denied.response.status, `${method} 自我动作状态码`).toBe(403)
      expect(denied.body.error?.code).toBe('principal-self-action-denied')
      const audit = f.auditRows(`boss_agent_owner_owner.rpc.${method}`)
      expect(audit.some(row => row.kind === 'AUTH_DENIED'
        && row.deny_code === 'principal-self-action-denied')).toBe(true)
    }
    // 自拒不变量：admin 会话仍然有效。
    expect((await f.rpc(admin, 'profile/me', {})).response.status).toBe(200)
  })

  it('SEC-OMU-004 最后 admin：事务内 COUNT 守卫 last-admin-protected 且整事务回滚', async () => {
    const f = await fixture()
    const admin = await f.login('tenant-a', 'owner-a', 'admin-matrix-password-1')
    const created = await f.rpc(admin, 'principal/create', { userId: 'admin-2', role: 'admin' })
    expect(created.response.status).toBe(200)
    // 先禁用 admin-2：租户启用态 admin 仅剩 owner-a 一人。
    expect(() => f.owners.disablePrincipal(
      { tenantId: 'tenant-a', userId: 'owner-a', role: 'admin' }, 'admin-2',
    )).not.toThrow()
    // 再尝试降级（已禁用的）第二名 admin：COUNT 启用态 admin=1 → 守卫拒绝。
    expect(() => f.owners.changePrincipalRole(
      { tenantId: 'tenant-a', userId: 'owner-a', role: 'admin' }, 'admin-2', 'member',
    )).toThrow('last-admin-protected')
    const row = f.storage.prepare<{ role: string; disabled: number }>(
      'SELECT role, disabled FROM boss_agent_owner_principals WHERE tenant_id=? AND user_id=?',
    ).get('tenant-a', 'admin-2')
    // 整事务回滚：角色仍是 admin。
    expect(row).toEqual({ role: 'admin', disabled: 1 })
    const audit = f.auditRows('boss_agent_owner_principal.role.change')
    expect(audit.some(entry => entry.deny_code === 'last-admin-protected')).toBe(true)
  })
})

describe('TASK-OMU-05 · TEST-OMU-018 member 正路径不被矩阵误拒与 must_change 挂起全拒', () => {
  it('member 22 个登记方法全部通过矩阵闸（业务错误不得是矩阵拒绝码），含 11 条 200 正路径', async () => {
    const f = await fixture()
    const admin = await f.login('tenant-a', 'owner-a', 'admin-matrix-password-1')
    const { auth: member } = await provisionActiveMember(f, admin, 'member-018')

    const happy200 = new Map<string, Record<string, unknown>>([
      ['profile/me', {}],
      ['profile/rename', { displayName: '成员新显示名' }],
      ['session/list', {}],
      ['session/archived', {}],
      ['session/catalog', {}],
      ['butler/enter', {}],
      ['butler/state', {}],
      ['butler/session', {}],
      ['employee/list', {}],
      ['skill/list', {}],
      ['confirmation/pending', {}],
    ])
    for (const [method, args] of happy200) {
      const ok = await f.rpc(member, method, args)
      expect(ok.response.status, `${method} member 正路径应 200`).toBe(200)
      expect(ok.body.result?.ok).toBe(true)
    }

    // 其余 11 个方法按最小入参触发：允许业务校验失败，但绝不允许矩阵层拒绝/401。
    // 复审 MINOR-2：capability/issue、capability/authorize 的 200 正路径在批次 1 无法构造——
    // member 治理策略行不可得（ISSUE-OMU-014 阻断点 A），正路径用例随批次 2 跨用户授权补齐；
    // 此处不断言成功，只保证矩阵不越位拒绝，覆盖边界如实标注而非弱化。
    const businessArgs = new Map<string, Record<string, unknown>>([
      ['session/create', {}],
      ['session/resume', { sessionId: 'session-unknown' }],
      ['session/reconcile', { employeeSessionId: 'employee-unknown' }],
      ['session/upgrade', { employeeSessionId: 'employee-unknown' }],
      ['skill/inspect', { name: 'nonexistent-skill' }],
      ['knowledge/ticket', {}],
      ['knowledge/self-join', { spaceId: 'space-unknown', role: 'reader' }],
      ['business/recovery', { employeeSessionId: 'employee-unknown' }],
      ['capability/issue', {}],
      ['capability/authorize', {}],
      ['answer-review/status', { sessionId: 'session-unknown', turns: [1] }],
    ])
    expect(happy200.size + businessArgs.size).toBe(MEMBER_RPC_ALLOWED.size)
    for (const [method, args] of businessArgs) {
      const response = await f.rpc(member, method, args)
      expect(response.response.status, `${method} 不应 401`).not.toBe(401)
      const code = String(response.body.error?.code ?? '')
      expect(MATRIX_DENY_CODES.has(code), `${method} 被矩阵误拒: ${code}`).toBe(false)
    }
  })

  it('must_change 挂起期除 password/change 外全拒，对 member 与 admin 两角色同效', async () => {
    const f = await fixture()
    const admin = await f.login('tenant-a', 'owner-a', 'admin-matrix-password-1')

    for (const { userId, role } of [
      { userId: 'pending-member', role: 'member' as const },
      { userId: 'pending-admin', role: 'admin' as const },
    ]) {
      const { initialPassword, pending } = await provisionPrincipal(f, admin, userId, role)
      // member 面与 admin 面方法在挂起期都被 assertActive/assertAdmin 拦下。
      const memberMethod = await f.rpc(pending, 'profile/me', {})
      expect(memberMethod.response.status).toBe(403)
      expect(memberMethod.body.error?.code).toBe('owner-current-principal-required')
      const adminMethod = await f.rpc(pending, 'principal/list', {})
      expect(adminMethod.response.status).toBe(403)
      expect(adminMethod.body.error?.code).toBe('owner-current-principal-required')
      const native = await f.rpc(pending, 'session/list', {}, false)
      expect(native.response.status).toBe(403)
      expect(native.body.error?.code).toBe('owner-current-principal-required')
      // 唯一放行：自助改密，成功后同会话激活。
      const changed = await f.rpc(pending, 'password/change', {
        currentPassword: initialPassword, nextPassword: `pending-secret-${userId}-1`,
      })
      expect(changed.response.status).toBe(200)
      const activated = await f.rpc(pending, 'profile/me', {})
      expect(activated.response.status).toBe(200)
    }
  })

  it('ISSUE-015 NIT A 回归：$events/result 上游中继失败只留一条 AUTHORIZED，不补 AUTH_DENIED', async () => {
    const f = await fixture()
    const upstream = new UpstreamMux()
    upstreamServers.push(upstream)
    f.runtime.setAuthority(`127.0.0.1:${await upstream.listen()}`)
    const admin = await f.login('tenant-a', 'owner-a', 'admin-matrix-password-1')
    const client = await openClientSocket(f.origin, admin)
    await client.opened
    await waitUntil(() => upstream.sockets.size === 1, 'upstream-open')
    const openFrame = JSON.stringify({
      type: 'open', streamId: 'stream-events', endpoint: '$events', payload: { args: {} },
    })
    client.socket.send(openFrame)
    await waitUntil(() => upstream.messages.includes(openFrame), 'events-open')
    upstream.send(JSON.stringify({
      type: 'item', streamId: 'stream-events',
      value: { type: 'ready', clientId: 'client-audit-nonce', host: { home: '/owner' } },
    }))
    const butler = await f.sessions.currentButlerSession({ tenantId: 'tenant-a', userId: 'owner-a', role: 'admin' })
    upstream.send(JSON.stringify({
      type: 'item', streamId: 'stream-events',
      value: {
        type: 'waterfall', event: 'approval/request', eventId: 'event-audit-nonce',
        agentId: butler.sessionId, request: { title: 'Relay failure audit' },
      },
    }))
    await waitUntil(() => client.messages.some(message => message.includes('event-audit-nonce')),
      'approval-received')

    // 合法相关性 + 合法 outcome 必须让闸口内成功审计落库，再由上游非 200 触发 relay 失败。
    const originalRawRpc = f.runtime.rawRpc.bind(f.runtime)
    f.runtime.rawRpc = async (path, body) => {
      if (path === '/api/$events/result') {
        return { status: 403, contentType: 'application/json', body: Buffer.from('') }
      }
      return originalRawRpc(path, body)
    }
    const response = await f.request('/api/$events/result', {
      method: 'POST', cookie: admin.cookie, csrf: admin.csrf,
      body: {
        type: 'client-request', rpcId: 'audit-nonce-rpc', method: '$events/result',
        payload: { args: {
          clientId: 'client-audit-nonce', eventId: 'event-audit-nonce',
          outcome: { kind: 'result', value: 'rejected' },
        } },
      },
    })
    expect(response.status).toBe(403)
    expect((await response.json() as any).error.code).toBe('harness-rpc-denied')
    const rows = f.auditRows('boss_agent_owner_harness.rpc.$events/result')
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ kind: 'AUTHORIZED', deny_code: null })
    client.socket.close()
  })

  it('member 全程零批次 2 符号：解析层/业务角色/挂起列不得在任一生产码目录出现（MINOR-3 复审补强：单文件扫描扩为四生产根递归）', () => {
    const productionRoots = [
      '../../apps/owner-web/src',
      '../../apps/capability-api/src',
      '../../packages/boss-agent-contracts/src',
      '../../plugins/boss-agent-web-ui/src',
    ].map(relative => fileURLToPath(new URL(relative, import.meta.url)))
    const forbidden = [
      'authorization-resolver', 'roleSubjects', 'suspended_at', 'business_role', 'businessRole',
    ]
    const violations: string[] = []
    for (const root of productionRoots) {
      for (const relative of readdirSync(root, { recursive: true }) as string[]) {
        if (!relative.endsWith('.ts')) continue
        const source = readFileSync(join(root, relative), 'utf8')
        for (const symbol of forbidden) {
          if (source.includes(symbol)) violations.push(`${relative}: ${symbol}`)
        }
      }
    }
    expect(violations, `批次 2 符号泄漏到生产码：${violations.join('; ')}`).toEqual([])
    // 回归：网关单文件扫描（原 TEST-018 断言）作为四根扫描的子集仍然成立。
    expect(readFileSync(gatewaySourcePath, 'utf8').includes('authorization-resolver')).toBe(false)
  })
})

/**
 * R3 安全复审 F1/F3/F4 网关级回归（TEST-OMU-079/081/082/084）：
 * - 079：harness 进程级全局工作区注册表写方法与宿主目录选择器对 member 一律
 *   native-rpc-admin-only，闸口短路不到达 runtime.rawRpc；
 * - 081：native 平面外部 session/create 只能锚定 Principal 自己的托管工作区 id；
 * - 082：外部 workspace/create 的 path 必须解析在本 Principal 两个托管根内；
 * - 084：R-1 阻断收口——owner JSON-RPC 平面 session/create 同判据归属谓词 +
 *   入参形状白名单（嵌套 request 走私/伪造身份键丢弃）。
 * 负向用例逐方法锁稳定错误码 + AUTH_DENIED 审计 + rawCalls 零增长（铁律 11）。
 */
describe('R3 F1/F4 · TEST-OMU-079 member 调工作区注册表写与目录选择器一律 admin-only', () => {
  it('10 个新增 admin-only native 方法 403 短路，archive/unarchive 不在其列', async () => {
    const f = await fixture()
    const admin = await f.login('tenant-a', 'owner-a', 'admin-matrix-password-1')
    const { auth: member } = await provisionActiveMember(f, admin, 'member-079')

    const registryWrites: Array<[string, Record<string, unknown>]> = [
      ['workspace/create', { request: { path: '/etc/passwd' } }],
      ['workspace/rename', { request: { workspaceId: 'workspace-victim', title: 'x' } }],
      ['workspace/delete', { request: { workspaceId: 'workspace-victim' } }],
      ['workspace/insertBefore', { request: { workspaceId: 'workspace-victim' } }],
      ['workspace/insertSessionBefore', { request: { workspaceId: 'workspace-victim', sessionId: 's' } }],
      ['workspace/pinSession', { request: { workspaceId: 'workspace-victim', sessionId: 's' } }],
      ['workspace/unpinSession', { request: { workspaceId: 'workspace-victim', sessionId: 's' } }],
      ['directoryPicker/pick', {}],
      ['directoryPicker/list', {}],
      ['directoryPicker/createDirectory', { request: { path: '/tmp' } }],
    ]
    expect(registryWrites).toHaveLength(10)
    for (const [method, args] of registryWrites) {
      const before = f.runtime.rawCalls.length
      const denied = await f.rpc(member, method, args, false)
      expect(denied.response.status, `${method} member 越权状态码`).toBe(403)
      expect(denied.body.error?.code, `${method} member 越权错误码`).toBe('native-rpc-admin-only')
      expect(f.runtime.rawCalls.length, `${method} 不得转发上游 harness`).toBe(before)
      const audit = f.auditRows(`boss_agent_owner_harness.rpc.${method}`)
      expect(audit.some(row => row.kind === 'AUTH_DENIED'
        && row.deny_code === 'native-rpc-admin-only' && row.subject === 'member-079'),
        `${method} 应落 member-079 AUTH_DENIED`).toBe(true)
    }

    // 对照组：archive/unarchive 是 member 保留的工作区面（适配器归属拦截），
    // 越过角色闸后在适配器拦截点因缺 target 报 native-session-id-required，
    // 错误码必须不是 native-rpc-admin-only。
    for (const method of ['workspace/archiveSession', 'workspace/unarchiveSession']) {
      const passedRoleGate = await f.rpc(member, method, {}, false)
      expect(passedRoleGate.response.status).toBe(403)
      expect(passedRoleGate.body.error?.code).not.toBe('native-rpc-admin-only')
      expect(passedRoleGate.body.error?.code).toBe('native-session-id-required')
    }
  })
})

describe('R3 F3 · TEST-OMU-081 外部 session/create 工作区归属谓词', () => {
  it('member/admin 锚定非托管 workspaceId 一律 403，本人托管 id 放行', async () => {
    const f = await fixture()
    const admin = await f.login('tenant-a', 'owner-a', 'admin-matrix-password-1')
    const { auth: member } = await provisionActiveMember(f, admin, 'member-081')

    // 全新 Principal 无任何托管工作区：伪造 workspaceId 在角色闸之后被归属谓词拒绝。
    for (const [actor, subject] of [[member, 'member-081'], [admin, 'owner-a']] as const) {
      const before = f.runtime.rawCalls.length
      const denied = await f.rpc(actor, 'session/create', {
        request: { workspaceId: 'workspace-victim' },
      }, false)
      expect(denied.response.status, `${subject} 外部工作区锚定状态码`).toBe(403)
      expect(denied.body.error?.code).toBe('native-workspace-ownership-denied')
      expect(f.runtime.rawCalls.length, `${subject} 拒绝不得转发 rawRpc`).toBe(before)
      const audit = f.auditRows('boss_agent_owner_harness.rpc.session/create')
      expect(audit.some(row => row.kind === 'AUTH_DENIED'
        && row.deny_code === 'native-workspace-ownership-denied' && row.subject === subject)).toBe(true)
    }

    // member 无参 session/create 经适配器确保本人 Boss 托管工作区（vaulted rpc，
    // 不经 rawRpc），成功后该 id 进入归属集合，带 id 再建会话放行。
    const first = await f.rpc(member, 'session/create', {}, false)
    expect(first.response.status).toBe(200)
    expect(first.body.result?.ok).toBe(true)
    const ownedWorkspaceId = first.body.result.value.workspaceId as string
    expect(typeof ownedWorkspaceId).toBe('string')
    expect(ownedWorkspaceId.length).toBeGreaterThan(0)
    const second = await f.rpc(member, 'session/create', {
      request: { workspaceId: ownedWorkspaceId },
    }, false)
    expect(second.response.status).toBe(200)
    expect(second.body.result?.ok).toBe(true)

    // 对照：另一 member 首登改密会自动建智能助手会话（gateway password/change →
    // ensureButlerSession），其归属集合不含任何员工型工作区 id。FakeHarnessRuntime
    // 对 boss 路径返回常量 'workspace-owner'（真实 harness id 全局唯一、不碰撞），
    // 跨 Principal 的集合互斥在 session-adapter.test.ts 用持久化行直接断言。
    const { auth: memberB } = await provisionActiveMember(f, admin, 'member-081-b')
    const cross = await f.rpc(memberB, 'session/create', {
      request: { workspaceId: 'workspace-employee-99' },
    }, false)
    expect(cross.response.status).toBe(403)
    expect(cross.body.error?.code).toBe('native-workspace-ownership-denied')
  })
})

describe('R3 F3 · TEST-OMU-082 外部 workspace/create 托管根禁闭', () => {
  it('越界/逃逸/非字符串 path 403 native-workspace-path-denied，两根内 path 转发', async () => {
    const f = await fixture()
    const admin = await f.login('tenant-a', 'owner-a', 'admin-matrix-password-1')

    const bossRoot = join(f.directory, 'Boss Agent-租户工作区', 'tenant-a', 'owner-a')
    const employeeRoot = join(f.directory, 'Boss Agent-AI-员工工作区', 'tenant-a', 'owner-a')
    const deniedPaths: Array<[string, unknown]> = [
      ['宿主绝对路径越界', '/etc/passwd'],
      ['.. 归一化逃逸到另一 Principal', join(bossRoot, '..', '..', 'tenant-b', 'owner-b', 'x')],
      ['同租户另一 user 段', join(f.directory, 'Boss Agent-租户工作区', 'tenant-a', 'owner-b', 'x')],
      ['缺省 path（非字符串）', undefined],
    ]
    for (const [label, path] of deniedPaths) {
      const before = f.runtime.rawCalls.length
      const denied = await f.rpc(admin, 'workspace/create', { request: { path } }, false)
      expect(denied.response.status, `${label} 状态码`).toBe(403)
      expect(denied.body.error?.code, `${label} 错误码`).toBe('native-workspace-path-denied')
      expect(f.runtime.rawCalls.length, `${label} 不得转发上游`).toBe(before)
    }
    const pathDeniedAudit = f.auditRows('boss_agent_owner_harness.rpc.workspace/create')
      .filter(row => row.deny_code === 'native-workspace-path-denied')
    expect(pathDeniedAudit).toHaveLength(deniedPaths.length)

    // 两个托管根内的 path 放行并原样转发到 harness rawRpc。
    const allowedPaths = [
      join(bossRoot, 'Boss Agent 默认工作区'),
      join(employeeRoot, 'Analyst'),
    ]
    for (const path of allowedPaths) {
      const allowed = await f.rpc(admin, 'workspace/create', { request: { path } }, false)
      expect(allowed.response.status, `托管根内 path 应放行：${path}`).toBe(200)
      expect(allowed.body.result?.ok).toBe(true)
      const lastCall = f.runtime.rawCalls.at(-1)!
      expect(lastCall.path).toBe('/api/workspace/create')
      const forwarded = (lastCall.body as { payload?: { args?: { request?: { path?: string } } } })
      expect(forwarded.payload?.args?.request?.path).toBe(path)
    }
  })
})

/**
 * R3 R-1 阻断收口（TEST-OMU-084）：owner JSON-RPC 平面 session/create 的
 * workspaceId 归属谓词与入参白名单。TEST-OMU-081 仅覆盖 native 平面
 * （rpc owner=false 的 /api/<method>），本块固定 owner=true 的
 * /api/boss-agent/owner/session/create 入口——R-1 实证的缺口平面：
 * 1. 扁平伪造 workspaceId：member/admin 同判据 403 native-workspace-ownership-denied，
 *    owner 平面 AUTH_DENIED 留痕、harness 零调用、归属集不投毒；
 * 2. 嵌套 request.workspaceId 走私：网关白名单丢弃 request 键，退化为本人托管
 *    创建，受害者 id 不落库、不进 harness 线网、不进归属集；
 * 3. 正路径对照：无参托管创建 200，持本人托管 id 再创建 200；
 * 4. 伪造身份键（tenantId/userId/principal/runtime）经白名单丢弃，落库行
 *    tenant/user 恒为服务端派生的登录人；
 * 5. 跨 Principal 对照：另一 member 持同一伪造 id 同样 403；
 * 6. 输入卫生（复审 F3）：数组/数字型 workspaceId 与未知键被投影丢弃，退化
 *    为本人托管创建 200；白名单回退裸透传（M2）时该用例转红（穿透致 400）。
 */
describe('R3 R-1 · TEST-OMU-084 owner 平面 session/create 归属谓词与入参白名单', () => {
  it('扁平伪造 id 403 留痕不投毒；嵌套走私与伪造身份键被白名单丢弃；本人托管 id 放行', async () => {
    const f = await fixture()
    const admin = await f.login('tenant-a', 'owner-a', 'admin-matrix-password-1')
    const { auth: member } = await provisionActiveMember(f, admin, 'member-084')
    const memberPrincipal = { tenantId: 'tenant-a', userId: 'member-084', role: 'member' as const }
    const adminPrincipal = { tenantId: 'tenant-a', userId: 'owner-a', role: 'admin' as const }

    // 1. 扁平伪造 workspaceId：member 与 admin 在 owner 平面同判据 403。
    for (const [actor, subject, principal] of [
      [member, 'member-084', memberPrincipal],
      [admin, 'owner-a', adminPrincipal],
    ] as const) {
      const beforeCalls = f.runtime.calls.length
      const denied = await f.rpc(actor, 'session/create', { workspaceId: 'workspace-victim-r1' })
      expect(denied.response.status, `${subject} owner 平面伪造工作区状态码`).toBe(403)
      expect(denied.body.error?.code).toBe('native-workspace-ownership-denied')
      expect(f.runtime.calls.length, `${subject} 拒绝不得触达 harness`).toBe(beforeCalls)
      const audit = f.auditRows('boss_agent_owner_owner.rpc.session/create')
      expect(audit.some(row => row.kind === 'AUTH_DENIED'
        && row.deny_code === 'native-workspace-ownership-denied' && row.subject === subject),
      `${subject} 应落 owner 平面 AUTH_DENIED`).toBe(true)
      expect(f.sessions.ownedWorkspaceIds(principal).has('workspace-victim-r1'),
        `${subject} 归属集不得被投毒`).toBe(false)
    }

    // 2. 嵌套 request.workspaceId 走私：白名单丢弃未知键，退化为无参托管创建。
    const smuggled = await f.rpc(member, 'session/create', {
      request: { workspaceId: 'workspace-victim-r1-nested' },
    })
    expect(smuggled.response.status, '嵌套走私应被白名单降级为托管创建').toBe(200)
    expect(smuggled.body.result?.ok).toBe(true)
    const managedMapping = smuggled.body.result.value as { workspaceId?: string; employeeSessionId?: string }
    expect(managedMapping.workspaceId).toBeTruthy()
    expect(managedMapping.workspaceId).not.toBe('workspace-victim-r1-nested')
    expect(f.sessions.ownedWorkspaceIds(memberPrincipal).has('workspace-victim-r1-nested')).toBe(false)
    expect(f.runtime.calls.some(call => JSON.stringify(call).includes('workspace-victim-r1-nested')),
      '受害者 id 不得进入 harness 线网').toBe(false)

    // 3. 正路径对照：member 持本人托管 id 在 owner 平面再建会话放行。
    const ownedWorkspaceId = managedMapping.workspaceId as string
    const second = await f.rpc(member, 'session/create', { workspaceId: ownedWorkspaceId })
    expect(second.response.status).toBe(200)
    expect(second.body.result?.ok).toBe(true)

    // 4. 伪造身份键随白名单丢弃；新落库行租户/用户恒为登录人。
    const contraband = await f.rpc(member, 'session/create', {
      workspaceId: ownedWorkspaceId,
      tenantId: 'forged-tenant', userId: 'forged-user',
      principal: 'forged-principal', runtime: 'forged-runtime',
    })
    expect(contraband.response.status).toBe(200)
    const contrabandSessionId = (contraband.body.result.value as { employeeSessionId: string }).employeeSessionId
    const row = f.storage.prepare<{ tenant_id: string; user_id: string }>(
      'SELECT tenant_id,user_id FROM boss_agent_owner_employee_sessions WHERE employee_session_id=?',
    ).get(contrabandSessionId)
    expect(row).toEqual({ tenant_id: 'tenant-a', user_id: 'member-084' })

    // 5. 跨 Principal 对照：另一 member 持同一伪造 id 在 owner 平面同样 403。
    const { auth: memberB } = await provisionActiveMember(f, admin, 'member-084-b')
    const cross = await f.rpc(memberB, 'session/create', { workspaceId: 'workspace-victim-r1' })
    expect(cross.response.status).toBe(403)
    expect(cross.body.error?.code).toBe('native-workspace-ownership-denied')
  })

  // 6. 输入卫生（第二轮独立复审 F3）：非字符串 workspaceId（数组/数字）经四键
  //    白名单的 typeof 字符串投影被静默丢弃，调用退化为本人托管创建（200），
  //    伪造值不进 harness 线网、不进归属集。把白名单第二闸的独立价值钉成红测试：
  //    回退为裸 args 透传（M2 变异）时，非字符串值穿透到适配器与 SQLite 绑定，
  //    接口返回 400，本用例首断言即转红（两条路径均 fail-closed，差异在输入卫生）。
  it('TEST-OMU-084: 非字符串 workspaceId 与未知键被白名单投影丢弃，退化托管创建而非 400', async () => {
    const f = await fixture()
    const admin = await f.login('tenant-a', 'owner-a', 'admin-matrix-password-1')
    const { auth: member } = await provisionActiveMember(f, admin, 'member-084-h')
    const memberPrincipal = { tenantId: 'tenant-a', userId: 'member-084-h', role: 'member' as const }

    for (const contraband of [['workspace-victim-array'], 424242] as const) {
      const hygiene = await f.rpc(member, 'session/create', {
        workspaceId: contraband as unknown as string,
        unknownKey: 'projected-away',
      })
      expect(hygiene.response.status,
        `非字符串 workspaceId 应被投影降级为托管创建：${JSON.stringify(contraband)}`).toBe(200)
      const mapping = hygiene.body.result.value as { workspaceId?: string; employeeSessionId?: string }
      expect(typeof mapping.workspaceId).toBe('string')
      expect(mapping.workspaceId).toBeTruthy()
      expect(mapping.workspaceId).not.toBe('workspace-victim-array')
      expect(f.runtime.calls.some(call => JSON.stringify(call).includes('workspace-victim-array')),
        '数组型伪造 id 不得进入 harness 线网').toBe(false)
      expect(f.sessions.ownedWorkspaceIds(memberPrincipal).has('workspace-victim-array'),
        '归属集不得被非字符串值投毒').toBe(false)
    }
  })
})

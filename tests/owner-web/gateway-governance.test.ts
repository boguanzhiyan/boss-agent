import { createServer, type Server } from 'node:http'
import { DatabaseSync } from 'node:sqlite'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { createRequire } from 'node:module'
import { OWNER_CONFIRMATION_ACTION } from '@boss-agent/contracts'
import { CredentialVault } from '@boss-agent/credential-vault'
import { OwnerReadOnlyService } from '@boss-agent/capability-api/lib/owner-readonly.js'
import {
  OwnerConnectionService,
  OwnerGateway,
  OwnerNativeToolService,
  OwnerOperationJournal,
  OwnerService,
  OwnerSessionAdapter,
  ReadOnlyConnectionExecutor,
} from '@boss-agent/owner-web'
import { BossAgentStorage } from '@boss-agent/storage'
import { loadMigrations } from '@boss-agent/storage/migrations'
import { FakeHarnessRuntime } from '../helpers/fake-harness-runtime.js'
import { FakeKms } from '../helpers/fake-kms.js'

const require = createRequire(import.meta.url)
// ws ships CJS; under `module: preserve` its runtime default export is the
// module namespace itself, so unwrap both shapes without `any`.
const wsModule = require('../../apps/owner-web/node_modules/ws') as typeof import('ws')
  & { default?: typeof import('ws') }
const ws = wsModule.default ?? wsModule
const { WebSocket, WebSocketServer } = ws
const migrationsDir = fileURLToPath(new URL('../../storage/migrations/', import.meta.url))
const directories: string[] = []
const cleanups: Array<() => void | Promise<void>> = []
const upstreamServers: Array<{ close(): void; port: number; socket?: InstanceType<typeof WebSocket> }> = []

afterEach(async () => {
  vi.restoreAllMocks()
  while (cleanups.length) await cleanups.pop()!()
  for (const server of upstreamServers.splice(0)) server.close()
  while (directories.length) rmSync(directories.pop()!, { recursive: true, force: true })
})

class UpstreamMux {
  readonly server: InstanceType<typeof WebSocketServer>
  readonly http: Server
  readonly sockets = new Set<InstanceType<typeof WebSocket>>()
  readonly messages: string[] = []
  readonly cookies: string[] = []
  onUpgrade?: () => void
  port = 0

  constructor() {
    this.server = new WebSocketServer({ noServer: true })
    this.http = createServer()
    this.http.on('upgrade', (request, socket, head) => {
      // 在 upstream 握手阶段、客户端 open 之前注入撤权，精确覆盖
      // NativeStreamGateway 等待 upstream open 的异步窗口。
      this.onUpgrade?.()
      this.cookies.push(String(request.headers.cookie ?? ''))
      this.server.handleUpgrade(request, socket, head, (client: InstanceType<typeof WebSocket>) => {
        this.sockets.add(client)
        client.on('message', (data: Buffer | string) => {
          this.messages.push(data.toString('utf8'))
        })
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

async function fixture(options: { now?: () => Date } = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'boss-agent-owner-governance-'))
  directories.push(directory)
  const storage = BossAgentStorage.open(join(directory, 'owner.db'))
  storage.runMigrations(loadMigrations(migrationsDir))
  const owners = new OwnerService(storage)
  const initialized = owners.initializeOwner('tenant-a', 'owner-a')
  const otherInitial = owners.initializeOwner('tenant-b', 'owner-b')
  owners.changePassword('tenant-b', 'owner-b', otherInitial.initialPassword, 'other-owner-password')
  owners.changePassword('tenant-a', 'owner-a', initialized.initialPassword, 'governance-owner-password')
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
  // Same frozen clock as the gateway: a real now() would let the login
  // TTL silently expire past 08:00 UTC on test day and flip this suite red.
  const analysis = new OwnerReadOnlyService(storage, owners, sessions, connections, journal, { now: options.now })
  const nativeTools = new OwnerNativeToolService(sessions, analysis, owners, connections)
  const gateway = new OwnerGateway(storage, {
    owners, connections, sessions, runtime, analysis, capabilities: analysis, nativeTools,
  }, { toolBridgeToken: 'synthetic-native-bridge-token', now: options.now })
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
      noOrigin?: boolean
      authorization?: string
      signal?: AbortSignal
    } = {},
  ) {
    const headers: Record<string, string> = {
      ...(options.noOrigin !== true && (options.body !== undefined || options.origin !== undefined))
        ? { origin: options.origin ?? origin }
        : {},
      ...options.body !== undefined ? { 'content-type': 'application/json' } : {},
      ...options.cookie ? { cookie: options.cookie } : {},
      ...options.csrf ? { 'x-boss-agent-csrf': options.csrf } : {},
      ...options.authorization ? { authorization: options.authorization } : {},
    }
    return fetch(`${origin}${path}`, {
      method: options.method ?? 'GET',
      headers,
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
      signal: options.signal,
      redirect: 'manual',
    })
  }

  async function login(tenantId = 'tenant-a', userId = 'owner-a', password = 'governance-owner-password') {
    const response = await request('/login', {
      method: 'POST', body: { tenantId, userId, password },
    })
    const body = await response.json() as Record<string, unknown>
    const entries = (response.headers as Headers & { getSetCookie?: () => string[] }).getSetCookie?.()
      ?? [response.headers.get('set-cookie') ?? '']
    const cookie = (name: string): string => entries
      .find(entry => entry.startsWith(`${name}=`))?.split(';')[0].slice(name.length + 1) ?? ''
    const session = cookie('boss-agent-session')
    const csrfCookie = cookie('boss-agent-csrf')
    const handoffBody = body.handoff as { nonce?: string; expiresAt?: string } | undefined
    const handoff = typeof handoffBody?.nonce === 'string' ? handoffBody.nonce : ''
    return {
      response, body, session, csrfCookie, handoff,
      cookie: `boss-agent-session=${session}; boss-agent-csrf=${csrfCookie}`,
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

  function auditRows(): Array<Record<string, unknown>> {
    return storage.prepare<Record<string, unknown>>(
      'SELECT tool_name,deny_code,arguments_snapshot FROM boss_agent_audit_events ORDER BY rowid',
    ).all()
  }

  function assertAudit(action: string, allowed: boolean, denyCode: string | null = null): void {
    const row = auditRows().find(event => event.tool_name === `boss_agent_owner_${action}`
      && event.deny_code === denyCode
      && (denyCode === null ? event.deny_code === null : true))
    expect(row, `Missing audit row for ${action} / ${denyCode ?? 'allowed'}`).toBeDefined()
    // Capability-service authorization events carry no snapshot allowlist and
    // persist arguments_snapshot as NULL; only assert non-secrecy on real rows.
    const snapshot: string | null = row!.arguments_snapshot as string | null
    expect(snapshot === null || !snapshot.includes('synthetic-harness-cookie')).toBe(true)
  }

  return {
    directory, storage, owners, connections, sessions, analysis, initialized,
    runtime, gateway, origin, request, login, rpc, auditRows, assertAudit, nativeTools,
  }
}

function handoffFromBody(body: Record<string, unknown>): string {
  if (typeof body.handoff === 'object' && body.handoff !== null
    && typeof (body.handoff as { nonce?: unknown }).nonce === 'string') {
    return (body.handoff as { nonce: string }).nonce
  }
  return ''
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

type ClientSocket = InstanceType<typeof WebSocket>

async function openClientSocket(
  origin: string,
  auth: { cookie: string; handoff?: string; csrf?: string },
  options: { query?: boolean; header?: boolean } = {},
): Promise<{
  socket: ClientSocket
  opened: Promise<void>
  closed: Promise<{ code: number; reason: string }>
  messages: string[]
}> {
  const url = new URL(`${origin.replace('http://', 'ws://')}/api/remote.mux`)
  if (options.query && auth.handoff !== undefined) url.searchParams.set('bossAgentHandoff', auth.handoff)
  const socket = new WebSocket(
    url.href,
    { headers: socketHeaders(origin, auth.cookie, auth.csrf, options.header === false ? undefined : auth.handoff) },
  )
  const denial = (status: number, cause?: unknown): Error => new Error(
    `upgrade-denied:${status}`,
    cause === undefined ? undefined : { cause },
  )
  const messages: string[] = []
  socket.on('message', (data: Buffer | string) => { messages.push(data.toString('utf8')) })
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

async function waitUntil(predicate: () => boolean, label: string): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (predicate()) return
    await new Promise<void>(resolve => setTimeout(resolve, 20))
  }
  throw new Error(`timed-out:${label}`)
}

function eventResultBody(clientId: string, eventId: string, outcome: Record<string, unknown>): Record<string, unknown> {
  return {
    type: 'client-request',
    rpcId: 'event-result-rpc',
    method: '$events/result',
    payload: { args: { clientId, eventId, outcome } },
  }
}

describe('TASK-OMU-08 · handoff 去 cookie 化', () => {
  it('TEST-OMU-026: 两个并发标签各自登录并用独立 nonce 升级 WS', async () => {
    const f = await fixture()
    const upstream = new UpstreamMux()
    upstreamServers.push(upstream)
    f.runtime.setAuthority(`127.0.0.1:${await upstream.listen()}`)
    const [tabA, tabB] = await Promise.all([f.login(), f.login()])
    expect(tabA.handoff).not.toBe(tabB.handoff)
    expect(tabA.cookie).not.toBe(tabB.cookie)

    const [socketA, socketB] = await Promise.all([
      openClientSocket(f.origin, tabA, { query: true, header: false }),
      openClientSocket(f.origin, tabB, { query: true, header: false }),
    ])
    await Promise.all([socketA.opened, socketB.opened])
    expect(socketA.socket.readyState).toBe(WebSocket.OPEN)
    expect(socketB.socket.readyState).toBe(WebSocket.OPEN)
    await waitUntil(() => socketA.messages.length > 0 && socketB.messages.length > 0, 'both-rotations')
    const nonceA = (JSON.parse(socketA.messages[0]!) as { value: { nonce: string } }).value.nonce
    const nonceB = (JSON.parse(socketB.messages[0]!) as { value: { nonce: string } }).value.nonce
    expect(nonceA).not.toBe(nonceB)
    expect(nonceA).not.toBe(tabA.handoff)
    expect(nonceB).not.toBe(tabB.handoff)
    f.assertAudit('native.stream.admitted', true)
    socketA.socket.close()
    socketB.socket.close()
  })

  it('TEST-OMU-027: 已消费的 nonce 重放被拒绝且审计码稳定', async () => {
    const f = await fixture()
    const upstream = new UpstreamMux()
    upstreamServers.push(upstream)
    f.runtime.setAuthority(`127.0.0.1:${await upstream.listen()}`)
    const auth = await f.login()
    const first = await openClientSocket(f.origin, auth, { query: true, header: false })
    await first.opened
    await waitUntil(() => first.messages.length > 0, 'rotation-received')

    const replay = await openClientSocket(f.origin, auth, { query: true, header: false })
    await expect(replay.opened).rejects.toBeDefined()
    expect((await replay.closed).code).toBe(403)
    f.assertAudit('native.stream.upgrade', false, 'owner-client-handoff-replayed')
    first.socket.close()
  })

  it('TEST-OMU-028: 另一个登录会话的 nonce 被拒绝且审计码稳定', async () => {
    const f = await fixture()
    const upstream = new UpstreamMux()
    upstreamServers.push(upstream)
    f.runtime.setAuthority(`127.0.0.1:${await upstream.listen()}`)
    const first = await f.login()
    const second = await f.login()
    const mismatched = await openClientSocket(
      f.origin, { ...second, handoff: first.handoff }, { query: true, header: false },
    )
    await expect(mismatched.opened).rejects.toBeDefined()
    expect((await mismatched.closed).code).toBe(403)
    f.assertAudit('native.stream.upgrade', false, 'owner-client-handoff-binding-denied')
  })

  it('缺少 nonce 时以稳定码拒绝', async () => {
    const f = await fixture()
    const auth = await f.login()
    const missing = await openClientSocket(f.origin, { cookie: auth.cookie, csrf: auth.csrf }, { header: false })
    await expect(missing.opened).rejects.toBeDefined()
    expect((await missing.closed).code).toBe(403)
    f.assertAudit('native.stream.upgrade', false, 'owner-client-handoff-required')
  })
})

describe('OwnerGateway native stream governance', () => {
  it('consumes one handoff per upgrade, rotates via first WS frame and fences replay, cross-login and expiry', async () => {
    const now = { value: Date.parse('2026-11-16T00:00:00.000Z') }
    const f = await fixture({ now: () => new Date(now.value) })
    const upstream = new UpstreamMux()
    upstreamServers.push(upstream)
    const port = await upstream.listen()
    f.runtime.setAuthority(`127.0.0.1:${port}`)
    const auth = await f.login()
    expect(auth.handoff).toMatch(/^[A-Za-z0-9_-]{43}$/u)

    expect(f.auditRows().filter(row => String(row.tool_name).includes('native.stream'))).toEqual([])
    const handoffRows = f.storage.prepare<{ used_at: string | null }>(
      'SELECT used_at FROM boss_agent_owner_client_handoffs',
    ).all()
    expect(handoffRows.length).toBeGreaterThan(0)
    expect(handoffRows.every(row => row.used_at === null)).toBe(true)
    expect(auth.csrf.length).toBeGreaterThan(0)
    expect(auth.response.headers.get('set-cookie') ?? '').not.toContain('boss-agent-owner-handoff')
    const first = await openClientSocket(f.origin, auth)
    await first.opened
    await waitUntil(() => first.messages.length > 0, 'first-handoff-frame')
    expect(upstream.cookies).toEqual(['dsh-auth=synthetic-harness-cookie'])
    const rotation = JSON.parse(first.messages[0]!) as {
      type: string
      streamId: string
      value: { type: string; nonce: string; expiresAt: string }
    }
    expect(rotation).toMatchObject({ type: 'item', streamId: 'boss-agent-handoff' })
    expect(rotation.value.type).toBe('boss-agent-handoff')
    expect(rotation.value.nonce).toMatch(/^[A-Za-z0-9_-]{43}$/u)
    expect(rotation.value.nonce).not.toBe(auth.handoff)
    expect(Date.parse(rotation.value.expiresAt)).toBeGreaterThan(now.value)
    expect(first.socket.readyState).toBe(WebSocket.OPEN)

    const replay = await openClientSocket(f.origin, auth)
    await expect(replay.opened).rejects.toBeDefined()
    expect((await replay.closed).code).toBe(403)

    const other = await f.login('tenant-b', 'owner-b', 'other-owner-password')
    const mismatched = await openClientSocket(f.origin, { ...other, handoff: auth.handoff })
    await expect(mismatched.opened).rejects.toBeDefined()
    expect((await mismatched.closed).code).toBe(403)

    const expiredAuth = await f.login()
    now.value += 21_000
    const expired = await openClientSocket(f.origin, expiredAuth)
    await expect(expired.opened).rejects.toBeDefined()
    expect((await expired.closed).code).toBe(403)
    now.value -= 21_000
    f.assertAudit('native.stream.upgrade', false, 'owner-client-handoff-expired')
    f.assertAudit('native.stream.upgrade', false, 'owner-client-handoff-binding-denied')
    f.assertAudit('native.stream.upgrade', false, 'owner-client-handoff-replayed')

    const second = await openClientSocket(f.origin, { ...auth, handoff: rotation.value.nonce })
    await second.opened
    expect(second.socket.readyState).toBe(WebSocket.OPEN)
    second.socket.close()
    first.socket.close()
  })

  it('recomputes WS authorization per frame and revokes on policy, logout and generation changes', async () => {
    const f = await fixture()
    const upstream = new UpstreamMux()
    upstreamServers.push(upstream)
    f.runtime.setAuthority(`127.0.0.1:${await upstream.listen()}`)
    const auth = await f.login()
    const first = await openClientSocket(f.origin, auth)
    await first.opened
    await waitUntil(() => upstream.sockets.size === 1, 'upstream-open')

    const openFrame = JSON.stringify({
      type: 'open', streamId: 'stream-events', endpoint: '$events', payload: { args: {} },
    })
    first.socket.send(openFrame)
    await waitUntil(() => upstream.messages.includes(openFrame), 'open-forwarded')
    upstream.send(JSON.stringify({
      type: 'item', streamId: 'stream-events',
      value: { type: 'ready', clientId: 'client-1', host: { home: '/owner' } },
    }))
    await waitUntil(() => upstream.messages.length >= 1, 'downlink-processed')

    const butler = await f.sessions.currentButlerSession({ tenantId: 'tenant-a', userId: 'owner-a', role: 'admin' })
    // Per-frame recomputation runs on DOWNLINK items: uplink items are denied
    // outright (native-stream-uplink-denied), so the capability check is exercised
    // by a harness-pushed tool/call frame. The butler employee holds no data
    // scopes, so governance denies the referenced scope before forwarding.
    const denyFrame = JSON.stringify({
      type: 'item', streamId: 'stream-events',
      value: {
        type: 'tool/call', name: 'boss_agent_data_analyze',
        arguments: { connectionId: 'metrics', scope: 'metrics:read' },
      },
    })
    upstream.send(denyFrame)
    await waitUntil(() => f.auditRows().some(row =>
      row.tool_name === 'boss_agent_owner_data_analyze' && row.deny_code === 'out-of-scope'),
      'capability-deny-audited')
    const denied = await first.closed
    expect(denied).toEqual({ code: 1008, reason: 'native-stream-revoked' })
    expect(f.auditRows().some(row => row.tool_name === 'boss_agent_owner_native.stream.downlink'
      && row.deny_code === 'native-stream-upstream-frame-invalid')).toBe(true)

    const auth2 = await f.login()
    const second = await openClientSocket(f.origin, auth2)
    await second.opened
    await waitUntil(() => upstream.sockets.size === 1, 'second-upstream-open')
    const logout = await f.request('/logout', {
      method: 'POST', body: {}, cookie: auth2.cookie, csrf: auth2.csrf,
    })
    expect(logout.status).toBe(200)
    expect((await second.closed).code).toBe(1008)
    f.assertAudit('native.stream.revoke', false, 'owner-logout')

    const auth3 = await f.login()
    const third = await openClientSocket(f.origin, auth3)
    await third.opened
    await waitUntil(() => upstream.sockets.size === 1, 'third-upstream-open')
    f.runtime.restart('generation-2')
    await f.request('/', { cookie: auth3.cookie })
    expect((await third.closed).code).toBe(1008)
    f.assertAudit('native.stream.revoke', false, 'runtime-generation-changed')
    expect(butler.employeeDefinitionId).toBe('ai-butler')
  })

  it('correlates one event result, denies allowed-once and validates user-question answers', async () => {
    const f = await fixture()
    const upstream = new UpstreamMux()
    upstreamServers.push(upstream)
    f.runtime.setAuthority(`127.0.0.1:${await upstream.listen()}`)
    const auth = await f.login()
    const client = await openClientSocket(f.origin, auth)
    await client.opened
    await waitUntil(() => upstream.sockets.size === 1, 'upstream-open')
    const openFrame = JSON.stringify({
      type: 'open', streamId: 'stream-events', endpoint: '$events', payload: { args: {} },
    })
    client.socket.send(openFrame)
    await waitUntil(() => upstream.messages.includes(openFrame), 'events-open')
    upstream.send(JSON.stringify({
      type: 'item', streamId: 'stream-events',
      value: { type: 'ready', clientId: 'client-1', host: { home: '/owner' } },
    }))
    const butler = await f.sessions.currentButlerSession({ tenantId: 'tenant-a', userId: 'owner-a', role: 'admin' })
    upstream.send(JSON.stringify({
      type: 'item', streamId: 'stream-events',
      value: {
        type: 'waterfall', event: 'approval/request', eventId: 'event-approval',
        agentId: butler.sessionId, request: { title: 'One-shot tool approval' },
      },
    }))
    upstream.send(JSON.stringify({
      type: 'item', streamId: 'stream-events',
      value: {
        type: 'waterfall', event: 'user-questions/request', eventId: 'event-question',
        agentId: butler.sessionId, request: { questions: [] },
      },
    }))
    await waitUntil(() => client.messages.some(m => m.includes('"approval/request"')),
      'approval-waterfall-received')
    await waitUntil(() => client.messages.some(m => m.includes('"user-questions/request"')),
      'question-waterfall-received')

    const allowedOnce = await f.request('/api/$events/result', {
      method: 'POST', cookie: auth.cookie, csrf: auth.csrf,
      body: eventResultBody('client-1', 'event-approval', { kind: 'result', value: 'allowed-once' }),
    })
    expect(allowedOnce.status).toBe(403)
    expect((await allowedOnce.json() as any).error.code).toBe('native-tool-approval-plane-denied')

    const rejected = await f.request('/api/$events/result', {
      method: 'POST', cookie: auth.cookie, csrf: auth.csrf,
      body: eventResultBody('client-1', 'event-approval', { kind: 'result', value: 'rejected' }),
    })
    expect(rejected.status).toBe(200)
    expect(f.runtime.rawCalls.at(-1)).toMatchObject({
      path: '/api/$events/result',
      body: expect.objectContaining({ method: '$events/result' }),
    })

    const replay = await f.request('/api/$events/result', {
      method: 'POST', cookie: auth.cookie, csrf: auth.csrf,
      body: eventResultBody('client-1', 'event-approval', { kind: 'result', value: 'rejected' }),
    })
    expect(replay.status).toBe(403)
    expect((await replay.json() as any).error.code).toBe('native-stream-event-correlation-denied')

    const invalidAnswers = await f.request('/api/$events/result', {
      method: 'POST', cookie: auth.cookie, csrf: auth.csrf,
      body: eventResultBody('client-1', 'event-question', {
        kind: 'result', value: { answers: [{ id: 'q1', selected: [1] }] },
      }),
    })
    expect(invalidAnswers.status).toBe(403)
    expect((await invalidAnswers.json() as any).error.code).toBe('native-stream-event-result-invalid')

    const validAnswers = await f.request('/api/$events/result', {
      method: 'POST', cookie: auth.cookie, csrf: auth.csrf,
      body: eventResultBody('client-1', 'event-question', {
        kind: 'result', value: { answers: [{ id: 'q1', selected: ['yes'], custom: '' }] },
      }),
    })
    expect(validAnswers.status).toBe(200)
    f.assertAudit('harness.rpc.$events/result', true)
    client.socket.close()
  })

  it('audits SSE before upstream open, validates frames per event and revokes per connection', async () => {
    const f = await fixture()
    const auth = await f.login()
    const controller = new AbortController()
    const admittedBeforeOpen = { value: false }
    f.runtime.onNativeEventStream = () => {
      admittedBeforeOpen.value = f.auditRows().some(row =>
        row.tool_name === 'boss_agent_owner_native.sse.admitted')
    }
    const response = await f.request('/plugins/events', {
      cookie: auth.cookie, csrf: auth.csrf, origin: f.origin, signal: controller.signal,
    })
    expect(response.status).toBe(200)
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect(response.headers.get('x-content-type-options')).toBe('nosniff')
    expect(admittedBeforeOpen.value).toBe(true)
    expect(f.runtime.nativeCalls).toContain('/plugins/events')
    f.assertAudit('native.sse.admitted', true)
    f.assertAudit('native.sse.connected', true)
    const reader = response.body!.getReader()
    // The fake harness opens the stream with only a `: connected` comment, which
    // parses to no frames; wait for the first real frame instead of an empty read.

    const graph = JSON.stringify({ type: 'graph', graph: { rev: 'r1', entries: [], batches: [] } })
    f.runtime.eventStreams.at(-1)!.push(`data: ${graph}\n\n`)
    const frame = await reader.read()
    expect(new TextDecoder().decode(frame.value)).toBe(`data: ${graph}\n\n`)
    expect(f.runtime.eventStreams.at(-1)!.source.destroyed).toBe(false)

    // SSE frames carry no tool references, so per-frame capability checks cannot
    // deny them; per-connection revocation is exercised through logout instead.
    const logout = await f.request('/logout', {
      method: 'POST', body: {}, cookie: auth.cookie, csrf: auth.csrf,
    })
    expect(logout.status).toBe(200)
    await waitUntil(() => f.auditRows().some(row => row.deny_code === 'owner-logout'),
      'sse-logout-revoke-audited')
    expect(f.runtime.eventStreams.at(-1)!.source.destroyed).toBe(true)
    f.assertAudit('native.sse.revoke', false, 'owner-logout')
    controller.abort()
  })

  it('rotates and revokes handoffs on password changes, authorization changes and logout', async () => {
    const f = await fixture()
    const auth = await f.login()
    const firstHandoff = auth.handoff
    const changed = await f.rpc(auth, 'password/change', {
      currentPassword: 'governance-owner-password', nextPassword: 'rotated-owner-password',
    })
    expect(changed.response.status).toBe(200)
    const rotated = handoffFromBody(changed.body)
    expect(rotated).toMatch(/^[A-Za-z0-9_-]{43}$/u)
    expect(rotated).not.toBe(firstHandoff)
    expect(changed.response.headers.get('set-cookie') ?? '').not.toContain('boss-agent-owner-handoff')
    const hash = createHash('sha256').update(firstHandoff).digest('hex')
    expect(f.storage.prepare<{ used_at: string | null }>(
      'SELECT used_at FROM boss_agent_owner_client_handoffs WHERE nonce_hash=?',
    ).get(hash)).toMatchObject({ used_at: null })

    // Real authorization-plane changes revoke streams and SSE connections by
    // principal; grant first so revoke/skill operate on a live capability.
    const dbPath = join(f.directory, 'metrics.db')
    const db = new DatabaseSync(dbPath)
    db.exec('CREATE TABLE metrics(amount INTEGER); INSERT INTO metrics VALUES (10),(20),(30)')
    db.close()
    await f.rpc(auth, 'connection/create', {
      connectionId: 'metrics', type: 'sqlite',
      config: { dbPath, sql: 'SELECT amount FROM metrics ORDER BY amount' },
      idempotencyKey: 'create-metrics',
    })
    const enabling = await f.rpc(auth, 'confirmation/request', {
      action: OWNER_CONFIRMATION_ACTION.enableConnection,
      resourceId: 'metrics', resourceVersion: 1,
      params: { connectionId: 'metrics', version: 1, enabled: true },
    })
    const enableChallenge = enabling.body.result.value
    await f.rpc(auth, 'confirmation/approve', {
      confirmationId: enableChallenge.confirmation.confirmationId, nonce: enableChallenge.nonce,
    })
    await f.rpc(auth, 'connection/enable', {
      connectionId: 'metrics', resourceVersion: 1,
      confirmationId: enableChallenge.confirmation.confirmationId, nonce: enableChallenge.nonce,
      idempotencyKey: 'enable-metrics',
    })
    await f.rpc(auth, 'employee/create', {
      employeeId: 'analyst', name: 'Analyst', persona: 'Read only', skills: ['analysis'],
      tools: ['connection.query', 'data.analyze'], scopes: ['metrics:read'],
      idempotencyKey: 'create-analyst',
    })
    const publishing = await f.rpc(auth, 'confirmation/request', {
      action: OWNER_CONFIRMATION_ACTION.publishEmployee,
      resourceId: 'analyst', resourceVersion: 1,
      params: { employeeId: 'analyst', version: 1, publish: true },
    })
    const publishChallenge = publishing.body.result.value
    await f.rpc(auth, 'confirmation/approve', {
      confirmationId: publishChallenge.confirmation.confirmationId, nonce: publishChallenge.nonce,
    })
    await f.rpc(auth, 'employee/publish', {
      employeeId: 'analyst', resourceVersion: 1,
      confirmationId: publishChallenge.confirmation.confirmationId, nonce: publishChallenge.nonce,
      idempotencyKey: 'publish-analyst',
    })
    const binding = await f.rpc(auth, 'confirmation/request', {
      action: OWNER_CONFIRMATION_ACTION.bindEmployeeConnection,
      resourceId: 'analyst', resourceVersion: 1,
      params: { employeeId: 'analyst', fromVersion: 1, connectionId: 'metrics', connectionVersion: 1 },
    })
    const bindChallenge = binding.body.result.value
    await f.rpc(auth, 'confirmation/approve', {
      confirmationId: bindChallenge.confirmation.confirmationId, nonce: bindChallenge.nonce,
    })
    await f.rpc(auth, 'employee/bind', {
      employeeId: 'analyst', resourceVersion: 1, connectionId: 'metrics', connectionVersion: 1,
      confirmationId: bindChallenge.confirmation.confirmationId, nonce: bindChallenge.nonce,
      idempotencyKey: 'bind-analyst-metrics',
    })
    expect((await f.rpc(auth, 'authorization/grant', {
      employeeId: 'analyst', connectionId: 'metrics', scope: 'metrics:read',
    })).body.result.value).toMatchObject({ status: 'approved', skills: ['analysis'] })
    f.assertAudit('authorization.grant', true)
    expect((await f.rpc(auth, 'authorization/revoke', {
      employeeId: 'analyst', connectionId: 'metrics', scope: 'metrics:read', kind: 'capability',
    })).response.status).toBe(200)
    f.assertAudit('authorization.revoke.capability', true)
    expect((await f.rpc(auth, 'authorization/skill', {
      employeeId: 'analyst', skill: 'analysis', active: false,
    })).body.result.value).toMatchObject({ active: false })
    f.assertAudit('authorization.skill', true)

    const logout = await f.request('/logout', {
      method: 'POST', body: {}, cookie: auth.cookie, csrf: auth.csrf,
    })
    expect(logout.status).toBe(200)
    expect(logout.headers.get('set-cookie') ?? '').not.toContain('boss-agent-owner-handoff')
    f.assertAudit('owner.logout', true)
  })
})

describe('OMU ACC-002 · handoff 与 native 转发撤权竞态', () => {
  function disableOwnerA(f: Awaited<ReturnType<typeof fixture>>): void {
    const provisioned = f.owners.createPrincipal(
      { tenantId: 'tenant-a', userId: 'owner-a', role: 'admin' },
      { userId: 'admin-b', role: 'admin', displayName: 'Admin B' },
    )
    f.owners.changePassword(
      'tenant-a', 'admin-b', provisioned.initialPassword, 'admin-b-race-password',
    )
    f.owners.disablePrincipal(
      { tenantId: 'tenant-a', userId: 'admin-b', role: 'admin' },
      'owner-a',
    )
  }

  it('TEST-OMU-100: currentButlerSession await 后、handoff INSERT 前撤销登录，事务内拒绝且不发新票据', async () => {
    const f = await fixture()
    const auth = await f.login()
    const before = f.storage.prepare('SELECT COUNT(*) AS count FROM boss_agent_owner_client_handoffs').get()
    const original = f.sessions.currentButlerSession.bind(f.sessions)
    let calls = 0
    let disabled = false
    vi.spyOn(f.sessions, 'currentButlerSession').mockImplementation(async (principal) => {
      const mapping = await original(principal)
      calls += 1
      // butler/session 先调用一次；第二次属于成功后的 handoff 轮换。此时
      // mapping 的 await 已完成，禁用会删除登录会话和既有 handoff。
      if (calls === 2 && !disabled) {
        disabled = true
        disableOwnerA(f)
      }
      return mapping
    })

    const result = await f.rpc(auth, 'butler/session')
    expect(result.response.status).toBe(403)
    expect(result.body.error?.code).toBe('owner-current-principal-required')
    expect(f.storage.prepare('SELECT COUNT(*) AS count FROM boss_agent_owner_client_handoffs').get())
      .toMatchObject(before as Record<string, unknown>)
    expect(f.storage.prepare('SELECT COUNT(*) AS count FROM boss_agent_owner_login_sessions').get())
      .toMatchObject({ count: 0 })
  })

  it('TEST-OMU-101: body/await 后的统一复核阻止禁用账号转发通用 agentPresets/list', async () => {
    const f = await fixture()
    const auth = await f.login()
    const beforeRaw = f.runtime.rawCalls.length
    const original = f.owners.assertActive.bind(f.owners)
    let ownerChecks = 0
    let disabled = false
    vi.spyOn(f.owners, 'assertActive').mockImplementation((principal, storage) => {
      if (principal.userId === 'owner-a') {
        ownerChecks += 1
        // 第一次是 nativeRpc 入口；第二次是通用 rawRpc 转发前复核。
        // 不选 session/list：它有专用提前返回分支，覆盖不到通用 final guard。
        if (ownerChecks === 2 && !disabled) {
          disabled = true
          disableOwnerA(f)
        }
      }
      return original(principal, storage)
    })

    const result = await f.rpc(auth, 'agentPresets/list', {}, false)
    expect(result.response.status).toBe(403)
    expect(result.body.error?.code).toBe('owner-current-principal-required')
    expect(f.runtime.rawCalls).toHaveLength(beforeRaw)
  })

  it('TEST-OMU-102: butler/enter 外层校验后禁用，默认员工 UPSERT 与审计在同一事务内拒绝', async () => {
    const f = await fixture()
    const auth = await f.login()
    // 登录链路可能已建立 ai-butler 默认行。删除该测试夹具基线，使下面的
    // count=0 能直接证明被拦截的 enterButler 没有执行 UPSERT。
    f.storage.prepare('DELETE FROM boss_agent_owner_employee_defaults').run()
    const beforeAllowedAudits = f.storage.prepare(
      "SELECT COUNT(*) AS count FROM boss_agent_audit_events WHERE tool_name='boss_agent_owner_owner.butler.enter' AND deny_code IS NULL",
    ).get() as { count: number }
    const original = f.owners.assertActive.bind(f.owners)
    let ownerChecks = 0
    let disabled = false
    vi.spyOn(f.owners, 'assertActive').mockImplementation((principal, tx) => {
      const result = original(principal, tx)
      if (principal.userId === 'owner-a') {
        ownerChecks += 1
        // 第一次是 dispatchOwner 矩阵闸，第二次是 enterButler 事务外前置检查。
        // 在第二次成功返回后、BEGIN IMMEDIATE 前提交禁用，精确复现 R1 窗口。
        if (ownerChecks === 2 && !disabled) {
          disabled = true
          disableOwnerA(f)
        }
      }
      return result
    })

    const result = await f.rpc(auth, 'butler/enter')
    expect(result.response.status).toBe(403)
    expect(result.body.error?.code).toBe('owner-current-principal-required')
    expect(f.storage.prepare('SELECT COUNT(*) AS count FROM boss_agent_owner_employee_defaults').get())
      .toMatchObject({ count: 0 })
    expect(f.storage.prepare(
      "SELECT COUNT(*) AS count FROM boss_agent_audit_events WHERE tool_name='boss_agent_owner_owner.butler.enter' AND deny_code IS NULL",
    ).get()).toMatchObject(beforeAllowedAudits)
  })

  it('TEST-OMU-104: currentButlerSession 前置 await 后撤权，标题 rename 前拒绝且不发 RPC', async () => {
    const f = await fixture()
    const principal = { tenantId: 'tenant-a', userId: 'owner-a', role: 'admin' as const }
    await f.sessions.currentButlerSession(principal)
    const renamesBefore = f.runtime.calls.filter(call => call.method === 'workspace/rename').length
    // 初始调用已建立映射和工作区缓存。短路 ensureButlerSession，避免它内部
    // 的 getPublishedEmployee 更早触发撤权；随后唯一的员工读取属于
    // currentButlerSession 自身，在其成功返回后提交禁用。
    vi.spyOn(f.sessions, 'ensureButlerSession').mockResolvedValue(undefined)
    const originalPublished = f.owners.getPublishedEmployee.bind(f.owners)
    let disabled = false
    vi.spyOn(f.owners, 'getPublishedEmployee').mockImplementation((value, employeeId) => {
      const result = originalPublished(value, employeeId)
      if (value.userId === 'owner-a' && !disabled) {
        disabled = true
        disableOwnerA(f)
      }
      return result
    })

    await expect(f.sessions.currentButlerSession(principal))
      .rejects.toThrow('owner-current-principal-required')
    expect(f.runtime.calls.filter(call => call.method === 'workspace/rename')).toHaveLength(renamesBefore)
  })

  it('TEST-OMU-105: WS upstream 打开期间禁用，注册和首帧前拒绝升级', async () => {
    const f = await fixture()
    const upstream = new UpstreamMux()
    upstreamServers.push(upstream)
    f.runtime.setAuthority(`127.0.0.1:${await upstream.listen()}`)
    const auth = await f.login()
    let disabled = false
    upstream.onUpgrade = () => {
      if (!disabled) {
        disabled = true
        disableOwnerA(f)
      }
    }

    const socket = await openClientSocket(f.origin, auth)
    await expect(socket.opened).rejects.toBeDefined()
    const closed = await socket.closed
    expect([403, 1008, 0]).toContain(closed.code)
    expect(socket.messages).toEqual([])
    expect(upstream.cookies).toHaveLength(1)
  })

  it('TEST-OMU-106: SSE upstream 打开期间禁用，不注册连接、不发 200 响应头', async () => {
    const f = await fixture()
    const auth = await f.login()
    let markEntered!: () => void
    const entered = new Promise<void>(resolve => { markEntered = resolve })
    let release!: () => void
    const barrier = new Promise<void>(resolve => { release = resolve })
    const original = f.runtime.openNativeEventStream.bind(f.runtime)
    vi.spyOn(f.runtime, 'openNativeEventStream').mockImplementation(async (path) => {
      const stream = await original(path)
      markEntered()
      await barrier
      return stream
    })
    const controller = new AbortController()
    try {
      const pending = f.request('/plugins/events', {
        cookie: auth.cookie, csrf: auth.csrf, origin: f.origin, signal: controller.signal,
      })
      await entered
      disableOwnerA(f)
      release()
      const response = await pending
      expect(response.status).toBe(403)
      // disablePrincipal 同事务删除登录会话，因此绑定复核先稳定落在登录缺失码；
      // 关键断言是 200/SSE registered/connected 均未发生。
      expect(await response.json()).toMatchObject({ error: { code: 'boss-agent-login-required' } })
      expect(f.auditRows().filter(row => row.tool_name === 'boss_agent_owner_native.sse.connected')).toHaveLength(0)
      expect(f.runtime.eventStreams.at(-1)!.source.destroyed).toBe(true)
    } finally {
      release()
      controller.abort()
    }
  })

  it('TEST-OMU-108raw: 通用 relay 把 Principal guard 传到 rawRpc 凭据等待之后', async () => {
    const f = await fixture()
    const auth = await f.login()
    let markEntered!: () => void
    const entered = new Promise<void>(resolve => { markEntered = resolve })
    let release!: () => void
    const barrier = new Promise<void>(resolve => { release = resolve })
    let armed = true
    const original = f.runtime.rawRpc.bind(f.runtime)
    vi.spyOn(f.runtime, 'rawRpc').mockImplementation(async (path, body, beforeForward) => {
      if (armed && path === '/api/agentPresets/list') {
        armed = false
        markEntered()
        await barrier
        beforeForward?.()
      }
      return original(path, body, beforeForward)
    })
    const beforeRaw = f.runtime.rawCalls.length
    const pending = f.rpc(auth, 'agentPresets/list', {}, false)
    await entered
    disableOwnerA(f)
    release()
    const result = await pending
    expect(result.response.status).toBe(403)
    expect(result.body.error?.code).toBe('owner-current-principal-required')
    expect(f.runtime.rawCalls).toHaveLength(beforeRaw)
  })

  it('TEST-OMU-109: GET native 上游响应返回后撤权，不向客户端发送 native body', async () => {
    const f = await fixture()
    const auth = await f.login()
    let markEntered!: () => void
    const entered = new Promise<void>(resolve => { markEntered = resolve })
    let release!: () => void
    const barrier = new Promise<void>(resolve => { release = resolve })
    const original = f.runtime.native.bind(f.runtime)
    vi.spyOn(f.runtime, 'native').mockImplementation(async (path, beforeForward) => {
      const upstream = await original(path, beforeForward)
      markEntered()
      await barrier
      return upstream
    })

    const pending = f.request('/native-shell', { cookie: auth.cookie })
    await entered
    disableOwnerA(f)
    release()
    const response = await pending
    expect(response.status).toBe(403)
    expect(await response.json()).toMatchObject({ error: { code: 'owner-current-principal-required' } })
    expect(f.runtime.nativeCalls).toContain('/native-shell')
  })

  it('TEST-OMU-110ws: bridgeCookie 等待后撤权，不创建 upstream WebSocket', async () => {
    const f = await fixture()
    const upstream = new UpstreamMux()
    upstreamServers.push(upstream)
    f.runtime.setAuthority(`127.0.0.1:${await upstream.listen()}`)
    const auth = await f.login()
    let markEntered!: () => void
    const entered = new Promise<void>(resolve => { markEntered = resolve })
    let release!: () => void
    const barrier = new Promise<void>(resolve => { release = resolve })
    const original = f.runtime.bridgeCookie.bind(f.runtime)
    vi.spyOn(f.runtime, 'bridgeCookie').mockImplementation(async (beforeForward) => {
      markEntered()
      await barrier
      beforeForward?.()
      return original(beforeForward)
    })

    const socket = await openClientSocket(f.origin, auth)
    await entered
    disableOwnerA(f)
    release()
    await expect(socket.opened).rejects.toBeDefined()
    await socket.closed
    expect(socket.messages).toEqual([])
    expect(upstream.cookies).toHaveLength(0)
  })

  it('TEST-OMU-110sse: openNativeEventStream 凭据等待后撤权，不创建 upstream 流', async () => {
    const f = await fixture()
    const auth = await f.login()
    let markEntered!: () => void
    const entered = new Promise<void>(resolve => { markEntered = resolve })
    let release!: () => void
    const barrier = new Promise<void>(resolve => { release = resolve })
    const original = f.runtime.openNativeEventStream.bind(f.runtime)
    vi.spyOn(f.runtime, 'openNativeEventStream').mockImplementation(async (path, beforeForward) => {
      markEntered()
      await barrier
      beforeForward?.()
      return original(path, beforeForward)
    })
    const controller = new AbortController()
    try {
      const pending = f.request('/plugins/events', {
        cookie: auth.cookie, csrf: auth.csrf, origin: f.origin, signal: controller.signal,
      })
      await entered
      disableOwnerA(f)
      release()
      const response = await pending
      expect(response.status).toBe(403)
      expect(await response.json()).toMatchObject({ error: { code: 'boss-agent-login-required' } })
      expect(f.runtime.nativeCalls).not.toContain('/plugins/events')
      expect(f.runtime.eventStreams).toHaveLength(0)
      expect(f.auditRows().filter(row => row.tool_name === 'boss_agent_owner_native.sse.connected')).toHaveLength(0)
    } finally {
      release()
      controller.abort()
    }
  })

  it('TEST-OMU-113archived: rawRpc 响应返回后撤权，不解析和返回归档元数据', async () => {
    const f = await fixture()
    const auth = await f.login()
    let markEntered!: () => void
    const entered = new Promise<void>(resolve => { markEntered = resolve })
    let release!: () => void
    const barrier = new Promise<void>(resolve => { release = resolve })
    let armed = true
    const original = f.runtime.rawRpc.bind(f.runtime)
    vi.spyOn(f.runtime, 'rawRpc').mockImplementation(async (path, body, beforeForward) => {
      const upstream = await original(path, body, beforeForward)
      if (armed && path === '/api/session/list'
        && String((body as { rpcId?: unknown }).rpcId ?? '').startsWith('owner-session-archived-')) {
        armed = false
        markEntered()
        await barrier
      }
      return upstream
    })
    try {
      const pending = f.rpc(auth, 'session/archived')
      await entered
      disableOwnerA(f)
      release()
      const result = await pending
      expect(result.response.status).toBe(403)
      expect(result.body.error?.code).toBe('owner-current-principal-required')
    } finally {
      release()
    }
  })

  it('TEST-OMU-113events: $events/result 上游响应返回后撤权，不下发 native body', async () => {
    const f = await fixture()
    const upstream = new UpstreamMux()
    upstreamServers.push(upstream)
    f.runtime.setAuthority(`127.0.0.1:${await upstream.listen()}`)
    const auth = await f.login()
    const client = await openClientSocket(f.origin, auth)
    await client.opened
    await waitUntil(() => upstream.sockets.size === 1, 'upstream-open')
    const openFrame = JSON.stringify({
      type: 'open', streamId: 'stream-events', endpoint: '$events', payload: { args: {} },
    })
    client.socket.send(openFrame)
    await waitUntil(() => upstream.messages.includes(openFrame), 'events-open')
    upstream.send(JSON.stringify({
      type: 'item', streamId: 'stream-events',
      value: { type: 'ready', clientId: 'client-post-result', host: { home: '/owner' } },
    }))
    const butler = await f.sessions.currentButlerSession({ tenantId: 'tenant-a', userId: 'owner-a', role: 'admin' })
    upstream.send(JSON.stringify({
      type: 'item', streamId: 'stream-events',
      value: {
        type: 'waterfall', event: 'approval/request', eventId: 'event-post-result',
        agentId: butler.sessionId, request: { title: 'Post-response revocation' },
      },
    }))
    await waitUntil(() => client.messages.some(message => message.includes('event-post-result')),
      'approval-received')

    let markEntered!: () => void
    const entered = new Promise<void>(resolve => { markEntered = resolve })
    let release!: () => void
    const barrier = new Promise<void>(resolve => { release = resolve })
    let armed = true
    const original = f.runtime.rawRpc.bind(f.runtime)
    vi.spyOn(f.runtime, 'rawRpc').mockImplementation(async (path, body, beforeForward) => {
      const response = await original(path, body, beforeForward)
      if (armed && path === '/api/$events/result') {
        armed = false
        markEntered()
        await barrier
      }
      return response
    })
    try {
      const pending = f.request('/api/$events/result', {
        method: 'POST', cookie: auth.cookie, csrf: auth.csrf,
        body: eventResultBody('client-post-result', 'event-post-result', {
          kind: 'result', value: 'rejected',
        }),
      })
      await entered
      disableOwnerA(f)
      release()
      const response = await pending
      expect(response.status).toBe(403)
      expect(await response.json()).toMatchObject({ error: { code: 'owner-current-principal-required' } })
    } finally {
      release()
      client.socket.close()
    }
  })

  it('TEST-OMU-115: handoff 事务最后检查后排队禁用，ownerRpc 统一出口仍拒绝且不写成功审计', async () => {
    const f = await fixture()
    const auth = await f.login()
    const originalProjection = f.sessions.currentButlerSession.bind(f.sessions)
    let projectionCalls = 0
    let handoffProjectionResolved = false
    vi.spyOn(f.sessions, 'currentButlerSession').mockImplementation(async (principal) => {
      const mapping = await originalProjection(principal)
      projectionCalls += 1
      if (projectionCalls === 2) handoffProjectionResolved = true
      return mapping
    })
    const originalAssert = f.owners.assertActive.bind(f.owners)
    let queued = false
    vi.spyOn(f.owners, 'assertActive').mockImplementation((principal, tx) => {
      const result = originalAssert(principal, tx)
      if (tx !== undefined && handoffProjectionResolved && !queued) {
        queued = true
        // issueHandoff 的同步事务随后完成；禁用任务先于 ownerRpc 外层 await
        // continuation 执行，构造 dispatch/handoff 已返回后的微任务窗口。
        queueMicrotask(() => disableOwnerA(f))
      }
      return result
    })
    const result = await f.rpc(auth, 'butler/session')
    expect(result.response.status).toBe(403)
    expect(result.body.error?.code).toBe('owner-current-principal-required')
    expect(f.auditRows().some(event => event.tool_name === 'boss_agent_owner_owner.rpc.butler/session'
      && event.deny_code === null)).toBe(false)
  })

  it.each([
    {
      name: 'TEST-OMU-117analyze',
      method: 'data-analyze',
      operation: 'analyze' as const,
      disableOnCall: 1,
    },
    {
      name: 'TEST-OMU-117query',
      method: 'data-query',
      operation: 'query' as const,
      disableOnCall: 1,
    },
    {
      name: 'TEST-OMU-117replay',
      method: 'data-query',
      operation: 'query' as const,
      disableOnCall: 2,
    },
  ])('$name: service 最后复核后的禁用先于路由恢复，native 数据出口不得发送敏感结果', async ({
    method, operation, disableOnCall,
  }) => {
    const f = await fixture()
    const principal = f.owners.requireActivePrincipal('tenant-a', 'owner-a')
    const mapping = await f.sessions.currentButlerSession(principal)
    let calls = 0
    vi.spyOn(f.nativeTools, operation).mockImplementation(async () => {
      calls += 1
      if (calls === disableOnCall) {
        // 模拟 service 在最后一次同步 active 检查通过后立即返回；禁用微任务
        // 先于 native service Promise 采纳和路由外层 await continuation 执行。
        f.owners.assertActive(principal)
        queueMicrotask(() => disableOwnerA(f))
      }
      return {
        rows: [{ secret: 'must-not-leak' }],
        analysis: { secret: 'must-not-leak' },
        ...calls > 1 ? { replayed: true } : {},
      }
    })
    const callNative = () => f.request(`/internal/boss-agent/runtime/${method}`, {
      method: 'POST',
      noOrigin: true,
      authorization: 'Bearer synthetic-native-bridge-token',
      body: { sessionId: mapping.sessionId },
    })

    if (disableOnCall === 2) {
      const first = await callNative()
      expect(first.status).toBe(200)
      expect(await first.text()).toContain('must-not-leak')
    }

    const response = await callNative()
    const text = await response.text()
    expect(response.status).toBe(403)
    expect(text).not.toContain('must-not-leak')
    expect(JSON.parse(text)).toMatchObject({
      error: { code: 'owner-current-principal-required' },
    })
  })
})

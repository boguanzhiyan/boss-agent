import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { FileMasterKeyProvider, Gate1CredentialVault } from '../../scripts/lib/gate1-credential-store.mjs'
import { Gate1HarnessRuntime } from '../../scripts/lib/gate1-harness.mjs'
import { Gate1Gateway } from '../../scripts/lib/gate1-gateway.mjs'
import { Gate1OwnerDomain } from '../../scripts/lib/gate1-owner-domain.mjs'

const BASE = new URL('../../', import.meta.url).pathname
let directory: string
let vault: Gate1CredentialVault
let runtime: Gate1HarnessRuntime
let gateway: Gate1Gateway
let domain: Gate1OwnerDomain

async function login(tenantId: string, userId: string, role = 'owner') {
  if (!domain.storage.prepare('SELECT 1 AS present FROM gate1_users WHERE tenant_id=? AND user_id=?').get(tenantId, userId)) {
    const initialized = domain.initializePrincipal(tenantId, userId, role)
    domain.changePassword(tenantId, userId, initialized.initialPassword, 'shared-test-password')
  }
  const response = await fetch(`${gateway.origin}/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ tenantId, userId, password: 'shared-test-password', role: role === 'owner' ? 'employee' : 'owner' }),
  })
  expect(response.status).toBe(200)
  const cookie = response.headers.get('set-cookie')!.split(';', 1)[0]
  const body = await response.json()
  expect(body.tenantId).toBe(tenantId)
  expect(body.role).toBe(role)
  expect(cookie).not.toContain('dsh-auth')
  return { cookie, csrf: body.csrf as string }
}

async function rpc(auth: { cookie: string; csrf: string }, method: string, args: unknown = {}) {
  return fetch(`${gateway.origin}/api/${method}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      cookie: auth.cookie,
      origin: gateway.origin,
      'x-boss-agent-csrf': auth.csrf,
      'x-tenant-id': 'forged-tenant',
      'x-user-id': 'forged-user',
    },
    body: JSON.stringify({ payload: { args } }),
  })
}

beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), 'boss-agent-gate1-runtime-'))
  const keys = await FileMasterKeyProvider.create(join(directory, 'kms', 'master.json'))
  vault = Gate1CredentialVault.open(join(directory, 'gate1.db'), keys)
  runtime = new Gate1HarnessRuntime(BASE, join(directory, 'SharedRuntimeHome'), vault)
  await runtime.start()
  gateway = Gate1Gateway.open(join(directory, 'gateway.db'), runtime, {
    authenticator: {
      login: (tenantId: string, userId: string, password: string) => domain.login(tenantId, userId, password),
      assertPrincipal: (principal: { tenantId: string; userId: string; role: string }) => domain.assertCurrentPrincipal(principal),
    },
  })
  domain = new Gate1OwnerDomain(gateway.storage, vault)
  await gateway.listen()
}, 120_000)

afterAll(async () => {
  await gateway?.close()
  await runtime?.stop()
  vault?.close()
  await rm(directory, { recursive: true, force: true })
}, 30_000)

describe('Gate 1 real shared Harness and gateway', () => {
  it('keeps Harness cookie inside the vault and exposes only Boss Agent login state', async () => {
    const owner = await login('tenant-a', 'owner-a')
    const response = await rpc(owner, 'settings/describe')
    expect(response.status).toBe(200)
    expect(owner.cookie).toContain('boss-agent-session=')
    expect(owner.cookie).not.toContain('dsh-auth')
    expect(runtime.exchangeCount).toBe(1)
    const launchToken = new URL(runtime.running.launchUrl).searchParams.get('token')!
    const diagnostics = runtime.running.diagnostics() as string
    expect(diagnostics).not.toContain(launchToken)
    const databaseText = await readFile(join(directory, 'gate1.db'), 'utf8')
    expect(databaseText).not.toContain(launchToken)
    expect(databaseText).not.toContain(runtime.cookie())
  })

  it('enforces RPC allowlist, session ownership, response filtering and tenant isolation', async () => {
    const ownerA = await login('tenant-a', 'owner-a')
    const ownerB = await login('tenant-b', 'owner-b')
    const created = await rpc(ownerA, 'session/create', { employeeDefinitionId: 'finance', employeeDefinitionVersion: 1 })
    expect(created.status).toBe(200)
    const createdBody = await created.json()
    const sessionId = createdBody.result.value.sessionId
    const listA = await (await rpc(ownerA, 'session/list')).json()
    const listB = await (await rpc(ownerB, 'session/list')).json()
    expect(listA.result.value.sessions.map((item: { sessionId: string }) => item.sessionId)).toContain(sessionId)
    expect(listB.result.value.sessions).toEqual([])
    expect((await rpc(ownerB, 'skills/list', { request: { sessionId } })).status).toBe(403)
    expect((await rpc(ownerA, 'plugin_manager/write', {})).status).toBe(403)
    expect((await rpc(ownerA, 'session/resume', { request: { sessionId: 'not-owned' } })).status).toBe(403)
  })

  it('restores the same cookie after gateway-only restart without changing runtime PID or generation', async () => {
    const owner = await login('tenant-a', 'owner-a')
    const before = runtime.metadata()
    const restarted = await gateway.restart()
    expect(restarted).toEqual({ generationUnchanged: true, pidUnchanged: true })
    expect(runtime.exchangeCount).toBe(before.exchangeCount)
    expect((await rpc(owner, 'settings/describe')).status).toBe(200)
  })

  it('fences old employee sessions after runtime restart and reconciles through new sessions', async () => {
    const owner = await login('tenant-a', 'owner-a')
    const created = await rpc(owner, 'session/create', { employeeDefinitionId: 'finance', employeeDefinitionVersion: 1 })
    const sessionId = (await created.json()).result.value.sessionId
    const previousBinding = runtime.binding()
    await runtime.restart()
    expect(runtime.exchangeCount).toBe(2)
    expect(() => vault.get(previousBinding, { service: 'boss-agent-gateway', tenantId: 'system', runtimeId: runtime.runtimeId }))
      .toThrow('credential-binding-mismatch')
    expect((await rpc(owner, 'skills/list', { request: { sessionId } })).status).toBe(403)
    expect((await rpc(owner, 'session/create', { employeeDefinitionId: 'finance', employeeDefinitionVersion: 1 })).status).toBe(200)
  }, 120_000)

  it('rejects non-Owner roles, cross-origin calls and logout reuse', async () => {
    const invalidPassword = await fetch(`${gateway.origin}/login`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ tenantId: 'tenant-a', userId: 'owner-a', password: 'wrong', role: 'owner' }),
    })
    expect(invalidPassword.status).toBe(401)
    const unknownOwner = await fetch(`${gateway.origin}/login`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ tenantId: 'tenant-unknown', userId: 'owner-unknown', password: 'shared-test-password', role: 'owner' }),
    })
    expect(unknownOwner.status).toBe(401)
    const employee = await login('tenant-a', 'employee-a', 'employee')
    expect((await rpc(employee, 'settings/describe')).status).toBe(403)
    const owner = await login('tenant-a', 'owner-a')
    const crossOrigin = await fetch(`${gateway.origin}/api/settings/describe`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: owner.cookie, origin: 'https://evil.example', 'x-boss-agent-csrf': owner.csrf },
      body: '{}',
    })
    expect(crossOrigin.status).toBe(403)
    await fetch(`${gateway.origin}/logout`, { method: 'POST', headers: { cookie: owner.cookie } })
    expect((await rpc(owner, 'settings/describe')).status).toBe(401)
  })
})

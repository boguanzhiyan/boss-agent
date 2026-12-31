import { createHash } from 'node:crypto'
import { mkdtemp, readFile, readdir, rename, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { FileMasterKeyProvider, Gate1CredentialVault } from '../../scripts/lib/gate1-credential-store.mjs'
import { Gate1HarnessRuntime } from '../../scripts/lib/gate1-harness.mjs'
import { Gate1Gateway } from '../../scripts/lib/gate1-gateway.mjs'
import { Gate1OwnerDomain } from '../../scripts/lib/gate1-owner-domain.mjs'
import { httpRequest } from '../../scripts/lib/gate0-web.mjs'

const BASE = fileURLToPath(new URL('../../', import.meta.url))
const FIXTURES = fileURLToPath(new URL('../gate1/fixtures/', import.meta.url))
const HARNESS_COMMIT = '46a7f68b0922371ce7144b668b90e377d8e799f4'

let directory: string
let vault: Gate1CredentialVault
let runtime: Gate1HarnessRuntime
let gateway: Gate1Gateway
let domain: Gate1OwnerDomain

function mountUrl(path = '') {
  return `${gateway.origin}${gateway.mount}${path}`
}

async function login(tenantId: string, userId: string, role = 'owner') {
  if (!domain.storage.prepare('SELECT 1 AS present FROM gate1_users WHERE tenant_id=? AND user_id=?').get(tenantId, userId)) {
    const initialized = domain.initializePrincipal(tenantId, userId, role)
    domain.changePassword(tenantId, userId, initialized.initialPassword, 'shared-test-password')
  }
  const response = await fetch(mountUrl('/login'), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ tenantId, userId, password: 'shared-test-password', role: role === 'owner' ? 'employee' : 'owner' }),
  })
  expect(response.status).toBe(200)
  const body = await response.json()
  const cookie = response.headers.get('set-cookie')!.split(';', 1)[0]
  expect(cookie).toContain('boss-agent-session=')
  expect(cookie).not.toContain('dsh-auth')
  expect(body.role).toBe(role)
  return { cookie, csrf: body.csrf as string, tenantId, userId, role }
}

async function rpc(auth: { cookie: string; csrf: string }, method: string, args: any = {}, headers: Record<string, string> = {}) {
  return fetch(mountUrl(`/api/${method}`), {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      cookie: auth.cookie,
      origin: gateway.origin,
      'x-boss-agent-csrf': auth.csrf,
      ...headers,
    },
    body: JSON.stringify({ payload: { args } }),
  })
}

async function rpcValue(response: Response) {
  expect(response.status).toBe(200)
  const body = await response.json()
  expect(body.result.ok).toBe(true)
  return body.result.value
}

function publishEmployee(tenantId: string, userId: string, employeeId: string, name: string) {
  gateway.storage.prepare(`
    INSERT INTO gate1_employees (
      tenant_id,employee_id,version,name,persona,skills_json,bindings_json,tools_json,scopes_json,status,created_at
    ) VALUES (?,?,1,?,?,?,?,?,?,'published',?)
  `).run(tenantId, employeeId, name, `${name} deterministic Gate 1 persona`,
    JSON.stringify(['readonly-query']), JSON.stringify([]), JSON.stringify(['query']),
    JSON.stringify(['read']), new Date().toISOString())
}

async function project(tenantId: string, userId: string, employeeDefinitionId: string) {
  return gateway.sessions.projectDefaultEmployee(
    { tenantId, userId, role: 'owner' },
    { employeeDefinitionId, employeeDefinitionVersion: 1 },
  )
}

async function seedRecoveredTask(auth: { tenantId: string; userId: string }, session: any, suffix: string) {
  const taskId = `task-${suffix}`
  const timestamp = new Date().toISOString()
  gateway.storage.prepare(`
    INSERT INTO gate1_tasks (task_id,tenant_id,user_id,status,result_json,created_at,updated_at)
    VALUES (?,?,?,'succeeded',?,?,?)
  `).run(taskId, auth.tenantId, auth.userId, JSON.stringify({ total: 42, source: 'fixture-readonly-db' }), timestamp, timestamp)
  gateway.storage.prepare(`
    INSERT INTO gate1_tool_calls (
      runtime_call_id,tenant_id,user_id,employee_id,employee_version,employee_session_id,
      turn_request_id,runtime_generation,connection_id,scope,policy_version,parameter_hash,status,provenance_json,created_at
    ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,'succeeded',?,?)
  `).run(taskId, auth.tenantId, auth.userId, session.employeeDefinitionId, session.employeeDefinitionVersion,
    session.employeeSessionId, `turn-${suffix}`, session.runtimeGeneration, 'fixture-connection', 'read', 1,
    createHash('sha256').update(taskId).digest('hex'), JSON.stringify({ source: 'fixture-readonly-db' }), timestamp)
  return taskId
}

beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), 'boss-agent-gate1-session-ui-'))
  const keys = await FileMasterKeyProvider.create(join(directory, 'kms', 'master.json'))
  vault = Gate1CredentialVault.open(join(directory, 'gate1.db'), keys)
  runtime = new Gate1HarnessRuntime(BASE, join(directory, 'SharedRuntimeHome'), vault)
  await runtime.start()
  gateway = Gate1Gateway.open(join(directory, 'gateway.db'), runtime, {
    mount: '/boss-agent',
    authenticator: {
      login: (tenantId: string, userId: string, password: string) => domain.login(tenantId, userId, password),
      assertPrincipal: (principal: { tenantId: string; userId: string; role: string }) => domain.assertCurrentPrincipal(principal),
    },
    session: { requirePublishedEmployee: true },
    ui: {
      slotHtml: await readFile(join(FIXTURES, 'owner-slot.html'), 'utf8'),
      script: await readFile(join(FIXTURES, 'owner-slot.js'), 'utf8'),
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

describe('Gate 1 reusable real Session and Owner UI acceptance support', () => {
  it('G1-COMMON-008 projects the published default employee onto a real stable Harness preset', async () => {
    const owner = await login('tenant-session-a', 'owner-a')
    publishEmployee(owner.tenantId, owner.userId, 'finance-default', 'Finance default')
    const profilePath = join(runtime.home, 'profiles', 'web', 'cordis.patch.yml')
    const profileBefore = createHash('sha256').update(await readFile(profilePath)).digest('hex')
    const projection = await project(owner.tenantId, owner.userId, 'finance-default')
    const created = await rpcValue(await rpc(owner, 'session/create'))
    expect(created.employeeDefinitionId).toBe('finance-default')
    expect(created.employeeDefinitionVersion).toBe(1)
    expect(created.presetId).toBe(projection.presetId)
    expect(created.runtimeGeneration).toBe(runtime.generation)
    const roster = await runtime.rpc('agentPresets/list', {})
    expect(roster.value.presets.find((preset: any) => preset.id === created.presetId)?.broken).toBeUndefined()
    const mapping = gateway.storage.prepare('SELECT * FROM gate1_employee_sessions WHERE employee_session_id=?')
      .get(created.employeeSessionId)
    expect(mapping.preset_id).toBe(projection.presetId)
    expect(mapping.harness_commit).toBe(HARNESS_COMMIT)
    expect(mapping.profile_version).toBe(runtime.profileVersion)
    const profileAfter = createHash('sha256').update(await readFile(profilePath)).digest('hex')
    expect(profileAfter).toBe(profileBefore)
  })

  it('G1-COMMON-011 and G1-SHARED-006 isolate two principals and two employees under real concurrent RPC', async () => {
    const ownerA = await login('tenant-session-a', 'owner-a')
    const ownerB = await login('tenant-session-b', 'owner-b')
    publishEmployee(ownerA.tenantId, ownerA.userId, 'finance-a', 'Finance A')
    publishEmployee(ownerA.tenantId, ownerA.userId, 'sales-a', 'Sales A')
    publishEmployee(ownerB.tenantId, ownerB.userId, 'finance-b', 'Finance B')
    publishEmployee(ownerB.tenantId, ownerB.userId, 'sales-b', 'Sales B')
    await Promise.all([
      project(ownerA.tenantId, ownerA.userId, 'finance-a'),
      project(ownerA.tenantId, ownerA.userId, 'sales-a'),
      project(ownerB.tenantId, ownerB.userId, 'finance-b'),
      project(ownerB.tenantId, ownerB.userId, 'sales-b'),
    ])
    const requests = [
      [ownerA, 'finance-a'], [ownerA, 'sales-a'], [ownerB, 'finance-b'], [ownerB, 'sales-b'],
    ] as const
    const created = await Promise.all(requests.map(async ([auth, employeeDefinitionId]) =>
      rpcValue(await rpc(auth, 'session/create', { employeeDefinitionId, employeeDefinitionVersion: 1 }))))
    expect(new Set(created.map(session => session.sessionId)).size).toBe(4)
    expect(new Set(created.map(session => session.employeeSessionId)).size).toBe(4)
    const listA = await rpcValue(await rpc(ownerA, 'session/list'))
    const listB = await rpcValue(await rpc(ownerB, 'session/list'))
    expect(listA.sessions.filter((session: any) => created.some(item => item.employeeSessionId === session.employeeSessionId))).toHaveLength(2)
    expect(listB.sessions.filter((session: any) => created.some(item => item.employeeSessionId === session.employeeSessionId))).toHaveLength(2)
    expect((await rpc(ownerB, 'session/resume', { request: { sessionId: created[0].sessionId } })).status).toBe(403)
    expect((await rpc(ownerB, 'skills/list', { request: { sessionId: created[0].sessionId } })).status).toBe(403)
    const skillResults = await Promise.all(created.map((session, index) =>
      rpc(requests[index][0], 'skills/list', { request: { sessionId: session.sessionId } })))
    expect(skillResults.every(response => response.status === 200)).toBe(true)
  })

  it('G1-SHARED-005 enforces mounted authority Host Origin CSRF and cross-site boundaries', async () => {
    const owner = await login('tenant-security', 'owner-security')
    expect((await rpc(owner, 'settings/describe')).status).toBe(200)
    const wrongHost = await httpRequest(gateway.port, 'evil.example', `${gateway.mount}/api/settings/describe`, {
      method: 'POST', cookie: owner.cookie, origin: gateway.origin,
      body: { csrf: owner.csrf, payload: { args: {} } },
    })
    expect(wrongHost.status).toBe(403)
    expect((await rpc(owner, 'settings/describe', {}, { origin: 'https://evil.example' })).status).toBe(403)
    expect((await rpc(owner, 'settings/describe', {}, { 'sec-fetch-site': 'cross-site' })).status).toBe(403)
    expect((await rpc(owner, 'settings/describe', {}, { 'x-boss-agent-csrf': 'wrong-csrf' })).status).toBe(403)
    expect((await rpc(owner, 'plugin_manager/write', {})).status).toBe(403)
    const exchanges = runtime.exchangeCount
    const tokenResponse = await fetch(mountUrl('/?token=must-not-exchange'), { headers: { cookie: owner.cookie } })
    expect(tokenResponse.status).toBe(403)
    expect(runtime.exchangeCount).toBe(exchanges)
    const mounted = await fetch(mountUrl('/'), { headers: { cookie: owner.cookie } })
    expect(mounted.status).toBe(200)
    expect(mounted.url).toContain('/boss-agent/')
  })

  it('G1-SHARED-007 binds request tickets to principal session turn call expiry and runtime generation', async () => {
    const owner = await login('tenant-ticket', 'owner-ticket')
    const other = await login('tenant-ticket', 'other-ticket')
    publishEmployee(owner.tenantId, owner.userId, 'ticket-employee', 'Ticket employee')
    await project(owner.tenantId, owner.userId, 'ticket-employee')
    const session = await rpcValue(await rpc(owner, 'session/create'))
    const binding = { employeeSessionId: session.employeeSessionId, turnRequestId: 'turn-1', runtimeCallId: 'call-1' }
    const issued = await rpcValue(await rpc(owner, 'boss-agent/context/issue', binding))
    const authorized = await rpcValue(await rpc(owner, 'boss-agent/context/authorize', { ...binding, ticket: issued.ticket }))
    expect(authorized.runtimeGeneration).toBe(runtime.generation)
    expect((await rpc(owner, 'boss-agent/context/authorize', { ...binding, ticket: issued.ticket })).status).toBe(403)
    const second = await rpcValue(await rpc(owner, 'boss-agent/context/issue', { ...binding, runtimeCallId: 'call-2' }))
    expect((await rpc(other, 'boss-agent/context/authorize', { ...binding, runtimeCallId: 'call-2', ticket: second.ticket })).status).toBe(403)
    expect((await rpc(owner, 'boss-agent/context/authorize', { ...binding, runtimeCallId: 'forged-call', ticket: second.ticket })).status).toBe(403)
    const third = await rpcValue(await rpc(owner, 'boss-agent/context/issue', { ...binding, runtimeCallId: 'call-3' }))
    gateway.storage.prepare("UPDATE gate1_session_capability_tickets SET expires_at=? WHERE runtime_call_id='call-3'")
      .run(new Date(Date.now() - 1_000).toISOString())
    expect((await rpc(owner, 'boss-agent/context/authorize', { ...binding, runtimeCallId: 'call-3', ticket: third.ticket })).status).toBe(403)
    const fourth = await rpcValue(await rpc(owner, 'boss-agent/context/issue', { ...binding, runtimeCallId: 'call-4' }))
    await runtime.restart()
    expect((await rpc(owner, 'boss-agent/context/authorize', { ...binding, runtimeCallId: 'call-4', ticket: fourth.ticket })).status).toBe(403)
  }, 120_000)

  it('G1-COMMON-013 fences stale generation preserves Boss Agent facts and requires explicit reconciliation', async () => {
    const owner = await login('tenant-recovery', 'owner-recovery')
    publishEmployee(owner.tenantId, owner.userId, 'recovery-employee', 'Recovery employee')
    await project(owner.tenantId, owner.userId, 'recovery-employee')
    const session = await rpcValue(await rpc(owner, 'session/create'))
    const taskId = await seedRecoveredTask(owner, session, 'generation-recovery')
    const previousGeneration = runtime.generation
    await runtime.restart()
    expect((await rpc(owner, 'session/resume', { request: { sessionId: session.sessionId } })).status).toBe(403)
    const reconcile = await rpc(owner, 'session/reconcile', { employeeSessionId: session.employeeSessionId })
    expect(reconcile.status).toBe(409)
    expect((await reconcile.json()).error.code).toBe('harness-session-recovery-required')
    const listed = await rpcValue(await rpc(owner, 'session/list'))
    expect(listed.sessions.find((item: any) => item.employeeSessionId === session.employeeSessionId).state).toBe('recovery_required')
    const recovered = await rpcValue(await rpc(owner, 'boss-agent/business-recovery', { employeeSessionId: session.employeeSessionId }))
    expect(recovered.tasks.map((task: any) => task.taskId)).toContain(taskId)
    const replaced = await rpcValue(await rpc(owner, 'session/replace-recovered', { employeeSessionId: session.employeeSessionId }))
    expect(replaced.employeeSessionId).toBe(session.employeeSessionId)
    expect(replaced.previousSessionId).toBe(session.sessionId)
    expect(replaced.sessionId).not.toBe(session.sessionId)
    expect(replaced.runtimeGeneration).toBe(runtime.generation)
    expect(replaced.runtimeGeneration).not.toBe(previousGeneration)
    expect(replaced.state).toBe('recovered_replacement')
    expect((await rpc(owner, 'session/resume', { request: { sessionId: session.sessionId } })).status).toBe(403)
    expect((await rpc(owner, 'skills/list', { request: { sessionId: replaced.sessionId } })).status).toBe(200)
  }, 120_000)

  it('G1-SHARED-008 recovers Boss Agent DB business facts when the native session files are lost', async () => {
    const owner = await login('tenant-file-loss', 'owner-file-loss')
    publishEmployee(owner.tenantId, owner.userId, 'file-loss-employee', 'File loss employee')
    await project(owner.tenantId, owner.userId, 'file-loss-employee')
    const session = await rpcValue(await rpc(owner, 'session/create'))
    const taskId = await seedRecoveredTask(owner, session, 'file-loss')
    await runtime.stop()
    const sessionRoot = join(runtime.home, 'sessions')
    expect((await readdir(sessionRoot)).length).toBeGreaterThan(0)
    await rename(sessionRoot, join(runtime.home, 'sessions-removed-for-gate1'))
    await runtime.start()
    const reconcile = await rpc(owner, 'session/reconcile', { employeeSessionId: session.employeeSessionId })
    expect(reconcile.status).toBe(409)
    const listed = await rpcValue(await rpc(owner, 'session/list'))
    expect(listed.sessions.find((item: any) => item.employeeSessionId === session.employeeSessionId).state).toBe('recovery_required')
    const recovered = await rpcValue(await rpc(owner, 'boss-agent/business-recovery', { employeeSessionId: session.employeeSessionId }))
    expect(recovered.tasks).toHaveLength(1)
    expect(recovered.tasks[0].taskId).toBe(taskId)
    expect(recovered.tasks[0].status).toBe('succeeded')
    expect(JSON.parse(recovered.tasks[0].resultJson)).toEqual({ total: 42, source: 'fixture-readonly-db' })
    const replaced = await rpcValue(await rpc(owner, 'session/replace-recovered', { employeeSessionId: session.employeeSessionId }))
    expect(replaced.employeeSessionId).toBe(session.employeeSessionId)
    expect(replaced.previousSessionId).toBe(session.sessionId)
    expect(replaced.sessionId).not.toBe(session.sessionId)
    expect(replaced.state).toBe('recovered_replacement')
    expect((await rpc(owner, 'skills/list', { request: { sessionId: replaced.sessionId } })).status).toBe(200)
  }, 120_000)

  it('G1-SHARED-009 serves the real native chat shell and assets with a temporary Owner slot and no Harness credential', async () => {
    const owner = await login('tenant-ui', 'owner-ui')
    const response = await fetch(mountUrl('/'), { headers: { cookie: owner.cookie } })
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toContain('text/html')
    expect(response.headers.get('set-cookie')).toBeNull()
    const html = await response.text()
    expect(html).toContain('<boss-agent-owner-console')
    expect(html).toContain('data-owner-view="connections"')
    expect(html).toContain('data-owner-view="employees"')
    expect(html).toContain('data-owner-view="approvals"')
    expect(html).toContain('/boss-agent/__gate1/owner-slot.js')
    expect(html).not.toContain(runtime.cookie())
    expect(html).not.toContain(new URL(runtime.running.launchUrl).searchParams.get('token')!)
    const nativeScript = html.match(/<script[^>]+type="module"[^>]+src="([^"]+)"/u)?.[1]
    expect(nativeScript).toBeTruthy()
    const asset = await fetch(new URL(nativeScript!, `${gateway.origin}${gateway.mount}/`), { headers: { cookie: owner.cookie } })
    expect(asset.status).toBe(200)
    expect((await asset.text()).length).toBeGreaterThan(100)
    const slot = await fetch(mountUrl('/__gate1/owner-slot.js'), { headers: { cookie: owner.cookie } })
    expect(slot.status).toBe(200)
    const script = await slot.text()
    expect(script).toContain("customElements.define('boss-agent-owner-console'")
    expect(script).toContain("this.dataset.gate1Ready = 'true'")
  })
})

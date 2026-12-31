import { randomBytes, scryptSync } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { initialRecord, GATE1_SCENARIOS } from '../../scripts/lib/gate1-evidence.mjs'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { BossAgentStorage } from '@boss-agent/storage'
import {
  GATE1_MANAGEMENT_CHECKS,
  GATE1_SHARED_AI_CHECKS,
  Gate1AsyncDispatcher,
  Gate1ModelConfirmationBoundary,
  Gate1OperationJournal,
  Gate1OwnerBootstrap,
  Gate1OwnerGuard,
  Gate1ReleaseLedger,
  assertGate1AiReady,
  assertNoSecretLeaks,
  evaluateGate1Readiness,
  scanSecretFiles,
  scanSecretLeaks,
} from '../../scripts/lib/gate1-common.mjs'
import {
  assertDocumentContract,
  assertNoForbiddenDependencies,
  checkForbiddenDependencies,
  checkHarnessBaseline,
} from '../../scripts/lib/gate1-source-check.mjs'
import { FileMasterKeyProvider, Gate1CredentialVault } from '../../scripts/lib/gate1-credential-store.mjs'
import { Gate1Gateway } from '../../scripts/lib/gate1-gateway.mjs'
import { Gate1OwnerDomain } from '../../scripts/lib/gate1-owner-domain.mjs'

const BASE = new URL('../../', import.meta.url).pathname
const directories: string[] = []
const resources: Array<{ close: () => unknown }> = []

afterEach(async () => {
  for (const resource of resources.splice(0).reverse()) {
    try { await resource.close() } catch { /* already closed by a restart assertion */ }
  }
  await Promise.all(directories.splice(0).map(path => rm(path, { recursive: true, force: true })))
})

async function domainFixture(options: { changePassword?: boolean; tenantId?: string; userId?: string } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'boss-agent-gate1-common-'))
  directories.push(directory)
  const tenantId = options.tenantId ?? 'tenant-a'
  const userId = options.userId ?? 'owner-a'
  const keys = await FileMasterKeyProvider.create(join(directory, 'data-kms', 'master.json'))
  const vault = Gate1CredentialVault.open(join(directory, 'credentials.db'), keys, 'data-source')
  const domain = Gate1OwnerDomain.open(join(directory, 'owner.db'), vault)
  resources.push(domain, vault)
  const bootstrap = new Gate1OwnerBootstrap(domain)
  const initialized = bootstrap.initialize(tenantId, userId)
  const principal = { tenantId, userId, role: 'owner' }
  if (options.changePassword !== false) {
    bootstrap.changePassword(tenantId, userId, initialized.initialPassword, 'new-owner-password')
  }
  const sqlPath = join(directory, 'source.db')
  const source = new DatabaseSync(sqlPath)
  source.exec('CREATE TABLE metrics(amount INTEGER); INSERT INTO metrics VALUES (10),(20),(30)')
  source.close()
  return { directory, domain, vault, bootstrap, initialized, principal, sqlPath }
}

function addPrincipal(domain: Gate1OwnerDomain, tenantId: string, userId: string, role = 'employee') {
  const salt = randomBytes(16)
  domain.storage.prepare(`
    INSERT INTO gate1_users (tenant_id,user_id,role,password_salt,password_hash,must_change,failed_attempts,disabled)
    VALUES (?,?,?,?,?,0,0,0)
  `).run(tenantId, userId, role, salt, scryptSync('test-only-password', salt, 32))
  return { tenantId, userId, role }
}

async function createConnection(domain: Gate1OwnerDomain, principal: { tenantId: string; userId: string; role: string }, sqlPath: string) {
  await domain.createConnection(principal, {
    connectionId: 'metrics-db',
    type: 'sqlite',
    config: { dbPath: sqlPath, sql: 'SELECT amount FROM metrics ORDER BY amount', field: 'amount' },
    secret: 'synthetic-data-source-secret',
    idempotencyKey: 'create-metrics-db',
  })
}

async function enableConnection(domain: Gate1OwnerDomain, principal: { tenantId: string; userId: string; role: string }, suffix = 'initial') {
  const params = { connectionId: 'metrics-db', version: 1, enabled: true }
  const confirmation = domain.requestConfirmation(principal, {
    action: 'connection-enable', resource: 'metrics-db', resourceVersion: 1, params,
  })
  domain.approveConfirmation(principal, confirmation.confirmationId, confirmation.nonce)
  return domain.enableConnection(principal, {
    connectionId: 'metrics-db', resourceVersion: 1, ...confirmation, idempotencyKey: `enable-${suffix}`,
  })
}

async function publishedEmployee(domain: Gate1OwnerDomain, principal: { tenantId: string; userId: string; role: string }) {
  domain.createEmployee(principal, {
    employeeId: 'analyst', name: 'Analyst', persona: 'Readonly analyst', skills: ['analysis'],
    bindings: ['metrics-db'], tools: ['query'], scopes: ['metrics:read'],
  })
  const confirmation = domain.requestConfirmation(principal, {
    action: 'employee-publish', resource: 'analyst', resourceVersion: 1,
    params: { employeeId: 'analyst', version: 1, publish: true },
  })
  domain.approveConfirmation(principal, confirmation.confirmationId, confirmation.nonce)
  await domain.publishEmployee(principal, { employeeId: 'analyst', resourceVersion: 1, ...confirmation })
}

function toolInput(principal: { tenantId: string; userId: string; role: string }) {
  return {
    principal,
    employeeId: 'analyst',
    employeeVersion: 1,
    employeeSessionId: 'employee-session-1',
    turnRequestId: 'turn-1',
    runtimeCallId: 'call-1',
    runtimeGeneration: 'generation-1',
    connectionId: 'metrics-db',
    scope: 'metrics:read',
  }
}

describe('Gate 1 common reusable candidate checks', () => {
  it('G1-COMMON-001 verifies the fixed Harness, build hashes and forbidden dependency probes', async () => {
    const baseline = await checkHarnessBaseline(BASE, {
      candidateFiles: [
        'scripts/lib/gate1-common.mjs',
        'scripts/lib/gate1-source-check.mjs',
        'tests/scripts/gate1-common.test.ts',
      ],
    })
    expect(baseline).toMatchObject({
      tag: 'dsh-v0.1.7-rc.1',
      commit: '46a7f68b0922371ce7144b668b90e377d8e799f4',
      sourceState: expect.stringMatching(/^(upstream|patched)$/u),
      packageVersion: '0.1.7-rc.1',
    })
    expect(baseline.lockfileSha256).toMatch(/^[a-f0-9]{64}$/u)
    expect(baseline.buildSha256).toMatch(/^[a-f0-9]{64}$/u)
    expect(baseline.candidateSourceHash).toMatch(/^[a-f0-9]{64}$/u)
    expect(await checkForbiddenDependencies(BASE)).toHaveLength(2)
    expect(assertNoForbiddenDependencies('dependencies: clean').forbiddenMatches).toBe(0)
    expect(() => assertNoForbiddenDependencies('file:/tmp/dsh-tgz/enhanced.tgz', 'mutation'))
      .toThrow('forbidden-dependency:mutation')
  }, 30_000)

  it('G1-COMMON-002 keeps management, approvals, tasks and audit available while Harness is down', async () => {
    const { directory, domain, principal, sqlPath } = await domainFixture()
    await createConnection(domain, principal, sqlPath)
    await enableConnection(domain, principal)
    expect((await domain.testConnection(principal, 'metrics-db')).status).toBe('ok')
    await publishedEmployee(domain, principal)
    expect(domain.storage.prepare('SELECT COUNT(*) AS count FROM gate1_employees').get().count).toBe(1)
    const journal = new Gate1OperationJournal(domain.storage)
    expect((await journal.run({
      principal, action: 'management-task', key: 'task-1', params: { value: 1 },
    }, async () => ({ persisted: true }))).status).toBe('succeeded')
    expect(journal.get({ principal, action: 'management-task', key: 'task-1', params: { value: 1 } }).status)
      .toBe('succeeded')
    expect(domain.auditEvents(principal).length).toBeGreaterThan(0)
    const checks = Object.fromEntries(GATE1_SHARED_AI_CHECKS.map(name => [name, true]))
    for (const name of ['runtimeProcess', 'runtimeGeneration', 'harnessSmoke', 'credentialBridge']) checks[name] = false
    expect(evaluateGate1Readiness(checks)).toMatchObject({ managementReady: true, aiReady: false })
    expect(() => assertGate1AiReady(checks)).toThrow('readiness-ai-blocked')
    expect(existsSync(join(directory, 'SharedRuntimeHome'))).toBe(false)
  })

  it('G1-COMMON-003 blocks AI independently for every missing common or shared readiness input', () => {
    const allReady = Object.fromEntries(GATE1_SHARED_AI_CHECKS.map(name => [name, true]))
    expect(evaluateGate1Readiness(allReady)).toMatchObject({ managementReady: true, aiReady: true })
    for (const name of GATE1_SHARED_AI_CHECKS) {
      const checks = { ...allReady, [name]: false }
      const readiness = evaluateGate1Readiness(checks)
      expect(readiness.aiReady).toBe(false)
      expect(readiness.missingAi).toContain(name)
      expect(readiness.managementReady).toBe(!GATE1_MANAGEMENT_CHECKS.includes(name))
      expect(() => assertGate1AiReady(checks)).toThrow('readiness-ai-blocked')
    }
    expect(evaluateGate1Readiness({ runtimeProcess: true }).aiReady).toBe(false)
  })

  it('G1-COMMON-004 randomizes initialization, forces password change, locks failures and audits entry', async () => {
    const { domain, bootstrap, initialized, principal } = await domainFixture({ changePassword: false })
    const other = bootstrap.initialize('tenant-a', 'owner-other')
    expect(other.initialPassword).not.toBe(initialized.initialPassword)
    expect(bootstrap.login('tenant-a', 'owner-a', initialized.initialPassword).passwordChangeRequired).toBe(true)
    expect(() => domain.createEmployee(principal, { employeeId: 'blocked', name: 'Blocked' }))
      .toThrow('owner-current-principal-required')
    const locked = bootstrap.initialize('tenant-a', 'locked-owner')
    for (let attempt = 0; attempt < 5; attempt += 1) {
      expect(() => bootstrap.login('tenant-a', 'locked-owner', 'wrong'))
        .toThrow(attempt === 4 ? 'login-locked' : 'login-denied')
    }
    expect(() => bootstrap.login('tenant-a', 'locked-owner', locked.initialPassword)).toThrow('login-locked')
    bootstrap.changePassword('tenant-a', 'owner-a', initialized.initialPassword, 'new-owner-password')
    expect(bootstrap.enterButler(principal)).toMatchObject({ surface: 'ai-butler', mode: 'draft-only' })
    const events = domain.auditEvents(principal).map((event: { event: string }) => event.event)
    expect(events).toEqual(expect.arrayContaining(['owner-initialized', 'owner-login', 'owner-password-changed', 'owner-butler-entered']))
  })

  it('G1-COMMON-005 denies non-Owner definitions, profile writes and plugin RPC with audit', async () => {
    const { directory, domain, principal } = await domainFixture()
    const employee = addPrincipal(domain, 'tenant-a', 'employee-a')
    const guard = new Gate1OwnerGuard(domain)
    const profile = join(directory, 'cordis.patch.yml')
    await writeFile(profile, 'profile: fixed\n')
    const before = await readFile(profile, 'utf8')
    expect(() => guard.createEmployee(employee, { employeeId: 'forbidden', name: 'Forbidden' }))
      .toThrow('owner-current-principal-required')
    expect(() => guard.writeSharedProfile(employee)).toThrow('owner-current-principal-required')
    guard.createEmployee(principal, { employeeId: 'finance', name: 'Finance' })
    guard.createEmployee(principal, { employeeId: 'sales', name: 'Sales' })
    expect(await readFile(profile, 'utf8')).toBe(before)
    expect(domain.auditEvents(employee).filter((event: { outcome: string }) => event.outcome === 'denied')).toHaveLength(2)

    const gateway = new Gate1Gateway(BossAgentStorage.open(join(directory, 'gateway.db')), {}, {
      authenticator: {
        login: (tenantId: string, userId: string, password: string) => domain.login(tenantId, userId, password),
        assertPrincipal: (principal: { tenantId: string; userId: string; role: string }) => domain.assertCurrentPrincipal(principal),
      },
    })
    try {
      await gateway.listen()
      const login = await fetch(`${gateway.origin}/login`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ tenantId: 'tenant-a', userId: 'employee-a', password: 'test-only-password', role: 'owner' }),
      })
      const body = await login.json()
      const response = await fetch(`${gateway.origin}/api/plugin_manager/write`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json', cookie: login.headers.get('set-cookie')!.split(';', 1)[0],
          origin: gateway.origin, 'x-boss-agent-csrf': body.csrf,
        },
        body: '{}',
      })
      expect(response.status).toBe(403)
      expect(gateway.storage.prepare("SELECT outcome FROM gate1_rpc_audit WHERE method='plugin_manager/write'").get().outcome)
        .toBe('denied')
    } finally {
      await gateway.close()
    }
  })

  it('G1-COMMON-006 permits assistant drafts but requires a human Owner actor for confirmation and enable', async () => {
    const { domain, principal, sqlPath } = await domainFixture()
    const assistant = addPrincipal(domain, 'tenant-a', 'assistant-a', 'assistant')
    const boundary = new Gate1ModelConfirmationBoundary(domain)
    expect(boundary.submitDraft(assistant, 'Please enable the metrics connection').status).toBe('draft')
    expect(() => domain.requestConfirmation(assistant, {
      action: 'connection-enable', resource: 'metrics-db', resourceVersion: 1, params: {},
    })).toThrow('owner-current-principal-required')
    await createConnection(domain, principal, sqlPath)
    const actor = { kind: 'human-owner', channel: 'owner-ui', sessionId: 'owner-session-1' }
    const params = { connectionId: 'metrics-db', version: 1, enabled: true }
    const confirmation = boundary.requestConfirmation(principal, actor, {
      action: 'connection-enable', resource: 'metrics-db', resourceVersion: 1, params,
    })
    boundary.approveConfirmation(principal, actor, confirmation.confirmationId, confirmation.nonce)
    const modelActor = { kind: 'model', channel: 'chat', sessionId: 'model-session-1' }
    expect(() => boundary.enableConnection(principal, modelActor, {
      connectionId: 'metrics-db', resourceVersion: 1, ...confirmation, idempotencyKey: 'model-enable',
    })).toThrow('human-owner-confirmation-required')
    expect(domain.storage.prepare("SELECT status FROM gate1_connections WHERE connection_id='metrics-db'").get().status)
      .toBe('draft')
    expect(() => domain.grantAuthorization(assistant, {
      employeeId: 'analyst', connectionId: 'metrics-db', scope: 'metrics:write',
    })).toThrow('owner-current-principal-required')
    boundary.enableConnection(principal, actor, {
      connectionId: 'metrics-db', resourceVersion: 1, ...confirmation, idempotencyKey: 'human-enable',
    })
    expect(domain.storage.prepare("SELECT status FROM gate1_connections WHERE connection_id='metrics-db'").get().status)
      .toBe('enabled')
  })

  it('G1-COMMON-007 creates 100 definitions without changing shared Profile or preset artifacts', async () => {
    const { directory, domain, principal } = await domainFixture()
    const files = ['cordis.patch.yml', 'standard.patch.yml', 'preset-registry.json']
    const before: string[] = []
    for (const file of files) {
      const path = join(directory, file)
      await writeFile(path, `fixed:${file}\n`)
      before.push(await readFile(path, 'utf8'))
    }
    for (let index = 0; index < 100; index += 1) {
      domain.createEmployee(principal, { employeeId: `employee-${index}`, name: `Employee ${index}` })
    }
    expect(domain.storage.prepare('SELECT COUNT(*) AS count FROM gate1_employees').get().count).toBe(100)
    expect(await Promise.all(files.map(file => readFile(join(directory, file), 'utf8')))).toEqual(before)
  })

  it('G1-COMMON-009 revalidates zero-cache revocation before sync and async dispatch with zero external calls', async () => {
    const { domain, principal, sqlPath } = await domainFixture()
    await createConnection(domain, principal, sqlPath)
    await enableConnection(domain, principal)
    await publishedEmployee(domain, principal)
    const input = toolInput(principal)
    const dispatcher = new Gate1AsyncDispatcher(domain, { authorizationCacheTtlMs: 0 })
    let externalCalls = 0
    const deltas: number[] = []
    for (let index = 0; index < 20; index += 1) {
      domain.grantAuthorization(principal, { employeeId: 'analyst', connectionId: 'metrics-db', scope: 'metrics:read' })
      expect(domain.authorizeToolCall(input).policyVersion).toBeGreaterThan(0)
      const started = performance.now()
      domain.revokeAuthorization(principal, { employeeId: 'analyst', connectionId: 'metrics-db', scope: 'metrics:read' })
      expect(() => domain.authorizeToolCall(input)).toThrow('current-authorization-denied')
      await expect(dispatcher.dispatch(input, async () => { externalCalls += 1 })).rejects.toThrow('current-authorization-denied')
      deltas.push(performance.now() - started)
    }
    expect(externalCalls).toBe(0)
    expect(Math.max(...deltas)).toBeLessThan(1000)
    for (const validityReader of [
      () => { throw new Error('timeout') },
      () => null,
      () => 1.5,
    ]) {
      domain.grantAuthorization(principal, { employeeId: 'analyst', connectionId: 'metrics-db', scope: 'metrics:read' })
      const faulty = new Gate1AsyncDispatcher(domain, { validityReader })
      await expect(faulty.dispatch(input, async () => { externalCalls += 1 }))
        .rejects.toThrow('authorization-status-unavailable')
      domain.revokeAuthorization(principal, { employeeId: 'analyst', connectionId: 'metrics-db', scope: 'metrics:read' })
    }
    expect(externalCalls).toBe(0)
    expect(domain.auditEvents(principal).some((event: { event: string; outcome: string }) =>
      event.event === 'async-validity-check' && event.outcome === 'denied')).toBe(true)
  })

  it('G1-COMMON-010 enforces Skill, Connection and Authorization switches independently', async () => {
    const { domain, principal, sqlPath } = await domainFixture()
    await createConnection(domain, principal, sqlPath)
    await enableConnection(domain, principal)
    await publishedEmployee(domain, principal)
    const input = toolInput(principal)
    expect(() => domain.authorizeToolCall(input)).toThrow('current-authorization-denied')
    domain.grantAuthorization(principal, { employeeId: 'analyst', connectionId: 'metrics-db', scope: 'metrics:read' })
    expect(domain.authorizeToolCall(input).policyVersion).toBeGreaterThan(0)
    domain.setSkillEnabled(principal, { employeeId: 'analyst', skill: 'analysis', active: false })
    expect(() => domain.authorizeToolCall(input)).toThrow('capability-skill-denied')
    domain.setSkillEnabled(principal, { employeeId: 'analyst', skill: 'analysis', active: true })
    expect(domain.authorizeToolCall(input).policyVersion).toBeGreaterThan(0)
    domain.setCapabilityAllowed(principal, { employeeId: 'analyst', connectionId: 'metrics-db', scope: 'metrics:read' }, false)
    expect(() => domain.authorizeToolCall(input)).toThrow('capability-current-policy-denied')
    domain.setCapabilityAllowed(principal, { employeeId: 'analyst', connectionId: 'metrics-db', scope: 'metrics:read' }, true)
    expect(domain.authorizeToolCall(input).policyVersion).toBeGreaterThan(0)
    domain.setQueryApproval(principal, { employeeId: 'analyst', connectionId: 'metrics-db', scope: 'metrics:read' }, false)
    expect(() => domain.authorizeToolCall(input)).toThrow('capability-approval-denied')
    domain.setQueryApproval(principal, { employeeId: 'analyst', connectionId: 'metrics-db', scope: 'metrics:read' }, true)
    expect(domain.authorizeToolCall(input).policyVersion).toBeGreaterThan(0)
    domain.disableConnection(principal, 'metrics-db')
    expect(() => domain.authorizeToolCall(input)).toThrow('current-authorization-denied')
    await enableConnection(domain, principal, 're-enabled')
    expect(domain.authorizeToolCall(input).policyVersion).toBeGreaterThan(0)
    domain.revokeAuthorization(principal, { employeeId: 'analyst', connectionId: 'metrics-db', scope: 'metrics:read' })
    expect(() => domain.authorizeToolCall(input)).toThrow('current-authorization-denied')
    expect(domain.storage.prepare("SELECT status FROM gate1_connections WHERE connection_id='metrics-db'").get().status)
      .toBe('enabled')
    expect(JSON.parse(domain.storage.prepare("SELECT skills_json FROM gate1_employees WHERE employee_id='analyst'").get().skills_json))
      .toEqual(['analysis'])
    domain.grantAuthorization(principal, { employeeId: 'analyst', connectionId: 'metrics-db', scope: 'metrics:read' })
    const authorize = domain.capabilityPolicy.authorize
    domain.capabilityPolicy.authorize = () => { throw new Error('capability-policy-unavailable') }
    expect(() => domain.authorizeToolCall(input)).toThrow('capability-policy-unavailable')
    domain.capabilityPolicy.authorize = authorize
  })

  it('G1-COMMON-012 deduplicates duplicate and concurrent operations with scoped fingerprints', async () => {
    const { directory, principal } = await domainFixture()
    const journal = Gate1OperationJournal.open(join(directory, 'operations.db'))
    resources.push(journal)
    const input = { principal, action: 'connection-enable', key: 'same-key', params: { enabled: true } }
    let sideEffects = 0
    let release!: (response: { enabled: boolean }) => void
    const first = journal.run(input, async () => {
      sideEffects += 1
      return new Promise<{ enabled: boolean }>(resolve => { release = resolve })
    })
    await new Promise(resolve => setImmediate(resolve))
    const concurrent = journal.run(input, async () => {
      sideEffects += 1
      return { enabled: true }
    })
    release({ enabled: true })
    const [firstResult, concurrentResult] = await Promise.all([first, concurrent])
    expect(firstResult).toMatchObject({ status: 'succeeded', response: { enabled: true } })
    expect(concurrentResult).toEqual(firstResult)
    expect(sideEffects).toBe(1)
    expect((await journal.run(input, async () => { sideEffects += 1 })).replayed).toBe(true)
    expect(sideEffects).toBe(1)
    await expect(journal.run({ ...input, params: { enabled: false } }, async () => ({ enabled: false })))
      .rejects.toThrow('idempotency-parameter-conflict')
    const other = { ...principal, userId: 'owner-other' }
    expect((await journal.run({ ...input, principal: other }, async () => {
      sideEffects += 1
      return { enabled: true }
    })).status).toBe('succeeded')
    expect(sideEffects).toBe(2)
  })

  it('G1-COMMON-012 persists unknown outcomes, blocks silent replay and reconciles after reopen', async () => {
    const { directory, principal } = await domainFixture()
    const path = join(directory, 'unknown.db')
    const input = { principal, action: 'connection-enable', key: 'unknown-key', params: { enabled: true } }
    let sideEffects = 0
    const journal = Gate1OperationJournal.open(path)
    expect((await journal.run(input, async () => {
      sideEffects += 1
      throw new Error('timeout-after-remote-commit')
    })).status).toBe('unknown')
    expect((await journal.run(input, async () => { sideEffects += 1 })).status).toBe('unknown')
    expect(sideEffects).toBe(1)
    journal.close()
    const reopened = Gate1OperationJournal.open(path)
    resources.push(reopened)
    expect((await reopened.run(input, async () => { sideEffects += 1 })).status).toBe('unknown')
    expect(sideEffects).toBe(1)
    reopened.reconcile(input, { status: 'succeeded', response: { enabled: true }, evidence: 'remote-ledger-match' })
    expect(await reopened.run(input, async () => { sideEffects += 1 }))
      .toMatchObject({ status: 'succeeded', response: { enabled: true }, replayed: true })
    expect(sideEffects).toBe(1)
  })

  it('G1-COMMON-014 redacts chat canaries and detects residual credential leaks without echoing secrets', async () => {
    const { directory, domain, principal } = await domainFixture()
    const canaries = {
      dataSource: 'synthetic-data-source-canary',
      harnessCookie: 'dsh-auth-test=raw-cookie-canary',
      ticket: 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ0ZXN0In0.c2lnbmF0dXJl',
    }
    let modelText = ''
    const saved = domain.saveMessage(principal, `password=${canaries.dataSource}`, text => { modelText = text })
    expect(saved.warnings).toBe(1)
    expect(modelText).not.toContain(canaries.dataSource)
    const clean = {
      browser: 'boss-agent-session=<redacted>',
      prompt: modelText,
      messages: JSON.stringify(domain.storage.prepare('SELECT sanitized_text FROM gate1_messages').all()),
      tasks: '{}', session: '{}', profile: 'password=<redacted>',
      logs: 'Authorization: Bearer <redacted>', stdout: 'token=<redacted>',
      audit: JSON.stringify(domain.auditEvents(principal)), report: '[REDACTED_SECRET]',
    }
    expect(assertNoSecretLeaks(clean, canaries).clean).toBe(true)
    const dirty = {
      ...clean,
      browser: canaries.harnessCookie,
      logs: 'Authorization: Bearer raw-token',
      stdout: 'http://127.0.0.1/?token=raw-token',
      profile: `password=${canaries.dataSource}`,
      prompt: canaries.ticket,
      report: '-----BEGIN PRIVATE KEY-----',
    }
    const leaks = scanSecretLeaks(dirty, canaries)
    expect(leaks.map((leak: { kind: string }) => leak.kind)).toEqual(expect.arrayContaining([
      'canary:harnessCookie', 'canary:dataSource', 'canary:ticket', 'launch-token', 'authorization', 'private-key',
    ]))
    let message = ''
    try { assertNoSecretLeaks(dirty, canaries) } catch (error) { message = (error as Error).message }
    expect(message).toContain('secret-leak-detected')
    expect(message).not.toContain(canaries.dataSource)
    const profile = join(directory, 'profile.yml')
    await writeFile(profile, clean.profile)
    expect(await scanSecretFiles({ profile }, canaries)).toEqual([])
  })

  it('G1-COMMON-015 upgrades and rolls back contracts with a fresh runtime generation', async () => {
    const { directory } = await domainFixture()
    const storage = BossAgentStorage.open(join(directory, 'releases.db'))
    resources.push(storage)
    const ledger = new Gate1ReleaseLedger(storage)
    const names = ['webUi', 'profile', 'pluginBundle', 'ticket', 'credential', 'session', 'toolIdempotency', 'auditReplay']
    const files: Record<string, string> = {}
    for (const name of names) {
      files[name] = join(directory, `${name}.txt`)
      await writeFile(files[name], `${name}:v1\n`)
    }
    const v1 = await ledger.register({ releaseId: 'release-v1', home: join(directory, 'home-v1'), files })
    ledger.activate('release-v1')
    expect(ledger.assertSessionGeneration('release-v1', v1.runtimeGeneration)).toBe(true)
    await expect(ledger.register({ releaseId: 'same-home', home: join(directory, 'home-v1'), files }))
      .rejects.toThrow('release-home-reuse-denied')
    await writeFile(files.pluginBundle, 'pluginBundle:v2\n')
    await expect(ledger.register({
      releaseId: 'release-v2', home: join(directory, 'home-v2'), files, previousReleaseId: 'release-v1',
    })).rejects.toThrow('release-migration-approval-required')
    const v2 = await ledger.register({
      releaseId: 'release-v2', home: join(directory, 'home-v2'), files,
      previousReleaseId: 'release-v1', migrationApproved: true,
    })
    ledger.activate('release-v2')
    expect(() => ledger.activate('release-v1')).toThrow('release-old-generation-activation-denied')
    expect(() => ledger.assertSessionGeneration('release-v2', v1.runtimeGeneration)).toThrow('runtime-generation-mismatch')
    expect(ledger.assertSessionGeneration('release-v2', v2.runtimeGeneration)).toBe(true)
    await expect(ledger.rollback('release-v1', files)).rejects.toThrow('release-rollback-contract-mismatch')
    await writeFile(files.pluginBundle, 'pluginBundle:v1\n')
    const rollback = await ledger.rollback('release-v1', files)
    expect(rollback.contract_hash).toBe(v1.contractHash)
    expect(rollback.runtime_generation).not.toBe(v1.runtimeGeneration)
    expect(rollback.runtime_generation).not.toBe(v2.runtimeGeneration)
    expect(() => ledger.assertSessionGeneration('release-v1', v1.runtimeGeneration)).toThrow('runtime-generation-mismatch')
    expect(ledger.assertSessionGeneration('release-v1', rollback.runtime_generation)).toBe(true)
    expect(() => ledger.activate('release-v2')).toThrow('release-old-generation-activation-denied')
  })

  it('G1-COMMON-016 checks ADR, scope, review, PR and deferred-topology consistency', async () => {
    const ipc = initialRecord('G1-SHARED-011')
    expect(ipc.status).toBe('not_applicable')
    const desktop = GATE1_SCENARIOS.filter(item => item.id.startsWith('G1-DESK-'))
    expect(desktop.length).toBeGreaterThan(0)
    expect(desktop.every(item => item.applicability === 'deferred')).toBe(true)
    const documents: Record<string, RegExp[]> = {
      [ipc.decisionRef]: [/G1-SHARED-011/u, /不适用/u, /桌面/u, /harness-bridge/u, /data-source/u],
      'README.md': [/个人电脑/u, /开发模式/u, /首次登录/u],
      'SECURITY.md': [/私下报告/u, /production/u, /依赖检查范围/u],
      'CONTRIBUTING.md': [/PR/u, /回归用例/u, /pnpm check:release/u],
      'docs/local-deployment.md': [/备份/u, /凭据/u],
      'THIRD_PARTY_NOTICES.md': [/MIT License/u, /harness-dependencies.patch/u],
    }
    for (const [file, patterns] of Object.entries(documents)) {
      const content = await readFile(join(BASE, file), 'utf8')
      assertDocumentContract(file, content, patterns)
      for (const match of content.matchAll(/\]\(([^)]+)\)/gu)) {
        const target = match[1].split('#')[0]
        if (!target || /^https?:/u.test(target)) continue
        expect(existsSync(join(BASE, dirname(file), target)), file + ' → ' + target).toBe(true)
      }
    }
  })
})

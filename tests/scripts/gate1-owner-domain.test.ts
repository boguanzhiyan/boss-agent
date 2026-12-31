import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createServer, type Server } from 'node:http'
import { afterEach, describe, expect, it } from 'vitest'
import { FileMasterKeyProvider, Gate1CredentialVault } from '../../scripts/lib/gate1-credential-store.mjs'
import { Gate1OwnerDomain } from '../../scripts/lib/gate1-owner-domain.mjs'

const directories: string[] = []
const servers: Server[] = []

afterEach(async () => {
  await Promise.all(servers.splice(0).map(server => new Promise<void>(resolve => server.close(() => resolve()))))
  await Promise.all(directories.splice(0).map(path => rm(path, { recursive: true, force: true })))
})

async function fixture(tenantId = 'tenant-a', userId = 'owner-a') {
  const directory = await mkdtemp(join(tmpdir(), 'boss-agent-gate1-owner-'))
  directories.push(directory)
  let now = new Date('2026-11-10T08:00:00.000Z')
  const keys = await FileMasterKeyProvider.create(join(directory, 'data-kms', 'master.json'))
  const vault = Gate1CredentialVault.open(join(directory, 'credentials.db'), keys, 'data-source')
  const domain = Gate1OwnerDomain.open(join(directory, 'owner.db'), vault, { now: () => now })
  const initialized = domain.initializeOwner(tenantId, userId)
  const principal = { tenantId, userId, role: 'owner' }
  expect(() => domain.createEmployee(principal, { employeeId: 'blocked', name: 'Blocked' })).toThrow('owner-current-principal-required')
  domain.changePassword(tenantId, userId, initialized.initialPassword, 'new-owner-password')
  const sqlPath = join(directory, 'source.db')
  const source = new DatabaseSync(sqlPath)
  source.exec('CREATE TABLE metrics(amount INTEGER); INSERT INTO metrics VALUES (10),(20),(30)')
  source.close()
  return {
    directory, domain, vault, principal, sqlPath,
    setNow: (value: Date) => { now = value },
    currentNow: () => now,
  }
}

async function enabledConnection(domain: Gate1OwnerDomain, principal: { tenantId: string; userId: string; role: string }, input: {
  connectionId?: string
  type?: string
  config?: Record<string, unknown>
} = {}) {
  const connectionId = input.connectionId ?? 'metrics-db'
  await domain.createConnection(principal, {
    connectionId,
    type: input.type ?? 'sqlite',
    config: input.config ?? { sql: 'SELECT amount FROM metrics ORDER BY amount', field: 'amount' },
    secret: 'synthetic-data-source-secret',
    idempotencyKey: `create-${connectionId}`,
  })
  const params = { connectionId, version: 1, enabled: true }
  const confirmation = domain.requestConfirmation(principal, {
    action: 'connection-enable', resource: connectionId, resourceVersion: 1, params,
  })
  domain.approveConfirmation(principal, confirmation.confirmationId, confirmation.nonce)
  const enabled = domain.enableConnection(principal, {
    connectionId, resourceVersion: 1, ...confirmation, idempotencyKey: `enable-${connectionId}`,
  })
  return { connectionId, confirmation, enabled }
}

async function publishedEmployee(domain: Gate1OwnerDomain, principal: { tenantId: string; userId: string; role: string }, input: {
  employeeId?: string
  bindings?: string[]
} = {}) {
  const employeeId = input.employeeId ?? 'analyst'
  domain.createEmployee(principal, {
    employeeId,
    name: 'Analyst',
    persona: 'Data analyst',
    skills: ['analysis'],
    bindings: input.bindings ?? [],
    tools: ['query'],
    scopes: ['metrics:read'],
  })
  const confirmation = domain.requestConfirmation(principal, {
    action: 'employee-publish', resource: employeeId, resourceVersion: 1,
    params: { employeeId, version: 1, publish: true },
  })
  domain.approveConfirmation(principal, confirmation.confirmationId, confirmation.nonce)
  const publishInput = { employeeId, resourceVersion: 1, ...confirmation }
  const published = await domain.publishEmployee(principal, publishInput)
  expect(await domain.publishEmployee(principal, publishInput)).toEqual(published)
  return { employeeId, confirmation }
}

function toolInput(principal: { tenantId: string; userId: string; role: string }, suffix = '1') {
  return {
    principal,
    employeeId: 'analyst',
    employeeVersion: 1,
    employeeSessionId: `employee-session-${suffix}`,
    turnRequestId: `turn-${suffix}`,
    runtimeCallId: `call-${suffix}`,
    runtimeGeneration: 'generation-1',
    connectionId: 'metrics-db',
    scope: 'metrics:read',
  }
}

describe('Gate 1 Owner domain candidate', () => {
  it('requires password change and locks repeated invalid initial login attempts', async () => {
    const { domain } = await fixture()
    const locked = domain.initializeOwner('tenant-a', 'locked-owner')
    expect(domain.login('tenant-a', 'locked-owner', locked.initialPassword).passwordChangeRequired).toBe(true)
    for (let attempt = 0; attempt < 5; attempt += 1) {
      expect(() => domain.login('tenant-a', 'locked-owner', 'wrong')).toThrow(attempt === 4 ? 'login-locked' : 'login-denied')
    }
    expect(() => domain.login('tenant-a', 'locked-owner', locked.initialPassword)).toThrow('login-locked')
  })

  it('enforces connection authorization separation, confirmation once and idempotent enable', async () => {
    const { domain, principal } = await fixture()
    const { connectionId, confirmation } = await enabledConnection(domain, principal)
    expect(domain.enableConnection(principal, {
      connectionId, resourceVersion: 1, ...confirmation, idempotencyKey: 'enable-metrics-db',
    })).toEqual({ connectionId, status: 'enabled' })
    expect(() => domain.enableConnection(principal, {
      connectionId, resourceVersion: 1, ...confirmation, idempotencyKey: 'different-key',
    })).toThrow('confirmation-not-approved')
    expect(() => domain.enableConnection(principal, {
      connectionId, resourceVersion: 2, ...confirmation, idempotencyKey: 'enable-metrics-db',
    })).toThrow('idempotency-parameter-conflict')
    expect(() => domain.authorizeToolCall(toolInput(principal))).toThrow('current-authorization-denied')
  })

  it('expires confirmations across downtime and rejects snapshot or cross-principal replay', async () => {
    const { domain, principal, setNow, currentNow } = await fixture()
    await domain.createConnection(principal, {
      connectionId: 'metrics-db', type: 'sqlite', config: {}, secret: 'secret', idempotencyKey: 'create',
    })
    const params = { connectionId: 'metrics-db', version: 1, enabled: true }
    const confirmation = domain.requestConfirmation(principal, {
      action: 'connection-enable', resource: 'metrics-db', resourceVersion: 1, params, ttlMs: 1000,
    })
    domain.approveConfirmation(principal, confirmation.confirmationId, confirmation.nonce)
    setNow(new Date(currentNow().getTime() + 1001))
    expect(() => domain.enableConnection(principal, {
      connectionId: 'metrics-db', resourceVersion: 1, ...confirmation, idempotencyKey: 'enable',
    })).toThrow('confirmation-expired')
    const other = await fixture('tenant-b', 'owner-b')
    await other.domain.createConnection(other.principal, {
      connectionId: 'metrics-db', type: 'sqlite', config: {}, secret: 'other-secret', idempotencyKey: 'create',
    })
    expect(() => other.domain.enableConnection(other.principal, {
      connectionId: 'metrics-db', resourceVersion: 1, ...confirmation, idempotencyKey: 'cross-replay',
    })).toThrow('confirmation-not-approved')
    other.domain.close()
    other.vault.close()
  })

  it('publishes and binds versioned employees then persists analysis and recovers after reopen', async () => {
    const { directory, domain, vault, principal, sqlPath } = await fixture()
    const { connectionId } = await enabledConnection(domain, principal, {
      config: { dbPath: sqlPath, sql: 'SELECT amount FROM metrics ORDER BY amount', field: 'amount' },
    })
    await publishedEmployee(domain, principal)
    const bind = domain.requestConfirmation(principal, {
      action: 'employee-bind', resource: 'analyst', resourceVersion: 1,
      params: { employeeId: 'analyst', fromVersion: 1, connectionId },
    })
    domain.approveConfirmation(principal, bind.confirmationId, bind.nonce)
    const bindInput = { employeeId: 'analyst', resourceVersion: 1, connectionId, ...bind }
    const bound = domain.bindConnection(principal, bindInput)
    expect(bound.version).toBe(2)
    expect(domain.bindConnection(principal, bindInput)).toEqual(bound)
    domain.grantAuthorization(principal, { employeeId: 'analyst', connectionId, scope: 'metrics:read' })
    const input = { ...toolInput(principal), employeeVersion: 2 }
    const result = await domain.executeAnalysis(input)
    expect(result).toMatchObject({ sum: 60, average: 20, trend: 20, provenance: { connectionId, employeeDefinitionVersion: 2 } })
    expect(await domain.executeAnalysis(input)).toEqual(result)
    expect(domain.task(input.runtimeCallId).status).toBe('succeeded')
    await expect(domain.executeAnalysis({ ...input, employeeSessionId: 'another-session' })).rejects.toThrow('tool-call-id-conflict')
    const otherOwner = domain.initializeOwner('tenant-b', 'owner-b')
    domain.changePassword('tenant-b', 'owner-b', otherOwner.initialPassword, 'other-owner-password')
    await expect(domain.executeAnalysis({
      ...input,
      principal: { tenantId: 'tenant-b', userId: 'owner-b', role: 'owner' },
    })).rejects.toThrow('tool-call-id-conflict')
    domain.close()
    const reopened = Gate1OwnerDomain.open(join(directory, 'owner.db'), vault)
    expect(reopened.task(input.runtimeCallId).status).toBe('succeeded')
    expect(reopened.storage.prepare('SELECT employee_version,employee_session_id,turn_request_id,runtime_generation FROM gate1_tool_calls WHERE runtime_call_id=?')
      .get(input.runtimeCallId)).toMatchObject({ employee_version: 2, employee_session_id: input.employeeSessionId })
    reopened.close()
    vault.close()
  })

  it('creates 100 employee definitions without changing the delivery profile', async () => {
    const { directory, domain, principal } = await fixture()
    const profile = join(directory, 'cordis.patch.yml')
    await writeFile(profile, 'profile: fixed\n')
    const before = await readFile(profile, 'utf8')
    for (let index = 0; index < 100; index += 1) {
      domain.createEmployee(principal, { employeeId: `employee-${index}`, name: `Employee ${index}` })
    }
    expect(domain.storage.prepare('SELECT COUNT(*) AS count FROM gate1_employees').get().count).toBe(100)
    expect(await readFile(profile, 'utf8')).toBe(before)
  })

  it('uses zero authorization cache so every revocation denies the next call', async () => {
    const { domain, principal, sqlPath } = await fixture()
    await enabledConnection(domain, principal, {
      config: { dbPath: sqlPath, sql: 'SELECT amount FROM metrics', field: 'amount' },
    })
    await publishedEmployee(domain, principal, { bindings: ['metrics-db'] })
    const input = toolInput(principal)
    const deltas: number[] = []
    for (let index = 0; index < 20; index += 1) {
      domain.grantAuthorization(principal, { employeeId: 'analyst', connectionId: 'metrics-db', scope: 'metrics:read' })
      expect(domain.authorizeToolCall(input).policyVersion).toBeGreaterThan(0)
      const started = performance.now()
      domain.revokeAuthorization(principal, { employeeId: 'analyst', connectionId: 'metrics-db', scope: 'metrics:read' })
      expect(() => domain.authorizeToolCall(input)).toThrow('current-authorization-denied')
      deltas.push(performance.now() - started)
    }
    expect(Math.max(...deltas)).toBeLessThan(1000)
    expect(domain.auditEvents(principal).some((event: { outcome: string }) => event.outcome === 'denied')).toBe(true)
    domain.grantAuthorization(principal, { employeeId: 'analyst', connectionId: 'metrics-db', scope: 'metrics:read' })
    domain.disableConnection(principal, 'metrics-db')
    expect(() => domain.authorizeToolCall(input)).toThrow('current-authorization-denied')
  })

  it('redacts pasted secrets before persistence and model entry', async () => {
    const { domain, principal } = await fixture()
    const canaries = [
      'synthetic-password-canary',
      'synthetic-bearer-canary',
      'synthetic-cookie-canary',
      'synthetic-private-key-canary',
    ]
    let modelText = ''
    const result = domain.saveMessage(principal, [
      `password=${canaries[0]}`,
      `Authorization: Bearer ${canaries[1]}`,
      `dsh-auth-test=${canaries[2]}`,
      `-----BEGIN PRIVATE KEY-----\n${canaries[3]}\n-----END PRIVATE KEY-----`,
    ].join('\n'), text => { modelText = text })
    expect(result.warnings).toBe(4)
    const persisted = domain.storage.prepare('SELECT sanitized_text FROM gate1_messages').get().sanitized_text
    for (const canary of canaries) {
      expect(modelText).not.toContain(canary)
      expect(persisted).not.toContain(canary)
    }
  })

  it('tests draft connections and reconciles duplicate enable across service instances', async () => {
    const { directory, domain, vault, principal, sqlPath } = await fixture()
    await domain.createConnection(principal, {
      connectionId: 'metrics-db', type: 'sqlite',
      config: { dbPath: sqlPath, sql: 'SELECT amount FROM metrics ORDER BY amount', field: 'amount' },
      secret: 'synthetic-connection-canary', idempotencyKey: 'create',
    })
    expect(await domain.testConnection(principal, 'metrics-db')).toEqual({ connectionId: 'metrics-db', status: 'ok', rowCount: 3 })
    expect(() => domain.createConnection(principal, {
      connectionId: 'metrics-db', type: 'sqlite', config: {}, secret: 'replacement-secret', idempotencyKey: 'duplicate-create',
    })).toThrow()
    expect(vault.get({
      domain: 'data-source', tenantId: principal.tenantId, runtimeId: 'metrics-db', credentialRef: 'connection:metrics-db',
      runtimeGeneration: '1', authority: 'sqlite', profileVersion: 'connection-v1', harnessCommit: 'not-applicable',
    }, { service: 'connector-executor', tenantId: principal.tenantId, runtimeId: 'metrics-db' })).toBe('synthetic-connection-canary')
    const params = { connectionId: 'metrics-db', version: 1, enabled: true }
    const confirmation = domain.requestConfirmation(principal, {
      action: 'connection-enable', resource: 'metrics-db', resourceVersion: 1, params,
    })
    domain.approveConfirmation(principal, confirmation.confirmationId, confirmation.nonce)
    const input = { connectionId: 'metrics-db', resourceVersion: 1, ...confirmation, idempotencyKey: 'enable' }
    const second = Gate1OwnerDomain.open(join(directory, 'owner.db'), vault)
    expect(domain.enableConnection(principal, input)).toEqual({ connectionId: 'metrics-db', status: 'enabled' })
    expect(second.enableConnection(principal, input)).toEqual({ connectionId: 'metrics-db', status: 'enabled' })
    expect(await readFile(join(directory, 'owner.db'), 'utf8')).not.toContain('synthetic-connection-canary')
    expect(await readFile(join(directory, 'credentials.db'), 'utf8')).not.toContain('synthetic-connection-canary')
    second.close()
  })

  it('records timeout outcomes as unknown and prevents silent retry or cross-tenant result access', async () => {
    const server = createServer((_request, response) => {
      setTimeout(() => {
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ rows: [{ amount: 10 }] }))
      }, 100)
    })
    servers.push(server)
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const address = server.address() as { port: number }
    const { directory, domain, vault, principal } = await fixture()
    await enabledConnection(domain, principal, {
      type: 'http',
      config: {
        url: `http://127.0.0.1:${address.port}/data`, allowlist: ['127.0.0.1'], allowPrivate: true,
        timeoutMs: 10, authScheme: 'bearer', field: 'amount',
      },
    })
    await publishedEmployee(domain, principal, { bindings: ['metrics-db'] })
    domain.grantAuthorization(principal, { employeeId: 'analyst', connectionId: 'metrics-db', scope: 'metrics:read' })
    const input = toolInput(principal)
    await expect(domain.executeAnalysis(input)).rejects.toThrow(`tool-call-result-unknown:${input.runtimeCallId}`)
    expect(domain.task(input.runtimeCallId).status).toBe('unknown')
    await expect(domain.executeAnalysis(input)).rejects.toThrow('tool-call-result-unknown')
    domain.close()
    const reopened = Gate1OwnerDomain.open(join(directory, 'owner.db'), vault)
    expect(reopened.task(input.runtimeCallId).status).toBe('unknown')
    await expect(reopened.executeAnalysis(input)).rejects.toThrow('tool-call-result-unknown')
    reopened.close()
  })
})

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import {
  OWNER_CONFIRMATION_ACTION,
  type HumanOwnerActor,
  type OwnerPrincipal,
} from '@boss-agent/contracts'
import { OwnerService } from '@boss-agent/owner-web'
import { BossAgentStorage } from '@boss-agent/storage'
import { loadMigrations } from '@boss-agent/storage/migrations'

const migrationsDir = fileURLToPath(new URL('../../storage/migrations/', import.meta.url))
const directories: string[] = []
const stores: BossAgentStorage[] = []

afterEach(() => {
  while (stores.length) stores.pop()!.close()
  while (directories.length) rmSync(directories.pop()!, { recursive: true, force: true })
})

function fixture(tenantId = 'tenant-a', userId = 'owner-a') {
  const directory = mkdtempSync(join(tmpdir(), 'boss-agent-web-ui-'))
  directories.push(directory)
  let now = new Date('2026-11-10T08:00:00.000Z')
  const storage = BossAgentStorage.open(join(directory, 'owner.db'))
  stores.push(storage)
  storage.runMigrations(loadMigrations(migrationsDir))
  const service = new OwnerService(storage, { now: () => now })
  const initialized = service.initializeOwner(tenantId, userId)
  const principal: OwnerPrincipal = { tenantId, userId, role: 'admin' }
  expect(() => service.listConnections(principal)).toThrow('owner-current-principal-required')
  service.changePassword(tenantId, userId, initialized.initialPassword, 'new-owner-password')
  const actor: HumanOwnerActor = { kind: 'human-owner', channel: 'owner-ui', sessionId: 'owner-session-1' }
  return {
    directory,
    service,
    storage,
    principal,
    actor,
    initialized,
    setNow: (value: Date) => { now = value },
    currentNow: () => now,
  }
}

function addOwner(service: OwnerService, tenantId: string, userId: string): OwnerPrincipal {
  const initialized = service.initializeOwner(tenantId, userId)
  service.changePassword(tenantId, userId, initialized.initialPassword, 'other-owner-password')
  return { tenantId, userId, role: 'admin' }
}

function createConnection(service: OwnerService, principal: OwnerPrincipal, connectionId = 'metrics-db') {
  return service.createConnection(principal, {
    connectionId,
    type: 'sqlite',
    config: { dbPath: '/tmp/synthetic-metrics.db', sql: 'SELECT amount FROM metrics' },
    idempotencyKey: `create-${connectionId}`,
  })
}

function enableConnection(
  service: OwnerService,
  principal: OwnerPrincipal,
  actor: HumanOwnerActor,
  connectionId = 'metrics-db',
) {
  const params = { connectionId, version: 1, enabled: true }
  const challenge = service.requestConfirmation(principal, actor, {
    action: OWNER_CONFIRMATION_ACTION.enableConnection,
    resourceId: connectionId,
    resourceVersion: 1,
    params,
  })
  service.approveConfirmation(principal, actor, challenge.confirmation.confirmationId, challenge.nonce)
  const input = {
    connectionId,
    resourceVersion: 1,
    confirmationId: challenge.confirmation.confirmationId,
    nonce: challenge.nonce,
    actor,
    idempotencyKey: `enable-${connectionId}`,
  }
  return { input, enabled: service.enableConnection(principal, input) }
}

function insertPublishedOntology(storage: BossAgentStorage, tenantId: string, connectionId: string): void {
  storage.prepare(
    `INSERT INTO boss_agent_ontology_versions
      (version_id,tenant,version,entity_type_ids,snapshot_json,published_by,published_at,source_connection_id)
     VALUES (?,?,1,'[]','{}','owner-a','2026-11-10T08:00:00.000Z',?)`,
  ).run(`ontology-${tenantId}-${connectionId}`, tenantId, connectionId)
}

function publishEmployee(
  service: OwnerService,
  principal: OwnerPrincipal,
  actor: HumanOwnerActor,
  employeeId = 'analyst',
  version = 1,
) {
  const params = { employeeId, version, publish: true }
  const challenge = service.requestConfirmation(principal, actor, {
    action: OWNER_CONFIRMATION_ACTION.publishEmployee,
    resourceId: employeeId,
    resourceVersion: version,
    params,
  })
  service.approveConfirmation(principal, actor, challenge.confirmation.confirmationId, challenge.nonce)
  return service.publishEmployee(principal, {
    employeeId,
    resourceVersion: version,
    confirmationId: challenge.confirmation.confirmationId,
    nonce: challenge.nonce,
    actor,
    idempotencyKey: `publish-${employeeId}-v${version}`,
  })
}

describe('OwnerService production domain', () => {
  it('randomizes bootstrap credentials, forces password change and locks repeated failures', () => {
    const { service, initialized } = fixture()
    expect(service.initializeOwner).toBeDefined()
    expect(() => service.initializeOwner('tenant-a', 'owner-other')).toThrow('owner-initialization-closed')
    const other = addOwner(service, 'tenant-b', 'owner-b')
    expect(other.tenantId).toBe('tenant-b')
    const locked = service.initializeOwner('tenant-c', 'locked-owner')
    expect(locked.initialPassword).not.toBe(initialized.initialPassword)
    expect(service.login('tenant-c', 'locked-owner', locked.initialPassword).passwordChangeRequired).toBe(true)
    for (let attempt = 0; attempt < 5; attempt += 1) {
      expect(() => service.login('tenant-c', 'locked-owner', 'wrong-password')).toThrow(
        attempt === 4 ? 'login-locked' : 'login-denied',
      )
    }
    expect(() => service.login('tenant-c', 'locked-owner', locked.initialPassword)).toThrow('login-locked')
    const audit = service.login('tenant-a', 'owner-a', 'new-owner-password')
    expect(audit.passwordChangeRequired).toBe(false)
  })

  it('initializes Boss Agent with analysis, ontology and office skills enabled', () => {
    const { storage } = fixture('tenant-office', 'owner-office')
    const definition = storage.prepare<{ skills: string; persona: string }>(
      `SELECT skills_json AS skills, persona FROM boss_agent_owner_employee_definitions
       WHERE tenant_id='tenant-office' AND employee_id='ai-butler'`,
    ).get()
    expect(definition?.persona).toContain('boss_agent_search_knowledge')
    expect(definition?.persona).toContain('企业知识')
    expect(JSON.parse(definition?.skills ?? '[]')).toEqual([
      'analysis',
      'boss-agent-ontology-generation',
      'boss-agent-meeting-minutes',
      'boss-agent-weekly-report',
      'boss-agent-business-email',
      'boss-agent-document-brief',
    ])
    expect(storage.prepare(
      `SELECT skill,active FROM boss_agent_owner_skill_switches
       WHERE tenant_id='tenant-office' AND employee_id='ai-butler' ORDER BY skill`,
    ).all()).toEqual([
      { skill: 'analysis', active: 1 },
      { skill: 'boss-agent-business-email', active: 1 },
      { skill: 'boss-agent-document-brief', active: 1 },
      { skill: 'boss-agent-meeting-minutes', active: 1 },
      { skill: 'boss-agent-ontology-generation', active: 1 },
      { skill: 'boss-agent-weekly-report', active: 1 },
    ])
  })

  it('provisions Boss read access after ontology publication without revoking later decisions', () => {
    const { service, storage, principal, actor } = fixture('tenant-auto-read', 'owner-auto-read')
    createConnection(service, principal)
    enableConnection(service, principal, actor)
    const before = service.getEmployee(principal, 'ai-butler', 1)!
    storage.prepare(
      `INSERT INTO boss_agent_owner_employee_projections
        (tenant_id,employee_definition_id,employee_definition_version,preset_id,snapshot_json,projected_at)
       VALUES ('tenant-auto-read','ai-butler',1,'standard',?,'2026-11-10T08:00:00.000Z')`,
    ).run(JSON.stringify({ ...before, untouched: 'keep' }))
    storage.prepare(
      `DELETE FROM boss_agent_owner_skill_switches
       WHERE tenant_id='tenant-auto-read' AND employee_id='ai-butler'
         AND skill IN ('analysis','boss-agent-ontology-generation')`,
    ).run()
    storage.prepare(
      `UPDATE boss_agent_owner_skill_switches SET active=0
       WHERE tenant_id='tenant-auto-read' AND employee_id='ai-butler'
         AND skill='boss-agent-weekly-report'`,
    ).run()

    expect(() => service.provisionBossReadAccess(principal, 'metrics-db'))
      .toThrow('published-ontology-required')
    insertPublishedOntology(storage, 'tenant-auto-read', 'metrics-db')

    const granted = service.provisionBossReadAccess(principal, 'metrics-db')
    expect(granted).toMatchObject({
      status: 'granted', employeeId: 'ai-butler', connectionId: 'metrics-db',
      scope: 'metrics-db:read', employeeVersion: 1,
    })
    const after = service.getEmployee(principal, 'ai-butler', 1)!
    expect(after.name).toBe(before.name)
    expect(after.persona).toBe(before.persona)
    expect(after.skills).toEqual(expect.arrayContaining(['analysis', 'boss-agent-ontology-generation', 'boss-agent-weekly-report']))
    expect(after.connectionIds).toContain('metrics-db')
    expect(after.scopes).toEqual(expect.arrayContaining(['metrics-db:read', 'butler.status']))
    expect(after.tools).toEqual(expect.arrayContaining(['connection.query', 'data.analyze', 'butler.status']))

    const projection = storage.prepare<{ snapshot: string }>(
      `SELECT snapshot_json AS snapshot FROM boss_agent_owner_employee_projections
       WHERE tenant_id='tenant-auto-read' AND employee_definition_id='ai-butler'
         AND employee_definition_version=1`,
    ).get()!
    const snapshot = JSON.parse(projection.snapshot) as {
      skills: string[]; connectionIds: string[]; tools: string[]; scopes: string[]
    }
    expect(snapshot.skills).toContain('boss-agent-ontology-generation')
    expect(snapshot.connectionIds).toContain('metrics-db')
    expect(snapshot.tools).toContain('connection.query')
    expect(snapshot.scopes).toContain('metrics-db:read')

    expect(storage.prepare(
      `SELECT active FROM boss_agent_owner_skill_switches
       WHERE tenant_id='tenant-auto-read' AND employee_id='ai-butler' AND skill='analysis'`,
    ).get()).toEqual({ active: 1 })
    expect(storage.prepare(
      `SELECT active FROM boss_agent_owner_skill_switches
       WHERE tenant_id='tenant-auto-read' AND employee_id='ai-butler' AND skill='boss-agent-ontology-generation'`,
    ).get()).toEqual({ active: 1 })
    expect(storage.prepare(
      `SELECT active FROM boss_agent_owner_skill_switches
       WHERE tenant_id='tenant-auto-read' AND employee_id='ai-butler' AND skill='boss-agent-weekly-report'`,
    ).get()).toEqual({ active: 0 })
    expect(storage.prepare(
      `SELECT active FROM boss_agent_owner_capability_current_policy
       WHERE tenant_id='tenant-auto-read' AND user_id='owner-auto-read'
         AND employee_id='ai-butler' AND connection_id='metrics-db' AND scope='metrics-db:read'`,
    ).get()).toEqual({ active: 1 })
    expect(storage.prepare(
      `SELECT status FROM boss_agent_owner_query_approvals
       WHERE tenant_id='tenant-auto-read' AND user_id='owner-auto-read'
         AND employee_id='ai-butler' AND connection_id='metrics-db' AND scope='metrics-db:read'`,
    ).get()).toEqual({ status: 'approved' })
    expect(storage.prepare(
      `SELECT COUNT(*) AS count FROM boss_agent_owner_entity_data_scope
       WHERE tenant_id='tenant-auto-read' AND connection_id='metrics-db'`,
    ).get()).toEqual({ count: 0 })

    expect(service.provisionBossReadAccess(principal, 'metrics-db').status).toBe('already-decided')
    storage.prepare(
      `UPDATE boss_agent_owner_capability_current_policy SET active=0
       WHERE tenant_id='tenant-auto-read' AND user_id='owner-auto-read'
         AND employee_id='ai-butler' AND connection_id='metrics-db'`,
    ).run()
    storage.prepare(
      `UPDATE boss_agent_owner_query_approvals SET status='revoked'
       WHERE tenant_id='tenant-auto-read' AND user_id='owner-auto-read'
         AND employee_id='ai-butler' AND connection_id='metrics-db'`,
    ).run()
    expect(service.provisionBossReadAccess(principal, 'metrics-db').status).toBe('already-decided')
    expect(storage.prepare(
      `SELECT active FROM boss_agent_owner_capability_current_policy
       WHERE tenant_id='tenant-auto-read' AND user_id='owner-auto-read' AND connection_id='metrics-db'`,
    ).get()).toEqual({ active: 0 })
    expect(storage.prepare(
      `SELECT status FROM boss_agent_owner_query_approvals
       WHERE tenant_id='tenant-auto-read' AND user_id='owner-auto-read' AND connection_id='metrics-db'`,
    ).get()).toEqual({ status: 'revoked' })
    expect(storage.prepare(
      `SELECT COUNT(*) AS count FROM boss_agent_owner_employee_definitions
       WHERE tenant_id='tenant-auto-read' AND employee_id='ai-butler'`,
    ).get()).toEqual({ count: 1 })
  })

  it('does not provision a connection that has not been enabled', () => {
    const { service, principal } = fixture('tenant-disabled-read', 'owner-disabled-read')
    createConnection(service, principal)
    expect(() => service.provisionBossReadAccess(principal, 'metrics-db'))
      .toThrow('enabled-connection-required')
  })

  it('enables connections once with human confirmation and scoped idempotency', () => {
    const { service, storage, principal, actor } = fixture()
    createConnection(service, principal)
    const { input, enabled } = enableConnection(service, principal, actor)
    expect(enabled).toMatchObject({ connectionId: 'metrics-db', status: 'enabled', version: 1 })
    expect(service.enableConnection(principal, input)).toEqual(enabled)
    expect(() => service.enableConnection(principal, {
      ...input,
      resourceVersion: 2,
    })).toThrow('idempotency-parameter-conflict')
    expect(() => service.enableConnection(principal, {
      ...input,
      idempotencyKey: 'different-key',
    })).toThrow('confirmation-not-approved')
    expect(service.getConfirmation(principal, input.confirmationId)?.status).toBe('used')
    expect(input.nonce).not.toBe(input.confirmationId)
    const persisted = storage.prepare('SELECT nonce_hash FROM boss_agent_owner_confirmations').get() as { nonce_hash: string }
    expect(persisted.nonce_hash).not.toContain(input.nonce)
  })

  it('rejects secret fields and redacts pasted secrets before persistence', () => {
    const { service, storage, principal } = fixture()
    expect(() => service.createConnection(principal, {
      connectionId: 'unsafe',
      type: 'http',
      config: { url: 'https://example.invalid', password: 'synthetic-password-canary' },
      idempotencyKey: 'unsafe-create',
    })).toThrow('secret-field-denied')
    const saved = service.saveMessage(principal, [
      'password=synthetic-password-canary',
      'Authorization: Bearer synthetic-bearer-canary',
      'dsh-auth-test=synthetic-cookie-canary',
      '-----BEGIN PRIVATE KEY-----\nsynthetic-key-canary\n-----END PRIVATE KEY-----',
    ].join('\n'))
    expect(saved.warnings).toBe(4)
    const row = storage.prepare<{ sanitized_text: string }>(
      'SELECT sanitized_text FROM boss_agent_owner_messages WHERE message_id=?',
    ).get(saved.messageId)!
    for (const canary of [
      'synthetic-password-canary',
      'synthetic-bearer-canary',
      'synthetic-cookie-canary',
      'synthetic-key-canary',
    ]) {
      expect(saved.text).not.toContain(canary)
      expect(row.sanitized_text).not.toContain(canary)
    }
  })

  it('expires confirmations across downtime and denies cross-principal or model replay', () => {
    const { service, principal, actor, setNow, currentNow } = fixture()
    createConnection(service, principal)
    const params = { connectionId: 'metrics-db', version: 1, enabled: true }
    const challenge = service.requestConfirmation(principal, actor, {
      action: OWNER_CONFIRMATION_ACTION.enableConnection,
      resourceId: 'metrics-db',
      resourceVersion: 1,
      params,
      ttlMs: 1000,
    })
    const other = addOwner(service, 'tenant-b', 'owner-b')
    createConnection(service, other)
    expect(() => service.enableConnection(other, {
      connectionId: 'metrics-db',
      resourceVersion: 1,
      confirmationId: challenge.confirmation.confirmationId,
      nonce: challenge.nonce,
      actor,
      idempotencyKey: 'cross-replay',
    })).toThrow('confirmation-not-found')
    const modelActor = { kind: 'model', channel: 'chat', sessionId: 'model-session' } as unknown as HumanOwnerActor
    expect(() => service.approveConfirmation(
      principal,
      modelActor,
      challenge.confirmation.confirmationId,
      challenge.nonce,
    )).toThrow('human-owner-confirmation-required')
    service.approveConfirmation(principal, actor, challenge.confirmation.confirmationId, challenge.nonce)
    setNow(new Date(currentNow().getTime() + 1001))
    expect(() => service.enableConnection(principal, {
      connectionId: 'metrics-db',
      resourceVersion: 1,
      confirmationId: challenge.confirmation.confirmationId,
      nonce: challenge.nonce,
      actor,
      idempotencyKey: 'expired-enable',
    })).toThrow('confirmation-expired')
  })

  it('publishes and binds versioned employees without writing shared profiles', () => {
    const { directory, service, storage, principal, actor } = fixture()
    createConnection(service, principal)
    enableConnection(service, principal, actor)
    const profile = join(directory, 'cordis.patch.yml')
    writeFileSync(profile, 'profile: fixed\n')
    for (let index = 0; index < 100; index += 1) {
      service.createEmployee(principal, {
        employeeId: `employee-${index}`,
        name: `Employee ${index}`,
        idempotencyKey: `create-employee-${index}`,
      })
    }
    expect(readFileSync(profile, 'utf8')).toBe('profile: fixed\n')
    expect(service.listEmployees(principal)).toHaveLength(101)
    expect(() => service.createEmployee(principal, {
      employeeId: 'writer',
      name: 'Writer',
      tools: ['connection.write'],
      idempotencyKey: 'create-writer',
    })).toThrow('employee-write-tool-denied')
    service.createEmployee(principal, {
      employeeId: 'analyst',
      name: 'Analyst',
      description: '只读经营分析员',
      persona: 'Readonly analyst',
      skills: ['analysis'],
      scopes: ['metrics:read'],
      idempotencyKey: 'create-analyst',
    })
    publishEmployee(service, principal, actor)
    const connection = service.getConnection(principal, 'metrics-db')!
    const params = {
      employeeId: 'analyst',
      fromVersion: 1,
      connectionId: 'metrics-db',
      connectionVersion: connection.version,
    }
    const challenge = service.requestConfirmation(principal, actor, {
      action: OWNER_CONFIRMATION_ACTION.bindEmployeeConnection,
      resourceId: 'analyst',
      resourceVersion: 1,
      params,
    })
    service.approveConfirmation(principal, actor, challenge.confirmation.confirmationId, challenge.nonce)
    const input = {
      employeeId: 'analyst',
      resourceVersion: 1,
      connectionId: 'metrics-db',
      connectionVersion: connection.version,
      confirmationId: challenge.confirmation.confirmationId,
      nonce: challenge.nonce,
      actor,
      idempotencyKey: 'bind-analyst',
    }
    const bound = service.bindEmployeeConnection(principal, input)
    expect(bound).toMatchObject({ version: 2, status: 'published', connectionIds: ['metrics-db'] })
    expect(service.bindEmployeeConnection(principal, input)).toEqual(bound)
    expect(service.getEmployee(principal, 'analyst', 1)?.connectionIds).toEqual([])
    expect(storage.prepare('SELECT COUNT(*) AS count FROM boss_agent_owner_employee_definitions').get())
      .toEqual({ count: 103 })
    const update = {
      employeeId: 'analyst', resourceVersion: 2,
      name: 'Analyst v3', description: '只读分析员 v3', persona: 'Readonly analyst with reporting',
      skills: ['analysis', 'reporting'], tools: ['connection.query', 'data.analyze'],
      scopes: ['metrics:read'], idempotencyKey: 'update-analyst-v3',
    }
    const updated = service.updateEmployee(principal, update)
    expect(updated).toMatchObject({
      version: 3, status: 'draft', connectionIds: ['metrics-db'], persona: update.persona,
      description: '只读分析员 v3',
    })
    expect(service.updateEmployee(principal, update)).toEqual(updated)
    expect(service.getEmployee(principal, 'analyst', 2)?.persona).toBe('Readonly analyst')
    expect(service.getEmployee(principal, 'analyst', 2)?.description).toBe('只读经营分析员')
    expect(() => service.updateEmployee(principal, {
      ...update, resourceVersion: 1, idempotencyKey: 'update-analyst-stale',
    })).toThrow('employee-version-conflict')
    publishEmployee(service, principal, actor, 'analyst', 3)
    expect(service.listEmployees(principal).find((employee) => employee.employeeId === 'analyst'))
      .toMatchObject({ version: 3, status: 'published', name: 'Analyst v3' })
    expect(storage.prepare('SELECT COUNT(*) AS count FROM boss_agent_owner_employee_definitions').get())
      .toEqual({ count: 104 })
  })

  it('keeps analysis bound whenever an employee definition retains data.analyze', () => {
    const { service, principal, actor } = fixture()
    const created = service.createEmployee(principal, {
      employeeId: 'data-analyst',
      name: 'Data Analyst',
      skills: [],
      tools: ['connection.query', 'data.analyze'],
      scopes: ['metrics:read'],
      idempotencyKey: 'create-data-analyst',
    })
    expect(created.skills).toEqual(['analysis'])
    publishEmployee(service, principal, actor, 'data-analyst', 1)
    const updated = service.updateEmployee(principal, {
      employeeId: 'data-analyst', resourceVersion: 1,
      name: 'Data Analyst v2', persona: 'read only', skills: [],
      tools: ['connection.query', 'data.analyze'], scopes: ['metrics:read'],
      idempotencyKey: 'update-data-analyst',
    })
    expect(updated.skills).toEqual(['analysis'])
  })

  it('keeps the existing description when employee/update omits it (legacy callers)', () => {
    const { service, principal, actor } = fixture()
    createConnection(service, principal)
    service.createEmployee(principal, {
      employeeId: 'analyst',
      name: 'Analyst',
      description: '只读经营分析员',
      persona: 'Readonly analyst',
      skills: ['analysis'],
      scopes: ['metrics:read'],
      idempotencyKey: 'create-analyst-desc',
    })
    publishEmployee(service, principal, actor, 'analyst', 1)
    const updated = service.updateEmployee(principal, {
      employeeId: 'analyst', resourceVersion: 1,
      name: 'Analyst v2', persona: 'Readonly analyst v2', skills: ['analysis'],
      tools: ['connection.query', 'data.analyze'], scopes: ['metrics:read'],
      idempotencyKey: 'update-analyst-no-desc',
    })
    expect(updated).toMatchObject({ version: 2, status: 'draft', description: '只读经营分析员' })
  })

  it('rolls back confirmation consumption and idempotency records when resource snapshots change', () => {
    const { service, storage, principal, actor } = fixture()
    createConnection(service, principal)
    const params = { connectionId: 'metrics-db', version: 1, enabled: true }
    const challenge = service.requestConfirmation(principal, actor, {
      action: OWNER_CONFIRMATION_ACTION.enableConnection,
      resourceId: 'metrics-db',
      resourceVersion: 1,
      params,
    })
    service.approveConfirmation(principal, actor, challenge.confirmation.confirmationId, challenge.nonce)
    storage.prepare('UPDATE boss_agent_owner_connections SET version=2 WHERE connection_id=?').run('metrics-db')
    expect(() => service.enableConnection(principal, {
      connectionId: 'metrics-db',
      resourceVersion: 1,
      confirmationId: challenge.confirmation.confirmationId,
      nonce: challenge.nonce,
      actor,
      idempotencyKey: 'stale-enable',
    })).toThrow('connection-version-conflict')
    expect(service.getConfirmation(principal, challenge.confirmation.confirmationId)?.status).toBe('approved')
    expect(storage.prepare("SELECT COUNT(*) AS count FROM boss_agent_owner_operations WHERE key='stale-enable'").get())
      .toEqual({ count: 0 })
  })

  it('recovers definitions, connections and audit facts after reopen', () => {
    const { directory, service, storage, principal, actor } = fixture()
    createConnection(service, principal)
    enableConnection(service, principal, actor)
    service.createEmployee(principal, {
      employeeId: 'analyst',
      name: 'Analyst',
      idempotencyKey: 'create-analyst',
    })
    storage.close()
    stores.splice(stores.indexOf(storage), 1)
    const reopenedStorage = BossAgentStorage.open(join(directory, 'owner.db'))
    stores.push(reopenedStorage)
    reopenedStorage.runMigrations(loadMigrations(migrationsDir))
    const reopened = new OwnerService(reopenedStorage)
    expect(reopened.getConnection(principal, 'metrics-db')?.status).toBe('enabled')
    expect(reopened.getEmployee(principal, 'analyst')?.status).toBe('draft')
    expect(reopenedStorage.prepare('SELECT COUNT(*) AS count FROM boss_agent_audit_events').get())
      .not.toEqual({ count: 0 })
  })

  it('drafts, publishes and revokes row scope through an owner confirmation', () => {
    const { service, storage, principal, actor } = fixture()
    createConnection(service, principal)
    enableConnection(service, principal, actor)
    service.createEmployee(principal, {
      employeeId: 'analyst',
      name: 'Analyst',
      skills: ['analysis'],
      scopes: ['metrics:read'],
      idempotencyKey: 'create-analyst',
    })
    publishEmployee(service, principal, actor)
    const params = {
      employeeId: 'analyst', fromVersion: 1, connectionId: 'metrics-db', connectionVersion: 1,
    }
    const bind = service.requestConfirmation(principal, actor, {
      action: OWNER_CONFIRMATION_ACTION.bindEmployeeConnection,
      resourceId: 'analyst', resourceVersion: 1, params,
    })
    service.approveConfirmation(principal, actor, bind.confirmation.confirmationId, bind.nonce)
    service.bindEmployeeConnection(principal, {
      employeeId: 'analyst', resourceVersion: 1, connectionId: 'metrics-db', connectionVersion: 1,
      confirmationId: bind.confirmation.confirmationId, nonce: bind.nonce, actor,
      idempotencyKey: 'bind-analyst',
    })
    storage.exec(`
      INSERT INTO boss_agent_ontology_entity_types (entity_type_id,tenant,name,display_name,review_status,created_by,created_at,updated_at)
        VALUES ('entity-metrics','tenant-a','metrics','Metrics','published','admin:owner-a','2026-11-25T00:00:00.000Z','2026-11-25T00:00:00.000Z');
      INSERT INTO boss_agent_ontology_properties (property_id,tenant,entity_type_id,name,property_type,sensitivity,review_status,created_at,updated_at)
        VALUES ('prop-region','tenant-a','entity-metrics','region_code','string','internal','published','2026-11-25T00:00:00.000Z','2026-11-25T00:00:00.000Z'),
               ('prop-amount','tenant-a','entity-metrics','amount','number','internal','published','2026-11-25T00:00:00.000Z','2026-11-25T00:00:00.000Z');
      INSERT INTO boss_agent_ontology_entity_mappings (mapping_id,tenant,entity_type_id,connection_id,connector_kind,source_id,table_name,review_status,created_at,updated_at)
        VALUES ('map-metrics','tenant-a','entity-metrics','metrics-db','sqlite','metrics-db','metrics','published','2026-11-25T00:00:00.000Z','2026-11-25T00:00:00.000Z');
      INSERT INTO boss_agent_ontology_property_mappings (mapping_id,tenant,entity_mapping_id,property_id,column_name,review_status,created_at,updated_at)
        VALUES ('map-region','tenant-a','map-metrics','prop-region','region_code','published','2026-11-25T00:00:00.000Z','2026-11-25T00:00:00.000Z'),
               ('map-amount','tenant-a','map-metrics','prop-amount','amount','published','2026-11-25T00:00:00.000Z','2026-11-25T00:00:00.000Z');
      INSERT INTO boss_agent_ontology_versions (version_id,tenant,version,entity_type_ids,snapshot_json,published_by,published_at,source_connection_id)
        VALUES ('version-metrics','tenant-a',1,'["entity-metrics"]','{}','owner-a','2026-11-25T00:00:00.000Z','metrics-db');
      INSERT INTO boss_agent_ontology_schema_snapshots (snapshot_id,tenant,connection_id,connector_kind,source_id,snapshot_json,table_count,captured_at,created_at)
        VALUES ('snapshot-metrics','tenant-a','metrics-db','sqlite','metrics-db','{"tables":[{"name":"metrics","columns":[{"name":"region_code","dataType":"varchar"},{"name":"amount","dataType":"integer"}]}]}',1,'2026-11-25T00:00:00.000Z','2026-11-25T00:00:00.000Z');
    `)
    const target = {
      employeeId: 'analyst', connectionId: 'metrics-db', capabilityScope: 'metrics:read', entityName: 'metrics',
    }
    const draft = service.draftDataScope(principal, {
      ...target, scopeProperty: 'region_code', mode: 'explicit-values',
      allowedValues: ['north'], idempotencyKey: 'draft-scope',
    })
    expect(draft).toMatchObject({ status: 'draft', allowedValues: ['north'], ontologyVersion: 1 })
    expect(service.draftDataScope(principal, {
      ...target, scopeProperty: 'region_code', mode: 'explicit-values',
      allowedValues: ['north'], idempotencyKey: 'draft-scope',
    })).toEqual(draft)
    expect(() => service.draftDataScope(principal, {
      ...target, scopeProperty: 'region_code', mode: 'explicit-values',
      allowedValues: ['north; DROP'], idempotencyKey: 'draft-scope-invalid',
    })).toThrow('scope-values-invalid')
    const publishParams = {
      connectionId: target.connectionId, capabilityScope: target.capabilityScope, entityName: target.entityName,
    }
    const publish = service.requestConfirmation(principal, actor, {
      action: OWNER_CONFIRMATION_ACTION.dataScopePublish,
      resourceId: target.employeeId, resourceVersion: 1, params: publishParams,
    })
    service.approveConfirmation(principal, actor, publish.confirmation.confirmationId, publish.nonce)
    const published = service.publishDataScope(principal, actor, {
      ...target, confirmationId: publish.confirmation.confirmationId, nonce: publish.nonce,
      idempotencyKey: 'publish-scope',
    })
    expect(published).toMatchObject({ status: 'active', publishedBy: actor.sessionId })
    expect(service.publishDataScope(principal, actor, {
      ...target, confirmationId: publish.confirmation.confirmationId, nonce: publish.nonce,
      idempotencyKey: 'publish-scope',
    })).toEqual(published)
    const revoke = service.requestConfirmation(principal, actor, {
      action: OWNER_CONFIRMATION_ACTION.dataScopeRevoke,
      resourceId: target.employeeId, resourceVersion: 1, params: publishParams,
    })
    service.approveConfirmation(principal, actor, revoke.confirmation.confirmationId, revoke.nonce)
    expect(service.revokeDataScope(principal, actor, {
      ...target, confirmationId: revoke.confirmation.confirmationId, nonce: revoke.nonce,
      idempotencyKey: 'revoke-scope',
    })).toMatchObject({ status: 'draft', publishedBy: null })
  })
})

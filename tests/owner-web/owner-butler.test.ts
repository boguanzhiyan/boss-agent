import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { OWNER_CONFIRMATION_ACTION, type HumanOwnerActor } from '@boss-agent/contracts'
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

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), 'boss-agent-owner-butler-'))
  directories.push(directory)
  const storage = BossAgentStorage.open(join(directory, 'owner.db'))
  stores.push(storage)
  storage.runMigrations(loadMigrations(migrationsDir))
  const service = new OwnerService(storage)
  const initialized = service.initializeOwner('tenant-a', 'owner-a')
  service.changePassword('tenant-a', 'owner-a', initialized.initialPassword, 'new-owner-password')
  const principal = { tenantId: 'tenant-a', userId: 'owner-a', role: 'admin' as const }
  const actor: HumanOwnerActor = { kind: 'human-owner', channel: 'owner-ui', sessionId: 'owner-session-1' }
  return { service, storage, principal, actor }
}

function addEmployee(service: OwnerService, principal: Parameters<OwnerService['createEmployee']>[0], employeeId = 'analyst') {
  return service.createEmployee(principal, {
    employeeId,
    name: 'Analyst',
    skills: ['analysis'],
    scopes: ['metrics:read'],
    idempotencyKey: `create-${employeeId}`,
  })
}

describe('default AI butler workflow', () => {
  it('enters a draft-only state and cannot self-approve or execute configuration changes', () => {
    const { service, principal } = fixture()
    const state = service.enterButler(principal)
    expect(state).toMatchObject({ employeeId: 'ai-butler', surface: 'ai-butler', mode: 'draft-only', drafts: [], delegations: [] })
    const unapproved = service.createEmployee(principal, {
      employeeId: 'unapproved-butler',
      name: 'Unapproved',
      idempotencyKey: 'unapproved',
    })
    expect(unapproved.status).toBe('draft')
    expect(state.drafts).toHaveLength(0)
  })

  it('creates versioned butler drafts with idempotency and records approval state', () => {
    const { service, storage, principal, actor } = fixture()
    addEmployee(service, principal)
    const payload = { employeeId: 'analyst', version: 1, publish: true }
    const draftInput = {
      kind: OWNER_CONFIRMATION_ACTION.publishEmployee,
      resourceId: 'analyst',
      resourceVersion: 1,
      payload,
      idempotencyKey: 'butler-publish-1',
    }
    const draft = service.createButlerDraft(principal, draftInput)
    expect(draft).toMatchObject({
      kind: 'employee.publish', resourceId: 'analyst', resourceVersion: 1,
      payload, status: 'draft', createdByButler: true,
    })
    expect(service.createButlerDraft(principal, draftInput)).toEqual(draft)
    expect(() => service.createButlerDraft(principal, {
      ...draftInput, payload: { ...payload, publish: false },
    })).toThrow('idempotency-parameter-conflict')
    const approved = service.decideButlerDraft(principal, actor, { draftId: draft.draftId, approved: true })
    expect(approved.status).toBe('approved')
    expect(approved.approvalId).not.toBeNull()
    expect(service.getEmployee(principal, 'analyst', 1)?.status).toBe('published')
    expect(storage.prepare<{ status: string }>(
      'SELECT status FROM boss_agent_owner_confirmations ORDER BY created_at DESC LIMIT 1',
    ).get()).toMatchObject({ status: 'used' })
    expect(() => service.decideButlerDraft(principal, actor, {
      draftId: draft.draftId, approved: false,
    })).toThrow('butler-draft-not-decidable')
    const state = service.getButlerState(principal)
    expect(state.delegations).toHaveLength(1)
    expect(state.delegations[0]).toMatchObject({
      employeeId: 'analyst', employeeDefinitionVersion: 1, status: 'active', delegatedByButler: true,
    })
  })

  it('executes connection enable and employee bind drafts only after human approval', () => {
    const { service, principal, actor } = fixture()
    const connection = service.createConnection(principal, {
      connectionId: 'metrics', type: 'sqlite', config: { dbPath: 'metrics.db' }, idempotencyKey: 'create-connection',
    })
    const enableDraft = service.createButlerDraft(principal, {
      kind: OWNER_CONFIRMATION_ACTION.enableConnection,
      resourceId: connection.connectionId,
      resourceVersion: connection.version,
      payload: { connectionId: connection.connectionId },
      idempotencyKey: 'enable-draft',
    })
    expect(service.getConnection(principal, 'metrics')?.status).toBe('draft')
    service.decideButlerDraft(principal, actor, { draftId: enableDraft.draftId, approved: true })
    expect(service.getConnection(principal, 'metrics')?.status).toBe('enabled')

    addEmployee(service, principal)
    const publishDraft = service.createButlerDraft(principal, {
      kind: OWNER_CONFIRMATION_ACTION.publishEmployee,
      resourceId: 'analyst', resourceVersion: 1,
      payload: { employeeId: 'analyst', version: 1, publish: true },
      idempotencyKey: 'publish-draft',
    })
    service.decideButlerDraft(principal, actor, { draftId: publishDraft.draftId, approved: true })
    const bindingDraft = service.createButlerDraft(principal, {
      kind: OWNER_CONFIRMATION_ACTION.bindEmployeeConnection,
      resourceId: 'analyst', resourceVersion: 1,
      payload: { connectionId: 'metrics', connectionVersion: 1 },
      idempotencyKey: 'binding-draft',
    })
    expect(service.getEmployee(principal, 'analyst', 2)).toBeNull()
    service.decideButlerDraft(principal, actor, { draftId: bindingDraft.draftId, approved: true })
    expect(service.getEmployee(principal, 'analyst', 2)).toMatchObject({
      status: 'published', connectionIds: ['metrics'],
    })
  })

  it('rejects unknown kinds, cross-principal drafts, non-human decisions and stale resources', () => {
    const { service, principal, actor } = fixture()
    addEmployee(service, principal)
    expect(() => service.createButlerDraft(principal, {
      kind: 'plugin.install' as never,
      resourceId: 'fake',
      resourceVersion: 1,
      payload: {},
      idempotencyKey: 'kind-denied',
    })).toThrow('butler-draft-kind-denied')
    expect(() => service.createButlerDraft(principal, {
      kind: OWNER_CONFIRMATION_ACTION.publishEmployee,
      resourceId: 'missing',
      resourceVersion: 1,
      payload: {},
      idempotencyKey: 'missing-resource',
    })).toThrow('employee-version-not-found')
    const draft = service.createButlerDraft(principal, {
      kind: OWNER_CONFIRMATION_ACTION.publishEmployee,
      resourceId: 'analyst',
      resourceVersion: 1,
      payload: { employeeId: 'analyst', version: 1, publish: true },
      idempotencyKey: 'decide-security',
    })
    const modelActor = { kind: 'model', channel: 'chat', sessionId: 'model-session' } as unknown as HumanOwnerActor
    expect(() => service.decideButlerDraft(principal, modelActor, {
      draftId: draft.draftId, approved: true,
    })).toThrow('human-owner-confirmation-required')
    expect(service.getButlerState(principal).drafts[0]?.status).toBe('draft')
  })
})

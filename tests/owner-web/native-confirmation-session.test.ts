import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { OWNER_CONFIRMATION_ACTION, type OwnerPrincipal } from '@boss-agent/contracts'
import { BossAgentStorage } from '@boss-agent/storage'
import { loadMigrations } from '@boss-agent/storage/migrations'
import { OwnerService } from '../../apps/owner-web/src/domain/owner-service.js'
import { OwnerNativeToolService } from '../../apps/owner-web/src/runtime/native-tool-service.js'

/**
 * TEST-OMU-118：native data-scope confirmation must resolve the login session
 * through the harness handoff. employee_session_id is a different identifier.
 */
const NOW = '2026-12-04T08:00:00.000Z'
const TENANT = 'tenant-a'
const USER = 'owner-a'
const EMPLOYEE_SESSION = 'employee-session-distinct'
const HARNESS_SESSION = 'harness-session-distinct'
const LOGIN_SESSION = 'login-session-distinct'
const OTHER_LOGIN_SESSION = 'login-session-other'
const principal: OwnerPrincipal = { tenantId: TENANT, userId: USER, role: 'admin' }
const migrationsDir = fileURLToPath(new URL('../../storage/migrations/', import.meta.url))
const directories: string[] = []
const stores: BossAgentStorage[] = []

afterEach(() => {
  vi.restoreAllMocks()
  while (stores.length) stores.pop()!.close()
  while (directories.length) rmSync(directories.pop()!, { recursive: true, force: true })
})

function insertPrincipal(storage: BossAgentStorage, value: OwnerPrincipal) {
  storage.prepare(
    `INSERT INTO boss_agent_owner_principals
      (tenant_id,user_id,role,password_salt,password_hash,must_change,failed_attempts,locked_until,disabled,created_at,updated_at)
     VALUES (?,?,?,X'00',X'00',0,0,NULL,0,?,?)`,
  ).run(value.tenantId, value.userId, value.role, NOW, NOW)
}

function insertLoginSession(storage: BossAgentStorage, sessionId: string, value: OwnerPrincipal = principal) {
  storage.prepare(
    `INSERT INTO boss_agent_owner_login_sessions
      (session_id,tenant_id,user_id,role,token_hash,csrf_hash,expires_at,created_at)
     VALUES (?,?,?,?,?,?,?,?)`,
  ).run(
    sessionId, value.tenantId, value.userId, value.role,
    `token-hash-${sessionId}`, `csrf-hash-${sessionId}`, '2099-01-01T00:00:00.000Z', NOW,
  )
}

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), 'boss-agent-native-confirmation-'))
  directories.push(directory)
  const storage = BossAgentStorage.open(join(directory, 'owner.db'))
  stores.push(storage)
  storage.runMigrations(loadMigrations(migrationsDir))
  insertPrincipal(storage, principal)
  insertLoginSession(storage, LOGIN_SESSION)
  insertLoginSession(storage, OTHER_LOGIN_SESSION)
  const owners = new OwnerService(storage, { now: () => new Date(NOW) })
  const sessions = {
    nativeRuntimeContext(sessionId: string) {
      if (sessionId !== HARNESS_SESSION) return null
      return {
        principal,
        employeeSessionId: EMPLOYEE_SESSION,
        projection: { employeeDefinitionId: 'ai-butler', snapshot: {} },
      }
    },
  }
  const native = new OwnerNativeToolService(sessions as never, {} as never, owners, {} as never)

  function insertHandoff() {
    storage.prepare(
      `INSERT INTO boss_agent_owner_client_handoffs
        (nonce_hash,login_session_id,tenant_id,user_id,employee_session_id,harness_session_id,
         runtime_generation,target_panel,expires_at,used_at,created_at)
       VALUES (?,?,?,?,?,?,?,?,?,NULL,?)`,
    ).run(
      'nonce-hash-native-confirmation', LOGIN_SESSION, TENANT, USER,
      EMPLOYEE_SESSION, HARNESS_SESSION, 'generation-test', 'butler',
      '2099-01-01T00:00:00.000Z', NOW,
    )
  }

  function insertConfirmation(
    confirmationId: string,
    action: string,
    actorSessionId: string = LOGIN_SESSION,
    value: OwnerPrincipal = principal,
  ) {
    storage.prepare(
      `INSERT INTO boss_agent_owner_confirmations
        (confirmation_id,tenant_id,user_id,action,resource_id,resource_version,parameter_hash,
         nonce_hash,confirmation_nonce,actor_session_id,expires_at,status,created_at,approved_at,used_at,display_json)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,'pending',?,NULL,NULL,NULL)`,
    ).run(
      confirmationId, value.tenantId, value.userId, action, 'analyst', 1,
      'parameter-hash', 'nonce-hash', 'confirmation-nonce', actorSessionId,
      '2099-01-01T00:00:00.000Z', NOW,
    )
  }

  function input(confirmationId: string, callId: string): Record<string, unknown> {
    return {
      sessionId: HARNESS_SESSION,
      turn: 1,
      callId,
      confirmation: { confirmationId, nonce: 'confirmation-nonce' },
      scope: {
        employeeId: 'analyst',
        connectionId: 'metrics-db',
        capabilityScope: 'metrics:read',
        entityName: 'metrics',
      },
    }
  }

  return { storage, owners, native, insertHandoff, insertConfirmation, input }
}

describe('TEST-OMU-118 native data-scope confirmation session mapping', () => {
  it('publish uses the harness handoff and preserves the bound login actor', () => {
    const f = fixture()
    f.insertHandoff()
    f.insertConfirmation('confirm-publish', OWNER_CONFIRMATION_ACTION.dataScopePublish)
    const publish = vi.spyOn(f.owners, 'publishDataScope').mockReturnValue({ status: 'active' } as never)

    f.native.publishDataScope(f.input('confirm-publish', 'publish-call'))

    expect(publish).toHaveBeenCalledOnce()
    expect(publish.mock.calls[0]?.[1]).toMatchObject({
      kind: 'human-owner', channel: 'owner-ui', sessionId: LOGIN_SESSION,
    })
  })

  it('revoke uses the harness handoff and preserves the bound login actor', () => {
    const f = fixture()
    f.insertHandoff()
    f.insertConfirmation('confirm-revoke', OWNER_CONFIRMATION_ACTION.dataScopeRevoke)
    const revoke = vi.spyOn(f.owners, 'revokeDataScope').mockReturnValue({ status: 'draft' } as never)

    f.native.revokeDataScope(f.input('confirm-revoke', 'revoke-call'))

    expect(revoke).toHaveBeenCalledOnce()
    expect(revoke.mock.calls[0]?.[1]).toMatchObject({
      kind: 'human-owner', channel: 'owner-ui', sessionId: LOGIN_SESSION,
    })
  })

  it('rejects a confirmation bound to another login session before the write', () => {
    const f = fixture()
    f.insertHandoff()
    f.insertConfirmation(
      'confirm-wrong-login', OWNER_CONFIRMATION_ACTION.dataScopePublish, OTHER_LOGIN_SESSION,
    )
    const publish = vi.spyOn(f.owners, 'publishDataScope')

    expect(() => f.native.publishDataScope(f.input('confirm-wrong-login', 'wrong-login-call')))
      .toThrow('confirmation-actor-mismatch')
    expect(publish).not.toHaveBeenCalled()
  })

  it('rejects when no handoff maps the native harness session', () => {
    const f = fixture()
    f.insertConfirmation('confirm-no-handoff', OWNER_CONFIRMATION_ACTION.dataScopePublish)
    const publish = vi.spyOn(f.owners, 'publishDataScope')

    expect(() => f.native.publishDataScope(f.input('confirm-no-handoff', 'no-handoff-call')))
      .toThrow('confirmation-login-required')
    expect(publish).not.toHaveBeenCalled()
  })

  it('does not resolve another tenant confirmation or invoke the write', () => {
    const f = fixture()
    const other: OwnerPrincipal = { tenantId: 'tenant-b', userId: 'owner-b', role: 'admin' }
    insertPrincipal(f.storage, other)
    f.insertHandoff()
    f.insertConfirmation('confirm-cross-tenant', OWNER_CONFIRMATION_ACTION.dataScopePublish)
    const publish = vi.spyOn(f.owners, 'publishDataScope')
    const sessions = {
      nativeRuntimeContext: () => ({
        principal: other,
        employeeSessionId: EMPLOYEE_SESSION,
        projection: { employeeDefinitionId: 'ai-butler', snapshot: {} },
      }),
    }
    const native = new OwnerNativeToolService(sessions as never, {} as never, f.owners, {} as never)

    expect(() => native.publishDataScope(f.input('confirm-cross-tenant', 'cross-tenant-call')))
      .toThrow('confirmation-not-found')
    expect(publish).not.toHaveBeenCalled()
  })
})

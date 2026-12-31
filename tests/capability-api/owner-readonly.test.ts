import { createServer, type Server } from 'node:http'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  OWNER_CONFIRMATION_ACTION,
  type HumanOwnerActor,
  type OwnerPrincipal,
} from '@boss-agent/contracts'
import { CredentialVault } from '@boss-agent/credential-vault'
import {
  OwnerConnectionService,
  OwnerOperationJournal,
  OwnerService,
  OwnerSessionAdapter,
  ReadOnlyConnectionExecutor,
} from '@boss-agent/owner-web'
import { OwnerReadOnlyService } from '@boss-agent/capability-api/lib/owner-readonly.js'
import { BossAgentStorage } from '@boss-agent/storage'
import { TaskService } from '@boss-agent/workflow'
import { loadMigrations } from '@boss-agent/storage/migrations'
import { FakeHarnessRuntime } from '../helpers/fake-harness-runtime.js'
import { FakeKms } from '../helpers/fake-kms.js'

const migrationsDir = fileURLToPath(new URL('../../storage/migrations/', import.meta.url))
const directories: string[] = []
const servers: Server[] = []
const cleanups: Array<() => void> = []

interface AnalysisResult {
  rows: readonly Record<string, unknown>[]
  analysis: { count: number; sum: number; average: number; min: number; max: number; trend: number }
  taskId: string
  provenance: { employeeSessionId: string; turnRequestId: string; runtimeCallId: string }
}

type ExecuteResult = {
  status: 'pending' | 'succeeded' | 'unknown' | 'failed_no_side_effect'
  response: AnalysisResult | null
  replayed: boolean
}

afterEach(async () => {
  vi.restoreAllMocks()
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))))
  while (cleanups.length) cleanups.pop()!()
  while (directories.length) rmSync(directories.pop()!, { recursive: true, force: true })
})

async function fixture(http?: { url: string; secret: string; timeoutMs?: number }) {
  const directory = mkdtempSync(join(tmpdir(), 'boss-agent-owner-readonly-'))
  directories.push(directory)
  const storage = BossAgentStorage.open(join(directory, 'owner.db'))
  storage.runMigrations(loadMigrations(migrationsDir))
  const owners = new OwnerService(storage)
  const initialized = owners.initializeOwner('tenant-a', 'owner-a')
  owners.changePassword('tenant-a', 'owner-a', initialized.initialPassword, 'new-owner-password')
  const principal: OwnerPrincipal = { tenantId: 'tenant-a', userId: 'owner-a', role: 'admin' }
  const actor: HumanOwnerActor = { kind: 'human-owner', channel: 'owner-ui', sessionId: 'login-a' }
  const vault = CredentialVault.open(join(directory, 'credentials.db'), new FakeKms(), 'data-source')
  const journal = new OwnerOperationJournal(storage)
  const connections = new OwnerConnectionService(
    owners,
    vault,
    new ReadOnlyConnectionExecutor({ sqliteRoots: [directory], allowPrivateHttp: true }),
    journal,
  )
  const dbPath = join(directory, 'metrics.db')
  const db = new DatabaseSync(dbPath)
  db.exec('CREATE TABLE metrics(amount INTEGER); INSERT INTO metrics VALUES (10),(20),(30)')
  db.close()
  await connections.createConnection(principal, {
    connectionId: 'metrics',
    type: http ? 'http' : 'sqlite',
    config: http
      ? {
          url: http.url,
          allowlist: ['127.0.0.1'],
          allowPrivate: true,
          authScheme: 'bearer',
          ...http.timeoutMs ? { timeoutMs: http.timeoutMs } : {},
        }
      : { dbPath, sql: 'SELECT amount FROM metrics ORDER BY amount' },
    ...http ? { secret: http.secret } : {},
    idempotencyKey: 'create-metrics',
  })
  confirm(owners, principal, actor, OWNER_CONFIRMATION_ACTION.enableConnection, 'metrics', 1, {
    connectionId: 'metrics', version: 1, enabled: true,
  })
  owners.enableConnection(principal, {
    connectionId: 'metrics', resourceVersion: 1, actor, idempotencyKey: 'enable-metrics',
    ...lastConfirmation,
  })
  owners.createEmployee(principal, {
    employeeId: 'analyst', name: 'Analyst', persona: 'Read only', skills: ['analysis'],
    tools: ['connection.query', 'data.analyze'], scopes: ['metrics:read'], idempotencyKey: 'create-analyst',
  })
  confirm(owners, principal, actor, OWNER_CONFIRMATION_ACTION.publishEmployee, 'analyst', 1, {
    employeeId: 'analyst', version: 1, publish: true,
  })
  owners.publishEmployee(principal, {
    employeeId: 'analyst', resourceVersion: 1, actor, idempotencyKey: 'publish-analyst',
    ...lastConfirmation,
  })
  confirm(owners, principal, actor, OWNER_CONFIRMATION_ACTION.bindEmployeeConnection, 'analyst', 1, {
    employeeId: 'analyst', fromVersion: 1, connectionId: 'metrics', connectionVersion: 1,
  })
  owners.bindEmployeeConnection(principal, {
    employeeId: 'analyst', resourceVersion: 1, connectionId: 'metrics', connectionVersion: 1,
    actor, idempotencyKey: 'bind-analyst', ...lastConfirmation,
  })
  // TASK-07：dirname(runtime.home) 是工作区根，home 嵌套进独占临时目录，避免共享 OS 临时目录污染。
  const runtimeHome = join(directory, 'harness-home')
  mkdirSync(runtimeHome, { recursive: true, mode: 0o700 })
  const runtime = new FakeHarnessRuntime(runtimeHome, {
    runtimeGeneration: 'generation-1', authority: '127.0.0.1:3000',
    profileVersion: 'owner-v1', harnessCommit: '46a7f68',
  })
  const sessions = new OwnerSessionAdapter(storage, owners, runtime)
  await sessions.projectEmployee(principal, { employeeDefinitionId: 'analyst', employeeDefinitionVersion: 2 })
  const employeeSession = await sessions.createSession(principal)
  const service = new OwnerReadOnlyService(storage, owners, sessions, connections, journal)
  service.grant(principal, { employeeId: 'analyst', connectionId: 'metrics', scope: 'metrics:read' })
  cleanups.push(() => {
    vault.close()
    storage.close()
  })
  const execute = (input: Record<string, unknown> = {}) => service.execute(principal, {
    employeeSessionId: employeeSession.employeeSessionId,
    connectionId: 'metrics', scope: 'metrics:read', field: 'amount',
    idempotencyKey: 'analysis-1', ...input,
  }) as Promise<ExecuteResult>
  return {
    directory, storage, owners, connections, sessions, service, principal, actor, runtime,
    employeeSession, execute,
  }
}

let lastConfirmation: { confirmationId: string; nonce: string }

function confirm(
  owners: OwnerService,
  principal: OwnerPrincipal,
  actor: HumanOwnerActor,
  action: typeof OWNER_CONFIRMATION_ACTION[keyof typeof OWNER_CONFIRMATION_ACTION],
  resourceId: string,
  resourceVersion: number,
  params: Record<string, unknown>,
): void {
  const challenge = owners.requestConfirmation(principal, actor, { action, resourceId, resourceVersion, params })
  owners.approveConfirmation(principal, actor, challenge.confirmation.confirmationId, challenge.nonce)
  lastConfirmation = { confirmationId: challenge.confirmation.confirmationId, nonce: challenge.nonce }
}

async function httpServer(delayMs = 0) {
  let requests = 0
  let authorization = ''
  const server = createServer((request, response) => {
    requests += 1
    authorization = request.headers.authorization ?? ''
    setTimeout(() => {
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ rows: [{ amount: 4 }, { amount: 8 }, { amount: 12 }] }))
    }, delayMs)
  })
  servers.push(server)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as { port: number }).port
  return {
    url: `http://127.0.0.1:${port}/data`,
    requests: () => requests,
    authorization: () => authorization,
  }
}

describe('OwnerReadOnlyService', () => {
  it('executes SQLite analysis with request metadata, safe audit and idempotent recovery', async () => {
    const { storage, sessions, principal, employeeSession, execute } = await fixture()
    const completed = await execute({ turnRequestId: 'turn-sqlite', runtimeCallId: 'call-sqlite' })
    const runtimeCallId = completed.response!.provenance.runtimeCallId
    const turnRequestId = completed.response!.provenance.turnRequestId
    expect(completed).toMatchObject({
      status: 'succeeded', replayed: false,
      response: {
        analysis: { count: 3, sum: 60, average: 20, min: 10, max: 30, trend: 20 },
        provenance: {
          employeeSessionId: employeeSession.employeeSessionId,
          turnRequestId, runtimeCallId,
        },
      },
    })
    expect((await execute({ turnRequestId: 'turn-sqlite', runtimeCallId: 'call-sqlite' })).replayed).toBe(true)
    const events = storage.prepare<Record<string, unknown>>(
      'SELECT * FROM boss_agent_audit_events WHERE call_id=? ORDER BY seq',
    ).all(runtimeCallId)
    expect(events.map((event) => event.kind)).toEqual(['AUTHORIZED', 'TASK_RUNNING', 'TOOL_SUCCEEDED'])
    expect(events[0]).toMatchObject({ request_id: turnRequestId, policy_version: 'boss-agent-governance-builtin:v6' })
    expect(events[0]!.authz_decision_id).toEqual(expect.any(String))
    expect(events[0]!.arguments_snapshot).toContain('metrics:read')
    expect(events[0]!.arguments_snapshot).not.toContain('secret')
    const recovered = sessions.recoverBusinessTasks(principal, employeeSession.employeeSessionId)
    expect(recovered).toHaveLength(1)
    expect(recovered[0]).toMatchObject({ status: 'succeeded', operationStatus: 'succeeded' })
    expect(JSON.parse(String(recovered[0]!.resultJson))).toMatchObject({ analysis: { sum: 60 } })
  })

  it('reports data grants and skill switch for capability self-inspection', async () => {
    const { service, principal } = await fixture()
    const grants = () => service.dataGrants(principal, 'analyst', ['metrics'], ['metrics:read'])
    expect(grants()).toEqual([{
      connectionId: 'metrics', scope: 'metrics:read',
      capabilityActive: true, approvalActive: true, skillActive: true, analysisSkillBound: true,
    }])
    service.revoke(principal, { employeeId: 'analyst', connectionId: 'metrics', scope: 'metrics:read', kind: 'capability' })
    expect(grants()[0]).toMatchObject({ capabilityActive: false, approvalActive: true })
    service.revoke(principal, { employeeId: 'analyst', connectionId: 'metrics', scope: 'metrics:read', kind: 'approval' })
    expect(grants()[0]).toMatchObject({ capabilityActive: false, approvalActive: false })
    service.setSkill(principal, { employeeId: 'analyst', skill: 'analysis', active: false })
    expect(grants()[0]?.skillActive).toBe(false)
  })

  it('rebinds analysis when an expert definition keeps data.analyze', async () => {
    const { owners, service, principal, actor } = await fixture()
    const updated = owners.updateEmployee(principal, {
      employeeId: 'analyst', resourceVersion: 2, name: 'Analyst', persona: 'Read only', avatar: '',
      skills: [], tools: ['connection.query', 'data.analyze'], scopes: ['metrics:read'],
      connectionIds: ['metrics'], idempotencyKey: 'clear-analyst-skill',
    })
    expect(updated.skills).toEqual(['analysis'])
    confirm(owners, principal, actor, OWNER_CONFIRMATION_ACTION.publishEmployee, 'analyst', 3, {
      employeeId: 'analyst', version: 3, publish: true,
    })
    owners.publishEmployee(principal, {
      employeeId: 'analyst', resourceVersion: 3, actor, idempotencyKey: 'publish-analyst-v3',
      ...lastConfirmation,
    })
    expect(() => service.grant(principal, {
      employeeId: 'analyst', connectionId: 'metrics', scope: 'metrics:read',
    })).not.toThrow()
    expect(service.dataGrants(principal, 'analyst', ['metrics'], ['metrics:read'])[0])
      .toMatchObject({ analysisSkillBound: true })
  })

  it('fails closed when capability, approval or skill authorization is independently revoked', async () => {
    const { service, principal, execute } = await fixture()
    const revocation = { employeeId: 'analyst', connectionId: 'metrics', scope: 'metrics:read' }
    service.revoke(principal, { ...revocation, kind: 'capability' })
    await expect(execute({ idempotencyKey: 'denied-capability' })).rejects.toThrow('capability-current-policy-denied')
    service.grant(principal, revocation)
    service.revoke(principal, { ...revocation, kind: 'approval' })
    await expect(execute({ idempotencyKey: 'denied-approval' })).rejects.toThrow('capability-approval-denied')
    service.grant(principal, revocation)
    service.setSkill(principal, { employeeId: 'analyst', skill: 'analysis', active: false })
    await expect(execute({ idempotencyKey: 'denied-skill' })).rejects.toThrow('capability-skill-denied')
    service.setSkill(principal, { employeeId: 'analyst', skill: 'analysis', active: true })
    expect((await execute({ idempotencyKey: 'allowed-again' })).status).toBe('succeeded')
  })

  it('recomputes current authorization for each native frame and fences stale bindings', async () => {
    const { storage, service, principal, employeeSession, runtime } = await fixture()
    const token = 'synthetic-login-token'
    const tokenHash = createHash('sha256').update(token).digest('hex')
    storage.prepare(
      `INSERT INTO boss_agent_owner_login_sessions
        (token_hash,session_id,tenant_id,user_id,role,csrf_hash,created_at,expires_at)
       VALUES (?,?,'tenant-a','owner-a','admin','synthetic-csrf',?,?)`,
    ).run(tokenHash, 'login-native', '2026-11-15T00:00:00.000Z', '2099-01-01T00:00:00.000Z')
    const binding = {
      loginSessionId: 'login-native',
      loginTokenHash: tokenHash,
      employeeSessionId: employeeSession.employeeSessionId,
      harnessSessionId: employeeSession.sessionId,
      runtimeGeneration: 'generation-1',
    }
    const frame = {
      type: 'item',
      value: {
        type: 'tool/call', name: 'boss_agent_data_analyze',
        arguments: { connectionId: 'metrics', scope: 'metrics:read', field: 'amount' },
      },
    }
    expect(() => service.assertNativeMessageAuthorization(principal, { ...binding, frame })).not.toThrow()
    expect(() => service.assertNativeMessageAuthorization(principal, {
      ...binding, frame: { ...frame, value: { ...frame.value, name: 'host/secret' } },
    })).not.toThrow()
    service.revoke(principal, {
      employeeId: 'analyst', connectionId: 'metrics', scope: 'metrics:read', kind: 'capability',
    })
    expect(() => service.assertNativeMessageAuthorization(principal, { ...binding, frame }))
      .toThrow('capability-current-policy-denied')
    service.grant(principal, { employeeId: 'analyst', connectionId: 'metrics', scope: 'metrics:read' })
    expect(() => service.assertNativeMessageAuthorization(principal, {
      ...binding, loginTokenHash: createHash('sha256').update('other-token').digest('hex'), frame,
    })).toThrow('boss-agent-login-required')
    expect(() => service.assertNativeMessageAuthorization(principal, {
      ...binding, harnessSessionId: 'other-native-session', frame,
    })).toThrow('runtime-generation-fenced')
    runtime.restart('generation-2')
    expect(() => service.assertNativeMessageAuthorization(principal, { ...binding, frame }))
      .toThrow('runtime-generation-fenced')
    const denied = storage.prepare<{ deny_code: string }>(
      "SELECT deny_code FROM boss_agent_audit_events WHERE deny_code='capability-current-policy-denied' LIMIT 1",
    ).get()
    expect(denied?.deny_code).toBe('capability-current-policy-denied')
  })

  it('denies out-of-scope, disabled and unbound connections before creating tasks', async () => {
    const { storage, owners, principal, actor, execute } = await fixture()
    await expect(execute({ scope: 'other:read', idempotencyKey: 'wrong-scope' })).rejects.toThrow('out-of-scope')
    owners.createConnection(principal, {
      connectionId: 'unbound', type: 'sqlite',
      config: { dbPath: join('/tmp', 'unused.db'), sql: 'SELECT 1 AS amount' },
      idempotencyKey: 'create-unbound',
    })
    confirm(owners, principal, actor, OWNER_CONFIRMATION_ACTION.enableConnection, 'unbound', 1, {
      connectionId: 'unbound', version: 1, enabled: true,
    })
    owners.enableConnection(principal, {
      connectionId: 'unbound', resourceVersion: 1, actor, idempotencyKey: 'enable-unbound',
      ...lastConfirmation,
    })
    await expect(execute({ connectionId: 'unbound', idempotencyKey: 'unbound' }))
      .rejects.toThrow('employee-connection-binding-required')
    owners.disableConnection(principal, 'metrics')
    await expect(execute({ idempotencyKey: 'disabled' })).rejects.toThrow('enabled-connection-required')
    expect(storage.prepare('SELECT * FROM boss_agent_tasks').all()).toHaveLength(0)
  })

  it('fails closed when the employee definition removes required tools or analysis skill', async () => {
    const { storage, execute } = await fixture()
    storage.prepare(
      "UPDATE boss_agent_owner_employee_definitions SET tools_json='[]' WHERE employee_id='analyst' AND version=2",
    ).run()
    await expect(execute({ idempotencyKey: 'missing-tools' })).rejects.toThrow('capability-tool-denied')
    storage.prepare(
      "UPDATE boss_agent_owner_employee_definitions SET tools_json='[\"connection.query\",\"data.analyze\"]',skills_json='[]' WHERE employee_id='analyst' AND version=2",
    ).run()
    await expect(execute({ idempotencyKey: 'missing-skill' })).rejects.toThrow('capability-skill-denied')
    expect(storage.prepare('SELECT * FROM boss_agent_tasks').all()).toHaveLength(0)
  })

  it('binds externally supplied tickets to session turn call and runtime generation', async () => {
    const { service, sessions, principal, runtime, employeeSession, execute } = await fixture()
    const binding = {
      employeeSessionId: employeeSession.employeeSessionId,
      turnRequestId: 'turn-ticket', runtimeCallId: 'call-ticket',
    }
    const issued = sessions.issueCapabilityTicket(principal, binding)
    expect((await execute({ ...binding, ticket: issued.ticket, idempotencyKey: 'ticket-success' })).status)
      .toBe('succeeded')
    const replayed = await execute({ ...binding, ticket: issued.ticket, idempotencyKey: 'ticket-replay' })
    expect(replayed).toMatchObject({ status: 'unknown', response: null })
    const second = await sessions.createSession(principal)
    const other = sessions.issueCapabilityTicket(principal, {
      ...binding, employeeSessionId: second.employeeSessionId, runtimeCallId: 'call-other',
    })
    expect(await execute({
      ticket: other.ticket, turnRequestId: 'turn-ticket', runtimeCallId: 'call-other',
      idempotencyKey: 'ticket-cross-session',
    })).toMatchObject({ status: 'unknown', response: null })
    runtime.restart('generation-2')
    await expect(service.execute(principal, {
      employeeSessionId: employeeSession.employeeSessionId, connectionId: 'metrics', scope: 'metrics:read',
      field: 'amount', idempotencyKey: 'old-generation', ticket: other.ticket,
      turnRequestId: 'turn-ticket', runtimeCallId: 'call-other',
    })).rejects.toThrow('runtime-generation-fenced')
  })

  it('queries HTTP with server-side credentials and preserves timeout as unknown', async () => {
    const server = await httpServer()
    const { execute } = await fixture({ url: server.url, secret: 'synthetic-owner-secret' })
    expect(await execute({ idempotencyKey: 'http-success' })).toMatchObject({
      status: 'succeeded', response: { analysis: { sum: 24, average: 8 } },
    })
    expect(server.authorization()).toBe('Bearer synthetic-owner-secret')
    expect(server.requests()).toBe(1)
  })

  it('deduplicates concurrent identical analysis operations', async () => {
    const server = await httpServer(30)
    const { execute } = await fixture({ url: server.url, secret: 'synthetic-owner-secret' })
    const results = await Promise.all([
      execute({ idempotencyKey: 'http-concurrent' }),
      execute({ idempotencyKey: 'http-concurrent' }),
    ])
    expect(results[0]).toMatchObject({ status: 'succeeded', response: { analysis: { sum: 24 } } })
    expect(results[1]).toEqual(results[0])
    expect(server.requests()).toBe(1)
  })

  it('TEST-OMU-114analysis: 分析任务成功后撤权，不持久化分析 response 且不返回结果', async () => {
    const { storage, execute } = await fixture()
    const original = TaskService.prototype.finishSuccess
    vi.spyOn(TaskService.prototype, 'finishSuccess').mockImplementation(
      function (this: TaskService, ...args: Parameters<TaskService['finishSuccess']>) {
        const result = original.apply(this, args)
        storage.prepare('UPDATE boss_agent_owner_principals SET disabled=1 WHERE tenant_id=? AND user_id=?')
          .run('tenant-a', 'owner-a')
        return result
      },
    )
    await expect(execute({ idempotencyKey: 'analysis-revoked-after-task' }))
      .rejects.toThrow('owner-current-principal-required')
    expect(storage.prepare('SELECT status FROM boss_agent_tasks').get()).toMatchObject({ status: 'succeeded' })
    expect(storage.prepare(
      "SELECT status,response_json FROM boss_agent_owner_operations WHERE action='analysis.execute' AND key='analysis-revoked-after-task'",
    ).get()).toMatchObject({ status: 'unknown', response_json: null })
  })

  it('recovers interrupted timeout tasks and prevents silent query retries', async () => {
    const server = await httpServer(100)
    const { storage, service, sessions, principal, employeeSession, execute } = await fixture({
      url: server.url, secret: 'synthetic-owner-secret', timeoutMs: 10,
    })
    expect(await execute({ idempotencyKey: 'http-timeout' })).toMatchObject({ status: 'unknown', response: null })
    expect(sessions.recoverBusinessTasks(principal, employeeSession.employeeSessionId)[0])
      .toMatchObject({ status: 'running', operationStatus: 'unknown' })
    expect(service.recoverInterrupted()).toEqual({ operations: 0, tasks: 1 })
    expect(service.recoverInterrupted()).toEqual({ operations: 0, tasks: 0 })
    storage.prepare(
      "UPDATE boss_agent_owner_operations SET status='pending',reason=NULL WHERE action='analysis.execute' AND key='http-timeout'",
    ).run()
    expect(service.recoverInterrupted()).toEqual({ operations: 1, tasks: 0 })
    expect(sessions.recoverBusinessTasks(principal, employeeSession.employeeSessionId)[0])
      .toMatchObject({ status: 'failed', failureReason: 'interrupted-on-restart', operationStatus: 'unknown' })
    expect(await execute({ idempotencyKey: 'http-timeout' })).toMatchObject({ status: 'unknown', replayed: true })
    expect(server.requests()).toBe(1)
  })
})

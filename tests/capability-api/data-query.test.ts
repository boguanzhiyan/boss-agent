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
const cleanups: Array<() => void> = []
let lastConfirmation: { confirmationId: string; nonce: string }

function confirm(owners: OwnerService, principal: OwnerPrincipal, actor: HumanOwnerActor, action: typeof OWNER_CONFIRMATION_ACTION[keyof typeof OWNER_CONFIRMATION_ACTION], resourceId: string, resourceVersion: number, params: Record<string, unknown>) {
  const challenge = owners.requestConfirmation(principal, actor, { action, resourceId, resourceVersion, params })
  owners.approveConfirmation(principal, actor, challenge.confirmation.confirmationId, challenge.nonce)
  lastConfirmation = { confirmationId: challenge.confirmation.confirmationId, nonce: challenge.nonce }
}

afterEach(() => {
  vi.restoreAllMocks()
  while (cleanups.length) cleanups.pop()!()
  while (directories.length) rmSync(directories.pop()!, { recursive: true, force: true })
})

async function fixture() {
  const directory = mkdtempSync(join(tmpdir(), 'boss-agent-data-query-'))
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
    owners, vault,
    new ReadOnlyConnectionExecutor({ sqliteRoots: [directory], allowPrivateHttp: true }),
    journal,
    { sqliteRoots: [directory] },
  )
  const dbPath = join(directory, 'sales.db')
  const db = new DatabaseSync(dbPath)
  db.exec('CREATE TABLE orders (region_code TEXT, channel TEXT, amount INTEGER, created_at TEXT)')
  db.exec(`INSERT INTO orders VALUES
    ('north','app',10,'2026-11-05T00:00:00Z'),
    ('north','web',20,'2026-11-06T00:00:00Z'),
    ('south','app',100,'2026-11-07T00:00:00Z')`)
  db.close()
  await connections.createConnection(principal, {
    connectionId: 'sales', type: 'sqlite', config: { dbPath, sql: 'SELECT amount FROM orders' },
    idempotencyKey: 'create-sales',
  })
  confirm(owners, principal, actor, OWNER_CONFIRMATION_ACTION.enableConnection, 'sales', 1, { connectionId: 'sales', version: 1, enabled: true })
  owners.enableConnection(principal, { connectionId: 'sales', resourceVersion: 1, actor, idempotencyKey: 'enable-sales', ...lastConfirmation })
  owners.createEmployee(principal, {
    employeeId: 'analyst', name: 'Analyst', skills: ['analysis'], tools: ['connection.query', 'data.analyze'],
    scopes: ['north'], idempotencyKey: 'create-analyst',
  })
  confirm(owners, principal, actor, OWNER_CONFIRMATION_ACTION.publishEmployee, 'analyst', 1, { employeeId: 'analyst', version: 1, publish: true })
  owners.publishEmployee(principal, { employeeId: 'analyst', resourceVersion: 1, actor, idempotencyKey: 'publish-analyst', ...lastConfirmation })
  confirm(owners, principal, actor, OWNER_CONFIRMATION_ACTION.bindEmployeeConnection, 'analyst', 1, {
    employeeId: 'analyst', fromVersion: 1, connectionId: 'sales', connectionVersion: 1,
  })
  owners.bindEmployeeConnection(principal, {
    employeeId: 'analyst', resourceVersion: 1, connectionId: 'sales', connectionVersion: 1,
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
  service.grant(principal, { employeeId: 'analyst', connectionId: 'sales', scope: 'north' })
  storage.exec(`
    INSERT INTO boss_agent_ontology_entity_types (entity_type_id, tenant, name, display_name, review_status, created_by, created_at, updated_at)
      VALUES ('entity-order','tenant-a','customer_order','Customer Order','published','admin:owner-a','2026-11-25T00:00:00.000Z','2026-11-25T00:00:00.000Z');
    INSERT INTO boss_agent_ontology_properties (property_id, tenant, entity_type_id, name, property_type, sensitivity, review_status, created_at, updated_at)
      VALUES ('prop-region','tenant-a','entity-order','region_code','string','internal','published','2026-11-25T00:00:00.000Z','2026-11-25T00:00:00.000Z'),
             ('prop-channel','tenant-a','entity-order','channel_code','string','internal','published','2026-11-25T00:00:00.000Z','2026-11-25T00:00:00.000Z'),
             ('prop-amount','tenant-a','entity-order','total_amount','number','internal','published','2026-11-25T00:00:00.000Z','2026-11-25T00:00:00.000Z'),
             ('prop-created','tenant-a','entity-order','placed_at','datetime','internal','published','2026-11-25T00:00:00.000Z','2026-11-25T00:00:00.000Z');
    INSERT INTO boss_agent_ontology_entity_mappings (mapping_id, tenant, entity_type_id, connection_id, connector_kind, source_id, table_name, review_status, evidence, created_at, updated_at)
      VALUES ('map-order','tenant-a','entity-order','sales','sqlite','sales','orders','published','[{"scopeColumn":"region_code"}]','2026-11-25T00:00:00.000Z','2026-11-25T00:00:00.000Z');
    INSERT INTO boss_agent_ontology_property_mappings (mapping_id, tenant, entity_mapping_id, property_id, column_name, review_status, created_at, updated_at)
      VALUES ('map-region','tenant-a','map-order','prop-region','region_code','published','2026-11-25T00:00:00.000Z','2026-11-25T00:00:00.000Z'),
             ('map-channel','tenant-a','map-order','prop-channel','channel','published','2026-11-25T00:00:00.000Z','2026-11-25T00:00:00.000Z'),
             ('map-amount','tenant-a','map-order','prop-amount','amount','published','2026-11-25T00:00:00.000Z','2026-11-25T00:00:00.000Z'),
             ('map-created','tenant-a','map-order','prop-created','created_at','published','2026-11-25T00:00:00.000Z','2026-11-25T00:00:00.000Z');
    INSERT INTO boss_agent_ontology_versions (version_id, tenant, version, entity_type_ids, snapshot_json, published_by, published_at, source_connection_id)
      VALUES ('version-1','tenant-a',1,'["entity-order"]','{}','owner-a','2026-11-25T00:00:00.000Z','sales');
    INSERT INTO boss_agent_ontology_schema_snapshots (snapshot_id, tenant, connection_id, connector_kind, source_id, snapshot_json, table_count, captured_at, created_at)
      VALUES ('snapshot-1','tenant-a','sales','sqlite','sales','{"tables":[{"name":"orders","columns":[{"name":"region_code","dataType":"varchar"},{"name":"channel","dataType":"varchar"},{"name":"amount","dataType":"integer"},{"name":"created_at","dataType":"datetime"}]}]}',1,'2026-11-25T00:00:00.000Z','2026-11-25T00:00:00.000Z');
  `)
  storage.exec(`
    INSERT INTO boss_agent_owner_entity_data_scope
      (tenant_id, user_id, employee_id, connection_id, capability_scope, entity_name,
       scope_property, scope_values_json, mode, status, source_ontology_version, published_by, updated_at)
    VALUES ('tenant-a','owner-a','analyst','sales','north','customer_order',
      'region_code','["north"]','explicit-values','active',1,'owner-a','2026-11-25T00:00:00.000Z');
  `)
  cleanups.push(() => { vault.close(); storage.close() })
  const executeQuery = (input: Record<string, unknown> = {}) => service.executeQueryNative(principal, {
    employeeSessionId: employeeSession.employeeSessionId,
    connectionId: 'sales',
    query: {
      entity: 'customer_order',
      metrics: [{ field: 'total_amount', aggregate: 'sum', alias: '金额合计' }],
      groupBy: ['channel_code'],
      limit: 10,
    },
    idempotencyKey: 'data-query-1',
    turnRequestId: 'harness-turn:turn-1',
    runtimeCallId: 'call-1',
    ...input,
  })
  return { storage, service, principal, sessions, employeeSession, executeQuery }
}

describe('boss_agent_data_query execution', () => {
  it('returns audited field-level results with server-derived data scope', async () => {
    const { executeQuery } = await fixture()
    const result = await executeQuery() as {
      resultKind: string
      rows: readonly Record<string, unknown>[]
      source: { connectionId: string; ontologyVersion: number }
      budget: { rowCount: number }
      auditId: string
    }
    expect(result.resultKind).toBe('field-aggregation')
    expect(result.rows).toEqual([{ channel_code: 'app', '金额合计': 10 }, { channel_code: 'web', '金额合计': 20 }])
    expect(result.source).toEqual({ connectionId: 'sales', ontologyVersion: 1 })
    expect(result.budget.rowCount).toBe(2)
    expect(result.auditId).toBeTruthy()
  })

  it('uses owner-configured row scope values instead of the capability scope', async () => {
    const { executeQuery } = await fixture()
    const result = await executeQuery({ idempotencyKey: 'data-query-row-scope' }) as {
      rows: readonly Record<string, unknown>[]
    }
    expect(result.rows).toEqual([{ channel_code: 'app', '金额合计': 10 }, { channel_code: 'web', '金额合计': 20 }])

  })

  it('rejects denied fields and never leaks physical column names', async () => {
    const { executeQuery } = await fixture()
    await expect(executeQuery({
      query: {
        entity: 'customer_order',
        metrics: [{ field: 'amount', aggregate: 'sum' }],
        limit: 10,
      },
      idempotencyKey: 'data-query-denied',
    })).rejects.toThrow('字段不在当前连接已发布的能力目录')
  })

  it('rejects queries after approval is revoked', async () => {
    const { service, principal, executeQuery } = await fixture()
    service.revoke(principal, { employeeId: 'analyst', connectionId: 'sales', scope: 'north', kind: 'approval' })
    await expect(executeQuery({ idempotencyKey: 'data-query-revoked' })).rejects.toThrow('capability-scope-denied')
  })

  it('rejects queries when the row scope configuration is inactive', async () => {
    const { storage, executeQuery } = await fixture()
    storage.exec(`UPDATE boss_agent_owner_entity_data_scope SET status='draft'`)
    await expect(executeQuery({ idempotencyKey: 'data-query-no-row-scope' })).rejects.toThrow('还没有 Owner 确认的查看范围')
  })

  it('rejects queries when the row scope ontology version is stale', async () => {
    const { storage, executeQuery } = await fixture()
    storage.exec(`UPDATE boss_agent_owner_entity_data_scope SET source_ontology_version=2`)
    await expect(executeQuery({ idempotencyKey: 'data-query-stale-row-scope' })).rejects.toThrow('本体版本已变化')
  })

  it('1c: discovery-stage failure writes structured stage trace into the audit failure message', async () => {
    const { storage, executeQuery } = await fixture()
    // 让行级 scope 配置失效 → discovery 阶段失败（data-scope-not-configured 归属层）
    storage.exec(`UPDATE boss_agent_owner_entity_data_scope SET status='draft'`)
    await expect(executeQuery({ idempotencyKey: 'data-query-trace-discovery' })).rejects.toThrow('还没有 Owner 确认的查看范围')
    const failure = storage.prepare<{ message: string | null }>(
      "SELECT message FROM boss_agent_audit_events WHERE call_id='call-1' AND kind='TOOL_FAILED'",
    ).get()
    expect(failure?.message).toBeTruthy()
    const trace = JSON.parse(failure!.message!) as { kind: string; stage: string; entity: string; fields: string[] }
    expect(trace.kind).toBe('query-failure-trace')
    expect(trace.stage).toBe('discovery')
    expect(trace.entity).toBe('customer_order')
    expect(trace.fields).toContain('total_amount')
    expect(trace.fields).toContain('channel_code')
    // 归因 trace 只落业务名，不落物理列
    expect(trace.fields).toEqual(expect.arrayContaining(['total_amount', 'channel_code']))
    expect(trace.fields.every((field) => /^[a-z_]+$/.test(field) && field !== 'amount')).toBe(true)
  })

  it('1c: revoked approval fails at authorization stage before any task row', async () => {
    const { storage, service, principal, executeQuery } = await fixture()
    service.revoke(principal, { employeeId: 'analyst', connectionId: 'sales', scope: 'north', kind: 'approval' })
    await expect(executeQuery({ idempotencyKey: 'data-query-trace-authz' })).rejects.toThrow('capability-scope-denied')
    // 既有语义：scope 缺失在 authorizeQuery 里裸 throw，发生在任务 start 之前，
    // 不产生任务行或 TOOL_FAILED（1c 归因把这类失败标为 authorization 层，语义不改变）。
    const task = storage.prepare<{ status: string }>(
      "SELECT status FROM boss_agent_tasks WHERE call_id='call-1'",
    ).get()
    expect(task).toBeUndefined()
  })

  it('TEST-OMU-114task: 查询返回后禁用，任务成功事务内守卫拒绝且不写失败终态', async () => {
    const { storage, executeQuery } = await fixture()
    const original = TaskService.prototype.finishSuccess
    vi.spyOn(TaskService.prototype, 'finishSuccess').mockImplementation(
      function (this: TaskService, ...args: Parameters<TaskService['finishSuccess']>) {
        if (args[0] === 'call-1') {
          storage.prepare('UPDATE boss_agent_owner_principals SET disabled=1 WHERE tenant_id=? AND user_id=?')
            .run('tenant-a', 'owner-a')
        }
        return original.apply(this, args)
      },
    )
    await expect(executeQuery()).rejects.toThrow('owner-current-principal-required')
    expect(storage.prepare("SELECT status FROM boss_agent_tasks WHERE call_id='call-1'").get())
      .toMatchObject({ status: 'running' })
    expect(storage.prepare(
      "SELECT COUNT(*) AS count FROM boss_agent_audit_events WHERE call_id='call-1' AND kind IN ('TOOL_SUCCEEDED','TOOL_FAILED')",
    ).get()).toMatchObject({ count: 0 })
    expect(storage.prepare(
      "SELECT status,response_json FROM boss_agent_owner_operations WHERE action='analysis.query' AND key='data-query-1'",
    ).get()).toMatchObject({ status: 'unknown', response_json: null })
  })

  it('TEST-OMU-114journal: 任务成功后、journal response 持久化前禁用，不保存 rows 且向上抛撤权错误', async () => {
    const { storage, executeQuery } = await fixture()
    const original = TaskService.prototype.finishSuccess
    vi.spyOn(TaskService.prototype, 'finishSuccess').mockImplementation(
      function (this: TaskService, ...args: Parameters<TaskService['finishSuccess']>) {
        const result = original.apply(this, args)
        if (args[0] === 'call-1') {
          storage.prepare('UPDATE boss_agent_owner_principals SET disabled=1 WHERE tenant_id=? AND user_id=?')
            .run('tenant-a', 'owner-a')
        }
        return result
      },
    )
    await expect(executeQuery()).rejects.toThrow('owner-current-principal-required')
    // 任务成功可以先于禁用线性化；journal 的 succeeded response 必须被同事务守卫拒绝。
    expect(storage.prepare("SELECT status FROM boss_agent_tasks WHERE call_id='call-1'").get())
      .toMatchObject({ status: 'succeeded' })
    expect(storage.prepare(
      "SELECT status,response_json FROM boss_agent_owner_operations WHERE action='analysis.query' AND key='data-query-1'",
    ).get()).toMatchObject({ status: 'unknown', response_json: null })
  })
})

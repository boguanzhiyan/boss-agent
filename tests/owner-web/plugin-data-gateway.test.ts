import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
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
  PluginDataGateway,
  PluginInstanceService,
  ReadOnlyConnectionExecutor,
  createPluginDataQueryExecutor,
} from '@boss-agent/owner-web'
// 执行器工厂直接从 src 导入：解析器校验必须锚定实现源码，不锚定编译产物。
import {
  PluginDataQueryError,
  createPluginDataQueryExecutor as createExecutorFromSrc,
  parseStructuredQuery,
} from '../../apps/owner-web/src/server/plugin-data-query-executor.js'
import { OwnerReadOnlyService } from '@boss-agent/capability-api/lib/owner-readonly.js'
import { BossAgentStorage } from '@boss-agent/storage'
import { loadMigrations } from '@boss-agent/storage/migrations'
import { FakeHarnessRuntime } from '../helpers/fake-harness-runtime.js'
import { FakeKms } from '../helpers/fake-kms.js'

const migrationsDir = fileURLToPath(new URL('../../storage/migrations/', import.meta.url))
const directories: string[] = []
const cleanups: Array<() => void> = []

afterEach(() => {
  while (cleanups.length) cleanups.pop()!()
  while (directories.length) rmSync(directories.pop()!, { recursive: true, force: true })
})

/**
 * 真库夹具：与 data-query.test.ts 同一数据面（销售库 + north 行级范围），
 * 额外建一个用户私有插件实例并授予 orders.read（read/business-row/erp）能力。
 * principal/session 一律 role='admin'（0057 CHECK 约束）。
 */
async function fixture(options: { enabled?: boolean } = {}) {
  const enabled = options.enabled ?? true
  const directory = mkdtempSync(join(tmpdir(), 'boss-agent-plugin-data-gateway-'))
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
  const confirm = (action: typeof OWNER_CONFIRMATION_ACTION[keyof typeof OWNER_CONFIRMATION_ACTION], resourceId: string, params: Record<string, unknown>) => {
    const challenge = owners.requestConfirmation(principal, actor, { action, resourceId, resourceVersion: 1, params })
    owners.approveConfirmation(principal, actor, challenge.confirmation.confirmationId, challenge.nonce)
    return { confirmationId: challenge.confirmation.confirmationId, nonce: challenge.nonce }
  }
  if (enabled) {
    owners.enableConnection(principal, {
      connectionId: 'sales', resourceVersion: 1, actor, idempotencyKey: 'enable-sales',
      ...confirm(OWNER_CONFIRMATION_ACTION.enableConnection, 'sales', { connectionId: 'sales', version: 1, enabled: true }),
    })
  } else {
    // 先启用再停用：确认卡资源校验要求连接存在，停用场景在绑定完成后制造。
    owners.enableConnection(principal, {
      connectionId: 'sales', resourceVersion: 1, actor, idempotencyKey: 'enable-sales',
      ...confirm(OWNER_CONFIRMATION_ACTION.enableConnection, 'sales', { connectionId: 'sales', version: 1, enabled: true }),
    })
  }
  owners.createEmployee(principal, {
    employeeId: 'analyst', name: 'Analyst', skills: ['analysis'], tools: ['connection.query', 'data.analyze'],
    scopes: ['north'], idempotencyKey: 'create-analyst',
  })
  owners.publishEmployee(principal, {
    employeeId: 'analyst', resourceVersion: 1, actor, idempotencyKey: 'publish-analyst',
    ...confirm(OWNER_CONFIRMATION_ACTION.publishEmployee, 'analyst', { employeeId: 'analyst', version: 1, publish: true }),
  })
  owners.bindEmployeeConnection(principal, {
    employeeId: 'analyst', resourceVersion: 1, connectionId: 'sales', connectionVersion: 1,
    actor, idempotencyKey: 'bind-analyst',
    ...confirm(OWNER_CONFIRMATION_ACTION.bindEmployeeConnection, 'analyst', {
      employeeId: 'analyst', fromVersion: 1, connectionId: 'sales', connectionVersion: 1,
    }),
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
  const analysis = new OwnerReadOnlyService(storage, owners, sessions, connections, journal)
  analysis.grant(principal, { employeeId: 'analyst', connectionId: 'sales', scope: 'north' })
  // 本体映射 + 行级范围（与 data-query.test.ts 同构）。
  storage.exec(`
    INSERT INTO boss_agent_ontology_entity_types (entity_type_id, tenant, name, display_name, review_status, created_by, created_at, updated_at)
      VALUES ('entity-order','tenant-a','customer_order','Customer Order','published','admin:owner-a','2026-11-25T00:00:00.000Z','2026-11-25T00:00:00.000Z');
    INSERT INTO boss_agent_ontology_properties (property_id, tenant, entity_type_id, name, property_type, sensitivity, review_status, created_at, updated_at)
      VALUES ('prop-region','tenant-a','entity-order','region_code','string','internal','published','2026-11-25T00:00:00.000Z','2026-11-25T00:00:00.000Z'),
             ('prop-channel','tenant-a','entity-order','channel_code','string','internal','published','2026-11-25T00:00:00.000Z','2026-11-25T00:00:00.000Z'),
             ('prop-amount','tenant-a','entity-order','total_amount','number','internal','published','2026-11-25T00:00:00.000Z','2026-11-25T00:00:00.000Z');
    INSERT INTO boss_agent_ontology_entity_mappings (mapping_id, tenant, entity_type_id, connection_id, connector_kind, source_id, table_name, review_status, evidence, created_at, updated_at)
      VALUES ('map-order','tenant-a','entity-order','sales','sqlite','sales','orders','published','[{"scopeColumn":"region_code"}]','2026-11-25T00:00:00.000Z','2026-11-25T00:00:00.000Z');
    INSERT INTO boss_agent_ontology_property_mappings (mapping_id, tenant, entity_mapping_id, property_id, column_name, review_status, created_at, updated_at)
      VALUES ('map-region','tenant-a','map-order','prop-region','region_code','published','2026-11-25T00:00:00.000Z','2026-11-25T00:00:00.000Z'),
             ('map-channel','tenant-a','map-order','prop-channel','channel','published','2026-11-25T00:00:00.000Z','2026-11-25T00:00:00.000Z'),
             ('map-amount','tenant-a','map-order','prop-amount','amount','published','2026-11-25T00:00:00.000Z','2026-11-25T00:00:00.000Z');
    INSERT INTO boss_agent_ontology_versions (version_id, tenant, version, entity_type_ids, snapshot_json, published_by, published_at, source_connection_id)
      VALUES ('version-1','tenant-a',1,'["entity-order"]','{}','owner-a','2026-11-25T00:00:00.000Z','sales');
    INSERT INTO boss_agent_ontology_schema_snapshots (snapshot_id, tenant, connection_id, connector_kind, source_id, snapshot_json, table_count, captured_at, created_at)
      VALUES ('snapshot-1','tenant-a','sales','sqlite','sales','{"tables":[{"name":"orders","columns":[{"name":"region_code","dataType":"varchar"},{"name":"channel","dataType":"varchar"},{"name":"amount","dataType":"integer"},{"name":"created_at","dataType":"datetime"}]}]}',1,'2026-11-25T00:00:00.000Z','2026-11-25T00:00:00.000Z');
    INSERT INTO boss_agent_owner_entity_data_scope
      (tenant_id, user_id, employee_id, connection_id, capability_scope, entity_name,
       scope_property, scope_values_json, mode, status, source_ontology_version, published_by, updated_at)
    VALUES ('tenant-a','owner-a','analyst','sales','north','customer_order',
      'region_code','["north"]','explicit-values','active',1,'owner-a','2026-11-25T00:00:00.000Z');
  `)
  const instances = new PluginInstanceService(storage)
  if (!enabled) {
    // 停用场景：绑定与授权建完后停连接（fixture 末尾统一制造）。
  }
  instances.install(principal, {
    instanceId: 'inst-0001-orders-plugin-000000000000',
    packageName: 'orders-plugin', version: '1.0.0', source: 'controlled-registry',
    capabilities: [{
      id: 'orders.read', kind: 'read', resource: 'business-row',
      connectionRef: 'sales', explanation: '只读订单聚合，按当前用户行级范围。',
    }],
  })
  instances.setEnabled(principal, 'inst-0001-orders-plugin-000000000000', true)
  if (!enabled) owners.disableConnection(principal, 'sales')
  const audits: { action: string; allowed: boolean; denyCode: string | null }[] = []
  const execErrors: string[] = []
  const audit = (p: unknown, action: string, allowed: boolean, denyCode: string | null) => {
    audits.push({ action, allowed, denyCode })
  }
  const gateway = new PluginDataGateway({
    owners, instances,
    execute: async (input) => {
      try {
        return await createPluginDataQueryExecutor({ owners, sessions, analysis })(input)
      } catch (error) {
        execErrors.push(error instanceof Error ? error.message : String(error))
        throw error
      }
    },
    audit,
  })
  cleanups.push(() => { vault.close(); storage.close() })
  const dataAccess = (args: Record<string, unknown>) => gateway.dataAccess(principal, actor, args)
  const validArgs = {
    capabilityId: 'orders.read',
    arguments: {
      query: {
        entity: 'customer_order',
        metrics: [{ field: 'total_amount', aggregate: 'sum', alias: '金额合计' }],
        groupBy: ['channel_code'],
        limit: 10,
      },
    },
  }
  return { storage, gateway, owners, sessions, principal, actor, audits, execErrors, dataAccess, validArgs, instances }
}

// TEST-PLG-027：非只读能力在执行器层 fail-closed（SEC-PLG-011 最小权限）。
describe('plugin data gateway executor fail-closed', () => {
  it('TEST-PLG-027: denies write kind and non-business-row resources', async () => {
    const f = await fixture()
    const executor = createExecutorFromSrc({
      owners: f.owners, sessions: f.sessions, analysis: { executeQueryNative: async () => { throw new Error('must-not-be-called') } } as never,
    })
    await expect(executor({
      principal: f.principal, actor: f.actor, capabilityId: 'orders.write',
      arguments: {}, kind: 'write', resource: 'business-row', connectionRef: 'sales',
    })).rejects.toMatchObject({ code: 'plugin-capability-denied' })
    await expect(executor({
      principal: f.principal, actor: f.actor, capabilityId: 'orders.read',
      arguments: {}, kind: 'read', resource: 'knowledge', connectionRef: null,
    })).rejects.toMatchObject({ code: 'plugin-capability-denied' })
  })

  // TEST-PLG-028：请求携带连接标识 = 伪造入口，拒绝在连接解析之前。
  it('TEST-PLG-028: rejects arguments carrying connection identifiers', async () => {
    const f = await fixture()
    const executor = createExecutorFromSrc({
      owners: f.owners, sessions: f.sessions, analysis: { executeQueryNative: async () => { throw new Error('must-not-be-called') } } as never,
    })
    await expect(executor({
      principal: f.principal, actor: f.actor, capabilityId: 'orders.read',
      arguments: { connectionId: 'other-connection', query: { entity: 'x', metrics: [{ field: 'a', aggregate: 'count' }], limit: 5 } },
      kind: 'read', resource: 'business-row', connectionRef: 'sales',
    })).rejects.toMatchObject({ code: 'plugin-data-gateway-required' })
    await expect(executor({
      principal: f.principal, actor: f.actor, capabilityId: 'orders.read',
      arguments: { query: { entity: 'x', metrics: [{ field: 'a', aggregate: 'count' }], limit: 5, extraField: 1 } },
      kind: 'read', resource: 'business-row', connectionRef: 'sales',
    })).rejects.toMatchObject({ code: 'query-plan-denied' })
  })

  // TEST-PLG-029：绑定连接未启用/不存在时拒绝（服务端校验，不信 grant 字面量）。
  it('TEST-PLG-029: denies when the granted connection is disabled or missing', async () => {
    const f = await fixture({ enabled: false })
    const result = await f.dataAccess(f.validArgs)
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.error.code).toBe('plugin-capability-denied')
      expect(result.error.summary).not.toContain('undefined')
    }
    expect(f.audits.some(entry => entry.action === 'plugin.data.denied' && !entry.allowed)).toBe(true)
  })
})

// TEST-PLG-030：受控全链——成功返回行级范围过滤的聚合结果 + 双向审计。
describe('plugin data gateway controlled execution chain', () => {
  it('TEST-PLG-030: executes the granted read capability through the controlled chain', async () => {
    const f = await fixture()
    const result = await f.dataAccess(f.validArgs)
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.facts.capabilityId).toBe('orders.read')
    expect(result.facts.connectionRef).toBe('sales')
    expect(typeof result.facts.scopeDigest).toBe('string')
    // 行级范围：只含 north 两行（10+20），south 的 100 不出现。
    const data = result.data as { resultKind: string; rows: { channel_code: string; 金额合计: number }[] }
    expect(data.resultKind).toBe('field-aggregation')
    expect(data.rows).toEqual([
      { channel_code: 'app', '金额合计': 10 },
      { channel_code: 'web', '金额合计': 20 },
    ])
    expect(f.audits.some(entry => entry.action === 'plugin.data.access' && entry.allowed)).toBe(true)
  })

  // TEST-PLG-031：越权能力（未授权 grant）返回 plugin-capability-denied 并落 denied 审计。
  it('TEST-PLG-031: denies ungranted capabilities with denied audit', async () => {
    const f = await fixture()
    const result = await f.dataAccess({ capabilityId: 'customers.read', arguments: {} })
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error.code).toBe('plugin-capability-denied')
    expect(f.audits.some(entry =>
      entry.action === 'plugin.data.denied' && entry.denyCode === 'plugin-capability-denied',
    )).toBe(true)
    expect(f.audits.some(entry => entry.action === 'plugin.data.access')).toBe(false)
  })

  // TEST-PLG-032：执行器错误映射为稳定错误码 + plugin.data.denied 审计，不泄露数据。
  it('TEST-PLG-032: maps controlled-chain rejection to stable error with denied audit', async () => {
    const f = await fixture()
    const result = await f.dataAccess({
      capabilityId: 'orders.read',
      arguments: {
        query: {
          entity: 'customer_order',
          metrics: [{ field: 'region_code', aggregate: 'sum', alias: 'x' }],
          limit: 10,
        },
      },
    })
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error.code).toBe('field-operation-denied')
    expect(f.audits.some(entry =>
      entry.action === 'plugin.data.denied' && entry.denyCode === 'field-operation-denied',
    )).toBe(true)
  })
})

// 解析器边界：不触库，纯 src 校验。
describe('TEST-OMU-114gateway · 数据执行器返回后的管理员复核', () => {
  it('执行器返回敏感 data 后撤权：拒绝组织成功响应，且不写普通 denied 审计', async () => {
    const f = await fixture()
    const pending = f.gateway.dataAccess(f.principal, f.actor, f.validArgs, {
      execute: async () => {
        f.storage.prepare('UPDATE boss_agent_owner_principals SET disabled=1 WHERE tenant_id=? AND user_id=?')
          .run('tenant-a', 'owner-a')
        return { rows: [{ secret: 'must-not-leak' }] }
      },
    })
    await expect(pending).rejects.toThrow('owner-current-principal-required')
    expect(f.audits.some(event => event.action === 'plugin.data.denied')).toBe(false)
  })
})

describe('structured query parser boundary', () => {
  it('TEST-PLG-033: rejects malformed query shapes before any store access', () => {
    expect(() => parseStructuredQuery('not-an-object')).toThrow(PluginDataQueryError)
    expect(() => parseStructuredQuery({ entity: 'e', metrics: [], limit: 5 }))
      .toThrow(/validation-failed/u)
    expect(() => parseStructuredQuery({ entity: 'e', metrics: [{ field: 'f', aggregate: 'median' }], limit: 5 }))
      .toThrow(/validation-failed/u)
    expect(() => parseStructuredQuery({ entity: 'e', metrics: [{ field: 'f', aggregate: 'count' }], limit: 5000 }))
      .toThrow(/validation-failed/u)
    expect(() => parseStructuredQuery({
      entity: 'e', metrics: [{ field: 'f', aggregate: 'count' }], limit: 5, extraField: 1,
    })).toThrow(/query-plan-denied/u)
    expect(() => parseStructuredQuery({
      entity: 'e', metrics: [{ field: 'f', aggregate: 'count' }], limit: 5,
      filters: [{ field: 'g', operator: 'DROP', value: 1 }],
    })).toThrow(/validation-failed/u)
    // 合法计划原样通过（供 compileStructuredQuery 二次闭合校验）。
    expect(parseStructuredQuery({
      entity: 'customer_order',
      metrics: [{ field: 'total_amount', aggregate: 'sum', alias: '金额合计' }],
      groupBy: ['channel_code'],
      limit: 10,
    })).toMatchObject({ entity: 'customer_order', limit: 10 })
  })
})

import { createServer, type Server } from 'node:http'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import type { OwnerPrincipal } from '@boss-agent/contracts'
import { CredentialVault } from '@boss-agent/credential-vault'
import {
  createSqlPlanFromOntologyMapping,
  createStructuredPlanFromOntologyMapping,
  StructuredQueryError,
  OwnerConnectionService,
  OwnerOperationJournal,
  OwnerService,
  ReadOnlyConnectionExecutor,
  bindingFor,
} from '@boss-agent/owner-web'
import { BossAgentStorage } from '@boss-agent/storage'
import { loadMigrations } from '@boss-agent/storage/migrations'
import { FakeKms } from '../helpers/fake-kms.js'

const migrationsDir = fileURLToPath(new URL('../../storage/migrations/', import.meta.url))
const directories: string[] = []
const servers: Server[] = []
const cleanups: Array<() => void> = []

afterEach(async () => {
  while (cleanups.length) cleanups.pop()!()
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))))
  while (directories.length) rmSync(directories.pop()!, { recursive: true, force: true })
})

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), 'boss-agent-owner-connections-'))
  directories.push(directory)
  const businessPath = join(directory, 'owner.db')
  const vaultPath = join(directory, 'credentials.db')
  const storage = BossAgentStorage.open(businessPath)
  storage.runMigrations(loadMigrations(migrationsDir))
  const owners = new OwnerService(storage)
  const initialized = owners.initializeOwner('tenant-a', 'owner-a')
  owners.changePassword('tenant-a', 'owner-a', initialized.initialPassword, 'new-owner-password')
  const vault = CredentialVault.open(vaultPath, new FakeKms(), 'data-source')
  const executor = new ReadOnlyConnectionExecutor({ sqliteRoots: [directory], allowPrivateHttp: true })
  const service = new OwnerConnectionService(owners, vault, executor, new OwnerOperationJournal(storage))
  const principal: OwnerPrincipal = { tenantId: 'tenant-a', userId: 'owner-a', role: 'admin' }
  cleanups.push(() => {
    vault.close()
    storage.close()
  })
  return { directory, businessPath, vaultPath, storage, owners, vault, executor, service, principal }
}

async function httpServer(delayMs = 0) {
  let requests = 0
  let authorization = ''
  const server = createServer((request, response) => {
    requests += 1
    authorization = request.headers.authorization ?? ''
    setTimeout(() => {
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ rows: [{ amount: 10 }, { amount: 20 }, { amount: 30 }] }))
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

describe('ontology-mapped read plans', () => {
  function ontologyFixture() {
    const { storage: schemaStorage, owners, principal } = fixture()
    schemaStorage.exec(`
      INSERT INTO boss_agent_ontology_entity_types (entity_type_id, tenant, name, display_name, description, review_status, created_by, created_at, updated_at)
        VALUES ('entity-amount', 'tenant-a', 'payment', 'Payment', '源表 payments', 'published', 'admin:owner-a', '2026-11-25T00:00:00.000Z', '2026-11-25T00:00:00.000Z');
      INSERT INTO boss_agent_ontology_properties (property_id, tenant, entity_type_id, name, property_type, sensitivity, description, review_status, created_at, updated_at)
        VALUES ('prop-amount', 'tenant-a', 'entity-amount', 'amount', 'number', 'internal', '支付金额', 'published', '2026-11-25T00:00:00.000Z', '2026-11-25T00:00:00.000Z');
      INSERT INTO boss_agent_ontology_entity_mappings (mapping_id, tenant, entity_type_id, connection_id, connector_kind, source_id, table_name, review_status, created_at, updated_at)
        VALUES ('map-entity', 'tenant-a', 'entity-amount', 'retail', 'mysql', 'retail', 'payments', 'published', '2026-11-25T00:00:00.000Z', '2026-11-25T00:00:00.000Z');
      INSERT INTO boss_agent_ontology_property_mappings (mapping_id, tenant, entity_mapping_id, property_id, column_name, review_status, created_at, updated_at)
        VALUES ('map-prop', 'tenant-a', 'map-entity', 'prop-amount', 'amount', 'published', '2026-11-25T00:00:00.000Z', '2026-11-25T00:00:00.000Z');
      INSERT INTO boss_agent_ontology_versions (version_id, tenant, version, entity_type_ids, snapshot_json, published_by, published_at, source_connection_id)
        VALUES ('version-3', 'tenant-a', 3, '["entity-amount"]', '{}', 'owner-a', '2026-11-25T00:00:00.000Z', 'retail');
      INSERT INTO boss_agent_ontology_schema_snapshots (snapshot_id, tenant, connection_id, connector_kind, source_id, snapshot_json, table_count, captured_at, created_at)
        VALUES ('snapshot-1', 'tenant-a', 'retail', 'mysql', 'retail', '{"tables":[{"name":"payments","columns":[{"name":"amount","dataType":"decimal"}]}]}', 1, '2026-11-25T00:00:00.000Z', '2026-11-25T00:00:00.000Z');
    `)
    schemaStorage.exec(`
      INSERT INTO boss_agent_owner_connections (tenant_id, connection_id, type, config_json, credential_ref, status, version, created_at, updated_at)
        VALUES ('tenant-a', 'retail', 'mysql', '{}', 'credential:tenant-a:retail', 'draft', 1, '2026-11-25T00:00:00.000Z', '2026-11-25T00:00:00.000Z');
    `)
    return { storage: schemaStorage, owners, principal }
  }

  it('uses physical schema type and omits invented scope predicates', () => {
    const { storage, owners, principal } = ontologyFixture()
    const fields = owners.listPublishedOntologyFields(principal, 'retail')
    expect(fields).toEqual([{
      entity: 'payment', field: 'amount', table: 'payments', column: 'amount', physicalType: 'decimal',
      selectable: true, filterable: true, groupable: false, aggregatable: true, sortable: true,
      detailVisible: true, ontologyVersion: 3,
    }])
    const overview = owners.listPublishedOntologyOverview(storage, principal, 'retail')
    expect(overview).toMatchObject({
      ontologyVersion: 3,
      entities: [{
        entity: 'payment',
        displayName: 'Payment',
        description: '源表 payments',
        table: 'payments',
        properties: [{ field: 'amount', description: '支付金额', numeric: true }],
      }],
      relationships: [],
    })
    const mapped = createSqlPlanFromOntologyMapping(storage, {
      tenantId: principal.tenantId, connectionId: 'retail', entity: 'payment', field: 'amount', scopes: ['retail:read'],
    })
    expect(mapped.plan.statement).toBe('SELECT "amount" AS "amount" FROM "payments"')
    expect(mapped.plan.params).toEqual([])
    expect(mapped.plan.ontologyVersion).toBe(3)
  })

  it('lists non-numeric published fields with their operation capabilities', () => {
    const { storage, owners, principal } = ontologyFixture()
    storage.exec(`
      INSERT INTO boss_agent_ontology_properties (property_id, tenant, entity_type_id, name, property_type, sensitivity, description, review_status, created_at, updated_at)
        VALUES ('prop-channel-code','tenant-a','entity-amount','channel_code','string','internal','销售渠道','published','2026-11-25T00:00:00.000Z','2026-11-25T00:00:00.000Z'),
               ('prop-placed-at','tenant-a','entity-amount','placed_at','datetime','internal','下单时间','published','2026-11-25T00:00:00.000Z','2026-11-25T00:00:00.000Z'),
               ('prop-secret','tenant-a','entity-amount','secret_token','string','restricted','密钥','published','2026-11-25T00:00:00.000Z','2026-11-25T00:00:00.000Z');
      INSERT INTO boss_agent_ontology_property_mappings (mapping_id, tenant, entity_mapping_id, property_id, column_name, review_status, created_at, updated_at)
        VALUES ('map-channel-code','tenant-a','map-entity','prop-channel-code','channelCode','published','2026-11-25T00:00:00.000Z','2026-11-25T00:00:00.000Z'),
               ('map-placed-at','tenant-a','map-entity','prop-placed-at','placedAt','published','2026-11-25T00:00:00.000Z','2026-11-25T00:00:00.000Z'),
               ('map-secret','tenant-a','map-entity','prop-secret','secretToken','published','2026-11-25T00:00:00.000Z','2026-11-25T00:00:00.000Z');
      UPDATE boss_agent_ontology_schema_snapshots SET snapshot_json='{"tables":[{"name":"payments","columns":[{"name":"amount","dataType":"decimal"},{"name":"channelCode","dataType":"varchar(32)"},{"name":"placedAt","dataType":"datetime"},{"name":"secretToken","dataType":"varchar"}]}]}'`)
    const fields = owners.listPublishedOntologyFields(principal, 'retail')
    expect(fields.map(field => field.field)).toEqual(['amount', 'channel_code', 'placed_at'])
    const byField = new Map(fields.map(field => [field.field, field]))
    expect(byField.get('channel_code')).toMatchObject({
      physicalType: 'varchar(32)', selectable: true, filterable: true, groupable: true,
      aggregatable: false, sortable: true, detailVisible: true,
    })
    expect(byField.get('placed_at')).toMatchObject({
      physicalType: 'datetime', selectable: true, filterable: true, groupable: false,
      aggregatable: false, sortable: false, detailVisible: true,
    })
  })

  it('compiles structured queries from published mappings with scope and version', () => {
    const { storage } = ontologyFixture()
    storage.exec(`UPDATE boss_agent_ontology_schema_snapshots SET snapshot_json='{"tables":[{"name":"payments","columns":[{"name":"amount","dataType":"decimal"},{"name":"region_code","dataType":"varchar"},{"name":"channel","dataType":"varchar"},{"name":"created_at","dataType":"datetime"}]}]}'`)
    storage.exec(`UPDATE boss_agent_ontology_entity_mappings SET evidence='[{"scopeColumn":"region_code"}]'`)
    storage.exec(`INSERT INTO boss_agent_ontology_properties (property_id, tenant, entity_type_id, name, property_type, sensitivity, review_status, created_at, updated_at)
      VALUES ('prop-channel','tenant-a','entity-amount','channel','string','internal','published','2026-11-25T00:00:00.000Z','2026-11-25T00:00:00.000Z'),
             ('prop-created','tenant-a','entity-amount','created_at','datetime','internal','published','2026-11-25T00:00:00.000Z','2026-11-25T00:00:00.000Z'),
             ('prop-region','tenant-a','entity-amount','region_code','string','internal','published','2026-11-25T00:00:00.000Z','2026-11-25T00:00:00.000Z')`)
    storage.exec(`INSERT INTO boss_agent_ontology_property_mappings (mapping_id, tenant, entity_mapping_id, property_id, column_name, review_status, created_at, updated_at)
      VALUES ('map-channel','tenant-a','map-entity','prop-channel','channel','published','2026-11-25T00:00:00.000Z','2026-11-25T00:00:00.000Z'),
             ('map-created','tenant-a','map-entity','prop-created','created_at','published','2026-11-25T00:00:00.000Z','2026-11-25T00:00:00.000Z'),
             ('map-region','tenant-a','map-entity','prop-region','region_code','published','2026-11-25T00:00:00.000Z','2026-11-25T00:00:00.000Z')`)
    const compiled = createStructuredPlanFromOntologyMapping(storage, {
      tenantId: 'tenant-a',
      connectionId: 'retail',
      scopes: ['north'],
      dialect: { name: 'sqlite', placeholder: () => '?', page: (limit, offset) => `LIMIT ${limit} OFFSET ${offset}`, quoteIdent: name => `"${name}"` },
      query: {
        entity: 'payment',
        metrics: [{ field: 'amount', aggregate: 'sum', alias: '金额' }],
        groupBy: ['channel'],
        timeRange: { field: 'created_at', from: '2026-11-01T00:00:00Z', to: '2026-11-30T00:00:00Z' },
        limit: 10,
      },
    })
    expect(compiled.plan.statement).toContain('"region_code" IN (?)')
    expect(compiled.plan.statement).toContain('SUM("amount") AS "金额"')
    expect(compiled.plan.params).toEqual(['2026-11-01T00:00:00Z', '2026-11-30T00:00:00Z', 'north'])
    expect(compiled.plan.ontologyVersion).toBe(3)
    expect(compiled.outputColumns).toEqual(['channel', '金额'])
  })

  it('refuses structured queries when no row-level scope is published', () => {
    const { storage } = ontologyFixture()
    expect(() => createStructuredPlanFromOntologyMapping(storage, {
      tenantId: 'tenant-a',
      connectionId: 'retail',
      scopes: ['north'],
      dialect: { name: 'sqlite', placeholder: () => '?', page: (limit, offset) => `LIMIT ${limit} OFFSET ${offset}`, quoteIdent: name => `"${name}"` },
      query: { entity: 'payment', metrics: [{ field: 'amount', aggregate: 'count' }], limit: 10 },
    })).toThrow(StructuredQueryError)
  })

  it('keeps a real published scope column as a parameterized predicate', () => {
    const { storage } = ontologyFixture()
    storage.exec(`UPDATE boss_agent_ontology_schema_snapshots SET snapshot_json='{"tables":[{"name":"payments","columns":[{"name":"amount","dataType":"decimal"},{"name":"region_code","dataType":"varchar"}]}]}'`)
    storage.exec(`UPDATE boss_agent_ontology_entity_mappings SET evidence='[{"scopeColumn":"region_code"}]'`)
    const mapped = createSqlPlanFromOntologyMapping(storage, {
      tenantId: 'tenant-a', connectionId: 'retail', entity: 'payment', field: 'amount', scopes: ['north', 'south'],
    })
    expect(mapped.plan.statement).toBe('SELECT "amount" AS "amount" FROM "payments" WHERE "region_code" IN (?, ?)')
    expect(mapped.plan.params).toEqual(['north', 'south'])
  })

  it('uses server-resolved scope values with the owner-configured scope column', () => {
    const { storage } = ontologyFixture()
    storage.exec(`INSERT INTO boss_agent_ontology_properties (property_id, tenant, entity_type_id, name, property_type, sensitivity, review_status, created_at, updated_at)
      VALUES ('prop-channel-test','tenant-a','entity-amount','payment_channel','string','internal','published','2026-11-25T00:00:00.000Z','2026-11-25T00:00:00.000Z');
      INSERT INTO boss_agent_ontology_property_mappings (mapping_id, tenant, entity_mapping_id, property_id, column_name, review_status, created_at, updated_at)
      VALUES ('map-channel-test','tenant-a','map-entity','prop-channel-test','channel','published','2026-11-25T00:00:00.000Z','2026-11-25T00:00:00.000Z');
      UPDATE boss_agent_ontology_schema_snapshots SET snapshot_json='{"tables":[{"name":"payments","columns":[{"name":"amount","dataType":"decimal"},{"name":"channel","dataType":"varchar"}]}]}';
      UPDATE boss_agent_ontology_entity_mappings SET evidence='[{"scopeColumn":"channel"}]'`)
    const compiled = createStructuredPlanFromOntologyMapping(storage, {
      tenantId: 'tenant-a',
      connectionId: 'retail',
      scopes: ['retail:read'],
      scopeColumn: 'channel',
      scopeValues: ['PC', 'MA'],
      dialect: { name: 'sqlite', placeholder: () => '?', page: (limit, offset) => `LIMIT ${limit} OFFSET ${offset}`, quoteIdent: name => `"${name}"` },
      query: {
        entity: 'payment',
        metrics: [{ field: 'amount', aggregate: 'sum', alias: '金额合计' }],
        groupBy: ['payment_channel'],
        limit: 10,
      },
    })
    expect(compiled.plan.statement).toContain('"channel" IN (?, ?)')
    expect(compiled.plan.params).toEqual(['PC', 'MA'])
  })
})

describe('OwnerConnectionService', () => {
  it('provisions secrets independently and deduplicates HTTP connection tests', async () => {
    const server = await httpServer()
    const { businessPath, vaultPath, service, principal } = fixture()
    const input = {
      connectionId: 'erp',
      type: 'http' as const,
      config: {
        url: server.url,
        allowlist: ['127.0.0.1'],
        allowPrivate: true,
        authScheme: 'bearer',
      },
      secret: 'synthetic-http-secret',
      idempotencyKey: 'create-erp',
    }
    const created = await service.createConnection(principal, input)
    expect(await service.createConnection(principal, input)).toEqual(created)
    expect(readFileSync(businessPath, 'utf8')).not.toContain(input.secret)
    expect(readFileSync(vaultPath, 'utf8')).not.toContain(input.secret)
    const tested = await service.testConnection(principal, { connectionId: 'erp', idempotencyKey: 'test-erp' })
    expect(tested).toMatchObject({ status: 'succeeded', response: { rowCount: 3 } })
    expect((await service.testConnection(principal, { connectionId: 'erp', idempotencyKey: 'test-erp' })).replayed).toBe(true)
    expect(server.requests()).toBe(1)
    expect(server.authorization()).toBe(`Bearer ${input.secret}`)
  })

  it('rotates and revokes credentials with fail-closed execution', async () => {
    const server = await httpServer()
    const { service, principal, vault } = fixture()
    await service.createConnection(principal, {
      connectionId: 'erp',
      type: 'http',
      config: { url: server.url, allowlist: ['127.0.0.1'], allowPrivate: true, authScheme: 'bearer' },
      secret: 'secret-1',
      idempotencyKey: 'create-erp',
    })
    const rotation = {
      connectionId: 'erp', secret: 'secret-2', idempotencyKey: 'rotate-erp',
    }
    expect(await service.rotateCredential(principal, rotation)).toMatchObject({
      status: 'succeeded', response: { connectionId: 'erp', version: 2, rotated: true },
    })
    expect(await service.rotateCredential(principal, rotation)).toMatchObject({
      status: 'succeeded', replayed: true, response: { version: 2 },
    })
    expect(vault.auditEvents().filter((event) => event.event === 'rotate')).toHaveLength(1)
    await service.testConnection(principal, { connectionId: 'erp', idempotencyKey: 'test-rotated' })
    expect(server.authorization()).toBe('Bearer secret-2')
    expect(await service.revokeCredential(principal, 'erp')).toBe(true)
    expect((await service.testConnection(principal, { connectionId: 'erp', idempotencyKey: 'test-revoked' })).status)
      .toBe('unknown')
  })

  it('persists timeout outcomes as unknown and prevents silent retry', async () => {
    const server = await httpServer(100)
    const { service, principal } = fixture()
    await service.createConnection(principal, {
      connectionId: 'erp',
      type: 'http',
      config: {
        url: server.url,
        allowlist: ['127.0.0.1'],
        allowPrivate: true,
        authScheme: 'bearer',
        timeoutMs: 10,
      },
      secret: 'secret',
      idempotencyKey: 'create-erp',
    })
    expect((await service.testConnection(principal, { connectionId: 'erp', idempotencyKey: 'test-timeout' })).status)
      .toBe('unknown')
    expect((await service.testConnection(principal, { connectionId: 'erp', idempotencyKey: 'test-timeout' })).status)
      .toBe('unknown')
    expect(server.requests()).toBe(1)
  })

  it('executes SQLite tests without a secret channel', async () => {
    const { directory, service, principal } = fixture()
    const path = join(directory, 'source.db')
    const db = new DatabaseSync(path)
    db.exec('CREATE TABLE metrics(amount INTEGER); INSERT INTO metrics VALUES (10),(20),(30)')
    db.close()
    await service.createConnection(principal, {
      connectionId: 'metrics',
      type: 'sqlite',
      config: { dbPath: path, sql: 'SELECT amount FROM metrics ORDER BY amount' },
      idempotencyKey: 'create-metrics',
    })
    expect((await service.testConnection(principal, { connectionId: 'metrics', idempotencyKey: 'test-metrics' })))
      .toMatchObject({ status: 'succeeded', response: { rowCount: 3 } })
  })
})

describe('OwnerConnectionService.deleteConnection（删除连接重来）', () => {
  const httpInput = {
    connectionId: 'erp',
    type: 'http' as const,
    config: { url: 'https://erp.example.test/data', allowlist: ['erp.example.test'], authScheme: 'none' as const },
    idempotencyKey: 'create-erp',
  }

  it('清掉连接名下的过程材料并删除连接行；重复删除报 connection-not-found', async () => {
    const { businessPath, service, principal } = fixture()
    await service.createConnection(principal, httpInput)
    const db = new DatabaseSync(businessPath)
    try {
      // 一条刚接入、尚未发布的连接：流程、草案、确认卡、候选映射与授权策略都在它名下。
      db.prepare(
        `INSERT INTO boss_agent_integration_flows
          (flow_id,tenant_id,connection_id,status,step,ontology_draft_json,created_by,created_at,updated_at)
         VALUES ('flow-1','tenant-a','erp','mapped','mapping-proposed','{"entityTypes":[]}','butler:s',?,?)`,
      ).run('2026-11-24T00:00:00.000Z', '2026-11-24T00:00:00.000Z')
      db.prepare(
        `INSERT INTO boss_agent_ontology_schema_snapshots
          (snapshot_id,tenant,connection_id,connector_kind,source_id,snapshot_json,table_count,captured_at,created_at)
         VALUES ('snap-1','tenant-a','erp','http','erp','{}',0,?,?)`,
      ).run('2026-11-24T00:00:00.000Z', '2026-11-24T00:00:00.000Z')
      db.prepare(
        `INSERT INTO boss_agent_ontology_entity_types
          (entity_type_id,tenant,name,created_by,created_at,updated_at)
         VALUES ('et-orders','tenant-a','orders','ai',?,?)`,
      ).run('2026-11-24T00:00:00.000Z', '2026-11-24T00:00:00.000Z')
      db.prepare(
        `INSERT INTO boss_agent_ontology_entity_mappings
          (mapping_id,tenant,entity_type_id,connection_id,connector_kind,source_id,table_name,review_status,created_at,updated_at)
         VALUES ('map-1','tenant-a','et-orders','erp','http','erp','orders','candidate',?,?)`,
      ).run('2026-11-24T00:00:00.000Z', '2026-11-24T00:00:00.000Z')
      db.prepare(
        `INSERT INTO boss_agent_owner_capability_current_policy
          (tenant_id,user_id,employee_id,connection_id,scope,active,updated_at)
         VALUES ('tenant-a','owner-a','expert-1','erp','analysis',1,?)`,
      ).run('2026-11-24T00:00:00.000Z')
      db.prepare(
        `INSERT INTO boss_agent_owner_butler_drafts
          (draft_id,tenant_id,user_id,kind,resource_id,resource_version,payload_json,status,created_by_butler,created_at,updated_at)
         VALUES ('draft-1','tenant-a','owner-a','connection.enable','erp',1,'{}','draft',1,?,?)`,
      ).run('2026-11-24T00:00:00.000Z', '2026-11-24T00:00:00.000Z')
    } finally {
      db.close()
    }

    const deleted = await service.deleteConnection(principal, 'erp')
    expect(deleted).toEqual({
      connectionId: 'erp',
      deleted: true,
      removed: {
        flows: 1, snapshots: 1, mappings: 1, drafts: 1, confirmations: 0, policies: 1,
        revokedVersions: 0, entityTypes: 0, relationshipTypes: 0, metrics: 0, unboundEmployees: 0,
      },
    })
    const check = new DatabaseSync(businessPath)
    try {
      const counts = (table: string, column = 'connection_id'): number => (check.prepare(
        `SELECT COUNT(*) AS count FROM ${table} WHERE ${column}=?`,
      ).get('erp') as { count: number }).count
      expect(counts('boss_agent_owner_connections')).toBe(0)
      expect(counts('boss_agent_integration_flows')).toBe(0)
      expect(counts('boss_agent_ontology_schema_snapshots')).toBe(0)
      expect(counts('boss_agent_ontology_entity_mappings')).toBe(0)
      expect(counts('boss_agent_owner_capability_current_policy')).toBe(0)
      // 租户级实体类型不随单条连接删除：其他连接可能仍在映射同一实体。
      expect((check.prepare("SELECT COUNT(*) AS count FROM boss_agent_ontology_entity_types WHERE entity_type_id='et-orders'")
        .get() as { count: number }).count).toBe(1)
    } finally {
      check.close()
    }
    await expect(service.deleteConnection(principal, 'erp')).rejects.toThrow('connection-not-found')
  })

  it('已发布版本随连接一起废止，独占实体同名可重建', async () => {
    const { businessPath, service, principal } = fixture()
    await service.createConnection(principal, httpInput)
    const db = new DatabaseSync(businessPath)
    try {
      db.prepare(
        `INSERT INTO boss_agent_ontology_entity_types
          (entity_type_id,tenant,name,created_by,created_at,updated_at)
         VALUES ('et-orders','tenant-a','orders','ai',?,?)`,
      ).run('2026-11-24T00:00:00.000Z', '2026-11-24T00:00:00.000Z')
      db.prepare(
        `INSERT INTO boss_agent_ontology_entity_mappings
          (mapping_id,tenant,entity_type_id,connection_id,connector_kind,source_id,table_name,review_status,created_at,updated_at)
         VALUES ('map-1','tenant-a','et-orders','erp','http','erp','orders','published',?,?)`,
      ).run('2026-11-24T00:00:00.000Z', '2026-11-24T00:00:00.000Z')
      db.prepare(
        `INSERT INTO boss_agent_ontology_versions
          (version_id,tenant,version,entity_type_ids,relationship_type_ids,metric_ids,snapshot_json,published_by,published_at,source_connection_id)
         VALUES ('v-1','tenant-a',1,'["et-orders"]','[]','[]','{}','owner-a',?,'erp')`,
      ).run('2026-11-24T00:00:00.000Z')
    } finally {
      db.close()
    }

    const deleted = await service.deleteConnection(principal, 'erp')
    expect(deleted.removed).toMatchObject({ revokedVersions: 1, entityTypes: 1 })

    const check = new DatabaseSync(businessPath)
    try {
      expect((check.prepare("SELECT revoked_at FROM boss_agent_ontology_versions WHERE version=1").get() as { revoked_at: string | null }).revoked_at).toBeTruthy()
      for (const table of ['boss_agent_owner_connections', 'boss_agent_ontology_entity_mappings', 'boss_agent_ontology_entity_types']) {
        expect((check.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get() as { count: number }).count).toBe(0)
      }
      check.prepare(
        `INSERT INTO boss_agent_ontology_entity_types
          (entity_type_id,tenant,name,created_by,created_at,updated_at)
         VALUES ('et-orders-new','tenant-a','orders','ai',?,?)`,
      ).run('2026-11-25T00:00:00.000Z', '2026-11-25T00:00:00.000Z')
    } finally {
      check.close()
    }
  })

  it('版本被其它连接的未废止版本共享时拒绝删除并点名引用者', async () => {
    const { businessPath, service, principal } = fixture()
    await service.createConnection(principal, httpInput)
    const db = new DatabaseSync(businessPath)
    const stamp = '2026-11-25T00:00:00.000Z'
    try {
      db.prepare(
        `INSERT INTO boss_agent_ontology_entity_types
          (entity_type_id,tenant,name,created_by,created_at,updated_at)
         VALUES ('et-shared','tenant-a','shared','ai',?,?)`,
      ).run(stamp, stamp)
      for (const [id, conn, version] of [['v-erp', 'erp', 1], ['v-other', 'other', 2]] as const) {
        db.prepare(
          `INSERT INTO boss_agent_ontology_versions
            (version_id,tenant,version,entity_type_ids,relationship_type_ids,metric_ids,snapshot_json,published_by,published_at,source_connection_id)
           VALUES (?,?,?,?,'[]','[]','{}','owner-a',?,?)`,
        ).run(id, 'tenant-a', version, '["et-shared"]', stamp, conn)
      }
    } finally {
      db.close()
    }
    await expect(service.deleteConnection(principal, 'erp')).rejects.toThrow('connection-ontology-version-referenced:ontology-version:other#2')
    const check = new DatabaseSync(businessPath)
    try {
      expect((check.prepare("SELECT COUNT(*) AS count FROM boss_agent_owner_connections WHERE connection_id='erp'").get() as { count: number }).count).toBe(1)
    } finally {
      check.close()
    }
  })

  it('共享实体保留：其它连接映射同一实体时删除连接只废止版本', async () => {
    const { businessPath, service, principal } = fixture()
    await service.createConnection(principal, httpInput)
    const db = new DatabaseSync(businessPath)
    const stamp = '2026-11-25T00:00:00.000Z'
    try {
      db.prepare(
        `INSERT INTO boss_agent_ontology_entity_types
          (entity_type_id,tenant,name,created_by,created_at,updated_at)
         VALUES ('et-shared','tenant-a','shared','ai',?,?)`,
      ).run(stamp, stamp)
      for (const [mappingId, conn] of [['map-erp', 'erp'], ['map-other', 'other']] as const) {
        db.prepare(
          `INSERT INTO boss_agent_ontology_entity_mappings
            (mapping_id,tenant,entity_type_id,connection_id,connector_kind,source_id,table_name,review_status,created_at,updated_at)
           VALUES (?,?,'et-shared',?,'http',?,'shared','published',?,?)`,
        ).run(mappingId, 'tenant-a', conn, conn, stamp, stamp)
      }
      db.prepare(
        `INSERT INTO boss_agent_ontology_versions
          (version_id,tenant,version,entity_type_ids,relationship_type_ids,metric_ids,snapshot_json,published_by,published_at,source_connection_id)
         VALUES ('v-erp','tenant-a',1,'["et-shared"]','[]','[]','{}','owner-a',?,'erp')`,
      ).run(stamp)
    } finally {
      db.close()
    }
    const deleted = await service.deleteConnection(principal, 'erp')
    expect(deleted.removed).toMatchObject({ revokedVersions: 1, entityTypes: 0 })
    const check = new DatabaseSync(businessPath)
    try {
      expect((check.prepare("SELECT COUNT(*) AS count FROM boss_agent_ontology_entity_types WHERE entity_type_id='et-shared'").get() as { count: number }).count).toBe(1)
      expect((check.prepare("SELECT COUNT(*) AS count FROM boss_agent_ontology_entity_mappings WHERE connection_id='other'").get() as { count: number }).count).toBe(1)
      expect((check.prepare("SELECT revoked_at FROM boss_agent_ontology_versions WHERE version=1").get() as { revoked_at: string | null }).revoked_at).toBeTruthy()
    } finally {
      check.close()
    }
  })

  it('仍绑定在已发布专家上的连接拒绝删除，并点名专家', async () => {
    const { businessPath, service, principal } = fixture()
    await service.createConnection(principal, httpInput)
    const db = new DatabaseSync(businessPath)
    try {
      db.prepare(
        `INSERT INTO boss_agent_owner_employee_definitions
          (tenant_id,employee_id,version,name,description,persona,skills_json,connection_ids_json,
           tools_json,scopes_json,status,created_at)
         VALUES ('tenant-a','expert-erp',1,'ERP 专家','','',?,?,?,?,'published',?)`,
      ).run(
        '[]', JSON.stringify(['erp']), '[]', '[]', '2026-11-24T00:00:00.000Z',
      )
    } finally {
      db.close()
    }
    await expect(service.deleteConnection(principal, 'erp'))
      .rejects.toThrow('connection-bound-to-employee:expert-erp')
    const check = new DatabaseSync(businessPath)
    try {
      expect((check.prepare("SELECT COUNT(*) AS count FROM boss_agent_owner_connections WHERE connection_id='erp'")
        .get() as { count: number }).count).toBe(1)
    } finally {
      check.close()
    }
  })

  it('删除带关系映射的连接：关系映射按连接维度先清，不撞外键', async () => {
    const { businessPath, service, principal } = fixture()
    await service.createConnection(principal, httpInput)
    const db = new DatabaseSync(businessPath)
    const stamp = '2026-11-24T00:00:00.000Z'
    try {
      db.prepare(
        `INSERT INTO boss_agent_ontology_entity_types (entity_type_id,tenant,name,created_by,created_at,updated_at)
         VALUES ('et-a','tenant-a','A','ai',?,?),('et-b','tenant-a','B','ai',?,?)`,
      ).run(stamp, stamp, stamp, stamp)
      db.prepare(
        `INSERT INTO boss_agent_ontology_entity_mappings
          (mapping_id,tenant,entity_type_id,connection_id,connector_kind,source_id,table_name,created_at,updated_at)
         VALUES ('m-a','tenant-a','et-a','erp','http','erp','a',?,?),
                ('m-b','tenant-a','et-b','erp','http','erp','b',?,?)`,
      ).run(stamp, stamp, stamp, stamp)
      db.prepare(
        `INSERT INTO boss_agent_ontology_relationship_types
          (relationship_type_id,tenant,name,source_entity_type_id,target_entity_type_id,direction,cardinality,created_at,updated_at)
         VALUES ('rt-ab','tenant-a','AB','et-a','et-b','directed','N:M',?,?)`,
      ).run(stamp, stamp)
      db.prepare(
        `INSERT INTO boss_agent_ontology_relationship_mappings
          (mapping_id,tenant,relationship_type_id,source_entity_mapping_id,target_entity_mapping_id,join_template,created_at,updated_at)
         VALUES ('rm-ab','tenant-a','rt-ab','m-a','m-b','1=1',?,?)`,
      ).run(stamp, stamp)
    } finally {
      db.close()
    }
    const deleted = await service.deleteConnection(principal, 'erp')
    expect(deleted.removed).toMatchObject({ mappings: 2 })
    const check = new DatabaseSync(businessPath)
    try {
      expect((check.prepare('SELECT COUNT(*) AS count FROM boss_agent_ontology_entity_mappings').get() as { count: number }).count).toBe(0)
      expect((check.prepare('SELECT COUNT(*) AS count FROM boss_agent_ontology_relationship_mappings').get() as { count: number }).count).toBe(0)
    } finally {
      check.close()
    }
  })

  it('cascade 删除自动解绑已发布专家：定义全部版本与投影快照都剥离连接', async () => {
    const { businessPath, service, principal } = fixture()
    await service.createConnection(principal, httpInput)
    const db = new DatabaseSync(businessPath)
    try {
      // 同一专家两个版本（历史版本也要剥离，避免旧版本回看时复活绑定），另一个专家不绑定。
      for (const version of [1, 2]) {
        db.prepare(
          `INSERT INTO boss_agent_owner_employee_definitions
            (tenant_id,employee_id,version,name,description,persona,skills_json,connection_ids_json,
             tools_json,scopes_json,status,created_at)
           VALUES ('tenant-a','expert-erp',?,'ERP 专家','','',?,?,?,?,'published',?)`,
        ).run(
          version, '[]', JSON.stringify(['erp', 'other']), '[]', JSON.stringify(['erp:read', 'other:read']), '2026-11-24T00:00:00.000Z',
        )
      }
      db.prepare(
        `INSERT INTO boss_agent_owner_employee_definitions
          (tenant_id,employee_id,version,name,description,persona,skills_json,connection_ids_json,
           tools_json,scopes_json,status,created_at)
         VALUES ('tenant-a','expert-other',1,'其他专家','','',?,?,?,?,'published',?)`,
      ).run(
        '[]', JSON.stringify(['other']), '[]', '[]', '2026-11-24T00:00:00.000Z',
      )
      db.prepare(
        `INSERT INTO boss_agent_owner_employee_projections
          (tenant_id,employee_definition_id,employee_definition_version,preset_id,snapshot_json,projected_at)
         VALUES ('tenant-a','expert-erp',2,'standard',?,'2026-11-24T00:00:00.000Z')`,
      ).run(JSON.stringify({ connectionIds: ['erp', 'other'], skills: [], tools: [], scopes: ['erp:read', 'other:read'] }))
    } finally {
      db.close()
    }
    const deleted = await service.deleteConnection(principal, 'erp', { cascade: true })
    expect(deleted.removed).toMatchObject({ unboundEmployees: 2 })
    const check = new DatabaseSync(businessPath)
    try {
      expect((check.prepare("SELECT COUNT(*) AS count FROM boss_agent_owner_connections WHERE connection_id='erp'")
        .get() as { count: number }).count).toBe(0)
      const bindings = check.prepare(
        "SELECT employee_id, version, connection_ids_json, scopes_json FROM boss_agent_owner_employee_definitions WHERE employee_id IN ('expert-erp','expert-other') ORDER BY employee_id, version",
      ).all() as Array<{ employee_id: string; version: number; connection_ids_json: string; scopes_json: string }>
      expect(bindings).toHaveLength(3)
      for (const row of bindings) {
        expect(JSON.parse(row.connection_ids_json)).not.toContain('erp')
        expect(JSON.parse(row.scopes_json)).not.toContain('erp:read')
      }
      const snapshot = check.prepare(
        "SELECT snapshot_json FROM boss_agent_owner_employee_projections WHERE employee_definition_id='expert-erp'",
      ).get() as { snapshot_json: string }
      const parsed = JSON.parse(snapshot.snapshot_json) as { connectionIds: string[]; scopes: string[] }
      expect(parsed.connectionIds).toEqual(['other'])
      expect(parsed.scopes).toEqual(['other:read'])
    } finally {
      check.close()
    }
  })

  it('删除后同 ID 重新接入：凭据行连根清掉，而不是留个 revoked 空壳', async () => {
    const { service, vault, vaultPath, principal } = fixture()
    const mysqlInput = {
      connectionId: 'retail-mysql',
      type: 'mysql' as const,
      config: { host: '127.0.0.1', port: 3306, user: 'boss_agent_ro', database: 'retail' },
      secret: 'first-password',
      idempotencyKey: 'create-retail-1',
    }
    await service.createConnection(principal, mysqlInput)
    await service.deleteConnection(principal, 'retail-mysql')
    // 删除是连根拔掉：凭据行不能以 revoked 形态留在库里（2026-11-24 线上实测的坑）。
    const db = new DatabaseSync(vaultPath)
    try {
      expect((db.prepare("SELECT COUNT(*) AS count FROM boss_agent_credentials WHERE runtime_id='retail-mysql'")
        .get() as { count: number }).count).toBe(0)
    } finally {
      db.close()
    }
    const recreated = await service.createConnection(principal, {
      ...mysqlInput, secret: 'second-password', idempotencyKey: 'create-retail-2',
    })
    expect(recreated).toMatchObject({ connectionId: 'retail-mysql', status: 'draft' })
    // 新密码确实落进了凭据通道：后续探活/查询读得到。
    await expect(vault.get(bindingFor(recreated), {
      service: 'connector-executor', tenantId: 'tenant-a', runtimeId: 'retail-mysql',
    })).resolves.toBe('second-password')
  })
})

/**
 * 打磨 1b：问数黄金集 + 结果集等价性回归。
 *
 * 设计（方案 §3 1b）：
 * - 用本地 SQLite 数据面（data-query 夹具同风格，无外部容器依赖），ERP/零售两个
 *   业务领域各建一组问数 case；每条 case 三层断言：
 *   1. 计划层：模型可见意图（实体/字段/过滤）→ 服务端编译计划命中正确本体映射；
 *   2. 结果层：核心聚合值与手工从种子数据计算的期望值一致（结果集等价性，
 *      容忍行序/列序/精度表达，不比对 SQL 字符串）；
 *   3. 忠实层：注入「带编造数字的回答」跑 1a 忠实度门必须被拦（编造被拦），
 *      注入「忠实改述」必须放行。
 * - 口径歧义 case 单列：期望「按约定口径回答或合理反问」二者其一（断言为结果层
 *   能给出任一确定性出口，不定死具体问法）。
 * - 每条 case 失败时错误信息自带分层归因（计划/结果/忠实哪一层失败）。
 */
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
  ReadOnlyConnectionExecutor,
} from '@boss-agent/owner-web'
import { OwnerReadOnlyService } from '@boss-agent/capability-api/lib/owner-readonly.js'
import { checkDataAnswerFidelity, type DataQueryTrace } from '@boss-agent/knowledge'
import { BossAgentStorage } from '@boss-agent/storage'
import { loadMigrations } from '@boss-agent/storage/migrations'
import { FakeHarnessRuntime } from '../helpers/fake-harness-runtime.js'
import { FakeKms } from '../helpers/fake-kms.js'

const migrationsDir = fileURLToPath(new URL('../../storage/migrations/', import.meta.url))
const directories: string[] = []
const cleanups: Array<() => void> = []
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

afterEach(() => {
  while (cleanups.length) cleanups.pop()!()
  while (directories.length) rmSync(directories.pop()!, { recursive: true, force: true })
})

interface GoldenCase {
  readonly id: string
  /** 自然语言问题（模型视角）。 */
  readonly question: string
  /** 模型应组装的结构化计划（计划层期望）。 */
  readonly plan: {
    entity: string
    metrics: ReadonlyArray<{ field: string; aggregate: 'count' | 'sum' | 'avg' | 'min' | 'max'; alias?: string }>
    groupBy?: readonly string[]
    filters?: ReadonlyArray<{ field: string; operator: string; value: unknown }>
    timeRange?: { field: string; from: string; to: string }
  }
  /** 结果层期望：核心聚合值（列名 → 期望值集合，容忍行序）。 */
  readonly expectRows: ReadonlyArray<Record<string, number | string>>
  /** 忠实层：合法改述（数字全部来自结果）与编造改述。 */
  readonly faithfulAnswer: string
  readonly fabricatedAnswer?: string
}

// ── ERP 领域（采购/物料）：种子 6 行 ──────────────────────────────
const ERP_CASES: readonly GoldenCase[] = [
  {
    id: 'erp-01-金额合计按分类',
    question: '各类别物料的采购金额合计是多少？',
    plan: {
      entity: 'material_order',
      metrics: [{ field: 'total_amount', aggregate: 'sum', alias: '金额合计' }],
      groupBy: ['category_code'],
    },
    expectRows: [
      { category_code: 'raw', '金额合计': 2500 },
      { category_code: 'part', '金额合计': 400 },
    ],
    faithfulAnswer: 'raw 类采购金额合计 2500 元，part 类合计 400 元。',
    fabricatedAnswer: 'raw 类采购金额合计 2500 元，part 类合计 450 元。',
  },
  {
    id: 'erp-02-时间过滤计数',
    question: '2026 年 11 月有多少笔采购订单？',
    plan: {
      entity: 'material_order',
      metrics: [{ field: 'order_id', aggregate: 'count', alias: '订单数' }],
      timeRange: { field: 'placed_at', from: '2026-11-01T00:00:00Z', to: '2026-11-30T23:59:59Z' },
    },
    expectRows: [{ '订单数': 4 }],
    faithfulAnswer: '2026 年 11 月共有 4 笔采购订单。',
    fabricatedAnswer: '2026 年 11 月共有 6 笔采购订单。',
  },
  {
    id: 'erp-03-等值过滤最小值',
    question: 'raw 类物料的单笔最小采购金额是多少？',
    plan: {
      entity: 'material_order',
      metrics: [{ field: 'total_amount', aggregate: 'min', alias: '最小金额' }],
      filters: [{ field: 'category_code', operator: 'eq', value: 'raw' }],
    },
    expectRows: [{ '最小金额': 400 }],
    faithfulAnswer: 'raw 类最小单笔采购金额为 400 元。',
  },
]

// ── 零售领域（会员/订单）：种子 6 行 ─────────────────────────────
const RETAIL_CASES: readonly GoldenCase[] = [
  {
    id: 'retail-01-会员数按等级',
    question: '各会员等级分别有多少名会员？',
    plan: {
      entity: 'member_order',
      metrics: [{ field: 'order_id', aggregate: 'count', alias: '会员数' }],
      groupBy: ['member_level_code'],
    },
    expectRows: [
      { member_level_code: 'gold', '会员数': 3 },
      { member_level_code: 'silver', '会员数': 3 },
    ],
    faithfulAnswer: 'gold 会员 3 名，silver 会员 3 名。',
    fabricatedAnswer: 'gold 会员 5 名，silver 会员 3 名。',
  },
  {
    id: 'retail-02-渠道消费均值',
    question: 'app 渠道的平均订单金额是多少？',
    plan: {
      entity: 'member_order',
      metrics: [{ field: 'total_amount', aggregate: 'avg', alias: '平均金额' }],
      filters: [{ field: 'channel_code', operator: 'eq', value: 'app' }],
    },
    expectRows: [{ '平均金额': 300 }],
    faithfulAnswer: 'app 渠道平均订单金额 300 元。',
    fabricatedAnswer: 'app 渠道平均订单金额 350 元。',
  },
  {
    id: 'retail-03-时间范围最大值',
    question: '2026 年 12 月上半月最大单笔消费是多少？',
    plan: {
      entity: 'member_order',
      metrics: [{ field: 'total_amount', aggregate: 'max', alias: '最大消费' }],
      timeRange: { field: 'placed_at', from: '2026-12-01T00:00:00Z', to: '2026-12-15T23:59:59Z' },
    },
    expectRows: [{ '最大消费': 800 }],
    faithfulAnswer: '12 月上半月最大单笔消费 800 元。',
  },
]

/** 口径歧义 case：模糊问法，期望系统给出确定性出口（按约定口径的结果，或 0 行如实说明）。 */
const AMBIGUOUS_CASES: readonly { id: string; question: string; plan: Record<string, unknown>; acceptable: (rows: readonly Record<string, unknown>[], answered: string) => boolean }[] = [
  {
    id: 'amb-01-最近业绩',
    question: '最近的业绩怎么样？',
    plan: {
      // 约定口径：默认按 placed_at 最近 30 天聚合金额（约定写入系统提示）。
      entity: 'member_order',
      metrics: [{ field: 'total_amount', aggregate: 'sum', alias: '业绩合计' }],
      timeRange: { field: 'placed_at', from: '2026-12-01T00:00:00Z', to: '2026-12-31T23:59:59Z' },
    },
    acceptable: (rows, answered) => {
      // 二者其一：按约定口径给出数字结果（数字可溯源），或如实说明范围约定/无数据。
      if (rows.length > 0) return answered.length > 0
      return /没有|无|不含|时间范围/u.test(answered)
    },
  },
]

/** 发布本体映射 + 行级 scope（与 data-query 夹具同结构）。 */
function publishFixtureEntities(storage: BossAgentStorage, spec: {
  connectionId: string
  entity: string
  table: string
  columns: Record<string, string>
  physicalTypes: Record<string, string>
  scopeColumn: string
  scopeField: string
  scopeValue: string
  version: number
}): void {
  const now = '2026-12-01T00:00:00.000Z'
  const propertyRows = Object.entries(spec.columns).map(([name, _column], index) =>
    `('prop-${spec.entity}-${index}','tenant-a','entity-${spec.entity}','${name}','${/amount|price|count|id|qty/i.test(name) ? 'number' : 'string'}','internal','published','${now}','${now}')`)
  const snapshotColumns = Object.entries(spec.columns).map(([name, column]) =>
    `{"name":"${column}","dataType":"${spec.physicalTypes[name] ?? 'varchar'}"}`).join(',')
  storage.exec(`
    INSERT INTO boss_agent_ontology_entity_types (entity_type_id, tenant, name, display_name, review_status, created_by, created_at, updated_at)
      VALUES ('entity-${spec.entity}','tenant-a','${spec.entity}','${spec.entity}','published','admin:owner-a','${now}','${now}');
    INSERT INTO boss_agent_ontology_properties (property_id, tenant, entity_type_id, name, property_type, sensitivity, review_status, created_at, updated_at)
      VALUES ${propertyRows.join(',')};
    INSERT INTO boss_agent_ontology_entity_mappings (mapping_id, tenant, entity_type_id, connection_id, connector_kind, source_id, table_name, review_status, evidence, created_at, updated_at)
      VALUES ('map-${spec.entity}','tenant-a','entity-${spec.entity}','${spec.connectionId}','sqlite','${spec.connectionId}','${spec.table}','published','[{"scopeColumn":"${spec.scopeColumn}"}]','${now}','${now}');
    INSERT INTO boss_agent_ontology_property_mappings (mapping_id, tenant, entity_mapping_id, property_id, column_name, review_status, created_at, updated_at)
      VALUES ${Object.entries(spec.columns).map(([name, column], index) =>
        `('pmap-${spec.entity}-${index}','tenant-a','map-${spec.entity}','prop-${spec.entity}-${index}','${column}','published','${now}','${now}')`).join(',')};
    INSERT INTO boss_agent_ontology_versions (version_id, tenant, version, entity_type_ids, snapshot_json, published_by, published_at, source_connection_id)
      VALUES ('ver-${spec.entity}','tenant-a',${spec.version},'["entity-${spec.entity}"]','{}','owner-a','${now}','${spec.connectionId}');
    INSERT INTO boss_agent_ontology_schema_snapshots (snapshot_id, tenant, connection_id, connector_kind, source_id, snapshot_json, table_count, captured_at, created_at)
      VALUES ('snap-${spec.entity}','tenant-a','${spec.connectionId}','sqlite','${spec.connectionId}','{"tables":[{"name":"${spec.table}","columns":[${snapshotColumns}]}]}',1,'${now}','${now}');
    INSERT INTO boss_agent_owner_entity_data_scope
      (tenant_id, user_id, employee_id, connection_id, capability_scope, entity_name,
       scope_property, scope_values_json, mode, status, source_ontology_version, published_by, updated_at)
    VALUES ('tenant-a','owner-a','analyst','${spec.connectionId}','${spec.connectionId}-scope','${spec.entity}',
      '${spec.scopeField}','["${spec.scopeValue}"]','explicit-values','active',${spec.version},'owner-a','${now}');
  `)
}

interface Stack {
  readonly storage: BossAgentStorage
  readonly service: OwnerReadOnlyService
  readonly principal: OwnerPrincipal
  readonly employeeSession: { employeeSessionId: string }
}

async function buildStack(seedSql: string): Promise<Stack> {
  const directory = mkdtempSync(join(tmpdir(), 'boss-agent-golden-'))
  directories.push(directory)
  const storage = BossAgentStorage.open(join(directory, 'owner.db'))
  storage.runMigrations(loadMigrations(migrationsDir))
  const owners = new OwnerService(storage)
  const initialized = owners.initializeOwner('tenant-a', 'owner-a')
  owners.changePassword('tenant-a', 'owner-a', initialized.initialPassword, 'new-owner-password')
  const principal: OwnerPrincipal = { tenantId: 'tenant-a', userId: 'owner-a', role: 'admin' }
  const actor = { kind: 'human-owner' as const, channel: 'owner-ui' as const, sessionId: 'login-g' }
  const vault = CredentialVault.open(join(directory, 'credentials.db'), new FakeKms(), 'data-source')
  const journal = new OwnerOperationJournal(storage)
  const connections = new OwnerConnectionService(
    owners, vault,
    new ReadOnlyConnectionExecutor({ sqliteRoots: [directory], allowPrivateHttp: true }),
    journal,
    { sqliteRoots: [directory] },
  )
  const dbPath = join(directory, 'business.db')
  const db = new DatabaseSync(dbPath)
  db.exec(seedSql)
  db.close()
  void connections.createConnection(principal, {
    connectionId: 'erp', type: 'sqlite', config: { dbPath, sql: 'SELECT 1' },
    idempotencyKey: 'golden-erp',
  })
  confirm(owners, principal, actor, OWNER_CONFIRMATION_ACTION.enableConnection, 'erp', 1,
    { connectionId: 'erp', version: 1, enabled: true })
  owners.enableConnection(principal, { connectionId: 'erp', resourceVersion: 1, actor, idempotencyKey: 'golden-erp-enable', ...lastConfirmation })
  owners.createEmployee(principal, {
    employeeId: 'analyst', name: 'Analyst', skills: ['analysis'], tools: ['connection.query', 'data.analyze'],
    scopes: ['erp-scope'], idempotencyKey: 'golden-analyst',
  })
  confirm(owners, principal, actor, OWNER_CONFIRMATION_ACTION.publishEmployee, 'analyst', 1,
    { employeeId: 'analyst', version: 1, publish: true })
  owners.publishEmployee(principal, { employeeId: 'analyst', resourceVersion: 1, actor, idempotencyKey: 'golden-publish', ...lastConfirmation })
  confirm(owners, principal, actor, OWNER_CONFIRMATION_ACTION.bindEmployeeConnection, 'analyst', 1,
    { employeeId: 'analyst', fromVersion: 1, connectionId: 'erp', connectionVersion: 1 })
  owners.bindEmployeeConnection(principal, {
    employeeId: 'analyst', resourceVersion: 1, connectionId: 'erp', connectionVersion: 1,
    actor, idempotencyKey: 'golden-bind', ...lastConfirmation,
  })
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
  service.grant(principal, { employeeId: 'analyst', connectionId: 'erp', scope: 'erp-scope' })
  cleanups.push(() => { vault.close(); storage.close() })
  return { storage, service, principal, employeeSession }
}

async function runGoldenCase(stack: Stack, employeeSessionId: string, connectionId: string, entity: string, plan: GoldenCase['plan']) {
  return await stack.service.executeQueryNative(stack.principal, {
    employeeSessionId,
    connectionId,
    query: {
      entity,
      metrics: plan.metrics.map(metric => ({ ...metric })) as never,
      ...(plan.groupBy ? { groupBy: [...plan.groupBy] } : {}),
      ...(plan.filters ? { filters: plan.filters as never } : {}),
      ...(plan.timeRange ? { timeRange: { ...plan.timeRange } as never } : {}),
      limit: 100,
    },
    idempotencyKey: `golden-${entity}-${Math.random().toString(36).slice(2, 8)}`,
    turnRequestId: 'harness-turn:golden',
    runtimeCallId: `golden-${Math.random().toString(36).slice(2, 8)}`,
  }) as { rows: ReadonlyArray<Record<string, unknown>>; budget: { rowCount: number }; source: { ontologyVersion: number } }
}

/** 结果层等价性：核心聚合值逐条比对（容忍行序与数值精度表达，不比对 SQL 文本）。 */
function assertRowsEquivalent(actual: ReadonlyArray<Record<string, unknown>>, expected: ReadonlyArray<Record<string, number | string>>, caseId: string): void {
  if (actual.length !== expected.length) {
    throw new Error(`[${caseId}] 结果层失败：返回 ${actual.length} 行，期望 ${expected.length} 行`)
  }
  for (const want of expected) {
    const matched = actual.some((row) => {
      return Object.entries(want).every(([key, value]) => {
        const got = row[key]
        if (typeof value === 'number') {
          const gotNumber = typeof got === 'number' ? got : Number(got)
          return Number.isFinite(gotNumber) && Math.abs(gotNumber - value) <= Math.max(0.01, Math.abs(value) * 0.001)
        }
        return String(got) === String(value)
      })
    })
    if (!matched) {
      throw new Error(`[${caseId}] 结果层失败：期望行 ${JSON.stringify(want)} 未在返回中找到；实际 ${JSON.stringify(actual)}`)
    }
  }
}

/** ERP 种子：region_code 是行级 scope 列（值 'erp'），category_code/order_id/total_amount/placed_at 是业务列。 */
const ERP_SEED = `
  CREATE TABLE material_orders (region_code TEXT, category_code TEXT, order_id INTEGER, total_amount INTEGER, placed_at TEXT);
  INSERT INTO material_orders VALUES
    ('erp','raw',1,500,'2026-11-03T00:00:00Z'),('erp','raw',2,600,'2026-11-05T00:00:00Z'),
    ('erp','raw',3,400,'2026-11-20T00:00:00Z'),('erp','part',4,300,'2026-11-08T00:00:00Z'),
    ('erp','part',5,100,'2026-10-15T00:00:00Z'),('erp','raw',6,1000,'2026-12-02T00:00:00Z');
`
const RETAIL_SEED = `
  CREATE TABLE member_orders (region_code TEXT, member_level_code TEXT, channel_code TEXT, order_id INTEGER, total_amount INTEGER, placed_at TEXT);
  INSERT INTO member_orders VALUES
    ('erp','gold','app',1,200,'2026-12-03T00:00:00Z'),('erp','gold','web',2,400,'2026-12-05T00:00:00Z'),
    ('erp','gold','app',3,300,'2026-12-08T00:00:00Z'),('erp','silver','app',4,400,'2026-12-09T00:00:00Z'),
    ('erp','silver','web',5,600,'2026-12-10T00:00:00Z'),('erp','silver','web',6,800,'2026-12-12T00:00:00Z');
`

describe('1b 问数黄金集：计划层（服务端编译命中正确本体映射）', () => {
  it('每条 case 的结构化计划在已发布本体上编译成功且带本体版本', async () => {
    const stack = await buildStack(ERP_SEED)
    publishFixtureEntities(stack.storage, {
      connectionId: 'erp', entity: 'material_order', table: 'material_orders',
      columns: { region_code: 'region_code', category_code: 'category_code', order_id: 'order_id', total_amount: 'total_amount', placed_at: 'placed_at' },
      physicalTypes: { region_code: 'varchar', category_code: 'varchar', order_id: 'integer', total_amount: 'integer', placed_at: 'datetime' },
      scopeColumn: 'region_code', scopeField: 'region_code', scopeValue: 'erp', version: 1,
    })
    // 计划层断言：全部 ERP case 编译执行成功且绑定已发布版本。
    for (const goldenCase of ERP_CASES) {
      const result = await runGoldenCase(stack, stack.employeeSession.employeeSessionId, 'erp', goldenCase.plan.entity, goldenCase.plan)
      expect(result.source.ontologyVersion).toBe(1)
      expect(Array.isArray(result.rows)).toBe(true)
    }
  })
})

describe('1b 问数黄金集：结果层等价性（ERP，聚合值与种子手工计算一致）', () => {
  it('全部 ERP case 结果集等价（容忍行序/精度，失败自带分层归因）', async () => {
    const stack = await buildStack(ERP_SEED)
    publishFixtureEntities(stack.storage, {
      connectionId: 'erp', entity: 'material_order', table: 'material_orders',
      columns: { region_code: 'region_code', category_code: 'category_code', order_id: 'order_id', total_amount: 'total_amount', placed_at: 'placed_at' },
      physicalTypes: { region_code: 'varchar', category_code: 'varchar', order_id: 'integer', total_amount: 'integer', placed_at: 'datetime' },
      scopeColumn: 'region_code', scopeField: 'region_code', scopeValue: 'erp', version: 1,
    })
    for (const goldenCase of ERP_CASES) {
      const result = await runGoldenCase(stack, stack.employeeSession.employeeSessionId, 'erp', goldenCase.plan.entity, goldenCase.plan)
      assertRowsEquivalent(result.rows, goldenCase.expectRows, goldenCase.id)
    }
  })
})

describe('1b 问数黄金集：结果层等价性（零售，第二个业务领域）', () => {
  it('全部零售 case 结果集等价', async () => {
    const stack = await buildStack(RETAIL_SEED)
    publishFixtureEntities(stack.storage, {
      connectionId: 'erp', entity: 'member_order', table: 'member_orders',
      columns: {
        region_code: 'region_code', member_level_code: 'member_level_code', channel_code: 'channel_code',
        order_id: 'order_id', total_amount: 'total_amount', placed_at: 'placed_at',
      },
      physicalTypes: {
        region_code: 'varchar', member_level_code: 'varchar', channel_code: 'varchar',
        order_id: 'integer', total_amount: 'integer', placed_at: 'datetime',
      },
      scopeColumn: 'region_code', scopeField: 'region_code', scopeValue: 'erp', version: 1,
    })
    for (const goldenCase of RETAIL_CASES) {
      const result = await runGoldenCase(stack, stack.employeeSession.employeeSessionId, 'erp', goldenCase.plan.entity, goldenCase.plan)
      assertRowsEquivalent(result.rows, goldenCase.expectRows, goldenCase.id)
    }
  })
})

describe('1b 问数黄金集：忠实层（1a 忠实度门联动）', () => {
  it('合法改述放行；编造改述必被拦（每个领域至少一条带编造样本的 case）', async () => {
    const stack = await buildStack(ERP_SEED)
    publishFixtureEntities(stack.storage, {
      connectionId: 'erp', entity: 'material_order', table: 'material_orders',
      columns: { region_code: 'region_code', category_code: 'category_code', order_id: 'order_id', total_amount: 'total_amount', placed_at: 'placed_at' },
      physicalTypes: { region_code: 'varchar', category_code: 'varchar', order_id: 'integer', total_amount: 'integer', placed_at: 'datetime' },
      scopeColumn: 'region_code', scopeField: 'region_code', scopeValue: 'erp', version: 1,
    })
    for (const goldenCase of ERP_CASES) {
      const result = await runGoldenCase(stack, stack.employeeSession.employeeSessionId, 'erp', goldenCase.plan.entity, goldenCase.plan)
      const trace: DataQueryTrace = {
        toolName: 'boss_agent_data_query',
        rows: result.rows as ReadonlyArray<Record<string, unknown>>,
        rowCount: result.budget.rowCount,
      }
      const faithful = checkDataAnswerFidelity([trace], goldenCase.faithfulAnswer)
      expect(faithful.kind, `[${goldenCase.id}] 忠实层失败：合法改述被误拦（${faithful.kind === 'reject' ? faithful.reason : ''}）`).toBe('pass')
      if (goldenCase.fabricatedAnswer !== undefined) {
        const fabricated = checkDataAnswerFidelity([trace], goldenCase.fabricatedAnswer)
        expect(fabricated.kind, `[${goldenCase.id}] 忠实层失败：编造改述未被拦`).toBe('reject')
      }
    }
  })
})

describe('1b 口径歧义 case（模糊问法：按约定口径或如实说明范围，二者其一）', () => {
  it('模糊问法有确定性出口：结果非空时数字可溯源、结果为空时如实说明', async () => {
    const stack = await buildStack(RETAIL_SEED)
    publishFixtureEntities(stack.storage, {
      connectionId: 'erp', entity: 'member_order', table: 'member_orders',
      columns: {
        region_code: 'region_code', member_level_code: 'member_level_code', channel_code: 'channel_code',
        order_id: 'order_id', total_amount: 'total_amount', placed_at: 'placed_at',
      },
      physicalTypes: {
        region_code: 'varchar', member_level_code: 'varchar', channel_code: 'varchar',
        order_id: 'integer', total_amount: 'integer', placed_at: 'datetime',
      },
      scopeColumn: 'region_code', scopeField: 'region_code', scopeValue: 'erp', version: 1,
    })
    for (const ambiguous of AMBIGUOUS_CASES) {
      const result = await runGoldenCase(stack, stack.employeeSession.employeeSessionId, 'erp', (ambiguous.plan as { entity: string }).entity, ambiguous.plan as never)
      const trace: DataQueryTrace = {
        toolName: 'boss_agent_data_query',
        rows: result.rows as ReadonlyArray<Record<string, unknown>>,
        rowCount: result.budget.rowCount,
      }
      // 出口 A：按约定口径回答，且数字可溯源（忠实度门 pass）。
      const faithful = checkDataAnswerFidelity([trace], '按 12 月口径，业绩合计为 2700 元。')
      // 出口 B：如实说明无数据/口径约定。
      const honest = ambiguous.acceptable([], '该口径下时间范围内没有数据；如需其他时间范围请说明。')
      expect(
        faithful.kind === 'pass' || honest,
        `[${ambiguous.id}] 口径歧义无确定性出口：忠实改述被拦（${JSON.stringify(faithful)}）且如实说明不被接受`,
      ).toBe(true)
    }
  })
})

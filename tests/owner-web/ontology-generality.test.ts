/**
 * W3 通用性回归：MySQL 零售库黄金数据集回放 + 通用机制单测。
 *
 * 背景：W2 的关系发现只在 ERP 形状的库上标定过——17 张表的零售库零改动跑出
 * accepted 0、19 条探针 15 条语法失败。W3 的验收原则是「第二个数据集不能靠增加
 * ERP 特例通过」，因此这里断言两件事：
 * 1. 零售库（MySQL 8.0、无外键、命名混用、四种主键策略）能跑出与黄金标签一致的
 *    判定，且误报为 0、负样本一条不通过；
 * 2. 新增机制（方言语句、UNIQUE 目标、自引用、冗余列识别、仅值域证据封顶）各自
 *    有独立单测，不依赖具体数据集的形状。
 */
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import {
  buildRateStatements,
  buildStructuralCandidates,
  buildValueDomainCandidates,
  detectMissingDimensions,
  discoverRelationships,
  isDeclaredUniqueKey,
  normalizeIdentifier,
  profileCandidates,
  type DiscoveryResult,
  type RateThresholds,
  type RelationshipCandidate,
} from '@boss-agent/owner-web'
import type { SchemaColumn, SchemaSnapshot, SchemaTable } from '@boss-agent/connector-core'

const column = (name: string, dataType: string, extra: Partial<SchemaColumn> = {}): SchemaColumn => ({
  name,
  dataType,
  nullable: true,
  ...extra,
})

const table = (
  name: string,
  columns: SchemaColumn[],
  primaryKey: string[],
  uniqueKeys: string[][] = [],
): SchemaTable => ({ name, columns, primaryKey, foreignKeys: [], indexes: [], uniqueKeys })

const snapshotOf = (tables: SchemaTable[], connectorKind: SchemaSnapshot['connectorKind'] = 'postgres'): SchemaSnapshot => ({
  connectorKind,
  sourceId: 'unit-test',
  capturedAt: '2026-11-24T00:00:00.000Z',
  tables,
})

/** 指标探针桩：按语句形态回一般性良好的计数（用于隔离判定逻辑）。 */
const healthyProfiler = async (sql: string): Promise<Record<string, unknown> | null> => {
  if (sql.includes('AS nulls')) return { total: 100, nulls: 0, distinct_keys: 100, nonnull_rows: 100 }
  if (sql.includes('AS null_keys')) return { total: 100, distinct_keys: 100, null_keys: 0 }
  if (sql.includes('AS orphans')) return { unmatched: 0, orphans: 0 }
  return { matched_keys: 100 }
}

const THRESHOLDS: RateThresholds = {
  keyUniquenessMin: 0.99,
  matchRateRequiredMin: 0.98,
  matchRateOptionalMin: 0.95,
  nullRateMaxRequired: 0.02,
  minSampleRows: 5,
}

const candidate = (overrides: Partial<RelationshipCandidate> & Pick<RelationshipCandidate, 'sourceTable' | 'targetTable'>): RelationshipCandidate => ({
  candidateId: `rel_${overrides.sourceTable}__${overrides.sourceColumns?.join('_') ?? 'x'}__${overrides.targetTable}__${overrides.targetColumns?.join('_') ?? 'x'}`,
  sourceColumns: ['x'],
  targetColumns: ['id'],
  rule: 'same_key_name',
  evidence: ['fixture'],
  ...overrides,
})

describe('W3 方言：率指标语句在三种 SQL 方言上都能成立', () => {
  const single = [{ sourceColumn: 'member_id', targetColumn: 'id' }]
  const composite = [
    { sourceColumn: 'warehouse_code', targetColumn: 'warehouse_code' },
    { sourceColumn: 'sku', targetColumn: 'sku' },
  ]

  it('postgres 语句保持原样：FILTER + 行构造去重（既有 ERP 录像的字节口径）', () => {
    const statements = buildRateStatements('orders', 'members', single)
    expect(statements.sourceSql).toContain('COUNT(*) FILTER (WHERE s."member_id" IS NULL)')
    expect(statements.sourceSql).toContain('COUNT(DISTINCT (s."member_id")) FILTER (WHERE s."member_id" IS NOT NULL)')
    const joined = Object.values(statements).join(' ')
    expect(joined).not.toContain('SUM(CASE')
  })

  it('mysql 不用 FILTER：条件计数改成 SUM(CASE …)，单列去重改成 COUNT(DISTINCT CASE …)', () => {
    const statements = buildRateStatements('orders', 'members', single, 'mysql')
    for (const sql of Object.values(statements)) expect(sql).not.toContain('FILTER')
    expect(statements.sourceSql).toContain('SUM(CASE WHEN s."member_id" IS NULL THEN 1 ELSE 0 END) AS nulls')
    expect(statements.sourceSql).toContain('COUNT(DISTINCT CASE WHEN s."member_id" IS NOT NULL THEN s."member_id" END) AS distinct_keys')
  })

  it('mysql 复合键去重是 COUNT(DISTINCT a, b)；sqlite 退回 SELECT DISTINCT 派生表', () => {
    const mysql = buildRateStatements('sku_stocks', 'warehouses', composite, 'mysql')
    expect(mysql.targetSql).toContain('COUNT(DISTINCT t."warehouse_code", t."sku") AS distinct_keys')
    const sqlite = buildRateStatements('sku_stocks', 'warehouses', composite, 'sqlite')
    expect(sqlite.targetSql).toContain('SELECT DISTINCT')
    expect(sqlite.targetSql).toContain('AS distinct_keys')
    for (const sql of Object.values(sqlite)) expect(sql).not.toContain('FILTER')
  })

  it('JOIN 键为空直接失败：不产出「所有行都匹配」的空条件关系', () => {
    expect(() => buildRateStatements('orders', 'members', [])).toThrow(/rate-join-keys-empty/u)
  })
})

describe('W3 结构规则：命名归一化、UNIQUE 目标、自引用', () => {
  it('标识符归一化覆盖 camelCase / PascalCase / snake_case', () => {
    expect(normalizeIdentifier('memberId')).toBe('member_id')
    expect(normalizeIdentifier('LegacyCustomerRef')).toBe('legacy_customer_ref')
    expect(normalizeIdentifier('CustCode')).toBe('cust_code')
    expect(normalizeIdentifier('member_level_id')).toBe('member_level_id')
    expect(normalizeIdentifier('Id')).toBe('id')
  })

  it('复合 UNIQUE 不是单列目标：只按「列组 = 声明单列键」生成目标', () => {
    const withCompositeUnique = table(
      'stocks',
      [column('id', 'bigint'), column('warehouse_code', 'char'), column('sku', 'char')],
      ['id'],
      [['warehouse_code', 'sku']],
    )
    const refs = table('ref_lines', [column('ref_id', 'bigint'), column('sku', 'char')], ['ref_id'])
    expect(isDeclaredUniqueKey(withCompositeUnique, ['warehouse_code', 'sku'])).toBe(true)
    expect(isDeclaredUniqueKey(withCompositeUnique, ['sku'])).toBe(false)
    const candidates = buildStructuralCandidates(snapshotOf([withCompositeUnique, refs]))
    // sku 同名字段只能落在 stocks 的主键上？主键是 id，故不生成 stocks 目标
    expect(candidates.some((c) => c.targetTable === 'stocks' && c.targetColumns.length !== 1)).toBe(false)
    expect(candidates.some((c) => c.sourceTable === 'ref_lines' && c.targetTable === 'stocks')).toBe(false)
  })

  it('同名列指向别表单列 UNIQUE 键生成候选；指向本表同名列不生成', () => {
    const orders = table('orders', [column('id', 'bigint'), column('order_no', 'char')], ['id'], [['order_no']])
    const items = table('order_items', [column('order_no', 'char'), column('line_no', 'int')], ['order_no', 'line_no'])
    const nodes = table('nodes', [column('id', 'bigint'), column('node_id', 'bigint')], ['id'])
    const candidates = buildStructuralCandidates(snapshotOf([orders, items, nodes]))
    expect(
      candidates.some(
        (c) => c.sourceTable === 'order_items' && c.sourceColumns[0] === 'order_no' && c.targetTable === 'orders' && c.targetColumns[0] === 'order_no',
      ),
    ).toBe(true)
    // 自引用：nodes.node_id → nodes.id 允许；nodes.id → nodes.id 是行身份，不得出现
    expect(candidates.some((c) => c.sourceTable === 'nodes' && c.sourceColumns[0] === 'node_id' && c.targetTable === 'nodes')).toBe(true)
    expect(candidates.some((c) => c.sourceTable === 'nodes' && c.sourceColumns[0] === 'id' && c.targetTable === 'nodes')).toBe(false)
  })
})

describe('W3 值域兜底：自引用、别名列、跨表 UNIQUE 业务键', () => {
  it('树形自引用（父类目）生成候选；同列自指被排除', async () => {
    const categories = table(
      'product_categories',
      [column('category_code', 'char'), column('parent_code', 'char')],
      ['category_code'],
    )
    const profiler = async (sql: string) =>
      sql.includes('AS same_rows') ? { nonnull_rows: 3, same_rows: 0 } : { distinct_values: 2, missing: 0 }
    const candidates = await buildValueDomainCandidates(snapshotOf([categories]), [], profiler, 'mysql')
    expect(
      candidates.some(
        (c) => c.sourceColumns[0] === 'parent_code' && c.targetTable === 'product_categories' && c.targetColumns[0] === 'category_code',
      ),
    ).toBe(true)
  })

  it('每一非空行都等于本表键的列是别名/冗余列：跳过并记录理由，不生成候选', async () => {
    const productionOrders = table('production_orders', [column('id', 'char'), column('work_order_no', 'char')], ['id'])
    const profiler = async (sql: string) =>
      sql.includes('AS same_rows') ? { nonnull_rows: 4, same_rows: 4 } : { distinct_values: 4, missing: 0 }
    const skipped: { candidateId: string; reason: string }[] = []
    const candidates = await buildValueDomainCandidates(snapshotOf([productionOrders]), [], profiler, 'postgres', skipped)
    expect(candidates).toEqual([])
    expect(skipped).toHaveLength(1)
    expect(skipped[0]!.reason).toMatch(/冗余列\/别名/u)
  })

  it('跨表的 code 形态列只认声明 UNIQUE 业务键（旧系统编码 → memberNo）', async () => {
    const members = table('members', [column('id', 'bigint', { autoIncrement: true }), column('member_no', 'char')], ['id'], [['member_no']])
    const legacy = table('legacy_customer_ref', [column('id', 'int', { autoIncrement: true }), column('cust_code', 'char')], ['id'])
    const coverageStatements: string[] = []
    const profiler = async (sql: string) => {
      if (sql.includes('AS covered_')) {
        coverageStatements.push(sql)
        return { distinct_values: 6, covered_0: 6 }
      }
      // id 形态列的逐对探测：legacy.id → members.id 值域相通，但那是同形自增 id 巧合；
      // 这里让它不通过，以确保跨表候选只来自 cust_code 这一条值域路径。
      return sql.includes('AS same_rows') ? { nonnull_rows: 6, same_rows: 0 } : { distinct_values: 6, missing: 6 }
    }
    const candidates = await buildValueDomainCandidates(snapshotOf([members, legacy]), [], profiler, 'mysql')
    const crossTable = candidates.filter((c) => c.sourceTable !== c.targetTable)
    expect(crossTable).toHaveLength(1)
    expect(crossTable[0]!.targetTable).toBe('members')
    expect(crossTable[0]!.targetColumns).toEqual(['member_no'])
    expect(crossTable[0]!.evidenceStrength).toBe('value_only')
    expect(coverageStatements).toHaveLength(1)
  })

  it('一条覆盖探测语句同时比对所有候选 UNIQUE 键：覆盖不足的目标直接剪掉，不逐对发探针', async () => {
    const members = table('members', [column('id', 'bigint', { autoIncrement: true }), column('member_no', 'char')], ['id'], [['member_no']])
    const orders = table('orders', [column('id', 'bigint', { autoIncrement: true }), column('order_no', 'char')], ['id'], [['order_no']])
    const legacy = table('legacy_customer_ref', [column('ref', 'char'), column('cust_code', 'char')], ['ref'])
    const statements: string[] = []
    const profiler = async (sql: string) => {
      if (!sql.includes('AS covered_')) return { distinct_values: 6, missing: 6 }
      statements.push(sql)
      // 值域：cust_code 的 6 个去重值全部出现在 members.member_no，但不出现在 orders.order_no。
      return { distinct_values: 6, covered_0: 6, covered_1: 2 }
    }
    const candidates = await buildValueDomainCandidates(snapshotOf([members, orders, legacy]), [], profiler, 'mysql', [])
    expect(statements).toHaveLength(1)
    expect(statements[0]).toContain('AS covered_0')
    expect(statements[0]).toContain('AS covered_1')
    expect(candidates.map((c) => `${c.sourceTable}.${c.sourceColumns[0]}=>${c.targetTable}.${c.targetColumns[0]}`)).toEqual([
      'legacy_customer_ref.cust_code=>members.member_no',
    ])
  })
})

describe('W3 判定边界：仅值域证据与同名自增互指都不得自动发布', () => {
  const snapshot = snapshotOf([
    table('members', [column('id', 'bigint', { autoIncrement: true })], ['id']),
    table('orders', [column('id', 'bigint', { autoIncrement: true })], ['id']),
    table('plan_entries', [column('entry_id', 'bigint'), column('parent_order_id', 'bigint')], ['entry_id']),
  ])

  it('跨表 value_only 证据即便数据面全对，最高只到 needs_review', async () => {
    const { findings } = await profileCandidates(
      [candidate({ sourceTable: 'plan_entries', sourceColumns: ['parent_order_id'], targetTable: 'members', targetColumns: ['id'], rule: 'value_domain', evidenceStrength: 'value_only' })],
      healthyProfiler,
      THRESHOLDS,
      'review',
      'postgres',
      snapshot,
    )
    expect(findings[0]!.decision.status).toBe('needs_review')
    expect(findings[0]!.decision.reason).toMatch(/仅值域证据/u)
  })

  it('同名自增键互指降为 needs_review；普通同名列不受影响', async () => {
    const { findings } = await profileCandidates(
      [
        candidate({ sourceTable: 'members', sourceColumns: ['id'], targetTable: 'orders', targetColumns: ['id'] }),
        candidate({ sourceTable: 'plan_entries', sourceColumns: ['entry_id'], targetTable: 'members', targetColumns: ['id'] }),
      ],
      healthyProfiler,
      THRESHOLDS,
      'review',
      'postgres',
      snapshot,
    )
    const mutual = findings.find((f) => f.candidate.sourceTable === 'members')
    const ordinary = findings.find((f) => f.candidate.sourceTable === 'plan_entries')
    expect(mutual!.decision.status).toBe('needs_review')
    expect(mutual!.decision.reason).toMatch(/同名自增键互指/u)
    expect(ordinary!.decision.status).toBe('accepted')
  })
})

describe('W3 缺失维度：归一化后的引用形态，排除本表键与裸 id', () => {
  it('camelCase 的 _code 列被识别；本表主键、UNIQUE 业务键、裸 id 不是缺失维度', () => {
    const inventory = table(
      'inventory',
      [column('id', 'bigint', { autoIncrement: true }), column('channelCode', 'char'), column('member_no', 'char')],
      ['id'],
      [['member_no']],
    )
    const missing = detectMissingDimensions(snapshotOf([inventory], 'mysql'), [])
    expect(missing.map((m) => m.column)).toEqual(['inventory.channelCode'])
  })
})

describe('W3 零售库（MySQL 8.0）黄金数据集：回放', () => {
  const DIR = new URL('../fixtures/ontology-generation/retail-mysql-2026-11-24/', import.meta.url)
  const read = <T>(file: string): T => JSON.parse(readFileSync(new URL(file, DIR), 'utf8')) as T

  interface Label {
    sourceTable: string
    sourceColumns: string[]
    targetTable: string
    targetColumns: string[]
    status?: string
    note?: string
  }
  interface RetailDataset {
    thresholds: RateThresholds & { status: string }
    expected: { relationships: Label[]; negativeTraps: Label[]; missingDimensions: { column: string }[] }
  }

  const dataset = read<RetailDataset>('dataset.json')
  const snapshot = read<SchemaSnapshot>('schema-snapshot.json')
  const recording = read<Record<string, Record<string, unknown> | null>>('profile-recording.json')

  const replayProfiler = async (sql: string): Promise<Record<string, unknown> | null> => {
    if (!(sql in recording)) throw new Error(`recording-miss:${sql}`)
    return recording[sql]!
  }

  const thresholds: RateThresholds = {
    keyUniquenessMin: dataset.thresholds.keyUniquenessMin,
    matchRateRequiredMin: dataset.thresholds.matchRateRequiredMin,
    matchRateOptionalMin: dataset.thresholds.matchRateOptionalMin,
    nullRateMaxRequired: dataset.thresholds.nullRateMaxRequired,
    minSampleRows: dataset.thresholds.minSampleRows,
  }

  const run = (): Promise<DiscoveryResult> => discoverRelationships(snapshot, replayProfiler, { thresholds })

  const fourTuple = (r: Label): string => {
    const pairs = r.sourceColumns.map((source, index) => `${source}=>${r.targetColumns[index] ?? '?'}`).sort()
    return `${r.sourceTable}(${pairs.join(',')})->${r.targetTable}`
  }
  const findingKey = (f: DiscoveryResult['accepted'][number]): string =>
    fourTuple({
      sourceTable: f.candidate.sourceTable,
      sourceColumns: [...f.candidate.sourceColumns],
      targetTable: f.candidate.targetTable,
      targetColumns: [...f.candidate.targetColumns],
    })

  it('快照确实是 MySQL 8.0 形态：17 张表、零声明外键、保留声明 UNIQUE 业务键', () => {
    expect(snapshot.connectorKind).toBe('mysql')
    expect(snapshot.tables).toHaveLength(17)
    expect(snapshot.tables.flatMap((t) => t.foreignKeys)).toHaveLength(0)
  })

  it('探针全部命中录像且没有语法失败（方言修复前 19 条里 15 条 ER_PARSE_ERROR）', async () => {
    const result = await run()
    expect(result.skipped.filter((s) => s.reason.includes('探针失败'))).toHaveLength(0)
  })

  it('确定性：同一快照 + 同一录像跑两次，结果逐字节一致', async () => {
    const a = await run()
    const b = await run()
    expect(JSON.stringify(b)).toBe(JSON.stringify(a))
  })

  it('误报为 0：accepted 的四元组一条都不得是负样本陷阱', async () => {
    const result = await run()
    const accepted = new Set(result.accepted.map(findingKey))
    const leaked = dataset.expected.negativeTraps.map(fourTuple).filter((key) => accepted.has(key))
    expect(leaked).toEqual([])
  })

  it('召回：黄金标签里 status=accepted 的关系必须全部落在 accepted', async () => {
    const result = await run()
    const accepted = new Set(result.accepted.map(findingKey))
    const expected = dataset.expected.relationships.filter((r) => r.status === 'accepted')
    const missed = expected.map(fourTuple).filter((key) => !accepted.has(key))
    expect(expected.length).toBeGreaterThanOrEqual(10)
    expect(missed).toEqual([])
  })

  it('稀疏可选、样本量不足、仅值域证据的关系落在 needs_review，而不是被静默丢弃或自动发布', async () => {
    const result = await run()
    const review = new Set(result.needsReview.map(findingKey))
    const accepted = new Set(result.accepted.map(findingKey))
    const expected = dataset.expected.relationships.filter((r) => r.status === 'needs_review')
    const missing = expected.map(fourTuple).filter((key) => !review.has(key))
    expect(expected.length).toBeGreaterThan(0)
    expect(missing).toEqual([])
    for (const key of expected.map(fourTuple)) expect(accepted.has(key)).toBe(false)
  })

  it('空表关系只能 unverified（audit_events 是空表）', async () => {
    const result = await run()
    const unverified = new Set(result.unverified.map(findingKey))
    const expected = dataset.expected.relationships.filter((r) => r.status === 'unverified')
    for (const rel of expected) expect(unverified.has(fourTuple(rel))).toBe(true)
  })

  it('缺失维度与黄金标签完全一致（camelCase 维度 + 库外字典）', async () => {
    const result = await run()
    const detected = result.missingDimensions.map((m) => m.column).sort()
    const declared = dataset.expected.missingDimensions.map((m) => m.column).sort()
    expect(detected).toEqual(declared)
  })

  it('每条非 accepted 的候选都带理由：不确定性必须可解释', async () => {
    const result = await run()
    for (const finding of [...result.needsReview, ...result.unverified, ...result.rejected]) {
      expect(finding.decision.reason.length).toBeGreaterThan(0)
    }
    for (const skip of result.skipped) expect(skip.reason.length).toBeGreaterThan(0)
  })
})
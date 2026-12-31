/**
 * 关系校验率（W2）单测：语句口径、指标计算、判定矩阵。
 *
 * 背景（ADR-0010 §2.9）：旧实现把 `LEFT JOIN` 之后的 `COUNT(*)` 当成未匹配行数，
 * 统计的是连接后的全部行，`matchRate` 恒为 0，全部关系候选被静默跳过。
 * 这里用固定回包把四条语句的口径钉死，防止同类错误以别的形式回来。
 */
import { describe, expect, it } from 'vitest'
import {
  DEFAULT_SPARSE_REFERENCE_POLICY,
  DRAFT_THRESHOLDS,
  MIN_SAMPLE_ROWS_BOUNDS,
  RATE_THRESHOLD_CONFIG_KEY,
  buildRateStatements,
  classifyRelationship,
  computeRateMetrics,
  resolveRateThresholds,
  type RateMetrics,
  type RateProbeRows,
} from '@boss-agent/owner-web'

const SINGLE_KEY = [{ sourceColumn: 'material_id', targetColumn: 'material_id' }]
const COMPOSITE_KEY = [
  { sourceColumn: 'material_id', targetColumn: 'material_id' },
  { sourceColumn: 'batch_no', targetColumn: 'batch_no' },
]

const rows = (overrides: Partial<Record<'source' | 'target' | 'match' | 'coverage', Record<string, unknown> | null>> = {}): RateProbeRows => ({
  source: { total: 100, nulls: 0, distinct_keys: 100, nonnull_rows: 100 },
  target: { total: 100, distinct_keys: 100, null_keys: 0 },
  match: { unmatched: 0, orphans: 0 },
  coverage: { matched_keys: 100 },
  ...overrides,
})

const metricsOf = (overrides: Parameters<typeof rows>[0] = {}): RateMetrics => {
  const metrics = computeRateMetrics(rows(overrides))
  if (!metrics) throw new Error('fixture 应能算出指标')
  return metrics
}

describe('buildRateStatements：语句口径', () => {
  it('未匹配用 NOT EXISTS，不是 LEFT JOIN 后 COUNT(*)（回归 ADR-0010 §2.9）', () => {
    const statements = buildRateStatements('material_availability', 'material_batches', SINGLE_KEY)
    expect(statements.matchSql).not.toMatch(/LEFT\s+JOIN/iu)
    expect(statements.matchSql).toMatch(/NOT EXISTS/iu)
    expect(statements.matchSql).toMatch(/"material_availability" s/u)
    expect(statements.matchSql).toMatch(/s\."material_id" = t\."material_id"/u)
  })

  it('复合键展开为逐列等值 AND', () => {
    const statements = buildRateStatements('quality_inspections', 'material_batches', COMPOSITE_KEY)
    expect(statements.matchSql).toMatch(
      /s\."material_id" = t\."material_id" AND s\."batch_no" = t\."batch_no"/u,
    )
    // 空键判定必须「任一列为空」；孤儿判定必须「全部列非空」
    expect(statements.sourceSql).toMatch(/s\."material_id" IS NULL OR s\."batch_no" IS NULL/u)
    expect(statements.matchSql).toMatch(/s\."material_id" IS NOT NULL AND s\."batch_no" IS NOT NULL/u)
    expect(statements.targetSql).toMatch(/t\."material_id" IS NULL OR t\."batch_no" IS NULL/u)
  })

  it('唯一性只统计非空目标键，不留空键参与去重', () => {
    const statements = buildRateStatements('s', 't', SINGLE_KEY)
    expect(statements.targetSql).toMatch(
      /COUNT\(DISTINCT \(t\."material_id"\)\) FILTER \(WHERE t\."material_id" IS NOT NULL\)/u,
    )
  })

  it('标识符按 SQL 规则转义双引号', () => {
    const statements = buildRateStatements('we"ird', 'tar"get', [{ sourceColumn: 'a"b', targetColumn: 'c"d' }])
    expect(statements.matchSql).toContain('"we""ird"')
    expect(statements.matchSql).toContain('"tar""get"')
    expect(statements.matchSql).toContain('s."a""b" = t."c""d"')
  })

  it('JOIN 键为空直接失败，不产出一条恒真关系', () => {
    expect(() => buildRateStatements('s', 't', [])).toThrow('rate-join-keys-empty')
  })
})

describe('computeRateMetrics：指标计算', () => {
  it('全部匹配：matchRate=1、唯一性=1、空值率=0', () => {
    const metrics = metricsOf()
    expect(metrics.matchRate).toBe(1)
    expect(metrics.keyUniqueness).toBe(1)
    expect(metrics.nullRate).toBe(0)
    expect(metrics.orphanCount).toBe(0)
    expect(metrics.sourceCoverage).toBe(1)
  })

  it('分母固定为源表全部行：空键行计入未匹配，不被非空分母洗白（规范 §4.1）', () => {
    // 源 10 行，2 行为空键 → 语义上 8/10 匹配。若改用非空分母会得到 8/8=1。
    const metrics = metricsOf({
      source: { total: 10, nulls: 2, distinct_keys: 8, nonnull_rows: 8 },
      target: { total: 8, distinct_keys: 8, null_keys: 0 },
      match: { unmatched: 2, orphans: 0 },
      coverage: { matched_keys: 8 },
    })
    expect(metrics.matchRate).toBeCloseTo(0.8, 10)
    expect(metrics.nullRate).toBeCloseTo(0.2, 10)
    // 非空口径是诊断用第二口径，不能替换 matchRate（规范 §4.1）
    expect(metrics.matchRateNonNull).toBe(1)
    expect(metrics.nonEmptyRows).toBe(8)
    // 孤儿只算「源键非空但没匹配上」的行，不含空键行
    expect(metrics.orphanCount).toBe(0)
  })

  it('旧口径（连接后总行数）会算出 0 匹配率，新口径算回真实值', () => {
    // 源 2 行、目标 12 行、键全命中：旧语句 unmatched=2 → matchRate 0；
    // 新语句 unmatched=0、matched_keys=2 → matchRate 1（ADR-0010 §2.9 的实测数据）
    const metrics = metricsOf({
      source: { total: 2, nulls: 0, distinct_keys: 2 },
      target: { total: 12, distinct_keys: 2, null_keys: 0 },
      match: { unmatched: 0, orphans: 0 },
      coverage: { matched_keys: 2 },
    })
    expect(metrics.matchRate).toBe(1)
    expect(metrics.sourceCoverage).toBe(1)
  })

  it('目标键重复会压低唯一性；空键行占用分母但不计去重', () => {
    const metrics = metricsOf({
      target: { total: 12, distinct_keys: 10, null_keys: 1 },
    })
    expect(metrics.keyUniqueness).toBeCloseTo(10 / 12, 10)
  })

  it('覆盖率用匹配上的源侧去重键 / 目标去重键，孤儿键不抬高覆盖率', () => {
    const metrics = metricsOf({
      source: { total: 10, nulls: 0, distinct_keys: 10, nonnull_rows: 10 },
      target: { total: 10, distinct_keys: 10, null_keys: 0 },
      match: { unmatched: 3, orphans: 3 },
      coverage: { matched_keys: 7 },
    })
    expect(metrics.matchRate).toBeCloseTo(0.7, 10)
    expect(metrics.orphanCount).toBe(3)
    expect(metrics.sourceCoverage).toBeCloseTo(0.7, 10)
  })

  it('未匹配数超过源行数时按全部未匹配处理（探针口径异常不产生负匹配率）', () => {
    const metrics = metricsOf({ match: { unmatched: 999, orphans: 999 } })
    expect(metrics.matchRate).toBe(0)
  })

  it('任一语句失败返回 null，不编默认值', () => {
    expect(computeRateMetrics(rows({ match: null }))).toBeNull()
    expect(computeRateMetrics(rows({ coverage: null }))).toBeNull()
    expect(computeRateMetrics(rows({ source: null }))).toBeNull()
    expect(computeRateMetrics(rows({ target: null }))).toBeNull()
  })
})

describe('classifyRelationship：判定矩阵（规范 §6）', () => {
  const at = (overrides: Partial<RateMetrics>): RateMetrics => ({ ...metricsOf(), ...overrides })

  it('必选关系：匹配率高且空值率低 → accepted', () => {
    const decision = classifyRelationship(metricsOf(), DRAFT_THRESHOLDS)
    expect(decision.status).toBe('accepted')
    expect(decision.optional).toBe(false)
  })

  it('可选关系：空值率高于上限但匹配率达标 → accepted(optional)', () => {
    const decision = classifyRelationship(
      at({ nullRate: 0.3, matchRate: 0.99 }),
      DRAFT_THRESHOLDS,
    )
    expect(decision.status).toBe('accepted')
    expect(decision.optional).toBe(true)
  })

  it('目标键不唯一 → needs_review，即使匹配率满分', () => {
    const decision = classifyRelationship(at({ keyUniqueness: 0.83, matchRate: 1 }), DRAFT_THRESHOLDS)
    expect(decision.status).toBe('needs_review')
    expect(decision.reason).toContain('目标键不唯一')
  })

  it('匹配率低于可选下限 → rejected（不因目标键不唯一降级为待裁决）', () => {
    const decision = classifyRelationship(
      at({ matchRate: 0.4, keyUniqueness: 0.5 }),
      DRAFT_THRESHOLDS,
    )
    expect(decision.status).toBe('rejected')
  })

  it('匹配率为 0 → rejected，并给出孤儿行数', () => {
    const decision = classifyRelationship(at({ matchRate: 0, orphanCount: 42 }), DRAFT_THRESHOLDS)
    expect(decision.status).toBe('rejected')
    expect(decision.reason).toContain('42')
  })

  it('空表 → unverified，不自动发布', () => {
    expect(classifyRelationship(at({ sourceRows: 0 }), DRAFT_THRESHOLDS).status).toBe('unverified')
    expect(classifyRelationship(at({ targetRows: 0 }), DRAFT_THRESHOLDS).status).toBe('unverified')
  })

  it('样本量不足 → accepted 降级为 needs_review（规范 §4.3）', () => {
    const decision = classifyRelationship(
      at({ targetRows: 5, distinctTargetKeys: 5 }),
      DRAFT_THRESHOLDS,
    )
    expect(decision.status).toBe('needs_review')
    expect(decision.reason).toContain('样本量不足')
  })

  it('阈值来自入参，不是写死在判定里', () => {
    const strict = { ...DRAFT_THRESHOLDS, matchRateRequiredMin: 0.999_999 }
    expect(classifyRelationship(at({ matchRate: 0.99 }), strict).status).toBe('rejected')
    const loose = { ...DRAFT_THRESHOLDS, keyUniquenessMin: 0.5 }
    expect(classifyRelationship(at({ keyUniqueness: 0.83 }), loose).status).toBe('accepted')
  })

  // ERP 黄金数据集实测的稀疏可选外键：12 行里 9 行为空，非空 3 行 100% 匹配。
  const sparseFk = at({
    sourceRows: 12,
    targetRows: 8,
    distinctTargetKeys: 8,
    nullRate: 0.75,
    nonEmptyRows: 3,
    matchRate: 0.25,
    matchRateNonNull: 1,
    orphanCount: 0,
  })

  it('默认策略是 review（主用户 2026-11-24 决策点 2 选 B）：稀疏可选引用降级为 needs_review，不静默丢弃', () => {
    const decision = classifyRelationship(sparseFk, DRAFT_THRESHOLDS)
    expect(decision.status).toBe('needs_review')
    expect(decision.optional).toBe(true)
    expect(DEFAULT_SPARSE_REFERENCE_POLICY).toBe('review')
  })

  it('显式 strict：按全部行拒绝——严格口径不因空值放宽', () => {
    const decision = classifyRelationship(sparseFk, DRAFT_THRESHOLDS, 'strict')
    expect(decision.status).toBe('rejected')
    expect(decision.optional).toBe(false)
  })

  it('稀疏可选引用 review：非空子集达标 → needs_review(optional)，理由同时给出两个口径', () => {
    const decision = classifyRelationship(sparseFk, DRAFT_THRESHOLDS, 'review')
    expect(decision.status).toBe('needs_review')
    expect(decision.optional).toBe(true)
    expect(decision.reason).toContain('可选引用待确认')
    expect(decision.reason).toContain('非空子集匹配率 1.000')
    expect(decision.reason).toContain('0.250')
  })

  it('review 策略不给「非空子集也对不上」的关系留活口', () => {
    const decision = classifyRelationship(
      at({ sourceRows: 12, nullRate: 0.75, nonEmptyRows: 3, matchRate: 0.25, matchRateNonNull: 0.2 }),
      DRAFT_THRESHOLDS,
      'review',
    )
    expect(decision.status).toBe('rejected')
  })

  it('review 策略不影响稀疏之外的拒绝（空值率低时仍直接拒绝）', () => {
    const decision = classifyRelationship(
      at({ matchRate: 0, matchRateNonNull: 0, nullRate: 0 }),
      DRAFT_THRESHOLDS,
      'review',
    )
    expect(decision.status).toBe('rejected')
    expect(decision.optional).toBe(false)
  })
})
describe('resolveRateThresholds：连接级阈值的边界（主用户 2026-11-24 约束）', () => {
  it('未配置阈值时就是全局默认（20），且不因连接配置里别的键而改变', () => {
    expect(resolveRateThresholds(undefined)).toBe(DRAFT_THRESHOLDS)
    // 演示连接的真实形态：只有连通性字段，没有阈值覆盖
    const connectionConfig = { host: '127.0.0.1', port: 55435, database: 'boss_agent_erp', user: 'postgres', schema: 'erp' }
    expect(resolveRateThresholds(connectionConfig)).toBe(DRAFT_THRESHOLDS)
  })

  it('minSampleRows 可按连接覆盖，其余阈值仍是全局值（一个都不能被连接改动）', () => {
    const resolved = resolveRateThresholds({ [RATE_THRESHOLD_CONFIG_KEY]: { minSampleRows: 5 } })
    expect(resolved.minSampleRows).toBe(5)
    expect(resolved.matchRateRequiredMin).toBe(DRAFT_THRESHOLDS.matchRateRequiredMin)
    expect(resolved.matchRateOptionalMin).toBe(DRAFT_THRESHOLDS.matchRateOptionalMin)
    expect(resolved.keyUniquenessMin).toBe(DRAFT_THRESHOLDS.keyUniquenessMin)
    expect(resolved.nullRateMaxRequired).toBe(DRAFT_THRESHOLDS.nullRateMaxRequired)
    expect(Object.isFrozen(resolved)).toBe(true)
  })

  it('覆盖值的合法边界是闭区间 [1, 20] 的整数', () => {
    for (const value of [MIN_SAMPLE_ROWS_BOUNDS.min, MIN_SAMPLE_ROWS_BOUNDS.max]) {
      expect(resolveRateThresholds({ [RATE_THRESHOLD_CONFIG_KEY]: { minSampleRows: value } }).minSampleRows).toBe(value)
    }
  })

  it('越界或非整数一律失败，不静默取默认值', () => {
    const bad = [0, 21, 5.5, -1, '5', null, true, Number.NaN, Number.POSITIVE_INFINITY]
    for (const minSampleRows of bad) {
      expect(
        () => resolveRateThresholds({ [RATE_THRESHOLD_CONFIG_KEY]: { minSampleRows } }),
        String(minSampleRows),
      ).toThrow(/rate-threshold-invalid:minSampleRows/u)
    }
    expect(() => resolveRateThresholds({ [RATE_THRESHOLD_CONFIG_KEY]: { minSampleRows: 5, extra: 1 } })).toThrow(
      /rate-threshold-not-overridable:extra/u,
    )
    expect(() => resolveRateThresholds({ [RATE_THRESHOLD_CONFIG_KEY]: {} })).toThrow(
      /rate-threshold-invalid:minSampleRows/u,
    )
  })

  it('试图借连接放宽匹配率/唯一性/空值率 → 直接失败，并把违规键名报出来', () => {
    for (const key of ['matchRateRequiredMin', 'matchRateOptionalMin', 'keyUniquenessMin', 'nullRateMaxRequired']) {
      expect(
        () => resolveRateThresholds({ [RATE_THRESHOLD_CONFIG_KEY]: { [key]: 0 } }),
        key,
      ).toThrow(new RegExp(`rate-threshold-not-overridable:${key}`, 'u'))
    }
    // 端点/目标键身份这类规则根本不在阈值对象里，写进配置同样必须被拒
    expect(() => resolveRateThresholds({ [RATE_THRESHOLD_CONFIG_KEY]: { enforceTargetPrimaryKey: false } })).toThrow(
      /rate-threshold-not-overridable:enforceTargetPrimaryKey/u,
    )
  })

  it('阈值配置不是对象 → 失败（数组/字符串/数字都不当配置用）', () => {
    for (const raw of [[], 'x', 5, null]) {
      expect(() => resolveRateThresholds({ [RATE_THRESHOLD_CONFIG_KEY]: raw })).toThrow(
        /rate-threshold-config-invalid:ontologyRateThresholds/u,
      )
    }
  })

  it('判定侧的行为：minSampleRows=5 时 8 行目标表可以通过，全局默认 20 时同一关系仍待审', () => {
    const metrics = metricsOf({
      source: { total: 8, nulls: 0, distinct_keys: 8, nonnull_rows: 8 },
      target: { total: 8, distinct_keys: 8, null_keys: 0 },
      match: { unmatched: 0, orphans: 0 },
      coverage: { matched_keys: 8 },
    })
    const demo = resolveRateThresholds({ ontologyRateThresholds: { minSampleRows: 5 } })
    expect(classifyRelationship(metrics, demo).status).toBe('accepted')
    expect(classifyRelationship(metrics, DRAFT_THRESHOLDS).status).toBe('needs_review')
  })
})

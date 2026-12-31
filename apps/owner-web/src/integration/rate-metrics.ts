/**
 * 关系校验率（W2）：真实数据面上的指标语句、指标计算与状态判定。
 *
 * 为什么单独成模块（ADR-0010 §2.9 的实测更正）：
 * 旧实现把「未匹配行数」写成 `LEFT JOIN` 之后直接 `COUNT(*)`，统计的是连接后的
 * **全部行**（恒 ≥ 源行数），于是 `matchRate = 1 - unmatched/rows(S)` 恒为 0，
 * 每一条关系候选都在 `matchRate === 0` 的门槛上被静默跳过。这个缺陷与数据无关，
 * 换任何数据集都一样。把语句构造与指标计算抽出来，一是可以被单元测试逐个口径钉住，
 * 二是让「分母」「空值」「重复目标键」这些容易写错的地方只有一个实现。
 *
 * 口径（规范 §4，不得就地改分母）：
 * - `matchRate` 分母固定为**源表全部行**，空键行计入未匹配；空值由 `nullRate`
 *   单独表达，两者分别报告、分别判定，不用「非空分母」把空值洗成满分；
 * - `keyUniqueness` 只统计**非空**目标键的重复度，空键不参与去重（否则空键会把
 *   唯一性压低，且 `COUNT(DISTINCT (a,b))` 对含空值的行构造有歧义）；
 * - `orphanCount` 只统计「源键全非空但目标找不到」的行，与 `matchRate` 的未匹配
 *   分子不同（后者含空键行）；
 * - `sourceCoverage` 用「匹配上的源侧去重键数 / 目标侧去重键数」，不是拿源侧全部
 *   去重键去比（否则孤儿键会让覆盖率虚高）。
 *
 * 语句用 `NOT EXISTS` 而不是 `LEFT JOIN`：目标键重复时 `LEFT JOIN` 会让行数膨胀，
 * 计数器随之失真；`NOT EXISTS` 始终是「源行是否一次都没匹配上」。
 */

/** 一条关系的一条 JOIN 键对（源列 → 目标列，按序等值）。 */
export interface JoinKeyPair {
  readonly sourceColumn: string
  readonly targetColumn: string
}

/** 一条关系要跑的探针语句集合（一条语句一次往返，结果取 rows[0]）。 */
export interface RateStatements {
  /** 源侧：总行数、空键行数、去重源键数。 */
  readonly sourceSql: string
  /** 目标侧：总行数、非空去重键数、空键行数。 */
  readonly targetSql: string
  /** 匹配面：未匹配源行数（含空键）、孤儿行数（源键全非空但未匹配）。 */
  readonly matchSql: string
  /** 覆盖度：匹配上的源侧去重键数。 */
  readonly coverageSql: string
}

/** 四类指标数值。全部由计数派生，不含任何估算或默认值。 */
export interface RateMetrics {
  readonly sourceRows: number
  readonly targetRows: number
  readonly nullRate: number
  readonly keyUniqueness: number
  readonly matchRate: number
  /**
   * 非空键子集上的匹配率。**只作为诊断与可选关系的第二口径**：
   * `matchRate` 的分母永远是源表全部行（规范 §4.1），本字段不得替换它，
   * 也不得在「空值率」未被单独报告时单独出现。
   */
  readonly matchRateNonNull: number
  readonly orphanCount: number
  readonly sourceCoverage: number
  readonly distinctSourceKeys: number
  readonly distinctTargetKeys: number
  /** 源键全非空的行数。 */
  readonly nonEmptyRows: number
}

/** 探针回包的原始行；任一为 null 表示该语句失败（连接不可用/语句被拒）。 */
export interface RateProbeRows {
  readonly source: Record<string, unknown> | null
  readonly target: Record<string, unknown> | null
  readonly match: Record<string, unknown> | null
  readonly coverage: Record<string, unknown> | null
}

/**
 * 状态枚举（规范 §2）。`unknown` 留给候选阶段（目标表/列不存在），
 * 率探针这一层只会产出前四种。
 */
export type RelationshipStatus = 'accepted' | 'needs_review' | 'rejected' | 'unverified' | 'unknown'

/** 判定用阈值。全部为**候选值**：W2 黄金数据集标定后由 ADR 重新登记，不得当作通用标准。 */
export interface RateThresholds {
  /** 目标键唯一性下限；低于它不得自动通过。 */
  readonly keyUniquenessMin: number
  /** 必选关系的匹配率下限。 */
  readonly matchRateRequiredMin: number
  /** 可选关系（允许空值）的匹配率下限；低于它视为数据面对不上。 */
  readonly matchRateOptionalMin: number
  /** 必选关系的空值率上限。 */
  readonly nullRateMaxRequired: number
  /** 样本行数下限；目标表小于它时 accepted 降级为 needs_review。 */
  readonly minSampleRows: number
}

/**
 * 候选阈值（规范 §6 草案值，经 W2 黄金数据集标定后仍为候选）。
 *
 * 只有 `minSampleRows` 允许按连接覆盖（主用户 2026-11-24 裁决：连接级阈值必须有边界）：
 * 样本量是数据规模问题，随库大小变化；匹配率、唯一性、空值率是安全门槛，
 * 不得由连接配置放宽。覆盖值必须落在 {@link MIN_SAMPLE_ROWS_BOUNDS} 内，
 * 且配置里出现其他键直接失败（见 {@link resolveRateThresholds}）。
 */
export const DRAFT_THRESHOLDS: RateThresholds = Object.freeze({
  keyUniquenessMin: 0.99,
  matchRateRequiredMin: 0.98,
  matchRateOptionalMin: 0.95,
  nullRateMaxRequired: 0.02,
  minSampleRows: 20,
})

/** 连接级 `minSampleRows` 允许的取值范围（闭区间，整数）。 */
export const MIN_SAMPLE_ROWS_BOUNDS = Object.freeze({ min: 1, max: 20 })

/** 连接 config_json 里承载阈值覆盖的键（唯一的合法覆盖入口）。 */
export const RATE_THRESHOLD_CONFIG_KEY = 'ontologyRateThresholds'

/**
 * 由连接配置解析本次评估使用的阈值。
 *
 * 边界（不可放宽）：
 * - 只认 `minSampleRows` 一个键；其余键**直接失败**而不是被忽略——静默忽略等于让人
 *   以为「匹配率门槛已经改过了」，比报错更危险；
 * - 值必须是整数且落在 {@link MIN_SAMPLE_ROWS_BOUNDS} 内；
 * - 返回值永远以 `DRAFT_THRESHOLDS` 为底，绝不整体替换（防止配置里夹带其他字段）。
 *
 * 未配置时返回 `DRAFT_THRESHOLDS`（全局默认 20）。
 */
export function resolveRateThresholds(
  config: Readonly<Record<string, unknown>> | undefined,
): RateThresholds {
  const raw = config?.[RATE_THRESHOLD_CONFIG_KEY]
  if (raw === undefined) return DRAFT_THRESHOLDS
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new Error(`rate-threshold-config-invalid:${RATE_THRESHOLD_CONFIG_KEY}`)
  }
  const entry = raw as Record<string, unknown>
  const unsupported = Object.keys(entry).filter((key) => key !== 'minSampleRows')
  if (unsupported.length > 0) {
    // 匹配率 / 唯一性 / 空值率 / 端点规则都不在可覆盖范围内。
    throw new Error(`rate-threshold-not-overridable:${unsupported.join(',')}`)
  }
  const minSampleRows = entry['minSampleRows']
  if (
    typeof minSampleRows !== 'number' ||
    !Number.isInteger(minSampleRows) ||
    minSampleRows < MIN_SAMPLE_ROWS_BOUNDS.min ||
    minSampleRows > MIN_SAMPLE_ROWS_BOUNDS.max
  ) {
    throw new Error(
      `rate-threshold-invalid:minSampleRows(须为 ${MIN_SAMPLE_ROWS_BOUNDS.min}..${MIN_SAMPLE_ROWS_BOUNDS.max} 的整数)`,
    )
  }
  return Object.freeze({ ...DRAFT_THRESHOLDS, minSampleRows })
}

/** 判定结果：状态 + 可读原因（写进 skipped[] 或证据 detail，不做静默丢弃）。 */
export interface RateDecision {
  readonly status: RelationshipStatus
  readonly optional: boolean
  readonly reason: string
}

const quoteIdent = (identifier: string): string => `"${identifier.replace(/"/gu, '""')}"`

/**
 * 探针语句的 SQL 方言（W3 通用性要求）。
 *
 * 三种方言在率指标语句上的差异只有两处：
 * - 条件计数：PG 的 `COUNT(*) FILTER (WHERE …)` 在 MySQL 8.0 / SQLite 上不存在，
 *   用 `SUM(CASE WHEN … THEN 1 ELSE 0 END)` 等价替代；
 * - 多列去重计数：PG 的 `COUNT(DISTINCT (a, b))` 行构造在 MySQL 上是
 *   `COUNT(DISTINCT a, b)`（列名形式），SQLite 两者都不支持，用
 *   `SELECT DISTINCT` 派生表计数（三种方言都成立）。
 *
 * 默认 `postgres`：既有调用方与 ERP 黄金录像的语句字节保持不变（回归口径）。
 * 方言从连接类型推导，**不引入任何表名/库名特例**。
 */
export type SqlDialect = 'postgres' | 'mysql' | 'sqlite'

/** 条件计数：`COUNT(*) FILTER (WHERE cond)` 的方言等价式。 */
const countIf = (dialect: SqlDialect, condition: string): string =>
  dialect === 'postgres'
    ? `COUNT(*) FILTER (WHERE ${condition})`
    : `SUM(CASE WHEN ${condition} THEN 1 ELSE 0 END)`

/**
 * 「满足条件的去重键数」。单列在三种方言上都有直接写法；多列只有 PG 行构造、
 * MySQL 列名形式，SQLite 退回 `SELECT DISTINCT` 派生表。
 */
const countDistinctKeys = (
  dialect: SqlDialect,
  alias: string,
  table: string,
  columns: readonly string[],
  condition: string,
): string => {
  const qualified = columns.map((column) => `${alias}.${quoteIdent(column)}`)
  if (dialect === 'postgres') return `COUNT(DISTINCT (${qualified.join(', ')})) FILTER (WHERE ${condition})`
  if (qualified.length === 1) return `COUNT(DISTINCT CASE WHEN ${condition} THEN ${qualified[0]} END)`
  if (dialect === 'mysql') return `COUNT(DISTINCT ${qualified.join(', ')})`
  return `(SELECT COUNT(*) FROM (SELECT DISTINCT ${qualified.join(', ')} FROM ${quoteIdent(table)} ${alias} WHERE ${condition}) _distinct_keys)`
}

const num = (value: unknown): number => {
  const parsed = Number(value ?? 0)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0
}

const clamp01 = (value: number): number => (value < 0 ? 0 : value > 1 ? 1 : value)

/**
 * 构造一条关系的四条指标语句。JOIN 键为空直接抛错——宁可失败也不要产出
 * 一条所有行都「匹配」的空条件关系。
 */
export function buildRateStatements(
  sourceTable: string,
  targetTable: string,
  joinKeys: readonly JoinKeyPair[],
  dialect: SqlDialect = 'postgres',
): RateStatements {
  if (joinKeys.length === 0) throw new Error('rate-join-keys-empty')
  const src = quoteIdent(sourceTable)
  const tgt = quoteIdent(targetTable)
  const sourceColumns = joinKeys.map((k) => k.sourceColumn)
  const targetColumns = joinKeys.map((k) => k.targetColumn)
  const srcCols = joinKeys.map((k) => `s.${quoteIdent(k.sourceColumn)}`)
  const tgtCols = joinKeys.map((k) => `t.${quoteIdent(k.targetColumn)}`)
  const srcAnyNull = srcCols.map((c) => `${c} IS NULL`).join(' OR ')
  const srcAllNotNull = srcCols.map((c) => `${c} IS NOT NULL`).join(' AND ')
  const tgtAnyNull = tgtCols.map((c) => `${c} IS NULL`).join(' OR ')
  const tgtAllNotNull = tgtCols.map((c) => `${c} IS NOT NULL`).join(' AND ')
  const onClause = joinKeys
    .map((k) => `s.${quoteIdent(k.sourceColumn)} = t.${quoteIdent(k.targetColumn)}`)
    .join(' AND ')

  return {
    sourceSql:
      `SELECT COUNT(*) AS total,` +
      ` ${countIf(dialect, srcAnyNull)} AS nulls,` +
      ` ${countDistinctKeys(dialect, 's', sourceTable, sourceColumns, srcAllNotNull)} AS distinct_keys,` +
      ` ${countIf(dialect, srcAllNotNull)} AS nonnull_rows` +
      ` FROM ${src} s`,
    targetSql:
      `SELECT COUNT(*) AS total,` +
      ` ${countDistinctKeys(dialect, 't', targetTable, targetColumns, tgtAllNotNull)} AS distinct_keys,` +
      ` ${countIf(dialect, tgtAnyNull)} AS null_keys` +
      ` FROM ${tgt} t`,
    matchSql:
      `SELECT COUNT(*) AS unmatched,` +
      ` ${countIf(dialect, srcAllNotNull)} AS orphans` +
      ` FROM ${src} s` +
      ` WHERE NOT EXISTS (SELECT 1 FROM ${tgt} t WHERE ${onClause})`,
    coverageSql:
      `SELECT COUNT(*) AS matched_keys FROM (` +
      `SELECT DISTINCT (${srcCols.join(', ')}) FROM ${src} s` +
      ` WHERE ${srcAllNotNull} AND EXISTS (SELECT 1 FROM ${tgt} t WHERE ${onClause})` +
      `) matched`,
  }
}

/**
 * 由探针回包算指标。任一语句失败返回 null（调用方据此跳过并记录原因，不编数字）。
 */
export function computeRateMetrics(rows: RateProbeRows): RateMetrics | null {
  const { source, target, match, coverage } = rows
  if (!source || !target || !match || !coverage) return null

  const sourceRows = num(source['total'])
  const targetRows = num(target['total'])
  const nullKeys = num(source['nulls'])
  const distinctSourceKeys = num(source['distinct_keys'])
  const distinctTargetKeys = num(target['distinct_keys'])
  const unmatched = num(match['unmatched'])
  const orphanCount = num(match['orphans'])
  const matchedSourceKeys = num(coverage['matched_keys'])
  const nonEmptyRows = Math.min(num(source['nonnull_rows']), sourceRows)

  // 未匹配行数不可能超过源行数；探针口径异常时按「全部未匹配」这一保守值处理。
  const effectiveUnmatched = Math.min(unmatched, sourceRows)
  const effectiveOrphans = Math.min(orphanCount, nonEmptyRows)

  return {
    sourceRows,
    targetRows,
    nullRate: sourceRows > 0 ? clamp01(nullKeys / sourceRows) : 0,
    // 目标键唯一性以**全部目标行**为分母：目标里若有空键行，它同样占用一行却不能当键用。
    keyUniqueness: targetRows > 0 ? clamp01(distinctTargetKeys / targetRows) : 0,
    matchRate: sourceRows > 0 ? clamp01(1 - effectiveUnmatched / sourceRows) : 0,
    matchRateNonNull: nonEmptyRows > 0 ? clamp01(1 - effectiveOrphans / nonEmptyRows) : 0,
    orphanCount: effectiveOrphans,
    sourceCoverage: distinctTargetKeys > 0 ? clamp01(matchedSourceKeys / distinctTargetKeys) : 0,
    distinctSourceKeys,
    distinctTargetKeys,
    nonEmptyRows,
  }
}

/**
 * 稀疏可选引用的处置策略（W2 标定实验暴露的取舍点）：
 * - `strict`：按**全部行**的 `matchRate` 判定。空值率高的可选外键（例如只有 1/4 行
 *   填写）会被判成「数据面对不上」而拒绝——可能丢掉真实存在的可选关系；
 * - `review`：当空值率超过上限、但**非空子集**的匹配率达标时，不拒绝，降级为
 *   `needs_review` 并标注 `optional`。既不放行自动发布，也不静默丢弃。
 * 规范 §4.1 禁止用非空分母替换 `matchRate`，因此这里只影响「拒绝 vs 待审」的分流，
 * 两个口径都完整保留在指标与理由里。
 *
 * 默认值为 `review`（主用户 2026-11-24 决策点 2 选 B）。降级目标只能是 `needs_review`：
 * 稀疏可选引用永远不会因为这条策略变成 `accepted`，因此不会绕过 Owner Review。
 */
export type SparseReferencePolicy = 'strict' | 'review'

/** 默认稀疏引用策略：不静默丢弃真实可选关系，也不放行自动发布。 */
export const DEFAULT_SPARSE_REFERENCE_POLICY: SparseReferencePolicy = 'review'

/**
 * 判定矩阵（规范 §6）。顺序有讲究——两条与规范表格的行序不同，理由记在这里：
 * 1. 空表 → `unverified`：只有结构证据，谁也不能替它说话；
 * 2. 匹配率低于可选下限 → `rejected`：这是**硬否证**。规范表格把「目标键不唯一」
 *    排在前面，但一个源行有一半对不上的键组，先送去人工裁决只会拿噪声淹没评审
 *    队列；「数据面对不上」优先于「目标键不唯一」；
 * 3. 目标键不唯一 → `needs_review`：关系可能存在，但不能自动定基数；
 * 4. 其余按空值率分必选/可选；样本量不足时 accepted 降级为 needs_review。
 */
export function classifyRelationship(
  metrics: RateMetrics,
  thresholds: RateThresholds,
  sparseReferencePolicy: SparseReferencePolicy = DEFAULT_SPARSE_REFERENCE_POLICY,
): RateDecision {
  const pct = (value: number): string => value.toFixed(3)

  if (metrics.sourceRows === 0 || metrics.targetRows === 0) {
    return {
      status: 'unverified',
      optional: false,
      reason: `空表（源 ${metrics.sourceRows} 行 / 目标 ${metrics.targetRows} 行），只有结构证据，需人工确认`,
    }
  }

  if (metrics.matchRate < thresholds.matchRateOptionalMin) {
    const sparse =
      sparseReferencePolicy === 'review' &&
      metrics.nullRate > thresholds.nullRateMaxRequired &&
      metrics.matchRateNonNull >= thresholds.matchRateOptionalMin
    if (sparse) {
      return {
        status: 'needs_review',
        optional: true,
        reason:
          `可选引用待确认：空值率 ${pct(metrics.nullRate)}（源 ${metrics.sourceRows} 行中 ` +
          `${metrics.sourceRows - metrics.nonEmptyRows} 行为空），非空子集匹配率 ${pct(metrics.matchRateNonNull)}，` +
          `但全部行匹配率 ${pct(metrics.matchRate)} < ${thresholds.matchRateOptionalMin}；` +
          `需确认该列是否本就可选`,
      }
    }
    return {
      status: 'rejected',
      optional: false,
      reason:
        `匹配率 ${pct(metrics.matchRate)} < ${thresholds.matchRateOptionalMin}，数据面对不上` +
        `（源 ${metrics.sourceRows} 行 / 孤儿 ${metrics.orphanCount} 行），已拒绝`,
    }
  }

  if (metrics.keyUniqueness < thresholds.keyUniquenessMin) {
    return {
      status: 'needs_review',
      optional: false,
      reason: `目标键不唯一（唯一性 ${pct(metrics.keyUniqueness)} < ${thresholds.keyUniquenessMin}），需人工裁决`,
    }
  }

  const optional = metrics.nullRate > thresholds.nullRateMaxRequired
  const requiredMatchRate = optional
    ? thresholds.matchRateOptionalMin
    : thresholds.matchRateRequiredMin
  if (metrics.matchRate < requiredMatchRate) {
    return {
      status: 'rejected',
      optional,
      reason: `${optional ? '可选' : '必选'}关系匹配率 ${pct(metrics.matchRate)} < ${requiredMatchRate}，已拒绝`,
    }
  }

  if (metrics.targetRows < thresholds.minSampleRows) {
    return {
      status: 'needs_review',
      optional,
      reason: `样本量不足（目标 ${metrics.targetRows} 行 < ${thresholds.minSampleRows}），唯一性结论不可靠，需人工确认`,
    }
  }

  return {
    status: 'accepted',
    optional,
    reason:
      `${optional ? '可选' : '必选'}关系：匹配率 ${pct(metrics.matchRate)}` +
      ` / 唯一性 ${pct(metrics.keyUniqueness)} / 空值率 ${pct(metrics.nullRate)}`,
  }
}
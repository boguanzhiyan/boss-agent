/**
 * 确定性关系发现 Engine（W2）。
 *
 * 边界（ADR-0010 §1 / 规范 §11）：
 * - 只用「结构描述 + 数据剖析」两类标准产物，**不出现任何具体表名、列名、业务实体名**；
 * - 命名只用于**生成候选与排序**，不得单独证明关系存在（规范 §3.1 / §5.2）；
 * - 硬门槛只认数据证据；结构证据决定「谁是合法的目标键」，数据证据决定「对不对得上」；
 * - 不确定性（needs_review / unverified）不自动发布，但必须带着指标与原因出现在结果里。
 *
 * 候选规则（规范 §5.2）：
 *   R1 声明外键
 *   R2 单列名匹配 → 目标表的**单列声明主键**
 *   R2b 命名令牌匹配（`X_id` / `X_no` / `X_key` → 名称含 X 的表）
 *   R3 复合键：源列组覆盖目标表的复合主键
 *   R4 值域匹配：源列非空去重值 ⊆ 目标单列主键取值（仅在 R1–R3 全部落空时兜底）
 *
 * 为什么必须有「目标列组 = 目标的声明主键」这一结构门槛：
 * W2 实测（ERP 黄金数据集）中，只靠「同名列 + 数据对得上」会产出 44 条 accepted，
 * 其中绝大多数是反向或巧合的假关系（明细表的非键列反过来指向主表主键、两个
 * bigint 自增 id 数值恰巧重叠）。加上结构门槛后降到 17 条，且全部是真实关系。
 * 数据证据能证明「值对得上」，只有结构证据能证明「这一列承担的是引用职责」。
 */
import type { SchemaColumn, SchemaSnapshot, SchemaTable } from '@boss-agent/connector-core'
import {
  DEFAULT_SPARSE_REFERENCE_POLICY,
  DRAFT_THRESHOLDS,
  buildRateStatements,
  classifyRelationship,
  computeRateMetrics,
  type RateDecision,
  type RateMetrics,
  type RateThresholds,
  type SqlDialect,
  type SparseReferencePolicy,
} from './rate-metrics.js'

/** 探针：一条只读语句 → 首行。实现方负责只读校验与超时。 */
export type EngineProfiler = (statement: string) => Promise<Record<string, unknown> | null>

/**
 * 探针预算上限（R13，主用户 2026-11-24 授权值）：
 * - `maxStatements`：单次发现**唯一语句**条数上限（重复语句不重复计费）；
 * - `statementTimeoutMs`：单条探针时限。权威中断在执行面（adapter 的
 *   statement_timeout/max_execution_time），引擎这层只是最后兜底——它超时后
 *   不再等待，并把该探针如实记为失败，绝不当作「查了但没有证据」。
 */
export interface ProbeBudgetLimits {
  readonly maxStatements?: number
  readonly statementTimeoutMs?: number
}

export const DEFAULT_PROBE_BUDGET: Required<ProbeBudgetLimits> = Object.freeze({
  maxStatements: 5_000,
  statementTimeoutMs: 3_000,
})

/** 预算执行情况（R13：已执行 / 失败 / 超预算必须分开计数，不得混成一个「未验证」）。 */
export interface ProbeBudgetSummary {
  readonly limit: number
  readonly statementTimeoutMs: number
  /** 已尝试的唯一语句数（含因超预算被拒的）。 */
  readonly uniqueStatements: number
  /** 真正执行并拿到回包的探针数。 */
  readonly executed: number
  /** 真正执行但失败（异常 / 超时 / 探针返回 null）的探针数。 */
  readonly failed: number
  /** 因预算耗尽而**未执行**的探针数。 */
  readonly overBudget: number
  readonly exhausted: boolean
  /** 值域候选阶段是否因预算耗尽而提前收尾（此时结论不覆盖全部值域候选）。 */
  readonly valueDomainIncomplete: boolean
}

/** 预算耗尽的哨兵：调用方据此区分「没跑」与「跑了没过」。 */
export class ProbeBudgetExhaustedError extends Error {
  constructor(limit: number) {
    super(`probe-budget-exhausted:${limit}`)
    this.name = 'ProbeBudgetExhaustedError'
  }
}

/** 引擎侧单条探针时限（兜底；不是数据面中断本身）。 */
export class ProbeDeadlineExceededError extends Error {
  constructor(timeoutMs: number) {
    super(`probe-deadline-exceeded:${timeoutMs}ms`)
    this.name = 'ProbeDeadlineExceededError'
  }
}

/** 探针预算账本：唯一语句去重、计数与耗尽判定集中在一处。 */
export class ProbeBudget {
  readonly limit: number
  readonly statementTimeoutMs: number
  private readonly seen = new Set<string>()
  executed = 0
  failed = 0
  overBudget = 0
  exhausted = false
  valueDomainIncomplete = false

  constructor(limits: ProbeBudgetLimits = {}) {
    const limit = Math.floor(limits.maxStatements ?? DEFAULT_PROBE_BUDGET.maxStatements)
    const timeout = Math.floor(limits.statementTimeoutMs ?? DEFAULT_PROBE_BUDGET.statementTimeoutMs)
    if (!Number.isSafeInteger(limit) || limit < 1) throw new Error('probe-budget-invalid:maxStatements')
    if (!Number.isSafeInteger(timeout) || timeout < 1) throw new Error('probe-budget-invalid:statementTimeoutMs')
    this.limit = limit
    this.statementTimeoutMs = timeout
  }

  get uniqueStatements(): number {
    return this.seen.size
  }

  /** 准入：新语句超过上限即抛哨兵（调用方必须显式标记超预算，不得静默跳过）。 */
  admit(statement: string): void {
    if (this.seen.has(statement)) return
    if (this.seen.size >= this.limit) {
      this.exhausted = true
      throw new ProbeBudgetExhaustedError(this.limit)
    }
    this.seen.add(statement)
  }

  summary(): ProbeBudgetSummary {
    return {
      limit: this.limit,
      statementTimeoutMs: this.statementTimeoutMs,
      uniqueStatements: this.uniqueStatements,
      executed: this.executed,
      failed: this.failed,
      overBudget: this.overBudget,
      exhausted: this.exhausted,
      valueDomainIncomplete: this.valueDomainIncomplete,
    }
  }
}

/** 把预算与时限套在探针外面：唯一语句计数、成败计数、超时兜底。 */
function withProbeBudget(profiler: EngineProfiler, budget: ProbeBudget): EngineProfiler {
  return async (statement) => {
    try {
      budget.admit(statement)
    } catch (error) {
      budget.overBudget += 1
      throw error
    }
    let timer: ReturnType<typeof setTimeout> | null = null
    try {
      const row = await Promise.race([
        profiler(statement),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new ProbeDeadlineExceededError(budget.statementTimeoutMs)), budget.statementTimeoutMs)
          timer.unref?.()
        }),
      ])
      if (row === null) budget.failed += 1
      else budget.executed += 1
      return row
    } catch (error) {
      budget.failed += 1
      throw error
    } finally {
      if (timer) clearTimeout(timer)
    }
  }
}

/** 候选来源规则。 */
export type CandidateRule = 'declared_fk' | 'same_key_name' | 'name_token' | 'composite_pk' | 'value_domain'

/** 一条关系候选（已绑定结构化证据）。 */
export interface RelationshipCandidate {
  readonly candidateId: string
  readonly sourceTable: string
  readonly sourceColumns: readonly string[]
  readonly targetTable: string
  /** 目标列组必须等于目标表的声明主键（结构门槛，生成阶段即保证）。 */
  readonly targetColumns: readonly string[]
  readonly rule: CandidateRule
  readonly evidence: readonly string[]
  /**
   * 证据强度。`value_only`＝只有值域包含关系、没有任何命名或结构指向。
   * 这类候选**不得自动 accepted**：`returns.batch_id`（外部批次系统）与
   * 自增行号 `lineNo` 的取值都能落进主键值域里，值域包含本身不证明引用职责。
   * `structural`（缺省）＝命名同列/令牌指向/声明外键/复合键覆盖。
   */
  readonly evidenceStrength?: 'structural' | 'value_only'
}

/** 候选 + 数据面指标 + 判定。 */
export interface RelationshipFinding {
  readonly candidate: RelationshipCandidate
  readonly metrics: RateMetrics
  readonly decision: RateDecision
  readonly cardinality: '1:1' | 'N:1'
}

/** 缺失业务维度（规范 §8）：检测到引用语义，但没有可指向的实体。 */
export interface MissingDimension {
  readonly column: string
  readonly table: string
  readonly detectedBy: 'naming'
  readonly suggestion: string
}

/** 引擎运行结果。所有被拦下的候选都要有去处，不得静默丢弃。 */
export interface DiscoveryResult {
  readonly accepted: readonly RelationshipFinding[]
  readonly needsReview: readonly RelationshipFinding[]
  readonly unverified: readonly RelationshipFinding[]
  readonly rejected: readonly RelationshipFinding[]
  readonly missingDimensions: readonly MissingDimension[]
  /** 生成阶段就被结构/类型拦下的候选（连探针都没跑）。 */
  readonly skipped: readonly { readonly candidateId: string; readonly reason: string }[]
  /**
   * 执行了但失败的探针（R13）：与 `skipped` 分开，避免「跑了失败」被读成
   * 「结构上就不可能」。原因里带分类码（超时/断连/语句被拒）。
   */
  readonly probeFailures: readonly { readonly candidateId: string; readonly reason: string }[]
  /** 因预算耗尽而**未执行**的候选（R13）：必须显式出现，不得伪装成 unverified。 */
  readonly overBudget: readonly { readonly candidateId: string; readonly reason: string }[]
  /** 本次发现的探针账本。`exhausted`/`valueDomainIncomplete` 为 true 时结论不完整。 */
  readonly budget: ProbeBudgetSummary
}

export interface EngineOptions {
  readonly thresholds: RateThresholds
  /** R4 值域兜底是否启用（默认启用）。 */
  readonly enableValueDomain?: boolean
  /**
   * 探针 SQL 方言。缺省时由 `snapshot.connectorKind` 推导（mysql → mysql，
   * sqlite → sqlite，其余 → postgres）。显式传入只用于离线回放与测试。
   */
  readonly dialect?: SqlDialect
  /**
   * 稀疏可选引用策略（默认 `DEFAULT_SPARSE_REFERENCE_POLICY` = 'review'，主用户
   * 2026-11-24 决策点 2 选 B）：'review' 时，空值率高但非空子集匹配率达标的
   * 关系降级为 needs_review（标记 optional）而不是 rejected；'strict' 恢复规范
   * §6 的全行口径。两种取值都不会让稀疏引用变成 accepted，因此不影响自动发布边界。
   */
  readonly sparseReferencePolicy?: SparseReferencePolicy
  /**
   * 探针预算（R13）：缺省 5,000 条唯一语句、单条 3 秒。大库（181 表 / 77k 探针）
   * 下必须封顶，否则发现过程的探针量与耗时都无上界。
   */
  readonly probeBudget?: ProbeBudgetLimits
}

export const DEFAULT_ENGINE_OPTIONS: EngineOptions = Object.freeze({ thresholds: DRAFT_THRESHOLDS })

// `*_by` 在本仓库与常见 ERP 里都是「谁做的/被谁占用」这类引用列（occupied_by、
// assigned_by），与 `_id` 同等对待；但它也可能是审计字段，因此只用于生成候选与
// 缺失维度提示，绝不可以单独证明关系。
const ID_LIKE = /(^id$|_id$|_no$|_key$|_by$)/u

/**
 * 标识符归一化（W3 通用性要求）：camelCase / PascalCase / snake_case → 小写 snake。
 *
 * 为什么必须有这一层：W2 的命名假设只认 snake_case（`ID_LIKE` 全是后缀形态），
 * 在零售库上 17/22 条真实关系连候选都没生成——`memberId`、`warehouseCode` 这类
 * 命名对整个引擎不可见。归一化只改变「用于生成候选与比对的形态」，候选里对外
 * 报告的仍是原始列名，不影响任何证据或 SQL。
 */
export const normalizeIdentifier = (name: string): string =>
  name
    .replace(/([a-z0-9])([A-Z])/gu, '$1_$2')
    .replace(/([A-Z]+)([A-Z][a-z])/gu, '$1_$2')
    .toLowerCase()

const isIdLike = (column: string): boolean => ID_LIKE.test(normalizeIdentifier(column))

/**
 * 「看起来像引用」的列（用于缺失维度提示）：id 形态 + `_code` 形态。
 * 真实业务库把外部维度写成 `channelCode` / `methodCode`，它们不是列类型意义上的
 * 键，但同样指向本库不存在的维度。只用于**提示**，不参与候选生成——`_code`
 * 太容易也是纯描述列（`statusCode`），不能当关系证据。
 */
const REFERENCE_LIKE = /(^id$|_id$|_no$|_key$|_by$|_code$)/u
const isReferenceLike = (column: string): boolean => REFERENCE_LIKE.test(normalizeIdentifier(column))

/**
 * 列类型分组。类型名按各数据库的实际 `data_type` 取值归一：
 * PG 的 `integer/bigint`、MySQL 的 `int/bigint/tinyint`、SQLite 的亲和类型名
 * 都落进同一组；`datetime/timestamp` 归入时间组（W3 前 MySQL 的 `int` 与
 * `datetime` 会掉进 `text` 组，把真实引用误判为「列类型不兼容」）。
 */
const typeGroup = (type: string): string => {
  if (/^(smallint|integer|int|bigint|tinyint|mediumint|numeric|decimal|real|double|float)/iu.test(type)) return 'number'
  if (/^(bool|bit)/iu.test(type)) return 'boolean'
  if (/^(time|date|datetime|timestamp|year)/iu.test(type)) return 'datetime'
  return 'text'
}

/** 目标表是否**只有**这一列当主键。 */
const singleColumnKey = (table: SchemaTable): string | null =>
  table.primaryKey.length === 1 ? table.primaryKey[0] : null

/** 两个列组是否完全相同（顺序无关）。 */
const sameColumnGroup = (left: readonly string[], right: readonly string[]): boolean => {
  if (left.length !== right.length) return false
  const a = [...left].sort().join('\u0000')
  const b = [...right].sort().join('\u0000')
  return a === b
}

/** 列组是否恰好等于目标表声明主键（顺序无关）。 */
export const isDeclaredKey = (table: SchemaTable, columns: readonly string[]): boolean =>
  sameColumnGroup(table.primaryKey, columns)

/**
 * 列组是否恰好等于目标表声明的 UNIQUE 约束（不含主键，顺序无关）。
 * 主用户 2026-11-24 裁决 1：UNIQUE 列可以作关系目标——真实零售库用业务键
 * （orderNo / memberNo）做外键目标，它们是 UNIQUE 而不是主键。快照没有这项
 * 证据时（旧快照）视为不存在。
 */
export const isDeclaredUniqueKey = (table: SchemaTable, columns: readonly string[]): boolean =>
  (table.uniqueKeys ?? []).some((group) => sameColumnGroup(group, columns))

/**
 * 可作为关系目标的单列键：声明主键 ∪ 声明 UNIQUE 列。
 *
 * 裁决 1 的边界：自增列即使声明了 UNIQUE 也不作为目标——它本身是行身份，
 * 把它当「业务键」会重新引入 W2 的同名自增 id 互指问题。
 */
const singleColumnKeys = (table: SchemaTable): string[] => {
  const keys = new Set<string>()
  const primary = singleColumnKey(table)
  if (primary) keys.add(primary)
  for (const group of table.uniqueKeys ?? []) {
    if (group.length !== 1) continue
    const column = table.columns.find((c) => c.name === group[0])
    if (column?.autoIncrement) continue
    keys.add(group[0]!)
  }
  return [...keys]
}

/** 只取声明 UNIQUE 的单列键（不含主键）：值域兜底跨表时用的目标列表。 */
const singleColumnUniqueKeys = (table: SchemaTable): string[] => {
  const primary = singleColumnKey(table)
  return singleColumnKeys(table).filter((key) => key !== primary)
}

const candidateIdOf = (
  sourceTable: string,
  sourceColumns: readonly string[],
  targetTable: string,
  targetColumns: readonly string[],
): string => `rel_${sourceTable}__${sourceColumns.join('_')}__${targetTable}__${targetColumns.join('_')}`

/**
 * 命名令牌是否指向这张表：完全相等、以 `_token` 结尾，或单复数仅差一个 `s`
 * （`order` ↔ `orders`、`production_orders`）。比对前两侧都做归一化，
 * 因此 `orderNo` / `OrderNo` / `order_no` 等价。单复数仍只做后缀比对，不猜词。
 */
const tokenMatchesTable = (token: string, tableName: string): boolean => {
  const table = normalizeIdentifier(tableName)
  return (
    table === token ||
    table.endsWith(`_${token}`) ||
    table.replace(/s$/u, '') === token ||
    table === `${token}s` ||
    table.endsWith(`_${token}s`)
  )
}

const columnOf = (table: SchemaTable, name: string) => table.columns.find((c) => c.name === name)

/**
 * 结构候选生成（R1–R3）。**不触达数据**，纯结构证据。
 * 所有产出的 `targetColumns` 都已验证等于目标表声明主键。
 */
export function buildStructuralCandidates(
  snapshot: SchemaSnapshot,
  skipped: { candidateId: string; reason: string }[] = [],
): RelationshipCandidate[] {
  const candidates = new Map<string, RelationshipCandidate>()
  const add = (candidate: RelationshipCandidate): void => {
    // 自引用（推荐人、父类目）是真实关系（主用户 2026-11-24 裁决 2：解除同表跳过）；
    // 唯一排除的是「源列就是目标键本身」——那是在把行身份当引用。
    if (
      candidate.sourceTable === candidate.targetTable &&
      sameColumnGroup(candidate.sourceColumns, candidate.targetColumns)
    ) return
    const typeMismatch = candidate.sourceColumns.find((column, index) => {
      const sourceColumn = columnOf(tableOf(snapshot, candidate.sourceTable), column)
      const targetColumn = columnOf(tableOf(snapshot, candidate.targetTable), candidate.targetColumns[index]!)
      if (!sourceColumn || !targetColumn) return true
      return typeGroup(sourceColumn.dataType) !== typeGroup(targetColumn.dataType)
    })
    if (typeMismatch) {
      skipped.push({
        candidateId: candidate.candidateId,
        reason: `列类型不兼容：${typeMismatch}`,
      })
      return
    }
    candidates.set(candidate.candidateId, candidate)
  }

  for (const source of snapshot.tables) {
    // R1：声明外键（结构证据最强，仍要过数据剖析）
    for (const fk of source.foreignKeys) {
      const target = snapshot.tables.find((t) => t.name === fk.referencedTable)
      if (!target || !(isDeclaredKey(target, fk.referencedColumns) || isDeclaredUniqueKey(target, fk.referencedColumns))) continue
      add({
        candidateId: candidateIdOf(source.name, fk.columns, target.name, fk.referencedColumns),
        sourceTable: source.name,
        sourceColumns: [...fk.columns],
        targetTable: target.name,
        targetColumns: [...fk.referencedColumns],
        rule: 'declared_fk',
        evidence: [`声明外键 ${fk.name}：${fk.columns.join(',')} → ${target.name}(${fk.referencedColumns.join(',')})`],
      })
    }

    // R3：源列组覆盖目标表的复合主键
    for (const target of snapshot.tables) {
      if (target.name === source.name || target.primaryKey.length < 2) continue
      if (!target.primaryKey.every((column) => source.columns.some((c) => c.name === column))) continue
      add({
        candidateId: candidateIdOf(source.name, target.primaryKey, target.name, target.primaryKey),
        sourceTable: source.name,
        sourceColumns: [...target.primaryKey],
        targetTable: target.name,
        targetColumns: [...target.primaryKey],
        rule: 'composite_pk',
        evidence: [`源表列组 ${target.primaryKey.join(',')} 与目标复合主键同名`],
      })
    }

    // R2 / R2b：单列 → 目标的单列声明键（主键或非自增 UNIQUE 列）
    //
    // 主用户 2026-11-24 裁决 3：同名列不再要求 id 形态。真实零售库的自然键
    // （sku / warehouseCode / categoryCode）不带 `_id/_no/_key` 后缀，W2 的
    // 门控让它们整类不可见；同名列本身已经是结构证据，数据面仍需通过门槛。
    // R2b（命名令牌指向表）仍只对 id 形态列生效——那是弱证据，不该扩散到任意列。
    for (const column of source.columns) {
      const normalizedColumn = normalizeIdentifier(column.name)
      for (const target of snapshot.tables) {
        for (const key of singleColumnKeys(target)) {
          const sameName = normalizeIdentifier(key) === normalizedColumn
          const token = normalizedColumn.replace(/(_id|_no|_key|_code)$/u, '')
          // R2b 是弱证据：只对「引用形态」的列（id / code 结尾）生成，命中必须是
          // 完整令牌指向表名（含单复数后缀），不做子串猜测。
          const referenceShaped = isIdLike(column.name) || normalizedColumn.endsWith('_code')
          const tokenHit = referenceShaped && token !== normalizedColumn && tokenMatchesTable(token, target.name)
          if (!sameName && !tokenHit) continue
          add({
            candidateId: candidateIdOf(source.name, [column.name], target.name, [key]),
            sourceTable: source.name,
            sourceColumns: [column.name],
            targetTable: target.name,
            targetColumns: [key],
            rule: sameName ? 'same_key_name' : 'name_token',
            evidence: [
              sameName
                ? `源列 ${column.name} 与目标键 ${target.name}.${key} 同名`
                : `源列 ${column.name} 的命名令牌 ${token} 指向表 ${target.name}`,
            ],
          })
        }
      }
    }
  }
  return [...candidates.values()]
}

const tableOf = (snapshot: SchemaSnapshot, name: string): SchemaTable => {
  const table = snapshot.tables.find((t) => t.name === name)
  if (!table) throw new Error(`engine-schema-table-missing:${name}`)
  return table
}

/** 跨表值域覆盖探测：一条语句最多比对的目标键数（限制 SQL 长度，仍保持「每列一条」量级）。 */
const VALUE_DOMAIN_KEYS_PER_STATEMENT = 20

/** 跨表值域兜底的一个候选目标：目标表的单列 UNIQUE 业务键。 */
interface ValueDomainTarget {
  readonly table: SchemaTable
  readonly key: string
}

/**
 * R4 值域兜底：源列非空去重值 ⊆ 目标单列键取值。
 * 只对**没有**结构候选的键列运行——结构证据已经能解释的引用，不再用数据巧合补一条。
 *
 * 目标键范围取决于源列形态（裁决 1 的边界）：
 * - id 形态列或自引用：只认目标**主键**（行身份或树形父指针）；
 * - 跨表的非 id `_code` 列：只认目标表的单列 **UNIQUE 业务键**。旧系统编码
 *   （`LegacyCustomerRef.CustCode` → `members.memberNo`）既没有 id 形态也没有
 *   命名令牌，能用的只有「非空值全部出现在别表业务键里」这一条值域证据；它的
 *   强度只有值域，profileCandidates 会把跨表值域证据封在 needs_review。
 * 不放开到任意列：jsonb/描述列会撞出无意义语句。
 */
export async function buildValueDomainCandidates(
  snapshot: SchemaSnapshot,
  structural: readonly RelationshipCandidate[],
  profiler: EngineProfiler,
  dialect: SqlDialect = 'postgres',
  skipped: { candidateId: string; reason: string }[] = [],
  budget?: ProbeBudget,
): Promise<RelationshipCandidate[]> {
  const covered = new Set(structural.map((c) => `${c.sourceTable}\u0000${c.sourceColumns.join(',')}`))
  const candidates: RelationshipCandidate[] = []

  const pushCandidate = (source: SchemaTable, column: SchemaColumn, target: SchemaTable, key: string): void => {
    candidates.push({
      candidateId: candidateIdOf(source.name, [column.name], target.name, [key]),
      sourceTable: source.name,
      sourceColumns: [column.name],
      targetTable: target.name,
      targetColumns: [key],
      rule: 'value_domain',
      evidence: [`源列 ${column.name} 的非空去重值全部出现在 ${target.name}.${key}`],
      evidenceStrength: 'value_only',
    })
  }

  try {
  for (const source of snapshot.tables) {
    for (const column of source.columns) {
      const idLike = isIdLike(column.name)
      // 非 id 形态的列只在 `_code` 形态下进入值域兜底：`product_categories.parentCode`
      // 这类树形引用、`LegacyCustomerRef.CustCode` 这类旧系统编码，既没有 id 形态
      // 也未必有令牌指向，但「非空值全部出现在某个声明键里」是足够具体的证据。
      // 不放开到任意列：jsonb/描述列会撞出无意义语句。
      const codeShaped = normalizeIdentifier(column.name).endsWith('_code')
      if (!idLike && !codeShaped) continue
      if (!idLike && source.primaryKey.includes(column.name)) continue
      if (covered.has(`${source.name}\u0000${column.name}`)) continue

      // ① 自引用与 id 形态列：目标只认主键，逐对探测。这两类的目标集合是「本表 + 各表主键」，
      // 规模是表数而不是「列 × 表」，且自引用还要做同行比对，没必要批量。
      for (const target of snapshot.tables) {
        const selfReference = target.name === source.name
        if (!idLike && !selfReference) continue
        // 自引用与 id 形态列只认主键。
        const targetKeys = [singleColumnKey(target)].filter((key): key is string => key !== null)
        for (const key of targetKeys) {
          // 自引用同样允许（裁决 2）：`members.referrerMemberId` 与
          // `product_categories.parentCode` 只能靠值域找到。排除的只有「列指向自身」。
          if (selfReference && key === column.name) continue
          const targetColumn = columnOf(target, key)
          if (!targetColumn || typeGroup(targetColumn.dataType) !== typeGroup(column.dataType)) continue
          const notExists =
            `NOT EXISTS (SELECT 1 FROM "${target.name}" t WHERE t."${key}" = d.value)`
          const missingExpr =
            dialect === 'postgres'
              ? `COUNT(*) FILTER (WHERE ${notExists})`
              : `SUM(CASE WHEN ${notExists} THEN 1 ELSE 0 END)`
          const row = await profiler(
            `SELECT COUNT(*) AS distinct_values,` +
            ` ${missingExpr} AS missing` +
            ` FROM (SELECT DISTINCT s."${column.name}" AS value FROM "${source.name}" s WHERE s."${column.name}" IS NOT NULL) d`,
          )
          // distinct_values = 0 时「子集」是空真（空表对任何目标都成立），不构成数据证据。
          if (!row || Number(row['missing'] ?? 0) !== 0 || Number(row['distinct_values'] ?? 0) === 0) continue
          const candidateId = candidateIdOf(source.name, [column.name], target.name, [key])
          // 自引用还要再排除一种「伪引用」：源列在**每一行非空值上都等于本表键本身**
          // （`production_orders.work_order_no` 与它自己的 `id` 同步拷贝）。这类列是
          // 冗余列/别名，值是键的副本，不是指向另一行的引用；值域子集检查对它必然通过，
          // 所以只能同行比对来识别。全部非空行都相等才判定为别名，阈值之外的
          // 「部分行指向自己」（树根自指）仍按引用处理。
          if (selfReference) {
            const sameRowExpr =
              dialect === 'postgres'
                ? `COUNT(*) FILTER (WHERE s."${column.name}" = s."${key}")`
                : `SUM(CASE WHEN s."${column.name}" = s."${key}" THEN 1 ELSE 0 END)`
            const aliasRow = await profiler(
              `SELECT COUNT(*) AS nonnull_rows, ${sameRowExpr} AS same_rows` +
              ` FROM "${source.name}" s WHERE s."${column.name}" IS NOT NULL`,
            )
            if (!aliasRow) {
              skipped.push({ candidateId, reason: '无法判断自引用列是否为冗余列（同行比对探针失败）' })
              continue
            }
            const nonnullRows = Number(aliasRow['nonnull_rows'] ?? 0)
            const sameRows = Number(aliasRow['same_rows'] ?? 0)
            if (nonnullRows > 0 && sameRows === nonnullRows) {
              skipped.push({
                candidateId,
                reason: `自引用列 ${column.name} 在全部 ${nonnullRows} 个非空行上都等于 ${source.name}.${key}（冗余列/别名），不构成引用关系`,
              })
              continue
            }
          }
          pushCandidate(source, column, target, key)
        }
      }

      // ② 跨表 `_code` 列：按数据覆盖剪枝。一条语句同时算出「源列去重值数」和它对每个
      // 目标 UNIQUE 业务键的覆盖数（EXISTS 在 SQL 侧做，口径与逐对子集检查完全一致），
      // 覆盖数 ≠ 去重值数即该目标被剪掉。探针量从「源列 × 目标键」降到「源列 × ⌈目标键/20⌉」，
      // 在接入大库时是可控的成长律；同时避免对每个键各发一条整列子查询。
      if (idLike) continue
      const crossTargets: ValueDomainTarget[] = snapshot.tables
        .filter((target) => target.name !== source.name)
        .flatMap((target) => singleColumnUniqueKeys(target).map((key) => ({ table: target, key })))
        .filter(({ table, key }) => {
          const targetColumn = columnOf(table, key)
          return targetColumn !== undefined && typeGroup(targetColumn.dataType) === typeGroup(column.dataType)
        })
      for (let offset = 0; offset < crossTargets.length; offset += VALUE_DOMAIN_KEYS_PER_STATEMENT) {
        const chunk = crossTargets.slice(offset, offset + VALUE_DOMAIN_KEYS_PER_STATEMENT)
        const coverage = chunk.map(({ table, key }, index) =>
          `SUM(CASE WHEN EXISTS (SELECT 1 FROM "${table.name}" t${index} WHERE t${index}."${key}" = d.value)` +
          ` THEN 1 ELSE 0 END) AS covered_${index}`,
        )
        const row = await profiler(
          `SELECT COUNT(*) AS distinct_values, ${coverage.join(', ')}` +
          ` FROM (SELECT DISTINCT s."${column.name}" AS value FROM "${source.name}" s WHERE s."${column.name}" IS NOT NULL) d`,
        )
        if (!row) continue
        const distinctValues = Number(row['distinct_values'] ?? 0)
        if (distinctValues === 0) continue
        chunk.forEach(({ table, key }, index) => {
          if (Number(row[`covered_${index}`] ?? 0) !== distinctValues) return
          pushCandidate(source, column, table, key)
        })
      }
    }
  }
  } catch (error) {
    // 预算耗尽（R13）：值域阶段提前收尾，并显式标记「值域候选未跑完」——
    // 不能把没跑的值域候选当作「没有值域关系」。
    if (error instanceof ProbeBudgetExhaustedError && budget) {
      budget.valueDomainIncomplete = true
      return candidates
    }
    throw error
  }
  return candidates
}

const cardinalityOf = (candidate: RelationshipCandidate, metrics: RateMetrics): '1:1' | 'N:1' => {
  // 源键在源侧是否唯一：源去重键数 == 源非空行数时源侧也是键。这里用空值率近似：
  // 空值率为 0 且源去重键数等于源行数 → 1:1；否则 N:1（目标键已由结构门槛保证唯一）。
  const sourceRows = metrics.sourceRows * (1 - metrics.nullRate)
  return metrics.distinctSourceKeys > 0 && Math.abs(sourceRows - metrics.distinctSourceKeys) < 0.5
    ? '1:1'
    : 'N:1'
}

/**
 * 同名自增键互指：`members.id` 与 `orders.id` 都是自增主键、名字相同，
 * 数据面必然 100% 「对得上」（值域互相覆盖），但它只说明两张表都用连续整数
 * 当行身份，不说明谁引用谁。主用户 2026-11-24 裁决 4：这类候选最高到
 * needs_review，交人工定方向，不得自动 accepted。
 */
const isAutoIncrementMutual = (
  snapshot: SchemaSnapshot,
  candidate: RelationshipCandidate,
): boolean => {
  if (candidate.sourceColumns.length !== 1) return false
  const source = columnOf(tableOf(snapshot, candidate.sourceTable), candidate.sourceColumns[0]!)
  const target = columnOf(tableOf(snapshot, candidate.targetTable), candidate.targetColumns[0]!)
  if (!source || !target) return false
  return (
    source.autoIncrement === true &&
    target.autoIncrement === true &&
    normalizeIdentifier(source.name) === normalizeIdentifier(target.name)
  )
}

/** 逐候选跑数据面指标并判定。 */
export async function profileCandidates(
  candidates: readonly RelationshipCandidate[],
  profiler: EngineProfiler,
  thresholds: RateThresholds,
  sparseReferencePolicy: SparseReferencePolicy = DEFAULT_SPARSE_REFERENCE_POLICY,
  dialect: SqlDialect = 'postgres',
  snapshot?: SchemaSnapshot,
  budget?: ProbeBudget,
): Promise<{
  findings: RelationshipFinding[]
  skipped: { candidateId: string; reason: string }[]
  probeFailures: { candidateId: string; reason: string }[]
  overBudget: { candidateId: string; reason: string }[]
}> {
  const findings: RelationshipFinding[] = []
  const skipped: { candidateId: string; reason: string }[] = []
  const probeFailures: { candidateId: string; reason: string }[] = []
  const overBudget: { candidateId: string; reason: string }[] = []
  for (let index = 0; index < candidates.length; index += 1) {
    const candidate = candidates[index]!
    const statements = buildRateStatements(
      candidate.sourceTable,
      candidate.targetTable,
      candidate.sourceColumns.map((column, index) => ({
        sourceColumn: column,
        targetColumn: candidate.targetColumns[index]!,
      })),
      dialect,
    )
    let metrics: RateMetrics | null
    try {
      metrics = computeRateMetrics({
        source: await profiler(statements.sourceSql),
        target: await profiler(statements.targetSql),
        match: await profiler(statements.matchSql),
        coverage: await profiler(statements.coverageSql),
      })
    } catch (error) {
      if (error instanceof ProbeBudgetExhaustedError) {
        // 预算耗尽（R13）：本条与后续候选**未执行**，逐条显式登记；绝不混进
        // unverified 当作「查了但没有结论」。
        const limit = budget?.limit ?? DEFAULT_PROBE_BUDGET.maxStatements
        for (const pending of candidates.slice(index)) {
          overBudget.push({
            candidateId: pending.candidateId,
            reason: `探针预算耗尽（上限 ${limit} 条唯一语句），本条关系未执行数据面校验；请缩小范围或提高预算后重跑，不得把本次结论当作完整结论`,
          })
        }
        break
      }
      // 执行失败（超时/断连/语句被拒）：与「结构上不可能」分开登记。
      probeFailures.push({
        candidateId: candidate.candidateId,
        reason: `数据面探针执行失败：${error instanceof Error ? error.message : String(error)}`,
      })
      continue
    }
    if (!metrics) {
      skipped.push({ candidateId: candidate.candidateId, reason: '数据面探针失败，无法取得校验率' })
      continue
    }
    let decision = classifyRelationship(metrics, thresholds, sparseReferencePolicy)
    if (
      decision.status === 'accepted' &&
      candidate.evidenceStrength === 'value_only' &&
      candidate.sourceTable !== candidate.targetTable
    ) {
      // 只有值域证据、没有命名/结构指向：可以「对得上」，但不能自动发布。
      decision = {
        status: 'needs_review',
        optional: decision.optional,
        reason:
          `仅值域证据（非空去重值全部出现在 ${candidate.targetTable}.${candidate.targetColumns.join(',')}），` +
          '没有命名或结构指向证明该列承担引用职责；数据面对得上也不足以自动发布，需人工确认',
      }
    }
    if (decision.status === 'accepted' && snapshot && isAutoIncrementMutual(snapshot, candidate)) {
      decision = {
        status: 'needs_review',
        optional: decision.optional,
        reason:
          `同名自增键互指（${candidate.sourceTable}.${candidate.sourceColumns[0]} ↔ ` +
          `${candidate.targetTable}.${candidate.targetColumns[0]}）：数据面必然对得上，` +
          '但方向不可由数据确定，需人工裁决（主用户 2026-11-24 裁决 4）',
      }
    }
    findings.push({
      candidate,
      metrics,
      decision,
      cardinality: cardinalityOf(candidate, metrics),
    })
  }
  return { findings, skipped, probeFailures, overBudget }
}

/**
 * 竞争消解：同一源键组指向多张目标表时，不许「谁排第一就发谁」。
 * 排序依据（规范 §5.3）：匹配率 → 目标键空间（主数据表覆盖更广）→ 覆盖率。
 * 前三项仍并列 → 全部降级为 needs_review，交 Owner 裁决。
 */
export function resolveCompetition(findings: readonly RelationshipFinding[]): RelationshipFinding[] {
  const groups = new Map<string, RelationshipFinding[]>()
  for (const finding of findings) {
    const key = `${finding.candidate.sourceTable}\u0000${finding.candidate.sourceColumns.join(',')}`
    const list = groups.get(key) ?? []
    list.push(finding)
    groups.set(key, list)
  }
  const resolved: RelationshipFinding[] = []
  for (const list of groups.values()) {
    const accepted = list.filter((f) => f.decision.status === 'accepted')
    const others = list.filter((f) => f.decision.status !== 'accepted')
    if (accepted.length <= 1) {
      resolved.push(...list)
      continue
    }
    const score = (f: RelationshipFinding): number[] => [
      f.metrics.matchRate,
      f.metrics.distinctTargetKeys,
      f.metrics.sourceCoverage,
    ]
    const sorted = [...accepted].sort((a, b) => {
      const sa = score(a)
      const sb = score(b)
      for (let i = 0; i < sa.length; i += 1) {
        if (sb[i]! !== sa[i]!) return sb[i]! - sa[i]!
      }
      return 0
    })
    const best = score(sorted[0]!)
    const tied = sorted.filter((f) => score(f).every((value, index) => value === best[index]))
    if (tied.length > 1) {
      // 无法区分 → 全部降级，不自动择一（规范 §5.3 第 4 条）
      for (const finding of sorted) {
        resolved.push({
          ...finding,
          decision: {
            status: 'needs_review',
            optional: finding.decision.optional,
            reason: `同源键组命中 ${sorted.length} 张目标表且无法排序区分，需人工裁决`,
          },
        })
      }
      continue
    }
    resolved.push(tied[0]!)
    for (const loser of sorted.slice(1)) {
      resolved.push({
        ...loser,
        decision: {
          status: 'rejected',
          optional: loser.decision.optional,
          reason: `同一源键组已有更优目标 ${tied[0]!.candidate.targetTable}（匹配率/键空间/覆盖率更优），本条让位`,
        },
      })
    }
    resolved.push(...others)
  }
  return resolved
}

/** 缺失业务维度：id 形态的列，既没有结构候选认可、也没有任何未拒绝的候选指向。 */
export function detectMissingDimensions(
  snapshot: SchemaSnapshot,
  findings: readonly RelationshipFinding[],
): MissingDimension[] {
  const satisfied = new Set<string>()
  for (const finding of findings) {
    if (finding.decision.status === 'rejected') continue
    // 复合键候选一次覆盖多列：逐列登记，避免 batch_no 这类键列被误报成「缺失维度」。
    for (const column of finding.candidate.sourceColumns) {
      satisfied.add(`${finding.candidate.sourceTable}\u0000${column}`)
    }
  }
  const missing: MissingDimension[] = []
  for (const table of snapshot.tables) {
    for (const column of table.columns) {
      if (!isReferenceLike(column.name)) continue
      if (satisfied.has(`${table.name}\u0000${column.name}`)) continue
      // 本表主键（含复合主键的成员列）不是「引用别人的维度」。
      if (table.primaryKey.includes(column.name)) continue
      // 本表声明 UNIQUE 的列是「别人指向它」的业务键（orderNo / memberNo），
      // 不是它指向别人；当成缺失维度会把表自己的键报成缺失。
      if ((table.uniqueKeys ?? []).some((group) => group.includes(column.name))) continue
      // 裸 `id` 是行身份而不是引用：没有声明主键的自增表（迁移前的历史表）常见这种形态，
      // 把它当缺失维度会让报告淹没在噪声里。归一化后判断，`Id` / `ID` 同样跳过。
      if (normalizeIdentifier(column.name) === 'id') continue
      missing.push({
        column: `${table.name}.${column.name}`,
        table: table.name,
        detectedBy: 'naming',
        suggestion: '确认该列引用的业务维度是否存在于本库；缺失时建议接入主数据或补充字典',
      })
    }
  }
  return missing
}

/** 由快照的连接类型推导探针 SQL 方言（不依赖任何表名/库名）。 */
export const dialectOfConnector = (kind: SchemaSnapshot['connectorKind']): SqlDialect =>
  kind === 'mysql' ? 'mysql' : kind === 'sqlite' ? 'sqlite' : 'postgres'

/** 一步到位：结构候选 →（可选）值域兜底 → 数据剖析 → 竞争消解 → 缺失维度。 */
export async function discoverRelationships(
  snapshot: SchemaSnapshot,
  profiler: EngineProfiler,
  options: EngineOptions = DEFAULT_ENGINE_OPTIONS,
): Promise<DiscoveryResult> {
  const skipped: { candidateId: string; reason: string }[] = []
  const dialect = options.dialect ?? dialectOfConnector(snapshot.connectorKind)
  // R13：探针账面集中在预算层——唯一语句去重、单条时限兜底、成败/超预算分开计数。
  const budget = new ProbeBudget(options.probeBudget)
  const countedProfiler = withProbeBudget(profiler, budget)
  const structural = buildStructuralCandidates(snapshot, skipped)
  const candidates = options.enableValueDomain === false
    ? structural
    : [...structural, ...await buildValueDomainCandidates(snapshot, structural, countedProfiler, dialect, skipped, budget)]
  const { findings: profiled, skipped: probeSkipped, probeFailures, overBudget } = await profileCandidates(
    candidates,
    countedProfiler,
    options.thresholds,
    options.sparseReferencePolicy ?? DEFAULT_SPARSE_REFERENCE_POLICY,
    dialect,
    snapshot,
    budget,
  )
  skipped.push(...probeSkipped)
  const findings = resolveCompetition(profiled)
  const byStatus = (status: string): RelationshipFinding[] => findings.filter((f) => f.decision.status === status)
  return {
    accepted: byStatus('accepted'),
    needsReview: byStatus('needs_review'),
    unverified: byStatus('unverified'),
    rejected: byStatus('rejected'),
    missingDimensions: detectMissingDimensions(snapshot, findings),
    skipped,
    probeFailures,
    overBudget,
    budget: budget.summary(),
  }
}
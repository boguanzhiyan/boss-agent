/**
 * 阶段 2 结构化数据查询契约与静态校验。
 *
 * 模型只提交业务实体、已发布字段、固定操作符和分页参数；SQL、物理表列、
 * DataScope 与预算全部由服务端解析。本模块只做纯校验和编译，不访问存储。
 */
import type { SqlDialect } from '@boss-agent/contracts'

export type StructuredQueryErrorCode =
  | 'ontology-field-denied'
  | 'field-operation-denied'
  | 'query-plan-denied'
  | 'query-budget-exceeded'
  | 'ontology-version-conflict'
  | 'connection-not-found'
  | 'data-scope-not-configured'
  | 'scope-mode-not-supported'
  | 'scope-property-not-published'
  | 'scope-values-invalid'
  | 'ontology-version-stale'
  | 'validation-failed'

/**
 * 问数失败的分层归因（打磨方案 1c）。用于把一次问数失败定位到
 * 发现/映射层、计划编译层或执行层，供黄金集断言与排障使用；
 * 只做纯映射，不改变任何判定语义。
 */
export type StructuredQueryStage = 'authorization' | 'discovery' | 'plan-compile' | 'execution' | 'empty-result'

const CODE_STAGES: Record<StructuredQueryErrorCode, StructuredQueryStage> = {
  'connection-not-found': 'discovery',
  'ontology-field-denied': 'discovery',
  'ontology-version-stale': 'discovery',
  'data-scope-not-configured': 'discovery',
  'scope-mode-not-supported': 'discovery',
  'scope-property-not-published': 'discovery',
  'scope-values-invalid': 'discovery',
  'field-operation-denied': 'plan-compile',
  'query-plan-denied': 'plan-compile',
  'query-budget-exceeded': 'plan-compile',
  'ontology-version-conflict': 'plan-compile',
  'validation-failed': 'plan-compile',
}

export function stageForCode(code: StructuredQueryErrorCode): StructuredQueryStage {
  return CODE_STAGES[code] ?? 'plan-compile'
}

export class StructuredQueryError extends Error {
  /** 分层归因：失败发生在哪一层（发现/映射、计划编译）。 */
  readonly stage: StructuredQueryStage

  constructor(
    readonly code: StructuredQueryErrorCode,
    message: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message)
    this.name = 'StructuredQueryError'
    this.stage = stageForCode(code)
  }
}

export const QUERY_AGGREGATES = ['count', 'sum', 'avg', 'min', 'max'] as const
export const QUERY_OPERATORS = ['eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'in', 'between', 'isNull', 'isNotNull'] as const
export const QUERY_DIRECTIONS = ['asc', 'desc'] as const

export type QueryAggregate = typeof QUERY_AGGREGATES[number]
export type QueryFilterOperator = typeof QUERY_OPERATORS[number]
export type QueryDirection = typeof QUERY_DIRECTIONS[number]
export type QueryScalar = null | number | string | boolean

export interface StructuredQueryMetric {
  readonly field: string
  readonly aggregate: QueryAggregate
  readonly alias?: string
}

export interface StructuredQueryFilter {
  readonly field: string
  readonly operator: QueryFilterOperator
  readonly value?: QueryScalar | readonly QueryScalar[]
}

export interface StructuredQueryTimeRange {
  readonly field: string
  readonly from: string
  readonly to: string
  readonly inclusive?: readonly [boolean, boolean]
}

export interface StructuredQueryOrderBy {
  readonly metricIndex?: number
  readonly groupIndex?: number
  readonly direction: QueryDirection
}

export interface StructuredQuery {
  readonly entity: string
  readonly metrics: readonly StructuredQueryMetric[]
  readonly groupBy?: readonly string[]
  readonly timeRange?: StructuredQueryTimeRange
  readonly filters?: readonly StructuredQueryFilter[]
  readonly orderBy?: readonly StructuredQueryOrderBy[]
  readonly limit: number
  readonly offset?: number
}

export interface StructuredQueryField {
  readonly name: string
  readonly column: string
  readonly physicalType: string
  readonly selectable: boolean
  readonly filterable: boolean
  readonly groupable: boolean
  readonly aggregatable: boolean
  readonly sortable: boolean
  readonly detailVisible: boolean
}

export interface StructuredQueryEntity {
  readonly entity: string
  readonly table: string
  readonly scopeField: string
  /** 行级范围字段的物理列名；缺省时沿用 scopeField。 */
  readonly scopeColumn?: string
  readonly fields: readonly StructuredQueryField[]
}

export interface StructuredQueryBudget {
  readonly maxLimit: number
  readonly maxOffset: number
  readonly maxTimeSpanMs: number
  readonly maxFilterValues: number
  readonly maxOrderTerms: number
  readonly timeoutMs: number
}

export const DEFAULT_QUERY_BUDGET: StructuredQueryBudget = Object.freeze({
  maxLimit: 1000,
  maxOffset: 100_000,
  maxTimeSpanMs: 366 * 24 * 60 * 60 * 1000,
  maxFilterValues: 200,
  maxOrderTerms: 5,
  timeoutMs: 10_000,
})

export interface CompiledStructuredQuery {
  readonly text: string
  readonly params: readonly QueryScalar[]
  readonly outputColumns: readonly string[]
}

const IDENT = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/u
const TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/u
const NUMERIC_TYPE = /^(?:tinyint|smallint|mediumint|int|integer|bigint|decimal|numeric|float|double|real)\b/iu
const TEMPORAL_TYPE = /^(?:date|datetime|timestamp|time)\b/iu
const SCOPE_VALUE = /^[A-Za-z0-9._:-]{1,128}$/u
const SQL_FRAGMENT = /(--|\/\*|\*\/|;|\bSELECT\b|\bFROM\b|\bWHERE\b|\bJOIN\b|\bUNION\b|\bDROP\b|\bINSERT\b|\bUPDATE\b|\bDELETE\b|\bEXEC\b|\bCALL\b)/iu

const AGGREGATE_SQL: Record<QueryAggregate, (quoted: string) => string> = {
  count: () => 'COUNT(*)',
  sum: column => `SUM(${column})`,
  avg: column => `AVG(${column})`,
  min: column => `MIN(${column})`,
  max: column => `MAX(${column})`,
}

const FILTER_SQL: Record<Exclude<QueryFilterOperator, 'isNull' | 'isNotNull'>, string> = {
  eq: '=',
  neq: '<>',
  gt: '>',
  gte: '>=',
  lt: '<',
  lte: '<=',
  in: 'IN',
  between: 'BETWEEN',
}

function deny(code: StructuredQueryErrorCode, message: string, details?: Record<string, unknown>): never {
  throw new StructuredQueryError(code, message, details)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function ident(value: unknown, code: StructuredQueryErrorCode, message: string): string {
  if (typeof value !== 'string' || !IDENT.test(value) || SQL_FRAGMENT.test(value)) deny(code, message)
  return value
}

function alias(value: unknown, fallback: string): string {
  if (value === undefined) return fallback
  if (typeof value !== 'string' || value.length === 0 || value.length > 64
    || !/^[\p{L}\p{N}_]+$/u.test(value) || SQL_FRAGMENT.test(value)) {
    deny('query-plan-denied', '展示别名含有非法字符。')
  }
  return value
}

function scalar(value: unknown): QueryScalar {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return value
  if (typeof value === 'number' && Number.isFinite(value)) return value
  deny('query-plan-denied', '过滤值必须是简单标量。')
}

function numeric(value: unknown, code: StructuredQueryErrorCode, message: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) deny(code, message)
  return value
}

function normalizedTime(value: unknown): number {
  if (typeof value !== 'string' || !TIME.test(value)) {
    deny('query-plan-denied', '时间必须使用带时区且包含秒的 ISO 时间。')
  }
  const time = Date.parse(value)
  if (!Number.isFinite(time)) deny('query-plan-denied', '时间格式无法解析。')
  return time
}

function fieldOf(spec: StructuredQueryEntity, name: unknown): StructuredQueryField {
  const key = ident(name, 'ontology-field-denied', '字段必须来自已发布的能力目录。')
  const field = spec.fields.find(item => item.name === key)
  if (!field) deny('ontology-field-denied', '字段不在当前连接已发布的能力目录。')
  return field
}

function requireFieldOperation(field: StructuredQueryField, operation: 'selectable' | 'detailVisible'): void {
  if (field[operation] !== true) {
    deny('field-operation-denied', `该字段不允许用于${operation === 'selectable' ? '返回' : '明细查看'}。`)
  }
}

function requireOperation(field: StructuredQueryField, operation: keyof StructuredQueryField, message: string): void {
  if (field[operation] !== true) deny('field-operation-denied', message)
}

/**
 * 静态校验结构化查询并编译为参数化单 SELECT。
 * 表列均来自受控 spec；模型输入只影响白名单字段、固定操作符和参数值。
 */
export function compileStructuredQuery(
  input: StructuredQuery,
  spec: StructuredQueryEntity,
  scopes: readonly string[],
  dialect: SqlDialect,
  budget: StructuredQueryBudget = DEFAULT_QUERY_BUDGET,
): CompiledStructuredQuery {
  if (!isRecord(input)) deny('query-plan-denied', '查询计划格式非法。')
  // 查询计划是闭合白名单。跨连接关联等未知字段必须拒绝，避免被静默忽略后
  // 返回本连接数据，误导用户以为关联已经生效。
  const allowed = new Set([
    'entity', 'metrics', 'groupBy', 'timeRange', 'filters', 'orderBy', 'limit', 'offset',
  ])
  for (const key of Object.keys(input)) {
    if (!allowed.has(key)) deny('query-plan-denied', `查询计划包含不支持的字段：${key}。`)
  }
  const entity = ident(input.entity, 'ontology-field-denied', '实体必须来自已发布的能力目录。')
  if (entity !== spec.entity) deny('ontology-field-denied', '实体与当前连接能力目录不一致。')
  if (typeof spec.table !== 'string' || spec.table.split('.').some(part => !IDENT.test(part))) {
    deny('query-plan-denied', '实体物理映射非法。')
  }
  if (!IDENT.test(spec.scopeField) || !spec.fields.some(field => field.name === spec.scopeField)) {
    deny('query-plan-denied', '实体缺少已登记的数据范围字段。')
  }
  if (!Array.isArray(scopes) || scopes.length === 0
    || scopes.some(scope => typeof scope !== 'string' || !SCOPE_VALUE.test(scope))) {
    deny('query-plan-denied', '数据范围由服务端解析，当前查询没有有效范围。')
  }

  const metrics = input.metrics
  const groupBy = input.groupBy ?? []
  const filters = input.filters ?? []
  const orderBy = input.orderBy ?? []
  const limit = numeric(input.limit, 'query-budget-exceeded', 'limit 必须是整数。')
  const offset = input.offset === undefined ? 0 : numeric(input.offset, 'query-budget-exceeded', 'offset 必须是整数。')
  if (limit < 1 || limit > budget.maxLimit) deny('query-budget-exceeded', `返回行数上限为 ${budget.maxLimit}。`)
  if (offset < 0 || offset > budget.maxOffset) deny('query-budget-exceeded', `分页偏移上限为 ${budget.maxOffset}。`)
  if (!Array.isArray(metrics) || metrics.length === 0 || metrics.length > 20) {
    deny('query-plan-denied', '查询至少需要一个指标，最多 20 个。')
  }
  if (!Array.isArray(groupBy) || groupBy.length > 20) deny('query-plan-denied', '分组字段数量非法。')
  if (!Array.isArray(filters) || filters.length > 50) deny('query-plan-denied', '过滤条件数量非法。')
  if (!Array.isArray(orderBy) || orderBy.length > budget.maxOrderTerms) deny('query-plan-denied', '排序条件数量非法。')

  const quotedTable = spec.table.split('.').map(part => dialect.quoteIdent(part)).join('.')
  const params: QueryScalar[] = []
  const where: string[] = []
  const quote = (column: string): string => {
    if (!IDENT.test(column)) deny('query-plan-denied', '物理列映射非法。')
    return dialect.quoteIdent(column)
  }

  for (const filter of filters) {
    if (!isRecord(filter)) deny('query-plan-denied', '过滤条件格式非法。')
    const field = fieldOf(spec, filter.field)
    requireOperation(field, 'filterable', '该字段不允许用于过滤。')
    if (!QUERY_OPERATORS.includes(filter.operator as QueryFilterOperator)) {
      deny('query-plan-denied', '过滤操作符不在白名单。')
    }
    const operator = filter.operator as QueryFilterOperator
    const column = quote(field.column)
    if (operator === 'isNull' || operator === 'isNotNull') {
      where.push(`${column} IS ${operator === 'isNull' ? '' : 'NOT '}NULL`)
      continue
    }
    if (operator === 'in') {
      if (!Array.isArray(filter.value) || filter.value.length === 0
        || filter.value.length > budget.maxFilterValues) {
        deny('query-budget-exceeded', `IN 过滤最多 ${budget.maxFilterValues} 个值。`)
      }
      const values = filter.value.map(scalar)
      const placeholders = values.map((value) => {
        params.push(value)
        return dialect.placeholder(params.length)
      })
      where.push(`${column} IN (${placeholders.join(', ')})`)
      continue
    }
    if (operator === 'between') {
      if (!Array.isArray(filter.value) || filter.value.length !== 2) {
        deny('query-plan-denied', 'between 过滤必须提供两个边界值。')
      }
      const [from, to] = filter.value.map(scalar)
      params.push(from!, to!)
      where.push(`${column} BETWEEN ${dialect.placeholder(params.length - 1)} AND ${dialect.placeholder(params.length)}`)
      continue
    }
    const value = scalar(filter.value)
    if (value === null) deny('query-plan-denied', '等值过滤不接受 null；请使用 isNull。')
    params.push(value)
    where.push(`${column} ${FILTER_SQL[operator as Exclude<QueryFilterOperator, 'in' | 'between' | 'isNull' | 'isNotNull'>]} ${dialect.placeholder(params.length)}`)
  }

  if (input.timeRange !== undefined) {
    if (!isRecord(input.timeRange)) deny('query-plan-denied', '时间范围格式非法。')
    const field = fieldOf(spec, input.timeRange.field)
    requireOperation(field, 'filterable', '该时间字段不允许用于过滤。')
    if (!TEMPORAL_TYPE.test(field.physicalType)) deny('field-operation-denied', '该字段不是已登记的日期时间字段。')
    const from = normalizedTime(input.timeRange.from)
    const to = normalizedTime(input.timeRange.to)
    if (from > to) deny('query-plan-denied', '时间范围起点晚于终点。')
    if (to - from > budget.maxTimeSpanMs) deny('query-budget-exceeded', '时间范围超过允许跨度。')
    const inclusive = input.timeRange.inclusive ?? [true, true]
    if (!Array.isArray(inclusive) || inclusive.length !== 2
      || typeof inclusive[0] !== 'boolean' || typeof inclusive[1] !== 'boolean') {
      deny('query-plan-denied', '时间闭区间配置非法。')
    }
    const column = quote(field.column)
    params.push(input.timeRange.from as string, input.timeRange.to as string)
    const left = `${column} ${inclusive[0] ? '>=' : '>'} ${dialect.placeholder(params.length - 1)}`
    const right = `${column} ${inclusive[1] ? '<=' : '<'} ${dialect.placeholder(params.length)}`
    where.push(`(${left} AND ${right})`)
  }

  const scopePlaceholders = scopes.map((scope) => {
    params.push(scope)
    return dialect.placeholder(params.length)
  })
  where.push(`${quote(spec.scopeColumn ?? spec.scopeField)} IN (${scopePlaceholders.join(', ')})`)

  const selectParts: string[] = []
  const outputColumns: string[] = []
  for (const group of groupBy) {
    const field = fieldOf(spec, group)
    requireFieldOperation(field, 'selectable')
    requireOperation(field, 'groupable', '该字段不允许用于分组。')
    const aliasName = alias(undefined, field.name)
    selectParts.push(`${quote(field.column)} AS ${dialect.quoteIdent(aliasName)}`)
    outputColumns.push(aliasName)
  }

  const seenAliases = new Set<string>(outputColumns)
  for (const [index, metric] of metrics.entries()) {
    if (!isRecord(metric)) deny('query-plan-denied', '指标格式非法。')
    if (!QUERY_AGGREGATES.includes(metric.aggregate as QueryAggregate)) {
      deny('query-plan-denied', '聚合函数不在白名单。')
    }
    const aggregate = metric.aggregate as QueryAggregate
    let expression: string
    let metricField: StructuredQueryField
    if (aggregate === 'count') {
      metricField = fieldOf(spec, spec.scopeField)
      expression = AGGREGATE_SQL.count('')
    } else {
      metricField = fieldOf(spec, metric.field)
      requireFieldOperation(metricField, 'selectable')
      requireOperation(metricField, 'aggregatable', '该字段不允许用于聚合。')
      if (!NUMERIC_TYPE.test(metricField.physicalType)) deny('field-operation-denied', '该字段的物理类型不支持数值聚合。')
      expression = AGGREGATE_SQL[aggregate](quote(metricField.column))
    }
    const aliasName = alias(metric.alias, `${aggregate}_${index + 1}`)
    if (seenAliases.has(aliasName)) deny('query-plan-denied', '展示别名重复。')
    seenAliases.add(aliasName)
    selectParts.push(`${expression} AS ${dialect.quoteIdent(aliasName)}`)
    outputColumns.push(aliasName)
  }

  const orderParts: string[] = []
  for (const term of orderBy) {
    if (!isRecord(term) || !QUERY_DIRECTIONS.includes(term.direction as QueryDirection)) {
      deny('query-plan-denied', '排序条件格式非法。')
    }
    const direction = term.direction === 'desc' ? 'DESC' : 'ASC'
    if (term.metricIndex !== undefined) {
      const index = numeric(term.metricIndex, 'query-plan-denied', '排序指标下标非法。')
      const name = outputColumns[groupBy.length + index]
      if (index < 0 || index >= metrics.length || name === undefined) {
        deny('query-plan-denied', '排序指标下标越界。')
      }
      const fieldName = metrics[index]!.field
      const field = fieldOf(spec, fieldName)
      requireOperation(field, 'sortable', '该指标字段不允许用于排序。')
      orderParts.push(`${dialect.quoteIdent(name)} ${direction}`)
      continue
    }
    if (term.groupIndex !== undefined) {
      const index = numeric(term.groupIndex, 'query-plan-denied', '排序分组下标非法。')
      const name = outputColumns[index]
      if (index < 0 || index >= groupBy.length || name === undefined) {
        deny('query-plan-denied', '排序分组下标越界。')
      }
      const field = fieldOf(spec, groupBy[index]!)
      requireOperation(field, 'sortable', '该分组字段不允许用于排序。')
      orderParts.push(`${dialect.quoteIdent(name)} ${direction}`)
      continue
    }
    deny('query-plan-denied', '排序必须引用 metricIndex 或 groupIndex。')
  }

  const groupSql = groupBy.length > 0 ? ` GROUP BY ${groupBy.map(name => quote(fieldOf(spec, name).column)).join(', ')}` : ''
  const orderSql = orderParts.length > 0 ? ` ORDER BY ${orderParts.join(', ')}` : ''
  const pageSql = dialect.page(limit, offset)
  const text = `SELECT ${selectParts.join(', ')} FROM ${quotedTable} WHERE ${where.join(' AND ')}${groupSql}${orderSql} ${pageSql}`
  // 语句只由固定模板与白名单标识符拼成；这里复核其只读单语句结构。
  const normalized = text.replaceAll('"', '`')
  if (!/^SELECT\s/i.test(normalized) || normalized.slice(0, -1).includes(';')
    || /--|\/\*|\*\//.test(normalized)
    || /\b(INSERT|UPDATE|DELETE|DROP|ALTER|CREATE|TRUNCATE|GRANT|REVOKE|EXEC(UTE)?|CALL|UNION|ATTACH|PRAGMA|LOAD_FILE|PG_SLEEP)\b/i.test(normalized)
    || (/\b(SELECT|FROM|WHERE|GROUP\s+BY|ORDER\s+BY|LIMIT|OFFSET)\s*\(\s*[A-Za-z]/i.test(normalized))) {
    deny('query-plan-denied', '查询计划未通过只读 SQL 静态校验。')
  }
  return { text, params, outputColumns }
}

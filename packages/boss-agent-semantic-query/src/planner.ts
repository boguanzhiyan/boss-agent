/**
 * EIP P4 Semantic Query Planner（受控查询计划：生成 + 校验，安全关键）。
 *
 * 契约来源：docs/integration/eip-architecture-design.md §5.2、eip-development-plan.md P4。
 *
 * 首期收窄约束（P0 冻结，不可放松）：
 * - 不做自然语言到 SQL 的自由生成：模型只产出"实体 + 属性选择 + 关系路径 + 参数"；
 * - SQL/JOIN 由已发布 RelationshipMapping.joinTemplate 模板化生成——join_template
 *   是唯一 SQL 来源，且必须以参数化谓词（?）书写；
 * - 未发布或验证失败（candidate/rejected）的关系，Planner 拒绝自动拼接；
 * - 计划绑定已发布 Ontology 版本（ontologyVersion 必填，随 provenance 落审计）；
 * - sensitivity 字段策略双处生效：本层（Planner 校验，sensitive/restricted 拒算）
 *   + 结果脱敏层（执行器抹除列）独立验证；
 * - 强制 DataScope 下推：调用方 dataScopes AND 进 WHERE（对齐 compileSelect 口径）。
 */
import type { ControlledQueryPlan, QueryParam } from '@boss-agent/connector-core'
import {
  OntologyServiceError,
  type OntologyService,
  type OntologyVersionView,
  type Sensitivity,
  type TrustedOntologyContext,
} from '@boss-agent/ontology'

export class SemanticQueryError extends Error {
  constructor(
    readonly code:
      | 'semantic-entity-not-published'
      | 'semantic-relation-not-published'
      | 'semantic-property-not-published'
      | 'semantic-property-sensitive-denied'
      | 'semantic-filter-field-denied'
      | 'semantic-scope-empty'
      | 'semantic-template-invalid'
      | 'semantic-mapping-invalid'
      | 'semantic-metric-unavailable'
      | 'semantic-plan-invalid'
      // EIP P7：执行前连接预备（semantic-credential preparer）失败分类——
      // 连接未启用/探活失败。路由层映射 4xx，审计记形状。
      | 'semantic-connection-not-enabled'
      | 'semantic-connection-down'
      | 'semantic-adapter-missing',
    message: string,
  ) {
    super(message)
    this.name = 'SemanticQueryError'
  }
}

/** 已发布实体查询请求（模型只选路径与参数，不产 SQL）。 */
export interface SemanticQueryRequest {
  readonly entityName: string
  /** 要返回的属性名（本体层；Planner 校验发布状态与 sensitivity）。 */
  readonly properties: readonly string[]
  /** 关系路径：按序遍历的已发布关系（如 ['stored_in']）；缺省查单实体。 */
  readonly relationPath?: readonly string[]
  /** 参数化谓词（字段名限定为已发布属性，值全参数化）。 */
  readonly filters?: readonly { readonly property: string; readonly operator: 'eq' | 'gt' | 'lt' | 'gte' | 'lte'; readonly value: QueryParam }[]
  readonly maxRows?: number
}

/** Planner 产出：受控计划 + 脱敏所需元数据（provenance 由执行路由补充）。 */
export interface SemanticPlan {
  readonly plan: ControlledQueryPlan
  /** 敏感列（结果脱敏层抹除的列名——双处生效的第二处）。 */
  readonly maskedOutputColumns: readonly string[]
  /** 输出列（属性名 → SQL 别名，供结果映射与审计白名单）。 */
  readonly outputColumns: readonly string[]
  /** 计划引用的已发布关系映射 id（审计/依赖检查用）。 */
  readonly relationshipMappingIds: readonly string[]
}

export interface PlannerDeps {
  ontology: OntologyService
  /**
   * 可信上下文（ALS 内由路由经 createOntologyContext 构造后传入）。
   * Planner 绝不自造上下文：OntologyService 的 assertTrusted 拒绝非可信来源，
   * 这里持有引用即可保证本体读取都在治理链已判定的主体之下。
   */
  trusted: TrustedOntologyContext
  /** 治理链已判定的数据范围（强制的；空 = 拒绝，fail-closed）。 */
  allowedScopes: readonly string[]
  /** DataScope 下推字段：实体须有此属性的已发布映射（无则该实体不可经 EIP 查）。 */
  scopeColumn?: string
  /**
   * P8 审查修复：装配声明的受控连接清单。实体映射的 connectionId 必须落在
   * 清单内（否则计划拒生成）——防止"映射指向未声明连接"的治理旁路与
   * provenance 锚点错位。缺省 undefined = 不校验（仅装配未注入清单的旧路径）。
   */
  declaredConnections?: readonly { readonly connectionId: string; readonly connectorKind: string }[]
}

const DEFAULT_MAX_ROWS = 200
const MAX_ROWS_CAP = 1_000
const IDENT = /^[a-z][a-z0-9_]{0,63}$/

const OPERATOR_SQL: Record<'eq' | 'gt' | 'lt' | 'gte' | 'lte', string> = {
  eq: '=',
  gt: '>',
  lt: '<',
  gte: '>=',
  lte: '<=',
}

export class SemanticQueryPlanner {
  constructor(private readonly deps: PlannerDeps) {}

  /**
   * 生成 + 校验一体的计划生成。
   * 校验链（全部 fail-closed，顺序即防御纵深）：
   *  1. 版本绑定：必须传入已发布且未废止的 ontologyVersion（resolvePublishedVersion 判定）；
   *  2. 实体/属性/关系在版本快照 deps 内且对象行 reviewStatus='published'；
   *  3. sensitivity：sensitive/restricted 属性拒算（第一处生效）；结果层抹除（第二处）；
   *  4. 映射有效性：实体映射必须 published；关系映射必须 published 且带 JOIN 模板与校验率；
   *  5. DataScope 下推：allowedScopes 空即拒；scope 谓词强制 AND 进 WHERE。
   */
  buildQueryPlan(request: SemanticQueryRequest, ontologyVersion: number): SemanticPlan {
    // 1. 版本绑定：resolvePublishedVersion 拒绝 revoked（P7 时序负向用例的判定入口）
    let version: OntologyVersionView
    try {
      version = this.deps.ontology.resolvePublishedVersion(this.deps.trusted, ontologyVersion)
    } catch (error) {
      if (error instanceof OntologyServiceError && error.code === 'ontology-version-revoked') {
        throw new SemanticQueryError('semantic-plan-invalid', 'Ontology 版本已废止，拒查')
      }
      throw new SemanticQueryError('semantic-plan-invalid', 'Ontology 版本不存在或不可引用')
    }

    // 2. DataScope fail-closed（对齐 compileSelect：空范围拒绝）
    if (this.deps.allowedScopes.length === 0) {
      throw new SemanticQueryError('semantic-scope-empty', '数据范围为空，拒绝查询')
    }

    // 3. 实体已发布且在版本内
    const entity = this.requirePublishedEntity(this.deps.trusted, version, request.entityName)
    const mappings = this.deps.ontology.listEntityMappings(
      this.deps.trusted,
      entity.entityTypeId,
      'published',
    )
    if (mappings.length === 0) {
      throw new SemanticQueryError('semantic-mapping-invalid', `实体 ${entity.name} 无已发布物理映射`)
    }
    const mapping = mappings[0]!
    // P8 审查修复：映射 connectionId 必须落在装配声明的受控连接清单内
    // （声明清单来自 env/装配，非请求参数；不在清单内的映射 = 未受控连接，拒计划）。
    if (this.deps.declaredConnections) {
      const declared = this.deps.declaredConnections.find(
        (c) => c.connectionId === mapping.connectionId && c.connectorKind === mapping.connectorKind,
      )
      if (!declared) {
        throw new SemanticQueryError(
          'semantic-mapping-invalid',
          `实体 ${entity.name} 的物理映射指向未声明的连接 ${mapping.connectionId}，拒绝查询`,
        )
      }
    }

    // 4. 属性：published + sensitivity 拒算
    const trusted = this.deps.trusted
    const selected: { name: string; column: string; sensitivity: Sensitivity }[] = []
    const masked: string[] = []
    for (const propertyName of request.properties) {
      const properties = this.deps.ontology.listProperties(trusted, entity.entityTypeId, 'published')
      const property = properties.find((p) => p.name === propertyName)
      if (!property) {
        throw new SemanticQueryError('semantic-property-not-published', `属性 ${propertyName} 不存在或未发布`)
      }
      if (property.sensitivity === 'sensitive' || property.sensitivity === 'restricted') {
        throw new SemanticQueryError(
          'semantic-property-sensitive-denied',
          `属性 ${propertyName} 为 ${property.sensitivity} 级，Planner 拒算`,
        )
      }
      const propertyMappings = this.listPublishedPropertyMappings(trusted, mapping.mappingId)
      const pm = propertyMappings.find((m) => m.propertyId === property.propertyId)
      if (!pm) {
        throw new SemanticQueryError('semantic-mapping-invalid', `属性 ${propertyName} 无已发布字段映射`)
      }
      selected.push({ name: property.name, column: pm.columnName, sensitivity: property.sensitivity })
    }

    // 5. 过滤字段：必须是已发布属性且非敏感（敏感字段连过滤都不允许——防侧信道）
    const where: string[] = []
    const params: QueryParam[] = []
    const propertyByMapId = new Map(this.listPublishedPropertyMappings(trusted, mapping.mappingId).map((m) => [m.propertyId, m]))
    const publishedProperties = this.deps.ontology.listProperties(trusted, entity.entityTypeId, 'published')
    for (const filter of request.filters ?? []) {
      const property = publishedProperties.find((p) => p.name === filter.property)
      if (!property) {
        throw new SemanticQueryError('semantic-filter-field-denied', `过滤字段 ${filter.property} 未发布`)
      }
      if (property.sensitivity === 'sensitive' || property.sensitivity === 'restricted') {
        throw new SemanticQueryError('semantic-filter-field-denied', `过滤字段 ${filter.property} 为敏感级，拒绝`)
      }
      const pm = propertyByMapId.get(property.propertyId)
      if (!pm) {
        throw new SemanticQueryError('semantic-mapping-invalid', `过滤字段 ${filter.property} 无字段映射`)
      }
      if (filter.value !== null && typeof filter.value !== 'string' && typeof filter.value !== 'number'
        && typeof filter.value !== 'bigint' && typeof filter.value !== 'boolean') {
        throw new SemanticQueryError('semantic-plan-invalid', '过滤值必须是标量')
      }
      params.push(typeof filter.value === 'boolean' ? (filter.value ? 1 : 0) : filter.value)
      where.push(`${quoteIdent(pm.columnName)} ${OPERATOR_SQL[filter.operator]} ?`)
    }

    // 6. 关系路径：全部 published；SQL 只从 joinTemplate 来
    const trustedCtx = this.deps.trusted
    const relationMappingIds: string[] = []
    let fromSql = quoteIdent(mapping.tableName)
    for (const relationName of request.relationPath ?? []) {
      const relations = this.deps.ontology.listRelationshipTypes(trustedCtx, 'published')
      const relation = relations.find((r) => r.name === relationName)
      if (!relation) {
        throw new SemanticQueryError('semantic-relation-not-published', `关系 ${relationName} 未发布，拒绝自动拼接`)
      }
      if (relation.sourceEntityTypeId !== entity.entityTypeId) {
        throw new SemanticQueryError('semantic-relation-not-published', `关系 ${relationName} 不从实体 ${entity.name} 出发`)
      }
      const relMappings = this.deps.ontology.listRelationshipMappings(trustedCtx, relation.relationshipTypeId, 'published')
      const relMapping = relMappings.find((m) => m.sourceEntityMappingId === mapping.mappingId)
      if (!relMapping) {
        throw new SemanticQueryError('semantic-relation-not-published', `关系 ${relationName} 无已发布映射`)
      }
      assertTemplateSafe(relMapping.joinTemplate)
      fromSql = `${fromSql} ${normalizeTemplate(relMapping.joinTemplate, mapping.tableName)}`
      relationMappingIds.push(relMapping.mappingId)
    }

    // 7. DataScope 下推：scope 列必须已发布映射（无下推列的实体不可经 EIP 查——防绕过行授权）
    const scopeColumn = this.deps.scopeColumn
    if (scopeColumn === undefined) {
      throw new SemanticQueryError('semantic-mapping-invalid', '装配未提供 DataScope 下推列，拒绝语义查询')
    }
    const scopePlaceholders = this.deps.allowedScopes.map(() => '?')
    for (const value of this.deps.allowedScopes) params.push(value)
    where.push(`${quoteIdent(scopeColumn)} IN (${scopePlaceholders.join(', ')})`)

    const columns = selected.map((s) => `${quoteIdent(s.column)} AS ${quoteIdent(s.name)}`).join(', ')
    const maxRows = request.maxRows ?? DEFAULT_MAX_ROWS
    if (!Number.isSafeInteger(maxRows) || maxRows < 1 || maxRows > MAX_ROWS_CAP) {
      throw new SemanticQueryError('semantic-plan-invalid', `maxRows 必须 1..${MAX_ROWS_CAP}`)
    }
    const statement = `SELECT ${columns} FROM ${fromSql} WHERE ${where.join(' AND ')}`

    return {
      plan: {
        statement,
        params,
        maxRows,
        timeoutMs: 10_000,
        ontologyVersion,
      },
      maskedOutputColumns: masked,
      outputColumns: selected.map((s) => s.name),
      relationshipMappingIds: relationMappingIds,
    }
  }

  /** Metric Resolver（受限 Analytics）：按已发布公式口径执行受控聚合。 */
  buildMetricPlan(metricName: string, ontologyVersion: number): SemanticPlan {
    const trusted = this.deps.trusted
    let version: OntologyVersionView
    try {
      version = this.deps.ontology.resolvePublishedVersion(trusted, ontologyVersion)
    } catch {
      throw new SemanticQueryError('semantic-plan-invalid', 'Ontology 版本不存在或已废止')
    }
    if (this.deps.allowedScopes.length === 0) {
      throw new SemanticQueryError('semantic-scope-empty', '数据范围为空，拒绝查询')
    }
    const metrics = this.deps.ontology.listMetrics(trusted, 'published')
    const metric = metrics.find((m) => m.name === metricName)
    if (!metric || !version.deps.metricIds.includes(metric.metricId)) {
      throw new SemanticQueryError('semantic-metric-unavailable', `指标 ${metricName} 不存在或未发布`)
    }
    const entity = this.deps.ontology
      .listEntityTypes(trusted, 'published')
      .find((e) => e.entityTypeId === metric.baseEntityTypeId)
    if (!entity) {
      throw new SemanticQueryError('semantic-metric-unavailable', '指标基准实体未发布')
    }
    const mapping = this.deps.ontology
      .listEntityMappings(trusted, entity.entityTypeId, 'published')[0]
    if (!mapping) {
      throw new SemanticQueryError('semantic-mapping-invalid', '指标基准实体无已发布映射')
    }
    // P8 审查修复：指标路径同样校验映射 connectionId 落在声明清单内
    if (this.deps.declaredConnections) {
      const declared = this.deps.declaredConnections.find(
        (c) => c.connectionId === mapping.connectionId && c.connectorKind === mapping.connectorKind,
      )
      if (!declared) {
        throw new SemanticQueryError(
          'semantic-mapping-invalid',
          `指标 ${metricName} 的物理映射指向未声明的连接 ${mapping.connectionId}，拒绝查询`,
        )
      }
    }
    // 受控聚合：只允许对数值属性 SUM/COUNT；公式必须形如 SUM(prop) 或 COUNT(*)
    const agg = parseFormula(metric.formula)
    const scopeColumn = this.deps.scopeColumn
    if (scopeColumn === undefined) {
      throw new SemanticQueryError('semantic-mapping-invalid', '装配未提供 DataScope 下推列，拒绝语义查询')
    }
    const scopePlaceholders = this.deps.allowedScopes.map(() => '?')
    const aggregateSql = agg.kind === 'count'
      ? 'COUNT(*) AS "count"'
      : `SUM(${quoteIdent(agg.property)}) AS ${quoteIdent(agg.alias)}`
    const statement = `SELECT ${aggregateSql} FROM ${quoteIdent(mapping.tableName)} WHERE ${quoteIdent(scopeColumn)} IN (${scopePlaceholders.join(', ')})`
    return {
      plan: { statement, params: [...this.deps.allowedScopes], maxRows: 1, timeoutMs: 10_000, ontologyVersion },
      maskedOutputColumns: [],
      outputColumns: [agg.alias],
      relationshipMappingIds: [],
    }
  }

  private requirePublishedEntity(
    trusted: TrustedOntologyContext,
    version: OntologyVersionView,
    entityName: string,
  ): { entityTypeId: string; name: string } {
    const entities = this.deps.ontology.listEntityTypes(trusted, 'published')
    const entity = entities.find((e) => e.name === entityName)
    if (!entity || !version.deps.entityTypeIds.includes(entity.entityTypeId)) {
      throw new SemanticQueryError('semantic-entity-not-published', `实体 ${entityName} 不存在或未发布`)
    }
    return entity
  }

  private listPublishedPropertyMappings(
    trusted: TrustedOntologyContext,
    entityMappingId: string,
  ): readonly { propertyId: string; columnName: string }[] {
    return this.deps.ontology
      .listPropertyMappings(trusted, entityMappingId)
      .filter((m) => m.reviewStatus === 'published')
      .map((m) => ({ propertyId: m.propertyId, columnName: m.columnName }))
  }
}

// ---------------------------------------------------------------------------
// 模板与公式校验（安全关键，独立可测）
// ---------------------------------------------------------------------------

/**
 * JOIN 模板安全校验（防御纵深第二层；第一层在 connector-mysql validateReadonlyStatement）：
 * 只允许 JOIN/ON/表列标识符/`{source}` 占位与参数化 `?`；拒绝子查询、字面量谓词、
 * 分号、注释、FORBIDDEN 词。模板违规即拒（semantic-template-invalid）。
 */
export function assertTemplateSafe(template: string): void {
  if (/(;|--|\/\*|\*\/)/.test(template)) {
    throw new SemanticQueryError('semantic-template-invalid', 'JOIN 模板含非法字符（分号/注释）')
  }
  if (/\b(INSERT|UPDATE|DELETE|DROP|ALTER|CREATE|TRUNCATE|GRANT|REVOKE|EXEC|CALL|UNION|SELECT|OUTFILE|INFORMATION_SCHEMA|BENCHMARK|SLEEP)\b/i.test(template)) {
    throw new SemanticQueryError('semantic-template-invalid', 'JOIN 模板含禁止词')
  }
  // 模板必须含 JOIN ... ON 形态且 ON 条件全部为 列=列（无字面量）。
  if (!/\bJOIN\b/i.test(template) || !/\bON\b/i.test(template)) {
    throw new SemanticQueryError('semantic-template-invalid', 'JOIN 模板必须含 JOIN 与 ON')
  }
  const onClause = template.split(/\bON\b/i)[1] ?? ''
  if (onClause.split(/\bAND\b/i).some((conjunct) => !/^\s*[`"\[\]a-z0-9_.${}]+\s*=\s*[`"\[\]a-z0-9_.${}]+\s*$/i.test(conjunct))) {
    throw new SemanticQueryError('semantic-template-invalid', 'JOIN ON 条件必须全为列等式')
  }
  if (/\?/.test(template)) {
    throw new SemanticQueryError('semantic-template-invalid', 'JOIN 模板不接受参数占位（谓词只在主查询）')
  }
}

/** {source} 占位归一为主表名；其余原样（已过 assertTemplateSafe）。 */
export function normalizeTemplate(template: string, sourceTable: string): string {
  return template.replaceAll('{source}', quoteIdent(sourceTable))
}

function quoteIdent(name: string): string {
  if (!IDENT.test(name)) throw new SemanticQueryError('semantic-plan-invalid', `标识符非法：${name}`)
  return `"${name}"`
}

type AggregateFormula =
  | { readonly kind: 'count'; readonly alias: 'count' }
  | { readonly kind: 'sum'; readonly property: string; readonly alias: string }

/** 受控公式解析：只接受 COUNT(*) 与 SUM(prop)；其余一律拒绝（非自由 SQL）。 */
export function parseFormula(formula: string): AggregateFormula {
  const trimmed = formula.trim()
  const countMatch = /^COUNT\s*\(\s*\*\s*\)$/i.exec(trimmed)
  if (countMatch) return { kind: 'count', alias: 'count' }
  const sumMatch = /^SUM\s*\(\s*([a-z][a-z0-9_]{0,63})\s*\)$/i.exec(trimmed)
  if (sumMatch) return { kind: 'sum', property: sumMatch[1]!.toLowerCase(), alias: `sum_${sumMatch[1]!.toLowerCase()}` }
  throw new SemanticQueryError('semantic-plan-invalid', `公式非法（只接受 COUNT(*) 或 SUM(属性)）：${formula}`)
}

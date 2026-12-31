/**
 * EIP P3 Ontology & Semantic Layer 领域模型（纯类型 + 校验，无副作用）。
 *
 * 边界（架构设计 §9）：
 * - Ontology 不直接访问数据源、不持有凭证、不执行写操作；
 * - AI 推断产物永远不是企业事实：review_status 状态机
 *   candidate → validated → rejected | published，published 必须 Owner 确认；
 * - 模型与物理存储解耦：映射对象指向 connectionId + 表/列，不复制数据。
 */

/** 候选状态机（一等公民；CHECK 约束兜底，应用层强校验）。 */
export type ReviewStatus = 'candidate' | 'validated' | 'rejected' | 'published'

export const REVIEW_STATUSES: readonly ReviewStatus[] = ['candidate', 'validated', 'rejected', 'published']

/** 迁移表 CHECK 允许的全部状态（published 只能由发布事务写入，运行时 API 拒绝）。 */
export const RUNTIME_TRANSITIONS: Readonly<Record<Exclude<ReviewStatus, 'published'>, readonly ReviewStatus[]>> =
  Object.freeze({
    candidate: ['validated', 'rejected'],
    validated: ['rejected'],
    rejected: [],
  })

export function canTransition(from: ReviewStatus, to: ReviewStatus): boolean {
  if (from === 'published') return false
  return RUNTIME_TRANSITIONS[from].includes(to)
}

/** 字段级敏感策略（P4 Planner 拒算 + 结果脱敏双处生效的策略来源）。 */
export type Sensitivity = 'public' | 'internal' | 'sensitive' | 'restricted'
export const SENSITIVITIES: readonly Sensitivity[] = ['public', 'internal', 'sensitive', 'restricted']

export type PropertyType = 'string' | 'number' | 'boolean' | 'datetime' | 'enum' | 'text'
export const PROPERTY_TYPES: readonly PropertyType[] = ['string', 'number', 'boolean', 'datetime', 'enum', 'text']

export type RelationshipDirection = 'directed' | 'bidirectional'
export type Cardinality = '1:1' | '1:N' | 'N:1' | 'N:M'

export type PrimaryKeyStrategy = 'physical' | 'composite' | 'business_key'

export type BusinessRuleKind = 'filter' | 'state_interpretation' | 'constraint'

/** 证据条目：候选可信度的载体（外键定义/接口定义/业务规则/数据样本）。 */
export interface EvidenceEntry {
  readonly kind: 'foreign_key' | 'api_definition' | 'business_rule' | 'data_sample' | 'naming' | 'admin_input'
  readonly source: string
  readonly detail: string
}

const NAME_PATTERN = /^[a-z][a-z0-9_]{0,63}$/
const DISPLAY_NAME_MAX = 200

export class OntologyModelError extends Error {
  constructor(readonly code: string, message: string) {
    super(message)
    this.name = 'OntologyModelError'
  }
}

function requireName(name: unknown, kind: string): string {
  if (typeof name !== 'string' || !NAME_PATTERN.test(name)) {
    throw new OntologyModelError('ontology-name-invalid', `${kind} name 必须匹配 ${NAME_PATTERN.source}`)
  }
  return name
}

function requireDisplayName(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string' || value.length === 0 || value.length > DISPLAY_NAME_MAX) {
    throw new OntologyModelError('ontology-display-name-invalid', 'display_name 必填 1..200 字')
  }
  return value
}

function assertEvidence(value: unknown): EvidenceEntry[] {
  if (!Array.isArray(value)) throw new OntologyModelError('ontology-evidence-invalid', 'evidence 必须是数组')
  return value.map((entry) => {
    if (typeof entry !== 'object' || entry === null) {
      throw new OntologyModelError('ontology-evidence-invalid', 'evidence 条目必须是对象')
    }
    const item = entry as Record<string, unknown>
    const kinds = ['foreign_key', 'api_definition', 'business_rule', 'data_sample', 'naming', 'admin_input']
    if (typeof item['kind'] !== 'string' || !kinds.includes(item['kind'])) {
      throw new OntologyModelError('ontology-evidence-invalid', 'evidence.kind 非法')
    }
    if (typeof item['source'] !== 'string' || item['source'].length === 0
      || typeof item['detail'] !== 'string' || item['detail'].length === 0) {
      throw new OntologyModelError('ontology-evidence-invalid', 'evidence.source/detail 必填')
    }
    return { kind: item['kind'] as EvidenceEntry['kind'], source: item['source'], detail: item['detail'] }
  })
}

function assertConfidence(value: unknown): number | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) {
    throw new OntologyModelError('ontology-confidence-invalid', 'confidence 必须 0..1')
  }
  return value
}

// ---------------------------------------------------------------------------
// 实体 / 属性
// ---------------------------------------------------------------------------

export interface EntityTypeInput {
  readonly name: string
  readonly displayName?: string
  readonly domain?: string
  readonly description?: string
  /** 主键属性名列表（本体层主键，非物理列）。 */
  readonly primaryKeyProperties: readonly string[]
  readonly evidence?: readonly EvidenceEntry[]
  readonly confidence?: number
}

export interface EntityTypeView extends EntityTypeInput {
  readonly entityTypeId: string
  readonly tenant: string
  readonly reviewStatus: ReviewStatus
  readonly createdAt: string
  readonly updatedAt: string
}

export interface PropertyInput {
  readonly entityTypeId: string
  readonly name: string
  readonly propertyType: PropertyType
  readonly required?: boolean
  readonly unique?: boolean
  readonly sensitivity?: Sensitivity
  readonly enumValues?: readonly string[]
  readonly description?: string
  readonly evidence?: readonly EvidenceEntry[]
  readonly confidence?: number
}

export interface PropertyView extends PropertyInput {
  readonly propertyId: string
  readonly tenant: string
  readonly required: boolean
  readonly unique: boolean
  readonly sensitivity: Sensitivity
  readonly reviewStatus: ReviewStatus
  readonly createdAt: string
  readonly updatedAt: string
}

export function parseEntityTypeInput(raw: Readonly<Record<string, unknown>>): EntityTypeInput {
  const name = requireName(raw['name'], 'EntityType')
  const primaryKey = raw['primaryKeyProperties']
  if (!Array.isArray(primaryKey) || primaryKey.length === 0 || primaryKey.some((p) => typeof p !== 'string')) {
    throw new OntologyModelError('ontology-primary-key-required', 'primaryKeyProperties 必填且非空')
  }
  return {
    name,
    displayName: requireDisplayName(raw['displayName']),
    domain: typeof raw['domain'] === 'string' && raw['domain'].length > 0 ? raw['domain'] : undefined,
    description: typeof raw['description'] === 'string' ? raw['description'] : undefined,
    primaryKeyProperties: [...primaryKey],
    evidence: assertEvidence(raw['evidence'] ?? []),
    confidence: assertConfidence(raw['confidence']),
  }
}

export function parsePropertyInput(raw: Readonly<Record<string, unknown>>): PropertyInput {
  const entityTypeId = raw['entityTypeId']
  if (typeof entityTypeId !== 'string' || entityTypeId.length === 0) {
    throw new OntologyModelError('ontology-entity-required', 'entityTypeId 必填')
  }
  const name = requireName(raw['name'], 'Property')
  const propertyType = raw['propertyType']
  if (typeof propertyType !== 'string' || !PROPERTY_TYPES.includes(propertyType as PropertyType)) {
    throw new OntologyModelError('ontology-property-type-invalid', `propertyType 必须 ∈ ${PROPERTY_TYPES.join('|')}`)
  }
  const enumValues = raw['enumValues']
  if (propertyType === 'enum') {
    if (!Array.isArray(enumValues) || enumValues.length === 0 || enumValues.some((v) => typeof v !== 'string' || v.length === 0)) {
      throw new OntologyModelError('ontology-enum-values-required', "propertyType='enum' 必须提供非空 enumValues")
    }
  } else if (enumValues !== undefined && enumValues !== null) {
    throw new OntologyModelError('ontology-enum-values-denied', "仅 propertyType='enum' 允许 enumValues")
  }
  const sensitivity = raw['sensitivity'] ?? 'internal'
  if (typeof sensitivity !== 'string' || !SENSITIVITIES.includes(sensitivity as Sensitivity)) {
    throw new OntologyModelError('ontology-sensitivity-invalid', `sensitivity 必须 ∈ ${SENSITIVITIES.join('|')}`)
  }
  return {
    entityTypeId,
    name,
    propertyType: propertyType as PropertyType,
    required: raw['required'] === true,
    unique: raw['unique'] === true,
    sensitivity: sensitivity as Sensitivity,
    enumValues: Array.isArray(enumValues) ? [...enumValues] : undefined,
    description: typeof raw['description'] === 'string' ? raw['description'] : undefined,
    evidence: assertEvidence(raw['evidence'] ?? []),
    confidence: assertConfidence(raw['confidence']),
  }
}

// ---------------------------------------------------------------------------
// 关系
// ---------------------------------------------------------------------------

export interface RelationshipTypeInput {
  readonly name: string
  readonly sourceEntityTypeId: string
  readonly targetEntityTypeId: string
  readonly direction: RelationshipDirection
  readonly cardinality: Cardinality
  readonly semantic?: string
  readonly description?: string
  readonly evidence?: readonly EvidenceEntry[]
  readonly confidence?: number
}

export interface RelationshipTypeView extends RelationshipTypeInput {
  readonly relationshipTypeId: string
  readonly tenant: string
  readonly reviewStatus: ReviewStatus
  readonly createdAt: string
  readonly updatedAt: string
}

export function parseRelationshipTypeInput(raw: Readonly<Record<string, unknown>>): RelationshipTypeInput {
  const name = requireName(raw['name'], 'RelationshipType')
  for (const key of ['sourceEntityTypeId', 'targetEntityTypeId'] as const) {
    if (typeof raw[key] !== 'string' || (raw[key] as string).length === 0) {
      throw new OntologyModelError('ontology-endpoint-required', `${key} 必填`)
    }
  }
  const direction = raw['direction']
  if (direction !== 'directed' && direction !== 'bidirectional') {
    throw new OntologyModelError('ontology-direction-invalid', "direction 必须 'directed'|'bidirectional'")
  }
  const cardinality = raw['cardinality']
  if (cardinality !== '1:1' && cardinality !== '1:N' && cardinality !== 'N:1' && cardinality !== 'N:M') {
    throw new OntologyModelError('ontology-cardinality-invalid', "cardinality 必须 '1:1'|'1:N'|'N:1'|'N:M'")
  }
  return {
    name,
    sourceEntityTypeId: raw['sourceEntityTypeId'] as string,
    targetEntityTypeId: raw['targetEntityTypeId'] as string,
    direction,
    cardinality,
    semantic: typeof raw['semantic'] === 'string' ? raw['semantic'] : undefined,
    description: typeof raw['description'] === 'string' ? raw['description'] : undefined,
    evidence: assertEvidence(raw['evidence'] ?? []),
    confidence: assertConfidence(raw['confidence']),
  }
}

// ---------------------------------------------------------------------------
// 映射（模型与物理存储解耦；同一实体可映射多系统）
// ---------------------------------------------------------------------------

export interface EntityMappingInput {
  readonly entityTypeId: string
  readonly connectionId: string
  readonly connectorKind: 'mysql' | 'postgres' | 'http' | 'sqlite'
  readonly sourceId: string
  readonly tableName: string
  readonly primaryKeyStrategy: PrimaryKeyStrategy
  readonly primaryKeyColumns: readonly string[]
  readonly evidence?: readonly EvidenceEntry[]
}

export interface EntityMappingView extends EntityMappingInput {
  readonly mappingId: string
  readonly tenant: string
  readonly reviewStatus: ReviewStatus
  readonly createdAt: string
  readonly updatedAt: string
}

export interface PropertyMappingInput {
  readonly entityMappingId: string
  readonly propertyId: string
  readonly columnName: string
  /** 转换规则首期仅白名单（应用层校验），NULL/未映射等。 */
  readonly transform?: string
  readonly evidence?: readonly EvidenceEntry[]
}

export interface PropertyMappingView extends PropertyMappingInput {
  readonly mappingId: string
  readonly tenant: string
  readonly reviewStatus: ReviewStatus
  readonly createdAt: string
  readonly updatedAt: string
}

export interface JoinKey {
  readonly sourceColumn: string
  readonly targetColumn: string
}

export interface RelationshipMappingInput {
  readonly relationshipTypeId: string
  readonly sourceEntityMappingId: string
  readonly targetEntityMappingId: string
  /** 固定 JOIN 模板：P4 受控查询计划 SQL 的唯一生成来源。 */
  readonly joinTemplate: string
  readonly joinKeys: readonly JoinKey[]
  /** 基础关系校验结果（§4.2：关联键唯一性/空值率/匹配率）。 */
  readonly keyUniqueness?: number
  readonly nullRate?: number
  readonly matchRate?: number
  readonly evidence?: readonly EvidenceEntry[]
}

export interface RelationshipMappingView extends RelationshipMappingInput {
  readonly mappingId: string
  readonly tenant: string
  readonly reviewStatus: ReviewStatus
  readonly createdAt: string
  readonly updatedAt: string
}

const COLUMN_PATTERN = /^[a-z0-9_$]{1,64}$/i

function assertJoinKeys(value: unknown): JoinKey[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new OntologyModelError('ontology-join-keys-required', 'joinKeys 必填且非空')
  }
  return value.map((entry) => {
    if (typeof entry !== 'object' || entry === null) {
      throw new OntologyModelError('ontology-join-keys-invalid', 'joinKeys 条目必须是对象')
    }
    const item = entry as Record<string, unknown>
    for (const key of ['sourceColumn', 'targetColumn'] as const) {
      if (typeof item[key] !== 'string' || !COLUMN_PATTERN.test(item[key] as string)) {
        throw new OntologyModelError('ontology-join-keys-invalid', `${key} 非法列名`)
      }
    }
    return { sourceColumn: item['sourceColumn'] as string, targetColumn: item['targetColumn'] as string }
  })
}

function assertRate(value: unknown, code: string): number | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) {
    throw new OntologyModelError(code, '比率必须 0..1')
  }
  return value
}

export function parseEntityMappingInput(raw: Readonly<Record<string, unknown>>): EntityMappingInput {
  for (const key of ['entityTypeId', 'connectionId', 'sourceId'] as const) {
    if (typeof raw[key] !== 'string' || (raw[key] as string).length === 0) {
      throw new OntologyModelError('ontology-mapping-field-required', `${key} 必填`)
    }
  }
  const kind = raw['connectorKind']
  if (kind !== 'mysql' && kind !== 'postgres' && kind !== 'http' && kind !== 'sqlite') {
    throw new OntologyModelError('ontology-connector-kind-invalid', 'connectorKind 非法')
  }
  if (typeof raw['tableName'] !== 'string' || !COLUMN_PATTERN.test(raw['tableName'])) {
    throw new OntologyModelError('ontology-table-invalid', 'tableName 非法')
  }
  const strategy = raw['primaryKeyStrategy'] ?? 'physical'
  if (strategy !== 'physical' && strategy !== 'composite' && strategy !== 'business_key') {
    throw new OntologyModelError('ontology-pk-strategy-invalid', 'primaryKeyStrategy 非法')
  }
  const pkColumns = raw['primaryKeyColumns'] ?? []
  if (!Array.isArray(pkColumns) || pkColumns.some((c) => typeof c !== 'string' || !COLUMN_PATTERN.test(c))) {
    throw new OntologyModelError('ontology-pk-columns-invalid', 'primaryKeyColumns 非法')
  }
  return {
    entityTypeId: raw['entityTypeId'] as string,
    connectionId: raw['connectionId'] as string,
    connectorKind: kind,
    sourceId: raw['sourceId'] as string,
    tableName: raw['tableName'],
    primaryKeyStrategy: strategy,
    primaryKeyColumns: [...pkColumns],
    evidence: assertEvidence(raw['evidence'] ?? []),
  }
}

export function parsePropertyMappingInput(raw: Readonly<Record<string, unknown>>): PropertyMappingInput {
  for (const key of ['entityMappingId', 'propertyId'] as const) {
    if (typeof raw[key] !== 'string' || (raw[key] as string).length === 0) {
      throw new OntologyModelError('ontology-mapping-field-required', `${key} 必填`)
    }
  }
  if (typeof raw['columnName'] !== 'string' || !COLUMN_PATTERN.test(raw['columnName'])) {
    throw new OntologyModelError('ontology-column-invalid', 'columnName 非法')
  }
  return {
    entityMappingId: raw['entityMappingId'] as string,
    propertyId: raw['propertyId'] as string,
    columnName: raw['columnName'],
    transform: typeof raw['transform'] === 'string' ? raw['transform'] : undefined,
    evidence: assertEvidence(raw['evidence'] ?? []),
  }
}

export function parseRelationshipMappingInput(raw: Readonly<Record<string, unknown>>): RelationshipMappingInput {
  for (const key of ['relationshipTypeId', 'sourceEntityMappingId', 'targetEntityMappingId'] as const) {
    if (typeof raw[key] !== 'string' || (raw[key] as string).length === 0) {
      throw new OntologyModelError('ontology-mapping-field-required', `${key} 必填`)
    }
  }
  if (typeof raw['joinTemplate'] !== 'string' || raw['joinTemplate'].trim().length === 0) {
    throw new OntologyModelError('ontology-join-template-required', 'joinTemplate 必填')
  }
  return {
    relationshipTypeId: raw['relationshipTypeId'] as string,
    sourceEntityMappingId: raw['sourceEntityMappingId'] as string,
    targetEntityMappingId: raw['targetEntityMappingId'] as string,
    joinTemplate: raw['joinTemplate'] as string,
    joinKeys: assertJoinKeys(raw['joinKeys']),
    keyUniqueness: assertRate(raw['keyUniqueness'], 'ontology-rate-invalid'),
    nullRate: assertRate(raw['nullRate'], 'ontology-rate-invalid'),
    matchRate: assertRate(raw['matchRate'], 'ontology-rate-invalid'),
    evidence: assertEvidence(raw['evidence'] ?? []),
  }
}

// ---------------------------------------------------------------------------
// 指标 / 业务规则 / 实例引用 / 能力绑定
// ---------------------------------------------------------------------------

export interface MetricInput {
  readonly name: string
  readonly displayName?: string
  readonly description?: string
  readonly baseEntityTypeId: string
  /** 受控公式（首期白名单解析，非自由 SQL；应用层在 P4 Metric Resolver 强校验）。 */
  readonly formula: string
  readonly filterJson?: string
  readonly timeScope?: string
  readonly currency?: string
  readonly orgScope?: string
  readonly evidence?: readonly EvidenceEntry[]
}

export interface MetricView extends MetricInput {
  readonly metricId: string
  readonly tenant: string
  readonly reviewStatus: ReviewStatus
  readonly createdAt: string
  readonly updatedAt: string
}

export function parseMetricInput(raw: Readonly<Record<string, unknown>>): MetricInput {
  const name = requireName(raw['name'], 'Metric')
  if (typeof raw['baseEntityTypeId'] !== 'string' || (raw['baseEntityTypeId'] as string).length === 0) {
    throw new OntologyModelError('ontology-metric-base-required', 'baseEntityTypeId 必填')
  }
  if (typeof raw['formula'] !== 'string' || raw['formula'].trim().length === 0) {
    throw new OntologyModelError('ontology-formula-required', 'formula 必填')
  }
  return {
    name,
    displayName: requireDisplayName(raw['displayName']),
    description: typeof raw['description'] === 'string' ? raw['description'] : undefined,
    baseEntityTypeId: raw['baseEntityTypeId'] as string,
    formula: raw['formula'] as string,
    filterJson: typeof raw['filterJson'] === 'string' ? raw['filterJson'] : undefined,
    timeScope: typeof raw['timeScope'] === 'string' ? raw['timeScope'] : undefined,
    currency: typeof raw['currency'] === 'string' ? raw['currency'] : undefined,
    orgScope: typeof raw['orgScope'] === 'string' ? raw['orgScope'] : undefined,
    evidence: assertEvidence(raw['evidence'] ?? []),
  }
}

export interface BusinessRuleInput {
  readonly name: string
  readonly ruleKind: BusinessRuleKind
  readonly targetEntityTypeId?: string
  /** 声明式 JSON 定义（首期不做通用推理引擎）。 */
  readonly ruleJson: string
  readonly description?: string
}

export interface BusinessRuleView extends BusinessRuleInput {
  readonly ruleId: string
  readonly tenant: string
  readonly reviewStatus: ReviewStatus
  readonly createdAt: string
  readonly updatedAt: string
}

export function parseBusinessRuleInput(raw: Readonly<Record<string, unknown>>): BusinessRuleInput {
  const name = requireName(raw['name'], 'BusinessRule')
  const kind = raw['ruleKind']
  if (kind !== 'filter' && kind !== 'state_interpretation' && kind !== 'constraint') {
    throw new OntologyModelError('ontology-rule-kind-invalid', 'ruleKind 非法')
  }
  if (typeof raw['ruleJson'] !== 'string' || raw['ruleJson'].trim().length === 0) {
    throw new OntologyModelError('ontology-rule-json-required', 'ruleJson 必填')
  }
  try {
    JSON.parse(raw['ruleJson'] as string)
  } catch {
    throw new OntologyModelError('ontology-rule-json-invalid', 'ruleJson 必须是合法 JSON')
  }
  return {
    name,
    ruleKind: kind,
    targetEntityTypeId: typeof raw['targetEntityTypeId'] === 'string' ? raw['targetEntityTypeId'] : undefined,
    ruleJson: raw['ruleJson'] as string,
    description: typeof raw['description'] === 'string' ? raw['description'] : undefined,
  }
}

/**
 * EntityInstanceRef：Virtual Knowledge Graph 的运行时锚点（架构设计 §4.1）。
 * 不复制实体数据，仅存"源系统 + 主键 + 来源版本"引用；查询计划按关系路径
 * 遍历时凭它把逻辑图节点落回物理行。不落库——由查询执行层即时构造。
 */
export interface EntityInstanceRef {
  readonly tenant: string
  readonly entityTypeId: string
  readonly connectionId: string
  /** 物理主键值（按 EntityMapping.primaryKeyColumns 顺序）。 */
  readonly primaryKeyValues: readonly (string | number)[]
  /** 引用所依据的 SchemaSnapshot 来源版本（连接测试/发现时间戳）。 */
  readonly sourceVersion: string
}

export function parseEntityInstanceRef(raw: Readonly<Record<string, unknown>>): EntityInstanceRef {
  for (const key of ['tenant', 'entityTypeId', 'connectionId', 'sourceVersion'] as const) {
    if (typeof raw[key] !== 'string' || (raw[key] as string).length === 0) {
      throw new OntologyModelError('ontology-instance-ref-invalid', `${key} 必填`)
    }
  }
  const pk = raw['primaryKeyValues']
  if (!Array.isArray(pk) || pk.length === 0 || pk.some((v) => typeof v !== 'string' && typeof v !== 'number')) {
    throw new OntologyModelError('ontology-instance-ref-invalid', 'primaryKeyValues 必填（string|number）')
  }
  return {
    tenant: raw['tenant'] as string,
    entityTypeId: raw['entityTypeId'] as string,
    connectionId: raw['connectionId'] as string,
    primaryKeyValues: [...pk],
    sourceVersion: raw['sourceVersion'] as string,
  }
}

/**
 * CapabilityBinding：显式对象，首期为 CapabilityDefinition 的必填字段组
 * （架构设计 §4.1；Action 绑定 P8 启用，kind='action' 在运行时拒绝）。
 */
export interface CapabilityBinding {
  readonly capabilityName: string
  readonly connectorId: string
  readonly semanticEntityTypeId: string
  readonly executorKind: 'query' | 'analytics' | 'action'
  /** 风险策略声明（P4/P6 治理判定输入；首期只读能力固定 'readonly'）。 */
  readonly riskPolicy: 'readonly' | 'aggregate' | 'action'
}

export function parseCapabilityBinding(raw: Readonly<Record<string, unknown>>): CapabilityBinding {
  for (const key of ['capabilityName', 'connectorId', 'semanticEntityTypeId'] as const) {
    if (typeof raw[key] !== 'string' || (raw[key] as string).length === 0) {
      throw new OntologyModelError('ontology-binding-invalid', `${key} 必填`)
    }
  }
  const kind = raw['executorKind']
  if (kind !== 'query' && kind !== 'analytics' && kind !== 'action') {
    throw new OntologyModelError('ontology-binding-invalid', 'executorKind 非法')
  }
  if (kind === 'action') {
    throw new OntologyModelError('ontology-action-binding-deferred', 'Action 绑定 P8 启用，首期拒绝')
  }
  const risk = raw['riskPolicy']
  if (risk !== 'readonly' && risk !== 'aggregate' && risk !== 'action') {
    throw new OntologyModelError('ontology-binding-invalid', 'riskPolicy 非法')
  }
  return {
    capabilityName: raw['capabilityName'] as string,
    connectorId: raw['connectorId'] as string,
    semanticEntityTypeId: raw['semanticEntityTypeId'] as string,
    executorKind: kind,
    riskPolicy: risk,
  }
}

// ---------------------------------------------------------------------------
// 发布版本
// ---------------------------------------------------------------------------

export interface OntologyVersionDeps {
  readonly entityTypeIds: readonly string[]
  readonly relationshipTypeIds: readonly string[]
  readonly metricIds: readonly string[]
}

export interface OntologyVersionView {
  readonly versionId: string
  readonly tenant: string
  readonly version: number
  readonly deps: OntologyVersionDeps
  readonly publishedBy: string
  readonly publishedAt: string
  readonly revokedAt: string | null
}

/** 发布版本可引用性：revoked（回滚/废止）后一律拒查（P7 时序负向用例的判定基础）。 */
export function isReferencableVersion(view: OntologyVersionView): boolean {
  return view.revokedAt === null
}

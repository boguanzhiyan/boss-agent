/**
 * EIP P3 Ontology 领域服务。
 *
 * 契约来源：docs/integration/eip-architecture-design.md §4、eip-development-plan.md P3。
 * 权限模型：可信上下文（assertTrusted，模式同 boss-agent-knowledge）+ 工具级权限现判；
 * 租户过滤与查询同一 SQL（撤权即时生效）。
 *
 * 候选状态机（§4.2，一等公民）：
 *   candidate → validated → rejected | published
 * - validate：基础关系校验（关联键唯一性/空值率/匹配率 0..1，样本一致性由证据说明）；
 *   校验失败不能标 validated（fail-loud）；
 * - publish：必须 Owner 确认（confirmation 卡由调用方完成），本服务发布事务只接受
 *   确认回执（confirmedBy + confirmationHash），并冻结语义快照进 boss_agent_ontology_versions；
 * - AI 候选（createdBy='ai'）永不自动发布；运行时 API 拒绝 candidate → published 直跳。
 *
 * 查询只引用已发布版本：resolvePublishedVersion 拒绝 revoked（回滚/废止）行——
 * P7 "关系失效后旧 Capability 拒查" 的判定基础。
 */
import { timeOrderedId } from '@boss-agent/contracts'
import type { BossAgentStorage } from '@boss-agent/storage'
import { assertTrusted, OntologyContextError, type TrustedOntologyContext } from './context.js'
import {
  canTransition,
  OntologyModelError,
  parseBusinessRuleInput,
  parseEntityMappingInput,
  parseEntityTypeInput,
  parseMetricInput,
  parsePropertyInput,
  parsePropertyMappingInput,
  parseRelationshipMappingInput,
  parseRelationshipTypeInput,
  REVIEW_STATUSES,
  type BusinessRuleInput,
  type BusinessRuleView,
  type EntityMappingInput,
  type EntityMappingView,
  type EntityTypeInput,
  type EntityTypeView,
  type MetricInput,
  type MetricView,
  type OntologyVersionDeps,
  type OntologyVersionView,
  type PropertyInput,
  type PropertyMappingInput,
  type PropertyMappingView,
  type PropertyView,
  type RelationshipMappingInput,
  type RelationshipMappingView,
  type RelationshipTypeInput,
  type RelationshipTypeView,
  type ReviewStatus,
} from './model.js'

export type OntologyErrorCode =
  | 'ontology-not-found'
  | 'ontology-permission-denied'
  | 'ontology-conflict'
  | 'ontology-state-invalid'
  | 'ontology-input-invalid'
  | 'ontology-validation-failed'
  | 'ontology-publish-requires-confirmation'
  | 'ontology-version-not-found'
  | 'ontology-version-revoked'
  | 'ontology-dependency-blocks'

export class OntologyServiceError extends Error {
  constructor(readonly code: OntologyErrorCode, message: string) {
    super(message)
    this.name = 'OntologyServiceError'
  }
}

export interface OntologyServiceDeps {
  storage: BossAgentStorage
  now?: () => Date
}

export type OntologyObjectKind =
  | 'entity_type'
  | 'property'
  | 'relationship_type'
  | 'entity_mapping'
  | 'property_mapping'
  | 'relationship_mapping'
  | 'metric'
  | 'business_rule'

/** 发布确认回执：调用方必须先完成 Owner confirmation 卡（nonce+parameterHash），此处仅收回执。 */
export interface PublishConfirmation {
  readonly confirmedBy: string
  readonly confirmationHash: string
}

interface ObjectRow {
  id: string
  review_status: ReviewStatus
  created_at: string
  updated_at: string
}

const REVIEW_SELECTABLE = 'review_status, created_at, updated_at'

export class OntologyService {
  private readonly now: () => Date

  constructor(private readonly deps: OntologyServiceDeps) {
    this.now = deps.now ?? (() => new Date())
  }

  // ---------------------------------------------------------------------------
  // EntityType / Property
  // ---------------------------------------------------------------------------

  createEntityType(ctx: TrustedOntologyContext, input: EntityTypeInput): EntityTypeView {
    assertTrusted(ctx)
    this.requirePerm(ctx, 'ontology:propose')
    const parsed = parseEntityTypeInput(input as unknown as Record<string, unknown>)
    const now = this.now().toISOString()
    const id = timeOrderedId(this.now().getTime())
    try {
      this.deps.storage
        .prepare(
          "INSERT INTO boss_agent_ontology_entity_types (entity_type_id, tenant, name, domain, display_name, description, primary_key_properties, evidence, confidence, review_status, created_by, created_at, updated_at) VALUES (?,?,?,?,?,?,?,json(?),?, 'candidate', ?, ?, ?)",
        )
        .run(
          id, ctx.tenant, parsed.name, parsed.domain ?? null, parsed.displayName ?? null, parsed.description ?? null,
          JSON.stringify(parsed.primaryKeyProperties), JSON.stringify(parsed.evidence ?? []), parsed.confidence ?? null,
          createdByOf(ctx), now, now,
        )
    } catch (error) {
      throw conflictOrRethrow(error, 'ontology-conflict', '同租户同名 EntityType 已存在')
    }
    return this.getEntityType(ctx, id)
  }

  getEntityType(ctx: TrustedOntologyContext, entityTypeId: string): EntityTypeView {
    assertTrusted(ctx)
    const row = this.deps.storage
      .prepare<Record<string, unknown>>(`SELECT *, ${REVIEW_SELECTABLE} FROM boss_agent_ontology_entity_types WHERE entity_type_id=? AND tenant=?`)
      .get(entityTypeId, ctx.tenant)
    if (!row) throw new OntologyServiceError('ontology-not-found', 'EntityType 不存在')
    return {
      entityTypeId: String(row['entity_type_id']),
      tenant: String(row['tenant']),
      name: String(row['name']),
      displayName: asOptionalString(row['display_name']),
      domain: asOptionalString(row['domain']),
      description: asOptionalString(row['description']),
      primaryKeyProperties: JSON.parse(String(row['primary_key_properties'])) as string[],
      evidence: JSON.parse(String(row['evidence'])),
      confidence: asOptionalNumber(row['confidence']),
      reviewStatus: String(row['review_status']) as ReviewStatus,
      createdAt: String(row['created_at']),
      updatedAt: String(row['updated_at']),
    }
  }

  listEntityTypes(ctx: TrustedOntologyContext, status?: ReviewStatus): readonly EntityTypeView[] {
    assertTrusted(ctx)
    return this.queryObjects(ctx, 'boss_agent_ontology_entity_types', 'entity_type_id', status, (row) => ({
      entityTypeId: String(row['entity_type_id']),
      tenant: String(row['tenant']),
      name: String(row['name']),
      displayName: asOptionalString(row['display_name']),
      domain: asOptionalString(row['domain']),
      description: asOptionalString(row['description']),
      primaryKeyProperties: JSON.parse(String(row['primary_key_properties'])) as string[],
      evidence: JSON.parse(String(row['evidence'])),
      confidence: asOptionalNumber(row['confidence']),
      reviewStatus: String(row['review_status']) as ReviewStatus,
      createdAt: String(row['created_at']),
      updatedAt: String(row['updated_at']),
    }))
  }

  createProperty(ctx: TrustedOntologyContext, input: PropertyInput): PropertyView {
    assertTrusted(ctx)
    this.requirePerm(ctx, 'ontology:propose')
    const parsed = parsePropertyInput(input as unknown as Record<string, unknown>)
    this.assertObjectInTenant(ctx, 'boss_agent_ontology_entity_types', 'entity_type_id', parsed.entityTypeId)
    const now = this.now().toISOString()
    const id = timeOrderedId(this.now().getTime())
    try {
      this.deps.storage
        .prepare(
          "INSERT INTO boss_agent_ontology_properties (property_id, tenant, entity_type_id, name, property_type, required, unique_flag, sensitivity, enum_values, description, review_status, evidence, confidence, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,json(?),?, 'candidate', json(?), ?, ?, ?)",
        )
        .run(
          id, ctx.tenant, parsed.entityTypeId, parsed.name, parsed.propertyType,
          parsed.required ? 1 : 0, parsed.unique ? 1 : 0, parsed.sensitivity,
          parsed.enumValues ? JSON.stringify(parsed.enumValues) : null,
          parsed.description ?? null,
          JSON.stringify(parsed.evidence ?? []), parsed.confidence ?? null, now, now,
        )
    } catch (error) {
      throw conflictOrRethrow(error, 'ontology-conflict', '同实体下同名属性已存在')
    }
    return this.getProperty(ctx, id)
  }

  getProperty(ctx: TrustedOntologyContext, propertyId: string): PropertyView {
    assertTrusted(ctx)
    const row = this.deps.storage
      .prepare<Record<string, unknown>>(`SELECT *, ${REVIEW_SELECTABLE} FROM boss_agent_ontology_properties WHERE property_id=? AND tenant=?`)
      .get(propertyId, ctx.tenant)
    if (!row) throw new OntologyServiceError('ontology-not-found', 'Property 不存在')
    return {
      propertyId: String(row['property_id']),
      tenant: String(row['tenant']),
      entityTypeId: String(row['entity_type_id']),
      name: String(row['name']),
      propertyType: String(row['property_type']) as PropertyView['propertyType'],
      required: Number(row['required']) === 1,
      unique: Number(row['unique_flag']) === 1,
      sensitivity: String(row['sensitivity']) as PropertyView['sensitivity'],
      enumValues: row['enum_values'] === null ? undefined : (JSON.parse(String(row['enum_values'])) as string[]),
      description: asOptionalString(row['description']),
      evidence: JSON.parse(String(row['evidence'])),
      confidence: asOptionalNumber(row['confidence']),
      reviewStatus: String(row['review_status']) as ReviewStatus,
      createdAt: String(row['created_at']),
      updatedAt: String(row['updated_at']),
    }
  }

  listProperties(ctx: TrustedOntologyContext, entityTypeId: string, status?: ReviewStatus): readonly PropertyView[] {
    assertTrusted(ctx)
    return this.queryObjects(ctx, 'boss_agent_ontology_properties', 'property_id', status, (row) => ({
      propertyId: String(row['property_id']),
      tenant: String(row['tenant']),
      entityTypeId: String(row['entity_type_id']),
      name: String(row['name']),
      propertyType: String(row['property_type']) as PropertyView['propertyType'],
      required: Number(row['required']) === 1,
      unique: Number(row['unique_flag']) === 1,
      sensitivity: String(row['sensitivity']) as PropertyView['sensitivity'],
      enumValues: row['enum_values'] === null ? undefined : (JSON.parse(String(row['enum_values'])) as string[]),
      description: asOptionalString(row['description']),
      evidence: JSON.parse(String(row['evidence'])),
      confidence: asOptionalNumber(row['confidence']),
      reviewStatus: String(row['review_status']) as ReviewStatus,
      createdAt: String(row['created_at']),
      updatedAt: String(row['updated_at']),
    }), 'AND entity_type_id=?', [entityTypeId])
  }

  // ---------------------------------------------------------------------------
  // RelationshipType / 映射
  // ---------------------------------------------------------------------------

  createRelationshipType(ctx: TrustedOntologyContext, input: RelationshipTypeInput): RelationshipTypeView {
    assertTrusted(ctx)
    this.requirePerm(ctx, 'ontology:propose')
    const parsed = parseRelationshipTypeInput(input as unknown as Record<string, unknown>)
    for (const id of [parsed.sourceEntityTypeId, parsed.targetEntityTypeId]) {
      this.assertObjectInTenant(ctx, 'boss_agent_ontology_entity_types', 'entity_type_id', id)
    }
    const now = this.now().toISOString()
    const id = timeOrderedId(this.now().getTime())
    try {
      this.deps.storage
        .prepare(
          "INSERT INTO boss_agent_ontology_relationship_types (relationship_type_id, tenant, name, source_entity_type_id, target_entity_type_id, direction, cardinality, semantic, description, review_status, evidence, confidence, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?, 'candidate', json(?), ?, ?, ?)",
        )
        .run(
          id, ctx.tenant, parsed.name, parsed.sourceEntityTypeId, parsed.targetEntityTypeId,
          parsed.direction, parsed.cardinality, parsed.semantic ?? null, parsed.description ?? null,
          JSON.stringify(parsed.evidence ?? []), parsed.confidence ?? null, now, now,
        )
    } catch (error) {
      throw conflictOrRethrow(error, 'ontology-conflict', '同租户同名关系类型已存在')
    }
    return this.getRelationshipType(ctx, id)
  }

  getRelationshipType(ctx: TrustedOntologyContext, relationshipTypeId: string): RelationshipTypeView {
    assertTrusted(ctx)
    const row = this.deps.storage
      .prepare<Record<string, unknown>>(`SELECT *, ${REVIEW_SELECTABLE} FROM boss_agent_ontology_relationship_types WHERE relationship_type_id=? AND tenant=?`)
      .get(relationshipTypeId, ctx.tenant)
    if (!row) throw new OntologyServiceError('ontology-not-found', 'RelationshipType 不存在')
    return {
      relationshipTypeId: String(row['relationship_type_id']),
      tenant: String(row['tenant']),
      name: String(row['name']),
      sourceEntityTypeId: String(row['source_entity_type_id']),
      targetEntityTypeId: String(row['target_entity_type_id']),
      direction: String(row['direction']) as RelationshipTypeView['direction'],
      cardinality: String(row['cardinality']) as RelationshipTypeView['cardinality'],
      semantic: asOptionalString(row['semantic']),
      description: asOptionalString(row['description']),
      evidence: JSON.parse(String(row['evidence'])),
      confidence: asOptionalNumber(row['confidence']),
      reviewStatus: String(row['review_status']) as ReviewStatus,
      createdAt: String(row['created_at']),
      updatedAt: String(row['updated_at']),
    }
  }

  listRelationshipTypes(ctx: TrustedOntologyContext, status?: ReviewStatus): readonly RelationshipTypeView[] {
    assertTrusted(ctx)
    return this.queryObjects(ctx, 'boss_agent_ontology_relationship_types', 'relationship_type_id', status, (row) => ({
      relationshipTypeId: String(row['relationship_type_id']),
      tenant: String(row['tenant']),
      name: String(row['name']),
      sourceEntityTypeId: String(row['source_entity_type_id']),
      targetEntityTypeId: String(row['target_entity_type_id']),
      direction: String(row['direction']) as RelationshipTypeView['direction'],
      cardinality: String(row['cardinality']) as RelationshipTypeView['cardinality'],
      semantic: asOptionalString(row['semantic']),
      description: asOptionalString(row['description']),
      evidence: JSON.parse(String(row['evidence'])),
      confidence: asOptionalNumber(row['confidence']),
      reviewStatus: String(row['review_status']) as ReviewStatus,
      createdAt: String(row['created_at']),
      updatedAt: String(row['updated_at']),
    }))
  }

  createEntityMapping(ctx: TrustedOntologyContext, input: EntityMappingInput): EntityMappingView {
    assertTrusted(ctx)
    this.requirePerm(ctx, 'ontology:propose')
    const parsed = parseEntityMappingInput(input as unknown as Record<string, unknown>)
    this.assertObjectInTenant(ctx, 'boss_agent_ontology_entity_types', 'entity_type_id', parsed.entityTypeId)
    const now = this.now().toISOString()
    const id = timeOrderedId(this.now().getTime())
    try {
      this.deps.storage
        .prepare(
          "INSERT INTO boss_agent_ontology_entity_mappings (mapping_id, tenant, entity_type_id, connection_id, connector_kind, source_id, table_name, primary_key_strategy, primary_key_columns, review_status, evidence, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,json(?), 'candidate', json(?), ?, ?)",
        )
        .run(
          id, ctx.tenant, parsed.entityTypeId, parsed.connectionId, parsed.connectorKind, parsed.sourceId,
          parsed.tableName, parsed.primaryKeyStrategy, JSON.stringify(parsed.primaryKeyColumns),
          JSON.stringify(parsed.evidence ?? []), now, now,
        )
    } catch (error) {
      throw conflictOrRethrow(error, 'ontology-conflict', '同实体在同一连接同一表上已有映射')
    }
    return this.getEntityMapping(ctx, id)
  }

  getEntityMapping(ctx: TrustedOntologyContext, mappingId: string): EntityMappingView {
    assertTrusted(ctx)
    const row = this.deps.storage
      .prepare<Record<string, unknown>>(`SELECT *, ${REVIEW_SELECTABLE} FROM boss_agent_ontology_entity_mappings WHERE mapping_id=? AND tenant=?`)
      .get(mappingId, ctx.tenant)
    if (!row) throw new OntologyServiceError('ontology-not-found', 'EntityMapping 不存在')
    return {
      mappingId: String(row['mapping_id']),
      tenant: String(row['tenant']),
      entityTypeId: String(row['entity_type_id']),
      connectionId: String(row['connection_id']),
      connectorKind: String(row['connector_kind']) as EntityMappingView['connectorKind'],
      sourceId: String(row['source_id']),
      tableName: String(row['table_name']),
      primaryKeyStrategy: String(row['primary_key_strategy']) as EntityMappingView['primaryKeyStrategy'],
      primaryKeyColumns: JSON.parse(String(row['primary_key_columns'])) as string[],
      evidence: JSON.parse(String(row['evidence'])),
      reviewStatus: String(row['review_status']) as ReviewStatus,
      createdAt: String(row['created_at']),
      updatedAt: String(row['updated_at']),
    }
  }

  listEntityMappings(ctx: TrustedOntologyContext, entityTypeId?: string, status?: ReviewStatus): readonly EntityMappingView[] {
    assertTrusted(ctx)
    return this.queryObjects(ctx, 'boss_agent_ontology_entity_mappings', 'mapping_id', status, (row) => ({
      mappingId: String(row['mapping_id']),
      tenant: String(row['tenant']),
      entityTypeId: String(row['entity_type_id']),
      connectionId: String(row['connection_id']),
      connectorKind: String(row['connector_kind']) as EntityMappingView['connectorKind'],
      sourceId: String(row['source_id']),
      tableName: String(row['table_name']),
      primaryKeyStrategy: String(row['primary_key_strategy']) as EntityMappingView['primaryKeyStrategy'],
      primaryKeyColumns: JSON.parse(String(row['primary_key_columns'])) as string[],
      evidence: JSON.parse(String(row['evidence'])),
      reviewStatus: String(row['review_status']) as ReviewStatus,
      createdAt: String(row['created_at']),
      updatedAt: String(row['updated_at']),
    }), entityTypeId ? 'AND entity_type_id=?' : '', entityTypeId ? [entityTypeId] : [])
  }

  createPropertyMapping(ctx: TrustedOntologyContext, input: PropertyMappingInput): PropertyMappingView {
    assertTrusted(ctx)
    this.requirePerm(ctx, 'ontology:propose')
    const parsed = parsePropertyMappingInput(input as unknown as Record<string, unknown>)
    const mapping = this.getEntityMapping(ctx, parsed.entityMappingId)
    const property = this.getProperty(ctx, parsed.propertyId)
    if (mapping.entityTypeId !== property.entityTypeId) {
      throw new OntologyServiceError('ontology-input-invalid', '属性所属实体与映射实体不一致')
    }
    const now = this.now().toISOString()
    const id = timeOrderedId(this.now().getTime())
    try {
      this.deps.storage
        .prepare(
          "INSERT INTO boss_agent_ontology_property_mappings (mapping_id, tenant, entity_mapping_id, property_id, column_name, transform, review_status, evidence, created_at, updated_at) VALUES (?,?,?,?,?,?, 'candidate', json(?), ?, ?)",
        )
        .run(id, ctx.tenant, parsed.entityMappingId, parsed.propertyId, parsed.columnName, parsed.transform ?? null, JSON.stringify(parsed.evidence ?? []), now, now)
    } catch (error) {
      throw conflictOrRethrow(error, 'ontology-conflict', '同一实体映射下同一属性已映射')
    }
    return this.getPropertyMapping(ctx, id)
  }

  getPropertyMapping(ctx: TrustedOntologyContext, mappingId: string): PropertyMappingView {
    assertTrusted(ctx)
    const row = this.deps.storage
      .prepare<Record<string, unknown>>(`SELECT *, ${REVIEW_SELECTABLE} FROM boss_agent_ontology_property_mappings WHERE mapping_id=? AND tenant=?`)
      .get(mappingId, ctx.tenant)
    if (!row) throw new OntologyServiceError('ontology-not-found', 'PropertyMapping 不存在')
    return {
      mappingId: String(row['mapping_id']),
      tenant: String(row['tenant']),
      entityMappingId: String(row['entity_mapping_id']),
      propertyId: String(row['property_id']),
      columnName: String(row['column_name']),
      transform: asOptionalString(row['transform']),
      evidence: JSON.parse(String(row['evidence'])),
      reviewStatus: String(row['review_status']) as ReviewStatus,
      createdAt: String(row['created_at']),
      updatedAt: String(row['updated_at']),
    }
  }

  listPropertyMappings(ctx: TrustedOntologyContext, entityMappingId: string): readonly PropertyMappingView[] {
    assertTrusted(ctx)
    return this.queryObjects(ctx, 'boss_agent_ontology_property_mappings', 'mapping_id', undefined, (row) => ({
      mappingId: String(row['mapping_id']),
      tenant: String(row['tenant']),
      entityMappingId: String(row['entity_mapping_id']),
      propertyId: String(row['property_id']),
      columnName: String(row['column_name']),
      transform: asOptionalString(row['transform']),
      evidence: JSON.parse(String(row['evidence'])),
      reviewStatus: String(row['review_status']) as ReviewStatus,
      createdAt: String(row['created_at']),
      updatedAt: String(row['updated_at']),
    }), 'AND entity_mapping_id=?', [entityMappingId])
  }

  createRelationshipMapping(ctx: TrustedOntologyContext, input: RelationshipMappingInput): RelationshipMappingView {
    assertTrusted(ctx)
    this.requirePerm(ctx, 'ontology:propose')
    const parsed = parseRelationshipMappingInput(input as unknown as Record<string, unknown>)
    const rel = this.getRelationshipType(ctx, parsed.relationshipTypeId)
    const source = this.getEntityMapping(ctx, parsed.sourceEntityMappingId)
    const target = this.getEntityMapping(ctx, parsed.targetEntityMappingId)
    if (source.entityTypeId !== rel.sourceEntityTypeId) {
      throw new OntologyServiceError('ontology-input-invalid', '源映射实体与关系类型源实体不一致')
    }
    if (target.entityTypeId !== rel.targetEntityTypeId) {
      throw new OntologyServiceError('ontology-input-invalid', '目标映射实体与关系类型目标实体不一致')
    }
    const now = this.now().toISOString()
    const id = timeOrderedId(this.now().getTime())
    try {
      this.deps.storage
        .prepare(
          "INSERT INTO boss_agent_ontology_relationship_mappings (mapping_id, tenant, relationship_type_id, source_entity_mapping_id, target_entity_mapping_id, join_template, join_keys, match_rate, null_rate, key_uniqueness, review_status, evidence, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?, 'candidate', json(?), ?, ?)",
        )
        .run(
          id, ctx.tenant, parsed.relationshipTypeId, parsed.sourceEntityMappingId, parsed.targetEntityMappingId,
          parsed.joinTemplate, JSON.stringify(parsed.joinKeys), parsed.matchRate ?? null, parsed.nullRate ?? null,
          parsed.keyUniqueness ?? null, JSON.stringify(parsed.evidence ?? []), now, now,
        )
    } catch (error) {
      throw conflictOrRethrow(error, 'ontology-conflict', '同一关系的同对映射已存在')
    }
    return this.getRelationshipMapping(ctx, id)
  }

  getRelationshipMapping(ctx: TrustedOntologyContext, mappingId: string): RelationshipMappingView {
    assertTrusted(ctx)
    const row = this.deps.storage
      .prepare<Record<string, unknown>>(`SELECT *, ${REVIEW_SELECTABLE} FROM boss_agent_ontology_relationship_mappings WHERE mapping_id=? AND tenant=?`)
      .get(mappingId, ctx.tenant)
    if (!row) throw new OntologyServiceError('ontology-not-found', 'RelationshipMapping 不存在')
    return {
      mappingId: String(row['mapping_id']),
      tenant: String(row['tenant']),
      relationshipTypeId: String(row['relationship_type_id']),
      sourceEntityMappingId: String(row['source_entity_mapping_id']),
      targetEntityMappingId: String(row['target_entity_mapping_id']),
      joinTemplate: String(row['join_template']),
      joinKeys: JSON.parse(String(row['join_keys'])),
      matchRate: asOptionalNumber(row['match_rate']),
      nullRate: asOptionalNumber(row['null_rate']),
      keyUniqueness: asOptionalNumber(row['key_uniqueness']),
      evidence: JSON.parse(String(row['evidence'])),
      reviewStatus: String(row['review_status']) as ReviewStatus,
      createdAt: String(row['created_at']),
      updatedAt: String(row['updated_at']),
    }
  }

  listRelationshipMappings(ctx: TrustedOntologyContext, relationshipTypeId?: string, status?: ReviewStatus): readonly RelationshipMappingView[] {
    assertTrusted(ctx)
    return this.queryObjects(ctx, 'boss_agent_ontology_relationship_mappings', 'mapping_id', status, (row) => ({
      mappingId: String(row['mapping_id']),
      tenant: String(row['tenant']),
      relationshipTypeId: String(row['relationship_type_id']),
      sourceEntityMappingId: String(row['source_entity_mapping_id']),
      targetEntityMappingId: String(row['target_entity_mapping_id']),
      joinTemplate: String(row['join_template']),
      joinKeys: JSON.parse(String(row['join_keys'])),
      matchRate: asOptionalNumber(row['match_rate']),
      nullRate: asOptionalNumber(row['null_rate']),
      keyUniqueness: asOptionalNumber(row['key_uniqueness']),
      evidence: JSON.parse(String(row['evidence'])),
      reviewStatus: String(row['review_status']) as ReviewStatus,
      createdAt: String(row['created_at']),
      updatedAt: String(row['updated_at']),
    }), relationshipTypeId ? 'AND relationship_type_id=?' : '', relationshipTypeId ? [relationshipTypeId] : [])
  }

  // ---------------------------------------------------------------------------
  // Metric / BusinessRule
  // ---------------------------------------------------------------------------

  createMetric(ctx: TrustedOntologyContext, input: MetricInput): MetricView {
    assertTrusted(ctx)
    this.requirePerm(ctx, 'ontology:propose')
    const parsed = parseMetricInput(input as unknown as Record<string, unknown>)
    this.assertObjectInTenant(ctx, 'boss_agent_ontology_entity_types', 'entity_type_id', parsed.baseEntityTypeId)
    const now = this.now().toISOString()
    const id = timeOrderedId(this.now().getTime())
    try {
      this.deps.storage
        .prepare(
          "INSERT INTO boss_agent_ontology_metrics (metric_id, tenant, name, display_name, description, base_entity_type_id, formula, filter_json, time_scope, currency, org_scope, review_status, evidence, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?, 'candidate', json(?), ?, ?)",
        )
        .run(
          id, ctx.tenant, parsed.name, parsed.displayName ?? null, parsed.description ?? null, parsed.baseEntityTypeId,
          parsed.formula, parsed.filterJson ?? null, parsed.timeScope ?? null, parsed.currency ?? null,
          parsed.orgScope ?? null, JSON.stringify(parsed.evidence ?? []), now, now,
        )
    } catch (error) {
      throw conflictOrRethrow(error, 'ontology-conflict', '同租户同名指标已存在')
    }
    return this.getMetric(ctx, id)
  }

  getMetric(ctx: TrustedOntologyContext, metricId: string): MetricView {
    assertTrusted(ctx)
    const row = this.deps.storage
      .prepare<Record<string, unknown>>(`SELECT *, ${REVIEW_SELECTABLE} FROM boss_agent_ontology_metrics WHERE metric_id=? AND tenant=?`)
      .get(metricId, ctx.tenant)
    if (!row) throw new OntologyServiceError('ontology-not-found', 'Metric 不存在')
    return {
      metricId: String(row['metric_id']),
      tenant: String(row['tenant']),
      name: String(row['name']),
      displayName: asOptionalString(row['display_name']),
      description: asOptionalString(row['description']),
      baseEntityTypeId: String(row['base_entity_type_id']),
      formula: String(row['formula']),
      filterJson: asOptionalString(row['filter_json']),
      timeScope: asOptionalString(row['time_scope']),
      currency: asOptionalString(row['currency']),
      orgScope: asOptionalString(row['org_scope']),
      evidence: JSON.parse(String(row['evidence'])),
      reviewStatus: String(row['review_status']) as ReviewStatus,
      createdAt: String(row['created_at']),
      updatedAt: String(row['updated_at']),
    }
  }

  listMetrics(ctx: TrustedOntologyContext, status?: ReviewStatus): readonly MetricView[] {
    assertTrusted(ctx)
    return this.queryObjects(ctx, 'boss_agent_ontology_metrics', 'metric_id', status, (row) => ({
      metricId: String(row['metric_id']),
      tenant: String(row['tenant']),
      name: String(row['name']),
      displayName: asOptionalString(row['display_name']),
      description: asOptionalString(row['description']),
      baseEntityTypeId: String(row['base_entity_type_id']),
      formula: String(row['formula']),
      filterJson: asOptionalString(row['filter_json']),
      timeScope: asOptionalString(row['time_scope']),
      currency: asOptionalString(row['currency']),
      orgScope: asOptionalString(row['org_scope']),
      evidence: JSON.parse(String(row['evidence'])),
      reviewStatus: String(row['review_status']) as ReviewStatus,
      createdAt: String(row['created_at']),
      updatedAt: String(row['updated_at']),
    }))
  }

  createBusinessRule(ctx: TrustedOntologyContext, input: BusinessRuleInput): BusinessRuleView {
    assertTrusted(ctx)
    this.requirePerm(ctx, 'ontology:propose')
    const parsed = parseBusinessRuleInput(input as unknown as Record<string, unknown>)
    if (parsed.targetEntityTypeId) {
      this.assertObjectInTenant(ctx, 'boss_agent_ontology_entity_types', 'entity_type_id', parsed.targetEntityTypeId)
    }
    const now = this.now().toISOString()
    const id = timeOrderedId(this.now().getTime())
    try {
      this.deps.storage
        .prepare(
          "INSERT INTO boss_agent_ontology_business_rules (rule_id, tenant, name, rule_kind, target_entity_type_id, rule_json, description, review_status, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)",
        )
        .run(id, ctx.tenant, parsed.name, parsed.ruleKind, parsed.targetEntityTypeId ?? null, parsed.ruleJson, parsed.description ?? null, 'candidate', now, now)
    } catch (error) {
      throw conflictOrRethrow(error, 'ontology-conflict', '同租户同名业务规则已存在')
    }
    return this.getBusinessRule(ctx, id)
  }

  getBusinessRule(ctx: TrustedOntologyContext, ruleId: string): BusinessRuleView {
    assertTrusted(ctx)
    const row = this.deps.storage
      .prepare<Record<string, unknown>>(`SELECT *, ${REVIEW_SELECTABLE} FROM boss_agent_ontology_business_rules WHERE rule_id=? AND tenant=?`)
      .get(ruleId, ctx.tenant)
    if (!row) throw new OntologyServiceError('ontology-not-found', 'BusinessRule 不存在')
    return {
      ruleId: String(row['rule_id']),
      tenant: String(row['tenant']),
      name: String(row['name']),
      ruleKind: String(row['rule_kind']) as BusinessRuleView['ruleKind'],
      targetEntityTypeId: asOptionalString(row['target_entity_type_id']),
      ruleJson: String(row['rule_json']),
      description: asOptionalString(row['description']),
      reviewStatus: String(row['review_status']) as ReviewStatus,
      createdAt: String(row['created_at']),
      updatedAt: String(row['updated_at']),
    }
  }

  listBusinessRules(ctx: TrustedOntologyContext, status?: ReviewStatus): readonly BusinessRuleView[] {
    assertTrusted(ctx)
    return this.queryObjects(ctx, 'boss_agent_ontology_business_rules', 'rule_id', status, (row) => ({
      ruleId: String(row['rule_id']),
      tenant: String(row['tenant']),
      name: String(row['name']),
      ruleKind: String(row['rule_kind']) as BusinessRuleView['ruleKind'],
      targetEntityTypeId: asOptionalString(row['target_entity_type_id']),
      ruleJson: String(row['rule_json']),
      description: asOptionalString(row['description']),
      reviewStatus: String(row['review_status']) as ReviewStatus,
      createdAt: String(row['created_at']),
      updatedAt: String(row['updated_at']),
    }))
  }

  // ---------------------------------------------------------------------------
  // 候选状态机（candidate → validated → rejected；published 仅走发布事务）
  // ---------------------------------------------------------------------------

  /**
   * 标记 validated：须先过基础校验。对象 kind 决定校验要求：
   * - relationship_mapping：必须带关联键唯一性/空值率/匹配率（§4.2），且
   *   relationMapping 的关系类型本身必须是 validated 以上；
   * - 其他对象：有证据即可（evidence 非空）。
   * 校验失败抛 ontology-validation-failed，不得标 validated（fail-loud）。
   */
  markValidated(ctx: TrustedOntologyContext, kind: OntologyObjectKind, id: string): void {
    assertTrusted(ctx)
    this.requirePerm(ctx, 'ontology:validate')
    this.transition(ctx, kind, id, 'validated')
  }

  /** 拒绝候选（candidate/validated → rejected）；已发布对象不可拒绝（走版本废止）。 */
  reject(ctx: TrustedOntologyContext, kind: OntologyObjectKind, id: string, reason: string): void {
    assertTrusted(ctx)
    this.requirePerm(ctx, 'ontology:validate')
    if (typeof reason !== 'string' || reason.trim().length === 0) {
      throw new OntologyServiceError('ontology-input-invalid', '拒绝原因必填（审计要求）')
    }
    this.transition(ctx, kind, id, 'rejected')
  }

  private transition(
    ctx: TrustedOntologyContext,
    kind: OntologyObjectKind,
    id: string,
    to: Exclude<ReviewStatus, 'published'>,
  ): void {
    const table = TABLE_OF[kind]
    const pkColumn = PK_OF[kind]
    const row = this.deps.storage
      .prepare<ObjectRow>(`SELECT ${pkColumn} AS id, review_status, created_at, updated_at FROM ${table} WHERE ${pkColumn}=? AND tenant=?`)
      .get(id, ctx.tenant)
    if (!row) throw new OntologyServiceError('ontology-not-found', '对象不存在')
    if (!canTransition(row.review_status, to)) {
      throw new OntologyServiceError(
        'ontology-state-invalid',
        `状态机不允许 ${row.review_status} → ${to}`,
      )
    }
    // 基础校验（§4.2）：关系映射必须带校验率；其余对象必须有证据。
    if (to === 'validated') {
      if (kind === 'relationship_mapping') {
        const rel = this.getRelationshipMapping(ctx, id)
        if (rel.keyUniqueness === undefined || rel.nullRate === undefined || rel.matchRate === undefined) {
          throw new OntologyServiceError('ontology-validation-failed', '关系映射必须先完成关联键唯一性/空值率/匹配率校验')
        }
        const relType = this.getRelationshipType(ctx, rel.relationshipTypeId)
        if (relType.reviewStatus !== 'validated' && relType.reviewStatus !== 'published') {
          throw new OntologyServiceError('ontology-validation-failed', '关系类型未 validated，映射不可 validated')
        }
      } else {
        const evidence = this.readEvidence(ctx, kind, id)
        if (evidence.length === 0) {
          throw new OntologyServiceError('ontology-validation-failed', '无证据（evidence 为空）不可标 validated')
        }
      }
    }
    this.deps.storage
      .prepare(`UPDATE ${table} SET review_status=?, updated_at=? WHERE ${pkColumn}=? AND tenant=? AND review_status=?`)
      .run(to, this.now().toISOString(), id, ctx.tenant, row.review_status)
  }

  private readEvidence(ctx: TrustedOntologyContext, kind: OntologyObjectKind, id: string): unknown[] {
    const table = TABLE_OF[kind]
    const pkColumn = PK_OF[kind]
    const row = this.deps.storage
      .prepare<Record<string, unknown>>(`SELECT evidence FROM ${table} WHERE ${pkColumn}=? AND tenant=?`)
      .get(id, ctx.tenant)
    if (!row) throw new OntologyServiceError('ontology-not-found', '对象不存在')
    if (row['evidence'] === undefined || row['evidence'] === null) return []
    return JSON.parse(String(row['evidence'])) as unknown[]
  }

  // ---------------------------------------------------------------------------
  // SchemaSnapshot 落库（P2 前置项）
  // ---------------------------------------------------------------------------

  saveSchemaSnapshot(
    ctx: TrustedOntologyContext,
    input: {
      connectionId: string
      connectorKind: 'mysql' | 'postgres' | 'http' | 'sqlite'
      sourceId: string
      snapshotJson: string
      tableCount: number
      capturedAt: string
    },
  ): { snapshotId: string } {
    assertTrusted(ctx)
    this.requirePerm(ctx, 'ontology:propose')
    if (!['mysql', 'postgres', 'http', 'sqlite'].includes(input.connectorKind)) {
      throw new OntologyServiceError('ontology-input-invalid', 'connectorKind 非法')
    }
    if (typeof input.snapshotJson !== 'string' || input.snapshotJson.length === 0) {
      throw new OntologyServiceError('ontology-input-invalid', 'snapshotJson 必填')
    }
    if (typeof input.tableCount !== 'number' || !Number.isSafeInteger(input.tableCount) || input.tableCount < 0) {
      throw new OntologyServiceError('ontology-input-invalid', 'tableCount 非法')
    }
    const snapshotId = timeOrderedId(this.now().getTime())
    const now = this.now().toISOString()
    this.deps.storage
      .prepare(
        'INSERT INTO boss_agent_ontology_schema_snapshots (snapshot_id, tenant, connection_id, connector_kind, source_id, snapshot_json, table_count, captured_at, created_at) VALUES (?,?,?,?,?,?,?,?,?)',
      )
      .run(snapshotId, ctx.tenant, input.connectionId, input.connectorKind, input.sourceId, input.snapshotJson, input.tableCount, input.capturedAt, now)
    return { snapshotId }
  }

  latestSchemaSnapshot(ctx: TrustedOntologyContext, connectionId: string): Record<string, unknown> | undefined {
    assertTrusted(ctx)
    return this.deps.storage
      .prepare<Record<string, unknown>>(
        'SELECT snapshot_id, connection_id, connector_kind, source_id, snapshot_json, table_count, captured_at FROM boss_agent_ontology_schema_snapshots WHERE tenant=? AND connection_id=? ORDER BY captured_at DESC LIMIT 1',
      )
      .get(ctx.tenant, connectionId)
  }

  // ---------------------------------------------------------------------------
  // 发布版本（published 只在此事务产生；查询只允许引用未废止的已发布版本）
  // ---------------------------------------------------------------------------

  /**
   * 发布事务：把 validated 对象集合冻结为版本快照。
   * - 确认回执必填（confirmationHash 来自 confirmation 卡 parameterHash）；
   * - 只接受 validated 状态的对象（candidate/rejected 拒绝；published 对象随上一版本）；
   * - deps 记录依赖清单（P4 Capability 依赖检查、P7 关系失效拒查用）。
   */
  publishVersion(
    ctx: TrustedOntologyContext,
    input: {
      entityTypeIds: readonly string[]
      relationshipTypeIds: readonly string[]
      metricIds: readonly string[]
      confirmation: PublishConfirmation
      /** 版本归属的连接：删除连接时据此废止它发出的版本。 */
      sourceConnectionId?: string
    },
  ): OntologyVersionView {
    assertTrusted(ctx)
    this.requirePerm(ctx, 'ontology:publish')
    if (typeof input.confirmation.confirmationHash !== 'string' || input.confirmation.confirmationHash.length === 0) {
      throw new OntologyServiceError('ontology-publish-requires-confirmation', '发布必须携带 Owner 确认回执')
    }
    if (input.entityTypeIds.length === 0) {
      throw new OntologyServiceError('ontology-input-invalid', '发布版本必须包含至少一个实体')
    }
    return this.deps.storage.transaction(() => {
      for (const id of input.entityTypeIds) {
        this.assertStatusForPublish(ctx, 'boss_agent_ontology_entity_types', 'entity_type_id', id)
      }
      for (const id of input.relationshipTypeIds) {
        this.assertStatusForPublish(ctx, 'boss_agent_ontology_relationship_types', 'relationship_type_id', id)
      }
      for (const id of input.metricIds) {
        this.assertStatusForPublish(ctx, 'boss_agent_ontology_metrics', 'metric_id', id)
      }
      const maxRow = this.deps.storage
        .prepare<{ v: number | null }>('SELECT MAX(version) AS v FROM boss_agent_ontology_versions WHERE tenant=?')
        .get(ctx.tenant)
      const nextVersion = (maxRow?.v ?? 0) + 1
      const now = this.now()
      const versionId = timeOrderedId(now.getTime())
      const deps: OntologyVersionDeps = {
        entityTypeIds: [...input.entityTypeIds],
        relationshipTypeIds: [...input.relationshipTypeIds],
        metricIds: [...input.metricIds],
      }
      // 发布时冻结全量语义快照（回滚依据）：逐表取纳入版本的对象行。
      const snapshot: Record<string, unknown> = {
        entityTypes: this.freezeRows(ctx, 'boss_agent_ontology_entity_types', 'entity_type_id', deps.entityTypeIds),
        relationshipTypes: this.freezeRows(ctx, 'boss_agent_ontology_relationship_types', 'relationship_type_id', deps.relationshipTypeIds),
        metrics: this.freezeRows(ctx, 'boss_agent_ontology_metrics', 'metric_id', deps.metricIds),
        confirmedBy: input.confirmation.confirmedBy,
        confirmationHash: input.confirmation.confirmationHash,
        publishedAt: now.toISOString(),
      }
      this.deps.storage
        .prepare(
          'INSERT INTO boss_agent_ontology_versions (version_id, tenant, version, entity_type_ids, relationship_type_ids, metric_ids, snapshot_json, diff_json, deps_json, published_by, published_at, source_connection_id) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
        )
        .run(
          versionId, ctx.tenant, nextVersion, JSON.stringify(deps.entityTypeIds),
          JSON.stringify(deps.relationshipTypeIds), JSON.stringify(deps.metricIds),
          JSON.stringify(snapshot), null, JSON.stringify(deps),
          input.confirmation.confirmedBy, now.toISOString(), input.sourceConnectionId ?? null,
        )
      // 对象行进 published 状态（发布事务内完成，运行时单对象 API 永不可达 published）。
      for (const [table, pk, ids] of [
        ['boss_agent_ontology_entity_types', 'entity_type_id', input.entityTypeIds],
        ['boss_agent_ontology_relationship_types', 'relationship_type_id', input.relationshipTypeIds],
        ['boss_agent_ontology_metrics', 'metric_id', input.metricIds],
      ] as const) {
        for (const id of ids) {
          this.deps.storage
            .prepare(`UPDATE ${table} SET review_status='published', updated_at=? WHERE ${pk}=? AND tenant=? AND review_status='validated'`)
            .run(now.toISOString(), id, ctx.tenant)
        }
      }
      // 物理映射随版本级联发布（P4 Planner 只引用 published 映射）：同一事务内，
      // 纳入版本的实体/关系类型其 validated 映射行一并进 published——运行时单对象
      // API 依旧不可达 published，级联只发生在发布事务。
      for (const [table, whereSql, ids] of [
        ['boss_agent_ontology_entity_mappings', 'entity_type_id', input.entityTypeIds],
        ['boss_agent_ontology_relationship_mappings', 'relationship_type_id', input.relationshipTypeIds],
      ] as const) {
        for (const id of ids) {
          this.deps.storage
            .prepare(`UPDATE ${table} SET review_status='published', updated_at=? WHERE ${whereSql}=? AND tenant=? AND review_status='validated'`)
            .run(now.toISOString(), id, ctx.tenant)
        }
      }
      // 属性随其宿主实体级联发布；属性映射随其宿主实体映射级联发布。
      for (const entityTypeId of input.entityTypeIds) {
        this.deps.storage
          .prepare("UPDATE boss_agent_ontology_properties SET review_status='published', updated_at=? WHERE entity_type_id=? AND tenant=? AND review_status='validated'")
          .run(now.toISOString(), entityTypeId, ctx.tenant)
        this.deps.storage
          .prepare(`UPDATE boss_agent_ontology_property_mappings SET review_status='published', updated_at=? WHERE entity_mapping_id IN
            (SELECT entity_mapping_id FROM boss_agent_ontology_entity_mappings WHERE entity_type_id=? AND tenant=?) AND tenant=? AND review_status='validated'`)
          .run(now.toISOString(), entityTypeId, ctx.tenant, ctx.tenant)
      }
      return {
        versionId,
        tenant: ctx.tenant,
        version: nextVersion,
        deps,
        publishedBy: input.confirmation.confirmedBy,
        publishedAt: now.toISOString(),
        revokedAt: null,
      }
    })
  }

  /** 发布事务内冻结纳入版本的对象行（快照回滚依据）。 */
  private freezeRows(ctx: TrustedOntologyContext, table: string, pkColumn: string, ids: readonly string[]): Record<string, unknown>[] {
    const rows: Record<string, unknown>[] = []
    for (const id of ids) {
      const row = this.deps.storage
        .prepare<Record<string, unknown>>(`SELECT * FROM ${table} WHERE ${pkColumn}=? AND tenant=?`)
        .get(id, ctx.tenant)
      if (!row) throw new OntologyServiceError('ontology-not-found', '发布对象不存在')
      rows.push(row)
    }
    return rows
  }

  resolvePublishedVersion(ctx: TrustedOntologyContext, version: number): OntologyVersionView {
    assertTrusted(ctx)
    const row = this.deps.storage
      .prepare<Record<string, unknown>>(
        'SELECT version_id, tenant, version, entity_type_ids, relationship_type_ids, metric_ids, published_by, published_at, revoked_at FROM boss_agent_ontology_versions WHERE tenant=? AND version=?',
      )
      .get(ctx.tenant, version)
    if (!row) throw new OntologyServiceError('ontology-version-not-found', 'Ontology 版本不存在')
    if (row['revoked_at'] !== null && row['revoked_at'] !== undefined) {
      throw new OntologyServiceError('ontology-version-revoked', 'Ontology 版本已废止，不可引用')
    }
    return {
      versionId: String(row['version_id']),
      tenant: String(row['tenant']),
      version: Number(row['version']),
      deps: {
        entityTypeIds: JSON.parse(String(row['entity_type_ids'])),
        relationshipTypeIds: JSON.parse(String(row['relationship_type_ids'])),
        metricIds: JSON.parse(String(row['metric_ids'])),
      },
      publishedBy: String(row['published_by']),
      publishedAt: String(row['published_at']),
      revokedAt: asOptionalString(row['revoked_at']) ?? null,
    }
  }

  latestPublishedVersion(ctx: TrustedOntologyContext): OntologyVersionView | undefined {
    assertTrusted(ctx)
    const row = this.deps.storage
      .prepare<{ version: number | null }>(
        'SELECT MAX(version) AS version FROM boss_agent_ontology_versions WHERE tenant=? AND revoked_at IS NULL',
      )
      .get(ctx.tenant)
    if (row?.version === null || row?.version === undefined) return undefined
    return this.resolvePublishedVersion(ctx, row.version)
  }

  /**
   * 废止版本（回滚）：关系失效 / SchemaSnapshot 差异标记映射失效后调用。
   * 废止后 resolvePublishedVersion 拒绝该版本——引用它的 Capability 拒查（P7 时序负向用例）。
   */
  revokeVersion(ctx: TrustedOntologyContext, version: number, reason: string): void {
    assertTrusted(ctx)
    this.requirePerm(ctx, 'ontology:publish')
    if (typeof reason !== 'string' || reason.trim().length === 0) {
      throw new OntologyServiceError('ontology-input-invalid', '废止原因必填（审计要求）')
    }
    const result = this.deps.storage
      .prepare('UPDATE boss_agent_ontology_versions SET revoked_at=? WHERE tenant=? AND version=? AND revoked_at IS NULL')
      .run(this.now().toISOString(), ctx.tenant, version)
    if (result.changes === 0) {
      throw new OntologyServiceError('ontology-version-not-found', '版本不存在或已废止')
    }
  }

  /**
   * 依赖检查：给定关系类型 id，列出把它纳入 deps 的所有未废止发布版本。
   * 关系失效（Schema 变化/映射失效）时由控制面调用，决定哪些下游 Capability 需拒查。
   */
  dependentVersions(ctx: TrustedOntologyContext, relationshipTypeId: string): readonly OntologyVersionView[] {
    assertTrusted(ctx)
    const rows = this.deps.storage
      .prepare<Record<string, unknown>>(
        "SELECT version_id, tenant, version, entity_type_ids, relationship_type_ids, metric_ids, published_by, published_at, revoked_at FROM boss_agent_ontology_versions WHERE tenant=? AND revoked_at IS NULL AND relationship_type_ids LIKE ? ORDER BY version",
      )
      .all(ctx.tenant, `%${JSON.stringify(relationshipTypeId).slice(1, -1)}%`)
    return rows.map((row) => this.toVersionView(row)).filter((view) => view.deps.relationshipTypeIds.includes(relationshipTypeId))
  }

  private toVersionView(row: Record<string, unknown>): OntologyVersionView {
    return {
      versionId: String(row['version_id']),
      tenant: String(row['tenant']),
      version: Number(row['version']),
      deps: {
        entityTypeIds: JSON.parse(String(row['entity_type_ids'])),
        relationshipTypeIds: JSON.parse(String(row['relationship_type_ids'])),
        metricIds: JSON.parse(String(row['metric_ids'])),
      },
      publishedBy: String(row['published_by']),
      publishedAt: String(row['published_at']),
      revokedAt: asOptionalString(row['revoked_at']) ?? null,
    }
  }

  // ---------------------------------------------------------------------------
  // 内部
  // ---------------------------------------------------------------------------

  private requirePerm(ctx: TrustedOntologyContext, permission: string): void {
    if (!ctx.hasPermission(permission)) {
      throw new OntologyContextError(`缺少 ${permission} 权限`)
    }
  }

  private assertObjectInTenant(ctx: TrustedOntologyContext, table: string, pkColumn: string, id: string): void {
    const row = this.deps.storage
      .prepare<{ x: number }>(`SELECT 1 AS x FROM ${table} WHERE ${pkColumn}=? AND tenant=?`)
      .get(id, ctx.tenant)
    if (!row) throw new OntologyServiceError('ontology-not-found', '引用对象不存在或不属于当前租户')
  }

  private assertStatusForPublish(ctx: TrustedOntologyContext, table: string, pkColumn: string, id: string): void {
    const row = this.deps.storage
      .prepare<{ review_status: ReviewStatus }>(`SELECT review_status FROM ${table} WHERE ${pkColumn}=? AND tenant=?`)
      .get(id, ctx.tenant)
    if (!row) throw new OntologyServiceError('ontology-not-found', '发布对象不存在')
    if (row.review_status !== 'validated' && row.review_status !== 'published') {
      throw new OntologyServiceError('ontology-state-invalid', `发布只接受 validated 对象（当前 ${row.review_status}）`)
    }
  }

  private queryObjects<T>(
    ctx: TrustedOntologyContext,
    table: string,
    pkColumn: string,
    status: ReviewStatus | undefined,
    map: (row: Record<string, unknown>) => T,
    extraWhere = '',
    extraParams: readonly unknown[] = [],
  ): T[] {
    if (status !== undefined && !REVIEW_STATUSES.includes(status)) {
      throw new OntologyServiceError('ontology-input-invalid', 'status 非法')
    }
    const where = status !== undefined ? 'WHERE tenant=? AND review_status=?' : 'WHERE tenant=?'
    const params = status !== undefined ? [ctx.tenant, status] : [ctx.tenant]
    const rows = this.deps.storage
      .prepare<Record<string, unknown>>(`SELECT * FROM ${table} ${where} ${extraWhere} ORDER BY ${pkColumn}`)
      .all(...params, ...extraParams)
    return rows.map(map)
  }
}

const TABLE_OF: Readonly<Record<OntologyObjectKind, string>> = Object.freeze({
  entity_type: 'boss_agent_ontology_entity_types',
  property: 'boss_agent_ontology_properties',
  relationship_type: 'boss_agent_ontology_relationship_types',
  entity_mapping: 'boss_agent_ontology_entity_mappings',
  property_mapping: 'boss_agent_ontology_property_mappings',
  relationship_mapping: 'boss_agent_ontology_relationship_mappings',
  metric: 'boss_agent_ontology_metrics',
  business_rule: 'boss_agent_ontology_business_rules',
})

const PK_OF: Readonly<Record<OntologyObjectKind, string>> = Object.freeze({
  entity_type: 'entity_type_id',
  property: 'property_id',
  relationship_type: 'relationship_type_id',
  entity_mapping: 'mapping_id',
  property_mapping: 'mapping_id',
  relationship_mapping: 'mapping_id',
  metric: 'metric_id',
  business_rule: 'rule_id',
})

function createdByOf(ctx: TrustedOntologyContext): string {
  return ctx.subject
}

function asOptionalString(value: unknown): string | undefined {
  return value === null || value === undefined ? undefined : String(value)
}

function asOptionalNumber(value: unknown): number | undefined {
  return value === null || value === undefined ? undefined : Number(value)
}

function conflictOrRethrow(error: unknown, code: OntologyErrorCode, message: string): OntologyServiceError {
  const text = String(error)
  if (text.includes('UNIQUE constraint failed')) return new OntologyServiceError(code, message)
  if (error instanceof OntologyModelError) {
    return new OntologyServiceError('ontology-input-invalid', error.message)
  }
  if (error instanceof OntologyServiceError) return error
  return new OntologyServiceError('ontology-input-invalid', text)
}

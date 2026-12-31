/**
 * EIP P4 Semantic Query 单测：Planner 校验链（版本绑定 / 实体-属性-关系已发布 /
 * sensitivity 双处生效 / 模板安全 / DataScope 下推）+ Metric Resolver + 路由治理链。
 * 存储：临时 SQLite + 全量迁移；数据面集成在 tests/connector（受控 mysql 实例，未运行即跳过）。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { BossAgentStorage } from '@boss-agent/storage'
import { loadMigrations } from '@boss-agent/storage/migrations'
import {
  OntologyService,
  OntologyServiceError,
  bindContextResolver,
  createOntologyContext,
  type TrustedOntologyContext,
} from '@boss-agent/ontology'
import {
  SemanticQueryPlanner,
  SemanticQueryError,
  assertTemplateSafe,
  normalizeTemplate,
  parseFormula,
} from '@boss-agent/semantic-query'
import type { CallerContext, CallerContextRegistry } from '@boss-agent/contracts'

function openDb() {
  const dir = mkdtempSync(join(tmpdir(), 'semantic-'))
  const storage = BossAgentStorage.open(join(dir, 'semantic.db'))
  storage.runMigrations(loadMigrations(new URL('../../storage/migrations/', import.meta.url).pathname))
  return { dir, storage }
}

function fakeRegistry(perms: readonly string[], dataScopes: readonly string[] = ['east'], tenant = 't1'): CallerContextRegistry {
  const caller: CallerContext = {
    subject: 'employee-1',
    tenant,
    dataScopes: [...dataScopes],
    permissions: [...perms],
    source: 'development-config',
  }
  return { resolve: () => caller } as unknown as CallerContextRegistry
}

describe('P4 语义查询 Planner', () => {
  let dir: string
  let storage: BossAgentStorage
  let ontology: OntologyService
  let ctxAdmin: TrustedOntologyContext
  let trusted: TrustedOntologyContext
  let planner: SemanticQueryPlanner
  let version: number

  beforeEach(() => {
    ;({ dir, storage } = openDb())
    ontology = new OntologyService({ storage })
    ctxAdmin = createOntologyContext(bindContextResolver(fakeRegistry(['ontology:read', 'ontology:propose', 'ontology:validate', 'ontology:publish'])), null)
    // Planner 侧上下文：ontology:read 足够（只读）；数据范围 east
    trusted = createOntologyContext(bindContextResolver(fakeRegistry(['ontology:read'])), null)
    planner = new SemanticQueryPlanner({ ontology, trusted, allowedScopes: ['east'], scopeColumn: 'region_code' })
  })
  afterEach(() => {
    storage.close()
    rmSync(dir, { recursive: true, force: true })
  })

  /** 建立一个已发布版本：product 实体 + sku/name/sensitivity 属性 + 物理映射 + 字段映射 + stored_in 关系全链。 */
  function fixture() {
    const product = ontology.createEntityType(ctxAdmin, {
      name: 'product',
      displayName: '产品',
      primaryKeyProperties: ['sku'],
      evidence: [{ kind: 'data_sample', source: 'boss_agent_inventory.product', detail: 'SKU 前缀一致' }],
    })
    const sku = ontology.createProperty(ctxAdmin, { entityTypeId: product.entityTypeId, name: 'sku', propertyType: 'string', evidence: [{ kind: 'data_sample', source: 'boss_agent_inventory.product', detail: 'sku 列存在' }] })
    const name = ontology.createProperty(ctxAdmin, { entityTypeId: product.entityTypeId, name: 'name', propertyType: 'string', evidence: [{ kind: 'data_sample', source: 'boss_agent_inventory.product', detail: 'name 列存在' }] })
    const unitPrice = ontology.createProperty(ctxAdmin, { entityTypeId: product.entityTypeId, name: 'unit_price', propertyType: 'number', evidence: [{ kind: 'data_sample', source: 'boss_agent_inventory.product', detail: 'unit_price 列存在' }] })
    const ownerContact = ontology.createProperty(ctxAdmin, { entityTypeId: product.entityTypeId, name: 'owner_contact', propertyType: 'string', sensitivity: 'sensitive', evidence: [{ kind: 'data_sample', source: 'boss_agent_inventory.product', detail: 'owner_contact 列存在' }] })
    const mapping = ontology.createEntityMapping(ctxAdmin, {
      entityTypeId: product.entityTypeId,
      connectionId: 'conn-1',
      connectorKind: 'mysql',
      sourceId: 'boss_agent_inventory',
      tableName: 'product',
      primaryKeyStrategy: 'physical',
      primaryKeyColumns: ['id'],
      evidence: [{ kind: 'data_sample', source: 'information_schema', detail: '列结构与属性对齐' }],
    })
    const pmSku = ontology.createPropertyMapping(ctxAdmin, { entityMappingId: mapping.mappingId, propertyId: sku.propertyId, columnName: 'sku', evidence: [{ kind: 'data_sample', source: 'boss_agent_inventory.product', detail: 'sku 列' }] })
    const pmName = ontology.createPropertyMapping(ctxAdmin, { entityMappingId: mapping.mappingId, propertyId: name.propertyId, columnName: 'name', evidence: [{ kind: 'data_sample', source: 'boss_agent_inventory.product', detail: 'name 列' }] })
    const pmPrice = ontology.createPropertyMapping(ctxAdmin, { entityMappingId: mapping.mappingId, propertyId: unitPrice.propertyId, columnName: 'unit_price', evidence: [{ kind: 'data_sample', source: 'boss_agent_inventory.product', detail: 'unit_price 列' }] })
    const warehouse = ontology.createEntityType(ctxAdmin, {
      name: 'warehouse',
      displayName: '仓库',
      primaryKeyProperties: ['code'],
      evidence: [{ kind: 'data_sample', source: 'boss_agent_inventory.warehouse', detail: '编码规范' }],
    })
    const relation = ontology.createRelationshipType(ctxAdmin, {
      name: 'stored_in',
      sourceEntityTypeId: product.entityTypeId,
      targetEntityTypeId: warehouse.entityTypeId,
      direction: 'directed',
      cardinality: 'N:M',
      evidence: [{ kind: 'foreign_key', source: 'inventory.warehouse_id', detail: 'FK 指向 warehouse.id' }],
    })
    const wMapping = ontology.createEntityMapping(ctxAdmin, {
      entityTypeId: warehouse.entityTypeId,
      connectionId: 'conn-1',
      connectorKind: 'mysql',
      sourceId: 'boss_agent_inventory',
      tableName: 'warehouse',
      primaryKeyStrategy: 'physical',
      primaryKeyColumns: ['id'],
      evidence: [{ kind: 'data_sample', source: 'information_schema', detail: '列结构对齐' }],
    })
    const relMapping = ontology.createRelationshipMapping(ctxAdmin, {
      relationshipTypeId: relation.relationshipTypeId,
      sourceEntityMappingId: mapping.mappingId,
      targetEntityMappingId: wMapping.mappingId,
      joinTemplate: 'JOIN inventory i ON i.product_id = {source}.id',
      joinKeys: [{ sourceColumn: 'id', targetColumn: 'product_id' }],
      keyUniqueness: 0.99, nullRate: 0.01, matchRate: 0.98,
    })
    for (const kind of ['entity_type', 'property', 'entity_mapping', 'property_mapping', 'relationship_type', 'relationship_mapping'] as const) {
      // markValidated 逐个对象；property_mapping 与 entity_mapping 也需 validated
    }
    // 状态推进：全部对象 validated → 发布版本
    for (const id of [product.entityTypeId, warehouse.entityTypeId]) ontology.markValidated(ctxAdmin, 'entity_type', id)
    for (const id of [sku.propertyId, name.propertyId, unitPrice.propertyId, ownerContact.propertyId]) ontology.markValidated(ctxAdmin, 'property', id)
    ontology.markValidated(ctxAdmin, 'entity_mapping', mapping.mappingId)
    ontology.markValidated(ctxAdmin, 'entity_mapping', wMapping.mappingId)
    for (const id of [pmSku.mappingId, pmName.mappingId, pmPrice.mappingId]) ontology.markValidated(ctxAdmin, 'property_mapping', id)
    ontology.markValidated(ctxAdmin, 'relationship_type', relation.relationshipTypeId)
    ontology.markValidated(ctxAdmin, 'relationship_mapping', relMapping.mappingId)
    const published = ontology.publishVersion(ctxAdmin, {
      entityTypeIds: [product.entityTypeId, warehouse.entityTypeId],
      relationshipTypeIds: [relation.relationshipTypeId],
      metricIds: [],
      confirmation: { confirmedBy: 'owner-1', confirmationHash: 'a'.repeat(64) },
    })
    return { product, sku, name, unitPrice, mapping, pmSku, pmName, pmPrice, relation, relMapping, published }
  }

  function planOf(fx: ReturnType<typeof fixture>) {
    return new SemanticQueryPlanner({ ontology, trusted, allowedScopes: ['east'], scopeColumn: 'region_code' })
  }

  describe('版本绑定与 DataScope', () => {
    it('拒查废止版本（ontologyVersion revoked → semantic-plan-invalid）', () => {
      const fx = fixture()
      planner.buildQueryPlan({ entityName: 'product', properties: ['sku'] }, fx.published.version)
      ontology.revokeVersion(ctxAdmin, fx.published.version, '关系映射失效，整版废止')
      expect(() => planner.buildQueryPlan({ entityName: 'product', properties: ['sku'] }, fx.published.version))
        .toThrowError('已废止')
    })

    it('版本不存在拒绝（不发任何 SQL）', () => {
      fixture()
      expect(() => planner.buildQueryPlan({ entityName: 'product', properties: ['sku'] }, 999)).toThrowError('版本不存在')
    })

    it('数据范围为空即拒（fail-closed，对齐 compileSelect）', () => {
      fixture()
      const emptyScopes = new SemanticQueryPlanner({ ontology, trusted, allowedScopes: [], scopeColumn: 'region_code' })
      expect(() => emptyScopes.buildQueryPlan({ entityName: 'product', properties: ['sku'] }, 1)).toThrowError(SemanticQueryError)
      try {
        emptyScopes.buildQueryPlan({ entityName: 'product', properties: ['sku'] }, 1)
      } catch (error) {
        expect((error as SemanticQueryError).code).toBe('semantic-scope-empty')
      }
    })
  })

  describe('实体 / 属性 / 关系发布状态', () => {
    it('未发布实体拒查（candidate 不可经 Planner）', () => {
      const fx = fixture()
      const draft = ontology.createEntityType(ctxAdmin, {
        name: 'supplier', displayName: '供应商', primaryKeyProperties: ['id'],
        evidence: [{ kind: 'data_sample', source: 'x', detail: '候选' }],
      })
      ontology.markValidated(ctxAdmin, 'entity_type', draft.entityTypeId)
      // draft 已 validated 但不在版本 deps 内 → 拒
      try {
        planner.buildQueryPlan({ entityName: 'supplier', properties: ['id'] }, fx.published.version)
        expect.unreachable()
      } catch (error) {
        expect((error as SemanticQueryError).code).toBe('semantic-entity-not-published')
      }
    })

    it('sensitive 属性拒算（第一处：Planner 校验层）', () => {
      const fx = fixture()
      try {
        planner.buildQueryPlan({ entityName: 'product', properties: ['sku', 'owner_contact'] }, fx.published.version)
        expect.unreachable()
      } catch (error) {
        expect((error as SemanticQueryError).code).toBe('semantic-property-sensitive-denied')
      }
    })

    it('sensitive 属性连过滤都不允许（防侧信道）', () => {
      const fx = fixture()
      try {
        planner.buildQueryPlan(
          { entityName: 'product', properties: ['sku'], filters: [{ property: 'owner_contact', operator: 'eq', value: 'x' }] },
          fx.published.version,
        )
        expect.unreachable()
      } catch (error) {
        expect((error as SemanticQueryError).code).toBe('semantic-filter-field-denied')
      }
    })

    it('未发布关系拒绝自动拼接（首期收窄硬约束）', () => {
      const fx = fixture()
      const draftRel = ontology.createRelationshipType(ctxAdmin, {
        name: 'supplied_by', sourceEntityTypeId: fx.product.entityTypeId, targetEntityTypeId: fx.product.entityTypeId,
        direction: 'directed', cardinality: '1:N',
        evidence: [{ kind: 'data_sample', source: 'x', detail: '候选关系' }],
      })
      ontology.markValidated(ctxAdmin, 'relationship_type', draftRel.relationshipTypeId)
      try {
        planner.buildQueryPlan({ entityName: 'product', properties: ['sku'], relationPath: ['supplied_by'] }, fx.published.version)
        expect.unreachable()
      } catch (error) {
        expect((error as SemanticQueryError).code).toBe('semantic-relation-not-published')
      }
    })

    it('关系已发布但无已发布映射同样拒查', () => {
      const fx = fixture()
      // 另一个已发布关系（在版本内），但没建 relationship_mapping
      const rel2 = ontology.createRelationshipType(ctxAdmin, {
        name: 'located_at', sourceEntityTypeId: fx.product.entityTypeId, targetEntityTypeId: fx.product.entityTypeId,
        direction: 'directed', cardinality: '1:N',
        evidence: [{ kind: 'data_sample', source: 'x', detail: '候选' }],
      })
      ontology.markValidated(ctxAdmin, 'relationship_type', rel2.relationshipTypeId)
      const v2 = ontology.publishVersion(ctxAdmin, {
        entityTypeIds: [fx.product.entityTypeId],
        relationshipTypeIds: [fx.relation.relationshipTypeId, rel2.relationshipTypeId],
        metricIds: [],
        confirmation: { confirmedBy: 'owner-1', confirmationHash: 'b'.repeat(64) },
      })
      try {
        planner.buildQueryPlan({ entityName: 'product', properties: ['sku'], relationPath: ['located_at'] }, v2.version)
        expect.unreachable()
      } catch (error) {
        expect((error as SemanticQueryError).code).toBe('semantic-relation-not-published')
      }
    })
  })

  describe('计划生成（受控 SQL 形态）', () => {
    it('生成参数化计划：输出列别名 + JOIN 模板展开 + scope 下推', () => {
      const fx = fixture()
      const plan = planner.buildQueryPlan(
        {
          entityName: 'product',
          properties: ['sku', 'name'],
          relationPath: ['stored_in'],
          filters: [{ property: 'sku', operator: 'eq', value: 'SKU-M-1001' }],
        },
        fx.published.version,
      )
      expect(plan.plan.ontologyVersion).toBe(fx.published.version)
      expect(plan.plan.statement).toContain('SELECT "sku" AS "sku"')
      expect(plan.plan.statement).toContain('JOIN inventory i ON i.product_id = "product".id')
      expect(plan.plan.statement).toContain('WHERE "sku" = ? AND "region_code" IN (?)')
      expect(plan.plan.params).toEqual(['SKU-M-1001', 'east'])
      expect(plan.plan.maxRows).toBe(200)
      expect(plan.plan.timeoutMs).toBe(10_000)
      expect(plan.relationshipMappingIds).toEqual([fx.relMapping.mappingId])
      expect(plan.outputColumns).toEqual(['sku', 'name'])
    })

    it('scopeColumn 缺失即拒（无下推列的实体不可经 EIP 查）', () => {
      const fx = fixture()
      const noScope = new SemanticQueryPlanner({ ontology, trusted, allowedScopes: ['east'] })
      try {
        noScope.buildQueryPlan({ entityName: 'product', properties: ['sku'] }, fx.published.version)
        expect.unreachable()
      } catch (error) {
        expect((error as SemanticQueryError).code).toBe('semantic-mapping-invalid')
      }
    })

    it('maxRows 超上限拒（结果规模约束）', () => {
      const fx = fixture()
      try {
        planner.buildQueryPlan({ entityName: 'product', properties: ['sku'], maxRows: 1001 }, fx.published.version)
        expect.unreachable()
      } catch (error) {
        expect((error as SemanticQueryError).code).toBe('semantic-plan-invalid')
      }
    })
  })

  describe('Metric Resolver（受限 Analytics）', () => {
    function metricFixture() {
      const fx = fixture()
      const metric = ontology.createMetric(ctxAdmin, {
        name: 'total_products',
        baseEntityTypeId: fx.product.entityTypeId,
        formula: 'COUNT(*)',
        evidence: [{ kind: 'data_sample', source: 'boss_agent_inventory.product', detail: '产品总数口径' }],
      })
      ontology.markValidated(ctxAdmin, 'metric', metric.metricId)
      const v2 = ontology.publishVersion(ctxAdmin, {
        entityTypeIds: [fx.product.entityTypeId],
        relationshipTypeIds: [fx.relation.relationshipTypeId],
        metricIds: [metric.metricId],
        confirmation: { confirmedBy: 'owner-1', confirmationHash: 'c'.repeat(64) },
      })
      return { ...fx, metric, published: v2 }
    }

    it('生成受控聚合计划（COUNT + scope 下推）', () => {
      const fx = metricFixture()
      const plan = planner.buildMetricPlan('total_products', fx.published.version)
      expect(plan.plan.statement).toBe('SELECT COUNT(*) AS "count" FROM "product" WHERE "region_code" IN (?)')
      expect(plan.plan.params).toEqual(['east'])
      expect(plan.plan.maxRows).toBe(1)
      expect(plan.plan.ontologyVersion).toBe(fx.published.version)
    })

    it('SUM 公式按已发布属性生成受控聚合', () => {
      const fx = metricFixture()
      const sumMetric = ontology.createMetric(ctxAdmin, {
        name: 'total_price', baseEntityTypeId: fx.product.entityTypeId, formula: 'SUM(unit_price)',
        evidence: [{ kind: 'data_sample', source: 'x', detail: '口径' }],
      })
      ontology.markValidated(ctxAdmin, 'metric', sumMetric.metricId)
      const v3 = ontology.publishVersion(ctxAdmin, {
        entityTypeIds: [fx.product.entityTypeId],
        relationshipTypeIds: [fx.relation.relationshipTypeId],
        metricIds: [fx.metric.metricId, sumMetric.metricId],
        confirmation: { confirmedBy: 'owner-1', confirmationHash: 'd'.repeat(64) },
      })
      const plan = planner.buildMetricPlan('total_price', v3.version)
      expect(plan.plan.statement).toBe('SELECT SUM("unit_price") AS "sum_unit_price" FROM "product" WHERE "region_code" IN (?)')
    })

    it('公式白名单外拒绝（非自由 SQL）', () => {
      expect(() => parseFormula('SELECT 1')).toThrowError('公式非法')
      expect(() => parseFormula('AVG(x)')).toThrowError('公式非法')
      expect(parseFormula('count(*)')).toEqual({ kind: 'count', alias: 'count' })
    })

    it('未发布/不在版本内的 Metric 拒查', () => {
      const fx = metricFixture()
      try {
        planner.buildMetricPlan('nonexistent', fx.published.version)
        expect.unreachable()
      } catch (error) {
        expect((error as SemanticQueryError).code).toBe('semantic-metric-unavailable')
      }
    })
  })

  describe('JOIN 模板安全（独立可测）', () => {
    it('拒绝分号 / 注释 / 禁止词', () => {
      expect(() => assertTemplateSafe('JOIN x ON a=b; DROP TABLE y')).toThrowError('非法字符')
      expect(() => assertTemplateSafe('JOIN x ON a=b -- note')).toThrowError('非法字符')
      expect(() => assertTemplateSafe('JOIN x ON a=b /* c */')).toThrowError('非法字符')
      expect(() => assertTemplateSafe('JOIN x ON a=b UNION SELECT 1')).toThrowError('禁止词')
      expect(() => assertTemplateSafe('JOIN x ON a=b INTO OUTFILE \'/tmp\'')).toThrowError('禁止词')
    })

    it('ON 条件必须全为列等式（拒绝字面量谓词）', () => {
      expect(() => assertTemplateSafe("JOIN x ON a=b AND c='lit'")).toThrowError('列等式')
      expect(() => assertTemplateSafe('JOIN x ON a=b')).not.toThrow()
      expect(() => assertTemplateSafe('JOIN x ON a=b AND c=d')).not.toThrow()
    })

    it('缺 JOIN/ON 或带参数占位即拒', () => {
      expect(() => assertTemplateSafe('CROSS JOIN x')).toThrowError('JOIN 与 ON')
      // ? 不接受：无论落在 ON 等式形态还是占位检查，模板都拒绝参数化
      expect(() => assertTemplateSafe('JOIN x ON a=?')).toThrowError(SemanticQueryError)
      expect(() => assertTemplateSafe('JOIN x ON a=b AND c=?')).toThrowError(SemanticQueryError)
    })

    it('{source} 归一为带引号主表名', () => {
      expect(normalizeTemplate('JOIN inventory i ON i.product_id = {source}.id', 'product')).toBe(
        'JOIN inventory i ON i.product_id = "product".id',
      )
    })
  })
})

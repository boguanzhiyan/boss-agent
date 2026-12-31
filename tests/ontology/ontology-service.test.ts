/**
 * EIP P3 Ontology 单测：领域模型校验、候选状态机、发布/废止版本、依赖检查。
 * 存储：临时 SQLite + 全量迁移（与 boss-agent-knowledge 测试同范式）。
 * 边界：纯元数据，不触达任何外部系统；凭证/数据面不在本包。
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
  OntologyContextError,
  OntologyModelError,
  bindContextResolver,
  createOntologyContext,
  parseCapabilityBinding,
  parseEntityInstanceRef,
  canTransition,
  type TrustedOntologyContext,
} from '@boss-agent/ontology'
import type { CallerContext, CallerContextRegistry } from '@boss-agent/contracts'

function openDb() {
  const dir = mkdtempSync(join(tmpdir(), 'ontology-'))
  const storage = BossAgentStorage.open(join(dir, 'ontology.db'))
  storage.runMigrations(loadMigrations(new URL('../../storage/migrations/', import.meta.url).pathname))
  return { dir, storage }
}

function fakeRegistry(perms: readonly string[], tenant = 't1'): CallerContextRegistry {
  const caller: CallerContext = {
    subject: 'owner-1',
    tenant,
    dataScopes: [],
    permissions: [...perms],
    source: 'development-config',
  }
  return { resolve: () => caller } as unknown as CallerContextRegistry
}

describe('P3 Ontology 领域服务', () => {
  let dir: string
  let storage: BossAgentStorage
  let service: OntologyService
  let ctxAdmin: TrustedOntologyContext
  let ctxReadOnly: TrustedOntologyContext

  beforeEach(() => {
    ;({ dir, storage } = openDb())
    service = new OntologyService({ storage })
    ctxAdmin = createOntologyContext(bindContextResolver(fakeRegistry(['ontology:read', 'ontology:propose', 'ontology:validate', 'ontology:publish'])), null)
    ctxReadOnly = createOntologyContext(bindContextResolver(fakeRegistry(['ontology:read'])), null)
  })
  afterEach(() => {
    storage.close()
    rmSync(dir, { recursive: true, force: true })
  })

  const productInput = {
    name: 'product',
    displayName: '产品',
    primaryKeyProperties: ['sku'],
    evidence: [{ kind: 'data_sample', source: 'boss_agent_inventory.product', detail: 'SKU 前缀一致' }],
  } as const

  function createProductEntity() {
    return service.createEntityType(ctxAdmin, { ...productInput })
  }

  function createValidatedProductInventoryRelations() {
    const product = createProductEntity()
    const warehouse = service.createEntityType(ctxAdmin, {
      name: 'warehouse',
      displayName: '仓库',
      primaryKeyProperties: ['code'],
      evidence: [{ kind: 'data_sample', source: 'boss_agent_inventory.warehouse', detail: '编码规范' }],
    })
    const relation = service.createRelationshipType(ctxAdmin, {
      name: 'stored_in',
      sourceEntityTypeId: product.entityTypeId,
      targetEntityTypeId: warehouse.entityTypeId,
      direction: 'directed',
      cardinality: 'N:M',
      evidence: [{ kind: 'foreign_key', source: 'inventory.warehouse_id', detail: 'FK 指向 warehouse.id' }],
    })
    return { product, warehouse, relation }
  }

  function createEntityMapping(entityTypeId: string, tableName = 'product') {
    return service.createEntityMapping(ctxAdmin, {
      entityTypeId,
      connectionId: 'conn-1',
      connectorKind: 'mysql',
      sourceId: 'boss_agent_inventory',
      tableName,
      primaryKeyStrategy: 'physical',
      primaryKeyColumns: ['id'],
      evidence: [{ kind: 'data_sample', source: 'information_schema', detail: '列结构与属性对齐' }],
    })
  }

  function createRelMapping(relationTypeId: string, sourceMappingId: string, targetMappingId: string, rates?: { keyUniqueness: number; nullRate: number; matchRate: number }) {
    return service.createRelationshipMapping(ctxAdmin, {
      relationshipTypeId: relationTypeId,
      sourceEntityMappingId: sourceMappingId,
      targetEntityMappingId: targetMappingId,
      joinTemplate: 'JOIN inventory i ON i.product_id = {source}.id',
      joinKeys: [{ sourceColumn: 'id', targetColumn: 'product_id' }],
      ...rates,
    })
  }

  describe('权限与可信上下文', () => {
    it('拒绝非可信上下文（纯结构对象）', () => {
      expect(() => service.listEntityTypes({ tenant: 't1', subject: 'x', hasPermission: () => true } as never)).toThrowError(
        OntologyContextError,
      )
    })

    it('无 ontology:propose 权限不能创建实体', () => {
      expect(() => service.createEntityType(ctxReadOnly, { ...productInput })).toThrowError(OntologyContextError)
    })

    it('无 ontology:publish 权限不能发布', async () => {
      const entity = createProductEntity()
      service.markValidated(ctxAdmin, 'entity_type', entity.entityTypeId)
      const validateCtx = createOntologyContext(bindContextResolver(fakeRegistry(['ontology:read', 'ontology:propose', 'ontology:validate'])), null)
      expect(() =>
        service.publishVersion(validateCtx, {
          entityTypeIds: [entity.entityTypeId],
          relationshipTypeIds: [],
          metricIds: [],
          confirmation: { confirmedBy: 'owner-1', confirmationHash: 'hash' },
        }),
      ).toThrowError(OntologyContextError)
    })
  })

  describe('模型校验（fail-loud）', () => {
    it('实体名非法被拒', () => {
      expect(() => service.createEntityType(ctxAdmin, { ...productInput, name: '9bad' })).toThrowError(OntologyModelError)
    })

    it('主键属性列表必填', () => {
      expect(() => service.createEntityType(ctxAdmin, { ...productInput, primaryKeyProperties: [] })).toThrowError(
        OntologyModelError,
      )
    })

    it('enum 属性必须提供 enumValues，非 enum 拒绝 enumValues', () => {
      const entity = createProductEntity()
      expect(() =>
        service.createProperty(ctxAdmin, { entityTypeId: entity.entityTypeId, name: 'status', propertyType: 'enum' }),
      ).toThrowError(OntologyModelError)
      expect(() =>
        service.createProperty(ctxAdmin, {
          entityTypeId: entity.entityTypeId,
          name: 'name',
          propertyType: 'string',
          enumValues: ['a'],
        }),
      ).toThrowError(OntologyModelError)
    })

    it('confidence 必须 0..1', () => {
      expect(() =>
        service.createEntityType(ctxAdmin, { ...productInput, confidence: 1.5 }),
      ).toThrowError(OntologyModelError)
    })

    it('租户隔离：跨租户引用实体被拒', () => {
      const ctxT2 = createOntologyContext(bindContextResolver(fakeRegistry(['ontology:read', 'ontology:propose'], 't2')), null)
      const entity = createProductEntity()
      expect(() =>
        service.createProperty(ctxT2, { entityTypeId: entity.entityTypeId, name: 'name', propertyType: 'string' }),
      ).toThrowError(OntologyServiceError)
    })
  })

  describe('候选状态机', () => {
    it('candidate → validated 需证据；无证据 fail-loud', () => {
      const entity = service.createEntityType(ctxAdmin, {
        name: 'no_evidence_entity',
        primaryKeyProperties: ['code'],
        evidence: [],
      })
      expect(() => service.markValidated(ctxAdmin, 'entity_type', entity.entityTypeId)).toThrowError(
        '无证据',
      )
      const withEvidence = createProductEntity()
      expect(() => service.markValidated(ctxAdmin, 'entity_type', withEvidence.entityTypeId)).not.toThrow()
    })

    it('candidate → published 直跳被拒（published 只能走发布事务）', () => {
      const entity = createProductEntity()
      expect(() => service.markValidated(ctxAdmin, 'entity_type', entity.entityTypeId)).not.toThrow()
      // 状态机函数层面
      expect(canTransition('validated', 'published')).toBe(false)
      expect(canTransition('candidate', 'published')).toBe(false)
    })

    it('rejected 是终态', () => {
      const entity = createProductEntity()
      service.reject(ctxAdmin, 'entity_type', entity.entityTypeId, '证据不足')
      expect(service.getEntityType(ctxAdmin, entity.entityTypeId).reviewStatus).toBe('rejected')
      expect(() => service.markValidated(ctxAdmin, 'entity_type', entity.entityTypeId)).toThrowError(
        'rejected',
      )
    })

    it('关系映射 validated 需三项校验率 + 关系类型已 validated', () => {
      const { product, warehouse, relation } = createValidatedProductInventoryRelations()
      const pm = createEntityMapping(product.entityTypeId)
      const wmReal = createEntityMapping(warehouse.entityTypeId, 'warehouse')
      // 校验率缺失 → fail-loud
      const rmNoRates = createRelMapping(relation.relationshipTypeId, pm.mappingId, wmReal.mappingId)
      expect(() => service.markValidated(ctxAdmin, 'relationship_mapping', rmNoRates.mappingId)).toThrowError(
        '关联键唯一性',
      )
      // 校验率齐但关系类型未 validated → fail-loud（先补校验率：同一映射行更新校验率）
      storage
        .prepare('UPDATE boss_agent_ontology_relationship_mappings SET key_uniqueness=1, null_rate=0, match_rate=1 WHERE mapping_id=?')
        .run(rmNoRates.mappingId)
      expect(() => service.markValidated(ctxAdmin, 'relationship_mapping', rmNoRates.mappingId)).toThrowError(
        '关系类型未 validated',
      )
      // 关系类型 validated 后 → 通过
      service.markValidated(ctxAdmin, 'relationship_type', relation.relationshipTypeId)
      expect(() => service.markValidated(ctxAdmin, 'relationship_mapping', rmNoRates.mappingId)).not.toThrow()
      expect(service.getRelationshipMapping(ctxAdmin, rmNoRates.mappingId).reviewStatus).toBe('validated')
    })
  })

  describe('发布版本', () => {
    it('无确认回执拒绝发布（published 必须 Owner 确认）', () => {
      const entity = createProductEntity()
      service.markValidated(ctxAdmin, 'entity_type', entity.entityTypeId)
      expect(() =>
        service.publishVersion(ctxAdmin, {
          entityTypeIds: [entity.entityTypeId],
          relationshipTypeIds: [],
          metricIds: [],
          confirmation: { confirmedBy: 'owner-1', confirmationHash: '' },
        }),
      ).toThrowError('确认回执')
    })

    it('candidate 对象不能进发布事务', () => {
      const entity = createProductEntity()
      expect(() =>
        service.publishVersion(ctxAdmin, {
          entityTypeIds: [entity.entityTypeId],
          relationshipTypeIds: [],
          metricIds: [],
          confirmation: { confirmedBy: 'owner-1', confirmationHash: 'hash' },
        }),
      ).toThrowError('只接受 validated')
    })

    it('发布成功 → 版本可引用；对象进入 published', () => {
      const entity = createProductEntity()
      service.markValidated(ctxAdmin, 'entity_type', entity.entityTypeId)
      const v1 = service.publishVersion(ctxAdmin, {
        entityTypeIds: [entity.entityTypeId],
        relationshipTypeIds: [],
        metricIds: [],
        confirmation: { confirmedBy: 'owner-1', confirmationHash: 'hash-1' },
      })
      expect(v1.version).toBe(1)
      expect(service.getEntityType(ctxAdmin, entity.entityTypeId).reviewStatus).toBe('published')
      expect(service.resolvePublishedVersion(ctxAdmin, 1).versionId).toBe(v1.versionId)
      expect(service.latestPublishedVersion(ctxAdmin)?.version).toBe(1)
    })

    it('废止后 resolvePublishedVersion 拒绝（旧 Capability 拒查判定基础）', () => {
      const entity = createProductEntity()
      service.markValidated(ctxAdmin, 'entity_type', entity.entityTypeId)
      service.publishVersion(ctxAdmin, {
        entityTypeIds: [entity.entityTypeId],
        relationshipTypeIds: [],
        metricIds: [],
        confirmation: { confirmedBy: 'owner-1', confirmationHash: 'hash' },
      })
      service.revokeVersion(ctxAdmin, 1, '关系失效')
      expect(() => service.resolvePublishedVersion(ctxAdmin, 1)).toThrowError('已废止')
      expect(service.latestPublishedVersion(ctxAdmin)).toBeUndefined()
    })

    it('dependentVersions 列出依赖指定关系的未废止版本；废止后剔除', () => {
      const { product, warehouse, relation } = createValidatedProductInventoryRelations()
      service.markValidated(ctxAdmin, 'entity_type', product.entityTypeId)
      service.markValidated(ctxAdmin, 'entity_type', warehouse.entityTypeId)
      service.markValidated(ctxAdmin, 'relationship_type', relation.relationshipTypeId)
      const v1 = service.publishVersion(ctxAdmin, {
        entityTypeIds: [product.entityTypeId, warehouse.entityTypeId],
        relationshipTypeIds: [relation.relationshipTypeId],
        metricIds: [],
        confirmation: { confirmedBy: 'owner-1', confirmationHash: 'hash' },
      })
      expect(service.dependentVersions(ctxAdmin, relation.relationshipTypeId).map((v) => v.versionId)).toEqual([
        v1.versionId,
      ])
      // 不相关关系 → 空
      expect(service.dependentVersions(ctxAdmin, 'nonexistent-rel-id')).toEqual([])
      service.revokeVersion(ctxAdmin, v1.version, '失效')
      expect(service.dependentVersions(ctxAdmin, relation.relationshipTypeId)).toEqual([])
    })

    it('版本号递增；二次发布 validated→published 幂等可行', () => {
      const e1 = createProductEntity()
      service.markValidated(ctxAdmin, 'entity_type', e1.entityTypeId)
      const v1 = service.publishVersion(ctxAdmin, {
        entityTypeIds: [e1.entityTypeId], relationshipTypeIds: [], metricIds: [],
        confirmation: { confirmedBy: 'owner-1', confirmationHash: 'h1' },
      })
      const e2 = service.createEntityType(ctxAdmin, {
        name: 'supplier',
        primaryKeyProperties: ['code'],
        evidence: [{ kind: 'admin_input', source: 'owner', detail: '管理员录入' }],
      })
      service.markValidated(ctxAdmin, 'entity_type', e2.entityTypeId)
      const v2 = service.publishVersion(ctxAdmin, {
        entityTypeIds: [e1.entityTypeId, e2.entityTypeId], relationshipTypeIds: [], metricIds: [],
        confirmation: { confirmedBy: 'owner-1', confirmationHash: 'h2' },
      })
      expect(v2.version).toBe(v1.version + 1)
    })
  })

  describe('SchemaSnapshot 落库', () => {
    it('保存并取回最新快照', () => {
      const { snapshotId } = service.saveSchemaSnapshot(ctxAdmin, {
        connectionId: 'conn-1',
        connectorKind: 'mysql',
        sourceId: 'boss_agent_inventory',
        snapshotJson: JSON.stringify({ tables: ['product', 'warehouse'] }),
        tableCount: 2,
        capturedAt: '2026-11-17T00:00:00.000Z',
      })
      expect(snapshotId).toBeTruthy()
      const latest = service.latestSchemaSnapshot(ctxAdmin, 'conn-1')
      expect(latest?.snapshot_id).toBe(snapshotId)
      expect(JSON.parse(String(latest?.snapshot_json))).toMatchObject({ tables: ['product', 'warehouse'] })
    })

    it('租户隔离：t2 看不到 t1 快照', () => {
      service.saveSchemaSnapshot(ctxAdmin, {
        connectionId: 'conn-1', connectorKind: 'mysql', sourceId: 'db', snapshotJson: '{}', tableCount: 0, capturedAt: '2026-11-17T00:00:00.000Z',
      })
      const ctxT2 = createOntologyContext(bindContextResolver(fakeRegistry(['ontology:read'], 't2')), null)
      expect(service.latestSchemaSnapshot(ctxT2, 'conn-1')).toBeUndefined()
    })
  })

  describe('EntityInstanceRef / CapabilityBinding（fork 审查新增对象）', () => {
    it('EntityInstanceRef：合法输入通过，主键值非法被拒', () => {
      const ref = parseEntityInstanceRef({
        tenant: 't1',
        entityTypeId: 'et-1',
        connectionId: 'conn-1',
        primaryKeyValues: ['SKU-M-1001'],
        sourceVersion: '2026-11-17T00:00:00.000Z',
      })
      expect(ref.primaryKeyValues).toEqual(['SKU-M-1001'])
      expect(() =>
        parseEntityInstanceRef({ tenant: 't1', entityTypeId: 'et-1', connectionId: 'c', primaryKeyValues: [{ evil: 1 }], sourceVersion: 'v' }),
      ).toThrowError(OntologyModelError)
      expect(() =>
        parseEntityInstanceRef({ tenant: 't1', entityTypeId: 'et-1', connectionId: 'c', primaryKeyValues: ['x'] }),
      ).toThrowError(OntologyModelError)
    })

    it('CapabilityBinding：query/analytics 允许，action 拒绝（P8 启用）', () => {
      const binding = parseCapabilityBinding({
        capabilityName: 'query_inventory',
        connectorId: 'conn-1',
        semanticEntityTypeId: 'et-1',
        executorKind: 'query',
        riskPolicy: 'readonly',
      })
      expect(binding.riskPolicy).toBe('readonly')
      expect(() =>
        parseCapabilityBinding({
          capabilityName: 'update_inventory',
          connectorId: 'conn-1',
          semanticEntityTypeId: 'et-1',
          executorKind: 'action',
          riskPolicy: 'action',
        }),
      ).toThrowError('P8 启用')
    })
  })

  describe('OntologyVersion 契约：ControlledQueryPlan.ontologyVersion', () => {
    it('connector-core 计划可携带 ontologyVersion 且不影响现有构造', async () => {
      const { createSqliteAdapter } = await import('@boss-agent/connector-core')
      const adapter = createSqliteAdapter({ allowedRoots: ['/tmp'], dbPath: '/tmp/does-not-exist.db' })
      // 已有字段仍可用（缺省不传）
      try {
        await expect(
          adapter.executeQuery({ statement: 'SELECT 1', params: [], maxRows: 10, timeoutMs: 1000 }, { tenant: 't', subject: 's' }),
        ).rejects.toThrowError()
        // 新字段可传（adapter 透传，不校验语义）
        await expect(
          adapter.executeQuery(
            { statement: 'SELECT 1', params: [], maxRows: 10, timeoutMs: 1000, ontologyVersion: 1 },
            { tenant: 't', subject: 's' },
          ),
        ).rejects.toThrowError()
      } finally {
        // no closePool on sqlite adapter
      }
    })
  })
})

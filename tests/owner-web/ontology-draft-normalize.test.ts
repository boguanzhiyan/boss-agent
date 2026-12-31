// 草案形态归一（2026-11-24 实测回归）：Boss Agent 提交 AI 形态草案（表在
// evidence 里、属性/关系在顶层），面板与发布物化读面板形态。此前两边错位，
// 面板显示「表 — · 0 个属性 · 0 条关系」，发布把每个实体按「草案缺物理表」
// 跳过并最终失败。
import { describe, expect, it } from 'vitest'
import { fillPrimaryKeys, normalizeOntologyDraft } from '../../apps/owner-web/src/integration/draft-normalize.js'

const aiDraft = {
  basedOnSnapshotId: '01k86urmo0E-LrLpGYX6LfM',
  entityTypes: [
    {
      name: 'Member',
      description: '会员主档',
      evidence: { table: 'members', snapshotId: '01k86urmo0E-LrLpGYX6LfM', columns: ['id', 'memberNo', 'nickname'], note: '主键 id' },
      confidence: 0.9,
    },
    {
      name: 'Order',
      description: '订单头',
      evidence: { table: 'orders', snapshotId: '01k86urmo0E-LrLpGYX6LfM', columns: ['id', 'memberId'], note: '主键 id' },
      confidence: 0.9,
    },
  ],
  properties: [
    { entityTypeName: 'Member', name: 'memberId', columnName: 'id', dataType: 'bigint', evidence: 'members.id 自增主键', confidence: 0.9 },
    { entityTypeName: 'Member', name: 'memberNo', columnName: 'memberNo', dataType: 'char', evidence: '唯一键', confidence: 0.9 },
    { entityTypeName: 'Order', name: 'orderId', columnName: 'id', dataType: 'bigint', evidence: 'orders.id', confidence: 0.9 },
    { entityTypeName: 'Order', name: 'memberId', columnName: 'memberId', dataType: 'bigint', evidence: '列名对齐', confidence: 0.7 },
  ],
  relationships: [
    {
      name: 'Order_placedBy_Member',
      sourceEntityTypeName: 'Order',
      targetEntityTypeName: 'Member',
      joinKeys: [{ sourceColumn: 'orders.memberId', targetColumn: 'members.id' }],
      evidence: { snapshotId: '01k86urmo0E-LrLpGYX6LfM', note: '无外键，列名+类型推断', cardinality: 'N:1' },
      confidence: 0.5,
    },
  ],
  unresolved: [{ topic: '不透明代码列', columns: ['orders.channelCode'] }],
}

describe('ontology draft normalize', () => {
  it('translates the AI draft shape into the panel shape', () => {
    const draft = normalizeOntologyDraft(aiDraft, {
      primaryKeyColumns: table => (table === 'members' || table === 'orders' ? ['id'] : undefined),
    })
    const entities = draft['entityTypes'] as Array<Record<string, unknown>>
    expect(entities.map(entity => entity['table'])).toEqual(['members', 'orders'])
    expect((entities[0]!['properties'] as unknown[]).length).toBe(2)
    // 主键按快照主键列 id 映射到同名属性（Member 的 id 列叫 memberId）。
    expect(entities[0]!['primaryKey']).toEqual(['memberId'])
    expect(entities[1]!['primaryKey']).toEqual(['orderId'])
    const relations = draft['relationshipTypes'] as Array<Record<string, unknown>>
    expect(relations).toHaveLength(1)
    expect(relations[0]).toMatchObject({
      name: 'Order_placedBy_Member',
      fromEntityTypeId: 'Order',
      toEntityTypeId: 'Member',
      cardinality: 'N:1',
      joinEvidence: { fromColumns: ['memberId'], toColumns: ['id'], fromTable: 'orders', toTable: 'members' },
    })
    // 关联列必须保留物理大小写（camelCase），否则 JOIN 模板会指向不存在的列。
    expect((relations[0]!['joinEvidence'] as { fromColumns: string[] }).fromColumns[0]).toBe('memberId')
  })

  it('falls back to the physical id column when no snapshot is available, and stays idempotent', () => {
    const once = normalizeOntologyDraft(aiDraft)
    const entities = once['entityTypes'] as Array<Record<string, unknown>>
    expect(entities[0]!['primaryKey']).toEqual(['memberId'])
    // 二次归一无变化：面板形态（实体都有 table）原样返回。
    expect(normalizeOntologyDraft(once)).toEqual(once)
  })

  it('leaves panel-shaped drafts and empty drafts untouched', () => {
    const panel = { entityTypes: [{ entityTypeId: 'Member', name: 'Member', table: 'members', properties: [] }], relationshipTypes: [] }
    expect(normalizeOntologyDraft(panel)).toBe(panel)
    const empty = { entityTypes: [] }
    expect(normalizeOntologyDraft(empty)).toBe(empty)
  })

  it('translates top-level property-based relationships even when entities already have tables', () => {
    const mixed = {
      entityTypes: [
        {
          name: 'InventoryBalance', table: 'inventory_balance', primaryKey: ['productSku'],
          properties: [{ name: 'productSku', column: 'sku', type: 'varchar' }],
          evidence: ['snapshot'], confidence: 0.9,
        },
        {
          name: 'Product', table: 'product_master', primaryKey: ['skuCode'],
          properties: [{ name: 'skuCode', column: 'sku', type: 'varchar' }],
          evidence: ['snapshot'], confidence: 0.9,
        },
      ],
      relationships: [{
        sourceEntityTypeName: 'InventoryBalance',
        targetEntityTypeName: 'Product',
        joinKeys: [{ sourceProperty: 'productSku', targetProperty: 'skuCode' }],
        evidence: ['fk_inventory_product(sku) references product_master.sku'],
        confidence: 0.96,
      }],
    }

    const once = normalizeOntologyDraft(mixed)
    const relations = once['relationshipTypes'] as Array<Record<string, unknown>>
    expect(relations).toHaveLength(1)
    expect(relations[0]).toMatchObject({
      name: 'InventoryBalance_sku_to_Product_sku',
      relationshipTypeId: 'InventoryBalance_sku_to_Product_sku',
      fromEntityTypeId: 'InventoryBalance',
      toEntityTypeId: 'Product',
      joinEvidence: {
        fromColumns: ['sku'], toColumns: ['sku'],
        fromTable: 'inventory_balance', toTable: 'product_master',
      },
    })
    // 已生成面板关系后，顶层旧 relationships 不得再次翻译或覆盖 Owner 编辑。
    expect(normalizeOntologyDraft(once)).toBe(once)
  })

  it('fills missing primary keys from the snapshot, never overwriting given ones', () => {
    const panel = {
      entityTypes: [
        { name: 'Coupon', table: 'coupons', properties: [{ name: 'couponCode', column: 'couponCode' }] },
        { name: 'Order', table: 'orders', primaryKey: ['orderId'], properties: [{ name: 'orderId', column: 'id' }] },
        // 快照里没有主键（视图/无主键表）：保持未给，不编造。
        { name: 'View', table: 'report_view', properties: [{ name: 'x', column: 'x' }] },
      ],
    }
    const filled = fillPrimaryKeys(panel, {
      primaryKeyColumns: table => ({ coupons: ['couponCode'], orders: ['id'] } as Record<string, string[]>)[table],
    })
    const entities = filled['entityTypes'] as Array<Record<string, unknown>>
    expect(entities[0]!['primaryKey']).toEqual(['couponCode'])
    expect(entities[1]!['primaryKey']).toEqual(['orderId'])
    expect(entities[2]!['primaryKey']).toBeUndefined()
    // 没有快照来源时原样返回（不猜）。
    expect(fillPrimaryKeys(panel, {})).toBe(panel)
  })
  it('recognizes Boss Agent evidence-sentence drafts and source/target/join relations', () => {
    const aiDraft = {
      basedOnSnapshotId: 'snapshot-1',
      entityTypes: [
        {
          name: 'Member',
          description: '会员主档',
          confidence: 0.9,
          evidence: ['retail.members 表，PK id(bigint, autoincrement)', 'unique key uk_members_no(memberNo)'],
        },
      ],
      properties: [
        { entityType: 'Member', name: 'memberId', columnName: 'id', evidence: 'retail.members.id bigint PK', confidence: 0.95 },
        { entityType: 'Member', name: 'memberNo', columnName: 'memberNo', evidence: 'retail.members.memberNo char', confidence: 0.9 },
      ],
      relationships: [
        {
          name: 'CustomerOrder.memberId -> Member.id',
          source: 'CustomerOrder',
          target: 'Member',
          cardinality: 'many-to-one',
          join: { fromColumn: 'retail.orders.memberId', toColumn: 'retail.members.id' },
          evidence: ['命名+类型推断'],
          confidence: 0.7,
        },
      ],
    }
    const draft = normalizeOntologyDraft(aiDraft, {
      primaryKeyColumns: table => (table === 'members' ? ['id'] : undefined),
      repairSkipped: true,
    })
    const entity = (draft['entityTypes'] as Array<Record<string, unknown>>)[0]!
    expect(entity['table']).toBe('members')
    expect(entity['properties']).toHaveLength(2)
    expect(entity['primaryKey']).toEqual(['memberId'])
    const relation = (draft['relationshipTypes'] as Array<Record<string, unknown>>)[0]!
    expect(relation).toMatchObject({
      fromEntityTypeId: 'CustomerOrder',
      toEntityTypeId: 'Member',
      cardinality: 'N:1',
      joinEvidence: { fromColumns: ['memberId'], toColumns: ['id'], fromTable: 'orders', toTable: 'members' },
    })
  })

  it('repairSkipped only clears stale mapping failures for entities that are now mapped', () => {
    const draft = normalizeOntologyDraft({
      entityTypes: [{ name: 'Member', evidence: ['retail.members 表'], properties: [{ name: 'id', column: 'id' }] }],
      skipped: [
        { item: 'Member', reason: '草案缺物理表（table），无法映射，已跳过' },
        { item: 'Coupon', reason: '草案缺物理表（table），无法映射，已跳过' },
        { item: 'Member', reason: '[owner-excluded] 你在草案审阅中排除的实体' },
      ],
    }, { repairSkipped: true })
    expect(draft['skipped']).toEqual([
      { item: 'Coupon', reason: '草案缺物理表（table），无法映射，已跳过' },
      { item: 'Member', reason: '[owner-excluded] 你在草案审阅中排除的实体' },
    ])
  })

})
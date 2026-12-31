import { describe, expect, it } from 'vitest'
import { DIALECTS } from '@boss-agent/contracts'
import {
  compileStructuredQuery,
  StructuredQueryError,
  type StructuredQuery,
  type StructuredQueryEntity,
} from '@boss-agent/owner-web'

const spec: StructuredQueryEntity = {
  entity: 'customer_order',
  table: 'orders',
  scopeField: 'region_code',
  fields: [
    { name: 'region_code', column: 'region_code', physicalType: 'varchar', selectable: true, filterable: true, groupable: true, aggregatable: false, sortable: true, detailVisible: true },
    { name: 'channel_code', column: 'channel', physicalType: 'varchar', selectable: true, filterable: true, groupable: true, aggregatable: false, sortable: true, detailVisible: true },
    { name: 'total_amount', column: 'amount', physicalType: 'decimal(10,2)', selectable: true, filterable: true, groupable: false, aggregatable: true, sortable: true, detailVisible: true },
    { name: 'placed_at', column: 'created_at', physicalType: 'datetime', selectable: true, filterable: true, groupable: false, aggregatable: false, sortable: false, detailVisible: true },
    { name: 'secret_token', column: 'token', physicalType: 'varchar', selectable: false, filterable: false, groupable: false, aggregatable: false, sortable: false, detailVisible: false },
  ],
}

const baseQuery: StructuredQuery = {
  entity: 'customer_order',
  metrics: [{ field: 'total_amount', aggregate: 'sum', alias: '金额合计' }],
  groupBy: ['channel_code'],
  timeRange: {
    field: 'placed_at',
    from: '2026-11-01T00:00:00+08:00',
    to: '2026-11-25T23:59:59+08:00',
  },
  filters: [{ field: 'channel_code', operator: 'in', value: ['app', 'web'] }],
  orderBy: [{ metricIndex: 0, direction: 'desc' }],
  limit: 100,
}

describe('structured query compiler', () => {
  it('compiles grouped, filtered, time-bounded queries with server-derived scope', () => {
    const result = compileStructuredQuery(baseQuery, spec, ['north'], DIALECTS.sqlite)
    expect(result.text).toContain('SUM("amount") AS "金额合计"')
    expect(result.text).toContain('GROUP BY "channel"')
    expect(result.text).toContain('"created_at" >= ? AND "created_at" <= ?')
    expect(result.text).toContain('"channel" IN (?, ?)')
    expect(result.text).toContain('"region_code" IN (?)')
    expect(result.text).toContain('ORDER BY "金额合计" DESC')
    expect(result.params).toEqual([
      'app', 'web',
      '2026-11-01T00:00:00+08:00', '2026-11-25T23:59:59+08:00',
      'north',
    ])
    expect(result.outputColumns).toEqual(['channel_code', '金额合计'])
  })

  it.each([
    ['SQL injection in field', { ...baseQuery, groupBy: ['channel_code; DROP TABLE orders'] }, /字段必须来自/],
    ['physical column', { ...baseQuery, groupBy: ['channel'] }, /字段不在/],
    ['unpublished field', { ...baseQuery, metrics: [{ field: 'secret_token', aggregate: 'sum' }], orderBy: [] }, /不允许用于返回/],
    ['grouping deny', { ...baseQuery, groupBy: ['total_amount'] }, /不允许用于分组/],
    ['aggregate deny', { ...baseQuery, metrics: [{ field: 'channel_code', aggregate: 'sum' }] }, /不允许用于聚合/],
    ['filter operator', { ...baseQuery, filters: [{ field: 'channel_code', operator: 'like', value: 'x' }] }, /操作符不在白名单/],
    ['relative time', { ...baseQuery, timeRange: { field: 'placed_at', from: 'yesterday', to: 'today' } }, /ISO 时间/],
    ['oversized budget', { ...baseQuery, limit: 100000 }, /行数上限/],
    ['bad sort index', { ...baseQuery, orderBy: [{ metricIndex: 5, direction: 'desc' }] }, /下标越界/],
    ['unknown plan field', { ...baseQuery, joinHint: { entity: 'member', connectionId: 'boss-agent-erp-pg', on: 'memberId' } }, /不支持的字段.*joinHint/],
    ['empty scope', baseQuery, /没有有效范围/],
  ])('rejects %s', (_label, query, pattern) => {
    expect(() => compileStructuredQuery(query as never, spec, _label === 'empty scope' ? [] : ['north'], DIALECTS.sqlite)).toThrow(pattern)
  })

  it('supports scalar filters, isNull, between and opening time bounds', () => {
    const result = compileStructuredQuery({
      entity: 'customer_order',
      metrics: [{ field: 'total_amount', aggregate: 'avg' }],
      filters: [
        { field: 'channel_code', operator: 'eq', value: 'app' },
        { field: 'total_amount', operator: 'between', value: [10, 100] },
        { field: 'channel_code', operator: 'isNull' },
      ],
      timeRange: { field: 'placed_at', from: '2026-11-01T00:00:00Z', to: '2026-11-30T00:00:00Z', inclusive: [false, false] },
      limit: 10,
    }, spec, ['north'], DIALECTS.sqlite)
    expect(result.text).toContain('"channel" = ?')
    expect(result.text).toContain('"amount" BETWEEN ? AND ?')
    expect(result.text).toContain('"channel" IS NULL')
    expect(result.text).toContain('"created_at" > ? AND "created_at" < ?')
    expect(result.params).toEqual(['app', 10, 100, '2026-11-01T00:00:00Z', '2026-11-30T00:00:00Z', 'north'])
  })

  it('throws typed error codes for envelope mapping', () => {
    try {
      compileStructuredQuery({ ...baseQuery, groupBy: ['channel'] }, spec, ['north'], DIALECTS.sqlite)
      throw new Error('unexpected success')
    } catch (error) {
      expect(error).toBeInstanceOf(StructuredQueryError)
      expect((error as StructuredQueryError).code).toBe('ontology-field-denied')
    }
  })
})

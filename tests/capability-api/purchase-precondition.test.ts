/**
 * D-4 验收：采购域校验器 PurchaseOrderPreconditionValidator（mock ERP 实证）。
 *
 * - 真 mock ERP：HB03/M-3003 可用 0 + 在途 40（PO-2026-1006）< 申请 50 → 前提仍成立放行；
 * - stub 连接器：在途 60 ≥ 50 → 缺口已补齐拦截；库存 notFound → 不确定拒；参数缺失 → 不确定拒；
 * - 连接器异常 → 向上抛（ExecutionEntry 兜为 unavailable，服务层已覆盖）。
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { HttpClient } from '@boss-agent/connector-http'
import { ErpInventoryConnector } from '@boss-agent/domain-supply-chain'
import { startMockInventoryServer, type MockInventoryServer } from '@boss-agent/mock-inventory-server'
import { BOSS_AGENT_TOOL } from '@boss-agent/contracts'
import {
  PurchaseOrderPreconditionValidator,
  buildBusinessPreconditions,
} from '@boss-agent/capability-api/lib/business-preconditions.js'

const TOOL = BOSS_AGENT_TOOL.createPurchaseOrder
const base = { toolName: TOOL, tenant: 't-huabei', now: new Date() }

describe('D-4：PurchaseOrderPreconditionValidator', () => {
  let erp: MockInventoryServer
  let validator: PurchaseOrderPreconditionValidator
  beforeEach(async () => {
    erp = await startMockInventoryServer()
    const connector = new ErpInventoryConnector(new HttpClient({
      connector: 'inventory-erp',
      baseUrl: erp.url,
      apiKey: 'dev-mock-key',
      timeoutMs: 4000,
      maxRetries: 0,
      totalDeadlineMs: 8000,
    }))
    validator = new PurchaseOrderPreconditionValidator(connector)
  })
  afterEach(async () => { await erp.close() })

  it('真 mock ERP：HB03/M-3003 可用 0 + 在途 40 < 申请 50 → 前提仍成立（ok）', async () => {
    const r = await validator.validate({ ...base, resolvedArguments: { plant: 'HB03', materialCode: 'M-3003', quantity: 50 } })
    expect(r.ok).toBe(true)
  })

  it('stub：在途 60 ≥ 申请 50 → 缺口已补齐（business-precondition-failed）', async () => {
    const stub = new PurchaseOrderPreconditionValidator({
      fetchStock: async () => ({ dto: { available: 0 }, meta: {}, notFound: false }) as never,
      fetchOpenPurchaseOrders: async () => ({
        dto: { plant: 'HB03', materialCode: 'M-3003', tenant: 't-huabei', orders: [{ orderNo: 'PO-X', status: 'APPROVED', orderQty: 60, updatedAt: '' }] },
        meta: {}, notFound: false,
      }) as never,
    })
    const r = await stub.validate({ ...base, resolvedArguments: { plant: 'HB03', materialCode: 'M-3003', quantity: 50 } })
    expect(r.ok).toBe(false)
    if (!r.ok) {
      expect(r.code).toBe('business-precondition-failed')
      expect(r.detail).toContain('缺口已补齐')
    }
  })

  it('stub：库存 notFound / openOrders 缺失 → 结果不确定拒派发（uncertain）', async () => {
    const stub = new PurchaseOrderPreconditionValidator({
      fetchStock: async () => ({ dto: null, meta: {}, notFound: true }) as never,
      fetchOpenPurchaseOrders: async () => ({ dto: null, meta: {}, notFound: true }) as never,
    })
    const r = await stub.validate({ ...base, resolvedArguments: { plant: 'HB03', materialCode: 'M-3003', quantity: 50 } })
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.code).toBe('business-precondition-uncertain')
  })

  it('参数缺失/非法（无 quantity、quantity=0、缺 plant）→ uncertain（不确定不放行）', async () => {
    for (const args of [
      { plant: 'HB03', materialCode: 'M-3003' },
      { plant: 'HB03', materialCode: 'M-3003', quantity: 0 },
      { materialCode: 'M-3003', quantity: 50 },
    ]) {
      const r = await validator.validate({ ...base, resolvedArguments: args })
      expect(r.ok).toBe(false)
      if (!r.ok) expect(r.code).toBe('business-precondition-uncertain')
    }
  })

  it('连接器异常向上抛（由 ExecutionEntry 兜为 business-precondition-unavailable）', async () => {
    const stub = new PurchaseOrderPreconditionValidator({
      fetchStock: async () => { throw new Error('connection refused') },
      fetchOpenPurchaseOrders: async () => { throw new Error('connection refused') },
    })
    await expect(stub.validate({ ...base, resolvedArguments: { plant: 'HB03', materialCode: 'M-3003', quantity: 50 } }))
      .rejects.toThrow('connection refused')
  })

  it('登记表：buildBusinessPreconditions 覆盖 boss_agent_create_purchase_order（唯一获准写工具）', () => {
    const registry = buildBusinessPreconditions({} as never)
    expect([...registry.keys()]).toEqual([BOSS_AGENT_TOOL.createPurchaseOrder])
    expect(registry.get(BOSS_AGENT_TOOL.createPurchaseOrder)).toBeInstanceOf(PurchaseOrderPreconditionValidator)
  })
})

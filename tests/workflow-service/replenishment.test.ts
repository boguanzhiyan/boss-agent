import { describe, expect, it } from 'vitest'
import {
  evaluateReplenishment,
  type IncomingOrder,
  type ReplenishInput,
  type StockSnapshot,
} from '@boss-agent/workflow-service'

function stock(over: Partial<StockSnapshot> = {}): StockSnapshot {
  return {
    plant: 'HB01',
    materialCode: 'M-1002',
    materialName: '不锈钢板 1.5mm',
    unit: 'SHEET',
    quantity: 35,
    available: 35,
    ...over,
  }
}

function input(over: Partial<ReplenishInput> = {}): ReplenishInput {
  return {
    stock: stock(),
    openOrders: [],
    safetyStock: 50,
    targetStock: 100,
    ...over,
  }
}

function order(o: Partial<IncomingOrder> = {}): IncomingOrder {
  return { orderNo: 'PO-X', status: 'PENDING', orderQty: 0, ...o }
}

describe('补货建议纯算法（阶段 D 五组业务用例）', () => {
  it('用例 A：可用 ≥ 安全库存 → STOCK_OK，不计算在途、不补货', () => {
    const r = evaluateReplenishment(input({ stock: stock({ available: 80, quantity: 80 }), openOrders: [order({ orderQty: 999 })] }))
    expect(r.decision).toBe('STOCK_OK')
    expect(r.gap).toBe(0)
    // 库存充足时不依赖采购单
    expect(r.recommendation).toContain('库存充足')
  })

  it('用例 B：可用 35 < 50、无在途 → REPLENISH，gap = 100−35−0 = 65', () => {
    const r = evaluateReplenishment(input({ openOrders: [] }))
    expect(r.decision).toBe('REPLENISH')
    expect(r.incoming).toBe(0)
    expect(r.gap).toBe(65)
    expect(r.incomingOrders).toEqual([])
    expect(r.requiresHumanConfirmation).toBe(true)
    expect(r.recommendation).toContain('65')
  })

  it('用例 C：可用 35、在途 70（PENDING/APPROVED）覆盖目标 → INCOMING_COVERED，gap=0', () => {
    const r = evaluateReplenishment(input({
      openOrders: [order({ orderNo: 'PO-1', status: 'PENDING', orderQty: 30 }), order({ orderNo: 'PO-2', status: 'APPROVED', orderQty: 40 })],
    }))
    expect(r.decision).toBe('INCOMING_COVERED')
    expect(r.incoming).toBe(70)
    expect(r.gap).toBe(0)
    expect(r.incomingOrders).toEqual(['PO-1', 'PO-2'])
  })

  it('用例 D：可用 35、在途 40 部分覆盖 → REPLENISH，gap = 100−35−40 = 25', () => {
    const r = evaluateReplenishment(input({
      openOrders: [order({ orderNo: 'PO-3', status: 'APPROVED', orderQty: 40 })],
    }))
    expect(r.decision).toBe('REPLENISH')
    expect(r.gap).toBe(25)
  })

  it('在途只计 PENDING/APPROVED：DELIVERED 已入库、CANCELLED 无效，均不计入', () => {
    const r = evaluateReplenishment(input({
      openOrders: [
        order({ orderNo: 'D1', status: 'DELIVERED', orderQty: 100 }),
        order({ orderNo: 'C1', status: 'CANCELLED', orderQty: 100 }),
        order({ orderNo: 'A1', status: 'approved', orderQty: 20 }), // 大小写不敏感
      ],
    }))
    expect(r.incoming).toBe(20)
    expect(r.gap).toBe(45) // 100-35-20
    expect(r.incomingOrders).toEqual(['A1'])
  })

  it('用例 E（数据前置校验）：缺/非法数字抛错，不产出虚假建议', () => {
    expect(() => evaluateReplenishment(input({ stock: stock({ available: NaN }) }))).toThrow()
    expect(() => evaluateReplenishment(input({ stock: stock({ available: -1 }) }))).toThrow()
    expect(() => evaluateReplenishment(input({ openOrders: [order({ orderQty: 5 })] , safetyStock: 120, targetStock: 100 }))).toThrow(/不能低于安全库存/)
  })

  it('可用量（而非账面库存）参与判断：账面 96 但可用 0（全被占用）→ 缺货补货', () => {
    const r = evaluateReplenishment(input({ stock: stock({ quantity: 96, available: 0 }) }))
    expect(r.decision).toBe('REPLENISH')
    expect(r.gap).toBe(100)
  })
})

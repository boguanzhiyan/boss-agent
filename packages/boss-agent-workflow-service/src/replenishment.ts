/**
 * 阶段 D：库存预警与补货建议纯计算（不触达外部系统）。
 *
 * 输入：库存查询结果 + 在途采购单（只计未交付、未取消的有效单）+ 业务阈值。
 * 输出：结构化建议（STOCK_OK / INCOMING_COVERED / REPLENISH）。
 *
 * 纯函数、确定性、无副作用，便于先用单元测试锁定 5 组业务用例；
 * compute 步骤与条件网关都复用这里的判定。
 */

export type ReplenishDecision = 'STOCK_OK' | 'INCOMING_COVERED' | 'REPLENISH'

export interface StockSnapshot {
  plant: string
  materialCode: string
  materialName?: string
  unit?: string
  /** 账面库存 */
  quantity: number
  /** 可用量（判断阈值用这个；被预留/占用的不可用） */
  available: number
}

export interface IncomingOrder {
  orderNo: string
  status: string
  /** 在途/订单数量 */
  orderQty: number
}

/** 只有未交付且未取消的采购单计入在途（DELIVERED 已入库、CANCELLED 无效）。 */
const INCOMING_STATUSES = new Set(['PENDING', 'APPROVED'])

export interface ReplenishInput {
  stock: StockSnapshot
  /** 按物料/工厂过滤后的采购单（含已交付/已取消，函数内部再按状态过滤）。 */
  openOrders: IncomingOrder[]
  safetyStock: number
  targetStock: number
}

export interface ReplenishAdvice {
  decision: ReplenishDecision
  plant: string
  materialCode: string
  materialName?: string
  unit?: string
  available: number
  safetyStock: number
  targetStock: number
  /** 计入在途的有效数量 */
  incoming: number
  /** 计入在途的订单号 */
  incomingOrders: string[]
  /** 建议补货数量（无需补货为 0） */
  gap: number
  recommendation: string
  /** 第一版永远 true：只生成建议，不自动下单 */
  requiresHumanConfirmation: boolean
}

export function evaluateReplenishment(input: ReplenishInput): ReplenishAdvice {
  const { stock, safetyStock, targetStock } = input
  const available = nonNegativeInteger(stock.available, 'available')
  const safety = nonNegativeInteger(safetyStock, 'safetyStock')
  const target = nonNegativeInteger(targetStock, 'targetStock')
  if (target < safety) {
    throw new Error(`目标库存(${target})不能低于安全库存(${safety})`)
  }

  const effective = (input.openOrders ?? [])
    .filter((o) => INCOMING_STATUSES.has((o.status ?? '').toUpperCase()))
    .map((o) => ({ orderNo: o.orderNo, qty: nonNegativeInteger(o.orderQty, 'orderQty') }))
  const incoming = effective.reduce((sum, o) => sum + o.qty, 0)
  const incomingOrders = effective.map((o) => o.orderNo)

  const base = {
    plant: stock.plant,
    materialCode: stock.materialCode,
    materialName: stock.materialName,
    unit: stock.unit,
    available,
    safetyStock: safety,
    targetStock: target,
    incoming,
    incomingOrders,
    requiresHumanConfirmation: true,
  }

  // 分支①：可用量达到安全库存——库存充足，结束
  if (available >= safety) {
    return {
      ...base,
      decision: 'STOCK_OK',
      gap: 0,
      recommendation: `库存充足：可用 ${available}${stock.unit ?? ''} ≥ 安全库存 ${safety}，无需补货`,
    }
  }

  // 可用低于安全库存，计算缺口（不考虑在途时的净缺）
  const rawGap = target - available
  // 分支②：在途已覆盖目标缺口——无需新单，跟催在途即可
  const gap = Math.max(0, rawGap - incoming)
  if (gap === 0) {
    return {
      ...base,
      decision: 'INCOMING_COVERED',
      gap: 0,
      recommendation:
        `可用 ${available}${stock.unit ?? ''} 低于安全库存 ${safety}，但在途 ${incoming}（${incomingOrders.join('、') || '无'}）`
        + `已覆盖至目标 ${target}，建议跟催在途到货，暂不下新单`,
    }
  }

  // 分支③：在途不足或无在途——建议补货 gap 件
  const shortage = safety - available
  return {
    ...base,
    decision: 'REPLENISH',
    gap,
    recommendation:
      `建议补货 ${gap}${stock.unit ?? ''}：可用 ${available} 低于安全库存 ${shortage}，`
      + `目标 ${target} − 可用 ${available} − 在途 ${incoming} = 缺口 ${gap}，待人工确认后下单`,
  }
}

function nonNegativeInteger(value: unknown, field: string): number {
  const n = typeof value === 'string' ? Number(value) : value
  if (typeof n !== 'number' || !Number.isFinite(n) || n < 0) {
    throw new Error(`${field} 必须是非负数字，实际：${String(value)}`)
  }
  return n
}

// ── compute handlers（阶段 D 预设 inventory-replenishment-advice 使用）─────────
//
// 这三个纯函数把"上游 ERP 结构化结果"适配成 evaluateReplenishment 的入参，
// 不触达外部系统、不读时钟/环境，便于独立单测与重放。

export const REPLENISH_COMPUTE = {
  evaluate: 'replenishment.evaluate',
  stockOk: 'replenishment.stock-ok',
  finalize: 'replenishment.finalize',
} as const

interface StockOutput {
  plant: string
  materialCode: string
  materialName?: string | null
  unit?: string
  quantity?: number
  available?: number
}

interface OpenOrdersOutput {
  orders?: Array<{ orderNo: string; status: string; orderQty: number }>
}

function requireStock(stepOutputs: ReadonlyMap<number, unknown>): StockOutput {
  // seq=1 是预设中的库存查询步骤（inventory-replenishment-advice@1）
  const stock = stepOutputs.get(1) as StockOutput | undefined
  if (!stock || typeof stock !== 'object' || typeof stock.available !== 'number') {
    throw new Error('缺少上游库存查询结果（steps.1.output.available）')
  }
  return stock
}

function requireOpenOrders(stepOutputs: ReadonlyMap<number, unknown>): IncomingOrder[] {
  const out = stepOutputs.get(2) as OpenOrdersOutput | undefined
  if (!out || typeof out !== 'object' || !Array.isArray(out.orders)) {
    throw new Error('缺少上游在途采购单结果（steps.2.output.orders）')
  }
  return out.orders.map((o) => ({ orderNo: String(o.orderNo), status: String(o.status), orderQty: Number(o.orderQty) }))
}

/** 分支"库存不足"：结合在途单算缺口（REPLENISH / INCOMING_COVERED）。 */
export function computeReplenishment(input: {
  args: unknown
  stepOutputs: ReadonlyMap<number, unknown>
}): ReplenishAdvice {
  const args = (input.args ?? {}) as { safetyStock?: unknown; targetStock?: unknown }
  const stock = requireStock(input.stepOutputs)
  return evaluateReplenishment({
    stock: {
      plant: stock.plant,
      materialCode: stock.materialCode,
      materialName: stock.materialName ?? undefined,
      unit: stock.unit,
      quantity: stock.quantity ?? stock.available ?? 0,
      available: stock.available as number,
    },
    openOrders: requireOpenOrders(input.stepOutputs),
    safetyStock: Number(args.safetyStock),
    targetStock: Number(args.targetStock),
  })
}

/** 分支"库存充足"：不查在途、不计算缺口。 */
export function computeStockOk(input: {
  args: unknown
  stepOutputs: ReadonlyMap<number, unknown>
}): ReplenishAdvice {
  const args = (input.args ?? {}) as { safetyStock?: unknown; targetStock?: unknown }
  const stock = requireStock(input.stepOutputs)
  return evaluateReplenishment({
    stock: {
      plant: stock.plant,
      materialCode: stock.materialCode,
      materialName: stock.materialName ?? undefined,
      unit: stock.unit,
      quantity: stock.quantity ?? stock.available ?? 0,
      available: stock.available as number,
    },
    openOrders: [],
    safetyStock: Number(args.safetyStock),
    targetStock: Number(args.targetStock),
  })
}

/**
 * 结论汇总：两个互斥分支中恰好一个产出建议，这里把它提升为工作流最终产出，
 * 并附上"哪条分支被选中"的可解释字段。
 */
export function computeFinalize(input: {
  stepOutputs: ReadonlyMap<number, unknown>
}): ReplenishAdvice & { branch: 'insufficient' | 'sufficient' } {
  const insufficient = input.stepOutputs.get(3) as ReplenishAdvice | undefined
  const sufficient = input.stepOutputs.get(4) as ReplenishAdvice | undefined
  const chosen = insufficient ?? sufficient
  if (!chosen) throw new Error('两条分支均未产出建议（上游步骤未完成）')
  if (insufficient && sufficient) throw new Error('两条分支同时产出建议（条件守卫配置错误）')
  return {
    ...chosen,
    branch: insufficient ? 'insufficient' : 'sufficient',
  }
}

/** 预设 inventory-replenishment-advice 的 compute 注册表。 */
export const REPLENISHMENT_COMPUTES: ReadonlyMap<string, (input: {
  args: unknown
  stepOutputs: ReadonlyMap<number, unknown>
  workflowInput: unknown
}) => unknown> = new Map([
  [REPLENISH_COMPUTE.evaluate, computeReplenishment],
  [REPLENISH_COMPUTE.stockOk, computeStockOk],
  [REPLENISH_COMPUTE.finalize, computeFinalize],
])

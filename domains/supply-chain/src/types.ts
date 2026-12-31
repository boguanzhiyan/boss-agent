import type { HttpCallMeta } from '@boss-agent/connector-http'

export interface StockLevelDto {
  plant: string
  materialCode: string
  /** 账面库存（阶段 D 起可缺失，判断阈值用 available）。 */
  quantity: number
  /** 可用量：被预留/占用后真正可用的数量（阶段 D 补货判断依据）。 */
  available?: number
  materialName?: string
  unit: string
  tenant: string
}

export interface PurchaseOrderDto {
  orderNo: string
  status: string
  updatedAt: string
  /** H3-2 §8-2：撤销收据（已撤销单据非空；lookupByRef 终局判定依据）。 */
  revokeReceipt?: string | null
  tenant: string
  /** 阶段 D：在途量计算所需字段（按工厂+物料过滤后返回）。 */
  plant?: string
  materialCode?: string
  orderQty?: number
}

/** 按工厂+物料查询的未结采购单集合（阶段 D 在途量来源，只读）。 */
export interface OpenPurchaseOrdersDto {
  plant: string
  materialCode: string
  tenant: string
  orders: Array<{ orderNo: string; status: string; orderQty: number; updatedAt: string }>
}

/** Tool 返回/抛出的统一信封 */
export type ToolEnvelope<T> =
  | { kind: 'data'; data: T; connectorCall: HttpCallMeta }
  | { kind: 'not_found'; data: null; connectorCall: HttpCallMeta }

/** 连接器失败时抛出，message 必须是本信封 JSON（供 Harness error.message 穿透）。 */
export interface ErrorEnvelope {
  __bossAgentError: true
  errorCode: string
  connectorCall: HttpCallMeta
}

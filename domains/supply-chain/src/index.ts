import { ErpInventoryConnector } from './connector.js'
import { assertTrusted, ConnectorContextError, type TrustedConnectorContext } from './context.js'
import type { OpenPurchaseOrdersDto, PurchaseOrderDto, StockLevelDto, ToolEnvelope } from './types.js'

export interface InventoryQuery {
  materialCode: string
  plant: string
}

const PLANT_PATTERN = /^[A-Za-z0-9_-]{1,16}$/

export class InventoryService {
  constructor(private readonly connector: ErpInventoryConnector) {}

  async queryStock(
    ctx: TrustedConnectorContext,
    q: InventoryQuery,
    signal?: AbortSignal,
  ): Promise<ToolEnvelope<StockLevelDto>> {
    assertTrusted(ctx)
    if (!ctx.hasPermission('stock:read')) {
      throw new ConnectorContextError('缺少 stock:read 权限')
    }
    if (!PLANT_PATTERN.test(q.plant) || !ctx.allowedPlants.includes(q.plant)) {
      throw new ConnectorContextError(`工厂 ${q.plant} 不在数据范围内`)
    }
    const result = await this.connector.fetchStock(q.plant, q.materialCode, ctx.tenant, signal)
    if (result.notFound || result.dto === null) {
      return { kind: 'not_found', data: null, connectorCall: result.meta }
    }
    if (result.dto.tenant !== '' && result.dto.tenant !== ctx.tenant) {
      // 响应租户与可信上下文不一致：安全失败，不返回数据
      return { kind: 'not_found', data: null, connectorCall: result.meta }
    }
    return { kind: 'data', data: result.dto, connectorCall: result.meta }
  }

  /**
   * 阶段 D：按工厂+物料查未结采购单（在途量来源）。
   * 工厂范围与库存查询同一规则；采购单状态由调用方（补货算法）过滤。
   */
  async queryOpenPurchaseOrders(
    ctx: TrustedConnectorContext,
    q: InventoryQuery,
    signal?: AbortSignal,
  ): Promise<ToolEnvelope<OpenPurchaseOrdersDto>> {
    assertTrusted(ctx)
    if (!ctx.hasPermission('purchase:read')) {
      throw new ConnectorContextError('缺少 purchase:read 权限')
    }
    if (!PLANT_PATTERN.test(q.plant) || !ctx.allowedPlants.includes(q.plant)) {
      throw new ConnectorContextError(`工厂 ${q.plant} 不在数据范围内`)
    }
    const result = await this.connector.fetchOpenPurchaseOrders(q.plant, q.materialCode, ctx.tenant, signal)
    if (result.notFound || result.dto === null) {
      return { kind: 'not_found', data: null, connectorCall: result.meta }
    }
    if (result.dto.tenant !== '' && result.dto.tenant !== ctx.tenant) {
      return { kind: 'not_found', data: null, connectorCall: result.meta }
    }
    return { kind: 'data', data: result.dto, connectorCall: result.meta }
  }

  async queryPurchaseOrder(
    ctx: TrustedConnectorContext,
    orderNo: string,
    signal?: AbortSignal,
  ): Promise<ToolEnvelope<PurchaseOrderDto>> {
    assertTrusted(ctx)
    if (!ctx.hasPermission('purchase:read')) {
      throw new ConnectorContextError('缺少 purchase:read 权限')
    }
    const result = await this.connector.fetchPurchaseOrder(orderNo, ctx.tenant, signal)
    if (result.notFound || result.dto === null) {
      return { kind: 'not_found', data: null, connectorCall: result.meta }
    }
    if (result.dto.tenant !== '' && result.dto.tenant !== ctx.tenant) {
      return { kind: 'not_found', data: null, connectorCall: result.meta }
    }
    return { kind: 'data', data: result.dto, connectorCall: result.meta }
  }
}

export { ErpInventoryConnector } from './connector.js'
export type {
  CreatePurchaseOrderInput,
  CreatePurchaseOrderResult,
  RevokePurchaseOrderInput,
  RevokePurchaseOrderResult,
  OutcomeQueryResult,
} from './connector.js'
export { ConnectorContextError } from './context.js'
export {
  assertTrusted,
  bindContextResolver,
  createConnectorContext,
  ConnectorContextError as TrustedContextError,
  type TrustedConnectorContext,
  type ConnectorExecutionMode,
  type ContextResolverToken,
} from './context.js'
export type {
  ToolEnvelope,
  StockLevelDto,
  PurchaseOrderDto,
  OpenPurchaseOrdersDto,
  ErrorEnvelope,
} from './types.js'
export type { HttpCallMeta } from '@boss-agent/connector-http'

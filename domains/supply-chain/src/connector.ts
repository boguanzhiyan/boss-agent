import { ConnectorError, HttpClient, type HttpCallMeta } from '@boss-agent/connector-http'
import type { OpenPurchaseOrdersDto, PurchaseOrderDto, StockLevelDto } from './types.js'

/** 写调用入参：幂等键必填（类型层强制），由调用器从 DB 中的 attempt/action 原样转发。 */
export interface CreatePurchaseOrderInput {
  idempotencyKey: string
  supplier: string
  amount: number
  plant: string
  materialCode: string
  orderQty: number
}

export interface RevokePurchaseOrderInput {
  idempotencyKey: string
  /** 撤销理由，仅审计用途，不影响服务端结果。 */
  reason?: string
  /** 本次补偿尝试的 callId，随请求体记录。 */
  callId?: string
}

/** 建单响应（mock 契约：{ orderNo, ref, duplicated }）。 */
export interface CreatePurchaseOrderResult {
  orderNo: string
  ref: string
  duplicated: boolean
  meta: HttpCallMeta
}

/** 撤销响应（mock 契约：{ status, orderNo, receipt, idempotent }）。 */
export interface RevokePurchaseOrderResult {
  orderNo: string
  receipt: string
  idempotent: boolean
  meta: HttpCallMeta
}

export class ErpInventoryConnector {
  constructor(private readonly http: HttpClient) {}

  /** 探活：只报告 up/down，不携带业务数据。 */
  async checkHealth(callerSignal?: AbortSignal): Promise<{ status: 'up' | 'down'; httpStatus: number | null; durationMs: number }> {
    return this.http.checkHealth('/__health', callerSignal)
  }

  async fetchStock(
    plant: string,
    materialCode: string,
    tenant: string,
    callerSignal?: AbortSignal,
  ): Promise<{ dto: StockLevelDto | null; meta: HttpCallMeta; notFound: boolean }> {
    const path = `/api/plants/${encodeURIComponent(plant)}/materials/${encodeURIComponent(materialCode)}/stock`
    try {
      const res = await this.http.getJson<StockLevelDto>(
        path,
        guardStock,
        callerSignal,
        tenant,
      )
      return { dto: res.data, meta: res.meta, notFound: false }
    } catch (error) {
      if (error instanceof ConnectorError && error.httpStatus === 404) {
        return { dto: null, meta: error.meta, notFound: true }
      }
      throw error
    }
  }

  async fetchPurchaseOrder(
    orderNo: string,
    tenant: string,
    callerSignal?: AbortSignal,
  ): Promise<{ dto: PurchaseOrderDto | null; meta: HttpCallMeta; notFound: boolean }> {
    const path = `/api/purchase-orders/${encodeURIComponent(orderNo)}`
    try {
      const res = await this.http.getJson<PurchaseOrderDto>(path, guardOrder, callerSignal, tenant)
      return { dto: res.data, meta: res.meta, notFound: false }
    } catch (error) {
      if (error instanceof ConnectorError && error.httpStatus === 404) {
        return { dto: null, meta: error.meta, notFound: true }
      }
      throw error
    }
  }

  /** 阶段 D：按工厂+物料查未结采购单（只读；用于在途量计算）。 */
  async fetchOpenPurchaseOrders(
    plant: string,
    materialCode: string,
    tenant: string,
    callerSignal?: AbortSignal,
  ): Promise<{ dto: OpenPurchaseOrdersDto | null; meta: HttpCallMeta; notFound: boolean }> {
    const path =
      `/api/purchase-orders/open?plant=${encodeURIComponent(plant)}`
      + `&materialCode=${encodeURIComponent(materialCode)}`
    try {
      const res = await this.http.getJson<OpenPurchaseOrdersDto>(path, guardOpenOrders, callerSignal, tenant)
      return { dto: res.data, meta: res.meta, notFound: false }
    } catch (error) {
      if (error instanceof ConnectorError && error.httpStatus === 404) {
        return { dto: null, meta: error.meta, notFound: true }
      }
      throw error
    }
  }

  /**
   * 建单（写，H3-3 §4.2-2）：幂等键必填，经 postJson 逐调用转发；
   * 响应体经 guard 校验，畸形 → bad-response（调用器按矩阵映射 uncertain）。
   */
  async createPurchaseOrder(
    input: CreatePurchaseOrderInput,
    tenant: string,
    callerSignal?: AbortSignal,
  ): Promise<CreatePurchaseOrderResult> {
    const res = await this.http.postJson<{ orderNo: string; ref: string; duplicated: boolean }>(
      '/api/purchase-orders',
      {
        supplier: input.supplier,
        amount: input.amount,
        plant: input.plant,
        materialCode: input.materialCode,
        orderQty: input.orderQty,
      },
      guardCreateResult,
      { idempotencyKey: input.idempotencyKey, tenant },
      callerSignal,
    )
    return { ...res.data, meta: res.meta }
  }

  /**
   * 撤销采购单（写，H3-3 §4.2-2）：幂等键必填（comp: 前缀补偿键，类型层强制）。
   * 404（单据不存在或跨租户）原样上抛，由调用器按矩阵映射 not-found-safe。
   */
  async revokePurchaseOrder(
    orderNo: string,
    input: RevokePurchaseOrderInput,
    tenant: string,
    callerSignal?: AbortSignal,
  ): Promise<RevokePurchaseOrderResult> {
    const path = `/api/purchase-orders/${encodeURIComponent(orderNo)}/revoke`
    const res = await this.http.postJson<{ orderNo: string; receipt: string; idempotent: boolean }>(
      path,
      { reason: input.reason ?? 'workflow-compensation', callId: input.callId ?? null },
      guardRevokeResult,
      { idempotencyKey: input.idempotencyKey, tenant },
      callerSignal,
    )
    return { ...res.data, meta: res.meta }
  }

  /**
   * 按幂等键查询写入结果（H3-3 段 5，OutcomeLookup 的连接器面）。
   * 只读 GET /api/outcomes/:key；found=false 属正常应答（非 404 异常）。
   */
  async lookupOutcome(
    idempotencyKey: string,
    tenant: string,
    callerSignal?: AbortSignal,
  ): Promise<OutcomeQueryResult & { meta: HttpCallMeta }> {
    const path = `/api/outcomes/${encodeURIComponent(idempotencyKey)}`
    const res = await this.http.getJson<OutcomeQueryResult>(path, guardOutcomeResult, callerSignal, tenant)
    return { ...res.data, meta: res.meta }
  }
}

/** GET /api/outcomes/:key 应答（H3-3 段 3 mock 契约）。 */
export interface OutcomeQueryResult {
  found: boolean
  kind?: 'succeeded'
  operation?: 'create' | 'revoke'
  externalRef?: string
  orderNo?: string
}

function guardStock(u: unknown): StockLevelDto {
  if (u !== null && typeof u === 'object') {
    const r = u as Record<string, unknown>
    if (
      typeof r.plant === 'string' &&
      typeof r.materialCode === 'string' &&
      typeof r.quantity === 'number' &&
      Number.isFinite(r.quantity) &&
      typeof r.unit === 'string' &&
      typeof r.tenant === 'string' &&
      r.tenant.length > 0
    ) {
      return {
        plant: r.plant,
        materialCode: r.materialCode,
        quantity: r.quantity,
        // 阶段 D：ERP 若提供可用量则保留，否则由领域层按 quantity 兜底
        ...(typeof r.available === 'number' && Number.isFinite(r.available) ? { available: r.available } : {}),
        ...(typeof r.materialName === 'string' ? { materialName: r.materialName } : {}),
        unit: r.unit,
        tenant: r.tenant,
      }
    }
  }
  throw new Error('stock 响应不符合 schema')
}

function guardOpenOrders(u: unknown): OpenPurchaseOrdersDto {
  if (u !== null && typeof u === 'object') {
    const r = u as Record<string, unknown>
    if (
      typeof r.plant === 'string' &&
      typeof r.materialCode === 'string' &&
      typeof r.tenant === 'string' &&
      r.tenant.length > 0 &&
      Array.isArray(r.orders)
    ) {
      const orders = r.orders.map((o) => {
        const row = o as Record<string, unknown>
        if (
          typeof row.orderNo !== 'string' ||
          typeof row.status !== 'string' ||
          typeof row.orderQty !== 'number' ||
          !Number.isFinite(row.orderQty)
        ) {
          throw new Error('open-purchase-orders 明细不符合 schema')
        }
        return {
          orderNo: row.orderNo,
          status: row.status,
          orderQty: row.orderQty,
          updatedAt: typeof row.updatedAt === 'string' ? row.updatedAt : '',
        }
      })
      return { plant: r.plant, materialCode: r.materialCode, tenant: r.tenant, orders }
    }
  }
  throw new Error('open-purchase-orders 响应不符合 schema')
}

function guardOrder(u: unknown): PurchaseOrderDto {
  if (u !== null && typeof u === 'object') {
    const r = u as Record<string, unknown>
    if (
      typeof r.orderNo === 'string' &&
      typeof r.status === 'string' &&
      typeof r.updatedAt === 'string' &&
      typeof r.tenant === 'string' &&
      r.tenant.length > 0
    ) {
      return {
        orderNo: r.orderNo,
        status: r.status,
        updatedAt: r.updatedAt,
        tenant: r.tenant,
        // 阶段 4：透传可选业务字段（订单审批分档依据 orderQty；此前被裁剪）。
        plant: typeof r.plant === 'string' ? r.plant : undefined,
        materialCode: typeof r.materialCode === 'string' ? r.materialCode : undefined,
        orderQty: typeof r.orderQty === 'number' ? r.orderQty : undefined,
        revokeReceipt: typeof r.revokeReceipt === 'string' ? r.revokeReceipt : null,
      }
    }
  }
  throw new Error('purchase-order 响应不符合 schema')
}

function guardCreateResult(u: unknown): { orderNo: string; ref: string; duplicated: boolean } {
  if (u !== null && typeof u === 'object') {
    const r = u as Record<string, unknown>
    if (typeof r.orderNo === 'string' && r.orderNo.length > 0 && typeof r.ref === 'string' && typeof r.duplicated === 'boolean') {
      return { orderNo: r.orderNo, ref: r.ref, duplicated: r.duplicated }
    }
  }
  throw new Error('create-purchase-order 响应不符合 schema')
}

function guardRevokeResult(u: unknown): { orderNo: string; receipt: string; idempotent: boolean } {
  if (u !== null && typeof u === 'object') {
    const r = u as Record<string, unknown>
    if (typeof r.orderNo === 'string' && typeof r.receipt === 'string' && r.receipt.length > 0 && typeof r.idempotent === 'boolean') {
      return { orderNo: r.orderNo, receipt: r.receipt, idempotent: r.idempotent }
    }
  }
  throw new Error('revoke-purchase-order 响应不符合 schema')
}

function guardOutcomeResult(u: unknown): OutcomeQueryResult {
  if (u !== null && typeof u === 'object') {
    const r = u as Record<string, unknown>
    if (r.found === false) return { found: false }
    if (
      r.found === true &&
      r.kind === 'succeeded' &&
      typeof r.externalRef === 'string' && r.externalRef.length > 0 &&
      (r.operation === 'create' || r.operation === 'revoke') &&
      typeof r.orderNo === 'string'
    ) {
      return { found: true, kind: 'succeeded', operation: r.operation, externalRef: r.externalRef, orderNo: r.orderNo }
    }
  }
  throw new Error('outcome 响应不符合 schema')
}

import { BOSS_AGENT_TOOL } from '@boss-agent/contracts'
import type { ExternalCaller, ExternalOutcome, WorkflowRepository } from '@boss-agent/workflow'
import type { ErpInventoryConnector, OpenPurchaseOrdersDto, PurchaseOrderDto, StockLevelDto } from '@boss-agent/domain-supply-chain'
import { ConnectorError } from '@boss-agent/connector-http'

/**
 * 阶段 E：工作流经真实 HTTP 连接器调用（模拟）企业 ERP 的 ExternalCaller。
 *
 * ExternalCaller 入参只有 workflowId/stepId/callId（不含工具名与参数）；
 * 工具名、参数快照、租户全部从引擎实例/步骤解析，调用方无法自报。
 *
 * 与 capability 单工具管道使用同一个 ErpInventoryConnector（HttpClient）：
 * 真正发起 HTTP、带 X-BossAgent-Tenant/Authorization、走超时/重试/错误映射。
 * 权限/工厂范围由逐步 GovernanceStepAuthorizer 在调用前判定
 * （拒绝时调度器根本不会调用本类）。
 *
 * 阶段 D：除 externalRef 外回传结构化 result（写入 steps.output_json），
 * 供下游条件表达式与 compute 节点引用。result 只含业务数据，不含租户等内部字段。
 */
export class SupplyChainCaller implements ExternalCaller {
  constructor(
    private readonly connector: ErpInventoryConnector,
    private readonly engineWorkflows: WorkflowRepository,
  ) {}

  async call(input: {
    workflowId: string
    stepId: string
    callId: string
    idempotencyKey: string | null
  }): Promise<ExternalOutcome> {
    const workflow = this.engineWorkflows.getWorkflow(input.workflowId)
    const step = this.engineWorkflows.getStep(input.stepId)
    if (!workflow || !step) {
      return { httpStatus: 0, effect: 'uncertain', failureCode: 'step-unresolved' }
    }
    const tenant = workflow.tenant
    // 执行器已把解析后的实际入参写入 input_json；回退到定义快照兼容旧数据
    const args = parseArgs(step.inputJson ?? step.argumentsSnapshot)

    try {
      if (step.toolName === BOSS_AGENT_TOOL.queryStock) {
        const plant = String(args.plant ?? '')
        const materialCode = String(args.materialCode ?? '')
        const res = await this.connector.fetchStock(plant, materialCode, tenant)
        if (res.notFound || res.dto === null) {
          return { httpStatus: 404, effect: 'failed-no-side-effect', failureCode: 'not-found' }
        }
        const dto = res.dto as StockLevelDto
        return {
          httpStatus: res.meta.httpStatus ?? 200,
          effect: 'succeeded',
          externalRef: `stock:${dto.plant}:${dto.materialCode}`,
          // 可用量缺失时按账面库存兜底（ERP 未提供预留信息）
          result: {
            plant: dto.plant,
            materialCode: dto.materialCode,
            materialName: dto.materialName ?? null,
            unit: dto.unit,
            quantity: dto.quantity,
            available: dto.available ?? dto.quantity,
          },
        }
      }
      if (step.toolName === BOSS_AGENT_TOOL.queryPurchaseOrder) {
        const orderNo = String(args.orderNo ?? '')
        const res = await this.connector.fetchPurchaseOrder(orderNo, tenant)
        if (res.notFound || res.dto === null) {
          return { httpStatus: 404, effect: 'failed-no-side-effect', failureCode: 'not-found' }
        }
        const dto = res.dto as PurchaseOrderDto
        return {
          httpStatus: res.meta.httpStatus ?? 200,
          effect: 'succeeded',
          externalRef: `order:${dto.orderNo}`,
          result: {
            orderNo: dto.orderNo,
            status: dto.status,
            updatedAt: dto.updatedAt,
            plant: dto.plant ?? null,
            materialCode: dto.materialCode ?? null,
            orderQty: dto.orderQty ?? null,
          },
        }
      }
      if (step.toolName === BOSS_AGENT_TOOL.queryOpenPurchaseOrders) {
        const plant = String(args.plant ?? '')
        const materialCode = String(args.materialCode ?? '')
        const res = await this.connector.fetchOpenPurchaseOrders(plant, materialCode, tenant)
        if (res.notFound || res.dto === null) {
          return { httpStatus: 404, effect: 'failed-no-side-effect', failureCode: 'not-found' }
        }
        const dto = res.dto as OpenPurchaseOrdersDto
        return {
          httpStatus: res.meta.httpStatus ?? 200,
          effect: 'succeeded',
          externalRef: `open-orders:${dto.plant}:${dto.materialCode}:${dto.orders.length}`,
          result: {
            plant: dto.plant,
            materialCode: dto.materialCode,
            orders: dto.orders,
          },
        }
      }
      // ── H3-3 段 5：正向写分支（§5.2 矩阵）────────────────────────────
      // 幂等键以 DB 中 attempt 行为准（执行器传入），原样转发连接器；
      // 缺键在 HttpClient postJson 层即拒发（configuration）→ 不会产生无键写。
      if (step.toolName === BOSS_AGENT_TOOL.createPurchaseOrder) {
        if (typeof input.idempotencyKey !== 'string' || input.idempotencyKey.length === 0) {
          // fail-closed：无键即不外呼（矩阵"缺键"行的调用器防线）
          return { httpStatus: 0, effect: 'failed-no-side-effect', failureCode: 'missing-idempotency-key' }
        }
        const res = await this.connector.createPurchaseOrder(
          {
            idempotencyKey: input.idempotencyKey,
            supplier: String(args.supplier ?? 'boss-agent-workflow'),
            amount: typeof args.amount === 'number' ? args.amount : 0,
            plant: String(args.plant ?? ''),
            materialCode: String(args.materialCode ?? ''),
            orderQty: typeof args.orderQty === 'number' ? args.orderQty : 1,
          },
          tenant,
        )
        return {
          httpStatus: res.meta.httpStatus ?? 200,
          // duplicated=true：服务端同键重放命中等价于首次成功（§5.2 矩阵）
          effect: 'succeeded',
          externalRef: res.orderNo,
          result: { orderNo: res.orderNo, duplicated: res.duplicated },
        }
      }
      return { httpStatus: 0, effect: 'uncertain', failureCode: `unknown-tool:${step.toolName}` }
    } catch (error) {
      if (error instanceof ConnectorError) {
        const status = error.httpStatus ?? 0
        if (status >= 400 && status < 500) {
          return { httpStatus: status, effect: 'failed-no-side-effect', failureCode: error.kind }
        }
        return { httpStatus: status, effect: 'uncertain', failureCode: error.kind }
      }
      return { httpStatus: 0, effect: 'uncertain', failureCode: 'connector-error' }
    }
  }
}

function parseArgs(snapshot: string | null): Record<string, unknown> {
  if (!snapshot) return {}
  try {
    const v = JSON.parse(snapshot) as unknown
    return v && typeof v === 'object' ? (v as Record<string, unknown>) : {}
  } catch {
    return {}
  }
}

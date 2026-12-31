import type { CompensationCaller, ExternalOutcome, OutcomeLookup, LookupResult, WorkflowRepository } from '@boss-agent/workflow'
import type { ErpInventoryConnector } from '@boss-agent/domain-supply-chain'
import { ConnectorError } from '@boss-agent/connector-http'

/**
 * H3-3 段 5：真实补偿撤销调用器（绑定登记表 `boss_agent_revoke_purchase_order` 行）。
 *
 * 与正向 SupplyChainCaller 分离（H3-2 §6.1 既有约束）：只处理补偿撤销，
 * 幂等键（comp: 前缀）从引擎动作行原样转发连接器，不落任何本地重试。
 * 租户取自引擎工作流行（与正向 caller 同一事实源），不由补偿参数自报。
 *
 * outcome 映射（§5.2 矩阵）：
 *  - 2xx + guard 通过（含 idempotent 重放）→ succeeded（externalRef=收据）
 *  - 404（单据不存在/跨租户）→ failed-no-side-effect（not-found-safe）
 *  - 4xx 业务拒绝（409 等）→ failed-no-side-effect（契约保证未生效）
 *  - 超时 / 5xx / 网络中断 / guard 失败 → uncertain（结果未知，禁自动重试）
 */
export class ErpCompensationCaller implements CompensationCaller {
  constructor(
    private readonly connector: ErpInventoryConnector,
    private readonly workflows: WorkflowRepository,
  ) {}

  async compensate(input: {
    workflowId: string
    stepId: string
    actionId: string
    originalCallId: string
    originalExternalRef: string
    reverseTool: string
    arguments: Record<string, unknown> | null
    callId: string
    idempotencyKey: string
  }): Promise<ExternalOutcome> {
    // reverseTool 显式映射：未知逆向工具不猜测端点（fail-closed）
    if (input.reverseTool !== 'boss_agent_revoke_purchase_order') {
      return { httpStatus: 0, effect: 'uncertain', failureCode: `unknown-tool:${input.reverseTool}` }
    }
    const tenant = this.workflows.getWorkflow(input.workflowId)?.tenant
    if (!tenant) {
      return { httpStatus: 0, effect: 'uncertain', failureCode: 'workflow-unresolved' }
    }
    try {
      const res = await this.connector.revokePurchaseOrder(
        input.originalExternalRef,
        { idempotencyKey: input.idempotencyKey, reason: 'workflow-compensation', callId: input.callId },
        tenant,
      )
      return {
        httpStatus: res.meta.httpStatus ?? 200,
        effect: 'succeeded',
        externalRef: res.receipt,
        result: { orderNo: res.orderNo, receipt: res.receipt, idempotent: res.idempotent },
      }
    } catch (error) {
      return mapWriteError(error)
    }
  }
}

/**
 * H3-3 段 5：真实 OutcomeLookup 实现（mock 契约 `GET /api/outcomes/:key`）。
 *
 * 只读：全路径仅 GET（P43 负向验收）；查询失败/超时/非契约响应 → unknown，
 * 绝不臆断。键优先：idempotencyKey（正向 wf: / 补偿 comp: 原样转发）；
 * 键为 null 时按 externalRef（单据号）回查单据状态。
 * 租户上下文随查询传入（H3-3 对端口的可选扩展）：缺租户按 unknown 处理
 * （fail-closed——mock 建单键/单据归属都按租户隔离，无租户不查询）。
 */
export class ErpOutcomeLookup implements OutcomeLookup {
  constructor(private readonly connector: ErpInventoryConnector) {}

  async lookup(query: {
    externalSystem: string
    idempotencyKey: string | null
    callId: string
    externalRef: string | null
    tenant?: string
  }): Promise<LookupResult> {
    if (!query.tenant) {
      return { kind: 'unknown', reason: 'no-tenant-context' }
    }
    if (query.idempotencyKey) {
      return this.lookupByKey(query.idempotencyKey, query.tenant)
    }
    if (query.externalRef) {
      return this.lookupByRef(query.externalRef, query.tenant)
    }
    return { kind: 'unknown', reason: 'no-query-handle' }
  }

  private async lookupByKey(key: string, tenant: string): Promise<LookupResult> {
    try {
      const res = await this.connector.lookupOutcome(key, tenant)
      if (!res.found) {
        // not-found 仅当契约保证"未登记=未执行"时安全；mock 契约成立，
        // 真实 ERP 的该前提属 P48 核验项（未核验前不得登记 erp-contract 级条目）。
        return { kind: 'not-found-safe' }
      }
      return { kind: 'found-success', externalRef: res.externalRef ?? '' }
    } catch (error) {
      return { kind: 'unknown', reason: error instanceof Error ? error.message.slice(0, 200) : 'lookup-error' }
    }
  }

  private async lookupByRef(ref: string, tenant: string): Promise<LookupResult> {
    const orderNo = ref.startsWith('order:') ? ref.slice('order:'.length) : ref
    if (orderNo.length === 0) {
      return { kind: 'unknown', reason: 'empty-external-ref' }
    }
    try {
      const res = await this.connector.fetchPurchaseOrder(orderNo, tenant)
      if (res.notFound || res.dto === null) {
        return { kind: 'not-found-safe' }
      }
      if (res.dto.status === 'CANCELLED' && typeof res.dto.revokeReceipt === 'string' && res.dto.revokeReceipt.length > 0) {
        return { kind: 'found-success', externalRef: res.dto.revokeReceipt }
      }
      // 单据存在但无撤销终局凭据：查询点无法断言撤销结果
      return { kind: 'unknown', reason: `order-status:${res.dto.status}` }
    } catch (error) {
      return { kind: 'unknown', reason: error instanceof Error ? error.message.slice(0, 200) : 'lookup-error' }
    }
  }
}

/** 写路径错误分类（§5.2 矩阵）：4xx=契约保证未生效；其余一律 uncertain。 */
export function mapWriteError(error: unknown): ExternalOutcome {
  if (error instanceof ConnectorError) {
    const status = error.httpStatus ?? 0
    if (status >= 400 && status < 500) {
      return { httpStatus: status, effect: 'failed-no-side-effect', failureCode: error.kind }
    }
    return { httpStatus: status, effect: 'uncertain', failureCode: error.kind }
  }
  return { httpStatus: 0, effect: 'uncertain', failureCode: 'connector-error' }
}

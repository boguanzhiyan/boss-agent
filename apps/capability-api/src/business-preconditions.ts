/**
 * D-4：采购域业务前提校验器（mock ERP 验证口径）。
 *
 * 只读复核（fetchStock / fetchOpenPurchaseOrders），零外部写。判定口径
 * （设计 §3，可讨论的默认值，客户化时按域调整）：**只有"前提已消失"才阻断**——
 * 可用量+未结采购在途已覆盖申请量时，批准时的缺口不再成立，按旧批准执行就是
 * 超量采购；其他变化仍放行（少量采购只是延迟）。
 *
 * fail-closed（2026-10-24 裁决）：连接器异常由 ExecutionEntry 兜为
 * business-precondition-unavailable；查不到/数据缺失/参数非法由本类返回
 * business-precondition-uncertain——不确定不放行。
 */
import { BOSS_AGENT_TOOL } from '@boss-agent/contracts'
import type { BusinessPreconditionValidator } from '@boss-agent/workflow-service'
import type { ErpInventoryConnector } from '@boss-agent/domain-supply-chain'

type ErpReads = Pick<ErpInventoryConnector, 'fetchStock' | 'fetchOpenPurchaseOrders'>

export class PurchaseOrderPreconditionValidator implements BusinessPreconditionValidator {
  constructor(private readonly erp: ErpReads) {}

  async validate(input: {
    toolName: string
    resolvedArguments: Record<string, unknown>
    tenant: string
    now: Date
  }): Promise<{ ok: true } | { ok: false; code: string; detail: string }> {
    const args = input.resolvedArguments
    const plant = typeof args.plant === 'string' ? args.plant : ''
    const materialCode = typeof args.materialCode === 'string' ? args.materialCode : ''
    const quantity = Number(args.quantity ?? args.orderQty)
    if (!plant || !materialCode || !Number.isFinite(quantity) || quantity <= 0) {
      return {
        ok: false,
        code: 'business-precondition-uncertain',
        detail: '复核参数缺失/非法（plant/materialCode/quantity）——不确定不放行',
      }
    }
    const [stock, open] = await Promise.all([
      this.erp.fetchStock(plant, materialCode, input.tenant),
      this.erp.fetchOpenPurchaseOrders(plant, materialCode, input.tenant),
    ])
    // 查不到 = 结果不确定（库存行缺失不等同于"可用 0"——那可能是主数据缺口）
    if (stock.notFound || stock.dto === null || typeof stock.dto.available !== 'number'
        || open.notFound || open.dto === null) {
      return {
        ok: false,
        code: 'business-precondition-uncertain',
        detail: `复核结果不确定（stock=${stock.notFound || stock.dto === null ? 'missing' : 'ok'}/openOrders=${open.notFound || open.dto === null ? 'missing' : 'ok'}）——不确定不放行`,
      }
    }
    const available = stock.dto.available
    // 在途=未结采购（mock ERP 的 open 端点含 CANCELLED 行，须排除——取消单不是供给）
    const incoming = open.dto.orders
      .filter((o) => o.status !== 'CANCELLED')
      .reduce((sum, o) => sum + (typeof o.orderQty === 'number' ? o.orderQty : 0), 0)
    if (available + incoming >= quantity) {
      return {
        ok: false,
        code: 'business-precondition-failed',
        detail: `缺口已补齐：可用 ${available} + 在途 ${incoming} ≥ 申请 ${quantity}（批准时缺口已不成立）`,
      }
    }
    return { ok: true }
  }
}

/**
 * 业务前提校验登记表（D-4）：装配期显式登记，唯一开关（无环境变量）。
 * 当前唯一获准进入派发路径的写工具是 boss_agent_create_purchase_order；
 * 新增写工具进入派发路径前必须先在此登记对应校验器（缺登记拒派发）。
 */
export function buildBusinessPreconditions(erp: ErpReads): ReadonlyMap<string, BusinessPreconditionValidator> {
  return new Map<string, BusinessPreconditionValidator>([
    [BOSS_AGENT_TOOL.createPurchaseOrder, new PurchaseOrderPreconditionValidator(erp)],
  ])
}

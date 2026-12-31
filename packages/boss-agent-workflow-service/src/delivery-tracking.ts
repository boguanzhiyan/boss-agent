/**
 * H5：到货跟踪与跟催流程的 compute 纯函数（delivery-tracking@1）。
 *
 * 写边界（H5 批复）：全部为纯函数、无副作用、不触达外部系统。"跟催清单"
 * 是本层结构化 JSON 输出（单号/数量/状态/最近更新/跟催建议），**不发送任何
 * 外部通知、不修改采购单、不产生 ERP 写入**——真实跟催动作（邮件/电话/ERP
 * 状态变更）不在本流程范围内。
 *
 * 输入来源：① 库存查询（steps.1.output.available）+ ② 未结采购单集合
 * （steps.2.output.orders，open 端点不过滤状态，消费方按状态分诊）+ 工作流
 * 入参（plant/materialCode/reason）。数值均来自真实 mock ERP 数据与调用方
 * 入参，无硬编码业务结论。
 */

import type { GenericComputeInput } from './generic-computes.js'

// ── 数据结构 ────────────────────────────────────────────────────────────────

/** 跟踪申请入参（create 时由调用方给出，compute 校验必填项）。 */
export interface TrackingRequestInput {
  plant: string
  materialCode: string
  /** 跟踪事由（必填，进入清单与审计，便于确认人判断）。 */
  reason: string
}

export type OrderStatusClass = 'incoming' | 'delivered' | 'cancelled'

export interface TrackedOrder {
  orderNo: string
  status: string
  statusClass: OrderStatusClass
  orderQty: number
  updatedAt: string | null
  /** 跟催建议（仅 incoming 有；delivered/cancelled 不需要动作）。 */
  action: string | null
}

export interface DeliveryDraftOutput {
  kind: 'chase-list'
  plant: string
  materialCode: string
  materialName?: string | null
  unit?: string | null
  /** 库存可用量（steps.1）。 */
  available: number
  /** 在途合计（PENDING + APPROVED 的 orderQty 之和）。 */
  incomingQty: number
  /** 在途覆盖判定：可用量 + 在途量是否达到"可维持生产"的最低线。 */
  coverage: 'covered' | 'tight' | 'insufficient'
  orders: TrackedOrder[]
  /** 需跟催的单据数（incoming 类）。 */
  chaseCount: number
  reason: string
  /** 确认门关闭前永远 true：清单待人工确认，不自动执行跟催。 */
  requiresHumanConfirmation: true
  /** 写边界声明：本清单是流程内 JSON，未发送任何外部通知、未改任何采购单。 */
  externalWrite: 'none'
}

/** 人工确认门决议镜像（与 generic-computes ApprovalGateOutput 同构）。 */
export interface DeliveryGateOutput {
  decision: 'approved' | 'rejected'
  approvalId: string
  decisionId: string
  approverSubject: string
  reason: string
  decidedAt: string
  selfApproved: boolean
}

export type DeliveryConclusion =
  | (DeliveryDraftOutput & {
      approval: {
        decision: 'approved' | 'rejected'
        approver: string
        reason: string
        selfApproved: boolean
        decidedAt: string
      }
      outcome: 'chase-list-confirmed' | 'chase-list-rejected'
      message: string
    })

// ── 内部工具 ────────────────────────────────────────────────────────────────

function requireRequest(input: GenericComputeInput): TrackingRequestInput {
  // steps 2/3/4/5 的静态 arguments 均为 {}；申请入参统一从工作流入参读
  const src = ((input.workflowInput ?? {}) as Record<string, unknown>)
  const plant = typeof src.plant === 'string' ? src.plant.trim() : ''
  const materialCode = typeof src.materialCode === 'string' ? src.materialCode.trim() : ''
  const reason = typeof src.reason === 'string' ? src.reason.trim() : ''
  if (!plant) throw new Error('缺少跟踪申请的工厂代码（input.plant）')
  if (!materialCode) throw new Error('缺少跟踪申请的物料编码（input.materialCode）')
  if (!reason) throw new Error('缺少跟踪事由（input.reason，确认人判断依据，必填）')
  return { plant, materialCode, reason }
}

interface StockOutput {
  plant?: unknown
  materialCode?: unknown
  materialName?: unknown
  unit?: unknown
  available?: unknown
}

interface OpenOrdersOutput {
  orders?: Array<{ orderNo?: unknown; status?: unknown; orderQty?: unknown; updatedAt?: unknown }>
}

function requireStock(stepOutputs: ReadonlyMap<number, unknown>): {
  plant: string
  materialCode: string
  materialName: string | null
  unit: string | null
  available: number
} {
  const stock = stepOutputs.get(1) as StockOutput | undefined
  if (!stock || typeof stock !== 'object' || typeof stock.available !== 'number') {
    throw new Error('缺少上游库存查询结果（steps.1.output.available）')
  }
  return {
    plant: String(stock.plant),
    materialCode: String(stock.materialCode),
    materialName: typeof stock.materialName === 'string' ? stock.materialName : null,
    unit: typeof stock.unit === 'string' ? stock.unit : null,
    available: stock.available,
  }
}

function requireOrders(stepOutputs: ReadonlyMap< number, unknown>): TrackedOrder[] {
  const out = stepOutputs.get(2) as OpenOrdersOutput | undefined
  if (!out || typeof out !== 'object' || !Array.isArray(out.orders)) {
    throw new Error('缺少上游未结采购单查询结果（steps.2.output.orders）')
  }
  return out.orders.map((o) => {
    const status = String(o.status ?? '')
    const statusClass: OrderStatusClass =
      status === 'PENDING' || status === 'APPROVED'
        ? 'incoming'
        : status === 'DELIVERED'
          ? 'delivered'
          : 'cancelled'
    return {
      orderNo: String(o.orderNo ?? ''),
      status,
      statusClass,
      orderQty: Number(o.orderQty ?? 0),
      updatedAt: typeof o.updatedAt === 'string' ? o.updatedAt : null,
      action:
        statusClass === 'incoming'
          ? status === 'PENDING'
            ? '待审批：推动审批流程，避免在途空等'
            : '已审批待到货：按最近更新时间向供应商跟催交期'
          : null,
    }
  })
}

/** 在途口径与补货流程同源：只计 PENDING/APPROVED（DELIVERED 已入库、CANCELLED 无效）。 */
function incomingQtyOf(orders: TrackedOrder[]): number {
  return orders.filter((o) => o.statusClass === 'incoming').reduce((sum, o) => sum + o.orderQty, 0)
}

// ── compute handlers ────────────────────────────────────────────────────────

/**
 * ③ 跟催清单生成（纯计算）：状态分诊 + 在途合计 + 覆盖判定。
 * coverage 判定口径（进入草案与审计，供确认人判断紧迫度）：
 *  - insufficient：可用量已为 0 且无在途——产线已断料风险；
 *  - tight：可用量为 0 但在途 > 0——依赖在途到货，需跟催；
 *  - covered：可用量 > 0——有安全垫，跟催为常规动作。
 */
export function deliveryTrackingDraft(input: GenericComputeInput): DeliveryDraftOutput {
  const req = requireRequest(input)
  const stock = requireStock(input.stepOutputs)
  const orders = requireOrders(input.stepOutputs)
  const incomingQty = incomingQtyOf(orders)
  const chaseCount = orders.filter((o) => o.statusClass === 'incoming').length
  const coverage: DeliveryDraftOutput['coverage'] =
    stock.available > 0 ? 'covered' : incomingQty > 0 ? 'tight' : 'insufficient'
  return {
    kind: 'chase-list',
    plant: stock.plant,
    materialCode: stock.materialCode,
    materialName: stock.materialName,
    unit: stock.unit,
    available: stock.available,
    incomingQty,
    coverage,
    orders,
    chaseCount,
    reason: req.reason,
    requiresHumanConfirmation: true,
    externalWrite: 'none',
  }
}

/**
 * ④ 汇总交付：读人工确认门决议镜像（清单确认/清单退回）；gate 未走通时
 * （依赖 1/2 保证 ③ 全 skipped 不会级联，但本流程 ③ 无条件进入）以上游缺输出
 * 报错，不臆造结论。
 */
export function deliveryTrackingFinalize(input: GenericComputeInput): DeliveryConclusion {
  const gate = input.stepOutputs.get(4) as DeliveryGateOutput | undefined
  if (!gate || (gate.decision !== 'approved' && gate.decision !== 'rejected')) {
    throw new Error('缺少确认门已持久化的人工决议（gate output 缺失）')
  }
  const draft = requireDraft(input.stepOutputs)
  if (gate.decision === 'approved') {
    return {
      ...draft,
      outcome: 'chase-list-confirmed',
      approval: {
        decision: 'approved',
        approver: gate.approverSubject,
        reason: gate.reason,
        selfApproved: gate.selfApproved,
        decidedAt: gate.decidedAt,
      },
      message: `跟催清单已获 ${gate.approverSubject} 确认${gate.selfApproved ? '（申请人自审）' : ''}：${gate.reason}。待跟催 ${draft.chaseCount} 单（在途 ${draft.incomingQty}${draft.unit ?? '件'}）；本流程只产出清单，实际跟催动作由人执行，未发送任何外部通知`,
    }
  }
  return {
    ...draft,
    outcome: 'chase-list-rejected',
    approval: {
      decision: 'rejected',
      approver: gate.approverSubject,
      reason: gate.reason,
      selfApproved: gate.selfApproved,
      decidedAt: gate.decidedAt,
    },
    message: `跟催清单被 ${gate.approverSubject} 退回：${gate.reason}。本次跟踪未成立，无任何外部副作用`,
  }
}

function requireDraft(stepOutputs: ReadonlyMap<number, unknown>): DeliveryDraftOutput {
  const draft = stepOutputs.get(3) as DeliveryDraftOutput | undefined
  if (!draft || typeof draft !== 'object' || draft.kind !== 'chase-list') {
    throw new Error('缺少上游跟催清单（steps.3.output.kind=chase-list）')
  }
  return draft
}

/** H5 流程的 compute 注册表（与 REPLENISHMENT/GENERIC/PURCHASE_REQUEST 一并正式装配）。 */
export const DELIVERY_TRACKING_COMPUTES: ReadonlyMap<string, (input: GenericComputeInput) => unknown> =
  new Map<string, (input: GenericComputeInput) => unknown>([
    ['delivery-tracking.draft', deliveryTrackingDraft],
    ['delivery-tracking.finalize', deliveryTrackingFinalize],
  ])

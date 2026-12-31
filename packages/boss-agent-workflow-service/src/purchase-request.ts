/**
 * H4：采购订单处理流程的 compute 纯函数（purchase-request@1）。
 *
 * 写边界（H4 批复 D2）：全部为纯函数、无副作用、不触达外部系统。
 * "采购订单草案"是本层结构化 JSON 输出（建议数量、缺口、估算金额、供应商与
 * 依据字段），**不是 ERP 采购单**——不调建单工具、不带幂等键外呼、不声明
 * compensation。真实建单按 H3 关闭批复保持关闭（C-4 + P48 §4b 人工闸门）。
 *
 * 输入来源：① 库存查询（domain-tool，steps.1.output.available）+ 工作流入参
 * （requestedQty / unitPriceEstimate / supplier / reason）；④ 人工审批门决议
 * 镜像（steps.4.output）。数值均来自真实 ERP 数据与调用方入参，无硬编码结论。
 */

import type { GenericComputeInput } from './generic-computes.js'

// ── 数据结构 ────────────────────────────────────────────────────────────────

/** 采购申请入参（create 时由调用方给出，服务端校验必填项）。 */
export interface PurchaseRequestInput {
  plant: string
  materialCode: string
  /** 申请采购数量（件）。 */
  requestedQty: number
  /** 预估单价（元，可选；缺省时草案金额字段为 null，不臆造价格）。 */
  unitPriceEstimate?: number | null
  /** 建议供应商（可选；真实供应商名录未接入，缺省时草案据实留空）。 */
  supplier?: string | null
  /** 申请事由（必填，进入草案与审计，便于审批人判断）。 */
  reason: string
}

export interface PurchaseCheckOutput {
  kind: 'sufficient' | 'insufficient'
  plant: string
  materialCode: string
  materialName?: string | null
  unit?: string | null
  available: number
  requestedQty: number
  message: string
}

export interface PurchaseDraftOutput {
  kind: 'draft'
  plant: string
  materialCode: string
  materialName?: string | null
  unit?: string | null
  /** 申请数量（与入参一致，草案据实转述）。 */
  requestedQty: number
  /** 缺口：申请数量 − 可用量（可用量不足才有草案）。 */
  shortfall: number
  /** 估算金额（元；缺预估单价时为 null，不臆造）。 */
  estimatedAmount: number | null
  supplier: string | null
  reason: string
  /** 审批门关闭前永远 true：草案待人工决议，不自动生效、不落外部单。 */
  requiresHumanApproval: true
  /** 写边界声明：本草案是流程内 JSON，未产生任何外部采购单。 */
  externalWrite: 'none'
}

/** 人工审批门决议镜像（与 generic-computes ApprovalGateOutput 同构）。 */
export interface PurchaseGateOutput {
  decision: 'approved' | 'rejected'
  approvalId: string
  decisionId: string
  approverSubject: string
  reason: string
  decidedAt: string
  selfApproved: boolean
}

export type PurchaseConclusion =
  | PurchaseCheckOutput
  | (PurchaseDraftOutput & {
      approval: {
        decision: 'approved' | 'rejected'
        approver: string
        reason: string
        selfApproved: boolean
        decidedAt: string
      }
      outcome: 'draft-approved' | 'draft-rejected'
      message: string
    })

// ── 内部工具 ────────────────────────────────────────────────────────────────

function requireRequest(input: GenericComputeInput): PurchaseRequestInput {
  const args = (input.args ?? {}) as Record<string, unknown>
  // 步骤 ② ③ ⑤ 的静态 arguments 均为 {}，申请入参统一从工作流入参读
  //（presets 中 steps 1 passInput、2/3/5 arguments={}；compute handler 直接
  // 消费 workflowInput，避免在 arguments 里重复传一遍造成两处真相）。
  const src = (
    args && typeof args === 'object' && 'requestedQty' in args ? args : (input.workflowInput ?? {})
  ) as Record<string, unknown>
  const plant = typeof src.plant === 'string' ? src.plant : ''
  const materialCode = typeof src.materialCode === 'string' ? src.materialCode : ''
  const requestedQty = typeof src.requestedQty === 'number' ? src.requestedQty : null
  const reason = typeof src.reason === 'string' ? src.reason.trim() : ''
  if (!plant) throw new Error('缺少采购申请的工厂代码（input.plant）')
  if (!materialCode) throw new Error('缺少采购申请的物料编码（input.materialCode）')
  if (requestedQty === null || !Number.isFinite(requestedQty) || requestedQty <= 0) {
    throw new Error('采购申请数量必须为正数（input.requestedQty）')
  }
  if (!reason) throw new Error('缺少采购申请事由（input.reason，审批人判断依据，必填）')
  const unitPriceEstimate =
    typeof src.unitPriceEstimate === 'number' && Number.isFinite(src.unitPriceEstimate) && src.unitPriceEstimate > 0
      ? src.unitPriceEstimate
      : null
  const supplier = typeof src.supplier === 'string' && src.supplier.trim() !== '' ? src.supplier.trim() : null
  return { plant, materialCode, requestedQty, unitPriceEstimate, supplier, reason }
}

function requireStock(stepOutputs: ReadonlyMap<number, unknown>): {
  plant: string
  materialCode: string
  materialName?: string | null
  unit?: string | null
  available: number
} {
  const stock = stepOutputs.get(1) as
    | { plant?: unknown; materialCode?: unknown; materialName?: unknown; unit?: unknown; available?: unknown }
    | undefined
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

// ── compute handlers ────────────────────────────────────────────────────────

/**
 * ② 申请核查：可用量 ≥ 申请数量 → sufficient（库存充足，③④ 条件不进入被 skipped）；
 * 否则 insufficient（进入草案生成与人工审批）。
 */
export function purchaseRequestCheck(input: GenericComputeInput): PurchaseCheckOutput {
  const req = requireRequest(input)
  const stock = requireStock(input.stepOutputs)
  const sufficient = stock.available >= req.requestedQty
  return {
    kind: sufficient ? 'sufficient' : 'insufficient',
    plant: stock.plant,
    materialCode: stock.materialCode,
    materialName: stock.materialName,
    unit: stock.unit,
    available: stock.available,
    requestedQty: req.requestedQty,
    message: sufficient
      ? `库存充足：可用量 ${stock.available} ≥ 申请数量 ${req.requestedQty}，无需生成采购草案`
      : `库存不足：可用量 ${stock.available} < 申请数量 ${req.requestedQty}，生成采购订单草案进入人工审批`,
  }
}

/**
 * ③ 草案生成（纯计算）：缺口 = 申请数量 − 可用量；估算金额 = 缺口 × 预估单价
 * （缺单价时为 null，不臆造）；externalWrite 恒为 none（写边界声明）。
 */
export function purchaseRequestDraft(input: GenericComputeInput): PurchaseDraftOutput {
  const req = requireRequest(input)
  const stock = requireStock(input.stepOutputs)
  const shortfall = req.requestedQty - stock.available
  if (shortfall <= 0) {
    throw new Error(`库存充足（可用量 ${stock.available}）不应生成采购草案（申请 ${req.requestedQty}）`)
  }
  return {
    kind: 'draft',
    plant: stock.plant,
    materialCode: stock.materialCode,
    materialName: stock.materialName,
    unit: stock.unit,
    requestedQty: req.requestedQty,
    shortfall,
    estimatedAmount: req.unitPriceEstimate == null
      ? null
      : Math.round(shortfall * req.unitPriceEstimate * 100) / 100,
    supplier: req.supplier ?? null,
    reason: req.reason,
    requiresHumanApproval: true,
    externalWrite: 'none',
  }
}

/**
 * ⑤ 汇总交付：读人工审批门决议镜像（草案批准/被拒）；gate 未走通（库存充足，
 * ③④ 被 skipped）时读 ② 的充足结论。两者皆缺 = 上游未完成，报错不臆造。
 */
export function purchaseRequestFinalize(input: GenericComputeInput): PurchaseConclusion {
  const check = input.stepOutputs.get(2) as PurchaseCheckOutput | undefined
  const gate = input.stepOutputs.get(4) as PurchaseGateOutput | undefined
  if (gate && (gate.decision === 'approved' || gate.decision === 'rejected')) {
    const draft = requireDraft(input.stepOutputs)
    if (gate.decision === 'approved') {
      return {
        ...draft,
        outcome: 'draft-approved',
        approval: {
          decision: 'approved',
          approver: gate.approverSubject,
          reason: gate.reason,
          selfApproved: gate.selfApproved,
          decidedAt: gate.decidedAt,
        },
        message: `采购订单草案已获 ${gate.approverSubject} 批准${gate.selfApproved ? '（申请人自审）' : ''}：${gate.reason}。草案数量 ${draft.shortfall}${draft.unit ?? '件'}；本流程不落 ERP 采购单，正式下单须经生产写绑定另行授权`,
      }
    }
    return {
      ...draft,
      outcome: 'draft-rejected',
      approval: {
        decision: 'rejected',
        approver: gate.approverSubject,
        reason: gate.reason,
        selfApproved: gate.selfApproved,
        decidedAt: gate.decidedAt,
      },
      message: `采购订单草案被 ${gate.approverSubject} 拒绝：${gate.reason}。本次采购未成立，无任何外部副作用`,
    }
  }
  if (check?.kind === 'sufficient') return check
  throw new Error('缺少审批门决议镜像与库存充足结论（上游步骤未完成）')
}

function requireDraft(stepOutputs: ReadonlyMap<number, unknown>): PurchaseDraftOutput {
  const draft = stepOutputs.get(3) as PurchaseDraftOutput | undefined
  if (!draft || typeof draft !== 'object' || draft.kind !== 'draft') {
    throw new Error('缺少上游采购订单草案（steps.3.output.kind=draft）')
  }
  return draft
}

/** H4 流程的 compute 注册表（与 REPLENISHMENT/GENERIC_COMPUTES 一并正式装配）。 */
export const PURCHASE_REQUEST_COMPUTES: ReadonlyMap<string, (input: GenericComputeInput) => unknown> =
  new Map<string, (input: GenericComputeInput) => unknown>([
    ['purchase-request.check', purchaseRequestCheck],
    ['purchase-request.draft', purchaseRequestDraft],
    ['purchase-request.finalize', purchaseRequestFinalize],
  ])

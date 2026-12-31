/**
 * 阶段 4：通用性验证——三个 mock 业务场景的 compute 纯函数。
 *
 * 边界（批复：验证通用性而非堆案例）：
 *  - 全部纯函数、无副作用、不触达外部系统（与 REPLENISHMENT_COMPUTES 同一形态）；
 *  - 新场景 = presets.ts 定义 + 本文件的 compute handler 表，不改引擎/调度器/API；
 *  - 三个案例：订单审批（条件分支 + 人工 skip）、线索处理（compute 路由 + join）、
 *    异常恢复（复用真实 ERP uncertain → 对账 → resolve → retry，无自有 compute）。
 */

/** 通用 compute handler 输入（引擎 ComputeHandler 的 service 层同构）。 */
export interface GenericComputeInput {
  args: unknown
  stepOutputs: ReadonlyMap<number, unknown>
  workflowInput: unknown
}

// ── 案例 1：订单审批（order-approval）──────────────────────────────────────
//
// ① 查订单（真实 ERP boss_agent_query_purchase_order）
// ② compute 分诊：orderQty >= 30 → manual（高额）；否则 auto
// ③ 条件分支 manual：出"待人工审批"结论 —— 演示人工介入：工作台对 ③ skip 模拟
//    审批拒绝（MANUAL_SKIP 审计），或直接完成 → AUTO_APPROVED/MANUAL_APPROVED
// ④ 条件分支 auto：出"自动通过"结论
// ⑤ join 汇总（依赖 1 必然完成，防全 skipped 级联；读 ③/④ 中唯一 completed 者）

export interface ApprovalDecision {
  orderNo: string
  orderQty: number
  /** 分诊结论：高额单需人工审批，小额单自动通过。 */
  approvalMode: 'manual' | 'auto'
  decision: 'MANUAL_REVIEW' | 'MANUAL_APPROVED' | 'AUTO_APPROVED' | 'REJECTED'
  message: string
}

function requireOrder(stepOutputs: ReadonlyMap<number, unknown>): {
  orderNo: string
  orderQty: number | null
} {
  const order = stepOutputs.get(1) as { orderNo?: unknown; orderQty?: unknown } | undefined
  if (!order || typeof order !== 'object' || typeof order.orderNo !== 'string') {
    throw new Error('缺少上游采购单查询结果（steps.1.output.orderNo）')
  }
  const qty = order.orderQty
  return {
    orderNo: order.orderNo,
    orderQty: typeof qty === 'number' ? qty : null,
  }
}

/** ③ 人工审批分支：高额单出"待人工审批"，由操作员在步骤分区 skip（拒绝）或放行。 */
export function approvalManual(input: GenericComputeInput): ApprovalDecision {
  const order = requireOrder(input.stepOutputs)
  return {
    orderNo: order.orderNo,
    orderQty: order.orderQty ?? 0,
    approvalMode: 'manual',
    decision: 'MANUAL_REVIEW',
    message: `采购单 ${order.orderNo}（数量 ${order.orderQty ?? '未知'}）达到人工审批阈值，等待审批人处理`,
  }
}

/** ④ 自动通过分支：小额单直接出"自动通过"。 */
export function approvalAuto(input: GenericComputeInput): ApprovalDecision {
  const order = requireOrder(input.stepOutputs)
  return {
    orderNo: order.orderNo,
    orderQty: order.orderQty ?? 0,
    approvalMode: 'auto',
    decision: 'AUTO_APPROVED',
    message: `采购单 ${order.orderNo}（数量 ${order.orderQty ?? '未知'}）低于人工审批阈值，自动通过`,
  }
}

/**
 * ⑤ 汇总：读 ②/③ 中唯一 completed 的分支；两者皆缺 = 高额分支被操作员
 * skip（人工拒绝，依据见 MANUAL_SKIP 审计事件），据实出 REJECTED。
 */
export function approvalFinalize(input: GenericComputeInput): ApprovalDecision & { branch: 'manual' | 'auto' | 'rejected' } {
  const manual = input.stepOutputs.get(2) as ApprovalDecision | undefined
  const auto = input.stepOutputs.get(3) as ApprovalDecision | undefined
  if (manual && auto) throw new Error('两条审批分支同时产出结论（条件守卫配置错误）')
  if (manual) return { ...manual, branch: 'manual' }
  if (auto) return { ...auto, branch: 'auto' }
  const order = requireOrder(input.stepOutputs)
  return {
    orderNo: order.orderNo,
    orderQty: order.orderQty ?? 0,
    approvalMode: 'manual',
    decision: 'REJECTED',
    branch: 'rejected',
    message: `采购单 ${order.orderNo} 的审批分支被人工跳过（拒绝）；拒绝原因见审计时间线 MANUAL_SKIP 事件`,
  }
}

// ── 案例 1b：订单审批 v2（真实独立审批实体，H1）─────────────────────────
//
// gate 步骤（approval-gate）进入 waiting/await_approval，人工 decide 后
// 其 output_json 为 GateDecisionOutput 镜像。finalize 读该镜像出最终结论；
// 小额仍走 approval.auto。拒绝是正常业务决议（completed），不是 failed。

export interface ApprovalGateOutput {
  decision: 'approved' | 'rejected'
  approvalId: string
  decisionId: string
  approverSubject: string
  reason: string
  decidedAt: string
  selfApproved: boolean
}

export function approvalGateFinalize(input: GenericComputeInput): ApprovalDecision & {
  branch: 'manual-approved' | 'manual-rejected' | 'auto'
  approver?: string
  reason?: string
} {
  const order = requireOrder(input.stepOutputs)
  const auto = input.stepOutputs.get(3) as ApprovalDecision | undefined
  if (auto) return { ...auto, branch: 'auto' }
  const gate = input.stepOutputs.get(2) as ApprovalGateOutput | undefined
  if (!gate || (gate.decision !== 'approved' && gate.decision !== 'rejected')) {
    throw new Error('审批门缺少已持久化的人工决议（gate output 缺失）')
  }
  if (gate.decision === 'approved') {
    return {
      orderNo: order.orderNo,
      orderQty: order.orderQty ?? 0,
      approvalMode: 'manual',
      decision: 'MANUAL_APPROVED',
      branch: 'manual-approved',
      message: `采购单 ${order.orderNo} 已经 ${gate.approverSubject} 人工批准${gate.selfApproved ? '（申请人自审）' : ''}：${gate.reason}`,
      approver: gate.approverSubject,
      reason: gate.reason,
    }
  }
  return {
    orderNo: order.orderNo,
    orderQty: order.orderQty ?? 0,
    approvalMode: 'manual',
    decision: 'REJECTED',
    branch: 'manual-rejected',
    message: `采购单 ${order.orderNo} 被 ${gate.approverSubject} 拒绝：${gate.reason}`,
    approver: gate.approverSubject,
    reason: gate.reason,
  }
}

// ── 案例 2：线索处理（lead-processing）─────────────────────────────────────
//
// ① compute 路由：按 leadSource 分 enterprise / smb 两轨（无外呼，纯分诊）
// ② enterprise 轨：企业校验（企业名+规模）
// ③ smb 轨：轻量校验（联系方式）
// ④ join 建档（依赖 1 必然完成 + ②③ 唯一 completed 者）
// ⑤ compute 结论：出跟进建议

export interface LeadIntakeOutput {
  leadSource: 'enterprise' | 'smb'
  company: string
  contact: string
  route: string
}

export interface LeadVerificationOutput {
  verified: boolean
  checks: string[]
  channel: 'enterprise' | 'smb'
}

export interface LeadConclusion {
  company: string
  route: 'enterprise' | 'smb'
  verified: boolean
  nextAction: string
  requiresHumanConfirmation: true
}

const ENTERPRISE_SOURCES = new Set(['partner', 'event', 'outbound'])

/** ① 路由分诊：线索来源决定校验链（enterprise 深校验 / smb 轻校验）。 */
export function leadRoute(input: GenericComputeInput): LeadIntakeOutput {
  const args = (input.args ?? {}) as { company?: unknown; contact?: unknown; leadSource?: unknown }
  const company = typeof args.company === 'string' && args.company.trim() !== '' ? args.company.trim() : null
  const contact = typeof args.contact === 'string' && args.contact.trim() !== '' ? args.contact.trim() : null
  if (!company) throw new Error('company 必须是非空字符串')
  if (!contact) throw new Error('contact 必须是非空字符串')
  const source = String(args.leadSource ?? '')
  const route = ENTERPRISE_SOURCES.has(source) ? 'enterprise' : 'smb'
  return { leadSource: route, company, contact, route: `lead-route:${route}` }
}

/** ② 企业轨校验：企业名非空 + 联系方式含 @ 或足够长度。 */
export function leadVerifyEnterprise(input: GenericComputeInput): LeadVerificationOutput {
  const intake = requireIntake(input.stepOutputs)
  const checks: string[] = ['企业主体：' + intake.company]
  if (intake.contact.includes('@') || intake.contact.length >= 11) {
    checks.push('联系方式格式有效（' + intake.contact + '）')
  } else {
    throw new Error('企业线索联系方式无效（需邮箱或 11 位电话）：' + intake.contact)
  }
  checks.push('来源渠道：' + intake.leadSource + '（需销售确认采购意向）')
  return { verified: true, checks, channel: 'enterprise' }
}

/** ③ SMB 轨校验：只验证联系方式可达。 */
export function leadVerifySmb(input: GenericComputeInput): LeadVerificationOutput {
  const intake = requireIntake(input.stepOutputs)
  const checks: string[] = ['轻量建档：' + intake.company]
  if (intake.contact.length < 5) throw new Error('SMB 线索联系方式过短：' + intake.contact)
  checks.push('联系方式可达（' + intake.contact + '）')
  return { verified: true, checks, channel: 'smb' }
}

function requireIntake(stepOutputs: ReadonlyMap<number, unknown>): LeadIntakeOutput {
  const intake = stepOutputs.get(1) as LeadIntakeOutput | undefined
  if (!intake || typeof intake !== 'object' || typeof intake.company !== 'string') {
    throw new Error('缺少上游路由结果（steps.1.output.company）')
  }
  return intake
}

/** ⑤ 跟进结论：把选中校验轨的结果汇总为线索建档结论。 */
export function leadFinalize(input: GenericComputeInput): LeadConclusion {
  const intake = requireIntake(input.stepOutputs)
  const ent = input.stepOutputs.get(2) as LeadVerificationOutput | undefined
  const smb = input.stepOutputs.get(3) as LeadVerificationOutput | undefined
  const chosen = ent ?? smb
  if (!chosen) throw new Error('两条校验轨均未产出结果（上游步骤未完成）')
  if (ent && smb) throw new Error('两条校验轨同时产出结果（条件守卫配置错误）')
  return {
    company: intake.company,
    route: chosen.channel,
    verified: chosen.verified,
    nextAction: chosen.channel === 'enterprise'
      ? '分配大客户销售，48h 内完成需求调研'
      : '进入自助转化流程，发送产品资料',
    requiresHumanConfirmation: true,
  }
}

// ── 案例 3：异常恢复（incident-recovery）───────────────────────────────────
//
// ① 查真实 ERP（5xx → uncertain → 对账 → resolve → retry 恢复）
// ② 诊断：恢复后的库存快照 + 恢复路径标记
// ③ 汇总恢复结论

export interface IncidentConclusion {
  plant: string
  materialCode: string
  available: number
  recovered: true
  recoveryPath: 'uncertain-resolved-manual-retry'
  nextAction: string
  requiresHumanConfirmation: true
}

function requireStockSnapshot(stepOutputs: ReadonlyMap<number, unknown>): {
  plant: string
  materialCode: string
  available: number
} {
  const stock = stepOutputs.get(1) as { plant?: unknown; materialCode?: unknown; available?: unknown } | undefined
  if (!stock || typeof stock !== 'object' || typeof stock.plant !== 'string' || typeof stock.available !== 'number') {
    throw new Error('缺少恢复后的库存查询结果（steps.1.output.available）')
  }
  return { plant: stock.plant, materialCode: String(stock.materialCode), available: stock.available }
}

/** ② 诊断：恢复后的库存快照（本 handler 只在 ① 恢复完成后才会执行）。 */
export function incidentDiagnose(input: GenericComputeInput): Record<string, unknown> {
  const stock = requireStockSnapshot(input.stepOutputs)
  return { ...stock, phase: 'recovered', checkedAt: 'after-manual-recovery' }
}

/** ③ 汇总恢复结论。 */
export function incidentFinalize(input: GenericComputeInput): IncidentConclusion {
  const diag = input.stepOutputs.get(2) as
    | { plant?: unknown; materialCode?: unknown; available?: unknown }
    | undefined
  if (!diag || typeof diag !== 'object' || typeof diag.available !== 'number') {
    throw new Error('缺少诊断结果（steps.2.output.available）')
  }
  return {
    plant: String(diag.plant),
    materialCode: String(diag.materialCode),
    available: diag.available,
    recovered: true,
    recoveryPath: 'uncertain-resolved-manual-retry',
    nextAction: '恢复完成；建议检查 ERP 对应时段的可用性告警',
    requiresHumanConfirmation: true,
  }
}

/** 阶段 4 三个场景的 compute 注册表（与 REPLENISHMENT_COMPUTES 一并正式装配）。 */
const HANDLER_ENTRIES: ReadonlyArray<[string, (input: GenericComputeInput) => unknown]> = [
  ['approval.manual', approvalManual],
  ['approval.auto', approvalAuto],
  ['approval.finalize', approvalFinalize],
  ['approval.gate-finalize', approvalGateFinalize],
  ['lead.route', leadRoute],
  ['lead.verify-enterprise', leadVerifyEnterprise],
  ['lead.verify-smb', leadVerifySmb],
  ['lead.finalize', leadFinalize],
  ['incident.diagnose', incidentDiagnose],
  ['incident.finalize', incidentFinalize],
]

export const GENERIC_COMPUTES: ReadonlyMap<string, (input: GenericComputeInput) => unknown> =
  new Map(HANDLER_ENTRIES)

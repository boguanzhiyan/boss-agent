/**
 * 内置预设流程（03 边界：阶段 D 才有 @boss-agent/workflow-definition 通用定义包）。
 * 预设是不可变常量；domain-tool 引用必须全部在装配注入的 referenceableTools 白名单内。
 *
 * 阶段 D 扩展：
 *  - stepType 'compute'：纯函数节点，toolName 即 compute handler id（不查工具白名单）；
 *  - conditionExpr：条件守卫，求值为 true 才进入，否则本步骤 skipped（不派发、不外呼）；
 *  - arguments 中可写 ${input.x} / ${steps.N.output.y} 引用，执行前解析为实际值。
 */

import { compareVersions, validateDefinition } from './definition-validation.js'

export type PresetStepType = 'domain-tool' | 'compute' | 'approval-gate'

export interface PresetStep {
  seq: number
  stepType: PresetStepType
  /** domain-tool：工具名；compute：纯函数 handler id；approval-gate：无工具（省略）。 */
  toolName?: string
  /**
   * 业务含义（面向业务方的一句话说明：这一步在业务上做什么、为什么需要它）。
   * 纯展示元数据，不参与执行与授权判定；调试工作台的节点拓扑直接读取。
   */
  description?: string
  /** 依赖的前序步骤 seq（只允许指向更小 seq，天然无环）。 */
  dependsOnSeq?: number[]
  /** 静态参数（与 passInput 二选一）；可含 ${...} 引用。 */
  arguments?: unknown
  /**
   * 步骤入参直接透传工作流 create 时的原始 arguments（阶段 E 参数化只读查询）。
   * 物化时从意图 arguments_json 解析。
   */
  passInput?: boolean
  /**
   * 条件守卫表达式（阶段 D）。仅支持 input.* / steps.<seq>.output.*，
   * 语法白名单见 @boss-agent/workflow expression.ts。缺省=无条件进入。
   */
  conditionExpr?: string
  failurePolicy: 'retry' | 'abort' | 'compensate'
  /**
   * H3-2 §4.1：逆向（补偿）动作声明。仅 domain-tool 可声明；缺省=不可补偿。
   * 本期正式预设全部不声明（生产无补偿绑定）；测试预设/开发装配使用。
   */
  compensation?: CompensationDeclaration
}

/** 步骤逆向动作声明（形状与 @boss-agent/workflow CompensationDeclaration 一致）。 */
export interface CompensationDeclaration {
  tool: string
  arguments?: unknown
  argumentsFromInput?: boolean
}

export interface PresetDefinition {
  defName: string
  defVersion: string
  /** 流程的业务用途（一句话），供调试工作台在创建前说明"这次测的是什么"。 */
  description?: string
  steps: PresetStep[]
  /**
   * 工作流最终业务产出：从哪个步骤的输出取（阶段 D，GET 详情展示用）。
   * 缺省取 seq 最大的 completed 步骤输出。
   */
  outputStepSeq?: number
}

/** 阶段 B 内置预设；均为只读/mock 工具，不登记任何写类工具（03）。 */
export const BUILTIN_PRESETS: readonly PresetDefinition[] = [
  {
    defName: 'linear-readonly',
    defVersion: '1',
    description: '引擎自检：两个只读桩节点串行执行，验证"依赖完成后才推进下一步"。不含业务含义。',
    steps: [
      {
        seq: 1, stepType: 'domain-tool', toolName: 'mock.read-a', failurePolicy: 'abort',
        description: '第一个只读桩：模拟一次无副作用的外部读取，作为下游的前置条件。',
      },
      {
        seq: 2, stepType: 'domain-tool', toolName: 'mock.read-b', dependsOnSeq: [1], failurePolicy: 'abort',
        description: '第二个只读桩：必须等第一步完成才执行，用来验证串行依赖与 Worker 自动推进。',
      },
    ],
  },
  {
    defName: 'diamond-readonly',
    defVersion: '1',
    description: '引擎自检：钻石形依赖（1→2、1→3、2+3→4），验证并行分支汇聚与 join 语义。不含业务含义。',
    steps: [
      {
        seq: 1, stepType: 'domain-tool', toolName: 'mock.read-a', failurePolicy: 'abort',
        description: '分叉点：一次只读桩，其完成后同时放开两条并行分支。',
      },
      {
        seq: 2, stepType: 'domain-tool', toolName: 'mock.read-b', dependsOnSeq: [1], failurePolicy: 'abort',
        description: '左分支只读桩：与右分支无依赖关系，可先后独立执行。',
      },
      {
        seq: 3, stepType: 'domain-tool', toolName: 'mock.read-c', dependsOnSeq: [1], failurePolicy: 'abort',
        description: '右分支只读桩：与左分支无依赖关系，可先后独立执行。',
      },
      {
        seq: 4, stepType: 'domain-tool', toolName: 'mock.read-d', dependsOnSeq: [2, 3], failurePolicy: 'abort',
        description: '汇聚点：必须等左右两条分支都完成才执行，验证多依赖 join。',
      },
    ],
  },
  // 阶段 E：真实只读业务查询（参数由 create arguments 透传，经真实 HTTP 连接器调用模拟 ERP）
  {
    defName: 'stock-query',
    defVersion: '1',
    description: '单步只读：按工厂+物料查一次真实 ERP 库存，用于验证连接器、租户隔离与逐步授权。',
    steps: [
      {
        seq: 1, stepType: 'domain-tool', toolName: 'boss_agent_query_stock', passInput: true, failurePolicy: 'abort',
        description: '查询指定工厂/物料的账面库存与可用量（需 stock:read，且工厂在数据范围内）。',
      },
    ],
  },
  {
    defName: 'purchase-order-query',
    defVersion: '1',
    description: '单步只读：按采购单号查一次真实 ERP 采购单，用于验证单据查询与租户隔离。',
    steps: [
      {
        seq: 1, stepType: 'domain-tool', toolName: 'boss_agent_query_purchase_order', passInput: true, failurePolicy: 'abort',
        description: '查询指定采购单号的状态、供应商与金额（需 purchase:read）。',
      },
    ],
  },
  // ── 阶段 D：首个真实业务逻辑工作流（只读 + 只出建议，绝不自动下单）──
  //
  // ① 查库存（真实 ERP）
  // ② 条件守卫：available < safetyStock ?
  //    否 → ④ STOCK_OK 结论（③ 在途查询与 ⑤ 缺口计算被 skipped）
  //    是 → ③ 查在途采购单 → ⑤ 缺口计算（STOCK_OK 结论被 skipped）
  // 所有数值均来自真实 ERP 数据 + 调用方入参，没有硬编码业务结论。
  {
    defName: 'inventory-replenishment-advice',
    defVersion: '1',
    description: '每日巡检关键物料：库存低于安全库存时，结合在途采购单算补货缺口，产出待人工确认的补货建议。全程只读，不自动下单。',
    outputStepSeq: 5,
    steps: [
      {
        seq: 1,
        stepType: 'domain-tool',
        toolName: 'boss_agent_query_stock',
        arguments: { plant: '${input.plant}', materialCode: '${input.materialCode}' },
        failurePolicy: 'abort',
        description: '查这个物料现在还有多少可用量（账面库存减去被预留/占用的部分），作为判断是否缺料的唯一依据。',
      },
      {
        seq: 2,
        stepType: 'domain-tool',
        toolName: 'boss_agent_query_open_purchase_orders',
        dependsOnSeq: [1],
        arguments: { plant: '${input.plant}', materialCode: '${input.materialCode}' },
        conditionExpr: 'steps.1.output.available < input.safetyStock',
        failurePolicy: 'abort',
        description: '库存已低于安全库存，才去查这个物料还有多少在途采购单（只认 PENDING/APPROVED，已到货和已取消不算），避免重复下单。库存充足时这一步不执行。',
      },
      {
        seq: 3,
        stepType: 'compute',
        toolName: 'replenishment.evaluate',
        dependsOnSeq: [1, 2],
        arguments: {
          safetyStock: '${input.safetyStock}',
          targetStock: '${input.targetStock}',
        },
        conditionExpr: 'steps.1.output.available < input.safetyStock',
        failurePolicy: 'abort',
        description: '算真实缺口：目标库存 − 可用量 − 在途量。结果为 0 说明在途已够（建议跟催到货）；大于 0 才建议采购这么多件。',
      },
      {
        seq: 4,
        stepType: 'compute',
        toolName: 'replenishment.stock-ok',
        dependsOnSeq: [1],
        arguments: { safetyStock: '${input.safetyStock}', targetStock: '${input.targetStock}' },
        conditionExpr: 'steps.1.output.available >= input.safetyStock',
        failurePolicy: 'abort',
        description: '库存充足分支：可用量已达安全库存，直接给出"无需补货"的巡检结论，不查在途、不算缺口。',
      },
      {
        // 结论汇总：把选中分支的 compute 输出提升为工作流最终产出。
        // 两个分支互斥，这里读取唯一 completed 的那个（被跳过分支无 output）。
        // 依赖 3/4 任一完成即可：另一分支被 skipped 也算依赖了结（见 computeReady）。
        seq: 5,
        stepType: 'compute',
        toolName: 'replenishment.finalize',
        dependsOnSeq: [3, 4],
        failurePolicy: 'abort',
        description: '把实际走通的那条分支的结论汇总成最终建议（结论、依据、缺口、待人工确认项），作为工作流产出。',
      },
    ],
  },
  // ── 阶段 4：通用性验证三场景（订单审批 / 线索处理 / 异常恢复）──────────────
  // 通用性验证的判据：新增这三个场景只新增了定义常量 + generic-computes.ts 的
  // 纯函数 handler 表 + compute 注册表提升到正式装配（一次性），未改引擎、调度器、
  // workflow-routes 或任何 API。三个场景的判定依据都来自真实数据（mock ERP 采购单
  // 数量、调用方入参），不是硬编码业务结论。
  {
    defName: 'order-approval',
    defVersion: '1',
    description: '采购订单审批：按订单数量分诊（小额自动通过 / 高额人工审批）。高额单的审批人可在步骤分区跳过该分支（模拟拒绝）——汇总步骤据实出结论；也可直接完成（模拟通过）。',
    outputStepSeq: 4,
    steps: [
      {
        seq: 1, stepType: 'domain-tool', toolName: 'boss_agent_query_purchase_order', passInput: true,
        failurePolicy: 'abort',
        description: '按采购单号查询真实 ERP 采购单，取订单数量作为审批分档依据（需 purchase:read）。',
      },
      {
        seq: 2, stepType: 'compute', toolName: 'approval.manual', dependsOnSeq: [1],
        arguments: {},
        conditionExpr: 'steps.1.output.orderQty >= 30',
        failurePolicy: 'abort',
        description: '高额分支：订单数量 ≥ 30 进入，产出"待人工审批"结论，等待审批人在步骤分区处理。',
      },
      {
        seq: 3, stepType: 'compute', toolName: 'approval.auto', dependsOnSeq: [1],
        arguments: {},
        conditionExpr: 'steps.1.output.orderQty < 30',
        failurePolicy: 'abort',
        description: '小额分支：订单数量 < 30 进入，直接产出"自动通过"结论。',
      },
      {
        // 汇总：依赖 1（必然完成）保证 2/3 都未走通（高额单被人工 skip = 拒绝）时
        // 本步不被级联 skipped，仍能执行并据实出"拒绝"结论；结论读 2/3 中唯一
        // completed 者，两者皆缺即拒绝（依据：MANUAL_SKIP 审计事件）。
        seq: 4, stepType: 'compute', toolName: 'approval.finalize', dependsOnSeq: [1, 2, 3],
        arguments: {},
        conditionExpr: 'steps.1.output.orderQty >= 0',
        failurePolicy: 'abort',
        description: '汇总实际走通的审批分支结论（自动通过 / 待人工审批 / 人工拒绝），作为工作流产出。',
      },
    ],
  },
  {
    defName: 'order-approval',
    defVersion: '2',
    description: '采购订单审批 v2：小额自动通过；高额进入真实人工审批等待（approval-gate），由有权限审批人经正式 API 决议（批准/拒绝，必填理由），决议后流程恢复并汇总。拒绝是正常业务结果。',
    outputStepSeq: 4,
    steps: [
      {
        seq: 1, stepType: 'domain-tool', toolName: 'boss_agent_query_purchase_order', passInput: true,
        failurePolicy: 'abort',
        description: '按采购单号查询真实 ERP 采购单，取订单数量作为审批分档依据（需 purchase:read）。',
      },
      {
        // H1 独立审批实体：无 toolName、不派 attempt、不外呼；认领后置 waiting/await_approval，
        // 唯一完成出口是人工 decide（settleApprovalGate CAS），output_json 为决议镜像。
        seq: 2, stepType: 'approval-gate', dependsOnSeq: [1],
        conditionExpr: 'steps.1.output.orderQty >= 30',
        failurePolicy: 'abort',
        description: '高额人工审批门：订单数量 ≥ 30 进入 waiting/await_approval，等待 workflow:approve 权限人决议。',
      },
      {
        seq: 3, stepType: 'compute', toolName: 'approval.auto', dependsOnSeq: [1],
        arguments: {},
        conditionExpr: 'steps.1.output.orderQty < 30',
        failurePolicy: 'abort',
        description: '小额分支：订单数量 < 30 进入，直接产出"自动通过"结论。',
      },
      {
        // gate 完成（approved/rejected）或 auto 完成后汇总；依赖 1 保证全 skipped 时不级联。
        seq: 4, stepType: 'compute', toolName: 'approval.gate-finalize', dependsOnSeq: [1, 2, 3],
        arguments: {},
        conditionExpr: 'steps.1.output.orderQty >= 0',
        failurePolicy: 'abort',
        description: '汇总：读人工审批门决议镜像（MANUAL_APPROVED/REJECTED）或小额自动通过结论，作为工作流产出。',
      },
    ],
  },
  {
    defName: 'lead-processing',
    defVersion: '1',
    description: '客户线索处理：按线索来源路由校验链（合作伙伴/展会/外呼 → 企业深校验；其他 → SMB 轻校验），两条轨经 join 建档，产出跟进建议。全程纯计算，不外呼。',
    outputStepSeq: 4,
    steps: [
      {
        seq: 1, stepType: 'compute', toolName: 'lead.route',
        arguments: { company: '${input.company}', contact: '${input.contact}', leadSource: '${input.leadSource}' },
        failurePolicy: 'abort',
        description: '路由分诊：线索来源决定走企业深校验还是 SMB 轻校验（纯计算，无外呼）。',
      },
      {
        seq: 2, stepType: 'compute', toolName: 'lead.verify-enterprise', dependsOnSeq: [1],
        arguments: {},
        conditionExpr: "steps.1.output.leadSource == 'enterprise'",
        failurePolicy: 'abort',
        description: '企业轨：校验企业主体与联系方式格式，标记需销售确认采购意向。',
      },
      {
        seq: 3, stepType: 'compute', toolName: 'lead.verify-smb', dependsOnSeq: [1],
        arguments: {},
        conditionExpr: "steps.1.output.leadSource == 'smb'",
        failurePolicy: 'abort',
        description: 'SMB 轨：轻量建档，只验证联系方式可达。',
      },
      {
        // join：依赖 1（必然完成）+ 2/3 唯一 completed 者，验证多依赖 join 语义。
        seq: 4, stepType: 'compute', toolName: 'lead.finalize', dependsOnSeq: [1, 2, 3],
        arguments: {},
        conditionExpr: "steps.1.output.leadSource == 'enterprise' || steps.1.output.leadSource == 'smb'",
        failurePolicy: 'abort',
        description: '汇总：把选中校验轨的结果建档，产出跟进建议（分配销售或自助转化），作为工作流产出。',
      },
    ],
  },
  {
    defName: 'incident-recovery',
    defVersion: '1',
    description: '异常恢复演练：查真实 ERP 失败进入 uncertain 后（对账由实例恢复开启），人工凭证据 resolve 确认外部结果，再经重试恢复执行，最终汇总恢复结论。用于验证"不确定 → 对账 → 人工处置 → 恢复"的完整异常链路。',
    outputStepSeq: 3,
    steps: [
      {
        seq: 1, stepType: 'domain-tool', toolName: 'boss_agent_query_stock', passInput: true,
        failurePolicy: 'retry',
        description: '查询工厂/物料库存；外部 5xx 时步骤进入 uncertain，等待人工对账确认后恢复（不盲目重试）。',
      },
      {
        seq: 2, stepType: 'compute', toolName: 'incident.diagnose', dependsOnSeq: [1],
        arguments: {},
        failurePolicy: 'abort',
        description: '诊断：读恢复后的库存快照，标记本次恢复经历了 uncertain → 人工确认 → 重试。',
      },
      {
        seq: 3, stepType: 'compute', toolName: 'incident.finalize', dependsOnSeq: [2],
        arguments: {},
        failurePolicy: 'abort',
        description: '汇总恢复结论（物料、可用量、恢复状态、后续动作），作为工作流产出。',
      },
    ],
  },
  // ── H4：采购订单处理（申请 → 核查 → 草案 → 人工审批 → 交付）────────────────
  //
  // 写边界（H4 批复 D2）：本流程**零外部写**。步骤 ③ 的采购订单草案是引擎内
  // compute 纯函数产物（JSON 结构化输出，含建议数量/依据/待确认项），不是 ERP
  // 采购单——不调建单工具、不带幂等键外呼、不声明 compensation。真实建单仍按
  // H3 关闭批复保持关闭（C-4 不进 referenceableTools + P48 §4b 人工闸门）。
  //
  // ① 查库存（真实 ERP boss_agent_query_stock，read）
  // ② 条件守卫：available < requestedQty ? 否 → ⑤ 库存充足结论（③④ skipped）
  // ③ 生成采购订单草案（compute 纯函数）
  // ④ 人工审批门（approval-gate：waiting/await_approval，workflow:approve 权限）
  // ⑤ 汇总：读人工决议镜像或充足结论，作为工作流产出
  {
    defName: 'purchase-request',
    defVersion: '1',
    description: '采购订单处理（H4 演示流程）：提交采购申请 → 核查库存 → 生成采购订单草案 → 人工审批 → 汇总交付。草案为引擎内纯计算产物（JSON），全程零 ERP 写外呼；库存充足时不出草案直接给结论。',
    outputStepSeq: 5,
    steps: [
      {
        seq: 1,
        stepType: 'domain-tool',
        toolName: 'boss_agent_query_stock',
        passInput: true,
        failurePolicy: 'abort',
        description: '按工厂+物料查询真实 ERP 库存，取可用量作为是否满足采购申请的唯一依据（需 stock:read）。',
      },
      {
        seq: 2,
        stepType: 'compute',
        toolName: 'purchase-request.check',
        dependsOnSeq: [1],
        arguments: {},
        failurePolicy: 'abort',
        description: '申请核查：可用量 ≥ 申请数量 → 库存充足（不出草案）；否则进入草案生成与人工审批。',
      },
      {
        seq: 3,
        stepType: 'compute',
        toolName: 'purchase-request.draft',
        dependsOnSeq: [2],
        arguments: {},
        conditionExpr: 'steps.1.output.available < input.requestedQty',
        failurePolicy: 'abort',
        description: '生成采购订单草案（纯计算）：申请数量、缺口、单价估算、供应商与依据字段，作为人工审批的待审对象（不是 ERP 采购单，无任何写外呼）。',
      },
      {
        // H1 审批门：无 toolName、不派 attempt、不外呼；认领后置 waiting/await_approval，
        // 唯一完成出口是人工 decide（批准/拒绝，理由必填），output_json 为决议镜像。
        seq: 4,
        stepType: 'approval-gate',
        dependsOnSeq: [3],
        failurePolicy: 'abort',
        description: '人工审批门：采购订单草案提交后进入 waiting/await_approval，等待 workflow:approve 权限人决议（批准或拒绝，理由必填）。',
      },
      {
        // 汇总：依赖 1 保证库存充足时（③④ 被 skipped）不级联，仍能执行并据实出
        // "库存充足"结论；否则读审批门决议镜像出最终结论。
        seq: 5,
        stepType: 'compute',
        toolName: 'purchase-request.finalize',
        dependsOnSeq: [1, 3, 4],
        arguments: {},
        failurePolicy: 'abort',
        description: '汇总交付：读人工审批门决议镜像（草案批准/草案被拒）或库存充足结论，作为工作流产出。',
      },
    ],
  },
  // ── H5：到货跟踪与跟催 delivery-tracking@1 ─────────────────────────────
  //
  // 写边界（H5 批复）：只生成跟催清单（引擎内 compute JSON），**不发送外部
  // 通知、不修改采购单、不产生 ERP 写入**。open 端点不过滤状态，消费方按
  // 状态分诊（PENDING/APPROVED=incoming；DELIVERED/CANCELLED 不计），
  // 在途口径与补货流程同源（INCOMING_STATUSES）。
  //
  // ① 查库存（真实 ERP boss_agent_query_stock，read）
  // ② 查该物料全部采购单（boss_agent_query_open_purchase_orders，read；不过滤状态）
  // ③ compute 状态分诊 + 在途合计 + 覆盖判定 → 跟催清单（待确认对象）
  // ④ 人工确认门（approval-gate：waiting/await_approval，workflow:approve 权限）
  // ⑤ 汇总交付（读确认门决议镜像）
  {
    defName: 'delivery-tracking',
    defVersion: '1',
    description: '到货跟踪与跟催（H5）：提交跟踪申请 → 双查库存与未结采购单 → 按状态分诊生成跟催清单 → 人工确认 → 汇总交付。清单为引擎内纯计算产物（JSON），不发送外部通知、不修改采购单、零 ERP 写外呼。',
    outputStepSeq: 5,
    steps: [
      {
        seq: 1,
        stepType: 'domain-tool',
        toolName: 'boss_agent_query_stock',
        passInput: true,
        failurePolicy: 'abort',
        description: '按工厂+物料查询真实 ERP 库存，取可用量作为覆盖判定的依据之一（需 stock:read）。',
      },
      {
        seq: 2,
        stepType: 'domain-tool',
        toolName: 'boss_agent_query_open_purchase_orders',
        dependsOnSeq: [1],
        passInput: true,
        failurePolicy: 'abort',
        description: '查询该工厂+物料的全部采购单（端点不过滤状态，含已到货/已取消，由下一步分诊）。',
      },
      {
        seq: 3,
        stepType: 'compute',
        toolName: 'delivery-tracking.draft',
        dependsOnSeq: [1, 2],
        arguments: {},
        failurePolicy: 'abort',
        description: '生成跟催清单（纯计算）：按状态分诊（PENDING=待审批/APPROVED=待到货/DELIVERED=已到货/CANCELLED=无效），合计在途量，判定覆盖情况，逐单给出跟催建议。',
      },
      {
        // H1 审批门：无 toolName、不派 attempt、不外呼；唯一完成出口是人工
        // decide（确认/退回，理由必填），output_json 为决议镜像。
        seq: 4,
        stepType: 'approval-gate',
        dependsOnSeq: [3],
        failurePolicy: 'abort',
        description: '人工确认门：跟催清单生成后进入 waiting/await_approval，等待 workflow:approve 权限人确认（确认=清单采纳 / 退回=本次跟踪不成立）。',
      },
      {
        seq: 5,
        stepType: 'compute',
        toolName: 'delivery-tracking.finalize',
        dependsOnSeq: [1, 3, 4],
        arguments: {},
        failurePolicy: 'abort',
        description: '汇总交付：读人工确认门决议镜像（清单确认/清单退回）与跟催清单，作为工作流产出。',
      },
    ],
  },
]

export class PresetRegistry {
  private readonly byKey = new Map<string, PresetDefinition>()

  /**
   * 构造期守门：结构非法或重复注册一律 fail-fast。
   *
   * 这里不传 referenceableTools——白名单属于运行时装配，由 create 期检查。
   * 构造期只管"定义本身自洽"：seq/依赖/环/类型/条件语法/引用闭包/版本格式。
   */
  constructor(presets: readonly PresetDefinition[] = BUILTIN_PRESETS) {
    for (const p of presets) {
      const key = `${p.defName}@${p.defVersion}`
      if (this.byKey.has(key)) {
        throw new Error(`流程定义重复注册：${key}（版本不可覆盖，请发新版本）`)
      }
      const issues = validateDefinition(p)
      if (issues.length > 0) {
        throw new Error(
          `流程定义 ${key} 非法：\n${issues.map((i) => `  - [${i.code}] ${i.message}`).join('\n')}`,
        )
      }
      this.byKey.set(key, Object.freeze({ ...p, steps: p.steps.map((s) => Object.freeze({ ...s })) }))
    }
  }

  get(defName: string, defVersion: string): PresetDefinition | null {
    return this.byKey.get(`${defName}@${defVersion}`) ?? null
  }

  /** 最新版本：点分数字逐段比较（字符串比较会把 '10' 判成小于 '9'）。 */
  latest(defName: string): PresetDefinition | null {
    const matches = [...this.byKey.values()].filter((p) => p.defName === defName)
    if (matches.length === 0) return null
    return matches.reduce((a, b) => (compareVersions(a.defVersion, b.defVersion) >= 0 ? a : b))
  }

  /** 全部预设（调试工作台展示流程节点用；只读快照，调用方不可修改内部状态）。 */
  list(): PresetDefinition[] {
    return [...this.byKey.values()]
  }
}

import { BUILTIN_PRESETS, WorkflowService, REPLENISHMENT_COMPUTES, GENERIC_COMPUTES, PURCHASE_REQUEST_COMPUTES, DELIVERY_TRACKING_COMPUTES } from '@boss-agent/workflow-service'
import type { PresetRegistry } from '@boss-agent/workflow-service'
import type { BossAgentStorage } from '@boss-agent/storage'

/** 业务只读工具（阶段 E）；与 mock.read-* 调试工具一并列入可引用白名单。 */
const BUSINESS_READONLY_TOOLS = [
  'boss_agent_query_stock',
  'boss_agent_query_purchase_order',
  'boss_agent_query_open_purchase_orders',
]

/**
 * compute 纯函数注册表：正式装配持有（阶段 4 从调试装配提升——纯函数、无副作用、
 * 只读，经 ExecutionEntry 构造进入唯一执行入口，不新增代码路径）。
 * H4：新增 purchase-request 三支 handler（草案为 JSON，零外部写）。
 * H5：新增 delivery-tracking 两支 handler（跟催清单为 JSON，零外部写）。
 */
export const WORKFLOW_COMPUTES: ReadonlyMap<string, (input: {
  args: unknown
  stepOutputs: ReadonlyMap<number, unknown>
  workflowInput: unknown
}) => unknown> = new Map([
  ...REPLENISHMENT_COMPUTES,
  ...GENERIC_COMPUTES,
  ...PURCHASE_REQUEST_COMPUTES,
  ...DELIVERY_TRACKING_COMPUTES,
])

/**
 * 正式工作流 API 的运行时装配（06 §2 依赖图）。
 *
 * 阶段 B 正式端点只暴露生命周期（create/start/get/list/cancel），不装
 * ExternalCaller/ExecutionEntry（tick 仅调试装配，序列 7）。可引用工具集
 * 限定为内置只读预设登记的工具 + 业务只读工具（03 边界：创建查引用，
 * 执行每步现判）。
 */
export interface WorkflowRuntime {
  workflowService: WorkflowService
  referenceableTools: ReadonlySet<string>
  /** compute 注册表（正式装配持有；Worker 的 ExecutionEntry 消费）。 */
  computes: typeof WORKFLOW_COMPUTES
}

export function buildWorkflowRuntime(
  storage: BossAgentStorage,
  referenceableToolsOverride?: ReadonlySet<string>,
  /** 测试装配用：自定义预设登记表（缺省内置 BUILTIN_PRESETS）。 */
  presetsOverride?: PresetRegistry,
): WorkflowRuntime {
  // approval-gate / 部分 compute 步骤没有 toolName（H1），只收集真实工具名。
  const referenceableTools = referenceableToolsOverride ?? new Set([
    ...BUILTIN_PRESETS.flatMap((p) => p.steps.map((s) => s.toolName)),
    ...BUSINESS_READONLY_TOOLS,
  ].filter((t): t is string => typeof t === 'string'))
  const workflowService = new WorkflowService({
    storage,
    referenceableTools,
    ...(presetsOverride === undefined ? {} : { presets: presetsOverride }),
  })
  return { workflowService, referenceableTools, computes: WORKFLOW_COMPUTES }
}

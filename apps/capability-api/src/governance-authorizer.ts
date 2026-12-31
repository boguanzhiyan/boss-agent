import type { CallerContext } from '@boss-agent/contracts'
import { GovernanceService } from '@boss-agent/governance'
import type { StepAuthorizer } from '@boss-agent/workflow'

/**
 * 工作流逐步授权器（阶段 E）：每个 ready 步骤执行前调用既有 GovernanceService，
 * 复用与 capability 单工具管道相同的权限/工厂数据范围判定：
 *  - boss_agent_query_stock 需 stock:read 且 plant ∈ caller.dataScopes；
 *  - boss_agent_query_purchase_order 需 purchase:read（租户级）；
 *  - 其他工具 unauthorized-tool。
 *
 * 每个 tick 用该次 JWT 的 CallerContext 构造（ExecutionEntry 按调用方现判），
 * 拒绝时调度器 settleFailed，ExternalCaller 不会被调用。
 */
export class GovernanceStepAuthorizer implements StepAuthorizer {
  private readonly governance = new GovernanceService()

  constructor(private readonly caller: CallerContext) {}

  async authorize(input: {
    workflow: { tenant: string }
    step: { toolName: string | null; argumentsSnapshot: string | null }
    resolvedArguments?: Record<string, unknown> | null
  }): Promise<{ allowed: boolean; denyCode?: string }> {
    // 租户一致性：工作流实例租户必须与当前调用方一致（ExecutionEntry 已按租户取意图，
    // 这里对引擎实例再守一道）
    if (input.workflow.tenant !== this.caller.tenant) {
      return { allowed: false, denyCode: 'cross-tenant' }
    }
    if (!input.step.toolName) return { allowed: false, denyCode: 'missing-tool' }

    // 阶段 D：优先用执行器解析后的真实参数（定义期快照可能仍是 ${input.plant} 模板）。
    // 解析失败时执行器已把步骤置 failed 且不会调用本方法；这里只做防御性兜底。
    let args: Record<string, unknown> = {}
    if (input.resolvedArguments !== undefined && input.resolvedArguments !== null) {
      args = input.resolvedArguments
    } else if (input.step.argumentsSnapshot) {
      try {
        args = JSON.parse(input.step.argumentsSnapshot) as Record<string, unknown>
      } catch {
        return { allowed: false, denyCode: 'bad-arguments' }
      }
    }

    const decision = this.governance.authorize({
      caller: this.caller,
      toolName: input.step.toolName,
      arguments: args,
    })
    if (decision.permitted) return { allowed: true }
    return { allowed: false, denyCode: decision.code ?? 'denied' }
  }
}

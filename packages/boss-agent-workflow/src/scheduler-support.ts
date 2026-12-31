import type { StepInstance, WorkflowInstance } from './workflow-types.js'

/**
 * 步骤执行前的重新授权端口（调度器重试/执行时调用）。
 * 不使用工作流启动时的旧授权结论；身份缺失、撤权、治理服务异常一律 fail-closed。
 * 真实实现接 GovernanceService（M4b/HTTP runner 接线），本期由测试 fake。
 */
export interface StepAuthorizer {
  authorize(input: {
    workflow: WorkflowInstance
    step: StepInstance
    /**
     * 引用解析后的实际入参（阶段 D）。执行器在授权前完成解析；
     * 治理判定必须基于真实参数，而不是定义期的 ${...} 模板。
     * 解析失败时为 undefined（此时执行器已把步骤置 failed，不会调用本方法）。
     */
    resolvedArguments?: Record<string, unknown> | null
  }): Promise<{ allowed: boolean; denyCode?: string }>
}

/** fail-closed 授权器：任何异常/缺失都拒绝。 */
export function failClosedAuthorizer(
  inner: (w: WorkflowInstance, s: StepInstance) => Promise<boolean>,
): StepAuthorizer {
  return {
    async authorize({ workflow, step }) {
      try {
        const allowed = await inner(workflow, step)
        return allowed ? { allowed: true } : { allowed: false, denyCode: 'denied' }
      } catch {
        return { allowed: false, denyCode: 'authorizer-unavailable' }
      }
    },
  }
}

/** 依赖满足：全部 completed，或 skipped（条件未选中的分支视为"已了结"）。 */
function dependenciesSettled(step: StepInstance, byId: Map<string, StepInstance>): boolean {
  return step.dependsOn.every((dep) => {
    const d = byId.get(dep)
    return d?.status === 'completed' || d?.status === 'skipped'
  })
}

/**
 * 是否整条上游都未选中：所有依赖（且至少一个）都是 skipped。
 *
 * 关键语义（阶段 D）：多依赖的 join 步骤只要有一个分支实际完成，就必须执行——
 * 例如结论汇总步骤依赖"库存不足分支"与"库存充足分支"，两者互斥，恰有一个 skipped。
 * 若按"任一依赖 skipped 即跳过"处理，join 步骤会被误跳，工作流永远拿不到结论。
 */
function allDependenciesSkipped(step: StepInstance, byId: Map<string, StepInstance>): boolean {
  return step.dependsOn.length > 0 &&
    step.dependsOn.every((dep) => byId.get(dep)?.status === 'skipped')
}

/**
 * 纯函数：当前哪些 pending 步骤的依赖已全部 completed 或 skipped（可被 markReady）。
 * 等待/阻塞的步骤不影响与其无依赖关系的独立步骤。
 * 不校验环（环在创建期拒绝）；这里只做拓扑可执行性判断。
 *
 * 注意：依赖全部 skipped 的步骤会先由 propagateSkips 跳过，因此正常不会进入本结果；
 * 这里同时接受 skipped 依赖是为了让"部分分支已跳过"的 join 步骤能够推进。
 */
export function computeReady(steps: StepInstance[]): StepInstance[] {
  const byId = new Map(steps.map((s) => [s.stepId, s]))
  return steps
    .filter((s) => s.status === 'pending')
    .filter((s) => dependenciesSettled(s, byId))
    .filter((s) => !allDependenciesSkipped(s, byId))
    .sort((a, b) => a.seq - b.seq)
}

/**
 * 纯函数：哪些 pending 步骤因"上游分支全部未选中"而应跳过。
 * 条件网关不选中的分支，其整条下游链都是 skipped（而非 failed）；
 * 但 join 步骤只要有一个依赖实际完成，就属于被选中的路径，必须执行。
 */
export function computeSkipped(steps: StepInstance[]): StepInstance[] {
  const byId = new Map(steps.map((s) => [s.stepId, s]))
  return steps
    .filter((s) => s.status === 'pending')
    .filter((s) => allDependenciesSkipped(s, byId))
    .sort((a, b) => a.seq - b.seq)
}

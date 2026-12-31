import type { ExternalOutcome } from './step-executor.js'

/**
 * 补偿（逆向动作）外呼端口（H3-2 §6.1）。
 *
 * 与正向 ExternalCaller 分离，防止把只读 caller 当补偿 caller 注入。
 * 生产装配本期不提供实现（缺省即"无绑定"，动作只能 blocked/missing-binding）；
 * 测试/开发装配绑定 mock ERP。
 */
export interface CompensationCaller {
  compensate(input: {
    workflowId: string
    stepId: string
    actionId: string
    /** 被撤销的正向尝试。 */
    originalCallId: string
    /** 正向单据（撤销目标）。 */
    originalExternalRef: string
    reverseTool: string
    arguments: Record<string, unknown> | null
    /** 本次补偿尝试的稳定 callId（每次重试不同）。 */
    callId: string
    /** 补偿幂等键（重试不变）：comp:{wf}:{step}:{origCallId}。 */
    idempotencyKey: string
  }): Promise<ExternalOutcome>
}

// H3-3 C-2（2026-10-22 批复）：曾预留的 CompensationReconciliationDeps 已移除。
// 实际调用链核实：补偿 uncertain 的对账写入在 CompensationExecutor 合并事务内
// 经 ReconciliationRepository 直接完成，无需外部注入配置；保留零消费声明只会
// 诱导误接线（不保留无效依赖）。

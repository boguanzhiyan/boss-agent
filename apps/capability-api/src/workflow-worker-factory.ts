import type { CallerContext } from '@boss-agent/contracts'
import type { BossAgentStorage } from '@boss-agent/storage'
import {
  AuditReconciler,
  WorkflowWorker,
  IntentRepository,
} from '@boss-agent/workflow-service'
import { WorkflowRepository } from '@boss-agent/workflow'
import type { DebugWorkflowRuntime } from './debug-workflow-runtime.js'
import type { AlertCollector } from './admin-alerts.js'

/**
 * 阶段 F：从已装配的调试运行时构造一个受控单进程 Worker。
 *
 * 复用同一 ExecutionEntry（含复合业务调用方与逐步授权工厂）、RecoveryService、
 * AuditReconciler——不另造执行引擎。Worker 的系统身份为开发服务账号，但
 * 每个意图以发起者上下文快照（0006）执行，不提升权限。
 */
export function buildWorkflowWorker(
  storage: BossAgentStorage,
  runtime: DebugWorkflowRuntime,
  opts: {
    systemCaller: CallerContext
    intervalMs?: number
    leaseMs?: number
    /**
     * 阶段六 T7：tick 错误即时告警收集器（可选）。注入后 Worker 在
     * WORKER_TICK_ERROR 审计落库成功时同步 emit 内存信号；tenant 由
     * Worker 从 intent 行解析（不用 systemCaller.tenant——多租户会错标）。
     * 注意：本进程内的内存信号只对本进程可见；跨进程拓扑下 alerts 端点
     * 经持久化合成源（WORKER_TICK_ERROR 表记录）呈现（见 admin-alerts.ts I-25）。
     */
    alerts?: AlertCollector
  },
): WorkflowWorker {
  const executionEntry = runtime.executionEntry
  const recovery = runtime.recovery
  const auditReconciler = new AuditReconciler(storage)
  return new WorkflowWorker({
    storage,
    executionEntry,
    recovery,
    auditReconciler,
    intents: new IntentRepository(storage),
    engineWorkflows: new WorkflowRepository(storage),
    systemCaller: opts.systemCaller,
    // 阶段六 T7：即时告警接缝（可选；不注入则只有持久审计行，行为与 T7 前一致）
    ...(opts.alerts
      ? {
          onTickError: (ctx: { intentId: string; tenant: string; message: string }) => {
            opts.alerts!.emit({
              kind: 'worker-tick-error',
              tenant: ctx.tenant,
              resourceKey: ctx.intentId,
              // BR6（安全复审 B1）：异常原文**不得**经管理面投影——detail 用固定
              // 模板，ctx.message 只存在于包内接缝，不跨进告警响应。
              // 需要原文的深查走更高权限通道（BR6 明示本期不开放）。
              detail: 'worker tick 异常（即时信号；异常原文不经管理面投影，按 resourceKey 经 workflows?intentId= 跟进）',
              at: new Date().toISOString(),
            })
          },
        }
      : {}),
    // H3-3 段 6：补偿通道（仅当调试装配显式声明 compensation 时非空；
    // 缺省两者皆空 → Supervisor 无执行器，零外呼）。注册表与 caller 成对
    // 注入（Worker/Supervisor 双层 fail-closed）。
    ...(runtime.compensationCaller && runtime.compensationTools
      ? {
          compensationCaller: runtime.compensationCaller,
          compensationTools: runtime.compensationTools,
        }
      : {}),
    intervalMs: opts.intervalMs ?? 1_000,
    leaseMs: opts.leaseMs ?? 30_000,
  })
}

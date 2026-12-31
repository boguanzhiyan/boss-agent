import type { BossAgentStorage } from '@boss-agent/storage'
import type { WorkflowAuditRepository } from './workflow-audit-repository.js'

/**
 * 补偿缺口的确定性键与开启入口（H3-2 §4.4/§7）。
 *
 * 三个写入点（计划生成、Supervisor 派发门禁、审计对账器）必须产出**同一组键**，
 * 否则同一事实会被重复计为多个缺口、或在人工确认后"消失又出现"。因此键的构造
 * 只在这里定义，三处一律经此开缺口。
 */

/** 无逆向绑定（结构性不可补偿）：生成期、派发门禁、对账扫描共用。 */
export function compensationUnboundGapId(intentId: string, actionId: string): string {
  return `gap:${intentId}:${actionId}:compensation-unbound`
}

export function compensationUnboundEventKey(actionId: string): string {
  return `compensation-unbound:${actionId}`
}

/**
 * 为 blocked(missing-binding) 动作开 compensation-unbound 缺口。
 * 幂等：同一 (intent, expected_event_key, reason) 只开一次。
 * 找不到意图（纯引擎夹具）时静默跳过——缺口必须有归属。
 */
export function openCompensationUnboundGap(
  storage: BossAgentStorage,
  audit: WorkflowAuditRepository,
  workflowId: string,
  actionId: string,
  now: Date,
): boolean {
  const intent = storage
    .prepare<{ intent_id: string }>(
      'SELECT intent_id FROM boss_agent_workflow_intents WHERE engine_workflow_id=?',
    )
    .get(workflowId)
  if (!intent) return false
  return audit.openGap({
    gapId: compensationUnboundGapId(intent.intent_id, actionId),
    intentId: intent.intent_id,
    expectedEventKey: compensationUnboundEventKey(actionId),
    scope: 'compensation',
    reason: 'compensation-unbound',
  }, now)
}

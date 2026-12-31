import type { BossAgentStorage } from '@boss-agent/storage'

/**
 * 补偿动作 × 对账行组合分类（H3-2 §7，平移 H3-1 terminal-evidence-blocked-step）。
 *
 * 单一事实源：审计对账器（开缺口）与补偿恢复器（报告 blockedCombo）共用同一判定，
 * 避免两处对"人工出口"给出不同分类。
 *
 *  无补偿尝试 / 无对账行 → no-row
 *  对账行 open           → open
 *  行 resolved 且与终态证据一致 → resolved-consistent
 *  行 resolved 与证据不符（含证据仍非终态） → resolved-conflict
 */
export type CompensationCombo = 'no-row' | 'open' | 'resolved-consistent' | 'resolved-conflict'

export function compensationCombo(storage: BossAgentStorage, actionId: string): CompensationCombo {
  const latest = storage
    .prepare<{ callId: string; dispatchState: string }>(
      `SELECT call_id AS callId, dispatch_state AS dispatchState
         FROM boss_agent_workflow_compensation_attempts WHERE action_id=? ORDER BY attempt_no DESC LIMIT 1`,
    )
    .get(actionId)
  if (!latest) return 'no-row'
  const row = storage
    .prepare<{ status: string; resolution: string | null }>(
      `SELECT status, resolution FROM boss_agent_workflow_reconciliations
        WHERE attempt_call_id=? ORDER BY created_at DESC LIMIT 1`,
    )
    .get(latest.callId)
  if (!row) return 'no-row'
  if (row.status === 'open') return 'open'
  const terminal =
    latest.dispatchState === 'confirmed_succeeded' || latest.dispatchState === 'confirmed_failed'
  return terminal && resolutionMatchesCompensationEvidence(row.resolution, latest.dispatchState)
    ? 'resolved-consistent'
    : 'resolved-conflict'
}

/**
 * 补偿终态证据 ↔ 决议一致性。撤销成功（confirmed_succeeded）对应决议
 * `compensated`（0003 词表里"已补偿"的同一词，语义正好落在补偿动作上）；
 * 撤销被证明无副作用对应 `confirmed_failed`。
 *
 * 与正向的 resolutionMatchesEvidence 分开：H3-1 已验收的判定口径不因补偿而改动。
 */
export function resolutionMatchesCompensationEvidence(
  resolution: string | null,
  evidenceState: string,
): boolean {
  if (evidenceState === 'confirmed_succeeded') return resolution === 'compensated'
  return resolution === 'confirmed_failed'
}

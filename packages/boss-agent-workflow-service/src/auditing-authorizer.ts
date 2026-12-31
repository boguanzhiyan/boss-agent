import type { BossAgentStorage } from '@boss-agent/storage'
import type { StepAuthorizer } from '@boss-agent/workflow'
import { WorkflowAuditRepository } from './workflow-audit-repository.js'

export const AUTHZ_AUDIT_FAILURE_CODE = 'authz-audit-write-failed'

type AuthorizeInput = Parameters<StepAuthorizer['authorize']>[0]

/**
 * StepAuthorizer 包装器：把每次授权判定（allow/deny）在返回前持久化为
 * AUTHORIZATION_DECISION（04b §3 C 类盲区消除）。
 *
 * 失败关闭（F）：审计写入失败时，即使内层判定 allow 也必须返回 deny。
 * decisionSeq = 该步骤已有 authz 事件计数 +1，独立写入（不依赖 scheduler 事务）。
 */
export class AuditingStepAuthorizer implements StepAuthorizer {
  constructor(
    private readonly storage: BossAgentStorage,
    private readonly audit: WorkflowAuditRepository,
    private readonly inner: StepAuthorizer,
  ) {}

  async authorize(input: AuthorizeInput): Promise<{ allowed: boolean; denyCode?: string }> {
    const decision = await this.inner.authorize(input)
    const allowed = decision.allowed === true
    const denyCode = decision.denyCode ?? (allowed ? undefined : 'denied')

    const seqRow = this.storage
      .prepare<{ c: number }>(
        "SELECT COUNT(*) AS c FROM boss_agent_workflow_audit_events WHERE event_key LIKE 'authz:' || ? || ':%'",
      )
      .get(input.step.stepId)
    const decisionSeq = (seqRow?.c ?? 0) + 1

    try {
      // 独立写入；失败必须 fail-closed
      this.audit.appendEvent({
        eventKey: `authz:${input.step.stepId}:${decisionSeq}`,
        workflowId: input.workflow.workflowId,
        stepId: input.step.stepId,
        tenant: input.workflow.tenant,
        subject: input.workflow.subject,
        kind: 'AUTHORIZATION_DECISION',
        occurredAt: new Date(),
        denyCode: allowed ? null : denyCode ?? 'denied',
        message: allowed ? 'allowed' : `denied:${denyCode ?? 'denied'}`,
      })
    } catch {
      return { allowed: false, denyCode: AUTHZ_AUDIT_FAILURE_CODE }
    }
    return { allowed, denyCode: allowed ? undefined : denyCode }
  }
}

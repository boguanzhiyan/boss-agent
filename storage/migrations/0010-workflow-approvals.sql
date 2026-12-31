-- 0010：H1 独立审批实体
--
-- 审批 gate（approval-gate 步骤，waiting/await_approval）对应的人工决议实体。
-- 一个 gate 至多一个审批行（step_id 全局 PRIMARY KEY 于 boss_agent_workflow_steps）。
-- pending 实体由步骤事实推导（reconcileApprovals），approved/rejected 是
-- decide 单事务写入的人工事实，cancelled 由取消收敛推导；推导器永不覆盖终局。
--
-- 幂等：客户端 idempotencyKey 原样存 decision_id，租户内部分唯一索引；
-- 未传键时服务端生成 'dec:<approval_id>'（dec: 前缀对客户端保留，入口拒绝）。
-- NULL decision_id 不参与唯一约束（多个 pending/空键决议共存合法）。

CREATE TABLE IF NOT EXISTS boss_agent_workflow_approvals (
  approval_id       TEXT PRIMARY KEY,
  intent_id         TEXT NOT NULL,
  workflow_id       TEXT NOT NULL,
  step_id           TEXT NOT NULL UNIQUE,
  tenant            TEXT NOT NULL,
  applicant_subject TEXT NOT NULL,
  status            TEXT NOT NULL CHECK (status IN ('pending','approved','rejected','cancelled')),
  decision_id       TEXT,
  approver_subject  TEXT,
  reason            TEXT,
  self_approved     INTEGER CHECK (self_approved IS NULL OR self_approved IN (0,1)),
  decided_at        TEXT,
  requested_at      TEXT NOT NULL,
  updated_at        TEXT NOT NULL,
  CHECK (
    (status='pending'
       AND decision_id IS NULL AND approver_subject IS NULL
       AND reason IS NULL AND self_approved IS NULL AND decided_at IS NULL)
    OR
    (status IN ('approved','rejected')
       AND decision_id IS NOT NULL AND approver_subject IS NOT NULL
       AND reason IS NOT NULL AND self_approved IS NOT NULL AND decided_at IS NOT NULL)
    OR
    (status='cancelled'
       AND decision_id IS NULL AND approver_subject IS NULL
       AND reason IS NULL AND self_approved IS NULL AND decided_at IS NULL)
  )
);

CREATE INDEX IF NOT EXISTS idx_appr_tenant_status
  ON boss_agent_workflow_approvals(tenant, status);
CREATE INDEX IF NOT EXISTS idx_appr_intent
  ON boss_agent_workflow_approvals(intent_id);
CREATE UNIQUE INDEX IF NOT EXISTS uq_appr_tenant_decision
  ON boss_agent_workflow_approvals(tenant, decision_id) WHERE decision_id IS NOT NULL;

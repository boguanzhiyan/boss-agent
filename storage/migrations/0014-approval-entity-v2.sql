-- 0014：独立审批实体 v2（ADR-0004，2026-10-23 人类批准接受）
--
-- 对象模型扩展：object_type/object_id/summary/snapshot_hash/expires_at/
-- required_permission/self_approve_policy/attempt_no/authz_version。
-- step_id 改可空（为 tool-call 对象预留；本期 workflow-step 唯一在用）。
-- active pending 经部分唯一索引保证（对象维度）；attempt_no 数值列支撑
-- "最新 attempt" 的确定性排序（:r10 字典序陷阱见 ADR §10）。
--
-- 重建迁移（INSERT…SELECT + RENAME，同 0008/0012 先例），原表先备份。
-- 回填口径（ADR §10，逐项经评审确认）：
--   object_type='workflow-step', object_id=step_id, attempt_no=1,
--   required_permission='workflow:approve', self_approve_policy='record'；
--   snapshot_hash 全部回填 NULL——既有行的快照由服务层在该对象下次被
--   decide/D7/对账触及时按当前持久事实补算并写入（"首次触及即绑定"，
--   仅影响 0014 前既有行；纯 SQL 无法运行 resolveReferences）；
--   expires_at：既有 pending 行按 requested_at+24h 回填（迁移后存活
--   超 24h 的 pending 立即过期，经对账按 §6 收敛——有意的语义落地）；
--   终局行 expires_at 回填 NULL；既有 cancelled 行 reason 回填
--   'workflow-cancel'（新 CHECK 允许 cancelled 携带 reason）。
-- approval_id 不回填：workflow-step 首期格式与 v2 完全一致
-- （appr:<workflowId>:<stepId>），REQUESTED/DECIDED/CANCELLED 审计
-- 确定性事件键跨迁移连续，重推导不双写。

CREATE TABLE boss_agent_workflow_approvals_backup_0014 AS SELECT * FROM boss_agent_workflow_approvals;

CREATE TABLE boss_agent_workflow_approvals_new (
  approval_id         TEXT PRIMARY KEY,
  intent_id           TEXT NOT NULL,
  workflow_id         TEXT NOT NULL,
  step_id             TEXT,
  object_type         TEXT NOT NULL DEFAULT 'workflow-step'
                        CHECK (object_type IN ('workflow-step','tool-call')),
  object_id           TEXT,
  summary             TEXT,
  snapshot_hash       TEXT,
  expires_at          TEXT,
  required_permission TEXT NOT NULL DEFAULT 'workflow:approve',
  self_approve_policy TEXT NOT NULL DEFAULT 'record'
                        CHECK (self_approve_policy IN ('forbid','record')),
  attempt_no          INTEGER NOT NULL DEFAULT 1,
  authz_version       INTEGER,
  tenant              TEXT NOT NULL,
  applicant_subject   TEXT NOT NULL,
  status              TEXT NOT NULL CHECK (status IN ('pending','approved','rejected','cancelled')),
  decision_id         TEXT,
  approver_subject    TEXT,
  reason              TEXT,
  self_approved       INTEGER CHECK (self_approved IS NULL OR self_approved IN (0,1)),
  decided_at          TEXT,
  requested_at        TEXT NOT NULL,
  updated_at          TEXT NOT NULL,
  CHECK (
    (status='pending'
       AND decision_id IS NULL AND approver_subject IS NULL
       AND self_approved IS NULL AND decided_at IS NULL)
    OR
    (status IN ('approved','rejected')
       AND decision_id IS NOT NULL AND approver_subject IS NOT NULL
       AND reason IS NOT NULL AND self_approved IS NOT NULL AND decided_at IS NOT NULL)
    OR
    (status='cancelled'
       AND decision_id IS NULL AND approver_subject IS NULL
       AND reason IS NOT NULL AND self_approved IS NULL AND decided_at IS NULL)
  )
);

INSERT INTO boss_agent_workflow_approvals_new
  (approval_id, intent_id, workflow_id, step_id, object_type, object_id,
   summary, snapshot_hash, expires_at, required_permission, self_approve_policy,
   attempt_no, authz_version, tenant, applicant_subject, status,
   decision_id, approver_subject, reason, self_approved, decided_at,
   requested_at, updated_at)
SELECT approval_id, intent_id, workflow_id, step_id, 'workflow-step', step_id,
       NULL, NULL,
       CASE WHEN status='pending'
            THEN strftime('%Y-%m-%dT%H:%M:%fZ', requested_at, '+24 hours')
            ELSE NULL END,
       'workflow:approve', 'record',
       1, NULL, tenant, applicant_subject, status,
       decision_id, approver_subject,
       CASE WHEN status='cancelled' AND reason IS NULL THEN 'workflow-cancel' ELSE reason END,
       self_approved, decided_at,
       requested_at, updated_at
  FROM boss_agent_workflow_approvals;

DROP TABLE boss_agent_workflow_approvals;
ALTER TABLE boss_agent_workflow_approvals_new RENAME TO boss_agent_workflow_approvals;

CREATE INDEX IF NOT EXISTS idx_appr_tenant_status
  ON boss_agent_workflow_approvals(tenant, status);
CREATE INDEX IF NOT EXISTS idx_appr_intent
  ON boss_agent_workflow_approvals(intent_id);
CREATE UNIQUE INDEX IF NOT EXISTS uq_appr_tenant_decision
  ON boss_agent_workflow_approvals(tenant, decision_id) WHERE decision_id IS NOT NULL;
-- 对象维度的 active pending 唯一（upsertPending 的 ON CONFLICT 目标）。
CREATE UNIQUE INDEX IF NOT EXISTS uq_appr_pending_object
  ON boss_agent_workflow_approvals(object_type, object_id) WHERE status='pending';
-- "最新 attempt" 数值排序（getLatestByStep）。
CREATE INDEX IF NOT EXISTS idx_appr_step_attempt
  ON boss_agent_workflow_approvals(step_id, attempt_no);

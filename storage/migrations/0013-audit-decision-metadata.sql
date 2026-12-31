-- 0013：审计事件关联治理决策元数据（development-plan 2.1，审计重放准备）。
-- 两列均可空：存量行无此信息；只有经治理判定产生的授权类事件
-- （AUTHORIZED / AUTH_DENIED / ADMIN_READ）在 T2 决策元数据落地后填充。
-- authz_decision_id 与 H1 审批体系的 decision_id（boss_agent_workflow_approvals）
-- 命名空间不同：前者是"哪一次治理判定"，后者是审批决议幂等键。

ALTER TABLE boss_agent_audit_events ADD COLUMN policy_version TEXT;
ALTER TABLE boss_agent_audit_events ADD COLUMN authz_decision_id TEXT;

-- 0034：boss_agent_owner_employee_sessions 增加归档标记（Owner 侧边栏归档入口）。
-- 归档语义与 harness workspace registry 一致：数据不动，仅从列表隐藏，
-- 可恢复。harness 侧已不存在映射（旧代僵尸会话）时网关本地归档兜底，
-- 行仍在库中供审计与恢复，不参与 session/list 输出。

ALTER TABLE boss_agent_owner_employee_sessions ADD COLUMN archived_at TEXT;

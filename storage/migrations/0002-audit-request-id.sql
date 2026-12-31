-- 0002：审计事件关联端到端请求 ID（工作台 X-Request-Id）。
-- 可空：harness Agent 路径无 HTTP 请求时为 NULL；不回填旧数据。
-- append-only 触发器在 0001 已按表建立，ADD COLUMN 不影响其定义。
ALTER TABLE boss_agent_audit_events ADD COLUMN request_id TEXT;
CREATE INDEX IF NOT EXISTS idx_audit_request ON boss_agent_audit_events(request_id);

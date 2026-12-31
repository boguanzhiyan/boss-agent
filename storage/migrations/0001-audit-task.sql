-- 0001：业务任务与审计事件
CREATE TABLE IF NOT EXISTS boss_agent_tasks (
  task_id TEXT PRIMARY KEY,
  call_id TEXT NOT NULL UNIQUE,
  root_call_id TEXT NOT NULL,
  session_id TEXT,
  subject TEXT NOT NULL,
  tenant TEXT NOT NULL,
  tool_name TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('running','succeeded','failed','cancelled')),
  idempotency_key TEXT,
  failure_reason TEXT,
  created_at TEXT NOT NULL,
  ended_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_tasks_session ON boss_agent_tasks(session_id);
CREATE INDEX IF NOT EXISTS idx_tasks_status ON boss_agent_tasks(status);

CREATE TABLE IF NOT EXISTS boss_agent_audit_events (
  event_id TEXT PRIMARY KEY,
  task_id TEXT REFERENCES boss_agent_tasks(task_id),
  seq INTEGER NOT NULL,
  kind TEXT NOT NULL,
  at TEXT NOT NULL,
  subject TEXT NOT NULL,
  tenant TEXT NOT NULL DEFAULT '',
  tool_name TEXT NOT NULL,
  call_id TEXT NOT NULL,
  root_call_id TEXT NOT NULL,
  session_id TEXT,
  deny_code TEXT,
  message TEXT,
  arguments_snapshot TEXT,
  arguments_hash TEXT
);
CREATE INDEX IF NOT EXISTS idx_audit_task_seq ON boss_agent_audit_events(task_id, seq);
CREATE INDEX IF NOT EXISTS idx_audit_call ON boss_agent_audit_events(call_id);

CREATE TRIGGER IF NOT EXISTS boss_agent_audit_no_update BEFORE UPDATE ON boss_agent_audit_events
BEGIN
  SELECT RAISE(ABORT, 'boss_agent_audit_events is append-only');
END;
CREATE TRIGGER IF NOT EXISTS boss_agent_audit_no_delete BEFORE DELETE ON boss_agent_audit_events
BEGIN
  SELECT RAISE(ABORT, 'boss_agent_audit_events is append-only');
END;

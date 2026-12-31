CREATE TABLE IF NOT EXISTS boss_agent_owner_butler_tasks (
  task_id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  title TEXT NOT NULL,
  brief TEXT NOT NULL,
  deliverable TEXT NOT NULL,
  acceptance_criteria_json TEXT NOT NULL,
  priority INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL CHECK (status IN
    ('open','assigned','running','reported_done','blocked','done','failed','cancelled')),
  assigned_employee_id TEXT,
  assigned_employee_session_id TEXT,
  created_by_butler INTEGER NOT NULL DEFAULT 1,
  result_json TEXT,
  idempotency_key TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (tenant_id, user_id, idempotency_key)
);

CREATE INDEX IF NOT EXISTS idx_boss_agent_owner_butler_tasks_open
  ON boss_agent_owner_butler_tasks (tenant_id, user_id, status);

CREATE TABLE IF NOT EXISTS boss_agent_owner_butler_task_events (
  event_id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES boss_agent_owner_butler_tasks(task_id),
  tenant_id TEXT NOT NULL,
  transition TEXT NOT NULL CHECK (transition IN
    ('created','assigned','reported_done','blocked','done','failed','cancelled','reopened')),
  actor TEXT NOT NULL,
  reason TEXT,
  payload_json TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_boss_agent_owner_butler_task_events
  ON boss_agent_owner_butler_task_events (task_id, created_at);

-- 存量修复：已发布专家补 task.report scope（Boss Agent 任务上报依赖）。
UPDATE boss_agent_owner_employee_definitions
SET scopes_json='["task.report"]'
WHERE employee_id!='ai-butler' AND status='published'
  AND scopes_json IN ('[]','');

-- 已发布智能助手补 butler.task.dispatch scope。
UPDATE boss_agent_owner_employee_definitions
SET tools_json='["butler.connection.draft","butler.employee.draft","butler.connection.bind","butler.status"]',
    scopes_json='["butler.connection.draft","butler.employee.draft","butler.connection.bind","butler.status","butler.task.dispatch"]'
WHERE employee_id='ai-butler' AND status='published'
  AND scopes_json NOT LIKE '%butler.task.dispatch%';

-- projections 快照同步：专家补 task.report，智能助手补 butler.task.dispatch。
UPDATE boss_agent_owner_employee_projections
SET snapshot_json=json_set(snapshot_json,'$.scopes',json('["task.report"]'))
WHERE employee_definition_id!='ai-butler'
  AND (json_extract(snapshot_json,'$.scopes') IS NULL
       OR json_extract(snapshot_json,'$.scopes')='[]');

UPDATE boss_agent_owner_employee_projections
SET snapshot_json=json_set(snapshot_json,'$.scopes',json('["butler.connection.draft","butler.employee.draft","butler.connection.bind","butler.status","butler.task.dispatch"]'))
WHERE employee_definition_id='ai-butler'
  AND snapshot_json NOT LIKE '%butler.task.dispatch%';

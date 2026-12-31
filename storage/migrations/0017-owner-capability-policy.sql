CREATE TABLE IF NOT EXISTS boss_agent_owner_capability_current_policy (
  tenant_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  employee_id TEXT NOT NULL,
  connection_id TEXT NOT NULL,
  scope TEXT NOT NULL,
  active INTEGER NOT NULL CHECK (active IN (0,1)),
  updated_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id,user_id,employee_id,connection_id,scope)
);

CREATE TABLE IF NOT EXISTS boss_agent_owner_query_approvals (
  tenant_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  employee_id TEXT NOT NULL,
  connection_id TEXT NOT NULL,
  scope TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('approved','revoked')),
  updated_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id,user_id,employee_id,connection_id,scope)
);

CREATE TABLE IF NOT EXISTS boss_agent_owner_skill_switches (
  tenant_id TEXT NOT NULL,
  employee_id TEXT NOT NULL,
  skill TEXT NOT NULL,
  active INTEGER NOT NULL CHECK (active IN (0,1)),
  updated_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id,employee_id,skill)
);

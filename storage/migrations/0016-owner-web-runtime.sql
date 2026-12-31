CREATE TABLE IF NOT EXISTS boss_agent_owner_login_sessions (
  token_hash TEXT PRIMARY KEY,
  session_id TEXT NOT NULL UNIQUE,
  tenant_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('owner')),
  csrf_hash TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_owner_login_sessions_principal
  ON boss_agent_owner_login_sessions(tenant_id, user_id, expires_at);

CREATE TABLE IF NOT EXISTS boss_agent_owner_employee_projections (
  tenant_id TEXT NOT NULL,
  employee_definition_id TEXT NOT NULL,
  employee_definition_version INTEGER NOT NULL,
  preset_id TEXT NOT NULL,
  snapshot_json TEXT NOT NULL,
  projected_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, employee_definition_id, employee_definition_version)
);

CREATE TABLE IF NOT EXISTS boss_agent_owner_employee_defaults (
  tenant_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  employee_definition_id TEXT NOT NULL,
  employee_definition_version INTEGER NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, user_id)
);

CREATE TABLE IF NOT EXISTS boss_agent_owner_employee_sessions (
  employee_session_id TEXT PRIMARY KEY,
  harness_session_id TEXT NOT NULL UNIQUE,
  previous_harness_session_id TEXT,
  tenant_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  employee_definition_id TEXT NOT NULL,
  employee_definition_version INTEGER NOT NULL CHECK (employee_definition_version > 0),
  preset_id TEXT NOT NULL,
  runtime_generation TEXT NOT NULL,
  profile_version TEXT NOT NULL,
  harness_commit TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('active','reconciled','recovery_required','recovered_replacement')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_owner_employee_sessions_principal
  ON boss_agent_owner_employee_sessions(tenant_id, user_id, created_at);

CREATE TABLE IF NOT EXISTS boss_agent_owner_capability_tickets (
  token_hash TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  employee_session_id TEXT NOT NULL,
  turn_request_id TEXT NOT NULL,
  runtime_call_id TEXT NOT NULL,
  runtime_generation TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  used_at TEXT,
  UNIQUE (tenant_id, employee_session_id, turn_request_id, runtime_call_id)
);

CREATE TABLE IF NOT EXISTS boss_agent_owner_principals (
  tenant_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('owner')),
  password_salt BLOB NOT NULL,
  password_hash BLOB NOT NULL,
  must_change INTEGER NOT NULL CHECK (must_change IN (0,1)),
  failed_attempts INTEGER NOT NULL CHECK (failed_attempts >= 0),
  locked_until TEXT,
  disabled INTEGER NOT NULL DEFAULT 0 CHECK (disabled IN (0,1)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, user_id)
);

CREATE TABLE IF NOT EXISTS boss_agent_owner_connections (
  tenant_id TEXT NOT NULL,
  connection_id TEXT NOT NULL,
  type TEXT NOT NULL CHECK (type IN ('http','sqlite')),
  config_json TEXT NOT NULL,
  credential_ref TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('draft','enabled','disabled')),
  version INTEGER NOT NULL CHECK (version > 0),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, connection_id),
  UNIQUE (tenant_id, credential_ref)
);

CREATE TABLE IF NOT EXISTS boss_agent_owner_employee_definitions (
  tenant_id TEXT NOT NULL,
  employee_id TEXT NOT NULL,
  version INTEGER NOT NULL CHECK (version > 0),
  name TEXT NOT NULL,
  persona TEXT NOT NULL,
  skills_json TEXT NOT NULL,
  connection_ids_json TEXT NOT NULL,
  tools_json TEXT NOT NULL,
  scopes_json TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('draft','published')),
  created_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, employee_id, version)
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_owner_employee_draft
  ON boss_agent_owner_employee_definitions(tenant_id, employee_id)
  WHERE status = 'draft';
CREATE INDEX IF NOT EXISTS idx_owner_employee_latest
  ON boss_agent_owner_employee_definitions(tenant_id, employee_id, version DESC);

CREATE TABLE IF NOT EXISTS boss_agent_owner_confirmations (
  confirmation_id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('connection.enable','employee.publish','employee.connection.bind')),
  resource_id TEXT NOT NULL,
  resource_version INTEGER NOT NULL CHECK (resource_version > 0),
  parameter_hash TEXT NOT NULL,
  nonce_hash TEXT NOT NULL,
  actor_session_id TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending','approved','used','revoked')),
  created_at TEXT NOT NULL,
  approved_at TEXT,
  used_at TEXT,
  CHECK (
    (status = 'pending' AND approved_at IS NULL AND used_at IS NULL)
    OR (status = 'approved' AND approved_at IS NOT NULL AND used_at IS NULL)
    OR (status = 'used' AND approved_at IS NOT NULL AND used_at IS NOT NULL)
    OR (status = 'revoked' AND used_at IS NULL)
  )
);
CREATE INDEX IF NOT EXISTS idx_owner_confirmations_principal
  ON boss_agent_owner_confirmations(tenant_id, user_id, status, expires_at);

CREATE TABLE IF NOT EXISTS boss_agent_owner_operations (
  tenant_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  action TEXT NOT NULL,
  key TEXT NOT NULL,
  parameter_hash TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending','succeeded','unknown','failed_no_side_effect')),
  response_json TEXT,
  reason TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, user_id, action, key)
);
CREATE INDEX IF NOT EXISTS idx_owner_operations_recovery
  ON boss_agent_owner_operations(status, updated_at);

CREATE TABLE IF NOT EXISTS boss_agent_owner_messages (
  message_id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  sanitized_text TEXT NOT NULL,
  warnings INTEGER NOT NULL CHECK (warnings >= 0),
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_owner_messages_principal
  ON boss_agent_owner_messages(tenant_id, user_id, created_at);

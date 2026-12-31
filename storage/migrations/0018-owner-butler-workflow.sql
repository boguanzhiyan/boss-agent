CREATE TABLE IF NOT EXISTS boss_agent_owner_butler_drafts (
  draft_id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('connection.enable','employee.publish','employee.connection.bind')),
  resource_id TEXT NOT NULL,
  resource_version INTEGER NOT NULL CHECK (resource_version > 0),
  payload_json TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('draft','approved','rejected')),
  approval_id TEXT,
  created_by_butler INTEGER NOT NULL CHECK (created_by_butler IN (1)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  CHECK ((status = 'draft' AND approval_id IS NULL) OR (status IN ('approved','rejected') AND approval_id IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS idx_owner_butler_drafts_principal
  ON boss_agent_owner_butler_drafts(tenant_id, user_id, status, updated_at);

CREATE TABLE IF NOT EXISTS boss_agent_owner_butler_delegations (
  delegation_id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  employee_id TEXT NOT NULL,
  employee_definition_version INTEGER NOT NULL CHECK (employee_definition_version > 0),
  status TEXT NOT NULL CHECK (status IN ('active')),
  delegated_by_butler INTEGER NOT NULL CHECK (delegated_by_butler IN (1)),
  delegated_at TEXT NOT NULL,
  UNIQUE (tenant_id, user_id, employee_id, employee_definition_version)
);
CREATE INDEX IF NOT EXISTS idx_owner_butler_delegations_principal
  ON boss_agent_owner_butler_delegations(tenant_id, user_id, status);

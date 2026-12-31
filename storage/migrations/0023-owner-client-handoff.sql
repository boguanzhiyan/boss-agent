-- One-time, non-secret Owner UI handoff state. Additive only: no existing
-- login, Session, approval or audit rows are rewritten or removed.
CREATE TABLE IF NOT EXISTS boss_agent_owner_client_handoffs (
  nonce_hash TEXT PRIMARY KEY,
  login_session_id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  employee_session_id TEXT NOT NULL,
  harness_session_id TEXT NOT NULL,
  runtime_generation TEXT NOT NULL,
  target_panel TEXT NOT NULL CHECK (target_panel IN ('butler','employees','systems','approvals')),
  expires_at TEXT NOT NULL,
  used_at TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_owner_client_handoffs_login
  ON boss_agent_owner_client_handoffs(login_session_id, expires_at);
CREATE INDEX IF NOT EXISTS idx_owner_client_handoffs_principal
  ON boss_agent_owner_client_handoffs(tenant_id, user_id, expires_at);

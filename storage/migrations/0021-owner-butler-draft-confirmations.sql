CREATE TABLE IF NOT EXISTS boss_agent_owner_butler_draft_confirmations (
  draft_id TEXT PRIMARY KEY REFERENCES boss_agent_owner_butler_drafts(draft_id),
  confirmation_id TEXT NOT NULL UNIQUE REFERENCES boss_agent_owner_confirmations(confirmation_id),
  nonce_hash TEXT NOT NULL,
  actor_session_id TEXT NOT NULL,
  created_at TEXT NOT NULL
);

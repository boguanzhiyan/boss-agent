-- 0053：Owner 确认卡保存脱敏展示数据。
-- boss_agent_owner_confirmations 原来只存 parameter_hash，页面无法展示 Boss Agent
-- 生成的 data.scope.publish / data.scope.revoke 卡片细节。本列只保存服务端
-- 白名单投影后的业务字段，不存 nonce、session、token 或原始 params。
-- boss-agent:rebuild-table

CREATE TABLE boss_agent_owner_confirmations_new (
  confirmation_id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('connection.enable','employee.publish','employee.connection.bind','ontology.publish','connection.rate-thresholds','skill.import','data.scope.publish','data.scope.revoke')),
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
  display_json TEXT CHECK (display_json IS NULL OR (json_valid(display_json) AND json_type(display_json) = 'object')),
  CHECK (
    (status = 'pending' AND approved_at IS NULL AND used_at IS NULL)
    OR (status = 'approved' AND approved_at IS NOT NULL AND used_at IS NULL)
    OR (status = 'used' AND approved_at IS NOT NULL AND used_at IS NOT NULL)
    OR (status = 'revoked' AND used_at IS NULL)
  )
);

INSERT INTO boss_agent_owner_confirmations_new (
  confirmation_id,tenant_id,user_id,action,resource_id,resource_version,
  parameter_hash,nonce_hash,actor_session_id,expires_at,status,created_at,approved_at,used_at
)
SELECT
  confirmation_id,tenant_id,user_id,action,resource_id,resource_version,
  parameter_hash,nonce_hash,actor_session_id,expires_at,status,created_at,approved_at,used_at
FROM boss_agent_owner_confirmations;

DROP TABLE boss_agent_owner_confirmations;
ALTER TABLE boss_agent_owner_confirmations_new RENAME TO boss_agent_owner_confirmations;
CREATE INDEX IF NOT EXISTS idx_owner_confirmations_principal
  ON boss_agent_owner_confirmations(tenant_id, user_id, status, expires_at);

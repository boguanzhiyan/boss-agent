-- 0049：boss_agent_owner_confirmations.action 白名单补 skill.import。
-- boss-agent:rebuild-table
--
-- 多来源技能导入按 R3 操作走 confirmation/request → approve → skill/import。
-- 0046 的 action CHECK 只允许既有五类动作，直接发卡会被数据库约束拒绝。
-- SQLite 无法 ALTER CHECK，按官方表重建流程重写（重建在事务内，FK 已由 runner
-- 关闭）；现存确认行（含 boss_agent_owner_butler_drafts 外键引用）原样保留。
-- 索引沿用 0015 命名：先 DROP 旧表再在最终名上重建索引。

CREATE TABLE boss_agent_owner_confirmations_new (
  confirmation_id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('connection.enable','employee.publish','employee.connection.bind','ontology.publish','connection.rate-thresholds','skill.import')),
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

INSERT INTO boss_agent_owner_confirmations_new SELECT * FROM boss_agent_owner_confirmations;
DROP TABLE boss_agent_owner_confirmations;
ALTER TABLE boss_agent_owner_confirmations_new RENAME TO boss_agent_owner_confirmations;
CREATE INDEX IF NOT EXISTS idx_owner_confirmations_principal
  ON boss_agent_owner_confirmations(tenant_id, user_id, status, expires_at);

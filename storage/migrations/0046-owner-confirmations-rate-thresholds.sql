-- 0046：boss_agent_owner_confirmations.action 白名单补 connection.rate-thresholds。
-- boss-agent:rebuild-table
--
-- EIP P1：连接级本体关系判定门槛（目前只有 ontologyRateThresholds.minSampleRows
-- 1..20 可调）由 Owner 在「管理连接 · 语义本体」面板调整，走与其它 Owner 操作
-- 相同的治理链：confirmation/request → approve → connection/rate-thresholds。
-- 0032 的 action CHECK 只允许到 ontology.publish，发卡即被 CHECK 拦截。
-- SQLite 无法 ALTER CHECK，按官方表重建流程重写（重建在事务内，FK 已由 runner
-- 关闭）；现存确认行（含 boss_agent_owner_butler_drafts 外键引用）原样保留。
-- 索引沿用 0015 命名：先 DROP 旧表再在最终名上重建索引。

CREATE TABLE boss_agent_owner_confirmations_new (
  confirmation_id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('connection.enable','employee.publish','employee.connection.bind','ontology.publish','connection.rate-thresholds')),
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
-- 0027：boss_agent_owner_connections 支持 mysql 接入类型（EIP P2/P5 契约扩展）。
-- boss-agent:rebuild-table
--
-- 0015 对 type 用了 CHECK (type IN ('http','sqlite'))，SQLite 无法 ALTER 约束，
-- 按官方表重建流程重写 boss_agent_owner_connections（事务外关 FK → 重建 →
-- foreign_key_check → 提交 → 恢复 FK）。
-- 列、约束与 0015 完全等价，仅扩展 type += 'mysql'：
--   mysql 凭证必经 CredentialVault（创建时 secret 字段一次性写入），
--   探活/发现/受控查询由 connector-mysql 只读 adapter 承担。
-- 重建会重建索引；0015 未定义独立索引，无需补建。

CREATE TABLE boss_agent_owner_connections_new (
  tenant_id TEXT NOT NULL,
  connection_id TEXT NOT NULL,
  type TEXT NOT NULL CHECK (type IN ('http','sqlite','mysql')),
  config_json TEXT NOT NULL,
  credential_ref TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('draft','enabled','disabled')),
  version INTEGER NOT NULL CHECK (version > 0),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, connection_id),
  UNIQUE (tenant_id, credential_ref)
);

INSERT INTO boss_agent_owner_connections_new
  (tenant_id,connection_id,type,config_json,credential_ref,status,version,created_at,updated_at)
SELECT
  tenant_id,connection_id,type,config_json,credential_ref,status,version,created_at,updated_at
  FROM boss_agent_owner_connections;

DROP TABLE boss_agent_owner_connections;
ALTER TABLE boss_agent_owner_connections_new RENAME TO boss_agent_owner_connections;

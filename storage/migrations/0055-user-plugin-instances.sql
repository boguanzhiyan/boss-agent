-- 0055：Boss Agent 受控插件中心用户级插件实例真相源。
-- 一个用户安装的插件只由该用户看到和使用；代码包可共享，实例/状态按用户私有。
-- instance_id 使用服务端随机 id，禁止简单递增序号。

CREATE TABLE IF NOT EXISTS boss_agent_user_plugin_instances (
  tenant_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  instance_id TEXT NOT NULL,
  package_name TEXT NOT NULL,
  version TEXT NOT NULL,
  source TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
  config_ref TEXT,
  credential_ref TEXT,
  status TEXT NOT NULL CHECK (status IN ('installed','enabled','disabled','failed','uncertain','removed')),
  installed_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, user_id, instance_id)
);

CREATE INDEX IF NOT EXISTS idx_user_plugin_instances_owner
  ON boss_agent_user_plugin_instances(tenant_id, user_id, status, updated_at);

CREATE TABLE IF NOT EXISTS boss_agent_user_plugin_grants (
  tenant_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  instance_id TEXT NOT NULL,
  capability_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('read','write','destructive')),
  resource TEXT NOT NULL CHECK (resource IN ('business-row','knowledge','connection-catalog','task')),
  connection_ref TEXT,
  granted_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, user_id, instance_id, capability_id),
  FOREIGN KEY (tenant_id, user_id, instance_id)
    REFERENCES boss_agent_user_plugin_instances(tenant_id, user_id, instance_id)
    ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS boss_agent_plugin_install_requests (
  tenant_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  request_id TEXT NOT NULL,
  instance_id TEXT NOT NULL,
  profile_id TEXT NOT NULL,
  spec TEXT NOT NULL,
  registry TEXT,
  status TEXT NOT NULL CHECK (status IN ('installing','installed-disabled','failed','cancelled','uncertain')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, user_id, request_id)
);

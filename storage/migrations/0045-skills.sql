-- ADR-0009 §2.2：技能包安装与激活记录。
-- 包内容落在 $BOSS_AGENT_SKILL_STORE/<tenant>/<skillId>/<version>/，与 content_sha256
-- 绑定；两张表只存元数据，正文永不进库（避免大文本进审计/备份链路）。

CREATE TABLE IF NOT EXISTS boss_agent_skills (
  tenant_id      TEXT NOT NULL,
  skill_id       TEXT NOT NULL,
  version        TEXT NOT NULL,
  name           TEXT NOT NULL,
  publisher      TEXT NOT NULL,
  source         TEXT NOT NULL CHECK (source IN ('builtin','imported','market')),
  manifest_json  TEXT NOT NULL,
  content_sha256 TEXT NOT NULL,
  status         TEXT NOT NULL CHECK (status IN ('installed','revoked')),
  installed_by   TEXT NOT NULL,
  installed_at   TEXT NOT NULL,
  revoked_at     TEXT,
  PRIMARY KEY (tenant_id, skill_id, version)
);

-- 单名单激活：一个技能名在租户内只有一个生效版本，升级/回滚都是移动指针。
CREATE TABLE IF NOT EXISTS boss_agent_skill_activations (
  tenant_id  TEXT NOT NULL,
  name       TEXT NOT NULL,
  skill_id   TEXT NOT NULL,
  version    TEXT NOT NULL,
  enabled    INTEGER NOT NULL CHECK (enabled IN (0,1)),
  updated_by TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, name)
);

CREATE INDEX IF NOT EXISTS idx_boss_agent_skills_tenant_name
  ON boss_agent_skills(tenant_id, name, status);
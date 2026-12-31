-- 0050：Owner 行级范围配置表（阶段 B，独立配置模型）。
--
-- 能力 scope（retail-mysql:read）与行级范围值（PC/MA/AP/MP）分开存放：
-- 员工定义的 scopes 仍只表示能力；本表由 Owner 确认后写入，查询链路后续
-- 只从 active 配置读取范围值，模型传入的 scope 不得作为 SQL 参数。
-- 本迁移只建新表，不改写已有表、数据或已发布本体版本；旧库升级无感。
--
-- 值格式：字符串白名单 ^[A-Za-z0-9_-]{1,64}$（渠道码满足）；空数组视为未配置。
-- mode=all 表示不做行级过滤，需 Owner 单独授权，首期 demo 不使用。

CREATE TABLE IF NOT EXISTS boss_agent_owner_entity_data_scope (
  tenant_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  employee_id TEXT NOT NULL,
  connection_id TEXT NOT NULL,
  capability_scope TEXT NOT NULL,
  entity_name TEXT NOT NULL,
  scope_property TEXT NOT NULL,
  scope_values_json TEXT NOT NULL DEFAULT '[]'
    CHECK (json_valid(scope_values_json) AND json_type(scope_values_json) = 'array'),
  mode TEXT NOT NULL CHECK (mode IN ('explicit-values', 'all')),
  status TEXT NOT NULL CHECK (status IN ('draft', 'active')),
  source_ontology_version INTEGER NOT NULL CHECK (source_ontology_version > 0),
  published_by TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, user_id, employee_id, connection_id, capability_scope, entity_name),
  CHECK (
    (mode = 'explicit-values' AND json_array_length(scope_values_json) > 0)
    OR (mode = 'all' AND json_array_length(scope_values_json) = 0)
  )
);

-- SQLite 禁止 CHECK 内使用子查询，值白名单由 BEFORE 触发器逐元素校验：
-- 非字符串、空串、超 64 字符、含 A-Za-z0-9_- 以外字符一律拒绝（含 UPDATE）。
CREATE TRIGGER IF NOT EXISTS trg_owner_entity_data_scope_values_insert
BEFORE INSERT ON boss_agent_owner_entity_data_scope
WHEN EXISTS (
  SELECT 1 FROM json_each(NEW.scope_values_json)
  WHERE typeof(value) <> 'text'
     OR length(value) < 1
     OR length(value) > 64
     OR value NOT GLOB '[A-Za-z0-9_-]*'
     OR value GLOB '*[^A-Za-z0-9_-]*'
)
BEGIN
  SELECT RAISE(ABORT, 'scope-values-invalid');
END;

CREATE TRIGGER IF NOT EXISTS trg_owner_entity_data_scope_values_update
BEFORE UPDATE OF scope_values_json ON boss_agent_owner_entity_data_scope
WHEN EXISTS (
  SELECT 1 FROM json_each(NEW.scope_values_json)
  WHERE typeof(value) <> 'text'
     OR length(value) < 1
     OR length(value) > 64
     OR value NOT GLOB '[A-Za-z0-9_-]*'
     OR value GLOB '*[^A-Za-z0-9_-]*'
)
BEGIN
  SELECT RAISE(ABORT, 'scope-values-invalid');
END;

-- 按连接/能力/实体查 active 配置；租户与主体仍由主键前置列约束。
CREATE INDEX IF NOT EXISTS idx_owner_entity_data_scope_lookup
  ON boss_agent_owner_entity_data_scope(tenant_id, connection_id, capability_scope, entity_name, status);

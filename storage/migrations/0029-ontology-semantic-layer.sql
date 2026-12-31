-- 0025：EIP P3 Ontology & Semantic Layer 元数据（契约见 docs/integration/eip-architecture-design.md §4）
--
-- 设计要点：
-- - 元数据与物理存储解耦：本库只存语义模型与映射定义，不复制业务数据（Virtual
--   Knowledge Graph，§4.3）；EntityInstanceRef 是运行时锚点，存"源系统+主键"引用。
-- - 候选状态机（§4.2）：reviewStatus 只允许 candidate/validated/rejected/published
--   四态，CHECK 约束兜底；evidence/confidence 为一等公民字段；published 必须
--   由 Owner 确认（应用层走 confirmation 卡，本表不存确认协议状态）。
-- - 版本化：发布产生 boss_agent_ontology_versions 行（应用层冻结快照 JSON）；查询只允许
--   引用已发布版本；关系失效触发依赖检查由应用层实现（boss_agent_ontology_versions
--   保留 published_at/rollback 用列）。
-- - 租户打头：所有表首列 tenant，单表过滤（同 boss_agent_knowledge 模式）。
--
-- 表清单：
--   boss_agent_ontology_entity_types        实体类型（候选状态机）
--   boss_agent_ontology_properties          实体属性（sensitivity 字段策略来源）
--   boss_agent_ontology_relationship_types  关系类型（方向/基数）
--   boss_agent_ontology_entity_mappings     实体→物理源映射（同实体可映射多系统）
--   boss_agent_ontology_property_mappings   属性→物理字段映射
--   boss_agent_ontology_relationship_mappings 关系→JOIN 模板映射（P4 SQL 生成来源）
--   boss_agent_ontology_metrics             指标（公式/口径/版本）
--   boss_agent_ontology_business_rules      业务规则（首期声明式）
--   boss_agent_ontology_schema_snapshots    SchemaSnapshot 落库（P2 前置项）
--   boss_agent_ontology_versions            发布版本（应用层冻结快照）

CREATE TABLE IF NOT EXISTS boss_agent_ontology_entity_types (
  entity_type_id TEXT PRIMARY KEY,
  tenant         TEXT NOT NULL,
  name           TEXT NOT NULL,
  domain         TEXT,
  display_name   TEXT,
  description    TEXT,
  primary_key_properties TEXT NOT NULL DEFAULT '[]',  -- JSON 数组：属性名列表
  evidence       TEXT NOT NULL DEFAULT '[]',            -- JSON 数组：证据条目
  confidence     REAL CHECK (confidence IS NULL OR (confidence >= 0 AND confidence <= 1)),
  review_status  TEXT NOT NULL DEFAULT 'candidate'
                 CHECK (review_status IN ('candidate','validated','rejected','published')),
  created_by     TEXT NOT NULL,                         -- 'ai' | 'admin:<subject>'
  created_at     TEXT NOT NULL,
  updated_at     TEXT NOT NULL,
  UNIQUE (tenant, name)
);
CREATE INDEX IF NOT EXISTS idx_ontology_entity_types_tenant_status
  ON boss_agent_ontology_entity_types(tenant, review_status);

CREATE TABLE IF NOT EXISTS boss_agent_ontology_properties (
  property_id    TEXT PRIMARY KEY,
  tenant         TEXT NOT NULL,
  entity_type_id TEXT NOT NULL
                 REFERENCES boss_agent_ontology_entity_types(entity_type_id) ON DELETE CASCADE,
  name           TEXT NOT NULL,
  property_type  TEXT NOT NULL,                         -- string|number|boolean|datetime|enum|text
  required       INTEGER NOT NULL DEFAULT 0 CHECK (required IN (0,1)),
  unique_flag    INTEGER NOT NULL DEFAULT 0 CHECK (unique_flag IN (0,1)),
  sensitivity    TEXT NOT NULL DEFAULT 'internal'
                 CHECK (sensitivity IN ('public','internal','sensitive','restricted')),
  enum_values    TEXT,                                  -- JSON 数组，property_type='enum' 时必填（应用层）
  description    TEXT,
  review_status  TEXT NOT NULL DEFAULT 'candidate'
                 CHECK (review_status IN ('candidate','validated','rejected','published')),
  evidence       TEXT NOT NULL DEFAULT '[]',
  confidence     REAL CHECK (confidence IS NULL OR (confidence >= 0 AND confidence <= 1)),
  created_at     TEXT NOT NULL,
  updated_at     TEXT NOT NULL,
  UNIQUE (tenant, entity_type_id, name)
);
CREATE INDEX IF NOT EXISTS idx_ontology_properties_tenant_entity
  ON boss_agent_ontology_properties(tenant, entity_type_id);

CREATE TABLE IF NOT EXISTS boss_agent_ontology_relationship_types (
  relationship_type_id TEXT PRIMARY KEY,
  tenant         TEXT NOT NULL,
  name           TEXT NOT NULL,
  source_entity_type_id TEXT NOT NULL
                 REFERENCES boss_agent_ontology_entity_types(entity_type_id),
  target_entity_type_id TEXT NOT NULL
                 REFERENCES boss_agent_ontology_entity_types(entity_type_id),
  direction      TEXT NOT NULL CHECK (direction IN ('directed','bidirectional')),
  cardinality    TEXT NOT NULL CHECK (cardinality IN ('1:1','1:N','N:M')),
  semantic       TEXT,                                  -- 如 belongs_to / stored_in
  description    TEXT,
  review_status  TEXT NOT NULL DEFAULT 'candidate'
                 CHECK (review_status IN ('candidate','validated','rejected','published')),
  evidence       TEXT NOT NULL DEFAULT '[]',
  confidence     REAL CHECK (confidence IS NULL OR (confidence >= 0 AND confidence <= 1)),
  created_at     TEXT NOT NULL,
  updated_at     TEXT NOT NULL,
  UNIQUE (tenant, name)
);
CREATE INDEX IF NOT EXISTS idx_ontology_rel_types_tenant_status
  ON boss_agent_ontology_relationship_types(tenant, review_status);
CREATE INDEX IF NOT EXISTS idx_ontology_rel_types_source
  ON boss_agent_ontology_relationship_types(tenant, source_entity_type_id);
CREATE INDEX IF NOT EXISTS idx_ontology_rel_types_target
  ON boss_agent_ontology_relationship_types(tenant, target_entity_type_id);

CREATE TABLE IF NOT EXISTS boss_agent_ontology_entity_mappings (
  mapping_id     TEXT PRIMARY KEY,
  tenant         TEXT NOT NULL,
  entity_type_id TEXT NOT NULL
                 REFERENCES boss_agent_ontology_entity_types(entity_type_id),
  connection_id  TEXT NOT NULL,                         -- OwnerConnectionService 的连接实例
  connector_kind TEXT NOT NULL CHECK (connector_kind IN ('mysql','postgres','http','sqlite')),
  source_id      TEXT NOT NULL,                         -- 库名/命名空间（SchemaSnapshot.sourceId）
  table_name     TEXT NOT NULL,
  primary_key_strategy TEXT NOT NULL DEFAULT 'physical' -- physical|composite|business_key
                 CHECK (primary_key_strategy IN ('physical','composite','business_key')),
  primary_key_columns  TEXT NOT NULL DEFAULT '[]',      -- JSON 数组
  review_status  TEXT NOT NULL DEFAULT 'candidate'
                 CHECK (review_status IN ('candidate','validated','rejected','published')),
  evidence       TEXT NOT NULL DEFAULT '[]',
  created_at     TEXT NOT NULL,
  updated_at     TEXT NOT NULL,
  -- 同一实体可映射多个系统（不 UNIQUE entity_type_id）；
  -- 同一实体在同一连接同一表上不允许重复映射。
  UNIQUE (tenant, entity_type_id, connection_id, table_name)
);
CREATE INDEX IF NOT EXISTS idx_ontology_entity_mappings_tenant_conn
  ON boss_agent_ontology_entity_mappings(tenant, connection_id);

CREATE TABLE IF NOT EXISTS boss_agent_ontology_property_mappings (
  mapping_id     TEXT PRIMARY KEY,
  tenant         TEXT NOT NULL,
  entity_mapping_id TEXT NOT NULL
                 REFERENCES boss_agent_ontology_entity_mappings(mapping_id) ON DELETE CASCADE,
  property_id    TEXT NOT NULL
                 REFERENCES boss_agent_ontology_properties(property_id),
  column_name    TEXT NOT NULL,
  transform      TEXT,                                  -- 转换规则（首期仅枚举白名单，应用层）
  review_status  TEXT NOT NULL DEFAULT 'candidate'
                 CHECK (review_status IN ('candidate','validated','rejected','published')),
  evidence       TEXT NOT NULL DEFAULT '[]',
  created_at     TEXT NOT NULL,
  updated_at     TEXT NOT NULL,
  UNIQUE (tenant, entity_mapping_id, property_id)
);
CREATE INDEX IF NOT EXISTS idx_ontology_prop_mappings_tenant_mapping
  ON boss_agent_ontology_property_mappings(tenant, entity_mapping_id);

CREATE TABLE IF NOT EXISTS boss_agent_ontology_relationship_mappings (
  mapping_id     TEXT PRIMARY KEY,
  tenant         TEXT NOT NULL,
  relationship_type_id TEXT NOT NULL
                 REFERENCES boss_agent_ontology_relationship_types(relationship_type_id),
  source_entity_mapping_id TEXT NOT NULL
                 REFERENCES boss_agent_ontology_entity_mappings(mapping_id),
  target_entity_mapping_id TEXT NOT NULL
                 REFERENCES boss_agent_ontology_entity_mappings(mapping_id),
  join_template  TEXT NOT NULL,                         -- 固定 JOIN 模板（P4 SQL 生成唯一来源）
  join_keys      TEXT NOT NULL DEFAULT '[]',            -- JSON 数组：[{sourceColumn,targetColumn}]
  match_rate     REAL CHECK (match_rate IS NULL OR (match_rate >= 0 AND match_rate <= 1)),
  null_rate      REAL CHECK (null_rate IS NULL OR (null_rate >= 0 AND null_rate <= 1)),
  key_uniqueness REAL CHECK (key_uniqueness IS NULL OR (key_uniqueness >= 0 AND key_uniqueness <= 1)),
  review_status  TEXT NOT NULL DEFAULT 'candidate'
                 CHECK (review_status IN ('candidate','validated','rejected','published')),
  evidence       TEXT NOT NULL DEFAULT '[]',
  created_at     TEXT NOT NULL,
  updated_at     TEXT NOT NULL,
  UNIQUE (tenant, relationship_type_id, source_entity_mapping_id, target_entity_mapping_id)
);
CREATE INDEX IF NOT EXISTS idx_ontology_rel_mappings_tenant_status
  ON boss_agent_ontology_relationship_mappings(tenant, review_status);
CREATE INDEX IF NOT EXISTS idx_ontology_rel_mappings_rel_type
  ON boss_agent_ontology_relationship_mappings(tenant, relationship_type_id);

CREATE TABLE IF NOT EXISTS boss_agent_ontology_metrics (
  metric_id      TEXT PRIMARY KEY,
  tenant         TEXT NOT NULL,
  name           TEXT NOT NULL,
  display_name   TEXT,
  description    TEXT,
  base_entity_type_id TEXT NOT NULL
                 REFERENCES boss_agent_ontology_entity_types(entity_type_id),
  formula        TEXT NOT NULL,                         -- 受控公式（应用层白名单解析，非自由 SQL）
  filter_json    TEXT,                                  -- 固定过滤条件（JSON）
  time_scope     TEXT,                                  -- 时间口径说明
  currency       TEXT,
  org_scope      TEXT,                                  -- 组织范围说明
  review_status  TEXT NOT NULL DEFAULT 'candidate'
                 CHECK (review_status IN ('candidate','validated','rejected','published')),
  evidence       TEXT NOT NULL DEFAULT '[]',
  created_at     TEXT NOT NULL,
  updated_at     TEXT NOT NULL,
  UNIQUE (tenant, name)
);

CREATE TABLE IF NOT EXISTS boss_agent_ontology_business_rules (
  rule_id        TEXT PRIMARY KEY,
  tenant         TEXT NOT NULL,
  name           TEXT NOT NULL,
  rule_kind      TEXT NOT NULL CHECK (rule_kind IN ('filter','state_interpretation','constraint')),
  target_entity_type_id TEXT
                 REFERENCES boss_agent_ontology_entity_types(entity_type_id),
  rule_json      TEXT NOT NULL,                         -- 声明式定义（首期不做通用推理）
  description    TEXT,
  review_status  TEXT NOT NULL DEFAULT 'candidate'
                 CHECK (review_status IN ('candidate','validated','rejected','published')),
  created_at     TEXT NOT NULL,
  updated_at     TEXT NOT NULL,
  UNIQUE (tenant, name)
);

-- P2 前置项：SchemaSnapshot 落库（连接维度；快照 JSON 应用层冻结，diff 由应用层计算）。
CREATE TABLE IF NOT EXISTS boss_agent_ontology_schema_snapshots (
  snapshot_id    TEXT PRIMARY KEY,
  tenant         TEXT NOT NULL,
  connection_id  TEXT NOT NULL,
  connector_kind TEXT NOT NULL CHECK (connector_kind IN ('mysql','postgres','http','sqlite')),
  source_id      TEXT NOT NULL,
  snapshot_json  TEXT NOT NULL,                         -- SchemaSnapshot 全量冻结
  table_count    INTEGER NOT NULL CHECK (table_count >= 0),
  captured_at    TEXT NOT NULL,
  created_at     TEXT NOT NULL,
  UNIQUE (tenant, connection_id, captured_at)
);
CREATE INDEX IF NOT EXISTS idx_ontology_snapshots_tenant_conn
  ON boss_agent_ontology_schema_snapshots(tenant, connection_id, captured_at);

-- 发布版本：查询只允许引用 published 行（应用层强制）；deps_json 记录依赖的
-- 实体/关系清单（依赖检查、回滚影响面）。差异比较（diff_json）在发布时冻结。
CREATE TABLE IF NOT EXISTS boss_agent_ontology_versions (
  version_id     TEXT PRIMARY KEY,
  tenant         TEXT NOT NULL,
  version        INTEGER NOT NULL CHECK (version >= 1),
  entity_type_ids     TEXT NOT NULL DEFAULT '[]',       -- JSON 数组：纳入版本的对象 id
  relationship_type_ids TEXT NOT NULL DEFAULT '[]',
  metric_ids     TEXT NOT NULL DEFAULT '[]',
  snapshot_json  TEXT NOT NULL,                         -- 发布时全量语义快照（回滚依据）
  diff_json      TEXT,                                  -- 与上一版本的差异（首次发布 NULL）
  deps_json      TEXT NOT NULL DEFAULT '[]',            -- 依赖清单（Capability 依赖检查用）
  published_by   TEXT NOT NULL,
  published_at   TEXT NOT NULL,
  revoked_at     TEXT,                                  -- 回滚/废止时间（非空 = 不再可引用）
  UNIQUE (tenant, version)
);
CREATE INDEX IF NOT EXISTS idx_ontology_versions_tenant
  ON boss_agent_ontology_versions(tenant, version);

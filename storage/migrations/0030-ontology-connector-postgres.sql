-- 0030：boss_agent_ontology_entity_mappings / boss_agent_ontology_schema_snapshots 的 connector_kind 白名单补 postgres。
-- boss-agent:rebuild-table
--
-- 0029 对两张表的 connector_kind 用了 CHECK (connector_kind IN ('mysql','http','sqlite'))，
-- SQLite 无法 ALTER 约束，按官方表重建流程重写两张表（事务外关 FK → 重建 →
-- PRAGMA foreign_key_check → 提交 → 恢复 FK）。
-- 列、约束、索引与 0029 完全等价，仅扩展 connector_kind += 'postgres'
-- （与 0028 的 boss_agent_owner_connections.type、boss-agent-ontology model.ts 的代码层白名单对齐）。
-- 首期两张表均未落过行（postgres discover_schema 此前被 CHECK 拦截），无数据迁移。

CREATE TABLE boss_agent_ontology_entity_mappings_new (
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
CREATE INDEX idx_ontology_entity_mappings_tenant_conn_new
  ON boss_agent_ontology_entity_mappings_new(tenant, connection_id);

INSERT INTO boss_agent_ontology_entity_mappings_new
  (mapping_id,tenant,entity_type_id,connection_id,connector_kind,source_id,table_name,primary_key_strategy,primary_key_columns,review_status,evidence,created_at,updated_at)
SELECT
  mapping_id,tenant,entity_type_id,connection_id,connector_kind,source_id,table_name,primary_key_strategy,primary_key_columns,review_status,evidence,created_at,updated_at
  FROM boss_agent_ontology_entity_mappings;

DROP TABLE boss_agent_ontology_entity_mappings;
ALTER TABLE boss_agent_ontology_entity_mappings_new RENAME TO boss_agent_ontology_entity_mappings;
DROP INDEX idx_ontology_entity_mappings_tenant_conn_new;
CREATE INDEX idx_ontology_entity_mappings_tenant_conn
  ON boss_agent_ontology_entity_mappings(tenant, connection_id);

CREATE TABLE boss_agent_ontology_schema_snapshots_new (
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
CREATE INDEX idx_ontology_snapshots_tenant_conn_new
  ON boss_agent_ontology_schema_snapshots_new(tenant, connection_id, captured_at);

INSERT INTO boss_agent_ontology_schema_snapshots_new
  (snapshot_id,tenant,connection_id,connector_kind,source_id,snapshot_json,table_count,captured_at,created_at)
SELECT
  snapshot_id,tenant,connection_id,connector_kind,source_id,snapshot_json,table_count,captured_at,created_at
  FROM boss_agent_ontology_schema_snapshots;

DROP TABLE boss_agent_ontology_schema_snapshots;
ALTER TABLE boss_agent_ontology_schema_snapshots_new RENAME TO boss_agent_ontology_schema_snapshots;
DROP INDEX idx_ontology_snapshots_tenant_conn_new;
CREATE INDEX idx_ontology_snapshots_tenant_conn
  ON boss_agent_ontology_schema_snapshots(tenant, connection_id, captured_at);

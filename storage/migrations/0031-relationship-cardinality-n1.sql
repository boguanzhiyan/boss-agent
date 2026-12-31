-- 0031：boss_agent_ontology_relationship_types.cardinality 白名单补 N:1。
-- boss-agent:rebuild-table
--
-- AI 映射草案（EIP P5 propose-mapping）天然产出 N:1（多源行指向单目标行，如
-- MaterialBatch_REFERS_QualityInspection）。0029 的 cardinality CHECK 只允许
-- '1:1','1:N','N:M'，草案物化（integration/publish-ontology Owner 发布链）会
-- 被 CHECK 拦截。SQLite 无法 ALTER CHECK，按官方表重建流程重写（表当时 0 行，
-- 无数据迁移）；与 boss-agent-ontology model.ts 的 Cardinality 联合类型对齐。
-- 索引沿用 0029 命名：新建期挂在 _new 表上会与旧表同名索引冲突，故先 DROP
-- 旧表再在最终名上重建索引（重建在事务内，FK 已由 runner 关闭）。

CREATE TABLE boss_agent_ontology_relationship_types_new (
  relationship_type_id TEXT PRIMARY KEY,
  tenant         TEXT NOT NULL,
  name           TEXT NOT NULL,
  source_entity_type_id TEXT NOT NULL
                 REFERENCES boss_agent_ontology_entity_types(entity_type_id),
  target_entity_type_id TEXT NOT NULL
                 REFERENCES boss_agent_ontology_entity_types(entity_type_id),
  direction      TEXT NOT NULL CHECK (direction IN ('directed','bidirectional')),
  cardinality    TEXT NOT NULL CHECK (cardinality IN ('1:1','1:N','N:1','N:M')),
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

INSERT INTO boss_agent_ontology_relationship_types_new SELECT * FROM boss_agent_ontology_relationship_types;
DROP TABLE boss_agent_ontology_relationship_types;
ALTER TABLE boss_agent_ontology_relationship_types_new RENAME TO boss_agent_ontology_relationship_types;
CREATE INDEX IF NOT EXISTS idx_ontology_rel_types_tenant_status
  ON boss_agent_ontology_relationship_types(tenant, review_status);
CREATE INDEX IF NOT EXISTS idx_ontology_rel_types_source
  ON boss_agent_ontology_relationship_types(tenant, source_entity_type_id);
CREATE INDEX IF NOT EXISTS idx_ontology_rel_types_target
  ON boss_agent_ontology_relationship_types(tenant, target_entity_type_id);

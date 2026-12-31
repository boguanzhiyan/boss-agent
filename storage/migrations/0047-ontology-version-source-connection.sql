-- 0047：发布版本记录来源连接，删除连接时才能把它发出的版本一并废止。
--
-- boss_agent_ontology_versions 原先是租户级版本序列，没有连接归属；删除连接只能靠
-- entity_mappings.published 判断「已发布」并拒绝删除，主用户重接同名数据源会
-- 一直撞 UNIQUE(tenant,name)。这里给版本加 source_connection_id：
-- - 新版本由 publishVersion 显式写入（一条版本只归属一条连接）；
-- - 历史版本从版本冻结的实体集合反查 entity_mappings.connection_id，取映射数
--   最多的那条连接；实体映射已删掉的版本保留 NULL，仍走原来的拒绝逻辑。
-- SQLite 的 ALTER TABLE ADD COLUMN 足够，不需要重建表。

ALTER TABLE boss_agent_ontology_versions ADD COLUMN source_connection_id TEXT;

UPDATE boss_agent_ontology_versions
SET source_connection_id = (
  SELECT em.connection_id
    FROM boss_agent_ontology_entity_mappings em
   WHERE em.tenant = boss_agent_ontology_versions.tenant
     AND em.entity_type_id IN (
       SELECT value FROM json_each(boss_agent_ontology_versions.entity_type_ids)
     )
   GROUP BY em.connection_id
   ORDER BY COUNT(DISTINCT em.entity_type_id) DESC, em.connection_id ASC
   LIMIT 1
)
WHERE source_connection_id IS NULL;

CREATE INDEX IF NOT EXISTS idx_ontology_versions_tenant_source
  ON boss_agent_ontology_versions(tenant, source_connection_id);

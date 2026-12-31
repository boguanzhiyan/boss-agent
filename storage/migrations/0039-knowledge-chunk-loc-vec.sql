-- 0039：K2 chunk 定位元数据与向量列（v0.2 §四 Migration 0039）。
--
-- section_path：标题层级路径（chunker 结构感知产物的定位锚，引用可定位到节）。
-- page：PDF 页码（ParserProvider 产出；文本类为 NULL）。
-- embedding：float32 紧凑向量（BLOB），与 FTS5 同库同事务——删除/替换沿用
-- 现有单事务成对模式直接覆盖向量列，天然解决"删除后残留索引"。

ALTER TABLE boss_agent_knowledge_chunks ADD COLUMN section_path TEXT;
ALTER TABLE boss_agent_knowledge_chunks ADD COLUMN page INTEGER;
ALTER TABLE boss_agent_knowledge_chunks ADD COLUMN embedding BLOB;

-- 0041：K2 W3 向量检索元数据（v0.2 §五/§六）。
--
-- 文档行记录 embedding_model + embedding_dim（v0.2 §五裁决：维度/模型变更
-- = 全量重建索引，重建任务按这两列判定）。NULL = 该版本尚未向量化
-- （W3 之前的存量行，或禁用 embedding 的装配）。
--
-- chunks.embedding BLOB（float32 紧凑向量）已在 0039 加列，本迁移不动 chunks。
-- 向量与 chunks/FTS 同库同事务：删除/替换沿用现有单事务成对模式直接覆盖向量列。

ALTER TABLE boss_agent_knowledge_documents ADD COLUMN embedding_model TEXT;
ALTER TABLE boss_agent_knowledge_documents ADD COLUMN embedding_dim INTEGER;

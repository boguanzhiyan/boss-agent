-- 0009：K1 企业知识库（契约见 docs/specs/knowledge-base/k1-kickoff-review.md §一）
--
-- 三张对象：
--   boss_agent_knowledge_documents  文档主表（租户打头；UNIQUE(tenant,title) 并发导入兜底 P1-2）
--   boss_agent_knowledge_chunks     分块表（确定性 chunk_id 幂等；级联删除；tenant 冗余列单表过滤）
--   boss_agent_knowledge_fts        contentless FTS5 虚表（应用层显式同步，P1-1：
--                            外键级联不同步虚表——增删改替换全部在应用层
--                            BEGIN IMMEDIATE 事务内按 chunks.rowid 成对操作，
--                            顺序：替换/删除先删索引后删行，回滚由事务保证两表一致）
--
-- K1 边界：version 预留（K2 版本治理）；无 ACL 列（K2 迁移加列）；
-- status 只有三态（parsing/indexed/failed），解析失败不产生行（应用层契约 P1-3）。

CREATE TABLE IF NOT EXISTS boss_agent_knowledge_documents (
  document_id    TEXT PRIMARY KEY,
  tenant         TEXT NOT NULL,
  title          TEXT NOT NULL,
  source         TEXT,
  version        INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  status         TEXT NOT NULL CHECK (status IN ('parsing','indexed','failed')),
  failure_code   TEXT,
  content_text   TEXT NOT NULL,
  content_sha256 TEXT NOT NULL,
  byte_size      INTEGER NOT NULL CHECK (byte_size >= 0),
  created_by     TEXT NOT NULL,
  created_at     TEXT NOT NULL,
  updated_at     TEXT NOT NULL
);

-- P1-2：同租户同标题唯一（BINARY 精确比较，应用层先做 NFC 规范化，两侧口径一致）
CREATE UNIQUE INDEX IF NOT EXISTS uq_knowledge_documents_tenant_title
  ON boss_agent_knowledge_documents(tenant, title);
CREATE INDEX IF NOT EXISTS idx_knowledge_documents_tenant_status
  ON boss_agent_knowledge_documents(tenant, status);

CREATE TABLE IF NOT EXISTS boss_agent_knowledge_chunks (
  chunk_id        TEXT PRIMARY KEY,
  document_id     TEXT NOT NULL
                    REFERENCES boss_agent_knowledge_documents(document_id) ON DELETE CASCADE,
  tenant          TEXT NOT NULL,
  seq             INTEGER NOT NULL CHECK (seq >= 0),
  content         TEXT NOT NULL,
  indexed_content TEXT NOT NULL,
  UNIQUE (document_id, seq)
);
CREATE INDEX IF NOT EXISTS idx_knowledge_chunks_tenant
  ON boss_agent_knowledge_chunks(tenant, document_id);

-- contentless FTS5：只存索引不存原文；rowid = chunks.rowid（应用层维护）。
-- FTS5 可用性由 BossAgentStorage 装配期 PRAGMA 检测 fail-loud（批复：不静默降级）。
CREATE VIRTUAL TABLE IF NOT EXISTS boss_agent_knowledge_fts USING fts5(indexed_content);

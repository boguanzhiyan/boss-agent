-- 0037：K2 知识空间与 ACL（docs/plans/enterprise-knowledge-system-design-v0.2.md §四）。
-- boss-agent:rebuild-table
--
-- 三件事：
--   1. 新建 boss_agent_knowledge_spaces / boss_agent_knowledge_space_members 两表（v0.2 裁决：
--      P1 只有 reader/writer 两角色；成员管理 gate 在工具级 knowledge:space:admin，
--      空间角色不参与授权判定）。
--   2. boss_agent_knowledge_documents 加 space_id 列（可空；NULL = 租户内公共知识，
--      显式语义而非权限漏洞——检索谓词为 space_id IS NULL OR 成员资格）。
--   3. status 三态扩为四态（+queued）：SQLite 无法 ALTER CHECK，按官方表重建流程
--      重写 documents 表。旧值兼容映射：parsing/indexed/failed 原样保留（0009 头注释
--      的 P1-3 契约"解析失败不产生行"意味着存量行不可能处于 queued 等价态）。
--
-- 重建在事务内，FK 已由 runner 关闭（PRAGMA foreign_keys=OFF）；
-- boss_agent_knowledge_chunks 以 ON DELETE CASCADE 引用 documents，重建期间子表行
-- 原样保留（不做数据迁移，chunk 列由 0039 增量加列）。
-- 索引沿用 0032 先例：先 DROP 旧表再在最终名上重建索引，避免 _new 期同名冲突。

CREATE TABLE boss_agent_knowledge_documents_new (
  document_id    TEXT PRIMARY KEY,
  tenant         TEXT NOT NULL,
  title          TEXT NOT NULL,
  source         TEXT,
  version        INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  status         TEXT NOT NULL CHECK (status IN ('queued','parsing','indexed','failed')),
  failure_code   TEXT,
  content_text   TEXT NOT NULL,
  content_sha256 TEXT NOT NULL,
  byte_size      INTEGER NOT NULL CHECK (byte_size >= 0),
  space_id       TEXT REFERENCES boss_agent_knowledge_spaces(space_id) ON DELETE SET NULL,
  created_by     TEXT NOT NULL,
  created_at     TEXT NOT NULL,
  updated_at     TEXT NOT NULL
);

INSERT INTO boss_agent_knowledge_documents_new
  (document_id, tenant, title, source, version, status, failure_code,
   content_text, content_sha256, byte_size, space_id, created_by, created_at, updated_at)
SELECT document_id, tenant, title, source, version, status, failure_code,
       content_text, content_sha256, byte_size, NULL, created_by, created_at, updated_at
  FROM boss_agent_knowledge_documents;

DROP TABLE boss_agent_knowledge_documents;
ALTER TABLE boss_agent_knowledge_documents_new RENAME TO boss_agent_knowledge_documents;

CREATE UNIQUE INDEX IF NOT EXISTS uq_knowledge_documents_tenant_title
  ON boss_agent_knowledge_documents(tenant, title);
CREATE INDEX IF NOT EXISTS idx_knowledge_documents_tenant_status
  ON boss_agent_knowledge_documents(tenant, status);
CREATE INDEX IF NOT EXISTS idx_knowledge_documents_tenant_space
  ON boss_agent_knowledge_documents(tenant, space_id);

CREATE TABLE IF NOT EXISTS boss_agent_knowledge_spaces (
  space_id      TEXT PRIMARY KEY,
  tenant        TEXT NOT NULL,
  name          TEXT NOT NULL,
  description   TEXT,
  owner_subject TEXT NOT NULL,
  created_at    TEXT NOT NULL,
  UNIQUE(tenant, name)
);

CREATE TABLE IF NOT EXISTS boss_agent_knowledge_space_members (
  space_id TEXT NOT NULL REFERENCES boss_agent_knowledge_spaces(space_id) ON DELETE CASCADE,
  subject  TEXT NOT NULL,
  role     TEXT NOT NULL CHECK (role IN ('reader','writer')),
  PRIMARY KEY (space_id, subject)
);

-- 0042：W4 阶段 0（L1 组合方案·存量侧）——boss_agent_knowledge_jobs.file_id 放宽为可空。
-- boss-agent:rebuild-table
--
-- 原因：chunk_reembed job（历史 sync 文档按现有 chunks 重嵌向量）没有原始文件
-- 可引用。原 0038 约束 file_id NOT NULL REFERENCES boss_agent_knowledge_files 不容纳
-- 该形态；空串占位会破坏 FK（boss_agent_knowledge_files 无 '' 行，实测 FOREIGN KEY
-- constraint failed）。语义正确的表达是 file_id IS NULL = reembed job。
--
-- 重建操作（SQLite 官方 altertable 流程，BossAgentStorage runMigrations 的
-- rebuild:true 通道：关 FK → 建新表 → 拷贝 → DROP 旧表 → 改名 → FK 检查）。
-- 索引一并重建；行数据按原列拷贝，NULL/引用约束语义不变。
--
-- Worker 判定（files-service.processReembedJob）：file_id IS NULL → reembed；
-- file_id 非空 → 既有 source_reparse。与文档行 file_id 的 NULL 语义
-- （历史 sync 文档）同形——job 无文件 = 从既有 chunks 重嵌。

CREATE TABLE boss_agent_knowledge_jobs_new (
  job_id           TEXT PRIMARY KEY,
  tenant           TEXT NOT NULL,
  document_id      TEXT NOT NULL REFERENCES boss_agent_knowledge_documents(document_id) ON DELETE CASCADE,
  file_id          TEXT REFERENCES boss_agent_knowledge_files(file_id),
  status           TEXT NOT NULL CHECK (status IN ('queued','parsing','succeeded','failed')),
  attempt          INTEGER NOT NULL DEFAULT 1 CHECK (attempt >= 1),
  failure_code     TEXT,
  lease_owner      TEXT,
  lease_expires_at TEXT,
  started_at       TEXT,
  finished_at      TEXT,
  duration_ms      INTEGER,
  step_timings     TEXT,
  created_at       TEXT NOT NULL,
  updated_at       TEXT NOT NULL
);

INSERT INTO boss_agent_knowledge_jobs_new
  SELECT job_id, tenant, document_id, file_id, status, attempt, failure_code,
         lease_owner, lease_expires_at, started_at, finished_at, duration_ms,
         step_timings, created_at, updated_at
  FROM boss_agent_knowledge_jobs;

DROP TABLE boss_agent_knowledge_jobs;
ALTER TABLE boss_agent_knowledge_jobs_new RENAME TO boss_agent_knowledge_jobs;

CREATE INDEX IF NOT EXISTS idx_knowledge_jobs_status
  ON boss_agent_knowledge_jobs(status, lease_expires_at);
CREATE INDEX IF NOT EXISTS idx_knowledge_jobs_document
  ON boss_agent_knowledge_jobs(document_id, created_at);

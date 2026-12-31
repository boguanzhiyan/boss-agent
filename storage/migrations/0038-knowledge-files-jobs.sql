-- 0038：K2 原始文件存储与处理任务表（v0.2 §四 Migration 0038）。
--
-- boss_agent_knowledge_files：原始文件 BLOB 层（SQLite blob 起步；16MB 是存储演进
-- 触发线，20MB 上传校验值是产品决策，见 v0.2 §四"上传限制"）。
-- sha256 去重：UNIQUE(tenant, sha256)——同租户同内容文件复用一行。
--
-- boss_agent_knowledge_jobs：异步处理任务表。借鉴 workflow lease 模式但单类型无补偿，
-- 不泛化进 workflow 引擎（v0.2 裁决）。job status 与文档行 status 是两个
-- 状态机：job 表达"单次处理任务"，文档 status 表达"最新索引态"。
-- 重试 = 新 job（旧失败行保留供展示）；租约过期回置 queued（幂等纯计算重跑）。

CREATE TABLE IF NOT EXISTS boss_agent_knowledge_files (
  file_id   TEXT PRIMARY KEY,
  tenant    TEXT NOT NULL,
  sha256    TEXT NOT NULL,
  mime      TEXT NOT NULL,
  byte_size INTEGER NOT NULL CHECK (byte_size >= 0),
  content   BLOB NOT NULL,
  created_at TEXT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_knowledge_files_tenant_sha256
  ON boss_agent_knowledge_files(tenant, sha256);

CREATE TABLE IF NOT EXISTS boss_agent_knowledge_jobs (
  job_id           TEXT PRIMARY KEY,
  tenant           TEXT NOT NULL,
  document_id      TEXT NOT NULL REFERENCES boss_agent_knowledge_documents(document_id) ON DELETE CASCADE,
  file_id          TEXT NOT NULL REFERENCES boss_agent_knowledge_files(file_id),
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

CREATE INDEX IF NOT EXISTS idx_knowledge_jobs_status
  ON boss_agent_knowledge_jobs(status, lease_expires_at);
CREATE INDEX IF NOT EXISTS idx_knowledge_jobs_document
  ON boss_agent_knowledge_jobs(document_id, created_at);

ALTER TABLE boss_agent_knowledge_documents ADD COLUMN file_id TEXT REFERENCES boss_agent_knowledge_files(file_id);
ALTER TABLE boss_agent_knowledge_documents ADD COLUMN parser_version TEXT;

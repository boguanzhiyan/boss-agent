-- 连接卡片的 AI 业务说明。独立成表，避免重建 boss_agent_owner_connections 而影响
-- 专家绑定和确认卡引用的 version。只保存结构摘要生成的文字与状态，不保存
-- 数据行、凭据或完整数据库结构。
CREATE TABLE IF NOT EXISTS boss_agent_owner_connection_summaries (
  tenant_id      TEXT NOT NULL,
  connection_id  TEXT NOT NULL,
  status         TEXT NOT NULL CHECK (status IN ('pending','ready','failed')),
  summary_text   TEXT,
  model          TEXT,
  table_count    INTEGER CHECK (table_count IS NULL OR table_count >= 0),
  error_code     TEXT,
  generated_at   TEXT,
  created_at     TEXT NOT NULL,
  updated_at     TEXT NOT NULL,
  PRIMARY KEY (tenant_id, connection_id)
);

CREATE INDEX IF NOT EXISTS idx_owner_connection_summaries_status
  ON boss_agent_owner_connection_summaries(status, updated_at);

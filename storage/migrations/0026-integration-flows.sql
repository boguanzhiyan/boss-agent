-- 0026：EIP P5 接入流程状态（契约 docs/integration/eip-development-plan.md P5）。
--
-- 流程状态持久化在后台（非对话记忆）：Boss Agent 中断后可恢复、重复提交由
-- 幂等键拦截。每个租户同一时刻至多一个活跃流程（UNIQUE 部分索引保证）；
-- 状态机由应用层收口：proposed → testing → mapped → published（终态）/ failed。
-- AI 生成内容与后台验证结果分离：ontology_draft_json（AI 候选）与
-- verification_json（后台 SchemaSnapshot/测试结果）分列，展示层不得混排。

CREATE TABLE IF NOT EXISTS boss_agent_integration_flows (
  flow_id        TEXT PRIMARY KEY,
  tenant_id      TEXT NOT NULL,
  connection_id  TEXT NOT NULL,
  status         TEXT NOT NULL CHECK (status IN ('proposed','testing','mapped','published','failed')),
  step           TEXT NOT NULL CHECK (step IN (
                   'connection-proposed', 'connection-tested', 'schema-discovered',
                   'mapping-proposed', 'ontology-published', 'capabilities-published')),
  -- AI 草案（Boss Agent 产出的候选映射，附证据与置信度；只读展示，不改治理状态）
  ontology_draft_json TEXT,
  -- 后台验证结果（testConnection 分类结果 / SchemaSnapshot 版本引用；与 AI 草案分离）
  verification_json   TEXT,
  -- 连接草稿/草稿审批锚点（复用 butler draft + confirmation 卡）
  connection_draft_id TEXT,
  ontology_draft_id   TEXT,
  -- 幂等：同一（tenant, connection）的重复提交被 runIdempotent 拦截在服务层，
  -- 此键用于中断恢复时定位最近一次未完成流程
  last_error     TEXT,
  created_by     TEXT NOT NULL,                     -- 'butler:<sessionId>' | 'admin:<subject>'
  created_at     TEXT NOT NULL,
  updated_at     TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_integration_flows_connection
  ON boss_agent_integration_flows(tenant_id, connection_id, updated_at);
CREATE UNIQUE INDEX IF NOT EXISTS uq_integration_flows_active
  ON boss_agent_integration_flows(tenant_id, connection_id)
  WHERE status NOT IN ('published', 'failed');

-- 0004：阶段 B WorkflowService 业务化持久化
-- 服务层意图（生命周期 phase）/ 工作流审计事件 / 审计缺口 / 单实例与全局恢复租约，四张新表。
-- 设计依据：docs/specs/workflow-business-landing/stage-A/
--   04-lifecycle-semantics.md（§1 phase/T1–T8、materializing 租约、§5 幂等键）
--   04b-audit-reconciliation-contract.md（审计事件与缺口）
--   05-worker-run-model.md（§3.1 worker/global-recovery 租约）
--   06-stage-b-contract.md（§4 迁移大纲）
-- 边界（阶段 A 签署结论）：
--   - materializing 租约只 fencing 服务层状态写（T3/T4），不约束失租检测前在途的引擎写；
--     重复步骤由 0003 的 UNIQUE(workflow_id, seq) 在 DB 层拦截，结构冲突 fail-closed 进 start_failed。
--   - 工作流审计自成链（本表），不复用 boss_agent_audit_events；后者 workflow_id/step_id 列继续留空。
-- 外键：全部 ON DELETE RESTRICT，不级联。

-- 1) 服务层工作流意图（create/start 分离的 phase 状态机）
CREATE TABLE IF NOT EXISTS boss_agent_workflow_intents (
  intent_id              TEXT PRIMARY KEY,
  def_name               TEXT NOT NULL,
  def_version            TEXT NOT NULL,
  tenant                 TEXT NOT NULL,
  subject                TEXT NOT NULL,          -- 业务主体（映射引擎实例 subject）
  created_by             TEXT NOT NULL,          -- 发起调用主体（幂等键归属）
  session_id             TEXT,
  arguments_hash         TEXT NOT NULL,
  idempotency_key        TEXT,                   -- 可空；NULL 不去重
  tool_bindings_json     TEXT,                   -- 工具绑定版本快照（03 版本可解释性）
  phase                  TEXT NOT NULL
                           CHECK (phase IN
                             ('created','materializing','started','start_failed',
                              'cancel_requested','cancelled')),
  engine_workflow_id     TEXT REFERENCES boss_agent_workflow_instances(workflow_id) ON DELETE RESTRICT,
  failure_code           TEXT,                   -- start_failed 失败码
  conflict_detail        TEXT,                   -- start_failed 结构冲突明细（定义值 vs 引擎值）
  materializing_owner    TEXT,                   -- 物化租约持有者
  materializing_token    TEXT,                   -- 物化 fencing 令牌
  materializing_until    INTEGER,                -- 物化租约到期 epoch ms
  created_audit_id       TEXT,                   -- WORKFLOW_CREATED 审计 event_key
  created_at             TEXT NOT NULL,
  started_at             TEXT
);
-- 幂等键：仅对非空键生效（SQLite 中 NULL 互不相等，天然允许无键多实例）
CREATE UNIQUE INDEX IF NOT EXISTS uq_intent_idem
  ON boss_agent_workflow_intents(tenant, created_by, idempotency_key)
  WHERE idempotency_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_intent_tenant        ON boss_agent_workflow_intents(tenant, intent_id);
CREATE INDEX IF NOT EXISTS idx_intent_engine        ON boss_agent_workflow_intents(engine_workflow_id);
CREATE INDEX IF NOT EXISTS idx_intent_phase_recover ON boss_agent_workflow_intents(phase, materializing_until);

-- 2) 工作流审计事件（append-only；event_key 为稳定业务关联键，支持确定性重建）
CREATE TABLE IF NOT EXISTS boss_agent_workflow_audit_events (
  event_key       TEXT PRIMARY KEY,               -- 稳定业务键，UNIQUE 兼幂等去重
  intent_id       TEXT,
  workflow_id     TEXT,
  step_id         TEXT,
  call_id         TEXT,
  tenant          TEXT NOT NULL,
  subject         TEXT NOT NULL,
  kind            TEXT NOT NULL,
  occurred_at     TEXT NOT NULL,                   -- 业务事实时间（引擎行时间戳），非写入时间
  reconstructed   INTEGER NOT NULL DEFAULT 0 CHECK (reconstructed IN (0,1)),
  deny_code       TEXT,
  message         TEXT,
  arguments_hash  TEXT
);
CREATE INDEX IF NOT EXISTS idx_wf_audit_intent ON boss_agent_workflow_audit_events(intent_id, occurred_at);
CREATE INDEX IF NOT EXISTS idx_wf_audit_wf     ON boss_agent_workflow_audit_events(workflow_id, step_id);
CREATE INDEX IF NOT EXISTS idx_wf_audit_call   ON boss_agent_workflow_audit_events(call_id);

CREATE TRIGGER IF NOT EXISTS boss_agent_workflow_audit_no_update
BEFORE UPDATE ON boss_agent_workflow_audit_events
BEGIN
  SELECT RAISE(ABORT, 'boss_agent_workflow_audit_events is append-only');
END;
CREATE TRIGGER IF NOT EXISTS boss_agent_workflow_audit_no_delete
BEFORE DELETE ON boss_agent_workflow_audit_events
BEGIN
  SELECT RAISE(ABORT, 'boss_agent_workflow_audit_events is append-only');
END;

-- 3) 审计缺口：只能报告与人工 acknowledge，不补造事件
CREATE TABLE IF NOT EXISTS boss_agent_workflow_audit_gaps (
  gap_id              TEXT PRIMARY KEY,
  intent_id           TEXT NOT NULL,
  expected_event_key  TEXT,
  scope               TEXT,
  reason              TEXT NOT NULL,
  detected_at         TEXT NOT NULL,
  status              TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','acknowledged')),
  acknowledged_by     TEXT,
  acknowledged_at     TEXT,
  acknowledge_reason  TEXT,
  UNIQUE (intent_id, expected_event_key, reason)
);
CREATE INDEX IF NOT EXISTS idx_wf_gap_status ON boss_agent_workflow_audit_gaps(status, detected_at);

-- 4) 单实例 Worker / 全局恢复租约（双 lock_key，互不阻塞）
CREATE TABLE IF NOT EXISTS boss_agent_workflow_worker_lease (
  lock_key      TEXT PRIMARY KEY,                 -- 'worker-loop' | 'global-recovery'
  owner         TEXT NOT NULL,
  token         TEXT NOT NULL,
  lease_until   INTEGER NOT NULL,
  acquired_at   TEXT NOT NULL
);

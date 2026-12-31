-- 0003：阶段五工作流编排持久化
-- 工作流实例 / 步骤 / 调用尝试 / 对账责任，四张新表；boss_agent_tasks 保持不变（单次工具调用语义）。
-- 设计依据：docs/specs/stage5-workflow-approval-knowledge/02-migration-0003-ddl-review.md（v6 已批准）
-- 边界：DB 保证同一 attempt 只有一次派发资格，不保证 HTTP 物理上只发送一次；外部副作用防重依赖幂等/fencing 契约。
-- 外键：BossAgentStorage 每连接 PRAGMA foreign_keys=ON；全部 ON DELETE RESTRICT，不级联。

-- 业务工作流实例
CREATE TABLE IF NOT EXISTS boss_agent_workflow_instances (
  workflow_id      TEXT PRIMARY KEY,
  workflow_def     TEXT NOT NULL,
  def_version      TEXT NOT NULL,
  subject          TEXT NOT NULL,
  tenant           TEXT NOT NULL,
  session_id       TEXT,
  -- 派生状态：每次步骤/取消变更在同事务内用 deriveWorkflowStatus 重算
  status           TEXT NOT NULL DEFAULT 'running'
                     CHECK (status IN
                       ('running','waiting','blocked','cancelling','cancelled','succeeded','failed')),
  cancel_requested INTEGER NOT NULL DEFAULT 0 CHECK (cancel_requested IN (0, 1)),
  lease_owner      TEXT,
  lease_until      INTEGER,
  created_at       TEXT NOT NULL,
  updated_at       TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_wf_tenant_subject ON boss_agent_workflow_instances(tenant, subject);
CREATE INDEX IF NOT EXISTS idx_wf_recover        ON boss_agent_workflow_instances(status, lease_until);

-- 工作流步骤
CREATE TABLE IF NOT EXISTS boss_agent_workflow_steps (
  step_id            TEXT PRIMARY KEY,
  workflow_id        TEXT NOT NULL
                       REFERENCES boss_agent_workflow_instances(workflow_id) ON DELETE RESTRICT,
  seq                INTEGER NOT NULL,
  step_type          TEXT NOT NULL
                       CHECK (step_type IN ('domain-tool','human-input','approval-gate','subflow')),
  depends_on         TEXT NOT NULL DEFAULT '[]',   -- 前置 step_id 的 JSON 数组（应用层校验存在/无自依赖/无环）
  tool_name          TEXT,
  arguments_snapshot TEXT,
  arguments_hash     TEXT NOT NULL,
  status             TEXT NOT NULL DEFAULT 'pending'
                       CHECK (status IN
                         ('pending','ready','running','waiting','completed',
                          'failed','cancelled','blocked_uncertain')),
  wait_reason        TEXT
                       CHECK (wait_reason IS NULL OR
                         wait_reason IN ('await_human_input','await_approval','await_external')),
  failure_policy     TEXT NOT NULL DEFAULT 'abort'
                       CHECK (failure_policy IN ('retry','abort','compensate')),
  lease_owner        TEXT,
  lease_until        INTEGER,
  lease_token        TEXT,                          -- 每次（重新）认领的随机唯一 fencing 令牌
  created_at         TEXT NOT NULL,
  updated_at         TEXT NOT NULL,
  UNIQUE (workflow_id, seq),
  UNIQUE (workflow_id, step_id)                     -- 供 attempts/对账复合外键引用
);
CREATE INDEX IF NOT EXISTS idx_step_wf ON boss_agent_workflow_steps(workflow_id);

-- 调用尝试：一次外呼一行；重试产生新 attempt（新 call_id），但 idempotency_key 跨重试稳定
CREATE TABLE IF NOT EXISTS boss_agent_workflow_attempts (
  attempt_id          TEXT PRIMARY KEY,
  workflow_id         TEXT NOT NULL,
  step_id             TEXT NOT NULL,
  call_id             TEXT NOT NULL,
  attempt_no          INTEGER NOT NULL,
  dispatch_state      TEXT NOT NULL DEFAULT 'not_dispatched'
                        CHECK (dispatch_state IN
                          ('not_dispatched','dispatched','confirmed_succeeded',
                           'confirmed_failed','uncertain')),
  idempotency_key     TEXT,                         -- 外部系统去重键；写操作必填，同逻辑操作重试复制
  dispatch_lease_token TEXT,                        -- 派发时步骤租约令牌快照（本地门禁比对）
  external_ref        TEXT,                         -- 回查到的外部单据号（结果）
  result_ref          TEXT,
  failure_code        TEXT,
  created_at          TEXT NOT NULL,
  updated_at          TEXT NOT NULL,
  UNIQUE (workflow_id, step_id, attempt_no),
  UNIQUE (call_id),
  FOREIGN KEY (workflow_id, step_id)
    REFERENCES boss_agent_workflow_steps(workflow_id, step_id) ON DELETE RESTRICT
);
CREATE INDEX IF NOT EXISTS idx_attempt_step    ON boss_agent_workflow_attempts(step_id);
CREATE INDEX IF NOT EXISTS idx_attempt_recover ON boss_agent_workflow_attempts(dispatch_state);

-- 对账责任：未知外部结果的持久化交接；resolved 必须有验证结论与证据
CREATE TABLE IF NOT EXISTS boss_agent_workflow_reconciliations (
  reconciliation_id TEXT PRIMARY KEY,
  workflow_id       TEXT NOT NULL,
  step_id           TEXT NOT NULL,
  attempt_call_id   TEXT NOT NULL,                 -- 逻辑关联（非外键），创建时应用层校验归属
  external_system   TEXT NOT NULL,
  external_ref      TEXT,
  status            TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','resolved')),
  resolution        TEXT CHECK (resolution IS NULL OR
                      resolution IN ('confirmed_succeeded','confirmed_failed','compensated')),
  evidence          TEXT,
  owner             TEXT NOT NULL,
  due_at            INTEGER NOT NULL,
  created_at        TEXT NOT NULL,
  resolved_at       TEXT,
  UNIQUE (workflow_id, step_id, attempt_call_id),
  FOREIGN KEY (workflow_id, step_id)
    REFERENCES boss_agent_workflow_steps(workflow_id, step_id) ON DELETE RESTRICT,
  CHECK (
    status IS NOT NULL
    AND (status <> 'resolved'
      OR (resolution IS NOT NULL
          AND resolution IN ('confirmed_succeeded','confirmed_failed','compensated')
          AND evidence IS NOT NULL
          AND length(trim(evidence)) > 0
          AND resolved_at IS NOT NULL))
  ),
  CHECK (status = 'resolved' OR (resolution IS NULL AND resolved_at IS NULL))
);
CREATE INDEX IF NOT EXISTS idx_recon_open ON boss_agent_workflow_reconciliations(status, due_at);

-- 审计事件增加工作流关联（可空，旧路径保持 NULL）；call_id 仍复用现有 NOT NULL 列
ALTER TABLE boss_agent_audit_events ADD COLUMN workflow_id TEXT;
ALTER TABLE boss_agent_audit_events ADD COLUMN step_id     TEXT;
CREATE INDEX IF NOT EXISTS idx_audit_workflow ON boss_agent_audit_events(workflow_id, step_id);

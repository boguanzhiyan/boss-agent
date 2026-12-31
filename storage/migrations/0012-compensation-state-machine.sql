-- 0012：H3-2 补偿状态机（提交 1：持久化与计划生成，不含执行器/外呼）
-- boss-agent:rebuild-table
--
-- 1) boss_agent_workflow_steps 加一列 compensation_json（步骤定义中声明的逆向动作，
--    物化时原样存 JSON；NULL=该步骤不可补偿）。SQLite 无法 ALTER 加列后保持
--    其余约束等价，按官方表重建流程（同 0008）。
-- 2) boss_agent_workflow_instances 的 status CHECK 放开 compensating/compensated；
--    CHECK 同样只能表重建。
-- 3) 三张补偿表：plans（每工作流至多一个）/ actions / compensation_attempts。
--
-- 本期不发起任何撤销外呼：动作生成后停在 awaiting_confirmation/blocked。

-- ── 1. steps 重建：列/约束与 0008 等价，仅新增 compensation_json ──────────
CREATE TABLE boss_agent_workflow_steps_new (
  step_id            TEXT PRIMARY KEY,
  workflow_id        TEXT NOT NULL
                       REFERENCES boss_agent_workflow_instances(workflow_id) ON DELETE RESTRICT,
  seq                INTEGER NOT NULL,
  step_type          TEXT NOT NULL
                       CHECK (step_type IN ('domain-tool','human-input','approval-gate','subflow','compute')),
  depends_on         TEXT NOT NULL DEFAULT '[]',
  tool_name          TEXT,
  arguments_snapshot TEXT,
  arguments_hash     TEXT NOT NULL,
  status             TEXT NOT NULL DEFAULT 'pending'
                       CHECK (status IN
                         ('pending','ready','running','waiting','completed',
                          'failed','cancelled','blocked_uncertain','skipped')),
  wait_reason        TEXT
                       CHECK (wait_reason IS NULL OR
                         wait_reason IN ('await_human_input','await_approval','await_external')),
  failure_policy     TEXT NOT NULL DEFAULT 'abort'
                       CHECK (failure_policy IN ('retry','abort','compensate')),
  lease_owner        TEXT,
  lease_until        INTEGER,
  lease_token        TEXT,
  input_json         TEXT,
  output_json        TEXT,
  condition_expr     TEXT,
  condition_result   INTEGER CHECK (condition_result IS NULL OR condition_result IN (0, 1)),
  failure_code       TEXT,
  compensation_json  TEXT,                          -- 0012：逆向动作声明 JSON（NULL=不可补偿）
  created_at         TEXT NOT NULL,
  updated_at         TEXT NOT NULL,
  UNIQUE (workflow_id, seq),
  UNIQUE (workflow_id, step_id)
);

INSERT INTO boss_agent_workflow_steps_new
  (step_id,workflow_id,seq,step_type,depends_on,tool_name,arguments_snapshot,arguments_hash,
   status,wait_reason,failure_policy,lease_owner,lease_until,lease_token,
   input_json,output_json,condition_expr,condition_result,failure_code,compensation_json,created_at,updated_at)
SELECT
   step_id,workflow_id,seq,step_type,depends_on,tool_name,arguments_snapshot,arguments_hash,
   status,wait_reason,failure_policy,lease_owner,lease_until,lease_token,
   input_json,output_json,condition_expr,condition_result,failure_code,NULL,created_at,updated_at
  FROM boss_agent_workflow_steps;

DROP TABLE boss_agent_workflow_steps;
ALTER TABLE boss_agent_workflow_steps_new RENAME TO boss_agent_workflow_steps;
CREATE INDEX IF NOT EXISTS idx_step_wf ON boss_agent_workflow_steps(workflow_id);

-- ── 2. instances 重建：仅放开 status CHECK（compensating/compensated）──────
CREATE TABLE boss_agent_workflow_instances_new (
  workflow_id      TEXT PRIMARY KEY,
  workflow_def     TEXT NOT NULL,
  def_version      TEXT NOT NULL,
  subject          TEXT NOT NULL,
  tenant           TEXT NOT NULL,
  session_id       TEXT,
  status           TEXT NOT NULL DEFAULT 'running'
                     CHECK (status IN
                       ('running','waiting','blocked','cancelling','cancelled',
                        'succeeded','failed','compensating','compensated')),
  cancel_requested INTEGER NOT NULL DEFAULT 0 CHECK (cancel_requested IN (0, 1)),
  lease_owner      TEXT,
  lease_until      INTEGER,
  input_json       TEXT,
  created_at       TEXT NOT NULL,
  updated_at       TEXT NOT NULL
);

INSERT INTO boss_agent_workflow_instances_new
  (workflow_id,workflow_def,def_version,subject,tenant,session_id,status,cancel_requested,
   lease_owner,lease_until,input_json,created_at,updated_at)
SELECT workflow_id,workflow_def,def_version,subject,tenant,session_id,status,cancel_requested,
       lease_owner,lease_until,input_json,created_at,updated_at
  FROM boss_agent_workflow_instances;

DROP TABLE boss_agent_workflow_instances;
ALTER TABLE boss_agent_workflow_instances_new RENAME TO boss_agent_workflow_instances;
CREATE INDEX IF NOT EXISTS idx_wf_tenant_subject ON boss_agent_workflow_instances(tenant, subject);
CREATE INDEX IF NOT EXISTS idx_wf_recover        ON boss_agent_workflow_instances(status, lease_until);

-- ── 3. 补偿三表 ──────────────────────────────────────────────────────────

-- 补偿计划：每个工作流至多一个（UNIQUE(workflow_id)）；交叠触发复用并补动作。
CREATE TABLE IF NOT EXISTS boss_agent_workflow_compensation_plans (
  plan_id        TEXT PRIMARY KEY,
  workflow_id    TEXT NOT NULL UNIQUE,
  trigger        TEXT NOT NULL CHECK (trigger IN ('failure','cancellation','manual')),
  status         TEXT NOT NULL CHECK (status IN
                   ('awaiting_confirmation','compensating','blocked','revoked')),
  created_by     TEXT,
  confirmed_by   TEXT,                            -- D4：未确认为 NULL
  confirmed_at   TEXT,
  created_at     TEXT NOT NULL,
  updated_at     TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_comp_plan_wf ON boss_agent_workflow_compensation_plans(workflow_id);

-- 补偿动作：一个正向 attempt 对应一个动作；按 plan_seq(=正向 seq) DESC 逆序执行。
CREATE TABLE IF NOT EXISTS boss_agent_workflow_compensation_actions (
  action_id                  TEXT PRIMARY KEY,
  plan_id                    TEXT NOT NULL
                               REFERENCES boss_agent_workflow_compensation_plans(plan_id) ON DELETE RESTRICT,
  workflow_id                TEXT NOT NULL,
  step_id                    TEXT NOT NULL,
  original_attempt_call_id   TEXT NOT NULL,
  original_external_ref      TEXT NOT NULL,       -- 正向单据，撤销入参依据
  plan_seq                   INTEGER NOT NULL,
  reverse_tool               TEXT NOT NULL,
  arguments_json             TEXT,
  idempotency_key            TEXT NOT NULL,       -- comp:{wf}:{step}:{origCallId}
  state                      TEXT NOT NULL CHECK (state IN
                               ('planned','awaiting_confirmation','ready','dispatched',
                                'revoked','failed_no_side_effect','uncertain','blocked','skipped')),
  blocked_reason             TEXT CHECK (blocked_reason IS NULL OR blocked_reason IN
                               ('missing-binding','contract-unsupported','exhausted','manual')),
  dispatch_lease_owner       TEXT,
  dispatch_lease_token       TEXT,
  lease_until                INTEGER,
  external_ref               TEXT,                -- 撤销回执单据
  failure_code               TEXT,
  attempt_count              INTEGER NOT NULL DEFAULT 0,
  created_at                 TEXT NOT NULL,
  updated_at                 TEXT NOT NULL,
  UNIQUE (workflow_id, step_id, original_attempt_call_id),
  UNIQUE (idempotency_key)
);
CREATE INDEX IF NOT EXISTS idx_comp_action_plan ON boss_agent_workflow_compensation_actions(plan_id, plan_seq);
CREATE INDEX IF NOT EXISTS idx_comp_action_state ON boss_agent_workflow_compensation_actions(state);

-- 补偿外呼尝试：结构对齐 boss_agent_workflow_attempts 但完全独立（不污染正向扫描）。
CREATE TABLE IF NOT EXISTS boss_agent_workflow_compensation_attempts (
  attempt_id            TEXT PRIMARY KEY,
  action_id             TEXT NOT NULL
                          REFERENCES boss_agent_workflow_compensation_actions(action_id) ON DELETE RESTRICT,
  call_id               TEXT NOT NULL UNIQUE,
  attempt_no            INTEGER NOT NULL,
  dispatch_state        TEXT NOT NULL CHECK (dispatch_state IN
                          ('not_dispatched','dispatched','confirmed_succeeded',
                           'confirmed_failed','uncertain')),
  dispatch_lease_token  TEXT,
  external_ref          TEXT,
  result_ref            TEXT,
  failure_code          TEXT,
  created_at            TEXT NOT NULL,
  updated_at            TEXT NOT NULL,
  UNIQUE (action_id, attempt_no)
);
CREATE INDEX IF NOT EXISTS idx_comp_attempt_call ON boss_agent_workflow_compensation_attempts(call_id);

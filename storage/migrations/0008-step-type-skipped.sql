-- 0008：阶段 D 条件分支与数据传递
-- boss-agent:rebuild-table
--
-- 0003 对 step_type / status 用了 CHECK 约束，SQLite 无法 ALTER 约束，
-- 只能按官方表重建流程重写 boss_agent_workflow_steps（见 BossAgentStorage.runMigrations：
-- 事务外关 FK → 重建 → foreign_key_check → 提交 → 恢复 FK）。
-- 列、约束与 0003/0007 完全等价，仅做以下扩展：
--
--   step_type += 'compute'
--     纯函数计算节点：不外呼、不产生 attempt、不占用幂等键；
--     结果写入 output_json，供下游参数引用。
--   status += 'skipped'
--     条件网关未选中分支的终态：不是失败、不触发失败传播、
--     计入"已终结"但不算"全部完成"（工作流可正常 succeeded）。
--
-- 新增三列（阶段 D）：
--   condition_expr   条件守卫源表达式（物化时由预设写入，供审计解释分支依据）
--   condition_result 最近一次守卫求值结果：1=进入、0=跳过、NULL=无守卫
--   failure_code     非外呼类失败的本地原因（参数解析失败/compute 异常等），
--                    避免被审计对账误判为 unexplained-step-terminal
--
-- 重建会重建索引，故原 idx_step_wf 一并重写。

CREATE TABLE boss_agent_workflow_steps_new (
  step_id            TEXT PRIMARY KEY,
  workflow_id        TEXT NOT NULL
                       REFERENCES boss_agent_workflow_instances(workflow_id) ON DELETE RESTRICT,
  seq                INTEGER NOT NULL,
  step_type          TEXT NOT NULL
                       CHECK (step_type IN ('domain-tool','human-input','approval-gate','subflow','compute')),
  depends_on         TEXT NOT NULL DEFAULT '[]',   -- 前置 step_id 的 JSON 数组（应用层校验存在/无自依赖/无环）
  tool_name          TEXT,                         -- domain-tool=工具名；compute=handler id
  arguments_snapshot TEXT,                         -- 定义期实参（可能含 ${...} 引用，结构比对用）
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
  lease_token        TEXT,                          -- 每次（重新）认领的随机唯一 fencing 令牌
  input_json         TEXT,                          -- 0007：本步骤实际入参（引用解析后）
  output_json        TEXT,                          -- 0007：结构化业务结果 / compute 产出
  condition_expr     TEXT,                          -- 0008：条件守卫表达式
  condition_result   INTEGER CHECK (condition_result IS NULL OR condition_result IN (0, 1)),
  failure_code       TEXT,                          -- 0008：本地失败原因
  created_at         TEXT NOT NULL,
  updated_at         TEXT NOT NULL,
  UNIQUE (workflow_id, seq),
  UNIQUE (workflow_id, step_id)                     -- 供 attempts/对账复合外键引用
);

INSERT INTO boss_agent_workflow_steps_new
  (step_id,workflow_id,seq,step_type,depends_on,tool_name,arguments_snapshot,arguments_hash,
   status,wait_reason,failure_policy,lease_owner,lease_until,lease_token,
   input_json,output_json,condition_expr,condition_result,failure_code,created_at,updated_at)
SELECT
   step_id,workflow_id,seq,step_type,depends_on,tool_name,arguments_snapshot,arguments_hash,
   status,wait_reason,failure_policy,lease_owner,lease_until,lease_token,
   input_json,output_json,NULL,NULL,NULL,created_at,updated_at
  FROM boss_agent_workflow_steps;

DROP TABLE boss_agent_workflow_steps;
ALTER TABLE boss_agent_workflow_steps_new RENAME TO boss_agent_workflow_steps;

CREATE INDEX IF NOT EXISTS idx_step_wf ON boss_agent_workflow_steps(workflow_id);

-- 实例级业务入参快照：compute 节点与条件表达式引用 input.<field>。
-- 引擎自持（不依赖服务层意图表），物化时由 EngineMaterializer 写入。
ALTER TABLE boss_agent_workflow_instances ADD COLUMN input_json TEXT;

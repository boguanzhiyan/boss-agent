-- 0007：阶段 D 业务工作流——步骤输出/入参持久化（数据传递基础）
--
-- input_json：本步骤实际入参快照（解析参数引用后的最终值）。
-- output_json：步骤结构化业务结果。domain-tool 步骤来自外部调用回传；
--              compute 步骤来自纯函数计算。external_ref 仍是幂等/对账用
--              的字符串引用，output_json 才是可被下游引用的业务数据。
-- 两者都挂在 boss_agent_workflow_steps（已有 workflow_id→instance→tenant 归属链），
-- 跨租户读取由 service 层的意图租户校验 + 引用白名单（仅依赖内步骤）共同保证。
ALTER TABLE boss_agent_workflow_steps ADD COLUMN input_json  TEXT;
ALTER TABLE boss_agent_workflow_steps ADD COLUMN output_json TEXT;

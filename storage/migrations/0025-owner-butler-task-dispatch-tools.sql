-- A2-T1 修复：任务卡工具注册闸门（host-runtime toolAllowed）此前读 projection.tools，
-- 而 0024 只把 butler.task.dispatch / task.report 写进 scopes。本迁移补齐数据面存量：
--   1. 已发布智能助手的 tools_json 补 butler.task.dispatch（0024 的 tools UPDATE 被
--      scopes NOT LIKE 条件短路，scopes 已修复的行 tools 缺口从未补上；
--      0024 之后经 initializeOwner 建库的智能助手两边都没有 dispatch）；
--   2. 已发布智能助手的 scopes_json 为空的补 butler.task.dispatch（0024 之后
--      初始化的行 scopes_json='[]'，0024 已跑过不会再来）；
--   3. projections 快照 $.tools / $.scopes 同步补齐（闸门实际读取面）。
-- 专家侧 tools 不动：readOnlyTools 白名单保持只读语义；task.report 走 scopes
-- （0024 已补定义行，0024 的快照 UPDATE 已补 $.scopes）。

UPDATE boss_agent_owner_employee_definitions
SET tools_json='["butler.connection.draft","butler.employee.draft","butler.connection.bind","butler.status","butler.task.dispatch"]'
WHERE employee_id='ai-butler' AND status='published'
  AND tools_json NOT LIKE '%butler.task.dispatch%';

UPDATE boss_agent_owner_employee_definitions
SET scopes_json='["butler.task.dispatch"]'
WHERE employee_id='ai-butler' AND status='published'
  AND scopes_json NOT LIKE '%butler.task.dispatch%'
  AND scopes_json IN ('[]','');

UPDATE boss_agent_owner_employee_projections
SET snapshot_json=json_set(snapshot_json,'$.tools',json('["butler.connection.draft","butler.employee.draft","butler.connection.bind","butler.status","butler.task.dispatch"]'))
WHERE employee_definition_id='ai-butler'
  AND NOT EXISTS (
    SELECT 1 FROM json_each(boss_agent_owner_employee_projections.snapshot_json,'$.tools')
    WHERE value='butler.task.dispatch'
  );

UPDATE boss_agent_owner_employee_projections
SET snapshot_json=json_set(snapshot_json,'$.scopes',json('["butler.task.dispatch"]'))
WHERE employee_definition_id='ai-butler'
  AND (json_extract(snapshot_json,'$.scopes') IS NULL
       OR json_extract(snapshot_json,'$.scopes')='[]');

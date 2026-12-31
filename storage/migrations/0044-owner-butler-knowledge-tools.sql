-- 0044（W5.3 路线 A 批复 §三.2）：Boss Agent（ai-butler）缺省知识工具面。
-- 只读两件（检索 boss_agent_search_knowledge / 查询 boss_agent_get_document）进缺省：
-- tools_json 与 scopes_json 同时补 knowledge.search / knowledge.read——
-- tools_json 是 host-runtime 装配面、scopes_json 是权限面（与 0024/0025
-- butler.task.dispatch 双字段先例同构）。
-- 写两件（boss_agent_ingest_document / boss_agent_retry_knowledge_job）不进缺省面：按员工
-- 定义显式授予（v0.2 §8.4「Agent 不得自动获得写权限」；方案 §三.2 裁决）。
-- 已发布的 AI 员工（专家）不动——知识工具按岗位定义显式授予。

UPDATE boss_agent_owner_employee_definitions
SET tools_json='["butler.connection.draft","butler.employee.draft","butler.connection.bind","butler.status","butler.task.dispatch","connection.query","data.analyze","knowledge.search","knowledge.read"]',
    scopes_json='["butler.connection.draft","butler.employee.draft","butler.connection.bind","butler.status","butler.task.dispatch","knowledge.search","knowledge.read"]'
WHERE employee_id='ai-butler' AND status='published'
  AND tools_json NOT LIKE '%knowledge.search%';

-- projections 快照同步（0024 先例：json_set 双字段；只补缺 knowledge.search
-- 的快照，不覆盖 Owner 已在角色管理里改过的其他字段）。
UPDATE boss_agent_owner_employee_projections
SET snapshot_json=json_set(
      snapshot_json,
      '$.tools',
      json('["butler.connection.draft","butler.employee.draft","butler.connection.bind","butler.status","butler.task.dispatch","connection.query","data.analyze","knowledge.search","knowledge.read"]'),
      '$.scopes',
      json('["butler.connection.draft","butler.employee.draft","butler.connection.bind","butler.status","butler.task.dispatch","knowledge.search","knowledge.read"]'))
WHERE employee_definition_id='ai-butler'
  AND snapshot_json NOT LIKE '%knowledge.search%';

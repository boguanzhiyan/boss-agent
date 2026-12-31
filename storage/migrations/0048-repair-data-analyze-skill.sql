-- 0048：补齐 data.analyze 的 analysis 技能绑定。
--
-- 服务端执行 boss_agent_data_analyze 时同时检查 employee.tools 与 employee.skills：
-- tools 有 data.analyze、skills 缺 analysis 会稳定返回 capability-skill-denied。
-- 老版本员工页保存只回写 tools，未把隐式必需的 analysis 技能写进定义与投影，
-- 造成定义 v7/v8/v9 有 data.analyze 却无 skills。这里修复存量定义、投影快照
-- 与技能开关，后续 create/update 在服务端强制补齐该不变式。

UPDATE boss_agent_owner_employee_definitions
SET skills_json = json_insert(skills_json, '$[#]', 'analysis')
WHERE json_valid(skills_json)
  AND json_type(skills_json) = 'array'
  AND json_valid(tools_json)
  AND EXISTS (SELECT 1 FROM json_each(tools_json) WHERE value = 'data.analyze')
  AND NOT EXISTS (SELECT 1 FROM json_each(skills_json) WHERE value = 'analysis');

UPDATE boss_agent_owner_employee_projections
SET snapshot_json = json_set(
  snapshot_json,
  '$.skills',
  json_insert(
    CASE
      WHEN json_valid(json_extract(snapshot_json, '$.skills'))
       AND json_type(json_extract(snapshot_json, '$.skills')) = 'array'
      THEN json_extract(snapshot_json, '$.skills')
      ELSE json('[]')
    END,
    '$[#]',
    'analysis'
  )
)
WHERE json_valid(snapshot_json)
  AND EXISTS (
    SELECT 1
    FROM boss_agent_owner_employee_definitions definition
    WHERE definition.tenant_id = boss_agent_owner_employee_projections.tenant_id
      AND definition.employee_id = boss_agent_owner_employee_projections.employee_definition_id
      AND definition.version = boss_agent_owner_employee_projections.employee_definition_version
      AND json_valid(definition.skills_json)
      AND EXISTS (SELECT 1 FROM json_each(definition.skills_json) WHERE value = 'analysis')
  )
  AND (
    NOT json_valid(json_extract(snapshot_json, '$.skills'))
    OR json_type(json_extract(snapshot_json, '$.skills')) <> 'array'
    OR NOT EXISTS (
      SELECT 1
      FROM json_each(json_extract(snapshot_json, '$.skills'))
      WHERE value = 'analysis'
    )
  );

INSERT OR IGNORE INTO boss_agent_owner_skill_switches
  (tenant_id, employee_id, skill, active, updated_at)
SELECT DISTINCT tenant_id, employee_id, 'analysis', 1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
FROM boss_agent_owner_employee_definitions
WHERE json_valid(skills_json)
  AND EXISTS (SELECT 1 FROM json_each(skills_json) WHERE value = 'analysis');

UPDATE boss_agent_owner_skill_switches
SET active = 1, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
WHERE skill = 'analysis' AND active <> 1
  AND EXISTS (
    SELECT 1 FROM boss_agent_owner_employee_definitions definition
    WHERE definition.tenant_id = boss_agent_owner_skill_switches.tenant_id
      AND definition.employee_id = boss_agent_owner_skill_switches.employee_id
      AND json_valid(definition.skills_json)
      AND EXISTS (SELECT 1 FROM json_each(definition.skills_json) WHERE value = 'analysis')
  );

-- 能力草案是本体发布后的内部产物，用户侧已完成到 4/5。
-- 历史接入流程停在本体发布时，直接推进到终态，避免页面继续要求用户
-- 触发对话里不可见、也不需要用户理解的“提出能力草案”动作。
UPDATE boss_agent_integration_flows
SET step = 'capabilities-published', updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
WHERE step = 'ontology-published'
  AND status = 'mapped'
  AND EXISTS (
    SELECT 1 FROM boss_agent_ontology_versions version
    WHERE version.source_connection_id = boss_agent_integration_flows.connection_id
      AND version.tenant = boss_agent_integration_flows.tenant_id
  );

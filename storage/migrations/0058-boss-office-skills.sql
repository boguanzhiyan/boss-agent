-- 0058：Boss Agent 默认获得四个通用办公技能。
--
-- 只修改 ai-butler 的历史定义与投影；其他专家的技能声明不变。开关使用
-- INSERT OR IGNORE：管理员已经显式停用的同名技能保持停用，重复执行也
-- 不会产生重复行。新租户由 OwnerService.initializeOwner 直接写入同一份
-- 默认声明和开关。

CREATE TEMP TABLE IF NOT EXISTS boss_agent_0058_office_skills (
  name TEXT PRIMARY KEY
);
DELETE FROM boss_agent_0058_office_skills;
INSERT INTO boss_agent_0058_office_skills(name) VALUES
  ('boss-agent-meeting-minutes'),
  ('boss-agent-weekly-report'),
  ('boss-agent-business-email'),
  ('boss-agent-document-brief');

UPDATE boss_agent_owner_employee_definitions
SET skills_json = json_insert(skills_json, '$[#]', 'boss-agent-meeting-minutes')
WHERE employee_id = 'ai-butler'
  AND json_valid(skills_json)
  AND json_type(skills_json) = 'array'
  AND NOT EXISTS (SELECT 1 FROM json_each(skills_json) WHERE value = 'boss-agent-meeting-minutes');

UPDATE boss_agent_owner_employee_definitions
SET skills_json = json_insert(skills_json, '$[#]', 'boss-agent-weekly-report')
WHERE employee_id = 'ai-butler'
  AND json_valid(skills_json)
  AND json_type(skills_json) = 'array'
  AND NOT EXISTS (SELECT 1 FROM json_each(skills_json) WHERE value = 'boss-agent-weekly-report');

UPDATE boss_agent_owner_employee_definitions
SET skills_json = json_insert(skills_json, '$[#]', 'boss-agent-business-email')
WHERE employee_id = 'ai-butler'
  AND json_valid(skills_json)
  AND json_type(skills_json) = 'array'
  AND NOT EXISTS (SELECT 1 FROM json_each(skills_json) WHERE value = 'boss-agent-business-email');

UPDATE boss_agent_owner_employee_definitions
SET skills_json = json_insert(skills_json, '$[#]', 'boss-agent-document-brief')
WHERE employee_id = 'ai-butler'
  AND json_valid(skills_json)
  AND json_type(skills_json) = 'array'
  AND NOT EXISTS (SELECT 1 FROM json_each(skills_json) WHERE value = 'boss-agent-document-brief');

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
    'boss-agent-meeting-minutes'
  )
)
WHERE json_valid(snapshot_json)
  AND EXISTS (
    SELECT 1 FROM boss_agent_owner_employee_definitions definition
    WHERE definition.tenant_id = boss_agent_owner_employee_projections.tenant_id
      AND definition.employee_id = boss_agent_owner_employee_projections.employee_definition_id
      AND definition.version = boss_agent_owner_employee_projections.employee_definition_version
      AND definition.employee_id = 'ai-butler'
      AND json_valid(definition.skills_json)
      AND EXISTS (SELECT 1 FROM json_each(definition.skills_json) WHERE value = 'boss-agent-meeting-minutes')
  )
  AND (
    NOT json_valid(json_extract(snapshot_json, '$.skills'))
    OR json_type(json_extract(snapshot_json, '$.skills')) <> 'array'
    OR NOT EXISTS (
      SELECT 1 FROM json_each(json_extract(snapshot_json, '$.skills'))
      WHERE value = 'boss-agent-meeting-minutes'
    )
  );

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
    'boss-agent-weekly-report'
  )
)
WHERE json_valid(snapshot_json)
  AND EXISTS (
    SELECT 1 FROM boss_agent_owner_employee_definitions definition
    WHERE definition.tenant_id = boss_agent_owner_employee_projections.tenant_id
      AND definition.employee_id = boss_agent_owner_employee_projections.employee_definition_id
      AND definition.version = boss_agent_owner_employee_projections.employee_definition_version
      AND definition.employee_id = 'ai-butler'
      AND json_valid(definition.skills_json)
      AND EXISTS (SELECT 1 FROM json_each(definition.skills_json) WHERE value = 'boss-agent-weekly-report')
  )
  AND (
    NOT json_valid(json_extract(snapshot_json, '$.skills'))
    OR json_type(json_extract(snapshot_json, '$.skills')) <> 'array'
    OR NOT EXISTS (
      SELECT 1 FROM json_each(json_extract(snapshot_json, '$.skills'))
      WHERE value = 'boss-agent-weekly-report'
    )
  );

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
    'boss-agent-business-email'
  )
)
WHERE json_valid(snapshot_json)
  AND EXISTS (
    SELECT 1 FROM boss_agent_owner_employee_definitions definition
    WHERE definition.tenant_id = boss_agent_owner_employee_projections.tenant_id
      AND definition.employee_id = boss_agent_owner_employee_projections.employee_definition_id
      AND definition.version = boss_agent_owner_employee_projections.employee_definition_version
      AND definition.employee_id = 'ai-butler'
      AND json_valid(definition.skills_json)
      AND EXISTS (SELECT 1 FROM json_each(definition.skills_json) WHERE value = 'boss-agent-business-email')
  )
  AND (
    NOT json_valid(json_extract(snapshot_json, '$.skills'))
    OR json_type(json_extract(snapshot_json, '$.skills')) <> 'array'
    OR NOT EXISTS (
      SELECT 1 FROM json_each(json_extract(snapshot_json, '$.skills'))
      WHERE value = 'boss-agent-business-email'
    )
  );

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
    'boss-agent-document-brief'
  )
)
WHERE json_valid(snapshot_json)
  AND EXISTS (
    SELECT 1 FROM boss_agent_owner_employee_definitions definition
    WHERE definition.tenant_id = boss_agent_owner_employee_projections.tenant_id
      AND definition.employee_id = boss_agent_owner_employee_projections.employee_definition_id
      AND definition.version = boss_agent_owner_employee_projections.employee_definition_version
      AND definition.employee_id = 'ai-butler'
      AND json_valid(definition.skills_json)
      AND EXISTS (SELECT 1 FROM json_each(definition.skills_json) WHERE value = 'boss-agent-document-brief')
  )
  AND (
    NOT json_valid(json_extract(snapshot_json, '$.skills'))
    OR json_type(json_extract(snapshot_json, '$.skills')) <> 'array'
    OR NOT EXISTS (
      SELECT 1 FROM json_each(json_extract(snapshot_json, '$.skills'))
      WHERE value = 'boss-agent-document-brief'
    )
  );

INSERT OR IGNORE INTO boss_agent_owner_skill_switches
  (tenant_id, employee_id, skill, active, updated_at)
SELECT DISTINCT definition.tenant_id, definition.employee_id, office_skill.name, 1,
  strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
FROM boss_agent_owner_employee_definitions definition
JOIN boss_agent_0058_office_skills office_skill
  ON definition.employee_id = 'ai-butler'
 AND json_valid(definition.skills_json)
 AND EXISTS (
   SELECT 1 FROM json_each(definition.skills_json) WHERE value = office_skill.name
 );

DROP TABLE boss_agent_0058_office_skills;

UPDATE boss_agent_owner_employee_definitions
SET tools_json='["butler.connection.draft","butler.employee.draft","butler.connection.bind","butler.status"]'
WHERE employee_id='ai-butler' AND status='published' AND tools_json NOT LIKE '%butler.connection.bind%';

UPDATE boss_agent_owner_employee_projections
SET snapshot_json=json_set(snapshot_json,'$.tools',json('["butler.connection.draft","butler.employee.draft","butler.connection.bind","butler.status"]'))
WHERE employee_definition_id='ai-butler' AND snapshot_json NOT LIKE '%butler.connection.bind%';

INSERT INTO boss_agent_owner_employee_projections
  (tenant_id,employee_definition_id,employee_definition_version,preset_id,snapshot_json,projected_at)
SELECT definition.tenant_id,definition.employee_id,definition.version,'standard',
  json_object(
    'name',definition.name,
    'persona',definition.persona,
    'skills',json(definition.skills_json),
    'connectionIds',json(definition.connection_ids_json),
    'tools',json('["butler.connection.draft","butler.employee.draft","butler.connection.bind","butler.status"]'),
    'scopes',json(definition.scopes_json)
  ),definition.created_at
FROM boss_agent_owner_employee_definitions definition
WHERE definition.employee_id='ai-butler' AND definition.status='published'
  AND NOT EXISTS (
    SELECT 1 FROM boss_agent_owner_employee_projections projection
    WHERE projection.tenant_id=definition.tenant_id
      AND projection.employee_definition_id=definition.employee_id
      AND projection.employee_definition_version=definition.version
  );

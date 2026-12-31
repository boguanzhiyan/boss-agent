UPDATE boss_agent_owner_employee_definitions
SET tools_json='["butler.connection.draft","butler.employee.draft","butler.connection.bind","butler.status"]'
WHERE employee_id='ai-butler' AND version=1 AND status='published';

UPDATE boss_agent_owner_employee_projections
SET snapshot_json=json_set(snapshot_json,'$.tools',json('["butler.connection.draft","butler.employee.draft","butler.connection.bind","butler.status"]'))
WHERE employee_definition_id='ai-butler' AND employee_definition_version=1;

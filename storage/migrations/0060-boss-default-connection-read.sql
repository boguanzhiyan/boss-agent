-- 0060：Boss 在本体发布后默认获得连接级只读能力。
--
-- 1) 所有 ai-butler 定义原地补齐 analysis / boss-agent-ontology-generation、两个数据
--    工具，以及“已启用且存在未废止发布版本”的连接绑定和 <connection>:read。
-- 2) 对应投影从同版本定义同步，避免旧会话继续使用旧快照。
-- 3) 技能开关只补缺失行；显式停用保持不变。
-- 4) 仅为活跃 admin 补当前用户的 capability/approval。policy 与 approval 任
--    一已有记录（包括 active=0 / revoked）都跳过，绝不借迁移恢复撤销决定。
--    其他员工、member 和其他用户不获得授权；行级 DataScope 不在此伪造。

DROP TABLE IF EXISTS boss_agent_0060_required_values;
CREATE TEMP TABLE boss_agent_0060_required_values (
  kind TEXT NOT NULL,
  value TEXT NOT NULL,
  PRIMARY KEY (kind, value)
);
INSERT INTO boss_agent_0060_required_values(kind, value) VALUES
  ('skill', 'analysis'),
  ('skill', 'boss-agent-ontology-generation'),
  ('tool', 'connection.query'),
  ('tool', 'data.analyze');

DROP TABLE IF EXISTS boss_agent_0060_published_connections;
CREATE TEMP TABLE boss_agent_0060_published_connections AS
SELECT c.tenant_id, c.connection_id, c.connection_id || ':read' AS scope
FROM boss_agent_owner_connections c
WHERE c.status = 'enabled'
  AND EXISTS (
    SELECT 1 FROM boss_agent_ontology_versions v
    WHERE v.tenant = c.tenant_id
      AND v.source_connection_id = c.connection_id
      AND v.revoked_at IS NULL
  );

UPDATE boss_agent_owner_employee_definitions AS d
SET skills_json = (
  SELECT json_group_array(value) FROM (
    SELECT value FROM json_each(d.skills_json)
    UNION
    SELECT value FROM boss_agent_0060_required_values WHERE kind = 'skill'
  )
)
WHERE d.employee_id = 'ai-butler'
  AND json_valid(d.skills_json)
  AND json_type(d.skills_json) = 'array';

UPDATE boss_agent_owner_employee_definitions AS d
SET tools_json = (
  SELECT json_group_array(value) FROM (
    SELECT value FROM json_each(d.tools_json)
    UNION
    SELECT value FROM boss_agent_0060_required_values WHERE kind = 'tool'
  )
)
WHERE d.employee_id = 'ai-butler'
  AND json_valid(d.tools_json)
  AND json_type(d.tools_json) = 'array';

UPDATE boss_agent_owner_employee_definitions AS d
SET connection_ids_json = (
  SELECT json_group_array(value) FROM (
    SELECT value FROM json_each(d.connection_ids_json)
    UNION
    SELECT c.connection_id FROM boss_agent_0060_published_connections c
    WHERE c.tenant_id = d.tenant_id
  )
)
WHERE d.employee_id = 'ai-butler'
  AND json_valid(d.connection_ids_json)
  AND json_type(d.connection_ids_json) = 'array';

UPDATE boss_agent_owner_employee_definitions AS d
SET scopes_json = (
  SELECT json_group_array(value) FROM (
    SELECT value FROM json_each(d.scopes_json)
    UNION
    SELECT c.scope FROM boss_agent_0060_published_connections c
    WHERE c.tenant_id = d.tenant_id
  )
)
WHERE d.employee_id = 'ai-butler'
  AND json_valid(d.scopes_json)
  AND json_type(d.scopes_json) = 'array';

UPDATE boss_agent_owner_employee_projections AS p
SET snapshot_json = json_set(
  p.snapshot_json,
  '$.skills', json((
    SELECT d.skills_json FROM boss_agent_owner_employee_definitions d
    WHERE d.tenant_id = p.tenant_id
      AND d.employee_id = p.employee_definition_id
      AND d.version = p.employee_definition_version
  )),
  '$.connectionIds', json((
    SELECT d.connection_ids_json FROM boss_agent_owner_employee_definitions d
    WHERE d.tenant_id = p.tenant_id
      AND d.employee_id = p.employee_definition_id
      AND d.version = p.employee_definition_version
  )),
  '$.tools', json((
    SELECT d.tools_json FROM boss_agent_owner_employee_definitions d
    WHERE d.tenant_id = p.tenant_id
      AND d.employee_id = p.employee_definition_id
      AND d.version = p.employee_definition_version
  )),
  '$.scopes', json((
    SELECT d.scopes_json FROM boss_agent_owner_employee_definitions d
    WHERE d.tenant_id = p.tenant_id
      AND d.employee_id = p.employee_definition_id
      AND d.version = p.employee_definition_version
  ))
)
WHERE p.employee_definition_id = 'ai-butler'
  AND json_valid(p.snapshot_json)
  AND EXISTS (
    SELECT 1 FROM boss_agent_owner_employee_definitions d
    WHERE d.tenant_id = p.tenant_id
      AND d.employee_id = p.employee_definition_id
      AND d.version = p.employee_definition_version
      AND json_valid(d.skills_json)
      AND json_valid(d.connection_ids_json)
      AND json_valid(d.tools_json)
      AND json_valid(d.scopes_json)
  );

INSERT OR IGNORE INTO boss_agent_owner_skill_switches
  (tenant_id, employee_id, skill, active, updated_at)
SELECT DISTINCT d.tenant_id, d.employee_id, required.value, 1,
  strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
FROM boss_agent_owner_employee_definitions d
JOIN boss_agent_0060_required_values required ON required.kind = 'skill'
WHERE d.employee_id = 'ai-butler'
  AND json_valid(d.skills_json)
  AND EXISTS (
    SELECT 1 FROM json_each(d.skills_json) WHERE value = required.value
  );

DROP TABLE IF EXISTS boss_agent_0060_grant_candidates;
CREATE TEMP TABLE boss_agent_0060_grant_candidates AS
SELECT
  p.tenant_id,
  p.user_id,
  'ai-butler' AS employee_id,
  c.connection_id,
  c.scope
FROM boss_agent_owner_principals p
JOIN boss_agent_0060_published_connections c ON c.tenant_id = p.tenant_id
WHERE p.role = 'admin'
  AND p.disabled = 0
  -- 历史版本的 published_by 只记录固定主体，无法还原具体发布人。
  -- 多管理员租户不猜测授权对象；定义/技能仍补齐，待哪位管理员下次确认
  -- 发布时由服务端按当前 principal 开通。单管理员租户可确定其身份。
  AND (
    SELECT COUNT(*) FROM boss_agent_owner_principals active_admins
    WHERE active_admins.tenant_id = p.tenant_id
      AND active_admins.role = 'admin'
      AND active_admins.disabled = 0
  ) = 1
  AND EXISTS (
    SELECT 1 FROM boss_agent_owner_employee_definitions d
    WHERE d.tenant_id = p.tenant_id
      AND d.employee_id = 'ai-butler'
      AND d.status = 'published'
  )
  AND NOT EXISTS (
    SELECT 1 FROM boss_agent_owner_capability_current_policy policy
    WHERE policy.tenant_id = p.tenant_id
      AND policy.user_id = p.user_id
      AND policy.employee_id = 'ai-butler'
      AND policy.connection_id = c.connection_id
      AND policy.scope = c.scope
  )
  AND NOT EXISTS (
    SELECT 1 FROM boss_agent_owner_query_approvals approval
    WHERE approval.tenant_id = p.tenant_id
      AND approval.user_id = p.user_id
      AND approval.employee_id = 'ai-butler'
      AND approval.connection_id = c.connection_id
      AND approval.scope = c.scope
  );

INSERT INTO boss_agent_owner_capability_current_policy
  (tenant_id,user_id,employee_id,connection_id,scope,active,updated_at)
SELECT tenant_id,user_id,employee_id,connection_id,scope,1,
  strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
FROM boss_agent_0060_grant_candidates;

INSERT INTO boss_agent_owner_query_approvals
  (tenant_id,user_id,employee_id,connection_id,scope,status,updated_at)
SELECT tenant_id,user_id,employee_id,connection_id,scope,'approved',
  strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
FROM boss_agent_0060_grant_candidates;

DROP TABLE boss_agent_0060_grant_candidates;
DROP TABLE boss_agent_0060_published_connections;
DROP TABLE boss_agent_0060_required_values;

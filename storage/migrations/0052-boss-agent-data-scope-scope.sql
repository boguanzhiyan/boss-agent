-- 0052：为当前已发布 Boss Agent 追加行级范围管理能力，发布新版本。
--
-- 2026-11-28 页面 E2E 发现：ai-butler v4 的角色管理保存把 scopes_json 覆盖成
-- 业务数据 scope，丢失 butler.status，导致 boss_agent_butler_data_scope_* 三工具不会装配。
-- 本迁移只新增下一已发布版本，保留 v4 及更早版本；已有同版本不覆盖。
-- 新版本保留 v4 的业务连接和数据 scope，补回智能助手管理 scope，并补入
-- 行级范围的三个工具白名单项（tools 白名单仅做展示，工具门控读 scopes）。

INSERT INTO boss_agent_owner_employee_definitions (
  tenant_id,
  employee_id,
  version,
  name,
  persona,
  skills_json,
  connection_ids_json,
  tools_json,
  scopes_json,
  status,
  created_at
)
SELECT
  current.tenant_id,
  current.employee_id,
  current.version + 1,
  current.name,
  current.persona,
  current.skills_json,
  current.connection_ids_json,
  json_insert(
    json_insert(
      json_insert(
        json_insert(current.tools_json, '$[#]', 'butler.status'),
        '$[#]', 'boss_agent_butler_data_scope_draft'
      ),
      '$[#]', 'boss_agent_butler_data_scope_publish'
    ),
    '$[#]', 'boss_agent_butler_data_scope_revoke'
  ),
  json_insert(
    json_insert(
      json_insert(
        json_insert(
          json_insert(current.scopes_json, '$[#]', 'butler.connection.draft'),
          '$[#]', 'butler.employee.draft'
        ),
        '$[#]', 'butler.connection.bind'
      ),
      '$[#]', 'butler.status'
    ),
    '$[#]', 'butler.task.dispatch'
  ),
  'published',
  strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
FROM boss_agent_owner_employee_definitions current
WHERE current.tenant_id = 'tenant-r1'
  AND current.employee_id = 'ai-butler'
  AND current.status = 'published'
  AND current.scopes_json NOT LIKE '%"butler.status"%'
  AND NOT EXISTS (
    SELECT 1
    FROM boss_agent_owner_employee_definitions next
    WHERE next.tenant_id = current.tenant_id
      AND next.employee_id = current.employee_id
      AND next.version = current.version + 1
  );

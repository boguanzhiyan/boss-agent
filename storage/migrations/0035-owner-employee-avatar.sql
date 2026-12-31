-- 0035：boss_agent_owner_employee_definitions 增加头像标识（角色管理弹窗内直接编辑）。
-- 头像只是主用户端展示层：一个汉字、字母或图标标识；存量行回落 NULL →
-- 读取时以名称首字符兜底，与 mockup role-modal 的 avatar 字段一致。

ALTER TABLE boss_agent_owner_employee_definitions ADD COLUMN avatar TEXT;

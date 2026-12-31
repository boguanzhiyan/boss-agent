-- 0043：boss_agent_owner_employee_definitions 增加「描述」字段（主用户端一句话简介）。
-- 描述是展示层文案（总览 AI 团队、专家卡、角色管理弹窗），与运行时人格
-- （persona，soul.md）分离：persona 是对模型的角色设定与约束，不直接展示。
-- 存量行回落 NULL → 读取时映射为空串，UI 显示「暂无简介」，可在角色管理补填。
-- Boss Agent 存量行补一条默认简介（Owner 已改过的行不覆盖——只填 NULL）。

ALTER TABLE boss_agent_owner_employee_definitions ADD COLUMN description TEXT;

UPDATE boss_agent_owner_employee_definitions
SET description='主用户的专属 AI 助理：拆解经营目标、调度专家团队、汇总结果并提交待确认草案。'
WHERE employee_id='ai-butler' AND description IS NULL;

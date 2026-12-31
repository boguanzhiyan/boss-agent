-- 0033：boss_agent_owner_principals 增加显示名（Owner 设置页「修改用户名」）。
-- 登录身份（user_id）不可变：它是所有治理表的外键与审计主体；显示名只是
-- 主用户端展示层，默认回落 user_id。ALTER TABLE ADD COLUMN 对 SQLite 安全
-- （无 CHECK 重写需求），存量行回落 NULL → 读取时以 user_id 兜底。

ALTER TABLE boss_agent_owner_principals ADD COLUMN display_name TEXT;

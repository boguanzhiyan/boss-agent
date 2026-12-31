-- EIP 受控测试实例：只读账号权限收敛（P2 验收："数据库账号本身具备只读约束"）
-- 注意：MYSQL_USER 环境变量创建的账号自带 boss_agent_inventory.* 全权限，
-- 必须 DROP 重建为仅 SELECT，REVOKE 对其通配转义授权形式不生效。
DROP USER IF EXISTS 'boss_agent_readonly'@'%';
CREATE USER 'boss_agent_readonly'@'%' IDENTIFIED BY 'boss-agent-readonly-pass';
GRANT SELECT ON boss_agent_inventory.* TO 'boss_agent_readonly'@'%';
FLUSH PRIVILEGES;

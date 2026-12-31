-- 0057：平台角色枚举 owner → admin | member（ADR-0012 决策 2，OMU-1）
-- boss-agent:rebuild-table
--
-- 背景：0015/0016 对 boss_agent_owner_principals 与 boss_agent_owner_login_sessions 的 role
-- 列写了 CHECK (role IN ('owner'))，SQLite 无法 ALTER 约束，按官方表重建流程
-- 重写（迁移器识别 boss-agent:rebuild-table：关 foreign_keys → 事务内执行 →
-- PRAGMA foreign_key_check → 提交 → 恢复 foreign_keys，同 0027 先例）。
-- T1 对账（04-tasks 附录 A.2）：全库仅这两张表带平台角色 CHECK；0037 的
-- reader/writer 是知识空间成员角色，不在本迁移范围。两表均无触发器、无外键
-- 引用它们（A.2 与开工 grep 双重确认）。
--
-- 回填口径（ADR-0012 决策 2：存量 owner 回填 admin）：旧 CHECK 保证 role 只能
-- 是 'owner'，CASE 显式映射，任何意外值原样保留并由新 CHECK 拒绝使事务回滚。
-- 行数守卫：新旧表 COUNT 不一致即触发临时表 CHECK 失败，整事务回滚（设计 §2.1）。
-- 结构复制：principals 含 0033 增补的 display_name；login_sessions 的
-- idx_owner_login_sessions_principal 索引在重建后补建。

-- 1) boss_agent_owner_principals 重建
CREATE TABLE boss_agent_owner_principals_new (
  tenant_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('admin','member')),
  password_salt BLOB NOT NULL,
  password_hash BLOB NOT NULL,
  must_change INTEGER NOT NULL CHECK (must_change IN (0,1)),
  failed_attempts INTEGER NOT NULL CHECK (failed_attempts >= 0),
  locked_until TEXT,
  disabled INTEGER NOT NULL DEFAULT 0 CHECK (disabled IN (0,1)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  display_name TEXT,
  PRIMARY KEY (tenant_id, user_id)
);

INSERT INTO boss_agent_owner_principals_new
  (tenant_id,user_id,role,password_salt,password_hash,must_change,failed_attempts,
   locked_until,disabled,created_at,updated_at,display_name)
SELECT tenant_id,user_id,
       CASE role WHEN 'owner' THEN 'admin' ELSE role END,
       password_salt,password_hash,must_change,failed_attempts,
       locked_until,disabled,created_at,updated_at,display_name
  FROM boss_agent_owner_principals;

CREATE TEMP TABLE _omu1_principals_count_guard (ok INTEGER NOT NULL CHECK (ok = 1));
INSERT INTO _omu1_principals_count_guard
SELECT CASE WHEN
         (SELECT COUNT(*) FROM boss_agent_owner_principals_new)
         = (SELECT COUNT(*) FROM boss_agent_owner_principals)
       THEN 1 ELSE 0 END;
DROP TABLE _omu1_principals_count_guard;

DROP TABLE boss_agent_owner_principals;
ALTER TABLE boss_agent_owner_principals_new RENAME TO boss_agent_owner_principals;

-- 2) boss_agent_owner_login_sessions 重建
CREATE TABLE boss_agent_owner_login_sessions_new (
  token_hash TEXT PRIMARY KEY,
  session_id TEXT NOT NULL UNIQUE,
  tenant_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('admin','member')),
  csrf_hash TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);

INSERT INTO boss_agent_owner_login_sessions_new
  (token_hash,session_id,tenant_id,user_id,role,csrf_hash,created_at,expires_at)
SELECT token_hash,session_id,tenant_id,user_id,
       CASE role WHEN 'owner' THEN 'admin' ELSE role END,
       csrf_hash,created_at,expires_at
  FROM boss_agent_owner_login_sessions;

CREATE TEMP TABLE _omu1_login_sessions_count_guard (ok INTEGER NOT NULL CHECK (ok = 1));
INSERT INTO _omu1_login_sessions_count_guard
SELECT CASE WHEN
         (SELECT COUNT(*) FROM boss_agent_owner_login_sessions_new)
         = (SELECT COUNT(*) FROM boss_agent_owner_login_sessions)
       THEN 1 ELSE 0 END;
DROP TABLE _omu1_login_sessions_count_guard;

DROP TABLE boss_agent_owner_login_sessions;
ALTER TABLE boss_agent_owner_login_sessions_new RENAME TO boss_agent_owner_login_sessions;

CREATE INDEX IF NOT EXISTS idx_owner_login_sessions_principal
  ON boss_agent_owner_login_sessions(tenant_id, user_id, expires_at);

-- 0006：阶段 F Worker 自动推进——发起者上下文快照
-- create 时持久化调用方的 tenant/subject/permissions/dataScopes，使单实例
-- Worker 能以发起者的数据范围逐步授权执行（系统驱动，不做权限提升）。
-- source/subjectType 等可信入口元数据不持久化：Worker 在开发装配内固定为
-- service 身份；真实 OIDC/系统账号与跨进程委派仍属阶段 G。
ALTER TABLE boss_agent_workflow_intents ADD COLUMN caller_context_json TEXT;

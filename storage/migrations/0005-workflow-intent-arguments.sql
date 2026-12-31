-- 0005：阶段 E 真实只读闭环——意图原始参数持久化
-- create 与 start 是分离的两个请求；参数化只读查询（库存/采购单）需要在 start
-- 物化步骤时取得实际入参。只存规范化 JSON（canonicalize 后），不存任何凭证；
-- 仅用于只读查询入参（plant/materialCode/orderNo 等白名单字段）。
ALTER TABLE boss_agent_workflow_intents ADD COLUMN arguments_json TEXT;

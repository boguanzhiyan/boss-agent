-- 0011：实时推导失败可观察性（H3-2 提交 0；开工门禁前置项）
--
-- ExecutionEntry 每次 tick 提交后同步跑两个实时推导（reconstructed=0）：
-- 步骤 B 类事件推导与审批实体对账。推导抛错时，此前只有每轮一条
-- WORKER_TICK_ERROR（事件键含时间戳不覆盖），无退避、无次数上限、
-- 无持久 gap、重启无记忆。本表持久化"连续失败计数"，支持软阈值告警、
-- 硬阈值停推与人工恢复（resume），详见冻结设计 §3。
--
-- 计数只记录实时路径（reconstructed=0）；重建路径（reconcileAll/recoverGlobal，
-- reconstructed=1）的成功不得清零本表——它只证明重建通道可用。

CREATE TABLE IF NOT EXISTS boss_agent_workflow_derivation_state (
  intent_id            TEXT NOT NULL,
  scope                TEXT NOT NULL CHECK (scope IN ('step-events','approval-reconcile')),
  consecutive_failures INTEGER NOT NULL DEFAULT 1,
  first_failed_at      TEXT NOT NULL,
  last_failed_at       TEXT NOT NULL,
  last_message         TEXT,
  gap_opened           INTEGER NOT NULL DEFAULT 0 CHECK (gap_opened IN (0,1)),
  PRIMARY KEY (intent_id, scope)
);

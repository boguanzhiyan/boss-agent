-- 0040：boss_agent_knowledge_files 补充原始文件名列（K2 W2）。
-- Worker 解析时扩展名判定优先取原始文件名（mime 缺失/不准时兜底），
-- 避免 .pdf 被当 .txt 解析。ALTER 加列非重建迁移。

ALTER TABLE boss_agent_knowledge_files ADD COLUMN filename TEXT NOT NULL DEFAULT '';

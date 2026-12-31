/**
 * W4 阶段 1（L2 审计五件套）：知识领域审计钩子。
 *
 * 设计（v0.2 §七 + W3 遗留 L2 裁决）：
 * - 领域层只依赖本接口（不引 @boss-agent/audit），由装配层桥接到 CapabilityAuditSink
 *   → 同一张 boss_agent_audit_events 表，与 Agent 路径同源。
 * - **space.created / space.member.changed 在领域事务内发射**：审计写失败上抛
 *   → 事务回滚 → 操作不生效（fail-closed：审计缺失期间空间变更不得发生）。
 *   这是"审计先于入口开放"硬门的机制化——未来任何入口（HTTP/Agent 工具）
 *   走 SpaceService 即自动被审计，无入口可绕过。
 * - **search.denied-space 在空间边界拒绝点发射**（get/listJobs 非成员）：
 *   独立成事件便于"越权测试"验收（TOOL_FAILED 混杂所有错误无法精确过滤）。
 *   拒绝永远不因审计写失败变放行——钩子异常只会把拒绝换成更响的错误。
 * - asset.ingested 在 HTTP 边界发射（授权行为），asset.process_failed 由 Worker
 *   写（处理结果事实）——两者不经本接口，见 audit-sink / composition。
 * - 审计记录纪律：只记 ID 锚点与枚举值，不含文档正文、查询原文、凭证。
 */

/** 空间角色或"移除"（null）。 */
export type SpaceMemberChangeRole = 'reader' | 'writer' | null

export interface KnowledgeAuditHook {
  /** 空间创建成功（事务内发射；写失败→回滚→建空间失败）。 */
  spaceCreated(input: { spaceId: string; tenant: string; name: string; subject: string }): void
  /** 空间删除成功（事务内发射；写失败→回滚→删除不生效）。文档级联删除
   * （deletedDocuments 记录物理删除数量，2026-11-22 人类改判）；成员行随空间清空。 */
  spaceDeleted(input: {
    spaceId: string
    tenant: string
    /** 删除前空间名（快照；审计行为发射时空间行已删，name 由删除前读出传入）。 */
    name: string | null
    /** 执行删除的管理主体（持 knowledge:space:admin）。 */
    subject: string
    /** 级联删除的文档数。 */
    deletedDocuments: number
  }): void
  /** 成员授权/改角色/移除（role=null 即移除；事务内发射，语义同上）。 */
  spaceMemberChanged(input: {
    spaceId: string
    tenant: string
    /** 执行本变更的管理主体（持 knowledge:space:admin）。 */
    subject: string
    /** 被变更的成员主体。 */
    targetSubject: string
    role: SpaceMemberChangeRole
  }): void
  /** 空间边界拒绝：主体访问不存在成员资格的空间文档（读路径 get/listJobs）。 */
  searchDeniedSpace(input: { tenant: string; subject: string; documentId: string; spaceId: string }): void
  /**
   * 资产导入事实（W4 L2 批复方案 A）：**业务事务内**发射——写失败上抛→
   * 外层回滚→文档/文件/job 全部不生效（业务与审计原子一致，杜绝
   * "业务已提交、审计缺失"的 503 后不一致窗口）。
   * ingestAsync（异步原始文件入口）与 KnowledgeService.ingest（同步文本入口）
   * 两条路均覆盖。
   */
  assetIngested(input: {
    tenant: string
    subject: string
    documentId: string
    version: number
    jobId: string | null
    reused: boolean
  }): void
}

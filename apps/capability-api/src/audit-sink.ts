import {
  metaToAuditMessage,
  timeOrderedId,
  type AuditEvent,
  type CallerContext,
  type AuthorizationDenyCode,
  BOSS_AGENT_TOOL,
} from '@boss-agent/contracts'
import type { HttpCallMeta } from '@boss-agent/connector-http'
import { AuditService } from '@boss-agent/audit'
import type { BossAgentStorage } from '@boss-agent/storage'

/** capability-api 持久化审计：与 Agent 路径同一张 boss_agent_audit_events 表，零 cordis 直嵌。 */
export class CapabilityAuditSink {
  private readonly audit: AuditService
  constructor(private readonly storage: BossAgentStorage) {
    this.audit = new AuditService(storage)
  }

  /** 授权通过、触达连接器前记录；写失败必须上抛（调用方据此 fail-closed，不发业务请求）。 */
  authorized(input: {
    caller: CallerContext
    toolName: string
    arguments: Record<string, unknown>
    callId: string
    requestId: string
    /** 治理决策元数据（development-plan 2.1）：本次判定的 authzDecisionId/policyVersion。 */
    decision?: { authzDecisionId: string; policyVersion: string }
  }): AuditEvent {
    return this.write({
      kind: 'AUTHORIZED',
      caller: input.caller,
      toolName: input.toolName,
      arguments: input.arguments,
      callId: input.callId,
      requestId: input.requestId,
      decision: input.decision,
    })
  }

  denied(input: {
    caller: CallerContext
    toolName: string
    arguments: Record<string, unknown>
    callId: string
    requestId: string
    denyCode: AuthorizationDenyCode
    reason: string
    /** 治理决策元数据（development-plan 2.1）。 */
    decision?: { authzDecisionId: string; policyVersion: string }
  }): AuditEvent {
    return this.write({
      kind: 'AUTH_DENIED',
      caller: input.caller,
      toolName: input.toolName,
      arguments: input.arguments,
      callId: input.callId,
      requestId: input.requestId,
      denyCode: input.denyCode,
      message: input.reason,
      decision: input.decision,
    })
  }

  succeeded(input: {
    caller: CallerContext
    toolName: string
    arguments: Record<string, unknown>
    callId: string
    requestId: string
    connectorCall: HttpCallMeta
  }): AuditEvent {
    return this.write({
      kind: 'TOOL_SUCCEEDED',
      caller: input.caller,
      toolName: input.toolName,
      arguments: input.arguments,
      callId: input.callId,
      requestId: input.requestId,
      message: metaToAuditMessage(input.connectorCall),
    })
  }

  /** 成功终态（文本消息版）：知识库路由用——无连接器 meta，消息只含 ID 锚点，不含正文。 */
  succeededText(input: {
    caller: CallerContext
    toolName: string
    arguments: Record<string, unknown>
    callId: string
    requestId: string
    message: string
  }): AuditEvent {
    return this.write({
      kind: 'TOOL_SUCCEEDED',
      caller: input.caller,
      toolName: input.toolName,
      arguments: input.arguments,
      callId: input.callId,
      requestId: input.requestId,
      message: input.message,
    })
  }

  failed(input: {
    caller: CallerContext
    toolName: string
    arguments: Record<string, unknown>
    callId: string
    requestId: string
    reason: string
  }): AuditEvent {
    return this.write({
      kind: 'TOOL_FAILED',
      caller: input.caller,
      toolName: input.toolName,
      arguments: input.arguments,
      callId: input.callId,
      requestId: input.requestId,
      message: input.reason,
    })
  }

  /**
   * K2（v0.2 §七）：Worker 侧处理失败事实记录 `knowledge.asset.process_failed`。
   *
   * 与授权事件分工：ingested 在 HTTP 边界（授权行为），process_failed 由 Worker
   * 写（处理结果事实，含 failure_code）——职责分立不破坏"授权在边界"原则。
   * 无 caller（Worker 是系统侧纯计算）；主体记 system-worker。callId 用 job ID
   * 同源生成，保证与 job 行可关联。
   */
  knowledgeAssetProcessFailed(input: {
    jobId: string
    documentId: string
    failureCode: string
    durationMs: number | null
  }): AuditEvent {
    return this.write({
      kind: 'TOOL_FAILED',
      caller: {
        subject: 'system-knowledge-worker',
        tenant: '',
        dataScopes: [],
        permissions: [],
        source: 'trusted-entry',
      },
      toolName: 'knowledge.asset.process_failed',
      arguments: { jobId: input.jobId, documentId: input.documentId, failureCode: input.failureCode },
      callId: `kbjob-${input.jobId}`,
      requestId: null,
      message: `process failed: ${input.failureCode}${input.durationMs != null ? ` (${input.durationMs}ms)` : ''}`,
    })
  }

  /**
   * W4 阶段 1（L2 审计五件套）：`knowledge.space.created`——空间创建事实。
   * 由装配层桥接进领域事务（SpaceService 事务内发射），写失败上抛→事务回滚
   * →建空间不生效（fail-closed：审计缺失期间空间操作不得发生）。
   * arguments 只含 ID/名称锚点，不含成员名单等结果数据。
   */
  knowledgeSpaceCreated(input: {
    spaceId: string
    tenant: string
    name: string
    subject: string
  }): AuditEvent {
    return this.write({
      kind: 'TOOL_SUCCEEDED',
      caller: {
        subject: input.subject,
        tenant: input.tenant,
        dataScopes: [],
        permissions: [],
        source: 'trusted-entry',
      },
      toolName: 'knowledge.space.created',
      arguments: { spaceId: input.spaceId, name: input.name },
      callId: `kbspace-${input.spaceId}`,
      requestId: null,
      message: `space:${input.spaceId}`,
    })
  }

  /**
   * W4 阶段 1（L2）：`knowledge.space.member.changed`——成员授权/改角色/移除
   * 事实。事务内发射（fail-closed 同上）。role=null 即移除。
   */
  /** W5.3 委托权限：专家经 native bridge 调用知识工具时的授权/拒绝审计。
   * subject 保留能力底座执行主体（登录用户），invokerSubject 与 expertInstanceId
   * 作为独立快照锚点；不记查询原文与文档正文。 */
  knowledgeDelegationDecision(input: {
    kind: 'AUTHORIZED' | 'AUTH_DENIED'
    caller: CallerContext
    toolName: string
    arguments: Record<string, unknown>
    callId: string
    requestId: string
    invokerSubject: string
    expertInstanceId: string
    denyCode?: AuthorizationDenyCode
    reason?: string
    decision?: { authzDecisionId: string; policyVersion: string }
  }): AuditEvent {
    return this.write({
      kind: input.kind,
      caller: input.caller,
      toolName: input.toolName,
      arguments: {
        invokerSubject: input.invokerSubject,
        expertInstanceId: input.expertInstanceId,
      },
      callId: input.callId,
      requestId: input.requestId,
      denyCode: input.denyCode,
      message: input.reason ?? `invoker:${input.invokerSubject} expert:${input.expertInstanceId}`,
      decision: input.decision,
    })
  }

  /** `knowledge.space.deleted`——空间删除（2026-11-22 卡片「删除空间」）。
   * 只记 ID/名称快照/级联删除文档数，不含正文与成员明细。 */
  knowledgeSpaceDeleted(input: {
    spaceId: string
    tenant: string
    name: string | null
    subject: string
    deletedDocuments: number
  }): AuditEvent {
    return this.write({
      kind: 'TOOL_SUCCEEDED',
      caller: {
        subject: input.subject,
        tenant: input.tenant,
        dataScopes: [],
        permissions: [],
        source: 'trusted-entry',
      },
      toolName: 'knowledge.space.deleted',
      arguments: { spaceId: input.spaceId, name: input.name, deletedDocuments: input.deletedDocuments },
      callId: `kbspace-del-${input.spaceId}`,
      requestId: null,
      message: `space:${input.spaceId} deleted, documents:${input.deletedDocuments}`,
    })
  }

  knowledgeSpaceMemberChanged(input: {
    spaceId: string
    tenant: string
    subject: string
    targetSubject: string
    role: 'reader' | 'writer' | null
  }): AuditEvent {
    return this.write({
      kind: 'TOOL_SUCCEEDED',
      caller: {
        subject: input.subject,
        tenant: input.tenant,
        dataScopes: [],
        permissions: [],
        source: 'trusted-entry',
      },
      toolName: 'knowledge.space.member.changed',
      arguments: { spaceId: input.spaceId, targetSubject: input.targetSubject, role: input.role ?? 'removed' },
      callId: `kbspace-${input.spaceId}`,
      requestId: null,
      message: `space:${input.spaceId} member:${input.targetSubject} role:${input.role ?? 'removed'}`,
    })
  }

  /**
   * W4 阶段 1（L2）：`knowledge.search.denied-space`——空间边界拒绝
   * （主体访问无成员资格的空间文档）。独立成事件便于"越权测试"验收
   * （v0.2 §七）。只记主体与目标 ID，不记查询原文。
   */
  knowledgeSearchDeniedSpace(input: {
    tenant: string
    subject: string
    documentId: string
    spaceId: string
  }): AuditEvent {
    return this.write({
      kind: 'TOOL_FAILED',
      caller: {
        subject: input.subject,
        tenant: input.tenant,
        dataScopes: [],
        permissions: [],
        source: 'trusted-entry',
      },
      toolName: 'knowledge.search.denied-space',
      arguments: { documentId: input.documentId, spaceId: input.spaceId },
      callId: `kbdeny-${input.documentId}`,
      requestId: null,
      denyCode: 'out-of-scope',
      message: `document:${input.documentId} space:${input.spaceId}`,
    })
  }

  /**
   * W4 阶段 1（L2 批复方案 A）：`knowledge.asset.ingested`——导入事实。
   * 由领域服务（files-service.ingestAsync / knowledge-service.ingest）在
   * **业务事务内**发射：审计写失败→业务整体回滚→文档/文件/job 零行，
   * 业务与审计原子一致（不存在"业务已提交、审计缺失"的 503 不一致窗口）。
   * 本方法在 sink 层无自身事务包裹（inTransaction 时复用外层），嵌套安全性
   * 由 BossAgentStorage.transaction 可重入保证。arguments 只含 ID/version 锚点，
   * 不含文件内容与标题正文。
   */
  knowledgeAssetIngested(input: {
    tenant: string
    subject: string
    documentId: string
    version: number
    jobId: string | null
    reused: boolean
  }): AuditEvent {
    return this.write({
      kind: 'TOOL_SUCCEEDED',
      caller: {
        subject: input.subject,
        tenant: input.tenant,
        dataScopes: [],
        permissions: [],
        source: 'trusted-entry',
      },
      toolName: 'knowledge.asset.ingested',
      arguments: { documentId: input.documentId, version: input.version, reused: input.reused },
      callId: `kbdoc-${input.documentId}`,
      requestId: null,
      message: `document:${input.documentId}#v${input.version}${input.jobId ? ` job:${input.jobId}` : ''}${input.reused ? ' reused' : ''}`,
    })
  }

  close(): void {
    this.storage.close()
  }

  /**
   * 阶段六：管理面读取留痕（02 BR8）。
   *
   * 只记录"主体 + 端点 + 归一化过滤条件"，**不记录结果数据**。
   * message 由调用方预先归一化（白名单参数名 + 枚举/时间窗/标识符），
   * 此处不再做自由文本透传——sanitizeAuditText 只负责长度与字符安全。
   *
   * 写失败由调用方 catch 后 fail-open（02 BR8 书面取舍：可用性优先，
   * 留痕失败本身不构成数据泄露）；本方法照常上抛，与 authorized/denied
   * 的 fail-closed 语义区分开。
   */
  adminRead(input: {
    caller: CallerContext
    toolName: string
    callId: string
    requestId: string
    /** 归一化后的过滤描述（JSON 字符串）；不含结果数据与自由文本原值。 */
    scope: string
    /** 治理决策元数据（development-plan 2.1）。 */
    decision?: { authzDecisionId: string; policyVersion: string }
  }): AuditEvent {
    return this.write({
      kind: 'ADMIN_READ',
      caller: input.caller,
      toolName: input.toolName,
      arguments: {},
      callId: input.callId,
      requestId: input.requestId,
      message: input.scope,
      decision: input.decision,
    })
  }

  private write(entry: {
    kind: AuditEvent['kind']
    caller: CallerContext
    toolName: string
    arguments: Record<string, unknown>
    callId: string
    requestId?: string | null
    denyCode?: AuthorizationDenyCode
    message?: string
    decision?: { authzDecisionId: string; policyVersion: string }
  }): AuditEvent {
    // seq 读取与插入必须在同一事务，避免并发请求撞同一 seq。
    // W4 L2：领域事务内发射（SpaceService 钩子）时复用外层事务——不再嵌套
    // BEGIN；insert 失败仍上抛→外层回滚→操作不生效（fail-closed 语义不变）。
    const append = (tx: Pick<BossAgentStorage, 'prepare'>) =>
      this.audit.append(tx, {
        kind: entry.kind,
        subject: entry.caller.subject,
        tenant: entry.caller.tenant,
        toolName: entry.toolName,
        callId: entry.callId,
        rootCallId: entry.callId,
        sessionId: null,
        denyCode: entry.denyCode ?? null,
        message: entry.message ?? null,
        arguments: entry.arguments,
        snapshotAllowlist: SNAPSHOT_ALLOWLIST,
        requestId: entry.requestId ?? null,
        policyVersion: entry.decision?.policyVersion ?? null,
        authzDecisionId: entry.decision?.authzDecisionId ?? null,
      })
    return this.storage.inTransaction ? append(this.storage) : this.storage.transaction(append)
  }
}

const SNAPSHOT_ALLOWLIST: Record<string, readonly string[]> = {
  boss_agent_query_stock: ['plant', 'materialCode'],
  // W5.3 委托权限：只记 invoker/expert 锚点，不记查询原文、正文或凭据。
  [BOSS_AGENT_TOOL.searchKnowledge]: ['invokerSubject', 'expertInstanceId'],
  [BOSS_AGENT_TOOL.getKnowledgeDocument]: ['invokerSubject', 'expertInstanceId'],
  [BOSS_AGENT_TOOL.ingestKnowledgeDocument]: ['invokerSubject', 'expertInstanceId'],
  [BOSS_AGENT_TOOL.retryKnowledgeJob]: ['invokerSubject', 'expertInstanceId'],
  boss_agent_query_purchase_order: ['orderNo'],
  // W4 L2 审计五件套：只收 ID/枚举锚点字段（无正文/凭证字段——快照纪律由
  // 白名单机制保证：未登记字段一律不落）。
  'knowledge.space.created': ['spaceId', 'name'],
  'knowledge.space.deleted': ['spaceId', 'name', 'deletedDocuments'],
  'knowledge.space.member.changed': ['spaceId', 'targetSubject', 'role'],
  'knowledge.asset.ingested': ['documentId', 'version', 'reused'],
  'knowledge.search.denied-space': ['documentId', 'spaceId'],
  'knowledge.asset.process_failed': ['jobId', 'documentId', 'failureCode'],
}

/** 生成审计 callId（与任务 ID 同源的时间有序 ID）。 */
export function newCallId(): string {
  return timeOrderedId(Date.now())
}

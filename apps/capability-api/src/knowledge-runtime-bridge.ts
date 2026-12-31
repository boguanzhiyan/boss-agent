/**
 * Owner Web 企业知识 W5.3 路线 A：知识四件工具运行时适配器
 * （Owner Gateway internalRuntimeRpc ↔ KnowledgeService/KnowledgeFilesService）。
 *
 * Owner 进程不依赖 @boss-agent/knowledge 具体类（KnowledgeRuntimeService 结构接口）；
 * 本适配器由 capability-api 侧构造（持有同一 SQLite 文件的领域服务与上下文
 * 解析令牌），经 owner-composition 注入 OwnerGateway.services.knowledgeRuntime。
 *
 * 安全边界（与 knowledge-self-join 同构）：
 * - subject/tenant 由 Owner Gateway 从 harness 会话行服务端派生（请求体无身份
 *   输入面——Agent 自带身份的输入面结构性不存在）；
 * - W5.3 委托权限：Gateway 每次重算 `有效权限 = 专家已授予权限 ∩ 登录用户有效权限
 *   ∩ 同租户`，适配器只接受已收敛的 permissions，不自行扩大；审计保留
 *   invokerSubject/expertInstanceId 锚点。
 * - 治理强制点：每一件先走与 HTTP 知识路由同一 GovernanceService（工具级
 *   permission：search→knowledge:search / get→knowledge:read /
 *   ingest·retry→knowledge:ingest），deny 即 AUTH_DENIED 审计 + 抛错；
 * - 领域层二次判定（空间成员谓词 NULL 空间语义）在同一 KnowledgeService
 *   实例内执行——Boss Agent 与 AI 员工/浏览器共用同一实例同一谓词；
 * - withCaller ALS 通道与 HTTP 路由同一机制（撤权即时生效：hasPermission
 *   每次从令牌重解析；空间谓词 SQL 内联）。
 */
import { randomUUID } from 'node:crypto'
import {
  createKnowledgeContext,
  type ContextResolverToken,
  type TrustedKnowledgeContext,
  KnowledgeService,
  KnowledgeFilesService,
} from '@boss-agent/knowledge'
import { GovernanceService } from '@boss-agent/governance'
import type { CallerContextRegistry } from '@boss-agent/identity'
import { BOSS_AGENT_TOOL, type AuthorizationDenyCode, type CallerContext } from '@boss-agent/contracts'
import type { CapabilityAuditSink } from './audit-sink.js'
import type { KnowledgeRuntimeService } from '@boss-agent/owner-web'

export interface KnowledgeRuntimeAdapterDeps {
  registry: CallerContextRegistry
  resolverToken: ContextResolverToken
  knowledge: KnowledgeService
  files: KnowledgeFilesService
  governance: GovernanceService
  audit: CapabilityAuditSink
}

function makeDelegationAudit(deps: KnowledgeRuntimeAdapterDeps) {
  return function withDelegationAudit(
    identity: RuntimeIdentity,
    decision: { permitted: boolean; code?: string; reason?: string; authzDecisionId: string; policyVersion: string },
    toolName: string,
    args: Record<string, unknown>,
    callId: string,
    requestId: string,
  ): void {
    const invokerSubject = identity.invokerSubject
    const expertInstanceId = identity.expertInstanceId
    if (!invokerSubject || !expertInstanceId) {
      throw new Error('delegation-identity-missing')
    }
    const caller: CallerContext = Object.freeze({
      subject: identity.subject,
      tenant: identity.tenant,
      dataScopes: Object.freeze([] as string[]),
      permissions: Object.freeze([...identity.permissions]),
      source: 'trusted-entry' as const,
      subjectType: 'user' as const,
    })
    deps.audit.knowledgeDelegationDecision({
      kind: decision.permitted ? 'AUTHORIZED' : 'AUTH_DENIED',
      caller,
      toolName,
      arguments: args,
      callId,
      requestId,
      invokerSubject,
      expertInstanceId,
      denyCode: decision.permitted ? undefined : ((decision.code ?? 'unauthorized-tool') as AuthorizationDenyCode),
      reason: decision.permitted ? undefined : (decision.reason ?? 'denied'),
      decision: { authzDecisionId: decision.authzDecisionId, policyVersion: decision.policyVersion },
    })
  }
}

interface RuntimeIdentity {
  tenant: string
  subject: string
  permissions: readonly string[]
  invokerSubject?: string
  expertInstanceId?: string
}

export function createKnowledgeRuntimeService(deps: KnowledgeRuntimeAdapterDeps): KnowledgeRuntimeService {
  const withDelegationAudit = makeDelegationAudit(deps)
  /** 治理强制点（与 knowledge-routes 步骤 2/3 同构）：deny → AUTH_DENIED 审计
   * （fail-closed：审计写失败上抛）→ 抛错；permit → AUTHORIZED 审计（与 HTTP
   * 面同口径，触达领域前落行）→ fail-closed。caller 由服务端派生身份构造，
   * source=trusted-entry（骨架验收模式唯一放行来源）。 */
  function authorize(
    identity: RuntimeIdentity,
    toolName: string,
    args: Record<string, unknown>,
  ): void {
    const caller: CallerContext = Object.freeze({
      subject: identity.subject,
      tenant: identity.tenant,
      dataScopes: Object.freeze([] as string[]),
      permissions: Object.freeze([...identity.permissions]),
      source: 'trusted-entry' as const,
      subjectType: 'user' as const,
    })
    const decision = deps.governance.authorize({ caller, toolName, arguments: args })
    const callId = `native-kb-${randomUUID()}`
    const requestId = `native-kb-${randomUUID()}`
    try {
      withDelegationAudit(identity, decision, toolName, args, callId, requestId)
    } catch {
      throw new Error('audit-unavailable')
    }
    if (!decision.permitted) throw new Error(decision.code ?? 'permission-denied')
  }

  /** ALS 请求级身份：与 HTTP 路由同一 withCaller 机制；可信上下文经
   * bindContextResolver 令牌构造（双层防伪造），hasPermission 每次调用从
   * 令牌重解析（撤权即时生效）。 */
  function withContext<T>(identity: RuntimeIdentity, fn: (ctx: TrustedKnowledgeContext) => T): Promise<T> {
    const caller: CallerContext = Object.freeze({
      subject: identity.subject,
      tenant: identity.tenant,
      dataScopes: Object.freeze([] as string[]),
      permissions: Object.freeze([...identity.permissions]),
      source: 'trusted-entry' as const,
      subjectType: 'user' as const,
    })
    return deps.registry.withCaller(caller, () => Promise.resolve(fn(ctxOf())))
  }

  function ctxOf(): TrustedKnowledgeContext {
    return createKnowledgeContext(deps.resolverToken, null)
  }

  return {
    async search(input) {
      authorize(input, BOSS_AGENT_TOOL.searchKnowledge, { queryLength: input.query.length })
      return withContext(input, (ctx) =>
        deps.knowledge.searchHybrid(ctx, {
          query: input.query,
          ...(input.limit !== undefined ? { limit: input.limit } : {}),
          ...(input.spaceId !== undefined ? { spaceId: input.spaceId } : {}),
        }))
    },
    async getDocument(input) {
      authorize(input, BOSS_AGENT_TOOL.getKnowledgeDocument, { documentId: input.documentId })
      return withContext(input, (ctx) => deps.knowledge.get(ctx, input.documentId))
    },
    async ingestDocument(input) {
      authorize(input, BOSS_AGENT_TOOL.ingestKnowledgeDocument, { titleLength: input.title.length, textLength: input.text.length })
      return withContext(input, (ctx) =>
        deps.files.ingestAsync(ctx, {
          title: input.title,
          source: input.source ?? null,
          bytes: new TextEncoder().encode(input.text),
          filename: 'agent-import.txt',
          mime: 'text/plain',
          ...(input.spaceId != null ? { spaceId: input.spaceId } : {}),
        }))
    },
    async retryJob(input) {
      authorize(input, BOSS_AGENT_TOOL.retryKnowledgeJob, { documentId: input.documentId })
      return withContext(input, (ctx) => deps.files.retry(ctx, input.documentId))
    },
  }
}

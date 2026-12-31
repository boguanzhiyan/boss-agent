/**
 * Owner Web 企业知识视图 v2.1 提交 2：自助加入适配层（Owner Gateway ↔ SpaceService）。
 *
 * Owner 进程不依赖 @boss-agent/knowledge 具体类（KnowledgeSpaceSelfService 结构接口）；
 * 本适配器由 capability-api 侧构造（持有同一 SQLite 文件的 SpaceService 与
 * 上下文解析令牌），经 owner-composition 注入 OwnerGateway.services.knowledgeSpaces。
 *
 * 安全边界（v2.1 §0.4 服务端自助边界）：subject 由 Owner Gateway dispatchOwner
 * 服务端派生（principalOf(login).userId，等价 JWT.sub），请求体 subject 无输入面；
 * 本适配器收到的 ctx 即派生结果，转调 SpaceService.setMember 走既有
 * knowledge:space:admin 工具级门 + 事务内 space.member.changed 审计（审计同源）。
 * setMember 的管理语义（任意同租户 subject）不改。
 */
import {
  createKnowledgeContext,
  type ContextResolverToken,
  type TrustedKnowledgeContext,
  SpaceService,
} from '@boss-agent/knowledge'
import type { CallerContextRegistry } from '@boss-agent/identity'
import type { CallerContext } from '@boss-agent/contracts'
import type { KnowledgeSpaceSelfService } from '@boss-agent/owner-web'

export interface SelfJoinAdapterDeps {
  registry: CallerContextRegistry
  resolverToken: ContextResolverToken
  spaces: SpaceService
}

export function createKnowledgeSpaceSelfService(deps: SelfJoinAdapterDeps): KnowledgeSpaceSelfService {
  return {
    async setMemberAs(
      ctx: { tenant: string; subject: string; permissions: readonly string[] },
      spaceId: string,
      role: 'reader' | 'writer',
      transactionGuard?: () => void,
    ): Promise<{ spaceId: string; subject: string; role: 'reader' | 'writer' }> {
      // ALS 请求级身份：ctx 来自 Owner Gateway 服务端派生（登录会话行），不可由
      // 请求体伪造；withCaller 通道与 HTTP 知识路由同一机制。
      const caller: CallerContext = Object.freeze({
        subject: ctx.subject,
        tenant: ctx.tenant,
        dataScopes: Object.freeze([] as string[]),
        permissions: Object.freeze([...ctx.permissions]),
        source: 'trusted-entry' as const,
        subjectType: 'user' as const,
      })
      return deps.registry.withCaller(caller, async () => {
        const knowledgeCtx = createKnowledgeContext(deps.resolverToken, null)
        deps.spaces.setMember(knowledgeCtx, spaceId, ctx.subject, role, transactionGuard)
        return { spaceId, subject: ctx.subject, role }
      })
    },
  }
}

// TrustedKnowledgeContext 仅用于文档意图标注（setMember 参数类型经 SpaceService 推断）。
export type { TrustedKnowledgeContext }

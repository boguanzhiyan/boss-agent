/**
 * 可信调用上下文（模式照抄 domains/supply-chain/src/context.ts，双层防伪造）：
 * 令牌必须由 bindContextResolver 产出（TRUSTED_TOKENS 打标），产出的上下文
 * 再入 TRUSTED_CTX；纯结构对象无法满足任一层。
 * K1 无文档 ACL：无 allowedPlants/dataScopes 字段，权限判定只有工具级 hasPermission。
 */
import type { CallerContext } from '@boss-agent/contracts'
import type { CallerContextRegistry } from '@boss-agent/identity'

export interface TrustedKnowledgeContext {
  readonly tenant: string
  readonly subject: string
  hasPermission(permission: string): boolean
}

export class KnowledgeContextError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'KnowledgeContextError'
  }
}

const TRUSTED_CTX = new WeakSet<object>()
const TRUSTED_TOKENS = new WeakSet<object>()

export interface ContextResolverToken {
  resolve(sessionId: string | null): CallerContext | undefined
}

export function bindContextResolver(registry: CallerContextRegistry): ContextResolverToken {
  const token: ContextResolverToken = {
    resolve(sessionId) {
      return registry.resolve(sessionId ?? undefined)
    },
  }
  TRUSTED_TOKENS.add(token as object)
  return token
}

export function createKnowledgeContext(token: ContextResolverToken, sessionId: string | null): TrustedKnowledgeContext {
  if (!TRUSTED_TOKENS.has(token as object)) {
    throw new KnowledgeContextError('拒绝非可信来源的解析令牌')
  }
  const caller = token.resolve(sessionId)
  if (caller === undefined) {
    throw new KnowledgeContextError('无法解析可信调用主体，拒绝构造上下文')
  }
  const ctx: TrustedKnowledgeContext = {
    tenant: caller.tenant,
    subject: caller.subject,
    hasPermission(permission: string) {
      // 每次从令牌重新解析当前权限，撤权在下次调用生效。
      const current = token.resolve(sessionId)
      return current?.permissions.includes(permission) ?? false
    },
  }
  TRUSTED_CTX.add(ctx as object)
  return ctx
}

export function assertTrusted(ctx: unknown): asserts ctx is TrustedKnowledgeContext {
  if (ctx === null || typeof ctx !== 'object' || !TRUSTED_CTX.has(ctx as object)) {
    throw new KnowledgeContextError('拒绝非可信来源的调用上下文')
  }
}

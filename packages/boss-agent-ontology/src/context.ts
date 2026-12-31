/**
 * 可信调用上下文（模式照抄 boss-agent-knowledge/src/context.ts，双层防伪造）：
 * 令牌必须由 bindContextResolver 产出（TRUSTED_TOKENS 打标），产出的上下文
 * 再入 TRUSTED_CTX；纯结构对象无法满足任一层。
 * Ontology 权限判定为工具级现判（每次从令牌重解析，撤权即时生效）：
 *   ontology:read / ontology:propose / ontology:validate / ontology:publish
 */
import type { CallerContext } from '@boss-agent/contracts'
import type { CallerContextRegistry } from '@boss-agent/identity'

export interface TrustedOntologyContext {
  readonly tenant: string
  readonly subject: string
  hasPermission(permission: string): boolean
}

export class OntologyContextError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'OntologyContextError'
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

export function createOntologyContext(token: ContextResolverToken, sessionId: string | null): TrustedOntologyContext {
  if (!TRUSTED_TOKENS.has(token as object)) {
    throw new OntologyContextError('拒绝非可信来源的解析令牌')
  }
  const caller = token.resolve(sessionId)
  if (caller === undefined) {
    throw new OntologyContextError('无法解析可信调用主体，拒绝构造上下文')
  }
  const ctx: TrustedOntologyContext = {
    tenant: caller.tenant,
    subject: caller.subject,
    hasPermission(permission: string) {
      const current = token.resolve(sessionId)
      return current?.permissions.includes(permission) ?? false
    },
  }
  TRUSTED_CTX.add(ctx as object)
  return ctx
}

export function assertTrusted(ctx: unknown): asserts ctx is TrustedOntologyContext {
  if (ctx === null || typeof ctx !== 'object' || !TRUSTED_CTX.has(ctx as object)) {
    throw new OntologyContextError('拒绝非可信来源的调用上下文')
  }
}

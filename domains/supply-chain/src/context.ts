import type { CallerContext } from '@boss-agent/contracts'
import type { CallerContextRegistry } from '@boss-agent/identity'

/**
 * 可信调用上下文：只能由模块内工厂经"打标的可信令牌"产生，运行时 WeakSet 校验。
 * 双层防伪造：令牌必须由 bindContextResolver 产出（TRUSTED_TOKENS 打标），
 * 产出的上下文再入 TRUSTED_CTX；纯结构对象无法满足任一层。
 */
export type ConnectorExecutionMode = 'service_account' | 'user_delegation'

export interface TrustedConnectorContext {
  readonly tenant: string
  /** 调用主体标识（与 CallerContext.subject 一致），供审计与未来用户委派使用。 */
  readonly subject: string
  readonly allowedPlants: readonly string[]
  hasPermission(permission: string): boolean
  /**
   * 下游执行模式：一期固定 service_account（连接器服务账号 + 底座数据范围强执行）；
   * M4b 用户委派时由工厂按 caller.delegation 产出 user_delegation（权限取交集）。
   */
  readonly executionMode: ConnectorExecutionMode
  readonly sourceSessionId: string | null
}

export class ConnectorContextError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ConnectorContextError'
  }
}

const TRUSTED_CTX = new WeakSet<object>()
const TRUSTED_TOKENS = new WeakSet<object>()

/**
 * 解析令牌类型对外可见（结构），但其合法实例只能来自 bindContextResolver。
 * 构造器不导出，调用方无法手工 new；且 createConnectorContext 用 WeakSet 验真。
 */
export interface ContextResolverToken {
  resolve(sessionId: string | null): CallerContext | undefined
}

/**
 * 适配层用可信注册表构造解析令牌（唯一入口）。
 * 令牌对象在模块内 WeakSet 打标；普通对象即使结构相同也不被工厂接受。
 */
export function bindContextResolver(registry: CallerContextRegistry): ContextResolverToken {
  const token: ContextResolverToken = {
    resolve(sessionId) {
      return registry.resolve(sessionId ?? undefined)
    },
  }
  TRUSTED_TOKENS.add(token as object)
  return token
}

export function createConnectorContext(
  token: ContextResolverToken,
  sessionId: string | null,
): TrustedConnectorContext {
  if (!TRUSTED_TOKENS.has(token as object)) {
    throw new ConnectorContextError('拒绝非可信来源的解析令牌')
  }
  const caller = token.resolve(sessionId)
  if (caller === undefined) {
    throw new ConnectorContextError('无法解析可信调用主体，拒绝构造上下文')
  }
  const ctx: TrustedConnectorContext = {
    tenant: caller.tenant,
    subject: caller.subject,
    allowedPlants: Object.freeze([...caller.dataScopes]),
    executionMode: caller.delegation ? 'user_delegation' : 'service_account',
    sourceSessionId: sessionId,
    hasPermission(permission: string) {
      // 每次都从令牌重新解析当前权限，撤权在下次调用生效；本次使用解析时快照。
      const current = token.resolve(sessionId)
      return current?.permissions.includes(permission) ?? false
    },
  }
  TRUSTED_CTX.add(ctx as object)
  return ctx
}

export function assertTrusted(ctx: unknown): asserts ctx is TrustedConnectorContext {
  if (ctx === null || typeof ctx !== 'object' || !TRUSTED_CTX.has(ctx as object)) {
    throw new ConnectorContextError('拒绝非可信来源的调用上下文')
  }
}

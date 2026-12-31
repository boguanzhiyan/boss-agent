/**
 * 逐请求授权重算语义。
 *
 * 从演示 AuthorizationResolver 的绑定校验、allow 不缓存和传输异常 fail-closed 语义抽取，
 * 绑定到 Gateway Connect 的用户上下文/凭据分域。这里不实现 HTTP 端点、不缓存票据、
 * 不接触明文凭据，也不形成第二套生产授权入口。
 */

import { canonicalHash } from './ids.js'
import {
  CONNECT_CREDENTIAL_DOMAIN,
  type ConnectError,
  type ConnectErrorCode,
  type ConnectGatewayEnvelope,
  type ConnectInstanceCredentialRef,
  type TrustedUserContextInput,
} from './gateway-connect.js'

export type AuthorizationVerdict = 'allow' | 'deny' | 'unavailable'

export interface AuthorizationBinding {
  readonly turnRequestId: string
  readonly requestId: string
  readonly instanceCredentialRef: ConnectInstanceCredentialRef
  readonly userSessionId: string
  readonly tenantId: string
  readonly userId: string
  /** 由 Gateway/治理服务按最终用户身份解析；禁止来自连接码、实例 Token 或模型参数。 */
  readonly dataScopes: readonly string[]
  readonly permissions: readonly string[]
  readonly policyVersion: string
  readonly policyDigest: string
  readonly operation: string
  readonly argumentsHash: string
  readonly expiresAt: number
}

export interface AuthorizationEvidence {
  readonly authzDecisionId: string
  readonly policyVersion: string
  readonly evaluatedAt: number
  readonly bindingHash: string
  readonly verdict: AuthorizationVerdict
}

export type AuthorizationPolicyResolver = (binding: AuthorizationBinding) => Promise<AuthorizationVerdict> | AuthorizationVerdict

export interface RecomputeAuthorizationInput {
  readonly envelope: ConnectGatewayEnvelope
  readonly expiresAt: number
  readonly now: number
  readonly policyVersion: string
  readonly policyDigest: string
  readonly argumentsHash: string
  readonly resolve: AuthorizationPolicyResolver
  /** 由调用方注入每次重算的唯一决策 ID；无随机、无时钟、无缓存。 */
  readonly decisionId: string
  /** 由 Gateway 注入的实例认证结果；实例 Token 只在 Gateway 有效。 */
  readonly instanceAuthenticated: boolean
  readonly instanceTenantId: string
  /** 用户会话认证与按用户解析的范围/权限；不得从原始请求体复制。 */
  readonly trustedUserContext: TrustedUserContextInput
}

export type RecomputeAuthorizationResult =
  | { readonly verdict: 'allow'; readonly evidence: AuthorizationEvidence; readonly zeroOutboundCalls: true }
  | { readonly verdict: 'deny' | 'unavailable'; readonly error: ConnectError; readonly evidence: AuthorizationEvidence; readonly zeroOutboundCalls: true }

export class AuthorizationRecomputeError extends Error {
  constructor(readonly code: ConnectError['error']['code']) {
    super(code)
    this.name = 'AuthorizationRecomputeError'
  }
}

function isTrustedUserContext(value: TrustedUserContextInput['userContext']): boolean {
  return typeof value.tenantId === 'string' && value.tenantId.length > 0 && value.tenantId.length <= 256
    && typeof value.userId === 'string' && value.userId.length > 0 && value.userId.length <= 256
    && Array.isArray(value.dataScopes) && value.dataScopes.length > 0
    && value.dataScopes.every(scope => typeof scope === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(scope))
    && Array.isArray(value.permissions)
    && value.permissions.every(permission => typeof permission === 'string' && permission.length > 0 && permission.length <= 256)
}

function deny(code: ConnectErrorCode | 'invalid-gateway-envelope', message: string): ConnectError {
  return Object.freeze({
    error: Object.freeze({
      code, message,
    }),
  }) as ConnectError
}

/** fail-closed 路径本身不得因异常 payload 的循环引用/不可序列化值而抛出。 */
function safeBindingHash(envelope: ConnectGatewayEnvelope, now: number, decisionId: string): string {
  try {
    return canonicalHash({ envelope, now })
  } catch {
    return canonicalHash({ now, decisionId, turnRequestId: envelope.turnRequestId, requestId: envelope.requestId })
  }
}

function bindingFromEnvelope(input: RecomputeAuthorizationInput): AuthorizationBinding {
  const envelope = input.envelope
  const trusted = input.trustedUserContext
  if (envelope.instanceCredentialRef.domain !== CONNECT_CREDENTIAL_DOMAIN) {
    throw new AuthorizationRecomputeError('instance-credential-invalid')
  }
  if (!input.instanceAuthenticated) throw new AuthorizationRecomputeError('instance-credential-invalid')
  if (trusted.userSessionAuthenticated !== true) throw new AuthorizationRecomputeError('user-session-required')
  if (!isTrustedUserContext(trusted.userContext)) {
    throw new AuthorizationRecomputeError('user-context-missing')
  }
  if (input.instanceTenantId !== trusted.userContext.tenantId) throw new AuthorizationRecomputeError('tenant-mismatch')
  if (!Number.isSafeInteger(input.now) || !Number.isSafeInteger(input.expiresAt) || input.now >= input.expiresAt) {
    throw new AuthorizationRecomputeError('user-session-required')
  }
  if (!/^[A-Za-z0-9._-]{1,128}$/.test(input.policyVersion) || !/^[a-f0-9]{64}$/.test(input.policyDigest)
    || !/^[a-f0-9]{64}$/.test(input.argumentsHash) || !/^[A-Za-z0-9_-]{8,128}$/.test(input.decisionId)) {
    throw new AuthorizationRecomputeError('authorization-unavailable')
  }
  return Object.freeze({
    turnRequestId: envelope.turnRequestId,
    requestId: envelope.requestId,
    instanceCredentialRef: Object.freeze({ domain: CONNECT_CREDENTIAL_DOMAIN, ref: envelope.instanceCredentialRef.ref }),
    userSessionId: envelope.userSessionId,
    tenantId: trusted.userContext.tenantId,
    userId: trusted.userContext.userId,
    dataScopes: Object.freeze([...trusted.userContext.dataScopes]),
    permissions: Object.freeze([...trusted.userContext.permissions]),
    policyVersion: input.policyVersion,
    policyDigest: input.policyDigest,
    operation: envelope.operation,
    argumentsHash: input.argumentsHash,
    expiresAt: input.expiresAt,
  })
}

/**
 * 每次请求重新计算，不读取任何历史 allow 结果。
 * 传输/解析/超时/未授权异常统一 deny，绝不返回可复用 allow；无业务外呼。
 */
export async function recomputeAuthorization(input: RecomputeAuthorizationInput): Promise<RecomputeAuthorizationResult> {
  let binding: AuthorizationBinding
  try {
    binding = bindingFromEnvelope(input)
  } catch (error) {
    const code = error instanceof AuthorizationRecomputeError ? error.code : 'authorization-unavailable'
    const bindingHash = safeBindingHash(input.envelope, input.now, input.decisionId)
    const evidence = Object.freeze({
      authzDecisionId: input.decisionId, policyVersion: input.policyVersion,
      evaluatedAt: input.now, bindingHash, verdict: 'unavailable' as const,
    })
    return { verdict: 'unavailable', error: deny(code as ConnectErrorCode, '授权绑定不可用，fail-closed'), evidence, zeroOutboundCalls: true }
  }
  const bindingHash = canonicalHash(binding)
  const makeEvidence = (verdict: AuthorizationVerdict): AuthorizationEvidence => Object.freeze({
    authzDecisionId: input.decisionId,
    policyVersion: binding.policyVersion,
    evaluatedAt: input.now,
    bindingHash,
    verdict,
  })
  let verdict: AuthorizationVerdict
  try {
    verdict = await input.resolve(binding)
  } catch {
    verdict = 'unavailable'
  }
  if (verdict === 'allow') return { verdict, evidence: makeEvidence('allow'), zeroOutboundCalls: true }
  if (verdict === 'unavailable') {
    return { verdict, error: deny('authorization-unavailable', '授权服务不可用，fail-closed'), evidence: makeEvidence('unavailable'), zeroOutboundCalls: true }
  }
  return { verdict: 'deny', error: deny('authorization-denied', '当前用户、绑定或策略不允许执行'), evidence: makeEvidence('deny'), zeroOutboundCalls: true }
}

/** 纯绑定比较：用于判断晚到判定是否属于同一请求，不用于跳过重算。 */
export function isSameAuthorizationBinding(a: AuthorizationEvidence, b: AuthorizationEvidence): boolean {
  return a.bindingHash === b.bindingHash && a.policyVersion === b.policyVersion
}

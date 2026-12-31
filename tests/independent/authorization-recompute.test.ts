import { describe, expect, it, vi } from 'vitest'
import {
  isSameAuthorizationBinding,
  recomputeAuthorization,
  validateGatewayEnvelope,
  type RecomputeAuthorizationInput,
  type TrustedUserContextInput,
} from '@boss-agent/contracts'

const range = { supported: ['1.0'], current: '1.0' } as const
const digest = 'a'.repeat(64)
const argsHash = 'b'.repeat(64)
const trusted: TrustedUserContextInput = Object.freeze({
  userSessionAuthenticated: true,
  userContext: Object.freeze({ tenantId: 'tenant-a', userId: 'employee-a', dataScopes: ['F01'], permissions: ['stock:read'] }),
  scopeField: 'plant',
})

function envelope(overrides: Record<string, unknown> = {}) {
  return {
    bossAgentApiVersion: '1.0', turnRequestId: 'turn_request_0001', requestId: 'request_00000001',
    callId: 'call_00000001', instanceCredentialRef: { domain: 'connect-instance', ref: 'connect_ref_0001' },
    userSessionId: 'user_session_0001',
    operation: 'queryStock',
    ...overrides,
  }
}

function input(overrides: Partial<RecomputeAuthorizationInput> = {}, candidate = envelope()): RecomputeAuthorizationInput {
  const parsed = validateGatewayEnvelope(candidate, range)
  if (!parsed.ok) throw new Error('fixture envelope invalid')
  return {
    envelope: parsed.envelope,
    expiresAt: 2000,
    now: 1000,
    policyVersion: 'policy-1',
    policyDigest: digest,
    argumentsHash: argsHash,
    resolve: () => 'allow',
    decisionId: 'authz_decision_0001',
    instanceAuthenticated: true,
    instanceTenantId: 'tenant-a',
    trustedUserContext: trusted,
    ...overrides,
  }
}

describe('逐请求授权重算语义', () => {
  it('允许请求使用用户 DataScope、策略版本和绑定摘要生成新决策证据', async () => {
    const spy = vi.fn(() => 'allow' as const)
    const result = await recomputeAuthorization(input({ resolve: spy }))
    expect(result.verdict).toBe('allow')
    expect(result.zeroOutboundCalls).toBe(true)
    expect(result.evidence.authzDecisionId).toBe('authz_decision_0001')
    expect(result.evidence.policyVersion).toBe('policy-1')
    expect(result.evidence.bindingHash).toMatch(/^[a-f0-9]{64}$/)
    expect(spy).toHaveBeenCalledTimes(1)
    const binding = spy.mock.calls[0]![0]
    expect(binding.dataScopes).toEqual(['F01'])
    expect(binding.permissions).toEqual(['stock:read'])
    expect(Object.isFrozen(binding.dataScopes)).toBe(true)
  })

  it('每次重算都调用 resolver；新决策 ID 不同，绑定相同也不能复用 allow', async () => {
    const spy = vi.fn(() => 'allow' as const)
    const first = await recomputeAuthorization(input({ resolve: spy }))
    const second = await recomputeAuthorization(input({ resolve: spy, decisionId: 'authz_decision_0002' }))
    expect(spy).toHaveBeenCalledTimes(2)
    expect(first.evidence.authzDecisionId).not.toBe(second.evidence.authzDecisionId)
    expect(isSameAuthorizationBinding(first.evidence, second.evidence)).toBe(true)
    expect(isSameAuthorizationBinding(first.evidence, { ...second.evidence, policyVersion: 'policy-2' })).toBe(false)
  })

  it('连接码有效但用户未登录时，Gateway 信封本身必须拒绝', () => {
    expect(validateGatewayEnvelope({ ...envelope(), userSessionId: '' }, range).ok).toBe(false)
  })

  it.each([
    ['实例未认证', { instanceAuthenticated: false }, 'instance-credential-invalid'],
    ['用户会话未认证', { trustedUserContext: { ...trusted, userSessionAuthenticated: false } }, 'user-session-required'],
    ['可信用户上下文缺 DataScope', { trustedUserContext: { ...trusted, userContext: { ...trusted.userContext, dataScopes: [] } } }, 'user-context-missing'],
    ['实例租户跨租户', { instanceTenantId: 'tenant-b' }, 'tenant-mismatch'],
    ['会话已过期', { now: 2000 }, 'user-session-required'],
    ['策略摘要非法', { policyDigest: 'not-a-digest' }, 'authorization-unavailable'],
  ])('%s 时 fail-closed', async (_label, override, code) => {
    const candidate = input(override as Partial<RecomputeAuthorizationInput>)
    const result = await recomputeAuthorization(candidate)
    expect(result.verdict === 'allow').toBe(false)
    expect(result.zeroOutboundCalls).toBe(true)
    if (result.verdict !== 'allow') expect(result.error.error.code).toBe(code)
  })

  it('用户身份、策略、参数、请求或会话绑定变化生成不同绑定摘要', async () => {
    const hashes: string[] = []
    const spy = vi.fn((binding: { readonly userId: string }) => {
      hashes.push(binding.userId)
      return 'allow' as const
    })
    const base = await recomputeAuthorization(input({ resolve: spy as never }))
    const variants = [
      input({ resolve: () => 'allow', trustedUserContext: { ...trusted, userContext: { ...trusted.userContext, userId: 'employee-b' } } }),
      input({ resolve: () => 'allow', policyVersion: 'policy-2' }),
      input({ resolve: () => 'allow', argumentsHash: 'c'.repeat(64) }),
      input({ resolve: () => 'allow' }, envelope({ requestId: 'request_00000002' })),
      input({ resolve: () => 'allow' }, envelope({ userSessionId: 'user_session_0002' })),
    ]
    const seen = new Set([base.evidence.bindingHash])
    for (const variant of variants) {
      const result = await recomputeAuthorization(variant)
      expect(result.verdict).toBe('allow')
      expect(seen.has(result.evidence.bindingHash)).toBe(false)
      seen.add(result.evidence.bindingHash)
    }
  })

  it('allow 缓存重放、超时、乱序晚到或授权服务异常均不产生可用 allow', async () => {
    for (const resolver of [
      () => { throw new Error('transport failure') },
      async () => { throw new Error('timeout') },
      () => 'unavailable' as const,
      () => 'deny' as const,
      () => 'cached-allow' as never,
    ]) {
      const result = await recomputeAuthorization(input({ resolve: resolver }))
      expect(result.verdict === 'allow').toBe(false)
      expect(result.zeroOutboundCalls).toBe(true)
      if (result.verdict !== 'allow') expect(['authorization-unavailable', 'authorization-denied']).toContain(result.error.error.code)
    }
  })

  it('DataScope 空或非法、请求体伪造用户上下文和凭据跨域一律拒绝', async () => {
    const invalidScope = await recomputeAuthorization(input({
      trustedUserContext: { ...trusted, userContext: { ...trusted.userContext, dataScopes: [] } },
    }))
    expect(invalidScope.verdict).not.toBe('allow')
    const crossDomain = validateGatewayEnvelope(envelope({ instanceCredentialRef: { domain: 'data-source', ref: 'connect_ref_0001' } }), range)
    expect(crossDomain.ok).toBe(false)
    const forged = validateGatewayEnvelope(envelope({
      userContext: { tenantId: 'tenant-a', userId: 'employee-a', dataScopes: [1], permissions: [] },
    }), range)
    expect(forged.ok).toBe(false)
  })

  it('原始信封里客户端自报的 DataScope 不能覆盖 Gateway 可信上下文', async () => {
    const spy = vi.fn(() => 'allow' as const)
    const raw = validateGatewayEnvelope(envelope({
      userContext: { tenantId: 'tenant-a', userId: 'employee-a', dataScopes: ['F02'], permissions: ['stock:write'] },
    }), range)
    expect(raw.ok).toBe(false)
    const result = await recomputeAuthorization(input({ resolve: spy }))
    expect(result.verdict).toBe('allow')
    expect(spy.mock.calls[0]![0].dataScopes).toEqual(['F01'])
    expect(spy.mock.calls[0]![0].permissions).toEqual(['stock:read'])
  })
})

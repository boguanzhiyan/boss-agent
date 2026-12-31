import { describe, expect, it } from 'vitest'
import { principalToCallerContext, type AuthenticatedPrincipal } from '@boss-agent/authn'

function principal(overrides: Partial<AuthenticatedPrincipal> = {}): AuthenticatedPrincipal {
  return {
    subject: 'emp-1',
    tenant: 't-dev',
    subjectType: 'user',
    roles: ['buyer'],
    permissions: ['stock:read'],
    dataScopes: ['F01'],
    origin: { type: 'workbench-jwt', clientId: 'wb-1' },
    authContext: { issuer: 'iss', authenticatedAt: '2026-10-15T00:00:00.000Z', authMethod: 'workbench-jwt' },
    ...overrides,
  }
}

describe('principalToCallerContext', () => {
  it('source 恒为 trusted-entry，origin/authContext 透传', () => {
    const caller = principalToCallerContext(principal())
    expect(caller.source).toBe('trusted-entry')
    expect(caller.subject).toBe('emp-1')
    expect(caller.caller).toEqual({ type: 'workbench-jwt', clientId: 'wb-1' })
    expect(caller.authContext?.authMethod).toBe('workbench-jwt')
    expect(caller.subjectType).toBe('user')
  })

  it('数组做冻结拷贝：事后修改 principal 不污染已生成身份', () => {
    const p = principal()
    const caller = principalToCallerContext(p)
    expect(Object.isFrozen(caller.dataScopes)).toBe(true)
    expect(Object.isFrozen(caller.permissions)).toBe(true)
    expect(Object.isFrozen(caller.roles ?? [])).toBe(true)
    // 不同实例
    expect(caller.dataScopes).not.toBe(p.dataScopes)
  })
})

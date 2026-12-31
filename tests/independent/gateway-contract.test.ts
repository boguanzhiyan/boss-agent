import { describe, expect, it } from 'vitest'
import {
  CONNECT_CREDENTIAL_DOMAIN,
  CONNECT_TOOL_ENDPOINTS,
  validateConnectState,
  validateConnectVersion,
  validateGatewayEnvelope,
} from '@boss-agent/contracts'

const range = { supported: ['1.0'], current: '1.0' } as const

function envelope(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    bossAgentApiVersion: '1.0',
    turnRequestId: 'turn_request_0001',
    requestId: 'request_00000001',
    callId: 'call_00000001',
    instanceCredentialRef: { domain: CONNECT_CREDENTIAL_DOMAIN, ref: 'connect_ref_0001' },
    userSessionId: 'user_session_0001',
    operation: 'queryStock',
    ...overrides,
  }
}

describe('Gateway Connect 契约基线', () => {
  it('暴露配对/轮换/工具端点，但不隐含运行时路由', () => {
    expect(CONNECT_TOOL_ENDPOINTS.pair).toBe('/boss-agent/connect/v1/pair')
    expect(CONNECT_TOOL_ENDPOINTS.rotate).toBe('/boss-agent/connect/v1/rotate')
    expect(CONNECT_TOOL_ENDPOINTS.invokeTool).toContain(':name')
  })

  it('只接受已声明的 bossAgentApiVersion，不兼容时给出升级引导', () => {
    expect(validateConnectVersion('1.0', range)).toEqual({ compatible: true, version: '1.0' })
    const incompatible = validateConnectVersion('9.9', range)
    expect(incompatible.compatible).toBe(false)
    if (!incompatible.compatible) {
      expect(incompatible.error.error.code).toBe('version-unsupported')
      expect(incompatible.error.error.upgradeHint).toContain('升级')
    }
  })

  it('接受实例凭据引用，拒绝请求体自带的最终用户上下文', () => {
    const result = validateGatewayEnvelope(envelope(), range)
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.envelope.instanceCredentialRef.domain).toBe(CONNECT_CREDENTIAL_DOMAIN)
      expect(Object.hasOwn(result.envelope, 'userContext')).toBe(false)
    }
    const forged = validateGatewayEnvelope(envelope({
      userContext: { tenantId: 'tenant-a', userId: 'employee-b', dataScopes: ['F02'], permissions: ['stock:write'] },
    }), range)
    expect(forged.ok).toBe(false)
  })

  it.each([
    ['跨域凭据', { instanceCredentialRef: { domain: 'data-source', ref: 'connect_ref_0001' } }],
    ['缺用户会话', { userSessionId: '' }],
    ['缺 turnRequestId', { turnRequestId: undefined }],
    ['伪造超短 callId', { callId: 'x' }],
    ['请求体伪造用户上下文', { userContext: { tenantId: 'tenant-a', userId: 'employee-a', dataScopes: ['F01'], permissions: [] } }],
    ['非法版本', { bossAgentApiVersion: 'unsupported/version' }],
    ['凭据引用格式非法', { instanceCredentialRef: { domain: CONNECT_CREDENTIAL_DOMAIN, ref: 'bad' } }],
  ])('拒绝 %s', (_label, override) => {
    const result = validateGatewayEnvelope(envelope(override as Record<string, unknown>), range)
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(['invalid-gateway-envelope', 'version-unsupported']).toContain(result.error.error.code)
    }
  })

  it('S0–S3 状态矩阵强制零网络、配对顺序、登录与工具注册时机', () => {
    expect(validateConnectState({ state: 'S0', userLoggedIn: false, networkRequest: 'none', businessToolsRegistered: false })).toEqual([])
    expect(validateConnectState({ state: 'S1', userLoggedIn: false, networkRequest: 'probe', businessToolsRegistered: false })).toEqual([])
    expect(validateConnectState({ state: 'S2', userLoggedIn: false, networkRequest: 'pair', businessToolsRegistered: false })).toEqual([])
    expect(validateConnectState({ state: 'S3', userLoggedIn: true, networkRequest: 'business', businessToolsRegistered: true })).toEqual([])
    expect(validateConnectState({ state: 'S0', userLoggedIn: false, networkRequest: 'business', businessToolsRegistered: false }).length).toBeGreaterThan(0)
    expect(validateConnectState({ state: 'S2', userLoggedIn: false, networkRequest: 'pair', businessToolsRegistered: true }).length).toBeGreaterThan(0)
    expect(validateConnectState({ state: 'S3', userLoggedIn: false, networkRequest: 'business', businessToolsRegistered: true }).length).toBeGreaterThan(0)
  })
})

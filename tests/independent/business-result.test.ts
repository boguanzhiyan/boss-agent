import { describe, expect, it } from 'vitest'
import {
  BUSINESS_RESULT_KEYS,
  BUSINESS_RESULT_SOURCE,
  DEMONSTRATION_DATA_LABEL,
  DEMONSTRATION_RESULT_SOURCE,
  businessResultContext,
  createBusinessAuditRecord,
  deriveTurnOutcome,
  isAuditedBusinessResult,
  parseBusinessResult,
  parseDemonstrationResult,
  validateGatewayEnvelope,
  type BusinessResultContext,
  type TrustedUserContextInput,
} from '@boss-agent/contracts'

const range = { supported: ['1.0'], current: '1.0' } as const
const trusted: TrustedUserContextInput = Object.freeze({
  userSessionAuthenticated: true,
  userContext: Object.freeze({ tenantId: 'tenant-a', userId: 'employee-a', dataScopes: ['F01'], permissions: ['stock:read'] }),
  scopeField: 'plant',
})
const evidenceBinding = Object.freeze({ authzDecisionId: 'authz_decision_0001', policyVersion: 'policy-1' })
const context: BusinessResultContext = Object.freeze({
  bossAgentApiVersion: '1.0', turnRequestId: 'turn_request_0001', requestId: 'request_00000001',
  callId: 'call_00000001', userSessionId: 'user_session_0001', tenantId: 'tenant-a', userId: 'employee-a',
  dataScopes: Object.freeze(['F01']), permissions: Object.freeze(['stock:read']),
  authzDecisionId: evidenceBinding.authzDecisionId, policyVersion: evidenceBinding.policyVersion,
  scopeField: 'plant',
})

function envelope() {
  return {
    bossAgentApiVersion: '1.0', turnRequestId: context.turnRequestId, requestId: context.requestId,
    callId: context.callId, instanceCredentialRef: { domain: 'connect-instance', ref: 'connect_ref_0001' },
    userSessionId: context.userSessionId,
    operation: 'queryStock',
  }
}

function result(overrides: Record<string, unknown> = {}) {
  return {
    kind: 'business-result', type: 'stock', status: 'succeeded', data: { plant: 'F01', quantity: 42 },
    source: BUSINESS_RESULT_SOURCE, dataTimestamp: '2026-11-14T08:00:00.000Z', filters: { plant: 'F01' },
    requestId: context.requestId, turnRequestId: context.turnRequestId,
    evidence: {
      callId: context.callId, toolName: 'boss_agent_query_stock', sourceRef: 'inventory.stock',
      authzDecisionId: 'authz_decision_0001', policyVersion: 'policy-1',
      connectorCall: { connector: 'erp-readonly', outcome: 'succeeded', httpStatus: 200, durationMs: 12, attempts: 1, retried: false },
    },
    statement: { facts: ['F01 库存 42'], inferences: [], assumptions: [], recommendations: [] },
    error: null,
    ...overrides,
  }
}

describe('业务结果/证据契约', () => {
  it('从 Gateway 信封和可信上下文派生结果绑定，拒绝伪造请求用户上下文', () => {
    const valid = validateGatewayEnvelope(envelope(), range)
    expect(valid.ok).toBe(true)
    if (valid.ok) expect(businessResultContext(valid.envelope, trusted, evidenceBinding)).toEqual(context)
    const forged = validateGatewayEnvelope({ ...envelope(), userContext: { tenantId: 'tenant-a', userId: 'employee-b', dataScopes: ['F02'], permissions: [] } }, range)
    expect(forged.ok).toBe(false)
    if (valid.ok) {
      expect(() => businessResultContext({ ...valid.envelope, callId: undefined }, trusted, evidenceBinding)).toThrow(/invalid-gateway-envelope/)
      expect(() => businessResultContext(valid.envelope, { ...trusted, userSessionAuthenticated: false }, evidenceBinding)).toThrow(/user-session-required/)
      expect(() => businessResultContext(valid.envelope, { ...trusted, userContext: { ...trusted.userContext, dataScopes: [] } }, evidenceBinding)).toThrow(/user-context-missing/)
      expect(() => businessResultContext(valid.envelope, trusted, { ...evidenceBinding, authzDecisionId: 'short' })).toThrow(/evidence-insufficient/)
    }
  })

  it('接受精确键集的受审计成功结果，冻结数据、过滤条件和证据', () => {
    const parsed = parseBusinessResult(result(), context)
    expect(parsed.kind).toBe('business-result')
    expect(parsed.status).toBe('succeeded')
    expect(Object.isFrozen(parsed.data)).toBe(true)
    expect(Object.isFrozen(parsed.filters)).toBe(true)
    expect(Object.isFrozen(parsed.evidence)).toBe(true)
    expect(isAuditedBusinessResult(parsed)).toBe(true)
    expect(BUSINESS_RESULT_KEYS).toContain('evidence')
    expect(BUSINESS_RESULT_KEYS).not.toContain('authzDecisionId') // 决策元数据只在 evidence 内，不允许裸字段混入结果顶层
  })

  it.each([
    ['模型自然语言文本', '库存 42，无需工具'],
    ['未标注演示数据', result({ kind: 'demonstration-result' })],
    ['缺 source', result({ source: 'unknown' })],
    ['缺数据时间', result({ dataTimestamp: null })],
    ['时间不可解析', result({ dataTimestamp: 'not-a-date' })],
    ['缺 evidence', result({ evidence: null })],
    ['evidence 含额外字段', result({ evidence: { ...(result().evidence as object), forged: true } })],
    ['跨 requestId', result({ requestId: 'request_00000002' })],
    ['跨 turnRequestId', result({ turnRequestId: 'turn_request_0002' })],
    ['跨 callId', result({ evidence: { ...(result().evidence as object), callId: 'call_00000002' } })],
    ['伪造授权决策 ID', result({ evidence: { ...(result().evidence as object), authzDecisionId: 'authz_decision_0002' } })],
    ['伪造策略版本', result({ evidence: { ...(result().evidence as object), policyVersion: 'policy-2' } })],
    ['外呼失败却伪造成功', result({ evidence: { ...(result().evidence as object), connectorCall: { connector: 'erp-readonly', outcome: 'failed', attempts: 1 } } })],
    ['跨 DataScope 过滤条件', result({ filters: { plant: 'F02' } })],
    ['跨 DataScope 结果行', result({ data: { plant: 'F02', quantity: 42 } })],
    ['跨 DataScope 行列表', result({ data: { rows: [{ plant: 'F02', quantity: 42 }] } })],
    ['顶层多余字段', { ...result(), extra: 1 }],
    ['缺 statement 分类', result({ statement: { facts: [] } })],
  ])('拒绝 %s', (_label, candidate) => {
    expect(() => parseBusinessResult(candidate, context)).toThrow(/invalid-gateway-envelope|evidence-insufficient|authorization-denied/)
  })

  it('错误、证据不足、治理拒绝必须无业务数据、携带相应 Gateway 错误码', () => {
    const base = { data: null, evidence: null }
    expect(parseBusinessResult(result({ ...base, status: 'failed', error: { code: 'authorization-unavailable', message: 'tool failed' } }), context).status).toBe('failed')
    expect(parseBusinessResult(result({ ...base, status: 'evidence-insufficient', error: { code: 'evidence-insufficient', message: 'no evidence' } }), context).status).toBe('evidence-insufficient')
    expect(parseBusinessResult(result({ ...base, status: 'governance-denied', error: { code: 'authorization-denied', message: 'denied' } }), context).status).toBe('governance-denied')
    expect(() => parseBusinessResult(result({ ...base, status: 'governance-denied', error: { code: 'evidence-insufficient', message: 'denied' } }), context)).toThrow(/authorization-denied/)
    expect(() => parseBusinessResult(result({ status: 'failed', error: { code: 'evidence-insufficient', message: 'failed but data present' } }), context)).toThrow(/evidence-insufficient/)
  })

  it('静态展示数据必须显式标注，且永远不是受审计业务结果', () => {
    const demo = parseDemonstrationResult({
      kind: 'demonstration-result', type: 'stock', status: 'demonstration', data: { plant: 'F01', quantity: 42 },
      source: DEMONSTRATION_RESULT_SOURCE, dataTimestamp: null, filters: {}, requestId: context.requestId,
      turnRequestId: context.turnRequestId, demoLabel: DEMONSTRATION_DATA_LABEL,
    })
    expect(demo.status).toBe('demonstration')
    expect(isAuditedBusinessResult(demo)).toBe(false)
    expect(() => parseBusinessResult(demo, context)).toThrow(/invalid-gateway-envelope/)
    expect(() => parseDemonstrationResult({ ...demo, demoLabel: 'real data' })).toThrow(/invalid-gateway-envelope/)
  })

  it('单一终态按成功/部分成功/治理拒绝/失败分类，证据不足绝不写成成功', () => {
    const succeeded = { status: 'succeeded' as const, audited: true }
    const denied = { status: 'denied' as const, audited: false }
    const failed = { status: 'failed' as const, audited: false }
    expect(deriveTurnOutcome({ toolRequests: 1, runtimeFailed: false, evidenceComplete: true, outcomes: [succeeded] }))
      .toEqual({ status: 'succeeded', businessVerified: true, errorCode: null })
    expect(deriveTurnOutcome({ toolRequests: 2, runtimeFailed: false, evidenceComplete: true, outcomes: [succeeded, failed] }).errorCode).toBe('partial-tool-failure')
    expect(deriveTurnOutcome({ toolRequests: 2, runtimeFailed: false, evidenceComplete: false, outcomes: [succeeded, succeeded] }).errorCode).toBe('evidence-insufficient')
    expect(deriveTurnOutcome({ toolRequests: 1, runtimeFailed: false, evidenceComplete: true, outcomes: [denied] }))
      .toEqual({ status: 'denied', businessVerified: false, errorCode: 'authorization-denied' })
    expect(deriveTurnOutcome({ toolRequests: 0, runtimeFailed: false, evidenceComplete: true, outcomes: [] }).businessVerified).toBe(false)
    expect(deriveTurnOutcome({ toolRequests: 0, runtimeFailed: true, evidenceComplete: true, outcomes: [] }).errorCode).toBe('evidence-insufficient')
  })

  it('审计记录脱敏、有界、去控制字符，且不复制结果数据原文', () => {
    const parsed = parseBusinessResult(result(), context)
    const secretLike = 'token=abcdefghijklmnopqrstuvwxyz Bearer abcdefghijklmnopqrstuvwxyz 库存\x00明细'
    const record = createBusinessAuditRecord(parsed, context, secretLike, 256)
    expect(record.event).toBe('business-result')
    expect(record.callId).toBe(context.callId)
    expect(record.authzDecisionId).toBe('authz_decision_0001')
    expect(record.evidenceHash).toMatch(/^[a-f0-9]{64}$/)
    expect(record.message).toContain('<redacted>')
    expect(record.message).not.toContain('abcdefghijklmnopqrstuvwxyz')
    expect(record.message).not.toContain('\x00')
    expect(JSON.stringify(record)).not.toContain('"quantity":42')
    expect(Buffer.byteLength(record.message ?? '', 'utf8')).toBeLessThanOrEqual(256)
    expect(() => createBusinessAuditRecord(result({ requestId: 'request_00000002' }) as never, context)).toThrow(/invalid-gateway-envelope/)
    expect(() => createBusinessAuditRecord(result({
      evidence: { ...(result().evidence as object), authzDecisionId: 'authz_decision_0002' },
    }) as never, context)).toThrow(/evidence-insufficient/)
    expect(() => createBusinessAuditRecord({
      ...parsed,
      evidence: { ...parsed.evidence!, connectorCall: { connector: 'erp-readonly', outcome: 'failed', attempts: 0 } },
    } as never, context)).toThrow(/evidence-insufficient/)
  })
})

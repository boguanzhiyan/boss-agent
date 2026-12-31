/**
 * 业务结果与证据契约。
 *
 * 从演示 task-store 的精确键集、requestId/callId 绑定和证据完整性语义抽取，
 * 绑定到 Gateway Connect 请求信封与错误码。本模块不读取数据库、不发起网络请求，
 * 也不把模型自然语言或静态演示数据当成受审计业务事实。
 */

import { canonicalHash } from './ids.js'
import { sanitizeAuditText } from './sanitize.js'
import type { ConnectorCallMeta } from './envelope.js'
import type { ConnectError, ConnectErrorCode, ConnectGatewayEnvelope, ConnectUserContext, TrustedUserContextInput } from './gateway-connect.js'

export const BUSINESS_RESULT_SOURCE = 'boss-agent-capability-api' as const
export const DEMONSTRATION_RESULT_SOURCE = 'demonstration-static' as const
export const DEMONSTRATION_DATA_LABEL = '演示数据' as const

export type BusinessResultStatus = 'succeeded' | 'failed' | 'evidence-insufficient' | 'governance-denied'
export type BusinessResultKind = 'business-result' | 'demonstration-result'

export const BUSINESS_RESULT_KEYS = Object.freeze([
  'kind', 'type', 'status', 'data', 'source', 'dataTimestamp', 'filters',
  'requestId', 'turnRequestId', 'evidence', 'statement', 'error',
] as const)

const ID_PATTERN = /^[A-Za-z0-9_-]{8,128}$/
const TYPE_PATTERN = /^[a-z][a-z0-9-]{0,63}$/
const ERROR_CODES: readonly ConnectErrorCode[] = [
  'version-unsupported', 'instance-credential-invalid', 'user-session-required',
  'user-context-missing', 'tenant-mismatch', 'datasource-binding-invalid',
  'authorization-unavailable', 'authorization-denied', 'evidence-insufficient',
  'external-write-not-approved',
]

export interface BusinessResultEvidence {
  readonly callId: string
  readonly toolName: string
  readonly sourceRef: string
  readonly authzDecisionId: string
  readonly policyVersion: string
  readonly connectorCall: ConnectorCallMeta
}

export interface BusinessResultStatement {
  readonly facts: readonly string[]
  readonly inferences: readonly string[]
  readonly assumptions: readonly string[]
  readonly recommendations: readonly string[]
}

export interface BusinessResult {
  readonly kind: BusinessResultKind
  readonly type: string
  readonly status: BusinessResultStatus | 'demonstration'
  readonly data: Readonly<Record<string, unknown>> | null
  readonly source: typeof BUSINESS_RESULT_SOURCE | typeof DEMONSTRATION_RESULT_SOURCE
  readonly dataTimestamp: string | null
  readonly filters: Readonly<Record<string, unknown>>
  readonly requestId: string
  readonly turnRequestId: string
  readonly evidence: BusinessResultEvidence | null
  readonly statement: BusinessResultStatement
  readonly error: { readonly code: ConnectErrorCode; readonly message: string } | null
}

export interface BusinessResultContext {
  readonly bossAgentApiVersion: string
  readonly turnRequestId: string
  readonly requestId: string
  readonly callId: string
  readonly userSessionId: string
  readonly tenantId: string
  readonly userId: string
  readonly dataScopes: readonly string[]
  readonly permissions: readonly string[]
  readonly authzDecisionId: string
  readonly policyVersion: string
  readonly scopeField: string
}

function assertScopeField(value: unknown, field: string, context: BusinessResultContext, code: ConnectErrorCode): void {
  if (!Object.hasOwn(value as object, field)) return
  const requested = (value as Record<string, unknown>)[field]
  const values = Array.isArray(requested) ? requested : [requested]
  if (values.length === 0 || values.some(item => typeof item !== 'string' || !context.dataScopes.includes(item))) {
    throw new BusinessResultError(code)
  }
}

function assertBoundResultData(value: unknown, context: BusinessResultContext): void {
  if (!isRecord(value)) return
  const rows = Array.isArray(value.rows) ? value.rows : [value]
  for (const row of rows) {
    if (!isRecord(row)) throw new BusinessResultError('evidence-insufficient')
    const rowScope = row[context.scopeField]
    if (Array.isArray(rowScope)) {
      if (rowScope.length === 0 || rowScope.some(item => typeof item !== 'string' || !context.dataScopes.includes(item))) {
        throw new BusinessResultError('authorization-denied')
      }
    } else if (typeof rowScope !== 'string' || !context.dataScopes.includes(rowScope)) {
      throw new BusinessResultError('authorization-denied')
    }
  }
}

export type BusinessResultOutcome = 'succeeded' | 'partially_succeeded' | 'denied' | 'failed'

export class BusinessResultError extends Error {
  constructor(readonly code: ConnectError['error']['code']) {
    super(code)
    this.name = 'BusinessResultError'
  }
}

/** 结果上下文只接受 Gateway 认证后解析的可信输入；原始请求体的 userContext 一律拒绝。 */
export function businessResultContext(
  envelope: ConnectGatewayEnvelope,
  trusted: TrustedUserContextInput,
  evidence: { readonly authzDecisionId: string; readonly policyVersion: string },
): BusinessResultContext {
  if (envelope.callId === undefined) throw new BusinessResultError('invalid-gateway-envelope')
  if (trusted.userSessionAuthenticated !== true) throw new BusinessResultError('user-session-required')
  const user: ConnectUserContext = trusted.userContext
  if (trusted.scopeField === undefined || !/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(trusted.scopeField)) {
    throw new BusinessResultError('datasource-binding-invalid')
  }
  if (typeof user.tenantId !== 'string' || user.tenantId.length === 0 || user.tenantId.length > 256
    || typeof user.userId !== 'string' || user.userId.length === 0 || user.userId.length > 256
    || !Array.isArray(user.dataScopes) || user.dataScopes.length === 0
    || user.dataScopes.some(scope => typeof scope !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(scope))
    || !Array.isArray(user.permissions)
    || user.permissions.some(permission => typeof permission !== 'string' || permission.length === 0 || permission.length > 256)) {
    throw new BusinessResultError('user-context-missing')
  }
  if (!ID_PATTERN.test(evidence.authzDecisionId) || typeof evidence.policyVersion !== 'string'
    || evidence.policyVersion.length === 0 || evidence.policyVersion.length > 256) {
    throw new BusinessResultError('evidence-insufficient')
  }
  return Object.freeze({
    bossAgentApiVersion: envelope.bossAgentApiVersion,
    turnRequestId: envelope.turnRequestId,
    requestId: envelope.requestId,
    callId: envelope.callId,
    userSessionId: envelope.userSessionId,
    tenantId: user.tenantId,
    userId: user.userId,
    dataScopes: Object.freeze([...user.dataScopes]),
    permissions: Object.freeze([...user.permissions]),
    authzDecisionId: evidence.authzDecisionId,
    policyVersion: evidence.policyVersion,
    scopeField: trusted.scopeField,
  })
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function exactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  return Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key))
}

function safeText(value: unknown): string {
  if (typeof value !== 'string') throw new BusinessResultError('invalid-gateway-envelope')
  return value.replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, 256)
}

function id(value: unknown): string {
  if (typeof value !== 'string' || !ID_PATTERN.test(value)) throw new BusinessResultError('invalid-gateway-envelope')
  return value
}

function statement(value: unknown): BusinessResultStatement {
  if (!isRecord(value) || !exactKeys(value, ['facts', 'inferences', 'assumptions', 'recommendations'])) {
    throw new BusinessResultError('invalid-gateway-envelope')
  }
  const arrays = ['facts', 'inferences', 'assumptions', 'recommendations'].map(key => {
    const rows = value[key]
    if (!Array.isArray(rows) || rows.some(row => typeof row !== 'string' || row.length === 0 || row.length > 512)) {
      throw new BusinessResultError('invalid-gateway-envelope')
    }
    return Object.freeze(rows.map(row => safeText(row)))
  })
  return Object.freeze({
    facts: arrays[0]!, inferences: arrays[1]!, assumptions: arrays[2]!, recommendations: arrays[3]!,
  })
}

function evidence(value: unknown, expected: BusinessResultContext): BusinessResultEvidence {
  if (!isRecord(value) || !exactKeys(value, ['callId', 'toolName', 'sourceRef', 'authzDecisionId', 'policyVersion', 'connectorCall'])) {
    throw new BusinessResultError('evidence-insufficient')
  }
  const callId = id(value.callId)
  if (callId !== expected.callId) throw new BusinessResultError('evidence-insufficient')
  const meta = value.connectorCall
  if (!isRecord(meta) || typeof meta.connector !== 'string' || typeof meta.outcome !== 'string'
    || typeof meta.attempts !== 'number' || !Number.isInteger(meta.attempts)) {
    throw new BusinessResultError('evidence-insufficient')
  }
  if (id(value.authzDecisionId) !== expected.authzDecisionId || safeText(value.policyVersion) !== expected.policyVersion) {
    throw new BusinessResultError('evidence-insufficient')
  }
  if (meta.outcome !== 'succeeded' || meta.attempts < 1) throw new BusinessResultError('evidence-insufficient')
  return Object.freeze({
    callId,
    toolName: safeText(value.toolName),
    sourceRef: safeText(value.sourceRef),
    authzDecisionId: id(value.authzDecisionId),
    policyVersion: safeText(value.policyVersion),
    connectorCall: Object.freeze({
      connector: safeText(meta.connector),
      outcome: safeText(meta.outcome),
      httpStatus: typeof meta.httpStatus === 'number' ? meta.httpStatus : null,
      durationMs: typeof meta.durationMs === 'number' ? meta.durationMs : 0,
      attempts: meta.attempts,
      retried: meta.retried === true,
    }),
  })
}

function error(value: unknown): { readonly code: ConnectErrorCode; readonly message: string } {
  if (!isRecord(value) || !exactKeys(value, ['code', 'message']) || !ERROR_CODES.includes(value.code as ConnectErrorCode)) {
    throw new BusinessResultError('invalid-gateway-envelope')
  }
  return Object.freeze({ code: value.code as ConnectErrorCode, message: safeText(value.message) })
}

/** 只接受受审计工具结果；模型文本、静态演示数据、缺证据和绑定不符均拒绝。 */
export function parseBusinessResult(value: unknown, expected: BusinessResultContext): BusinessResult {
  if (!isRecord(value) || !exactKeys(value, BUSINESS_RESULT_KEYS) || value.kind !== 'business-result'
    || value.source !== BUSINESS_RESULT_SOURCE || typeof value.type !== 'string' || !TYPE_PATTERN.test(value.type)) {
    throw new BusinessResultError('invalid-gateway-envelope')
  }
  const status = value.status
  if (!['succeeded', 'failed', 'evidence-insufficient', 'governance-denied'].includes(status as string)) {
    throw new BusinessResultError('invalid-gateway-envelope')
  }
  if (id(value.requestId) !== expected.requestId || id(value.turnRequestId) !== expected.turnRequestId) {
    throw new BusinessResultError('invalid-gateway-envelope')
  }
  if (!isRecord(value.filters) || !isRecord(value.data) && value.data !== null) throw new BusinessResultError('invalid-gateway-envelope')
  if (isRecord(value.filters)) {
    assertScopeField(value.filters, expected.scopeField, expected, 'authorization-denied')
    if (Object.hasOwn(value.filters, 'tenantId') && value.filters.tenantId !== expected.tenantId) {
      throw new BusinessResultError('authorization-denied')
    }
    if (Object.hasOwn(value.filters, 'userId') && value.filters.userId !== expected.userId) {
      throw new BusinessResultError('authorization-denied')
    }
  }
  if (isRecord(value.data)) assertBoundResultData(value.data, expected)
  if (value.dataTimestamp !== null && (typeof value.dataTimestamp !== 'string' || !Number.isFinite(Date.parse(value.dataTimestamp)))) {
    throw new BusinessResultError('invalid-gateway-envelope')
  }
  const parsedEvidence = status === 'succeeded' ? evidence(value.evidence, expected) : null
  if (status === 'succeeded' && (value.data === null || value.dataTimestamp === null || value.error !== null)) {
    throw new BusinessResultError('evidence-insufficient')
  }
  const parsedError = status === 'succeeded' ? null : error(value.error)
  if (status !== 'succeeded' && (value.data !== null || value.evidence !== null || parsedError === null)) {
    throw new BusinessResultError('evidence-insufficient')
  }
  if (status === 'governance-denied' && parsedError?.code !== 'authorization-denied') throw new BusinessResultError('authorization-denied')
  if (status === 'evidence-insufficient' && parsedError?.code !== 'evidence-insufficient') throw new BusinessResultError('evidence-insufficient')
  return Object.freeze({
    kind: 'business-result', type: value.type, status: status as BusinessResultStatus,
    data: value.data === null ? null : Object.freeze({ ...value.data }),
    source: BUSINESS_RESULT_SOURCE, dataTimestamp: value.dataTimestamp as string | null,
    filters: Object.freeze({ ...value.filters }), requestId: value.requestId as string,
    turnRequestId: value.turnRequestId as string, evidence: parsedEvidence,
    statement: statement(value.statement), error: parsedError,
  })
}

/** 静态展示数据必须显式标注，且永远不能作为业务事实进入结论。 */
export function parseDemonstrationResult(value: unknown): BusinessResult {
  if (!isRecord(value) || !exactKeys(value, ['kind', 'type', 'status', 'data', 'source', 'dataTimestamp', 'filters', 'requestId', 'turnRequestId', 'demoLabel'])
    || value.kind !== 'demonstration-result' || value.source !== DEMONSTRATION_RESULT_SOURCE
    || value.demoLabel !== DEMONSTRATION_DATA_LABEL || value.status !== 'demonstration'
    || typeof value.type !== 'string' || !TYPE_PATTERN.test(value.type) || !isRecord(value.data)
    || !isRecord(value.filters) || !id(value.requestId) || !id(value.turnRequestId)) {
    throw new BusinessResultError('invalid-gateway-envelope')
  }
  return Object.freeze({
    kind: 'demonstration-result', type: value.type, status: 'demonstration',
    data: Object.freeze({ ...value.data }), source: DEMONSTRATION_RESULT_SOURCE,
    dataTimestamp: null, filters: Object.freeze({ ...value.filters }),
    requestId: value.requestId as string, turnRequestId: value.turnRequestId as string, evidence: null,
    statement: Object.freeze({ facts: Object.freeze([]), inferences: Object.freeze([]), assumptions: Object.freeze([]), recommendations: Object.freeze([]) }),
    error: null,
  })
}

export function isAuditedBusinessResult(result: BusinessResult): boolean {
  return result.kind === 'business-result' && result.status === 'succeeded'
    && result.source === BUSINESS_RESULT_SOURCE && result.evidence !== null
    && result.data !== null && result.dataTimestamp !== null
}

/** 成功/错误/治理拒绝/证据不足的回合归类；保守优先，不以叙述文本代替证据。 */
export function deriveTurnOutcome(input: {
  readonly toolRequests: number
  readonly runtimeFailed: boolean
  readonly evidenceComplete: boolean
  readonly outcomes: readonly { readonly status: 'succeeded' | 'failed' | 'denied' | 'cancelled'; readonly audited: boolean }[]
}): { readonly status: BusinessResultOutcome; readonly businessVerified: boolean; readonly errorCode: ConnectErrorCode | 'partial-tool-failure' | null } {
  const succeeded = input.outcomes.filter(row => row.status === 'succeeded' && row.audited).length
  const denied = input.outcomes.filter(row => row.status === 'denied').length
  const failed = input.outcomes.filter(row => row.status === 'failed' || row.status === 'cancelled').length
  const complete = input.evidenceComplete && input.outcomes.every(row => row.status !== 'succeeded' || row.audited)
  if (input.toolRequests === 0) {
    return !input.runtimeFailed && complete && input.outcomes.length === 0
      ? { status: 'succeeded', businessVerified: false, errorCode: null }
      : { status: 'failed', businessVerified: false, errorCode: 'evidence-insufficient' }
  }
  if (succeeded > 0 && (input.runtimeFailed || denied + failed > 0 || !complete || succeeded < input.toolRequests)) {
    return { status: 'partially_succeeded', businessVerified: true, errorCode: complete ? 'partial-tool-failure' : 'evidence-insufficient' }
  }
  if (denied === input.toolRequests && succeeded === 0 && failed === 0) {
    return { status: 'denied', businessVerified: false, errorCode: 'authorization-denied' }
  }
  if (succeeded === input.toolRequests && denied + failed === 0 && complete && !input.runtimeFailed) {
    return { status: 'succeeded', businessVerified: true, errorCode: null }
  }
  return { status: 'failed', businessVerified: succeeded > 0, errorCode: input.runtimeFailed ? 'authorization-unavailable' : complete ? 'partial-tool-failure' : 'evidence-insufficient' }
}

export interface BusinessAuditRecord {
  readonly event: 'business-result' | 'business-result-denied' | 'business-result-incomplete'
  readonly requestId: string
  readonly turnRequestId: string
  readonly callId: string | null
  readonly authzDecisionId: string | null
  readonly policyVersion: string | null
  readonly evidenceHash: string | null
  readonly message: string | null
}

/** 审计文本有界、脱敏并去除控制字符；结果数据原文不进入审计列。 */
export function createBusinessAuditRecord(
  result: BusinessResult,
  context: BusinessResultContext,
  rawMessage: unknown = null,
  maxBytes = 512,
): BusinessAuditRecord {
  if (result.requestId !== context.requestId || result.turnRequestId !== context.turnRequestId) {
    throw new BusinessResultError('invalid-gateway-envelope')
  }
  if (result.status === 'succeeded' && (result.evidence?.callId !== context.callId
    || result.evidence.authzDecisionId !== context.authzDecisionId
    || result.evidence.policyVersion !== context.policyVersion
    || result.evidence.connectorCall.outcome !== 'succeeded'
    || result.evidence.connectorCall.attempts < 1)) {
    throw new BusinessResultError('evidence-insufficient')
  }
  const event = result.status === 'governance-denied' ? 'business-result-denied'
    : result.status === 'succeeded' ? 'business-result' : 'business-result-incomplete'
  const cleaned = typeof rawMessage === 'string' ? sanitizeAuditText(rawMessage.replace(/[\u0000-\u001f\u007f]/g, ' '), maxBytes) : null
  return Object.freeze({
    event, requestId: result.requestId, turnRequestId: result.turnRequestId,
    callId: result.evidence?.callId ?? context.callId,
    authzDecisionId: result.evidence?.authzDecisionId ?? null,
    policyVersion: result.evidence?.policyVersion ?? null,
    evidenceHash: result.evidence ? canonicalHash(result.evidence) : null,
    message: cleaned,
  })
}

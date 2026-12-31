/**
 * Tool 结果信封解析（阶段四）。
 *
 * Harness toolErrorResult 只保留 error.message，因此连接器失败时
 * Tool throw 一个 message 为信封 JSON 的错误；成功时 content 文本即信封。
 * 审计桥接据此提取连接器调用元数据，且对旧工具/普通错误完全回退。
 */

import { Buffer } from 'node:buffer'

export interface ConnectorCallMeta {
  connector: string
  outcome: string
  httpStatus: number | null
  durationMs: number
  attempts: number
  retried: boolean
}

interface ErrorEnvelopeShape {
  __bossAgentError?: boolean
  errorCode?: string
  connectorCall?: unknown
}

interface SuccessEnvelopeShape {
  kind?: string
  connectorCall?: unknown
}

function isMeta(value: unknown): value is ConnectorCallMeta {
  if (value === null || typeof value !== 'object') return false
  const m = value as Record<string, unknown>
  return (
    typeof m.connector === 'string' &&
    typeof m.outcome === 'string' &&
    typeof m.attempts === 'number'
  )
}

function tryParse(text: string): unknown {
  try {
    return JSON.parse(text) as unknown
  } catch {
    return undefined
  }
}

/** 从成功结果文本提取元数据；非信封返回 null。 */
export function metaFromSuccessText(text: unknown): ConnectorCallMeta | null {
  if (typeof text !== 'string') return null
  const parsed = tryParse(text) as SuccessEnvelopeShape | undefined
  if (!parsed || typeof parsed !== 'object') return null
  return isMeta(parsed.connectorCall) ? (parsed.connectorCall as ConnectorCallMeta) : null
}

/**
 * 审计 message 列已序列化的连接器调用 JSON（{kind:'connector-call',...}）。
 * 与 Tool 信封不同，这是 metaToAuditMessage 的直接产物。
 */
export function metaFromAuditMessage(message: unknown): ConnectorCallMeta | null {
  if (typeof message !== 'string') return null
  const parsed = tryParse(message) as Record<string, unknown> | undefined
  if (!parsed || typeof parsed !== 'object' || parsed.kind !== 'connector-call') return null
  if (isMeta(parsed)) return parsed as unknown as ConnectorCallMeta
  return null
}

/** 从失败错误消息提取信封；普通 Error/旧工具返回 null（回退原逻辑）。 */
export function metaFromErrorMessage(message: unknown): ConnectorCallMeta | null {
  if (typeof message !== 'string') return null
  const parsed = tryParse(message) as ErrorEnvelopeShape | undefined
  if (!parsed || typeof parsed !== 'object' || parsed.__bossAgentError !== true) return null
  return isMeta(parsed.connectorCall) ? (parsed.connectorCall as ConnectorCallMeta) : null
}

/** 序列化为审计 message 列；超长时保留合法 JSON 摘要（不产生半截 JSON）。 */
export function metaToAuditMessage(meta: ConnectorCallMeta, maxBytes = 1800): string {
  const full = JSON.stringify({ kind: 'connector-call', ...meta })
  if (Buffer.byteLength(full, 'utf8') <= maxBytes) return full
  const summary = JSON.stringify({
    kind: 'connector-call',
    truncated: true,
    connector: meta.connector,
    outcome: meta.outcome,
    attempts: meta.attempts,
    httpStatus: meta.httpStatus,
  })
  return summary.length <= maxBytes ? summary : JSON.stringify({ kind: 'connector-call', truncated: true })
}

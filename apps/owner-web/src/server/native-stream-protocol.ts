import type { OwnerPrincipal } from '@boss-agent/contracts'

export interface NativeStreamBinding {
  readonly loginSessionId: string
  readonly loginTokenHash: string
  readonly principal: OwnerPrincipal
  readonly employeeSessionId: string
  readonly harnessSessionId: string
  readonly runtimeGeneration: string
  readonly targetPanel: string
}

export interface NativeStreamOpen {
  readonly type: 'open'
  readonly streamId: string
  readonly endpoint: string
  readonly payload: unknown
}

export type NativeStreamClientFrame =
  | NativeStreamOpen
  | { readonly type: 'item'; readonly streamId: string; readonly value?: unknown }
  | { readonly type: 'end'; readonly streamId: string }
  | { readonly type: 'cancel'; readonly streamId: string }

export type NativeStreamServerFrame =
  | { readonly type: 'item'; readonly streamId: string; readonly value?: unknown }
  | {
    readonly type: 'error'
    readonly streamId: string
    readonly error: { readonly code: string; readonly message: string; readonly details: Record<string, unknown> }
  }
  | { readonly type: 'end'; readonly streamId: string }

export const REMOTE_FORWARDED_EVENTS = new Set([
  'agent-preset/selected', 'approval/request', 'api-session/activity',
  'api-session/added', 'api-session/error', 'api-session/removed',
  'api-session/status', 'commands/change', 'credentials/reference-updated',
  'goal/activation-changed', 'cordis/request-run', 'cordis/request-run-resolved',
  'cordis/dynamic-package', 'cordis/dynamic-retract', 'cordis/inspect-query',
  'cordis/inspect-query-resolved', 'llm/adapters-updated',
  'permission-presets/catalog-changed', 'plugin-manager/changed',
  'plugin-manager/install-log', 'plugin-manager/install-state',
  'settings/document-updated', 'user-questions/request',
])

export const WATERFALL_EVENTS = new Set(['approval/request', 'user-questions/request'])

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const prototype: unknown = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

export function isJsonValue(value: unknown, ancestors = new Set<object>()): boolean {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return true
  if (typeof value === 'number') return Number.isFinite(value) && !Object.is(value, -0)
  if (typeof value !== 'object' || ancestors.has(value)) return false
  ancestors.add(value)
  try {
    if (Array.isArray(value)) {
      if (Object.getPrototypeOf(value) !== Array.prototype
        || Reflect.ownKeys(value).length !== value.length + 1) return false
      for (let index = 0; index < value.length; index++) {
        if (!Object.hasOwn(value, index) || !isJsonValue(value[index], ancestors)) return false
      }
      return true
    }
    if (!isPlainRecord(value)) return false
    for (const key of Reflect.ownKeys(value)) {
      // JSON.parse preserves "__proto__" as an own key. Reject prototype-mutating
      // names at every depth before any downstream object copy or spread.
      if (typeof key !== 'string' || key === '__proto__' || key === 'constructor' || key === 'prototype') {
        return false
      }
      const descriptor = Object.getOwnPropertyDescriptor(value, key)
      if (descriptor?.enumerable !== true || !isJsonValue(Reflect.get(value, key), ancestors)) return false
    }
    return true
  } finally {
    ancestors.delete(value)
  }
}

export function exactKeys(value: Record<string, unknown>, expected: readonly string[]): boolean {
  const keys = Reflect.ownKeys(value)
  return keys.length === expected.length && expected.every(key => Object.hasOwn(value, key))
}

export function nonEmptyId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0
}

export function parseNativeClientFrame(text: string): NativeStreamClientFrame {
  let value: unknown
  try {
    value = JSON.parse(text) as unknown
  } catch {
    throw new Error('native-stream-frame-invalid')
  }
  if (!isPlainRecord(value) || !nonEmptyId(value.streamId)) {
    throw new Error('native-stream-frame-invalid')
  }
  if ((value.type === 'cancel' || value.type === 'end')
    && exactKeys(value, ['type', 'streamId'])) return value as unknown as NativeStreamClientFrame
  if (value.type === 'item'
    && (exactKeys(value, ['type', 'streamId']) || exactKeys(value, ['type', 'streamId', 'value']))
    && (!Object.hasOwn(value, 'value') || isJsonValue(value.value))) {
    return value as unknown as NativeStreamClientFrame
  }
  if (value.type === 'open' && exactKeys(value, ['type', 'streamId', 'endpoint', 'payload'])
    && typeof value.endpoint === 'string' && value.endpoint.length > 0 && isJsonValue(value.payload)) {
    return value as unknown as NativeStreamClientFrame
  }
  throw new Error('native-stream-frame-invalid')
}

export function parseNativeServerFrame(text: string): NativeStreamServerFrame {
  let value: unknown
  try {
    value = JSON.parse(text) as unknown
  } catch {
    throw new Error('native-stream-frame-invalid')
  }
  if (!isPlainRecord(value) || !nonEmptyId(value.streamId)) {
    throw new Error('native-stream-frame-invalid')
  }
  if (value.type === 'item'
    && (exactKeys(value, ['type', 'streamId']) || exactKeys(value, ['type', 'streamId', 'value']))
    && (!Object.hasOwn(value, 'value') || isJsonValue(value.value))) {
    return value as unknown as NativeStreamServerFrame
  }
  if (value.type === 'end' && exactKeys(value, ['type', 'streamId'])) {
    return value as unknown as NativeStreamServerFrame
  }
  if (value.type === 'error' && exactKeys(value, ['type', 'streamId', 'error'])
    && isPlainRecord(value.error) && exactKeys(value.error, ['code', 'message', 'details'])
    && typeof value.error.code === 'string' && typeof value.error.message === 'string'
    && isPlainRecord(value.error.details) && isJsonValue(value.error.details)) {
    return value as unknown as NativeStreamServerFrame
  }
  throw new Error('native-stream-frame-invalid')
}

export function parseRemoteEventResult(value: unknown): {
  readonly clientId: string
  readonly eventId: string
  readonly outcome: Record<string, unknown>
} {
  if (!isPlainRecord(value) || !exactKeys(value, ['clientId', 'eventId', 'outcome'])
    || !nonEmptyId(value.clientId) || !nonEmptyId(value.eventId)
    || !isPlainRecord(value.outcome) || typeof value.outcome.kind !== 'string'
    || !isJsonValue(value)) throw new Error('native-stream-event-result-invalid')
  const outcome = value.outcome
  if (outcome.kind === 'next' && exactKeys(outcome, ['kind'])) {
    return { clientId: value.clientId, eventId: value.eventId, outcome: { kind: 'next' } }
  }
  if (outcome.kind === 'result'
    && (exactKeys(outcome, ['kind']) || exactKeys(outcome, ['kind', 'value']))
    && (!Object.hasOwn(outcome, 'value') || isJsonValue(outcome.value))) {
    return {
      clientId: value.clientId,
      eventId: value.eventId,
      outcome: Object.hasOwn(outcome, 'value')
        ? { kind: 'result', value: outcome.value }
        : { kind: 'result' },
    }
  }
  if (outcome.kind === 'rejected' && exactKeys(outcome, ['kind', 'error'])
    && isPlainRecord(outcome.error)
    && typeof outcome.error.name === 'string' && outcome.error.name.length > 0
    && typeof outcome.error.message === 'string'
    && (!Object.hasOwn(outcome.error, 'code') || typeof outcome.error.code === 'string')
    && (!Object.hasOwn(outcome.error, 'details') || isJsonValue(outcome.error.details))
    && Object.keys(outcome.error).every(key => ['name', 'message', 'code', 'details'].includes(key))) {
    const error: Record<string, unknown> = {
      name: outcome.error.name,
      message: outcome.error.message,
    }
    if (Object.hasOwn(outcome.error, 'code')) error.code = outcome.error.code
    if (Object.hasOwn(outcome.error, 'details')) error.details = outcome.error.details
    return {
      clientId: value.clientId,
      eventId: value.eventId,
      outcome: { kind: 'rejected', error },
    }
  }
  throw new Error('native-stream-event-result-invalid')
}

export function parseRemoteEventDownlink(value: unknown): Record<string, unknown> {
  if (!isPlainRecord(value) || !isJsonValue(value)) throw new Error('native-stream-event-frame-invalid')
  if (value.type === 'ready' && exactKeys(value, ['type', 'clientId', 'host'])
    && nonEmptyId(value.clientId) && isPlainRecord(value.host)
    && exactKeys(value.host, ['home']) && typeof value.host.home === 'string') return value
  if (value.type === 'cancel' && exactKeys(value, ['type', 'eventId'])
    && nonEmptyId(value.eventId)) return value
  if (value.type === 'emit' && exactKeys(value, ['type', 'event', 'args'])
    && typeof value.event === 'string' && REMOTE_FORWARDED_EVENTS.has(value.event)
    && Array.isArray(value.args) && isJsonValue(value.args)) {
    return { type: 'emit', event: value.event, args: value.args }
  }
  if (value.type === 'waterfall' && exactKeys(value, ['type', 'event', 'eventId', 'agentId', 'request'])
    && typeof value.event === 'string' && WATERFALL_EVENTS.has(value.event)
    && nonEmptyId(value.eventId) && nonEmptyId(value.agentId)
    && isPlainRecord(value.request) && !Object.hasOwn(value.request, 'agent')
    && !Object.hasOwn(value.request, 'signal') && isJsonValue(value.request)) {
    return {
      type: 'waterfall',
      event: value.event,
      eventId: value.eventId,
      agentId: value.agentId,
      request: value.request,
    }
  }
  throw new Error('native-stream-event-frame-invalid')
}

const MAX_SSE_CHUNK_LENGTH = 1_048_576

export function parseSseEventChunk(chunk: string): { frames: string[]; remainder: string } {
  if (chunk.length > MAX_SSE_CHUNK_LENGTH) throw new Error('native-sse-frame-invalid')
  const normalized = chunk.replace(/\r\n/gu, '\n')
  const segments = normalized.split('\n\n')
  const remainder = segments.pop() ?? ''
  if (remainder.length > MAX_SSE_CHUNK_LENGTH) throw new Error('native-sse-frame-invalid')
  const frames: string[] = []
  for (const segment of segments) {
    if (!segment.trim()) continue
    const lines = segment.split('\n')
    if (!lines.every(line => line.startsWith(':'))) {
      if (lines.length !== 1 || !lines[0]?.startsWith('data:')) {
        throw new Error('native-sse-frame-invalid')
      }
      const data = lines[0].slice(5).trim()
      let parsed: unknown
      try {
        parsed = JSON.parse(data)
      } catch {
        throw new Error('native-sse-frame-invalid')
      }
      parsePluginEventFrame(parsed)
      frames.push(`data: ${data}\n\n`)
    }
  }
  return { frames, remainder }
}

export function parsePluginEventFrame(value: unknown): { readonly type: string } {
  if (!isPlainRecord(value) || !isJsonValue(value)) throw new Error('native-sse-frame-invalid')
  if (value.type === 'rebuilt' && exactKeys(value, ['type', 'id', 'rev'])
    && typeof value.id === 'string' && typeof value.rev === 'string') return { type: 'rebuilt' }
  if (value.type === 'graph' && exactKeys(value, ['type', 'graph'])
    && isPlainRecord(value.graph) && exactKeys(value.graph, ['rev', 'entries', 'batches'])
    && typeof value.graph.rev === 'string' && Array.isArray(value.graph.entries)
    && Array.isArray(value.graph.batches) && validBootGraph(value.graph)) return { type: 'graph' }
  throw new Error('native-sse-frame-invalid')
}

function validBootGraph(graph: Record<string, unknown>): boolean {
  for (const entry of graph.entries as unknown[]) {
    if (!isPlainRecord(entry) || typeof entry.id !== 'string' || typeof entry.url !== 'string'
      || typeof entry.rev !== 'string'
      || !Object.keys(entry).every(key => ['id', 'url', 'rev', 'inject', 'immediately', 'external'].includes(key))
      || entry.inject !== undefined && (!Array.isArray(entry.inject) || !entry.inject.every(i => typeof i === 'string'))
      || entry.immediately !== undefined && typeof entry.immediately !== 'boolean'
      || entry.external !== undefined && (!Array.isArray(entry.external) || !entry.external.every(i => typeof i === 'string'))) return false
  }
  for (const batch of graph.batches as unknown[]) {
    if (!isPlainRecord(batch) || !exactKeys(batch, ['phase', 'url', 'rev', 'entries'])
      || (batch.phase !== 'bootstrap' && batch.phase !== 'application')
      || typeof batch.url !== 'string' || typeof batch.rev !== 'string'
      || !Array.isArray(batch.entries) || !batch.entries.every(i => typeof i === 'string')) return false
  }
  return true
}

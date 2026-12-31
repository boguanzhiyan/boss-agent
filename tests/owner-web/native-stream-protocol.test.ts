import { describe, expect, it } from 'vitest'
import {
  REMOTE_FORWARDED_EVENTS,
  WATERFALL_EVENTS,
  isJsonValue,
  parseNativeClientFrame,
  parseNativeServerFrame,
  parsePluginEventFrame,
  parseRemoteEventDownlink,
  parseRemoteEventResult,
  parseSseEventChunk,
} from '../../apps/owner-web/src/server/native-stream-protocol.js'

describe('native stream protocol', () => {
  it('accepts exact JSON-safe native frames and rejects extra or non-finite values', () => {
    expect(parseNativeClientFrame('{"type":"cancel","streamId":"s-1"}'))
      .toEqual({ type: 'cancel', streamId: 's-1' })
    expect(parseNativeClientFrame('{"type":"item","streamId":"s-1"}'))
      .toEqual({ type: 'item', streamId: 's-1' })
    expect(parseNativeClientFrame('{"type":"item","streamId":"s-1","value":{"nested":[true,null,"x"]}}'))
      .toEqual({ type: 'item', streamId: 's-1', value: { nested: [true, null, 'x'] } })
    expect(parseNativeClientFrame('{"type":"open","streamId":"s-1","endpoint":"session/follow","payload":{"args":{}}}'))
      .toMatchObject({ type: 'open', endpoint: 'session/follow' })
    for (const text of [
      'not-json',
      '[]',
      '{"type":"ping","streamId":"s-1"}',
      '{"type":"cancel","streamId":"","extra":1}',
      '{"type":"open","streamId":"s-1","endpoint":"","payload":{}}',
      '{"type":"item","streamId":"s-1","value":1e999}',
      '{"type":"item","streamId":"s-1","value":-0}',
      '{"type":"item","streamId":"s-1","value":{"__proto__":{"polluted":true}}}',
      '{"type":"item","streamId":"s-1","value":{"constructor":"forged"}}',
    ]) expect(() => parseNativeClientFrame(text)).toThrow('native-stream-frame-invalid')
  })

  it('accepts exact native downlink frames and rejects malformed errors', () => {
    expect(parseNativeServerFrame('{"type":"end","streamId":"s-1"}'))
      .toEqual({ type: 'end', streamId: 's-1' })
    expect(parseNativeServerFrame(
      '{"type":"error","streamId":"s-1","error":{"code":"x","message":"m","details":{"n":1}}}',
    )).toMatchObject({ type: 'error', error: { code: 'x' } })
    for (const text of [
      '{"type":"open","streamId":"s-1"}',
      '{"type":"error","streamId":"s-1","error":{"code":"x","message":"m"}}',
      '{"type":"error","streamId":"s-1","error":{"code":7,"message":"m","details":{}}}',
      '{"type":"item","streamId":"s-1","value":[function(){}]}',
    ]) expect(() => parseNativeServerFrame(text)).toThrow('native-stream-frame-invalid')
  })

  it('accepts exact event results and preserves only allowed rejected error keys', () => {
    expect(parseRemoteEventResult({
      clientId: 'client-1', eventId: 'event-1', outcome: { kind: 'next' },
    })).toEqual({ clientId: 'client-1', eventId: 'event-1', outcome: { kind: 'next' } })
    expect(parseRemoteEventResult({
      clientId: 'client-1', eventId: 'event-1', outcome: { kind: 'result', value: 'rejected' },
    })).toMatchObject({ outcome: { kind: 'result', value: 'rejected' } })
    expect(parseRemoteEventResult({
      clientId: 'client-1', eventId: 'event-1',
      outcome: {
        kind: 'rejected',
        error: { name: 'Error', message: 'no', code: 'E', details: { safe: true } },
      },
    })).toEqual({
      clientId: 'client-1', eventId: 'event-1',
      outcome: {
        kind: 'rejected',
        error: { name: 'Error', message: 'no', code: 'E', details: { safe: true } },
      },
    })
    for (const value of [
      null,
      { clientId: '', eventId: 'event-1', outcome: { kind: 'next' } },
      { clientId: 'c', eventId: 'e', outcome: { kind: 'next', extra: true } },
      { clientId: 'c', eventId: 'e', outcome: { kind: 'result', value: -0 } },
      { clientId: 'c', eventId: 'e', outcome: { kind: 'rejected', error: { name: '', message: '' } } },
      { clientId: 'c', eventId: 'e', outcome: { kind: 'rejected', error: { name: 'E', message: '', forged: 1 } } },
      { clientId: 'c', eventId: 'e', outcome: { kind: 'rejected', error: { name: 'E', message: '', code: 1 } } },
      { clientId: 'c', eventId: 'e', outcome: { kind: 'approved' }, extra: 1 },
    ]) expect(() => parseRemoteEventResult(value)).toThrow('native-stream-event-result-invalid')
  })

  it('accepts only allowlisted remote event downlinks with exact fields', () => {
    expect([...REMOTE_FORWARDED_EVENTS]).toContain('approval/request')
    expect([...WATERFALL_EVENTS]).toEqual(['approval/request', 'user-questions/request'])
    expect(parseRemoteEventDownlink({
      type: 'ready', clientId: 'client-1', host: { home: '/owner' },
    })).toMatchObject({ type: 'ready', clientId: 'client-1' })
    expect(parseRemoteEventDownlink({
      type: 'cancel', eventId: 'event-1',
    })).toEqual({ type: 'cancel', eventId: 'event-1' })
    expect(parseRemoteEventDownlink({
      type: 'emit', event: 'approval/request', args: [{ n: 1 }],
    })).toMatchObject({ type: 'emit', event: 'approval/request' })
    expect(parseRemoteEventDownlink({
      type: 'waterfall', event: 'user-questions/request', eventId: 'event-1',
      agentId: 'session-1', request: { questions: [] },
    })).toMatchObject({ type: 'waterfall', event: 'user-questions/request' })
    for (const value of [
      { type: 'ready', clientId: 'c', host: { home: 1 } },
      { type: 'cancel', eventId: '' },
      { type: 'emit', event: 'commands/change', args: [], extra: true },
      { type: 'emit', event: 'host/secret', args: [] },
      { type: 'waterfall', event: 'api-session/added', eventId: 'e', agentId: 's', request: {} },
      { type: 'waterfall', event: 'approval/request', eventId: 'e', agentId: 's', request: { agent: 'forged' } },
      { type: 'waterfall', event: 'approval/request', eventId: 'e', agentId: 's', request: { signal: true } },
      { type: 'waterfall', event: 'approval/request', eventId: 'e', agentId: 's', request: { __proto__: {} } },
    ]) expect(() => parseRemoteEventDownlink(value)).toThrow('native-stream-event-frame-invalid')
  })

  it('parses CRLF and comment frames, buffers partial data and caps SSE chunks', () => {
    const graph = JSON.stringify({ type: 'graph', graph: { rev: 'r1', entries: [], batches: [] } })
    const rebuilt = JSON.stringify({ type: 'rebuilt', id: 'module-1', rev: 'r2' })
    expect(parseSseEventChunk(
      `: connected\r\n\r\ndata: ${graph}\r\n\r\ndata: ${rebuilt}\n\n: partial`,
    )).toEqual({
      frames: [`data: ${graph}\n\n`, `data: ${rebuilt}\n\n`],
      remainder: ': partial',
    })
    expect(parseSseEventChunk(`data: ${graph}\n\ndata: ${graph}`)).toMatchObject({
      frames: [`data: ${graph}\n\n`],
      remainder: `data: ${graph}`,
    })
    expect(() => parseSseEventChunk('a'.repeat(1_048_577))).toThrow('native-sse-frame-invalid')
    for (const chunk of [
      `event: graph\ndata: ${graph}\n\n`,
      `data: ${graph}\ndata: ${rebuilt}\n\n`,
      'data: not-json\n\n',
      `data: ${JSON.stringify({ type: 'rebuilt', id: 'module-1', rev: 'r2', extra: true })}\n\n`,
      `data: ${JSON.stringify({ type: 'graph', graph: { rev: 'r1', entries: [{}], batches: [] } })}\n\n`,
      `data: ${JSON.stringify({ type: 'unknown', id: 'x', rev: 'r' })}\n\n`,
    ]) expect(() => parseSseEventChunk(chunk)).toThrow('native-sse-frame-invalid')
  })

  it('accepts exact graph and rebuilt event payloads and rejects unsafe JSON values', () => {
    expect(parsePluginEventFrame({
      type: 'rebuilt', id: 'module-1', rev: 'r2',
    })).toEqual({ type: 'rebuilt' })
    expect(parsePluginEventFrame({
      type: 'graph',
      graph: {
        rev: 'r1',
        entries: [{ id: 'module-1', url: '/module.js', rev: 'r2', inject: ['slot'], immediately: true }],
        batches: [{ phase: 'bootstrap', url: '/boot.js', rev: 'r1', entries: ['module-1'] }],
      },
    })).toEqual({ type: 'graph' })
    for (const value of [
      null,
      { type: 'rebuilt', id: 1, rev: 'r' },
      { type: 'rebuilt', id: 'module-1', rev: 'r', extra: true },
      { type: 'graph', graph: { rev: 'r', entries: [], batches: [{ phase: 'unknown', url: '', rev: '', entries: [] }] } },
      { type: 'graph', graph: { rev: 'r', entries: [{ id: 'm', url: '/m.js', rev: 'r', inject: [1] }], batches: [] } },
      { type: 'graph', graph: { rev: 'r', entries: [], batches: [] }, __proto__: { polluted: true } },
    ]) expect(() => parsePluginEventFrame(value)).toThrow('native-sse-frame-invalid')
    expect(isJsonValue({ safe: [1, 'ok', false, null] })).toBe(true)
    expect(isJsonValue({ __proto__: { polluted: true } })).toBe(false)
    const cyclic: Record<string, unknown> = {}
    cyclic.self = cyclic
    expect(isJsonValue(cyclic)).toBe(false)
    expect(({} as Record<string, unknown>).polluted).toBeUndefined()
  })
})

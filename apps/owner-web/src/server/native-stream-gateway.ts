import type { IncomingMessage } from 'node:http'
import type { Duplex } from 'node:stream'
import type { OwnerPrincipal } from '@boss-agent/contracts'
import WebSocket, { WebSocketServer } from 'ws'
import type { HarnessRuntime } from '../runtime/harness-runtime.js'
import {
  isPlainRecord,
  parseNativeStreamRequest,
  sessionIdFromArgs,
  stripForgedIdentity,
} from '../runtime/native-rpc.js'
import type { OwnerSessionAdapter } from '../session/session-adapter.js'
import {
  exactKeys,
  parseNativeClientFrame,
  parseNativeServerFrame,
  parseRemoteEventDownlink,
  parseRemoteEventResult,
  type NativeStreamBinding,
} from './native-stream-protocol.js'

export type { NativeStreamBinding } from './native-stream-protocol.js'

/** WS 无法从浏览器设置请求头且 Cookie 为多标签共享状态：登录/轮换 nonce 改由
 * 升级成功后的首帧下发，客户端只保存在当前 JS realm 的内存中。 */
export interface HandoffRotation {
  readonly nonce: string
  readonly expiresAt: string
}

interface OpenedStream {
  readonly endpoint: string
  readonly sessionId?: string
}

interface EventCorrelation {
  readonly clientId: string
  readonly event: string
}

interface StreamConnection {
  readonly binding: NativeStreamBinding
  readonly upstream: WebSocket
  readonly client: WebSocket
  readonly opened: Map<string, OpenedStream>
  readonly usedStreamIds: Set<string>
  readonly eventClientIds: Set<string>
  readonly eventCorrelations: Map<string, EventCorrelation>
  revoked: boolean
}

export interface NativeStreamGatewayOptions {
  readonly assertBinding: (binding: NativeStreamBinding, frame: unknown) => void
  readonly audit: (
    principal: OwnerPrincipal,
    action: string,
    allowed: boolean,
    denyCode: string | null,
    context: Record<string, unknown>,
  ) => void
}

export interface NativeEventResultRequest {
  readonly loginSessionId: string
  readonly loginTokenHash: string
  readonly principal: OwnerPrincipal
  readonly employeeSessionId: string
  readonly harnessSessionId: string
  readonly runtimeGeneration: string
  readonly result: unknown
}

/**
 * TASK-OMU-12：关停优雅窗口。本地环回上配合型对端的 WS 关闭握手通常在
 * 毫秒级完成；窗口耗尽仍未断开的连接（对端不回应关闭帧、半开 TCP、关停
 * 快照后逃逸的新连接）由 terminate 强制回收，保证关停耗时有确定上界。
 */
const STREAM_CLOSE_GRACE_MS = 2_000

export class NativeStreamGateway {
  private readonly server = new WebSocketServer({ noServer: true })
  private readonly connections = new Set<StreamConnection>()
  private closePromise: Promise<void> | undefined

  constructor(
    private readonly runtime: HarnessRuntime,
    private readonly sessions: OwnerSessionAdapter,
    private readonly governance: NativeStreamGatewayOptions,
  ) {}

  async handleUpgrade(
    request: IncomingMessage,
    socket: Duplex,
    head: Buffer,
    binding: NativeStreamBinding,
    rotation: HandoffRotation,
  ): Promise<void> {
    this.assertBinding(binding, { type: 'open' })
    try {
      this.audit(binding.principal, 'native.stream.admitted', true, null, this.context(binding))
    } catch (error) {
      throw new Error('native-stream-audit-unavailable')
    }
    const cookie = await this.runtime.bridgeCookie(() => {
      // vault 解密存在真实 await；恢复后、创建 WebSocket 前必须重新绑定复核。
      this.assertBinding(binding, { type: 'open' })
    })
    const authority = this.runtime.metadata().authority
    const upstream = new WebSocket(
      `ws://${authority}/api/remote.mux`,
      { headers: { host: authority, cookie } },
    )
    await new Promise<void>((resolve, reject) => {
      upstream.once('open', () => resolve())
      upstream.once('error', () => reject(new Error('native-stream-upstream-unavailable')))
    })
    // 禁用/撤权可能发生在 upstream 连接在途期间；注册、响应头和首帧前最终复核。
    try {
      this.assertBinding(binding, { type: 'open' })
    } catch (error) {
      upstream.close(1008, 'native-stream-revoked')
      throw error
    }
    let accepted = false
    try {
      this.server.handleUpgrade(request, socket, head, (client) => {
        accepted = true
        const connection: StreamConnection = {
          binding: Object.freeze({ ...binding }),
          upstream, client, opened: new Map(), usedStreamIds: new Set(),
          eventClientIds: new Set(), eventCorrelations: new Map(), revoked: false,
        }
        this.connections.add(connection)
        this.bind(connection)
        // 首帧先于任何业务帧下发。用 harness 可解析但无对应 stream 的 item
        // 帧承载：原生客户端忽略它，Boss Agent 客户端据此替换本标签页内存 nonce。
        client.send(JSON.stringify({
          type: 'item',
          streamId: 'boss-agent-handoff',
          value: { type: 'boss-agent-handoff', ...rotation },
        }))
      })
    } finally {
      if (!accepted) upstream.close(1008, 'native-stream-upgrade-failed')
    }
  }

  revoke(
    selector: {
      loginSessionId?: string
      loginTokenHash?: string
      tenantId?: string
      userId?: string
      employeeSessionId?: string
      runtimeGeneration?: string
      runtimeGenerationNot?: string
      all?: boolean
    },
    reason: string,
  ): void {
    for (const connection of [...this.connections]) {
      if (!selector.all && !this.matches(connection, selector)) continue
      this.fail(connection, reason, 'native.stream.revoke')
    }
  }

  /** Consume one correlated event result before any upstream request. */
  assertEventResult(request: NativeEventResultRequest): { readonly event: string } {
    const binding: NativeStreamBinding = {
      loginSessionId: request.loginSessionId,
      loginTokenHash: request.loginTokenHash,
      principal: request.principal,
      employeeSessionId: request.employeeSessionId,
      harnessSessionId: request.harnessSessionId,
      runtimeGeneration: request.runtimeGeneration,
      targetPanel: 'butler',
    }
    this.assertBinding(binding, { type: 'item', value: request.result })
    const result = parseRemoteEventResult(request.result)
    const key = `${result.clientId}:${result.eventId}`
    let correlation: EventCorrelation | undefined
    let owner: StreamConnection | undefined
    for (const connection of this.connections) {
      if (!this.matches(connection, {
        loginSessionId: request.loginSessionId, loginTokenHash: request.loginTokenHash,
        employeeSessionId: request.employeeSessionId,
        runtimeGeneration: request.runtimeGeneration,
      })) continue
      if (connection.binding.harnessSessionId !== request.harnessSessionId
        || connection.binding.targetPanel !== binding.targetPanel) continue
      const candidate = connection.eventCorrelations.get(key)
      if (candidate?.clientId === result.clientId) {
        correlation = candidate
        owner = connection
        break
      }
    }
    if (!correlation || !owner || !owner.eventClientIds.has(result.clientId)) {
      throw new Error('native-stream-event-correlation-denied')
    }
    this.assertEventOutcome(correlation.event, result.outcome)
    owner.eventCorrelations.delete(key)
    return { event: correlation.event }
  }

  private assertEventOutcome(event: string, outcome: Record<string, unknown>): void {
    if (outcome.kind === 'next') return
    if (outcome.kind === 'rejected' && (event === 'approval/request' || event === 'user-questions/request')) {
      return
    }
    if (outcome.kind !== 'result') throw new Error('native-stream-event-result-invalid')
    const value = outcome.value
    if (event === 'approval/request') {
      // Harness one-shot tool approval is not the Boss Agent Owner confirmation plane.
      // Only explicit non-approval outcomes can traverse the existing native RPC.
      if (value === 'allowed-once') throw new Error('native-tool-approval-plane-denied')
      if (value === 'rejected' || value === 'cancelled' || value === 'unavailable') return
      throw new Error('native-stream-event-result-denied')
    }
    if (event === 'user-questions/request') {
      if (!isPlainRecord(value) || !exactKeys(value, ['answers']) || !Array.isArray(value.answers)
        || !value.answers.every(answer => isPlainRecord(answer)
          && typeof answer.id === 'string' && Array.isArray(answer.selected)
          && answer.selected.every(item => typeof item === 'string')
          && (!Object.hasOwn(answer, 'custom') || typeof answer.custom === 'string')
          && Object.keys(answer).every(key => ['id', 'selected', 'custom'].includes(key)))) {
        throw new Error('native-stream-event-result-invalid')
      }
      return
    }
    throw new Error('native-stream-event-result-denied')
  }

  private matches(connection: StreamConnection, selector: {
    loginSessionId?: string
    loginTokenHash?: string
    tenantId?: string
    userId?: string
    employeeSessionId?: string
    runtimeGeneration?: string
    runtimeGenerationNot?: string
  }): boolean {
    const binding = connection.binding
    if (selector.loginSessionId && binding.loginSessionId !== selector.loginSessionId) return false
    if (selector.loginTokenHash && binding.loginTokenHash !== selector.loginTokenHash) return false
    if (selector.tenantId && binding.principal.tenantId !== selector.tenantId) return false
    if (selector.userId && binding.principal.userId !== selector.userId) return false
    if (selector.employeeSessionId && binding.employeeSessionId !== selector.employeeSessionId) return false
    if (selector.runtimeGeneration && binding.runtimeGeneration !== selector.runtimeGeneration) return false
    if (selector.runtimeGenerationNot
      && binding.runtimeGeneration === selector.runtimeGenerationNot) return false
    return Object.values(selector).some(value => value !== undefined)
  }

  private revokeConnection(connection: StreamConnection): void {
    if (connection.revoked) return
    connection.revoked = true
    try {
      connection.opened.clear()
      connection.eventCorrelations.clear()
      connection.eventClientIds.clear()
      connection.client.close(1008, 'native-stream-revoked')
      connection.upstream.close(1008, 'native-stream-revoked')
    } finally {
      this.connections.delete(connection)
    }
  }

  /**
   * 有界关停（TASK-OMU-12 / TEST-OMU-087）：先发 1001 优雅关闭帧并等待
   * STREAM_CLOSE_GRACE_MS；窗口内未完成关闭握手的残余客户端一律 terminate。
   * 幂等：重复调用复用同一关停承诺，不重复发帧、不产生第二次 wss.close。
   */
  close(): Promise<void> {
    this.closePromise ??= this.shutdown()
    return this.closePromise
  }

  private async shutdown(): Promise<void> {
    const tracked = [...this.connections]
    for (const connection of tracked) {
      try {
        connection.client.close(1001, 'gateway closing')
        connection.upstream.close(1001, 'gateway closing')
      } catch {
        // 单连接发帧失败不阻断其余连接的关停回收。
      }
    }
    this.connections.clear()
    const whenServerClosed = new Promise<void>((resolve) => {
      this.server.close(() => resolve())
    })
    let graceTimer: ReturnType<typeof setTimeout> | undefined
    const graceElapsed = new Promise<void>((resolve) => {
      graceTimer = setTimeout(resolve, STREAM_CLOSE_GRACE_MS)
    })
    await Promise.race([whenServerClosed, graceElapsed])
    if (graceTimer) clearTimeout(graceTimer)
    // 宽限耗尽仍在跟踪的客户端套接字强制销毁（含快照后逃逸、对端不回应
    // 关闭帧的连接）；terminate 触发 close 事件后 wss.clients 清空，
    // whenServerClosed 随即兑现，关停耗时存在确定上界。
    for (const client of this.server.clients) client.terminate()
    for (const connection of tracked) connection.upstream.terminate()
    await whenServerClosed
  }

  private bind(connection: StreamConnection): void {
    connection.client.on('message', (...args: unknown[]) => {
      const [data, isBinary] = args as [Buffer | string, boolean]
      if (isBinary) {
        this.deny(connection, 'native-stream-binary-denied')
        return
      }
      try {
        this.receiveClient(connection, data.toString('utf8'))
      } catch (error) {
        this.deny(connection, streamFailureCode(error))
      }
    })
    connection.upstream.on('message', (...args: unknown[]) => {
      const [data, isBinary] = args as [Buffer | string, boolean]
      if (isBinary) {
        this.fail(connection, 'native-stream-upstream-binary', 'native.stream.downlink')
        return
      }
      try {
        this.receiveUpstream(connection, data.toString('utf8'))
      } catch {
        this.fail(connection, 'native-stream-upstream-frame-invalid', 'native.stream.downlink')
      }
    })
    const finish = () => {
      if (connection.revoked) return
      connection.revoked = true
      connection.opened.clear()
      connection.eventCorrelations.clear()
      connection.eventClientIds.clear()
      connection.client.close()
      connection.upstream.close()
      this.connections.delete(connection)
    }
    connection.client.once('close', finish)
    connection.upstream.once('close', finish)
    connection.client.once('error', () => this.fail(
      connection, 'native-stream-client-error', 'native.stream.connection',
    ))
    connection.upstream.once('error', () => this.fail(
      connection, 'native-stream-upstream-error', 'native.stream.connection',
    ))
  }

  private deny(connection: StreamConnection, reason: string): void {
    this.fail(connection, reason, 'native.stream.message')
  }

  private fail(connection: StreamConnection, reason: string, action: string): void {
    if (connection.revoked) return
    try {
      this.audit(connection.binding.principal, action, false, reason, this.context(connection.binding))
    } finally {
      this.revokeConnection(connection)
    }
  }

  private assertBinding(binding: NativeStreamBinding, frame: unknown): void {
    try {
      this.governance.assertBinding(binding, frame)
    } catch (error) {
      throw new Error(error instanceof Error && /^[a-z0-9-]+$/u.test(error.message)
        ? error.message : 'native-stream-authorization-denied')
    }
  }

  private receiveClient(connection: StreamConnection, text: string): void {
    const frame = parseNativeClientFrame(text)
    const opened = connection.opened.get(frame.streamId)
    const authorizedFrame = frame.type === 'open'
      ? {
        ...frame,
        payload: isPlainRecord(frame.payload) && isPlainRecord(frame.payload.args)
          ? { ...frame.payload, args: stripForgedIdentity(frame.payload.args) }
          : frame.payload,
      }
      : frame
    this.assertBinding(connection.binding, authorizedFrame)
    if (frame.type === 'open') {
      if (opened || connection.usedStreamIds.has(frame.streamId)) {
        throw new Error('native-stream-id-replayed')
      }
    } else if (!opened) {
      // Upstream drops item/end/cancel for a stream it no longer owns. A reused
      // or unknown id must never be forwarded as a second logical stream.
      return
    } else if (frame.type === 'item') {
      // Native boot streams in the fixed Harness baseline are downlink-only;
      // event results must use the governed existing /api/$events/result RPC.
      throw new Error('native-stream-uplink-denied')
    } else {
      connection.upstream.send(JSON.stringify(frame))
      connection.opened.delete(frame.streamId)
      if (opened.endpoint === '$events') {
        connection.eventClientIds.clear()
        connection.eventCorrelations.clear()
      }
      return
    }
    const parsed = parseNativeStreamRequest(authorizedFrame)
    if (connection.usedStreamIds.has(parsed.streamId)) throw new Error('native-stream-id-replayed')
    if (connection.opened.has(parsed.streamId)) throw new Error('native-stream-id-duplicate')
    const sessionId = sessionIdFromArgs(parsed.payload.args)
    const globalStream = parsed.endpoint === '$events'
      || parsed.endpoint === 'session/control' || parsed.endpoint === 'account/watch'
      || parsed.endpoint === 'workspace/follow'
    if (!globalStream) {
      if (!sessionId || !this.ownedSessionIds(connection).has(sessionId)) {
        throw new Error('native-session-ownership-denied')
      }
      if (parsed.endpoint !== 'session/follow') {
        this.sessions.projectionForPrincipal(connection.binding.principal, sessionId)
      }
    }
    connection.usedStreamIds.add(parsed.streamId)
    connection.opened.set(parsed.streamId, {
      endpoint: parsed.endpoint,
      ...sessionId ? { sessionId } : {},
    })
    connection.upstream.send(JSON.stringify(parsed))
  }

  private receiveUpstream(connection: StreamConnection, text: string): void {
    const frame = parseNativeServerFrame(text)
    const opened = connection.opened.get(frame.streamId)
    if (!opened) return
    this.assertBinding(connection.binding, frame)
    if (frame.type === 'item') {
      const value = this.filterDownstreamEvent(connection, opened.endpoint, frame.value)
      if (value === undefined) return
      const narrowed = filterStreamValue(
        value,
        opened.sessionId,
        this.ownedSessionIds(connection),
        opened.endpoint,
        this.ownedWorkspaceIds(connection),
      )
      if (narrowed === undefined) return
      connection.client.send(JSON.stringify({ ...frame, value: narrowed }))
      return
    }
    connection.opened.delete(frame.streamId)
    if (opened.endpoint === '$events') {
      connection.eventClientIds.clear()
      connection.eventCorrelations.clear()
    }
    connection.client.send(JSON.stringify(frame))
  }

  private filterDownstreamEvent(
    connection: StreamConnection,
    endpoint: string,
    value: unknown,
  ): unknown {
    if (endpoint !== '$events') return value
    const event = parseRemoteEventDownlink(value)
    if (event.type === 'ready') {
      connection.eventCorrelations.clear()
      connection.eventClientIds.clear()
      connection.eventClientIds.add(event.clientId as string)
      return event
    }
    if (connection.eventClientIds.size !== 1) throw new Error('native-stream-event-generation-invalid')
    const clientId = [...connection.eventClientIds][0]!
    if (event.type === 'waterfall') {
      const agentId = event.agentId as string
      const eventId = event.eventId as string
      if (!this.ownedSessionIds(connection).has(agentId)) {
        throw new Error('native-stream-event-scope-denied')
      }
      const key = `${clientId}:${eventId}`
      if (connection.eventCorrelations.has(key)) throw new Error('native-stream-event-id-replayed')
      connection.eventCorrelations.set(key, {
        clientId, event: event.event as string,
      })
      return event
    }
    if (event.type === 'cancel') {
      connection.eventCorrelations.delete(`${clientId}:${event.eventId as string}`)
      return event
    }
    return event
  }

  private ownedSessionIds(connection: StreamConnection): ReadonlySet<string> {
    return new Set(this.sessions.ownedHarnessSessionIds(connection.binding.principal))
  }

  private ownedWorkspaceIds(connection: StreamConnection): ReadonlySet<string> {
    return this.sessions.ownedWorkspaceIds(connection.binding.principal)
  }

  private context(binding: NativeStreamBinding, frame?: unknown): Record<string, unknown> {
    const context: Record<string, unknown> = {
      loginSessionId: binding.loginSessionId,
      employeeSessionId: binding.employeeSessionId,
      harnessSessionId: binding.harnessSessionId,
      runtimeGeneration: binding.runtimeGeneration,
      targetPanel: binding.targetPanel,
    }
    if (isPlainRecord(frame)) {
      if (typeof frame.type === 'string' && frame.type.length <= 128) context.event = frame.type
      if (typeof frame.streamId === 'string' && frame.streamId.length <= 128) context.streamId = frame.streamId
      if (typeof frame.endpoint === 'string' && frame.endpoint.length <= 128) context.endpoint = frame.endpoint
      if (isPlainRecord(frame.value) && typeof frame.value.method === 'string'
        && frame.value.method.length <= 128) context.method = frame.value.method
    }
    return context
  }

  private audit(
    principal: OwnerPrincipal,
    action: string,
    allowed: boolean,
    denyCode: string | null,
    context: Record<string, unknown>,
  ): void {
    this.governance.audit(principal, action, allowed, denyCode, context)
  }
}

export function filterStreamValue(
  value: unknown,
  sessionId: string | undefined,
  ownedSessionIds: ReadonlySet<string>,
  endpoint = '',
  ownedWorkspaceIds: ReadonlySet<string> = new Set(),
): unknown {
  if (endpoint === 'workspace/follow') {
    return filterWorkspaceValue(value, ownedSessionIds, ownedWorkspaceIds)
  }
  if (endpoint === 'session/follow') {
    if (sessionId === undefined || !ownedSessionIds.has(sessionId)) return undefined
    const referenced = sessionIdsIn(value, new Set(), 0, false)
    return [...referenced].every((id) => id === sessionId) ? value : undefined
  }
  const referenced = sessionIdsIn(value)
  if (referenced.size === 0) {
    if (sessionId !== undefined) return undefined
    return value
  }
  if (![...referenced].every((id) => ownedSessionIds.has(id) && (sessionId === undefined || id === sessionId))) {
    return undefined
  }
  if (!isPlainRecord(value)) return value
  const result: Record<string, unknown> = { ...value }
  if (isPlainRecord(value.projections)) {
    result.projections = Object.fromEntries(
      Object.entries(value.projections).filter(([id]) => ownedSessionIds.has(id)),
    )
  }
  for (const key of ['items', 'sessions'] as const) {
    if (Array.isArray(value[key])) {
      result[key] = value[key].filter((item) => ownedSessionValue(item, ownedSessionIds))
    }
  }
  for (const key of ['archivedSessionIds', 'pinnedSessionIds'] as const) {
    if (Array.isArray(value[key])) {
      result[key] = value[key].filter((id): id is string =>
        typeof id === 'string' && ownedSessionIds.has(id))
    }
  }
  return result
}

/**
 * TEST-OMU-080（R3 安全复审 F2）：harness workspace/follow 每代先发一帧
 * `{type:'baseline',value:WorkspaceBaseline}`，再发 upsert/remove/order/
 * archived/pinned 增量帧。旧实现只认扁平顶层字段，真实嵌套帧整体绕过过滤，
 * 泄漏宿主 path、title 与外部会话 id。工作区实体按 Principal 归属工作区集合
 * 整实体保留或丢弃；会话 id 数组再按归属会话集合清洗；未知判别帧 fail-closed
 * 丢弃，防止未来帧形状绕过过滤。
 */
function filterWorkspaceValue(
  value: unknown,
  ownedSessionIds: ReadonlySet<string>,
  ownedWorkspaceIds: ReadonlySet<string>,
): unknown {
  // R3 R-3 纵深防御（fail-closed）：workspace/follow 帧契约保证 value 为对象；
  // 原始值/数组/异类原型无法按归属判别，原样透传等于放行未过滤载荷，一律丢帧。
  if (!isPlainRecord(value)) return undefined
  // 无判别字段的扁平载荷：早期纯函数夹具形状，按 baseline 同口径收敛。
  if (value.type === undefined) {
    return filterWorkspaceBaseline(value, ownedSessionIds, ownedWorkspaceIds)
  }
  switch (value.type) {
    case 'baseline':
      // 同上：baseline 的 .value 必须是可过滤对象，非对象 fail-closed 丢帧。
      if (!isPlainRecord(value.value)) return undefined
      return {
        ...value,
        value: filterWorkspaceBaseline(value.value, ownedSessionIds, ownedWorkspaceIds),
      }
    case 'upsert': {
      if (!isPlainRecord(value.workspace)
        || !ownedWorkspaceIds.has(String(value.workspace.workspaceId))) {
        return undefined
      }
      return { ...value, workspace: scrubWorkspace(value.workspace, ownedSessionIds) }
    }
    case 'remove':
      return ownedWorkspaceIds.has(String(value.workspaceId)) ? value : undefined
    case 'order':
      return Array.isArray(value.workspaceIds)
        ? {
            ...value,
            workspaceIds: value.workspaceIds.filter(id => ownedWorkspaceIds.has(String(id))),
          }
        : value
    case 'archived':
      return Array.isArray(value.archivedSessionIds)
        ? {
            ...value,
            archivedSessionIds: value.archivedSessionIds.filter(
              id => typeof id === 'string' && ownedSessionIds.has(id),
            ),
          }
        : value
    case 'pinned':
      return Array.isArray(value.pinnedSessionIds)
        ? {
            ...value,
            pinnedSessionIds: value.pinnedSessionIds.filter(
              id => typeof id === 'string' && ownedSessionIds.has(id),
            ),
          }
        : value
    default:
      return undefined
  }
}

function filterWorkspaceBaseline(
  baseline: Record<string, unknown>,
  ownedSessionIds: ReadonlySet<string>,
  ownedWorkspaceIds: ReadonlySet<string>,
): Record<string, unknown> {
  const result: Record<string, unknown> = { ...baseline }
  if (Array.isArray(baseline.items)) {
    result.items = baseline.items
      .filter(item => isPlainRecord(item) && ownedWorkspaceIds.has(String(item.workspaceId)))
      .map(item => scrubWorkspace(item, ownedSessionIds))
  }
  for (const key of ['archivedSessionIds', 'pinnedSessionIds'] as const) {
    if (Array.isArray(baseline[key])) {
      result[key] = baseline[key].filter(id => typeof id === 'string' && ownedSessionIds.has(id))
    }
  }
  return result
}

function scrubWorkspace(
  workspace: Record<string, unknown>,
  ownedSessionIds: ReadonlySet<string>,
): Record<string, unknown> {
  if (!Array.isArray(workspace.sessionIds)) return { ...workspace }
  return {
    ...workspace,
    sessionIds: workspace.sessionIds.filter(id => typeof id === 'string' && ownedSessionIds.has(id)),
  }
}

function ownedSessionValue(value: unknown, sessionIds: ReadonlySet<string>): boolean {
  if (!isPlainRecord(value)) return false
  const id = value.sessionId ?? value.agentId ?? value.employeeSessionId
  return typeof id === 'string' && sessionIds.has(id)
}

function sessionIdsIn(
  value: unknown,
  result = new Set<string>(),
  depth = 0,
  projectionKeysAreSessions = true,
): ReadonlySet<string> {
  if (depth > 8 || value === null || typeof value !== 'object') return result
  if (Array.isArray(value)) {
    for (const item of value) sessionIdsIn(item, result, depth + 1, projectionKeysAreSessions)
    return result
  }
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if ((key === 'sessionId' || key === 'agentId' || key === 'employeeSessionId')
      && typeof item === 'string' && item.length > 0) result.add(item)
    if (projectionKeysAreSessions && key === 'projections' && isPlainRecord(item)) {
      for (const id of Object.keys(item)) if (id.length > 0) result.add(id)
    }
    sessionIdsIn(item, result, depth + 1, projectionKeysAreSessions)
  }
  return result
}

function streamFailureCode(error: unknown): string {
  return error instanceof Error && /^[a-z0-9-]+$/u.test(error.message)
    ? error.message : 'native-stream-frame-invalid'
}

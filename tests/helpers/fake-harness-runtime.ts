import { basename, join } from 'node:path'
import { Readable } from 'node:stream'
import type { IncomingMessage } from 'node:http'
import type {
  HarnessEventStream,
  HarnessNativeResponse,
  HarnessRpcResult,
  HarnessRuntime,
  HarnessRuntimeMetadata,
} from '@boss-agent/owner-web'

export class FakeHarnessRuntime implements HarnessRuntime {
  readonly calls: Array<{ method: string; args: unknown }> = []
  readonly nativeCalls: string[] = []
  readonly rawCalls: Array<{ path: string; body: unknown }> = []
  readonly created = new Set<string>()
  readonly sessionMetadata = new Map<string, { blank?: boolean }>()
  readonly eventStreams: Array<{ readonly source: Readable; push(chunk: string): void }> = []
  failPresetSelection = false
  failWorkspaceRenameCode?: string
  onSessionCreate?: (sessionId: string) => void
  onNativeEventStream?: (source: Readable) => void
  private employeeWorkspaceCount = 0
  readonly workspaceIdsByPath = new Map<string, string>()
  workspaceIdForPath?: (path: string) => string | undefined

  constructor(
    readonly home: string,
    private current: HarnessRuntimeMetadata,
  ) {}

  metadata(): HarnessRuntimeMetadata {
    return { ...this.current }
  }

  restart(runtimeGeneration: string): void {
    this.current = { ...this.current, runtimeGeneration }
  }

  setAuthority(authority: string): void {
    this.current = { ...this.current, authority }
  }

  async rpc<T = unknown>(
    method: string,
    args: unknown,
    beforeForward?: () => void,
  ): Promise<HarnessRpcResult<T>> {
    beforeForward?.()
    this.calls.push({ method, args })
    if (method === 'agentPresets/list') {
      return {
        httpStatus: 200,
        value: { presets: [{ id: 'owner-stable', isDefault: true }] } as T,
      }
    }
    if (method === 'session/create') {
      const request = (args as { request: { sessionId: string } }).request
      this.created.add(request.sessionId)
      this.onSessionCreate?.(request.sessionId)
      return { httpStatus: 200, value: { sessionId: request.sessionId } as T }
    }
    if (method === 'workspace/create') {
      const request = (args as { request: { path: string } }).request
      const timestamp = '2026-11-12T00:00:00.000Z'
      const isEmployeeWorkspace = request.path.includes('Boss Agent-AI-')
      const existingWorkspaceId = this.workspaceIdForPath?.(request.path) ?? this.workspaceIdsByPath.get(request.path)
      const workspaceId = existingWorkspaceId ?? (isEmployeeWorkspace
        ? `workspace-employee-${++this.employeeWorkspaceCount}`
        : 'workspace-owner')
      this.workspaceIdsByPath.set(request.path, workspaceId)
      const title = isEmployeeWorkspace ? basename(request.path) : 'Boss Agent-Owner-Workspace'
      return {
        httpStatus: 200,
        value: {
          workspace: {
            workspaceId,
            title,
            path: request.path,
            sessionIds: [],
            createdAt: timestamp,
            updatedAt: timestamp,
          },
          created: true,
        } as T,
      }
    }
    if (method === 'workspace/archiveSession' || method === 'workspace/unarchiveSession') {
      return { httpStatus: 200, value: undefined as T }
    }
    if (method === 'workspace/rename') {
      const request = (args as { request: { workspaceId: string; title: string } }).request
      if (this.failWorkspaceRenameCode) {
        return { httpStatus: 400, errorCode: this.failWorkspaceRenameCode }
      }
      const timestamp = '2026-11-12T00:00:00.000Z'
      return {
        httpStatus: 200,
        value: {
          workspace: {
            workspaceId: request.workspaceId,
            title: request.title,
            path: join(this.home, request.title),
            sessionIds: [],
            createdAt: timestamp,
            updatedAt: timestamp,
          },
        } as T,
      }
    }
    if (method === 'agentPresets/select') {
      const input = args as { agentPreset: string }
      return this.failPresetSelection
        ? { httpStatus: 200, value: 'different-preset' as T }
        : { httpStatus: 200, value: input.agentPreset as T }
    }
    if (method === 'session/list') {
      return {
        httpStatus: 200,
        value: {
          items: [...this.created].map((sessionId) => ({
            sessionId, ...(this.sessionMetadata.get(sessionId) ?? {}),
          })),
        } as T,
      }
    }
    if (method === 'skills/list') return { httpStatus: 200, value: { skills: [] } as T }
    if (method === 'settings/describe') return { httpStatus: 200, value: { settings: {} } as T }
    if (method === 'session/prompt') return { httpStatus: 200, value: { accepted: true } as T }
    if (method === 'session/page') return { httpStatus: 200, value: { records: [] } as T }
    if (method === 'session/projections') return { httpStatus: 200, value: { projections: {} } as T }
    if (method === 'session/cancel') return { httpStatus: 200, value: { cancelled: true } as T }
    return { httpStatus: 403, errorCode: 'fake-rpc-not-allowed' }
  }

  async rawRpc(path: string, body: unknown, beforeForward?: () => void): Promise<HarnessNativeResponse> {
    beforeForward?.()
    this.rawCalls.push({ path, body })
    const envelope = body as { rpcId?: string; method?: string; payload?: { args?: Record<string, unknown> } }
    const method = envelope.method ?? ''
    const args = envelope.payload?.args ?? {}
    let value: unknown
    if (method === 'settings/describe') value = { settings: {} }
    else if (method === 'agentPresets/list') value = { presets: [{ id: 'owner-stable', isDefault: true }] }
    else if (method === 'session/list') value = {
      items: [...this.created].map(sessionId => ({
        sessionId, ...(this.sessionMetadata.get(sessionId) ?? {}),
      })),
    }
    else if (method === 'session/prompt') value = { accepted: true }
    else if (method === 'session/page') value = { records: [] }
    else if (method === 'session/projections') value = { projections: {} }
    else if (method === 'session/cancel') value = { cancelled: true }
    else if (method === '$events/result') value = { accepted: true }
    else if (method === 'skills/list') value = { skills: [] }
    else if (method === 'session/create') {
      const request = args.request as { sessionId: string }
      this.created.add(request.sessionId)
      value = { sessionId: request.sessionId }
    } else if (method === 'workspace/create') {
      const request = args.request as { path: string }
      const timestamp = '2026-11-12T00:00:00.000Z'
      const isEmployeeWorkspace = request.path.includes('Boss Agent-AI-')
      const workspaceId = isEmployeeWorkspace ? 'workspace-employee' : 'workspace-owner'
      const title = isEmployeeWorkspace ? basename(request.path) : 'Boss Agent-Owner-Workspace'
      value = {
        workspace: {
          workspaceId,
          title,
          path: request.path,
          sessionIds: [],
          createdAt: timestamp,
          updatedAt: timestamp,
        },
        created: true,
      }
    } else if (method === 'workspace/rename') {
      const request = args.request as { workspaceId: string; title: string }
      value = { workspace: { workspaceId: request.workspaceId, title: request.title } }
    } else {
      return {
        status: 200,
        contentType: 'application/json',
        body: Buffer.from(JSON.stringify({
          type: 'server-response', rpcId: envelope.rpcId,
          result: { ok: false, error: { code: 'fake-rpc-not-allowed', message: 'denied' } },
        })),
      }
    }
    return {
      status: 200,
      contentType: 'application/json',
      body: Buffer.from(JSON.stringify({
        type: 'server-response', rpcId: envelope.rpcId,
        result: { ok: true, value },
      })),
    }
  }

  async bridgeCookie(beforeForward?: () => void): Promise<string> {
    beforeForward?.()
    return 'dsh-auth=synthetic-harness-cookie'
  }

  async native(path: string, beforeForward?: () => void): Promise<HarnessNativeResponse> {
    beforeForward?.()
    this.nativeCalls.push(path)
    return { status: 200, contentType: 'text/html; charset=utf-8', body: Buffer.from('<html>native-shell</html>') }
  }

  async openNativeEventStream(path: string, beforeForward?: () => void): Promise<HarnessEventStream> {
    beforeForward?.()
    this.nativeCalls.push(path)
    if (path !== '/plugins/events') throw new Error('harness-native-path-denied')
    const source = new Readable({ read() {} })
    source.push(': connected\n\n')
    const stream = {
      source,
      push: (chunk: string): void => { if (!source.destroyed) source.push(chunk) },
    }
    this.eventStreams.push(stream)
    this.onNativeEventStream?.(source)
    return {
      contentType: 'text/event-stream',
      source: source as unknown as IncomingMessage,
      destroy: error => {
        stream.push = () => {}
        source.destroy(error)
      },
    }
  }
}

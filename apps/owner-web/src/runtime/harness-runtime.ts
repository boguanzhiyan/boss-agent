import { randomUUID } from 'node:crypto'
import { request, type IncomingMessage } from 'node:http'
import { isIP } from 'node:net'
import type { CredentialBinding, CredentialVault } from '@boss-agent/credential-vault'

export interface HarnessRuntimeMetadata {
  readonly runtimeGeneration: string
  readonly authority: string
  readonly profileVersion: string
  readonly harnessCommit: string
}

export interface HarnessRpcResult<T = unknown> {
  readonly httpStatus: number
  readonly value?: T
  readonly errorCode?: string
}

export interface HarnessNativeResponse {
  readonly status: number
  readonly contentType: string
  readonly body: Buffer
}

export interface HarnessEventStream {
  readonly contentType: string
  readonly source: IncomingMessage
  readonly destroy: (error?: Error) => Promise<void> | void
}

/**
 * ACC-OMU-002：由 Principal/绑定关系派生的同步复核。必须在凭据读取的
 * await 恢复后、创建 HTTP request/WebSocket 之前调用，避免禁用穿透解密窗口。
 */
export type HarnessForwardGuard = () => void

export interface HarnessRuntime {
  readonly home: string
  metadata(): HarnessRuntimeMetadata
  rpc<T = unknown>(method: string, args: unknown, beforeForward?: HarnessForwardGuard): Promise<HarnessRpcResult<T>>
  rawRpc(path: string, body: unknown, beforeForward?: HarnessForwardGuard): Promise<HarnessNativeResponse>
  bridgeCookie(beforeForward?: HarnessForwardGuard): Promise<string>
  native(path: string, beforeForward?: HarnessForwardGuard): Promise<HarnessNativeResponse>
  openNativeEventStream(path: string, beforeForward?: HarnessForwardGuard): Promise<HarnessEventStream>
}

export class VaultedHarnessRuntime implements HarnessRuntime {
  constructor(
    readonly home: string,
    private readonly vault: CredentialVault,
    private readonly current: HarnessRuntimeMetadata,
    private readonly identity: {
      tenantId: string
      runtimeId: string
      credentialRef: string
    },
    private readonly options: { timeoutMs?: number; maxBytes?: number } = {},
  ) {}

  metadata(): HarnessRuntimeMetadata {
    return { ...this.current }
  }

  binding(): CredentialBinding {
    return {
      domain: 'harness-bridge',
      tenantId: this.identity.tenantId,
      runtimeId: this.identity.runtimeId,
      credentialRef: this.identity.credentialRef,
      runtimeGeneration: this.current.runtimeGeneration,
      authority: this.current.authority,
      profileVersion: this.current.profileVersion,
      harnessCommit: this.current.harnessCommit,
    }
  }

  async rpc<T = unknown>(method: string, args: unknown, beforeForward?: HarnessForwardGuard): Promise<HarnessRpcResult<T>> {
    if (!/^[a-z0-9][a-z0-9/-]*$/iu.test(method) || method.includes('..') || method.includes('//')) {
      throw new Error('harness-rpc-method-denied')
    }
    const path = method.split('/').map((part) => encodeURIComponent(part)).join('/')
    const response = await this.send('POST', `/api/${path}`, {
      'content-type': 'application/json',
    }, JSON.stringify({
      type: 'client-request',
      rpcId: `boss-agent-owner-${randomUUID()}`,
      method,
      payload: { args },
    }), beforeForward)
    if (response.status !== 200) return { httpStatus: response.status }
    try {
      const envelope = JSON.parse(response.body.toString('utf8')) as {
        result?: { ok?: boolean; value?: T; error?: { code?: string } }
      }
      if (envelope.result?.ok !== true) {
        return { httpStatus: response.status, errorCode: envelope.result?.error?.code ?? 'harness-rpc-failed' }
      }
      return { httpStatus: response.status, value: envelope.result.value }
    } catch {
      return { httpStatus: response.status, errorCode: 'harness-rpc-response-invalid' }
    }
  }

  async rawRpc(path: string, body: unknown, beforeForward?: HarnessForwardGuard): Promise<HarnessNativeResponse> {
    if (!path.startsWith('/api/') || path.startsWith('//') || path.includes('..')) {
      throw new Error('harness-raw-rpc-path-denied')
    }
    if (!isPlainRecord(body) || body.type !== 'client-request'
      || typeof body.rpcId !== 'string' || body.rpcId.length === 0
      || typeof body.method !== 'string' || body.method.length === 0
      || !isPlainRecord(body.payload)) {
      throw new Error('harness-raw-rpc-envelope-invalid')
    }
    return this.send('POST', path, { 'content-type': 'application/json' }, JSON.stringify(body), beforeForward)
  }

  async bridgeCookie(beforeForward?: HarnessForwardGuard): Promise<string> {
    const cookie = await this.vault.get(this.binding(), {
      service: 'runtime-gateway',
      tenantId: this.identity.tenantId,
      runtimeId: this.identity.runtimeId,
    })
    beforeForward?.()
    return cookie
  }

  async native(path: string, beforeForward?: HarnessForwardGuard): Promise<HarnessNativeResponse> {
    if (!path.startsWith('/') || path.startsWith('//') || new URL(path, 'http://loopback').searchParams.has('token')) {
      throw new Error('harness-native-path-denied')
    }
    return this.send('GET', path, {}, undefined, beforeForward)
  }

  async openNativeEventStream(path: string, beforeForward?: HarnessForwardGuard): Promise<HarnessEventStream> {
    if (!path.startsWith('/') || path.startsWith('//') || new URL(path, 'http://loopback').searchParams.has('token')) {
      throw new Error('harness-native-path-denied')
    }
    const target = loopbackAuthority(this.current.authority)
    const cookie = await this.vault.get(this.binding(), {
      service: 'runtime-gateway',
      tenantId: this.identity.tenantId,
      runtimeId: this.identity.runtimeId,
    })
    beforeForward?.()
    return new Promise<HarnessEventStream>((resolve, reject) => {
      const req = request({
        hostname: target.hostname,
        port: target.port,
        method: 'GET',
        path,
        headers: {
          host: this.current.authority,
          cookie,
          accept: 'text/event-stream',
        },
      }, (response) => {
        if (response.statusCode !== 200) {
          const chunks: Buffer[] = []
          response.on('data', (chunk: Buffer) => {
            if (chunks.reduce((size, item) => size + item.length, 0) < 1_048_576) chunks.push(chunk)
          })
          response.once('end', () => reject(new Error(Buffer.concat(chunks).toString('utf8') || 'harness-native-event-stream-failed')))
          return
        }
        resolve({
          contentType: String(response.headers['content-type'] ?? 'text/event-stream'),
          source: response,
          destroy: error => {
            response.destroy(error)
          },
        })
      })
      req.once('error', reject)
      req.end()
    })
  }

  private async send(
    method: 'GET' | 'POST',
    path: string,
    headers: Record<string, string>,
    body?: string,
    beforeForward?: HarnessForwardGuard,
  ): Promise<HarnessNativeResponse> {
    const target = loopbackAuthority(this.current.authority)
    const cookie = await this.vault.get(this.binding(), {
      service: 'runtime-gateway',
      tenantId: this.identity.tenantId,
      runtimeId: this.identity.runtimeId,
    })
    // vault.get/decrypt 含真实 await；禁用可能在这期间提交。必须在创建
    // request 和 req.end() 之前重新复核 Principal/绑定，不能只靠调用方前置检查。
    beforeForward?.()
    const payload = body === undefined ? undefined : Buffer.from(body)
    return new Promise<HarnessNativeResponse>((resolve, reject) => {
      const req = request({
        hostname: target.hostname,
        port: target.port,
        method,
        path,
        headers: {
          host: this.current.authority,
          cookie,
          accept: 'application/json, text/html, application/octet-stream',
          ...headers,
          ...payload === undefined ? {} : { 'content-length': payload.length },
        },
      }, (response) => {
        const chunks: Buffer[] = []
        let size = 0
        response.on('data', (chunk: Buffer) => {
          size += chunk.length
          if (size > (this.options.maxBytes ?? 10_485_760)) {
            response.destroy(new Error('harness-native-response-too-large'))
            return
          }
          chunks.push(Buffer.from(chunk))
        })
        response.once('error', reject)
        response.on('end', () => resolve({
          status: response.statusCode ?? 0,
          contentType: String(response.headers['content-type'] ?? 'application/octet-stream'),
          body: Buffer.concat(chunks),
        }))
      })
      req.setTimeout(this.options.timeoutMs ?? 10_000, () => req.destroy(new Error('harness-native-timeout')))
      req.once('error', reject)
      req.end(payload)
    })
  }
}

function loopbackAuthority(authority: string): { hostname: string; port: number } {
  const url = new URL(`http://${authority}`)
  if (url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new Error('harness-authority-invalid')
  }
  const hostname = url.hostname.replace(/^\[|\]$/gu, '')
  if ((hostname !== '127.0.0.1' && hostname !== '::1') || isIP(hostname) === 0) {
    throw new Error('harness-loopback-required')
  }
  const port = Number(url.port)
  if (!Number.isSafeInteger(port) || port < 1 || port > 65_535) throw new Error('harness-authority-invalid')
  return { hostname, port }
}

// TEST-OMU-083：与 native-rpc/native-stream-protocol 同口径，拒绝原型被
// 替换的对象；rawRpc 信封虽为服务端组装，同信任链统一硬化口径以防后续漂移。
function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const prototype: unknown = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

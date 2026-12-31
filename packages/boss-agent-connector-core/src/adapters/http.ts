/**
 * HTTP adapter：收编 @boss-agent/connector-http 为统一 ConnectorAdapter。
 *
 * 行为约束（allowlist/DNS IP 固定/重定向复检/超时/maxBytes）全部由原实现
 * ReadOnlyHttpClient 承担；本文件只做接口形状转换，不复制、不弱化检查。
 *
 * 凭证模型：ReadOnlyHttpClient 不接受认证头（纯只读）；带凭证的受控 API 调用
 * 属于 P8 Action/写路径，本 adapter 首期对非空 credential fail-loud。
 */
import { ReadOnlyHttpClient } from '@boss-agent/connector-http'
import {
  ConnectorQueryError,
  type ConnectorAdapter,
  type ConnectorCaller,
  type ControlledQueryPlan,
  type HealthReport,
  type QueryResult,
} from '../index.js'

export interface HttpAdapterOptions {
  readonly allowlist: readonly string[]
  readonly allowPrivate?: boolean
  readonly timeoutMs?: number
  readonly maxBytes?: number
  readonly maxRedirects?: number
}

export function createHttpAdapter(options: HttpAdapterOptions): ConnectorAdapter {
  const client = new ReadOnlyHttpClient(options)
  return {
    kind: 'http',
    async testConnection(config, credential): Promise<HealthReport> {
      const started = Date.now()
      try {
        assertNoCredential(credential)
        const url = requireUrl(config)
        await client.getJson(url, {})
        return { status: 'up', durationMs: Date.now() - started, httpStatus: null }
      } catch (error) {
        if (error instanceof ConnectorQueryError) {
          return { status: 'down', durationMs: Date.now() - started, reason: error.kind }
        }
        return { status: 'down', durationMs: Date.now() - started, reason: reasonOf(error) }
      }
    },
    async executeQuery(plan, caller): Promise<QueryResult> {
      assertCaller(caller)
      throw new ConnectorQueryError('configuration', 'http-adapter-query-not-supported')
    },
  }
}

/**
 * http 的"查询"语义是取回 JSON 文档而非行集；首期 EIP 数据查询仅面向
 * 数据库 adapter（mysql/sqlite）。本 adapter 保留在 Registry 中用于连接
 * 测试与未来的 OpenAPI adapter 底座，executeQuery 显式不支持。
 */
export function createHttpDocumentFetcher(options: HttpAdapterOptions): {
  fetchJson: (url: string) => Promise<unknown>
} {
  const client = new ReadOnlyHttpClient(options)
  return {
    async fetchJson(url: string): Promise<unknown> {
      const result = await client.getJson(url, {})
      return result.data
    },
  }
}

function assertNoCredential(credential: string | null | undefined): void {
  if (credential !== null && credential !== undefined && credential !== '') {
    throw new ConnectorQueryError('configuration', 'http-adapter-credential-denied')
  }
}

function assertCaller(caller: ConnectorCaller): void {
  if (typeof caller?.tenant !== 'string' || caller.tenant.length === 0) {
    throw new ConnectorQueryError('configuration', 'connector-caller-required')
  }
}

function requireUrl(config: Readonly<Record<string, unknown>>): string {
  const url = config['url']
  if (typeof url !== 'string' || url.length === 0) {
    throw new ConnectorQueryError('configuration', 'http-url-required')
  }
  return url
}

function reasonOf(error: unknown): HealthReport['reason'] {
  const message = error instanceof Error ? error.message : String(error)
  if (message.includes('http-target-not-allowlisted') || message.includes('http-url-secret')) return 'configuration'
  if (message.includes('http-protocol') || message.includes('http-query-secret')) return 'configuration'
  if (message.includes('aborted') || message.includes('timeout')) return 'timeout'
  return 'network'
}

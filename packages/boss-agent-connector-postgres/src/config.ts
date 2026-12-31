/**
 * PostgreSQL 连接配置解析与安全校验（E1：MySQL 验收后的第二 connector）。
 *
 * 安全边界与 boss-agent-connector-mysql 完全同构（同一审查口径）：
 * - 主机 allowlist：目标主机必须命中白名单（对齐 ReadOnlyHttpClient 范式）；
 * - 私网地址默认拒绝（allowPrivateHosts 显式开启仅限开发/受控测试 profile）；
 * - 凭证不落配置对象：credential 仅作为调用入参一次性传入；
 * - 只读会话：连接建立后立即 SET default_transaction_read_only。
 *
 * 实现纪律：与 mysql adapter 同一套 allowlist/私网判定/超时 clamp 逻辑，
 * 仅错误码前缀与错误分类面（PostgreSQL SQLSTATE）不同——零架构改动，
 * 新增外部系统只增 adapter（E1 验收项：治理链一行不改）。
 */
import { isIP } from 'node:net'

export type PostgresErrorKind =
  | 'timeout'
  | 'upstream-4xx'
  | 'upstream-5xx'
  | 'bad-response'
  | 'network'
  | 'deadline-exceeded'
  | 'cancelled'
  | 'configuration'

export interface PostgresConnectionConfig {
  readonly host: string
  readonly port: number
  readonly database: string
  /** 目标 schema（introspection 与受控查询的 search_path）；缺省 public。 */
  readonly schema: string
  readonly user: string
  readonly connectTimeoutMs: number
  readonly queryTimeoutMs: number
  readonly maxRows: number
}

export interface PostgresAdapterOptions {
  /** 主机白名单；空列表 = 拒绝一切目标（fail-closed）。 */
  readonly allowedHosts: readonly string[]
  /** 仅受控测试环境可开（docker 容器映射 127.0.0.1）；生产装配必须省略。 */
  readonly allowPrivateHosts?: boolean
  readonly connectTimeoutMs?: number
  readonly queryTimeoutMs?: number
  readonly maxRows?: number
}

const DEFAULT_CONNECT_TIMEOUT_MS = 5_000
const DEFAULT_QUERY_TIMEOUT_MS = 10_000
const MAX_QUERY_TIMEOUT_MS = 30_000
const DEFAULT_MAX_ROWS = 1_000
const MAX_ROWS_CAP = 10_000

const PRIVATE_HOST_PATTERNS: readonly RegExp[] = [
  /^localhost$/i,
  /^127\./,
  /^10\./,
  /^192\.168\./,
  /^172\.(1[6-9]|2\d|3[01])\./,
  /^0\./,
  /^169\.254\./,
  /^::1$/,
  /^\[?::1\]?$/,
  /^fe80:/i,
  /^fc00:/i,
  /^fd[0-9a-f]{2}:/i,
]

const HOSTNAME_PATTERN = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/i
const DATABASE_PATTERN = /^[a-z0-9_$]{1,64}$/i
const USER_PATTERN = /^[a-z0-9_$.-]{1,32}$/i

/** 配置校验唯一入口：任何字段不合法抛 configuration 类错误（fail-loud）。 */
export function resolvePostgresConfig(
  raw: Readonly<Record<string, unknown>>,
  options: PostgresAdapterOptions,
  credential: string | null,
): PostgresConnectionConfig {
  const host = requireString(raw, 'host', 'postgres-host-required')
  const normalizedHost = host.toLowerCase()
  if (!HOSTNAME_PATTERN.test(normalizedHost) && isIP(normalizedHost) === 0) {
    throw kindError('configuration', 'postgres-host-invalid')
  }
  if (options.allowedHosts.length === 0) throw kindError('configuration', 'postgres-allowlist-empty')
  if (!options.allowedHosts.map((h) => h.toLowerCase()).includes(normalizedHost)) {
    throw kindError('configuration', 'postgres-host-not-allowlisted')
  }
  if (!options.allowPrivateHosts && isPrivateHost(normalizedHost)) {
    throw kindError('configuration', 'postgres-private-host-denied')
  }

  const port = raw['port'] === undefined ? 5432 : requireNumber(raw, 'port', 'postgres-port-invalid')
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw kindError('configuration', 'postgres-port-invalid')
  }

  const database = requireString(raw, 'database', 'postgres-database-required')
  if (!DATABASE_PATTERN.test(database)) throw kindError('configuration', 'postgres-database-invalid')

  // schema 可选（缺省 public）；标识符口径与 database 同一白名单。
  const schema = raw['schema'] === undefined ? 'public' : requireString(raw, 'schema', 'postgres-schema-invalid')
  if (!DATABASE_PATTERN.test(schema)) throw kindError('configuration', 'postgres-schema-invalid')

  const user = requireString(raw, 'user', 'postgres-user-required')
  if (!USER_PATTERN.test(user)) throw kindError('configuration', 'postgres-user-invalid')

  const password = credential
  if (typeof password !== 'string' || password.length === 0) {
    throw kindError('configuration', 'postgres-credential-required')
  }

  const connectTimeoutMs = clampTimeout(
    raw['connectTimeoutMs'] ?? options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS,
    'postgres-connect-timeout-invalid',
  )
  const queryTimeoutMs = clampTimeout(
    raw['queryTimeoutMs'] ?? options.queryTimeoutMs ?? DEFAULT_QUERY_TIMEOUT_MS,
    'postgres-query-timeout-invalid',
  )
  if (queryTimeoutMs > MAX_QUERY_TIMEOUT_MS) throw kindError('configuration', 'postgres-query-timeout-cap-exceeded')

  const maxRows = raw['maxRows'] ?? options.maxRows ?? DEFAULT_MAX_ROWS
  if (typeof maxRows !== 'number' || !Number.isSafeInteger(maxRows) || maxRows < 1 || maxRows > MAX_ROWS_CAP) {
    throw kindError('configuration', 'postgres-max-rows-invalid')
  }

  return { host: normalizedHost, port, database, schema, user, connectTimeoutMs, queryTimeoutMs, maxRows }
}

export function isPrivateHost(host: string): boolean {
  return PRIVATE_HOST_PATTERNS.some((pattern) => pattern.test(host))
}

function requireString(raw: Readonly<Record<string, unknown>>, key: string, code: string): string {
  const value = raw[key]
  if (typeof value !== 'string' || value.length === 0) throw kindError('configuration', code)
  return value
}

function requireNumber(raw: Readonly<Record<string, unknown>>, key: string, code: string): number {
  const value = raw[key]
  if (typeof value !== 'number') throw kindError('configuration', code)
  return value
}

function clampTimeout(value: unknown, code: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 100) {
    throw kindError('configuration', code)
  }
  return value
}

export class PostgresConnectorError extends Error {
  readonly kind: PostgresErrorKind
  readonly retriable: boolean
  readonly code: string

  constructor(kind: PostgresErrorKind, code: string, message?: string) {
    super(message ?? code)
    this.name = 'PostgresConnectorError'
    this.kind = kind
    this.code = code
    this.retriable = kind === 'timeout' || kind === 'network' || kind === 'deadline-exceeded'
  }
}

export function kindError(kind: PostgresErrorKind, code: string): PostgresConnectorError {
  return new PostgresConnectorError(kind, code)
}

/**
 * PostgreSQL 错误 → 分类。SQLSTATE 前缀口径：
 *  - 28xxx（认证失败 invalid_password/privilege_not_granted）→ upstream-4xx；
 *  - 42501（权限拒绝）、42P01（表不存在）、3D000（库不存在）等 42/3D 客户端可纠正 → upstream-4xx；
 *  - 53xxx（连接数不足/资源）、57xxx（服务端错误，57014 query_canceled 除外）→ upstream-5xx；
 *  - 57014 / statement timeout → timeout；ECONNREFUSED 等系统错误 → network。
 */
export function classifyPostgresError(error: unknown): PostgresConnectorError {
  if (error instanceof PostgresConnectorError) return error
  const raw = error as { code?: unknown; message?: unknown }
  const code = typeof raw?.code === 'string' ? raw.code : ''
  const message = typeof raw?.message === 'string' ? raw.message : String(error)

  if (code.startsWith('28')) {
    return new PostgresConnectorError('upstream-4xx', `postgres-access-denied:${code}`, message)
  }
  if (code === '42501') {
    // 权限不足是独立语义（R14）：接入面据此给出「请授予只读权限」而不是
    // 泛化的客户端错误；发布探针也按这个码判定「权限被拒」而非「没有数据」。
    return new PostgresConnectorError('upstream-4xx', `postgres-permission-denied:${code}`, message)
  }
  if (code === '42P01' || code === '3D000' || code.startsWith('42') || code.startsWith('22')) {
    return new PostgresConnectorError('upstream-4xx', `postgres-client:${code}`, message)
  }
  if (code === '57014' || message.includes('statement timeout')) {
    return new PostgresConnectorError('timeout', 'postgres-query-timeout', message)
  }
  if (code === '57P01') {
    // admin_shutdown（R15）：服务端重启/被管理员终止是**瞬时**故障，连接池
    // 数百毫秒内即可恢复；归入 network（retriable）而不是不可重试的 upstream-5xx，
    // 否则上层会把可恢复的断连当作永久失败。
    return new PostgresConnectorError('network', `postgres-network:${code}`, message)
  }
  if (code.startsWith('53') || code.startsWith('57') || code.startsWith('58')) {
    return new PostgresConnectorError('upstream-5xx', `postgres-server:${code}`, message)
  }
  if (code === 'ETIMEDOUT' || code === 'ECONNREFUSED' || code === 'ECONNRESET' || code === 'EHOSTUNREACH' || code === 'ENOTFOUND' || code === 'EAI_AGAIN') {
    return new PostgresConnectorError('network', `postgres-network:${code}`, message)
  }
  if (message.includes('Connection terminated') || message.includes('timeout expired')) {
    return new PostgresConnectorError('timeout', 'postgres-connect-timeout', message)
  }
  return new PostgresConnectorError('bad-response', 'postgres-unclassified', message)
}

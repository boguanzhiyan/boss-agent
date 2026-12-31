/**
 * MySQL 连接配置解析与安全校验（EIP P2）。
 *
 * 安全边界：
 * - 主机 allowlist：目标主机必须命中白名单（对齐 ReadOnlyHttpClient 范式）；
 * - 私网地址默认拒绝（allowPrivateHosts 显式开启仅限开发/受控测试 profile）；
 * - 凭证不落配置对象：credential 仅作为调用入参一次性传入；
 * - 只读会话：连接建立后立即 SET SESSION 事务隔离只读 + 查询超时 + maxRows。
 */
import { isIP } from 'node:net'

export type MysqlErrorKind =
  | 'timeout'
  | 'upstream-4xx'
  | 'upstream-5xx'
  | 'bad-response'
  | 'network'
  | 'deadline-exceeded'
  | 'cancelled'
  | 'configuration'

export interface MysqlConnectionConfig {
  readonly host: string
  readonly port: number
  readonly database: string
  readonly user: string
  readonly connectTimeoutMs: number
  readonly queryTimeoutMs: number
  readonly maxRows: number
}

export interface MysqlAdapterOptions {
  /** 主机白名单；空列表 = 拒绝一切目标（fail-closed）。 */
  readonly allowedHosts: readonly string[]
  /** 仅受控测试环境可开（docker 容器映射 127.0.0.1）；生产装配必须省略。 */
  readonly allowPrivateHosts?: boolean
  /** Trusted server key supplied by the operator, never read from model-generated connection fields. */
  readonly serverPublicKey?: string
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
export function resolveMysqlConfig(
  raw: Readonly<Record<string, unknown>>,
  options: MysqlAdapterOptions,
  credential: string | null,
): MysqlConnectionConfig {
  const host = requireString(raw, 'host', 'mysql-host-required')
  const normalizedHost = host.toLowerCase()
  if (!HOSTNAME_PATTERN.test(normalizedHost) && isIP(normalizedHost) === 0) {
    throw kindError('configuration', 'mysql-host-invalid')
  }
  if (options.allowedHosts.length === 0) throw kindError('configuration', 'mysql-allowlist-empty')
  if (!options.allowedHosts.map((h) => h.toLowerCase()).includes(normalizedHost)) {
    throw kindError('configuration', 'mysql-host-not-allowlisted')
  }
  if (!options.allowPrivateHosts && isPrivateHost(normalizedHost)) {
    throw kindError('configuration', 'mysql-private-host-denied')
  }

  const port = raw['port'] === undefined ? 3306 : requireNumber(raw, 'port', 'mysql-port-invalid')
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw kindError('configuration', 'mysql-port-invalid')
  }

  const database = requireString(raw, 'database', 'mysql-database-required')
  if (!DATABASE_PATTERN.test(database)) throw kindError('configuration', 'mysql-database-invalid')

  const user = requireString(raw, 'user', 'mysql-user-required')
  if (!USER_PATTERN.test(user)) throw kindError('configuration', 'mysql-user-invalid')

  const password = credential
  if (typeof password !== 'string' || password.length === 0) {
    throw kindError('configuration', 'mysql-credential-required')
  }

  const connectTimeoutMs = clampTimeout(
    raw['connectTimeoutMs'] ?? options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS,
    'mysql-connect-timeout-invalid',
  )
  const queryTimeoutMs = clampTimeout(
    raw['queryTimeoutMs'] ?? options.queryTimeoutMs ?? DEFAULT_QUERY_TIMEOUT_MS,
    'mysql-query-timeout-invalid',
  )
  if (queryTimeoutMs > MAX_QUERY_TIMEOUT_MS) throw kindError('configuration', 'mysql-query-timeout-cap-exceeded')

  const maxRows = raw['maxRows'] ?? options.maxRows ?? DEFAULT_MAX_ROWS
  if (typeof maxRows !== 'number' || !Number.isSafeInteger(maxRows) || maxRows < 1 || maxRows > MAX_ROWS_CAP) {
    throw kindError('configuration', 'mysql-max-rows-invalid')
  }

  return { host: normalizedHost, port, database, user, connectTimeoutMs, queryTimeoutMs, maxRows }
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

export class MysqlConnectorError extends Error {
  readonly kind: MysqlErrorKind
  readonly retriable: boolean
  readonly code: string

  constructor(kind: MysqlErrorKind, code: string, message?: string) {
    super(message ?? code)
    this.name = 'MysqlConnectorError'
    this.kind = kind
    this.code = code
    this.retriable = kind === 'timeout' || kind === 'network' || kind === 'deadline-exceeded'
  }
}

export function kindError(kind: MysqlErrorKind, code: string): MysqlConnectorError {
  return new MysqlConnectorError(kind, code)
}

/**
 * MySQL 错误 → 分类。MySQL 错误码：
 *  - ER_ACCESS_DENIED_ERROR 1045 / ER_DBACCESS_DENIED 1044 → upstream-4xx（认证/授权拒绝）
 *  - ER_HOST_NOT_PRIVILEGED 1130 → upstream-4xx
 *  - ER_CON_COUNT_ERROR 1040 / ER_OUT_OF_RESOURCES → upstream-5xx
 *  - ETIMEDOUT / ECONNREFUSED / ECONNRESET / PROTOCOL 连接类 → network
 */
export function classifyMysqlError(error: unknown): MysqlConnectorError {
  if (error instanceof MysqlConnectorError) return error
  const raw = error as { code?: unknown; errno?: unknown; sqlState?: unknown; message?: unknown; fatal?: unknown }
  const errNo = typeof raw?.errno === 'number' ? raw.errno : undefined
  const code = typeof raw?.code === 'string' ? raw.code : ''
  const message = typeof raw?.message === 'string' ? raw.message : String(error)

  if (code === 'PUBLIC_KEY_RETRIEVAL_NOT_ALLOWED') return kindError('configuration', 'mysql-trusted-key-required')
  if (errNo === 1044 || errNo === 1045 || errNo === 1130 || errNo === 1142 || errNo === 1143) {
    return new MysqlConnectorError('upstream-4xx', `mysql-access-denied:${errNo}`, message)
  }
  if (errNo === 1040 || (errNo !== undefined && errNo >= 1000 && errNo < 2000 && errNo !== 1213 && errNo !== 1205)) {
    // 服务端错误；库/表不存在（1049/1146）等客户端可纠正错误归 upstream-4xx。
    if (errNo === 1049 || errNo === 1146 || errNo === 1051) {
      return new MysqlConnectorError('upstream-4xx', `mysql-server:${errNo}`, message)
    }
    return new MysqlConnectorError('upstream-5xx', `mysql-server:${errNo}`, message)
  }
  if (code === 'ETIMEDOUT' || code === 'ECONNREFUSED' || code === 'ECONNRESET' || code === 'EHOSTUNREACH' || code === 'ENOTFOUND' || code === 'EAI_AGAIN') {
    return new MysqlConnectorError('network', `mysql-network:${code}`, message)
  }
  if (code === 'PROTOCOL_CONNECTION_LOST' || code === 'PROTOCOL_SEQUENCE_TIMEOUT' || code.startsWith('PROTOCOL_')) {
    return new MysqlConnectorError('network', `mysql-protocol:${code}`, message)
  }
  // The server and client deadlines race. Expose the same public error
  // regardless of which fires first, without leaking the driver message.
  if (code === 'ER_QUERY_TIMEOUT' || errNo === 3024 || code === 'PROTRACTED'
    || message.includes('Query execution was interrupted') || message.includes('max_execution_time')) {
    return kindError('timeout', 'mysql-query-timeout')
  }
  if (message.includes('connect ETIMEDOUT') || message.includes('Timeout exceeded')) {
    return new MysqlConnectorError('timeout', 'mysql-connect-timeout', message)
  }
  return new MysqlConnectorError('bad-response', 'mysql-unclassified', message)
}

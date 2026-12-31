/**
 * SQLite adapter：收编 @boss-agent/connector-sqlite 为统一 ConnectorAdapter。
 *
 * 行为约束（路径白名单/单语句/副作用函数拒绝/maxRows/参数化）全部由原实现
 * executeSqliteReadonly 承担，本文件不复制、不弱化任何检查。
 *
 * 绑定模型：sqlite 是文件型数据源，无服务器连接；dbPath 属于连接配置，
 * 由控制面（SystemConnection）持有并在装配/调用前经 allowedRoots 校验。
 * adapter 实例按"每个已校验 dbPath 一个"或"单默认 dbPath"两种方式绑定；
 * 受控查询计划只携带语句与参数，不携带路径。
 */
import { executeSqliteReadonly, type SqliteScalar } from '@boss-agent/connector-sqlite'
import {
  ConnectorQueryError,
  type ConnectorAdapter,
  type ConnectorCaller,
  type ConnectorErrorKind,
  type ControlledQueryPlan,
  type HealthReport,
  type QueryResult,
} from '../index.js'

export interface SqliteAdapterOptions {
  /** 数据库文件路径白名单（对齐 executeSqliteReadonly 的 allowedRoots）。 */
  readonly allowedRoots: readonly string[]
  /** 绑定的数据库文件路径（控制面从 SystemConnection 取出，已过白名单校验流程入口）。 */
  readonly dbPath: string
  readonly maxRows?: number
}

function assertCaller(caller: ConnectorCaller): void {
  if (typeof caller?.tenant !== 'string' || caller.tenant.length === 0 || typeof caller.subject !== 'string') {
    throw new ConnectorQueryError('configuration', 'connector-caller-required')
  }
}

export function createSqliteAdapter(options: SqliteAdapterOptions): ConnectorAdapter {
  return {
    kind: 'sqlite',
    async testConnection(_config, credential): Promise<HealthReport> {
      const started = Date.now()
      try {
        if (credential !== null && credential !== undefined) {
          // 文件型数据源不接受凭证；带凭证即配置错误（fail-loud）。
          throw new ConnectorQueryError('configuration', 'sqlite-credential-denied')
        }
        executeSqliteReadonly(options.dbPath, 'SELECT 1', { allowedRoots: options.allowedRoots, maxRows: 1 })
        return { status: 'up', durationMs: Date.now() - started }
      } catch (error) {
        return { status: 'down', durationMs: Date.now() - started, reason: reasonOf(error) }
      }
    },
    async executeQuery(plan, caller): Promise<QueryResult> {
      assertCaller(caller)
      const started = Date.now()
      try {
        const rows = executeSqliteReadonly(options.dbPath, plan.statement, {
          allowedRoots: options.allowedRoots,
          params: toScalars(plan.params),
          maxRows: plan.maxRows,
        })
        return { rows, durationMs: Date.now() - started, truncated: rows.length >= plan.maxRows }
      } catch (error) {
        throw reasonError(error)
      }
    },
  }
}

function toScalars(params: readonly (null | number | bigint | string | boolean)[]): SqliteScalar[] {
  return params.map((param) => {
    if (param === true || param === false) return param ? 1 : 0
    return param as SqliteScalar
  })
}

function reasonOf(error: unknown): HealthReport['reason'] {
  const message = error instanceof Error ? error.message : String(error)
  if (message.includes('sqlite-path-not-allowed') || message.includes('sqlite-credential-denied')) return 'configuration'
  // 白名单根目录不存在时 realpathSync 抛 ENOENT（root 路径出现在 message 里）。
  if (message.includes('ENOENT') || message.includes('EPERM')) return 'configuration'
  if (message.includes('sql-side-effect') || message.includes('sql-select') || message.includes('sql-single')) return 'bad-response'
  return 'network'
}

function reasonError(error: unknown): ConnectorQueryError {
  if (error instanceof ConnectorQueryError) return error
  const message = error instanceof Error ? error.message : String(error)
  const reason = reasonOf(error)
  const kind: ConnectorErrorKind = reason && reason !== 'auth-denied' ? reason : 'network'
  return new ConnectorQueryError(kind, message)
}

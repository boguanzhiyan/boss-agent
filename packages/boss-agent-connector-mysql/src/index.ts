/**
 * Boss Agent MySQL 只读 Connector（EIP P2）。
 *
 * 实现 @boss-agent/connector-core 的 ConnectorAdapter：
 * - testConnection：单次 SELECT 1（不带业务数据）；
 * - discoverSchema：information_schema introspection → SchemaSnapshot；
 * - executeQuery：仅接受 ControlledQueryPlan（SELECT-only、参数化、LIMIT 包装、超时）。
 *
 * 凭证模型：password 仅作为 testConnection/discoverSchema/executeQuery 的
 * 一次性入参（由 CredentialVault 解引用后传入），不写入任何配置对象或日志。
 */
import { createHmac, randomBytes } from 'node:crypto'
import { createPool, type Pool } from 'mysql2/promise'
import {
  ConnectorQueryError,
  type ConnectorAdapter,
  type ConnectorCaller,
  type ControlledQueryPlan,
  type HealthReport,
  type QueryResult,
  type SchemaSnapshot,
} from '@boss-agent/connector-core'
import { classifyMysqlError, kindError, resolveMysqlConfig, type MysqlAdapterOptions, type MysqlConnectionConfig } from './config.js'
import { executeReadonlyQuery } from './query.js'
import { discoverSchema } from './schema.js'

export { MysqlConnectorError, classifyMysqlError, isPrivateHost, type MysqlAdapterOptions, type MysqlConnectionConfig } from './config.js'
export { validateReadonlyStatement, validateParams, wrapWithLimit, maskSql, effectiveQueryTimeout, effectiveMaxRows } from './query.js'
export { discoverSchema, assertIdentifier } from './schema.js'

export class MysqlAdapter implements ConnectorAdapter {
  readonly kind = 'mysql' as const
  private readonly options: MysqlAdapterOptions
  private pool: Pool | null = null
  private poolKey: string | null = null
  // Keep the credential out of the cache key, including when two passwords have equal length.
  private readonly poolKeySecret = randomBytes(32)
  /**
   * 最近一次经治理校验的连接配置（testConnection / discoverSchema 写入）。
   * 受控查询必须按**这份**配置执行：连接级 queryTimeoutMs / maxRows 是调用方
   * 对本次连接的可信边界，不能被 adapter 级缺省值覆盖（R12）。
   */
  private lastConfig: MysqlConnectionConfig | null = null

  constructor(options: MysqlAdapterOptions) {
    if (!options || options.allowedHosts.length === 0) {
      // 空 allowlist 的 adapter 直接拒绝构造：防止误装配成"允许一切"。
      throw kindError('configuration', 'mysql-allowlist-empty')
    }
    this.options = options
  }

  /** 连接配置三元组（host:port/database）作为池复用键；密码或连接超时变更不复用旧池。 */
  private async poolFor(
    config: Readonly<Record<string, unknown>>,
    credential: string | null,
    allowCredential: boolean,
  ): Promise<Pool> {
    const resolved = resolveMysqlConfig(config, this.options, allowCredential ? credential : null)
    // connectTimeout 参与池键：连接建立超时是池级参数，配置改变时必须重建池，
    // 否则新配置只回显、不生效（R12）。
    const key = createHmac('sha256', this.poolKeySecret)
      .update(JSON.stringify([resolved.user, resolved.host, resolved.port, resolved.database, resolved.connectTimeoutMs, credential]))
      .digest('hex')
    this.lastConfig = resolved
    if (this.pool && this.poolKey === key) return this.pool
    await this.closePool()
    const pool = createPool({
      host: resolved.host,
      port: resolved.port,
      database: resolved.database,
      user: resolved.user,
      password: credential ?? undefined,
      ...(this.options.serverPublicKey ? { serverPublicKey: this.options.serverPublicKey } : {}),
      connectTimeout: resolved.connectTimeoutMs,
      // 池级兜底：enableKeepAlive 关闭，连接闲置即回收，减少跨租户凭证驻留。
      enableKeepAlive: false,
      maxIdle: 0,
      idleTimeout: 5_000,
      connectionLimit: 4,
      namedPlaceholders: false,
      multipleStatements: false,
      dateStrings: true,
      supportBigNumbers: true,
    })
    // P7：Planner 产出 ANSI 双引号标识符（"col"），MySQL 默认按字符串字面量解析
    // ——scope 下推 WHERE "col" IN (...) 将永远匹配 0 行。池内每个连接先开
    // ANSI_QUOTES，使双引号按标识符解析（与受控查询计划的 SQL 方言一致）。
    pool.on('connection', (connection) => {
      connection.query('SET SESSION sql_mode = CONCAT(@@sql_mode, ",ANSI_QUOTES")')
    })
    this.pool = pool
    this.poolKey = key
    return pool
  }

  async testConnection(config: Readonly<Record<string, unknown>>, credential: string | null): Promise<HealthReport> {
    const started = Date.now()
    try {
      const pool = await this.poolFor(config, credential, true)
      await pool.query('SELECT 1')
      return { status: 'up', durationMs: Date.now() - started }
    } catch (error) {
      const classified = classifyMysqlError(error)
      return { status: 'down', durationMs: Date.now() - started, reason: classified.kind, reasonCode: classified.code }
    }
  }

  async discoverSchema(config: Readonly<Record<string, unknown>>, credential: string | null): Promise<SchemaSnapshot> {
    const pool = await this.poolFor(config, credential, true)
    if (!this.lastConfig) throw kindError('configuration', 'mysql-pool-state-invalid')
    return discoverSchema(pool, this.lastConfig)
  }

  async executeQuery(plan: ControlledQueryPlan, caller: ConnectorCaller): Promise<QueryResult> {
    if (typeof caller?.tenant !== 'string' || caller.tenant.length === 0) {
      throw kindError('configuration', 'connector-caller-required')
    }
    if (!plan || typeof plan.statement !== 'string') {
      throw new ConnectorQueryError('bad-response', 'mysql-plan-statement-required')
    }
    if (!this.pool || !this.poolKey || !this.lastConfig) {
      // 受控查询必须先经 testConnection/discoverSchema 建立已校验连接；
      // 直接 executeQuery 意味着调用链未过治理，fail-closed。
      throw kindError('configuration', 'mysql-connection-not-established')
    }
    return executeReadonlyQuery(this.pool, this.lastConfig, plan)
  }

  async closePool(): Promise<void> {
    if (this.pool) {
      const pool = this.pool
      this.pool = null
      this.poolKey = null
      await pool.end().catch(() => undefined)
    }
  }
}

export function createMysqlAdapter(options: MysqlAdapterOptions): ConnectorAdapter & { closePool(): Promise<void> } {
  return new MysqlAdapter(options)
}

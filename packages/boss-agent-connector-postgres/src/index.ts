/**
 * Boss Agent PostgreSQL 只读 Connector（E1）。
 *
 * 实现 @boss-agent/connector-core 的 ConnectorAdapter，与 MysqlAdapter 完全同构：
 * - testConnection：单次 SELECT 1（不带业务数据）；
 * - discoverSchema：information_schema introspection → SchemaSnapshot；
 * - executeQuery：仅接受 ControlledQueryPlan（SELECT-only、参数化、LIMIT 包装、超时）。
 *
 * 凭证模型：password 仅作为 testConnection/discoverSchema/executeQuery 的
 * 一次性入参（由 CredentialVault 解引用后传入），不写入任何配置对象或日志。
 */
import { createHmac, randomBytes } from 'node:crypto'
import { Pool, type PoolClient } from 'pg'
import {
  ConnectorQueryError,
  type ConnectorAdapter,
  type ConnectorCaller,
  type ControlledQueryPlan,
  type HealthReport,
  type QueryResult,
  type SchemaSnapshot,
} from '@boss-agent/connector-core'
import { classifyPostgresError, kindError, resolvePostgresConfig, type PostgresAdapterOptions, type PostgresConnectionConfig } from './config.js'
import { executeReadonlyQuery } from './query.js'
import { discoverSchema } from './schema.js'

export { PostgresConnectorError, classifyPostgresError, isPrivateHost, type PostgresAdapterOptions, type PostgresConnectionConfig } from './config.js'
export { validateReadonlyStatement, validateParams, wrapWithLimit, maskSql, effectiveQueryTimeout, effectiveMaxRows } from './query.js'
export { discoverSchema, assertIdentifier } from './schema.js'

export class PostgresAdapter implements ConnectorAdapter {
  readonly kind = 'postgres' as const
  private readonly options: PostgresAdapterOptions
  private pool: Pool | null = null
  private poolKey: string | null = null
  // Keep the credential out of the cache key, including when two passwords have equal length.
  private readonly poolKeySecret = randomBytes(32)
  /**
   * 最近一次经治理校验的连接配置（testConnection / discoverSchema 写入）。
   * 受控查询必须按**这份**配置执行：连接级 queryTimeoutMs / maxRows 是调用方
   * 对本次连接的可信边界，不能被 adapter 级缺省值覆盖（R12）。
   */
  private lastConfig: PostgresConnectionConfig | null = null

  constructor(options: PostgresAdapterOptions) {
    if (!options || options.allowedHosts.length === 0) {
      // 空 allowlist 的 adapter 直接拒绝构造：防止误装配成"允许一切"。
      throw kindError('configuration', 'postgres-allowlist-empty')
    }
    this.options = options
  }

  /** 连接配置三元组（host:port/database）作为池复用键；密码或连接超时变更不复用旧池。 */
  private async poolFor(
    config: Readonly<Record<string, unknown>>,
    credential: string | null,
    allowCredential: boolean,
  ): Promise<Pool> {
    const resolved = resolvePostgresConfig(config, this.options, allowCredential ? credential : null)
    // connectTimeoutMs 参与池键：连接建立超时是池级参数（connectionTimeoutMillis），
    // 配置改变时必须重建池，否则新配置只回显、不生效（R12）。
    const key = createHmac('sha256', this.poolKeySecret)
      .update(JSON.stringify([resolved.user, resolved.host, resolved.port, resolved.database, resolved.connectTimeoutMs, credential]))
      .digest('hex')
    // schema 不入池键（同一库不同 schema 复用同一池；search_path 语句级注入），
    // 但必须跟随最近一次已校验配置，供 executeQuery 反解 search_path。
    this.lastConfig = resolved
    if (this.pool && this.poolKey === key) return this.pool
    await this.closePool()
    const pool = new Pool({
      host: resolved.host,
      port: resolved.port,
      database: resolved.database,
      user: resolved.user,
      password: credential ?? undefined,
      connectionTimeoutMillis: resolved.connectTimeoutMs,
      // 池级兜底：连接闲置即回收，减少跨租户凭证驻留（对齐 mysql 口径）。
      idleTimeoutMillis: 5_000,
      max: 4,
      allowExitOnIdle: true,
    })
    pool.on('error', (error) => {
      // 空闲客户端意外错误：仅防进程崩溃；连接状态由下次 poolFor 现判。
      void classifyPostgresError(error)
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
      const classified = classifyPostgresError(error)
      // reason 是分类 kind；reasonCode 是细粒度码（私网拒绝/白名单拒绝等），
      // 接入面（classifiedMessage）据此给出可操作的修复文案。
      return {
        status: 'down',
        durationMs: Date.now() - started,
        reason: classified.kind,
        reasonCode: classified.code,
      }
    }
  }

  async discoverSchema(config: Readonly<Record<string, unknown>>, credential: string | null): Promise<SchemaSnapshot> {
    const pool = await this.poolFor(config, credential, true)
    if (!this.lastConfig) throw kindError('configuration', 'postgres-pool-state-invalid')
    return discoverSchema(pool, this.lastConfig)
  }

  async executeQuery(plan: ControlledQueryPlan, caller: ConnectorCaller): Promise<QueryResult> {
    if (typeof caller?.tenant !== 'string' || caller.tenant.length === 0) {
      throw kindError('configuration', 'connector-caller-required')
    }
    if (!plan || typeof plan.statement !== 'string') {
      throw new ConnectorQueryError('bad-response', 'postgres-plan-statement-required')
    }
    if (!this.pool || !this.poolKey || !this.lastConfig) {
      // 受控查询必须先经 testConnection/discoverSchema 建立已校验连接；
      // 直接 executeQuery 意味着调用链未过治理，fail-closed。
      throw kindError('configuration', 'postgres-connection-not-established')
    }
    const resolved = this.lastConfig
    const client = await this.pool.connect().catch((error) => {
      throw classifyPostgresError(error)
    })
    try {
      return await executeReadonlyQuery(client as PoolClient, resolved, plan)
    } finally {
      client.release()
    }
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

export function createPostgresAdapter(options: PostgresAdapterOptions): ConnectorAdapter & { closePool(): Promise<void> } {
  return new PostgresAdapter(options)
}

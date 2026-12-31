import {
  ReadOnlyHttpClient,
  type ReadOnlyHttpOptions,
} from '@boss-agent/connector-http'
import { executeSqliteReadonly } from '@boss-agent/connector-sqlite'
import { createSqliteAdapter } from '@boss-agent/connector-core'
import { createMysqlAdapter } from '@boss-agent/connector-mysql'
import { createPostgresAdapter } from '@boss-agent/connector-postgres'
import type { ControlledQueryPlan } from '@boss-agent/connector-core'
import type { OwnerConnection, OwnerPrincipal } from '@boss-agent/contracts'
import {
  CredentialVault,
  type CredentialBinding,
} from '@boss-agent/credential-vault'
import { OwnerOperationJournal, type OwnerOperationResult } from '../domain/operation-journal.js'
import { OwnerService, type CreateConnectionInput } from '../domain/owner-service.js'
import { requiredIdentifier, requiredKey, requiredText } from '../domain/validation.js'
import {
  clampConnectionSummaryText,
  type ConnectionSummaryEvidence,
  type ConnectionSummaryGenerator,
} from './connection-summary.js'

export interface ReadOnlyQueryResult {
  readonly rows: readonly Record<string, unknown>[]
  readonly provenance: {
    readonly connectionId: string
    readonly connectionVersion: number
    readonly queriedAt: string
    readonly finalUrl?: string
    readonly pinnedAddress?: string
  }
}

export class ReadOnlyConnectionExecutor {
  constructor(private readonly options: {
    sqliteRoots: readonly string[]
    allowPrivateHttp?: boolean
    lookup?: ReadOnlyHttpOptions['lookup']
    now?: () => Date
    /** EIP P5：mysql adapter 主机白名单（不配即拒 mysql 连接——fail-closed）。 */
    mysqlAllowedHosts?: readonly string[]
    mysqlAllowPrivateHosts?: boolean
    /** E1：postgres adapter 主机白名单（不配即拒 postgres 连接——fail-closed）。 */
    postgresAllowedHosts?: readonly string[]
    postgresAllowPrivateHosts?: boolean
  }) {}

  async execute(connection: OwnerConnection, secret?: string): Promise<ReadOnlyQueryResult> {
    if (connection.type === 'mysql' || connection.type === 'postgres') {
      // EIP P5 / E1：SQL 探活走只读 adapter（SELECT 1；凭证一次性入参，不落日志/配置）。
      // mysql 与 postgres 同构：同白名单纪律、同凭证通道；postgres adapter 为 E1 新增。
      const isMysql = connection.type === 'mysql'
      const allowedHosts = (isMysql ? this.options.mysqlAllowedHosts : this.options.postgresAllowedHosts) ?? []
      if (allowedHosts.length === 0) throw new Error(`${connection.type}-allowlist-empty`)
      const config = connection.config
      // 私网放行是部署级开关——不在接入 config 里二次设卡（Boss Agent 无从得知
      // allowPrivate 约定，127.0.0.1 等本机库会被错杀成 private-host-denied）。
      const adapter = isMysql
        ? createMysqlAdapter({
            allowedHosts: [...allowedHosts],
            allowPrivateHosts: this.options.mysqlAllowPrivateHosts === true,
          })
        : createPostgresAdapter({
            allowedHosts: [...allowedHosts],
            allowPrivateHosts: this.options.postgresAllowPrivateHosts === true,
          })
      try {
        const health = await adapter.testConnection(config, secret ?? null)
        if (health.status !== 'up') throw new Error(`${connection.type}-test-failed:${health.reason}`)
        return {
          rows: [],
          provenance: {
            connectionId: connection.connectionId,
            connectionVersion: connection.version,
            queriedAt: (this.options.now?.() ?? new Date()).toISOString(),
          },
        }
      } finally {
        await adapter.closePool()
      }
    }
    if (connection.type === 'sqlite') {
      const config = connection.config
      if (typeof config.dbPath !== 'string' || typeof config.sql !== 'string') {
        throw new Error('sqlite-config-invalid')
      }
      const rows = executeSqliteReadonly(config.dbPath, config.sql, {
        allowedRoots: this.options.sqliteRoots,
        maxRows: numericOption(config.maxRows),
      })
      return {
        rows,
        provenance: {
          connectionId: connection.connectionId,
          connectionVersion: connection.version,
          queriedAt: (this.options.now?.() ?? new Date()).toISOString(),
        },
      }
    }
    const config = connection.config
    if (typeof config.url !== 'string' || !Array.isArray(config.allowlist)) {
      throw new Error('http-config-invalid')
    }
    const allowlist = config.allowlist.map((entry) => requiredText(entry, 'http-allowlist-invalid', 253))
    const client = new ReadOnlyHttpClient({
      allowlist,
      allowPrivate: this.options.allowPrivateHttp === true && config.allowPrivate === true,
      timeoutMs: numericOption(config.timeoutMs),
      lookup: this.options.lookup,
    })
    const headers: Record<string, string> = {}
    if (config.authScheme === 'bearer') {
      if (!secret) throw new Error('connection-credential-required')
      headers.authorization = `Bearer ${secret}`
    } else if (config.authScheme === 'x-api-key') {
      if (!secret) throw new Error('connection-credential-required')
      headers['x-api-key'] = secret!
    } else if (config.authScheme !== undefined && config.authScheme !== 'none') {
      throw new Error('http-auth-scheme-denied')
    }
    const response = await client.getJson<unknown>(config.url, { headers })
    const rows = rowsFromResponse(response.data)
    return {
      rows,
      provenance: {
        connectionId: connection.connectionId,
        connectionVersion: connection.version,
        queriedAt: (this.options.now?.() ?? new Date()).toISOString(),
        finalUrl: response.finalUrl,
        pinnedAddress: response.pinnedAddress,
      },
    }
  }
}

export class OwnerConnectionService {
  constructor(
    private readonly owners: OwnerService,
    private readonly vault: CredentialVault,
    private readonly executor: ReadOnlyConnectionExecutor,
    private readonly journal: OwnerOperationJournal,
    private readonly options: {
      readonly sqliteRoots?: readonly string[]
      readonly mysqlAllowedHosts?: readonly string[]
      readonly postgresAllowedHosts?: readonly string[]
      readonly mysqlAllowPrivateHosts?: boolean
      readonly postgresAllowPrivateHosts?: boolean
      readonly now?: () => Date
      readonly summaryGenerator?: ConnectionSummaryGenerator
    } = {},
  ) {}

  private readonly summaryFlights = new Map<string, Promise<void>>()

  async createConnection(
    principal: OwnerPrincipal,
    input: CreateConnectionInput & { secret?: string },
  ): Promise<OwnerConnection> {
    this.owners.assertAdmin(principal)
    requiredKey(input.idempotencyKey)
    const authScheme = input.config.authScheme
    if (input.type === 'sqlite' && input.secret !== undefined) throw new Error('sqlite-secret-channel-not-used')
    // mysql：凭证必填（解引用走 Vault；明文只进一次）
    if ((input.type === 'mysql' || input.type === 'postgres') && typeof input.secret !== 'string') throw new Error('connection-credential-required')
    if (input.type === 'http' && authScheme !== 'none' && authScheme !== undefined && !input.secret) {
      throw new Error('connection-credential-required')
    }
    const connection = this.owners.createConnection(principal, input)
    if (input.secret !== undefined) {
      const binding = bindingFor(connection)
      try {
        await this.vault.put(binding, input.secret)
      } catch (error) {
        if (!(error instanceof Error) || error.message !== 'credential-already-exists') throw error
        let existing: string
        try {
          existing = await this.vault.get(binding, {
            service: 'connector-executor',
            tenantId: principal.tenantId,
            runtimeId: connection.connectionId,
          })
        } catch (readError) {
          // 同 ID 重建（删除连接后重来 / 撤权后重接）会留下 status='revoked' 的旧行：
          // put 被「已存在」挡住、get 又拒绝读已撤销凭据，两者叠加让这条连接永远报
          // credential-not-available（2026-11-24 retail-mysql 实测）。删除后重来是主用户的
          // 常规动作，这里把撤销行原地轮换成本次提交的新密码（rotate 会复位为 active），
          // 旧密文被覆盖、不会被读回；其他读失败照原样抛出。
          if (!(readError instanceof Error) || readError.message !== 'credential-not-available') throw readError
          await this.vault.rotateCredential(binding, input.secret)
          return connection
        }
        if (existing !== input.secret) throw new Error('credential-idempotency-conflict')
      }
    }
    return connection
  }

  async testConnection(
    principal: OwnerPrincipal,
    input: { connectionId: string; idempotencyKey: string },
  ): Promise<OwnerOperationResult<{ connectionId: string; status: 'ok'; rowCount: number }>> {
    this.owners.assertAdmin(principal)
    const connectionId = requiredIdentifier(input.connectionId, 'connection-id-invalid')
    const connection = this.owners.getConnection(principal, connectionId)
    if (!connection) throw new Error('connection-not-found')
    return this.journal.run({
      principal,
      action: 'connection.test',
      key: input.idempotencyKey,
      params: { connectionId, version: connection.version },
    }, async () => {
      const secret = await this.secretFor(connection)
      const result = await this.executor.execute(connection, secret)
      return { connectionId, status: 'ok' as const, rowCount: result.rows.length }
    })
  }

  /**
   * 生成连接卡片的 AI 业务说明。这是管理端读结构 + 模型概括动作，不需要确认卡；
   * 与连通性测试分离，避免模型超时让“测试连接”看起来失败。同一连接并发合并，
   * 重新生成失败时保留上一版说明。
   */
  async generateConnectionSummary(
    principal: OwnerPrincipal,
    input: { connectionId: string; force?: boolean },
  ): Promise<OwnerConnection> {
    this.owners.assertAdmin(principal)
    const connectionId = requiredIdentifier(input.connectionId, 'connection-id-invalid')
    const connection = this.owners.getConnection(principal, connectionId)
    if (!connection) throw new Error('connection-not-found')
    const current = this.owners.getConnectionWithAiSummary(principal, connectionId)
    if (input.force !== true && current.aiSummary?.status === 'ready') return current

    const key = `${principal.tenantId}:${connectionId}`
    const active = this.summaryFlights.get(key)
    if (active) {
      await active
      return this.owners.getConnectionWithAiSummary(principal, connectionId)
    }
    const flight = this.runConnectionSummary(principal, connection)
    this.summaryFlights.set(key, flight)
    try {
      await flight
    } finally {
      this.summaryFlights.delete(key)
    }
    return this.owners.getConnectionWithAiSummary(principal, connectionId)
  }

  private async runConnectionSummary(
    principal: OwnerPrincipal,
    connection: OwnerConnection,
  ): Promise<void> {
    const { connectionId } = connection
    this.owners.beginConnectionSummary(principal, connectionId)
    if (!this.options.summaryGenerator) {
      this.owners.failConnectionSummary(principal, connectionId, 'connection-summary-not-configured')
      return
    }
    let evidence: ConnectionSummaryEvidence
    try {
      evidence = await this.connectionSummaryEvidence(principal, connection)
    } catch {
      this.owners.failConnectionSummary(principal, connectionId, 'connection-summary-schema-failed')
      return
    }
    try {
      // 任何实现（含测试/自建生成器）都遵守卡片字数上限，避免仅 HTTP 生成器受限。
      const text = clampConnectionSummaryText(await this.options.summaryGenerator.generate(evidence))
      this.owners.completeConnectionSummary(principal, connectionId, {
        text,
        model: this.options.summaryGenerator.model,
        tableCount: evidence.tables.length,
      })
    } catch {
      this.owners.failConnectionSummary(principal, connectionId, 'connection-summary-model-failed')
    }
  }

  private async connectionSummaryEvidence(
    principal: OwnerPrincipal,
    connection: OwnerConnection,
  ): Promise<ConnectionSummaryEvidence> {
    const employees = this.owners.listEmployees(principal)
      .filter(employee => employee.status === 'published' && employee.connectionIds.includes(connection.connectionId))
      .map(employee => ({ name: employee.name, description: employee.description }))
    const base = {
      connectionId: connection.connectionId,
      type: connection.type,
      employees,
    } as const
    if (connection.type === 'mysql' || connection.type === 'postgres') {
      const isMysql = connection.type === 'mysql'
      const allowedHosts = (isMysql ? this.options.mysqlAllowedHosts : this.options.postgresAllowedHosts) ?? []
      const adapter = isMysql
        ? createMysqlAdapter({
            allowedHosts: [...allowedHosts],
            allowPrivateHosts: this.options.mysqlAllowPrivateHosts === true,
          })
        : createPostgresAdapter({
            allowedHosts: [...allowedHosts],
            allowPrivateHosts: this.options.postgresAllowPrivateHosts === true,
          })
      try {
        const snapshot = await adapter.discoverSchema!(
          connection.config,
          await this.secretFor(connection) ?? null,
        )
        return {
          ...base,
          ...(typeof connection.config.database === 'string'
            ? { database: connection.config.database }
            : {}),
          ...(snapshot.coverage ? { coverageComplete: snapshot.coverage.complete } : {}),
          tables: snapshot.tables.map(table => ({
            name: table.name,
            columns: table.columns.map(column => ({ name: column.name, dataType: column.dataType })),
            primaryKey: table.primaryKey,
            foreignKeys: table.foreignKeys.map(foreignKey => ({
              columns: foreignKey.columns,
              referencedTable: foreignKey.referencedTable,
              referencedColumns: foreignKey.referencedColumns,
            })),
          })),
        }
      } finally {
        await adapter.closePool()
      }
    }
    if (connection.type === 'sqlite') {
      if (typeof connection.config.dbPath !== 'string') throw new Error('sqlite-config-invalid')
      const rows = executeSqliteReadonly(
        connection.config.dbPath,
        `SELECT name FROM sqlite_master
          WHERE type='table' AND name NOT LIKE 'sqlite_%'
          ORDER BY name`,
        { allowedRoots: this.options.sqliteRoots ?? [], maxRows: 200 },
      )
      return {
        ...base,
        tables: rows.map(row => ({ name: String(row['name'] ?? '') })).filter(table => table.name !== ''),
      }
    }
    let endpointHost: string | undefined
    if (typeof connection.config.url === 'string') {
      try {
        // 只取主机名；URL 的账号、密码、路径和查询参数都不进入模型证据。
        endpointHost = new URL(connection.config.url).hostname
      } catch {
        endpointHost = undefined
      }
    }
    return { ...base, ...(endpointHost ? { endpointHost } : {}), tables: [] }
  }

  async rotateCredential(
    principal: OwnerPrincipal,
    input: { connectionId: string; secret: string; idempotencyKey: string },
  ): Promise<OwnerOperationResult<{ connectionId: string; version: number; rotated: true }>> {
    this.owners.assertAdmin(principal)
    const connectionId = requiredIdentifier(input.connectionId, 'connection-id-invalid')
    requiredText(input.secret, 'connection-credential-required')
    const connection = this.owners.getConnection(principal, connectionId)
    if (!connection || connection.type !== 'http') throw new Error('connection-not-found')
    return this.journal.run({
      principal,
      action: 'connection.credential.rotate',
      key: input.idempotencyKey,
      params: { connectionId, version: connection.version },
    }, async () => {
      const rotated = await this.vault.rotateCredential(bindingFor(connection), input.secret)
      return { connectionId, version: rotated.version, rotated: true as const }
    })
  }

  async execute(principal: OwnerPrincipal, connectionId: string, plan?: ControlledQueryPlan): Promise<ReadOnlyQueryResult> {
    this.owners.assertAdmin(principal)
    const connection = this.owners.getConnection(principal, connectionId)
    if (!connection || connection.status !== 'enabled') throw new Error('enabled-connection-required')
    if (plan && connection.type === 'sqlite') {
      if (typeof connection.config.dbPath !== 'string') throw new Error('sqlite-config-invalid')
      const allowedRoots = this.options.sqliteRoots ?? []
      if (allowedRoots.length === 0) throw new Error('sqlite-path-not-allowed')
      const adapter = createSqliteAdapter({
        allowedRoots: [...allowedRoots],
        dbPath: connection.config.dbPath,
      })
      const result = await adapter.executeQuery(plan, { tenant: principal.tenantId, subject: principal.userId })
      return {
        rows: result.rows,
        provenance: {
          connectionId: connection.connectionId,
          connectionVersion: connection.version,
          queriedAt: (this.options.now?.() ?? new Date()).toISOString(),
        },
      }
    }
    if (plan && (connection.type === 'mysql' || connection.type === 'postgres')) {
      const isMysql = connection.type === 'mysql'
      const allowedHosts = (isMysql ? this.options.mysqlAllowedHosts : this.options.postgresAllowedHosts) ?? []
      if (allowedHosts.length === 0) throw new Error(`${connection.type}-allowlist-empty`)
      const adapter = isMysql
        ? createMysqlAdapter({
            allowedHosts: [...allowedHosts],
            allowPrivateHosts: this.options.mysqlAllowPrivateHosts === true,
          })
        : createPostgresAdapter({
            allowedHosts: [...allowedHosts],
            allowPrivateHosts: this.options.postgresAllowPrivateHosts === true,
          })
      try {
        const health = await adapter.testConnection(connection.config, await this.secretFor(connection) ?? null)
        if (health.status !== 'up') throw new Error(`${connection.type}-test-failed:${health.reason ?? 'unknown'}`)
        const result = await adapter.executeQuery(plan, { tenant: principal.tenantId, subject: principal.userId })
        return {
          rows: result.rows,
          provenance: {
            connectionId: connection.connectionId,
            connectionVersion: connection.version,
            queriedAt: (this.options.now?.() ?? new Date()).toISOString(),
          },
        }
      } finally {
        await adapter.closePool()
      }
    }
    return this.executor.execute(connection, await this.secretFor(connection))
  }

  async revokeCredential(principal: OwnerPrincipal, connectionId: string): Promise<boolean> {
    const connection = this.owners.disableConnection(principal, connectionId)
    return this.vault.revoke(bindingFor(connection))
  }

  /**
   * 删除连接：库内级联由 OwnerService 单事务完成（拒绝线也在那里），
   * 这里补最后一步——把这条连接在秘密通道里的凭据连根拔掉：
   * 先撤销、再清掉 revoked 行。只撤销不清行会留下同引用的空壳
   * （credentialRef 由 tenant + connectionId 固定生成），同 ID 重接时
   * put 撞 credential-already-exists、get 又拒绝读已撤销密文，这条连接
   * 就永远接不回来（2026-11-24 retail-mysql 实测）。
   * 撤凭据失败不回滚删除：连接行已不存在，留一份无主密文的危害远小于
   * 让主用户面对一个删不掉、又无法复用的半截连接；撤销/清理本身记审计。
   */
  async deleteConnection(
    principal: OwnerPrincipal,
    connectionId: string,
    options: { cascade?: boolean } = {},
  ): Promise<ReturnType<OwnerService['deleteConnection']>> {
    this.owners.assertAdmin(principal)
    const connection = this.owners.getConnection(principal, connectionId)
    if (!connection) throw new Error('connection-not-found')
    const result = this.owners.deleteConnection(principal, connectionId, options)
    const binding = bindingFor(connection)
    try {
      this.vault.revoke(binding)
      // 撤销成功的行才可清理；本来就没有凭据（sqlite/无凭据 http）时两步都是空操作。
      this.vault.purgeRevoked(binding)
    } catch {
      // 见方法注释：凭据可能本就不存在，也可能是秘密通道自身故障；
      // 连接删除结果不受影响。
    }
    return result
  }

  private async secretFor(connection: OwnerConnection): Promise<string | undefined> {
    // mysql 凭证必经 Vault（P5：连接创建时强制落 Vault，无 authScheme 概念——
    // 探活/查询时解引用一次性传入）。http/sqlite 保持原语义。
    if (connection.type === 'mysql' || connection.type === 'postgres') return this.vault.get(bindingFor(connection), {
      service: 'connector-executor',
      tenantId: connection.tenantId,
      runtimeId: connection.connectionId,
    })
    if (connection.type === 'sqlite' || connection.config.authScheme === 'none' || connection.config.authScheme === undefined) {
      return undefined
    }
    return this.vault.get(bindingFor(connection), {
      service: 'connector-executor',
      tenantId: connection.tenantId,
      runtimeId: connection.connectionId,
    })
  }
}

export function bindingFor(connection: OwnerConnection): CredentialBinding {
  return {
    domain: 'data-source',
    tenantId: connection.tenantId,
    runtimeId: connection.connectionId,
    credentialRef: connection.credentialRef,
    runtimeGeneration: String(connection.version),
    authority: connection.type,
    profileVersion: 'owner-web-v1',
    harnessCommit: 'not-applicable',
  }
}

function numericOption(value: unknown): number | undefined {
  if (value === undefined) return undefined
  if (!Number.isSafeInteger(value) || (value as number) < 1) throw new Error('connection-number-option-invalid')
  return value as number
}

function rowsFromResponse(data: unknown): readonly Record<string, unknown>[] {
  const rows = Array.isArray(data)
    ? data
    : typeof data === 'object' && data !== null && Array.isArray((data as { rows?: unknown }).rows)
      ? (data as { rows: unknown[] }).rows
      : null
  if (!rows || rows.some((row) => typeof row !== 'object' || row === null || Array.isArray(row))) {
    throw new Error('http-rows-response-invalid')
  }
  return rows as Record<string, unknown>[]
}

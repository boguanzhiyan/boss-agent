/**
 * EIP P7：语义查询连接预备（凭证解引用 + 每调用探活预热）。
 *
 * 修复的真实集成缺口：MysqlAdapter 是 fail-closed 设计——executeQuery 前必须
 * 先经 testConnection/discoverSchema 建立已校验连接池，否则抛
 * mysql-connection-not-established。P4 的 SemanticQueryService.execute 原本
 * 直接 executeQuery，真实部署必失败。本模块把"凭证解引用 + 探活预热"作为
 * 执行前的固定步骤，P4 装配（composeSemanticQueryService.prepareConnection）
 * 与 P7 端到端测试共用同一实现（同一条生产路径）。
 *
 * 纪律对齐：
 * - P5 凭证纪律：凭证明文只在 Vault 一次性写入；执行时一次性解引用为入参，
 *   不落配置、不进日志（adapter 内不记录 credential）。
 * - P6 "每次调用重新校验"：连接状态（boss_agent_owner_connections.status=enabled）
 *   每次执行现查；探活不跨请求缓存结果——池本身按连接三元组+凭证长度复用
 *   （MysqlAdapter poolFor），语义等价于连接复用而非校验缓存。
 */
import { CredentialVault, type CredentialBinding, type CredentialVault as Vault } from '@boss-agent/credential-vault'
import { createMysqlAdapter } from '@boss-agent/connector-mysql'
import { ConnectorRegistry, type ConnectorAdapter, type ConnectorRegistryReader } from '@boss-agent/connector-core'
import { SemanticQueryError } from '@boss-agent/semantic-query'
import type { BossAgentStorage } from '@boss-agent/storage'

/** boss_agent_owner_connections 行的执行面投影（不含凭证明文——只存 credential_ref）。 */
export interface SemanticConnectionRecord {
  readonly connectionId: string
  readonly tenantId: string
  readonly type: 'http' | 'sqlite' | 'mysql' | 'postgres'
  readonly config: Readonly<Record<string, unknown>>
  readonly credentialRef: string
  readonly version: number
  readonly status: string
}

/** 与 owner 侧共享同一张业务表（capability-api 与 owner-main 同 BOSS_AGENT_OWNER_BUSINESS_DB）。 */
export function readSemanticConnectionRecord(
  storage: BossAgentStorage,
  tenantId: string,
  connectionId: string,
): SemanticConnectionRecord | null {
  // 租户隔离：查询条件必须同时含 tenant_id 与 connection_id——不能只依赖
  // connection_id 的全局唯一性（多租户治理口径，P8 验收审查问题一）。
  const row = storage
    .prepare<Record<string, unknown>>(
      'SELECT connection_id, tenant_id, type, config_json, credential_ref, version, status FROM boss_agent_owner_connections WHERE tenant_id = ? AND connection_id = ?',
    )
    .get(tenantId, connectionId)
  if (!row) return null
  return {
    connectionId: String(row['connection_id']),
    tenantId: String(row['tenant_id']),
    type: String(row['type']) as 'http' | 'sqlite' | 'mysql' | 'postgres',
    config: JSON.parse(String(row['config_json'])) as Record<string, unknown>,
    credentialRef: String(row['credential_ref']),
    version: Number(row['version']),
    status: String(row['status']),
  }
}

/** 与 owner 侧 bindingFor（owner-web connections/connection-service）逐字段一致。 */
export function semanticBindingFor(record: SemanticConnectionRecord): CredentialBinding {
  return {
    domain: 'data-source',
    tenantId: record.tenantId,
    runtimeId: record.connectionId,
    credentialRef: record.credentialRef,
    runtimeGeneration: String(record.version),
    authority: record.type,
    profileVersion: 'owner-web-v1',
    harnessCommit: 'not-applicable',
  }
}

/** 每调用 Vault 调用方（service 枚举受 Vault CALLER_DOMAINS 约束）。 */
function callerFor(record: SemanticConnectionRecord) {
  return { service: 'connector-executor' as const, tenantId: record.tenantId, runtimeId: record.connectionId }
}

export interface SemanticConnectionPreparerDeps {
  storage: BossAgentStorage
  vault: Vault
  connectorRegistry: ConnectorRegistryReader
}

/**
 * 语义查询执行前预备：连接必须 enabled（治理状态现查，不缓存）；
 * mysql 经 Vault 一次性解引用凭证 → adapter 探活建立已校验连接池
 * （MysqlAdapter fail-closed：未探活 executeQuery 即 mysql-connection-not-established）；
 * http/sqlite 无池概念（无状态/本地文件），预备为空操作。
 */
export function createSemanticConnectionPreparer(
  deps: SemanticConnectionPreparerDeps,
): (connectionId: string, tenantId: string) => Promise<void> {
  return async (connectionId: string, tenantId: string) => {
    const record = readSemanticConnectionRecord(deps.storage, tenantId, connectionId)
    if (!record || record.status !== 'enabled') {
      throw new SemanticQueryError('semantic-connection-not-enabled', `连接 ${connectionId} 未启用或不存在，请先在接入流程中确认启用`)
    }
    // 防御纵深：行内 tenant 必须与调用方租户一致（列来自查询条件，这里兜底校验）。
    if (record.tenantId !== tenantId) {
      throw new SemanticQueryError('semantic-connection-not-enabled', '连接不属于当前租户，拒绝访问')
    }
    if (record.type !== 'mysql' && record.type !== 'postgres') return
    const adapter = sqlAdapterOf(deps.connectorRegistry, record.type)
    const secret = await deps.vault.get(semanticBindingFor(record), callerFor(record))
    const health = await adapter.testConnection(record.config, secret)
    if (health.status !== 'up') {
      // reason 携带分类建议（认证失败/网络不可达），提示语对 Owner 可操作。
      throw new SemanticQueryError('semantic-connection-down', `连接探活失败（${health.reason ?? 'unknown'}）：目标数据库当前不可用，请检查连接信息或稍后重试`)
    }
  }
}

/** SQL 型连接（mysql/postgres）adapter 统一取用：探活建池口径同构。 */
function sqlAdapterOf(registry: ConnectorRegistryReader, kind: 'mysql' | 'postgres'): ConnectorAdapter & { testConnection(config: Readonly<Record<string, unknown>>, credential: string | null): Promise<{ status: string; reason?: string }> } {
  const adapter = registry.adapter(kind)
  if (!adapter || adapter.kind !== kind) {
    throw new SemanticQueryError('semantic-adapter-missing', `${kind} 连接器未装配，语义查询无法执行`)
  }
  return adapter as ConnectorAdapter & { testConnection(config: Readonly<Record<string, unknown>>, credential: string | null): Promise<{ status: string; reason?: string }> }
}

// ---------------------------------------------------------------------------
// env 装配路径（composeSemanticQueryFromEnv 专用）：惰性打开数据 Vault + KMS 模块
// ---------------------------------------------------------------------------

export interface SemanticCredentialEnv {
  /** 数据凭证库路径（缺省复用 BOSS_AGENT_OWNER_DATA_CREDENTIAL_DB）。 */
  readonly vaultDbPath: string
  /** KMS 模块路径（缺省复用 BOSS_AGENT_OWNER_KMS_MODULE——同一把主钥才能解同一批凭证）。 */
  readonly kmsModulePath: string
}

/** env 缺省：与 owner-main 共享同一凭证库与 KMS 模块（部署上同机同密）。 */
export function semanticCredentialEnvFromProcess(): SemanticCredentialEnv | null {
  const vaultDbPath = process.env['BOSS_AGENT_SEMANTIC_CREDENTIAL_VAULT_DB'] ?? process.env['BOSS_AGENT_OWNER_DATA_CREDENTIAL_DB']
  const kmsModulePath = process.env['BOSS_AGENT_SEMANTIC_KMS_MODULE'] ?? process.env['BOSS_AGENT_OWNER_KMS_MODULE']
  if (!vaultDbPath || !kmsModulePath) return null
  return { vaultDbPath, kmsModulePath }
}

/**
 * 惰性装配的预备器工厂：首次调用时打开数据 Vault（expectedDomain=data-source，
 * 与 owner-main 同一库同一 KMS 模块）并加载 KMS 适配；随后每调用走
 * createSemanticConnectionPreparer 的同一逻辑。装配期（compose）保持同步。
 */
export function createLazySemanticConnectionPreparer(
  storage: BossAgentStorage,
  connectorRegistry: ConnectorRegistryReader,
  env: SemanticCredentialEnv,
): (connectionId: string, tenantId: string) => Promise<void> {
  let vaultPromise: Promise<CredentialVault> | null = null
  const openVault = (): Promise<CredentialVault> => {
    vaultPromise ??= (async () => {
      // 动态 import 避免装配期同步加载 KMS 模块
      const { loadOwnerMasterKeyProvider } = await import('./owner-composition.js')
      const keys = await loadOwnerMasterKeyProvider(env.kmsModulePath)
      return CredentialVault.open(env.vaultDbPath, keys, 'data-source')
    })()
    return vaultPromise
  }
  let inner: ((connectionId: string, tenantId: string) => Promise<void>) | null = null
  return async (connectionId: string, tenantId: string) => {
    inner ??= createSemanticConnectionPreparer({ storage, vault: await openVault(), connectorRegistry })
    await inner(connectionId, tenantId)
  }
}

/** 仅供类型收窄（ConnectorRegistry 声明在本包，避免调用方重复 import）。 */
export { ConnectorRegistry, createMysqlAdapter }

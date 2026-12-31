/**
 * 阶段六 T5：配置来源快照（`/api/admin/capabilities` 的 config 部分）。
 *
 * 契约（Spec 02 BR15 / 03 §2.4 / US-24）：返回"配置项键名/解析状态"，**不含任何
 * 配置值、密钥、环境变量原文**。
 *
 * 为什么不能直接序列化 `ResolvedConfig`：
 *   - `jwtKeys` 含 HS256 `secret`（即验票密钥）或 PEM `publicKey`；
 *   - `connector.apiKey` 是外部系统凭证；
 *   - `connector.baseUrl` / `auditDbPath` / `host` 暴露内网拓扑与文件布局；
 *   - **`warnings` 含明文**：`config.ts` 会把 `dev-mock-key` 和 baseUrl 原文写进
 *     警告文本，原样回传直接撞 US-24 的"响应无 key/secret 字样值"。
 *
 * 因此本模块用**显式字段表**逐项决定暴露粒度：非敏感枚举回 `value`，其余只回
 * `status`。新增配置项默认不出现（需显式加进表），避免"加了字段就自动泄露"。
 *
 * 同一份快照也是 T6 健康 L1（配置级）的数据源，此处一次实现两处复用。
 */
import type { ResolvedConfig } from './config.js'

/** 单项配置的解析状态。 */
export type ConfigStatus =
  /** 显式设置并解析成功。 */
  | 'ok'
  /** 未显式设置，装配使用了默认值。 */
  | 'default'
  /** 可选参数，未配置（无默认值）。 */
  | 'unset'

export interface ConfigEntrySnapshot {
  /** 配置项键名（env 变量名或逻辑键），不含值。 */
  key: string
  status: ConfigStatus
  /** 仅对**非敏感枚举**给出值；敏感项无此字段。 */
  value?: string | boolean
  /**
   * 可选配置项标记（T6 起）：L1 健康判定区分"可选未配"（正常）与
   * "必需缺失"（degraded）——只有打了这个标记的 unset 才不降级。
   */
  optional?: boolean
}

export interface ConfigSnapshot {
  entries: ConfigEntrySnapshot[]
  /**
   * 警告条数。**只回条数不回原文**——原文含 `dev-mock-key`、baseUrl 等明文。
   * 运维需要细节时应查启动日志（stderr），不经管理面回传。
   */
  warningCount: number
  /**
   * JWT 密钥的**元信息**：kid 与算法。绝不回 secret / publicKey。
   * 运维据此确认"加载了哪个 kid、用什么算法"，这正是排障所需的最小信息。
   */
  jwtKeys: Array<{ kid: string; alg: string }>
}

/** 非敏感枚举项：键名 → 取值函数。这些是安全可回的值。 */
const SAFE_ENUM_KEYS: ReadonlyArray<{
  key: string
  read: (c: ResolvedConfig) => string | boolean
}> = [
  { key: 'BOSS_AGENT_OPERATION_MODE', read: (c) => c.mode },
  { key: 'BOSS_AGENT_AUTHN_PROVIDER', read: (c) => c.authnProviderId },
  { key: 'BOSS_AGENT_DEBUG_WORKFLOWS', read: (c) => c.debugWorkflows },
  { key: 'BOSS_AGENT_ADMIN_API', read: (c) => c.adminApiEnabled },
  { key: 'adminApiIgnored', read: (c) => c.adminApiIgnored },
]

/**
 * 敏感项：只回状态。`envKey` 用于判断"是否走了默认值"（对照
 * `ResolvedConfig.defaulted`，它记录的是 env 变量名）。
 */
const SENSITIVE_KEYS: ReadonlyArray<{
  key: string
  envKey: string
  /** 该字段是否必填（必填项不会是 unset）。 */
  optional?: boolean
  /** 运行时是否为空（可选参数用）。 */
  isUnset?: (c: ResolvedConfig) => boolean
}> = [
  { key: 'BOSS_AGENT_CAPABILITY_API_HOST', envKey: 'BOSS_AGENT_CAPABILITY_API_HOST' },
  { key: 'BOSS_AGENT_CAPABILITY_API_PORT', envKey: 'BOSS_AGENT_CAPABILITY_API_PORT' },
  { key: 'BOSS_AGENT_WORKBENCH_JWT_ISSUER', envKey: 'BOSS_AGENT_WORKBENCH_JWT_ISSUER' },
  { key: 'BOSS_AGENT_WORKBENCH_JWT_AUDIENCE', envKey: 'BOSS_AGENT_WORKBENCH_JWT_AUDIENCE' },
  { key: 'BOSS_AGENT_CONNECTOR_INVENTORY_BASE_URL', envKey: 'BOSS_AGENT_CONNECTOR_INVENTORY_BASE_URL' },
  { key: 'BOSS_AGENT_CONNECTOR_INVENTORY_API_KEY', envKey: 'BOSS_AGENT_CONNECTOR_INVENTORY_API_KEY' },
  { key: 'BOSS_AGENT_AUDIT_DB_PATH', envKey: 'BOSS_AGENT_AUDIT_DB_PATH' },
  {
    key: 'BOSS_AGENT_CONNECTOR_TIMEOUT_MS',
    envKey: 'BOSS_AGENT_CONNECTOR_TIMEOUT_MS',
    optional: true,
    isUnset: (c) => c.connector.timeoutMs === undefined,
  },
  {
    key: 'BOSS_AGENT_CONNECTOR_MAX_RETRIES',
    envKey: 'BOSS_AGENT_CONNECTOR_MAX_RETRIES',
    optional: true,
    isUnset: (c) => c.connector.maxRetries === undefined,
  },
  {
    key: 'BOSS_AGENT_CONNECTOR_TOTAL_DEADLINE_MS',
    envKey: 'BOSS_AGENT_CONNECTOR_TOTAL_DEADLINE_MS',
    optional: true,
    isUnset: (c) => c.connector.totalDeadlineMs === undefined,
  },
]

/** 构造配置快照。纯函数，无 I/O；装配期调用一次即可。 */
export function buildConfigSnapshot(config: ResolvedConfig): ConfigSnapshot {
  const defaulted = new Set(config.defaulted)
  const entries: ConfigEntrySnapshot[] = []

  for (const { key, read } of SAFE_ENUM_KEYS) {
    // 枚举项本身可回值；状态区分"显式设置"与"派生/默认"
    const status: ConfigStatus = defaulted.has(key) ? 'default' : 'ok'
    entries.push({ key, status, value: read(config) })
  }

  for (const spec of SENSITIVE_KEYS) {
    const status: ConfigStatus = spec.isUnset?.(config)
      ? 'unset'
      : defaulted.has(spec.envKey)
        ? 'default'
        : 'ok'
    entries.push({ key: spec.key, status, ...(spec.optional ? { optional: true } : {}) })
  }

  return {
    entries,
    warningCount: config.warnings.length,
    jwtKeys: Object.entries(config.jwtKeys).map(([kid, spec]) => ({ kid, alg: spec.alg })),
  }
}

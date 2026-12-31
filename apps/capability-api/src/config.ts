import type { JwtKeySpec } from '@boss-agent/authn'
import { resolveEmbeddingProviderKind } from '@boss-agent/knowledge'

export type OperationMode = 'development' | 'skeleton-acceptance' | 'production'

export interface ResolvedConfig {
  readonly mode: OperationMode
  readonly host: string
  readonly port: number
  readonly authnProviderId: 'workbench-jwt'
  readonly jwtIssuer: string
  readonly jwtAudience: string
  readonly jwtKeys: Record<string, JwtKeySpec>
  readonly connector: {
    readonly baseUrl: string
    readonly apiKey: string
    readonly timeoutMs?: number
    readonly maxRetries?: number
    readonly totalDeadlineMs?: number
  }
  readonly auditDbPath: string
  /**
   * W3：Embedding 配置（可选）。未配置 = 检索只走 FTS 关键词通道、Worker 不写
   * 向量（chunks.embedding 恒 NULL）；配置 = 按 provider 字段选择的客户端装配
   * （模型/维度记入文档行；变更即全量重建）。apiKey 不进任何日志/快照。
   */
  readonly embedding?: {
    /** K2-EVAL-02 任务 1：实现选择（缺省 openai-compatible，向后兼容）。 */
    readonly provider: 'openai-compatible' | 'doubao-multimodal'
    readonly baseUrl: string
    readonly apiKey: string
    readonly model: string
    readonly dimensions: number
    readonly timeoutMs?: number
    /** K2-EVAL-02 任务 3：向量通道余弦相关性门槛（缺省 0 = 不过滤）。 */
    readonly vectorMinScore: number
  }
  /**
   * 调试工作流路由（tick/实例恢复/全局恢复）是否装配。
   * 仅 development + BOSS_AGENT_DEBUG_WORKFLOWS=on 时为 true；skeleton-acceptance
   * 与 production 恒为 false（路由根本不注册，请求返回 404，非运行时开关）。
   */
  readonly debugWorkflows: boolean
  /**
   * 管理路由（/api/admin/*）是否装配（阶段六）。
   * 仅 development + 显式 BOSS_AGENT_ADMIN_API=on 时为 true；skeleton-acceptance
   * 与 production 恒为 false——该 env 在非 development 下被忽略并产生一条
   * warning（securityLog），不允许用环境变量在生产打开管理面。
   */
  readonly adminApiEnabled: boolean
  /** 非 development 下错误地请求开启管理面（供启动时打 securityLog）。 */
  readonly adminApiIgnored: boolean
  readonly warnings: readonly string[]
  /**
   * 阶段六 T5：哪些配置项**用了默认值**而非显式设置。
   *
   * 管理面 `/api/admin/capabilities` 要报"配置键名/解析状态"，但状态不能从
   * `warnings` 反推——warnings 是自然语言且含明文（`dev-mock-key`、baseUrl 原文），
   * 直接回传会撞 US-24「响应无 key/secret 字样值」。故在解析处记录结构化的
   * 默认值来源，快照只读这个字段。
   *
   * 值是 env 变量名（便于运维定位"该设哪个变量"），不是配置值。
   */
  readonly defaulted: readonly string[]
}

export class ConfigError extends Error {
  constructor(readonly problems: readonly string[]) {
    super(`配置校验失败：\n - ${problems.join('\n - ')}`)
    this.name = 'ConfigError'
  }
}

/** production 模式一期不可进入：未满足的 M4b 投产门槛。 */
const PRODUCTION_GATES = [
  '真实 OIDC（Discovery/JWKS、Access Token 验票、密钥自动轮换）或客户侧非对称签发与 KMS 密钥管理',
  '令牌主动撤销策略（jti 吊销/短 TTL 网关会话）',
  '真实 ERP 按认证身份隔离的人工验收（erp-integration-manual-checklist §4 三条件）',
  '持久化审计的运维化（外送/备份/保留期）与网络隔离、HTTPS/mTLS、Secret 卷外注入',
  '生产 harness profile：去 developmentCaller、policy allowedSources、context rejectDevelopmentCaller',
]

const DEV_JWT_SECRET = 'dev-workbench-jwt-secret-0123456789abcdef'
const DEV_CONNECTOR_KEY = 'dev-mock-key'
const DEV_MOCK_URL = 'http://127.0.0.1:8787'

export interface LoadConfigExtras {
  /** development 默认审计库路径（由入口按仓库布局计算）。 */
  readonly defaultDevAuditDbPath: string
}

export function loadConfig(env: NodeJS.ProcessEnv, extras: LoadConfigExtras): ResolvedConfig {
  // 模式必须显式声明：缺省不得静默落到 development（否则漏配时会用公开的内置 dev 密钥验票）
  const rawMode = (env.BOSS_AGENT_OPERATION_MODE ?? '').trim()
  if (rawMode === '') {
    throw new ConfigError([
      '必须显式设置 BOSS_AGENT_OPERATION_MODE=development|skeleton-acceptance|production（无安全默认值）',
    ])
  }
  const mode = rawMode as OperationMode
  if (mode === 'production') {
    throw new ConfigError([
      'production 模式在本交付中不可进入（代码级 fail-loud）。M4b 投产门槛未满足：',
      ...PRODUCTION_GATES.map((g) => `  · ${g}`),
    ])
  }
  if (mode !== 'development' && mode !== 'skeleton-acceptance') {
    throw new ConfigError([`BOSS_AGENT_OPERATION_MODE 非法：${String(env.BOSS_AGENT_OPERATION_MODE)}`])
  }

  const skeleton = mode === 'skeleton-acceptance'
  const problems: string[] = []
  const warnings: string[] = []
  const isDev = mode === 'development'
  /** T5：记录哪些项走了默认值（快照用，不含值）。 */
  const defaulted: string[] = []

  // ── 网络 ──
  if (nonEmpty(env.BOSS_AGENT_CAPABILITY_API_HOST) === undefined) defaulted.push('BOSS_AGENT_CAPABILITY_API_HOST')
  if (nonEmpty(env.BOSS_AGENT_CAPABILITY_API_PORT) === undefined) defaulted.push('BOSS_AGENT_CAPABILITY_API_PORT')
  const host = (env.BOSS_AGENT_CAPABILITY_API_HOST ?? '127.0.0.1').trim() || '127.0.0.1'
  const port = Number(env.BOSS_AGENT_CAPABILITY_API_PORT ?? '8788')
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    problems.push('BOSS_AGENT_CAPABILITY_API_PORT 必须是 1-65535 整数')
  }

  // ── 身份提供者 ──
  const providerId = (env.BOSS_AGENT_AUTHN_PROVIDER ?? 'workbench-jwt').trim()
  if (providerId !== 'workbench-jwt') {
    problems.push(
      `BOSS_AGENT_AUTHN_PROVIDER=${providerId} 尚未实现（oidc/saml/gateway-mtls 恒拒）；当前仅支持 workbench-jwt`,
    )
  }

  const issuer = nonEmpty(env.BOSS_AGENT_WORKBENCH_JWT_ISSUER)
  const audience = nonEmpty(env.BOSS_AGENT_WORKBENCH_JWT_AUDIENCE)
  if (issuer === undefined) {
    if (skeleton) problems.push('BOSS_AGENT_WORKBENCH_JWT_ISSUER 必填（skeleton-acceptance 无默认值）')
  }
  if (audience === undefined) {
    if (skeleton) problems.push('BOSS_AGENT_WORKBENCH_JWT_AUDIENCE 必填（skeleton-acceptance 无默认值）')
  }
  const resolvedIssuer = issuer ?? 'boss-agent-workbench'
  const resolvedAudience = audience ?? 'boss-agent-capability-api'
  if (issuer === undefined) defaulted.push('BOSS_AGENT_WORKBENCH_JWT_ISSUER')
  if (audience === undefined) defaulted.push('BOSS_AGENT_WORKBENCH_JWT_AUDIENCE')
  if (isDev && (issuer === undefined || audience === undefined)) {
    warnings.push('JWT issuer/audience 使用开发默认值')
  }

  const keys = resolveJwtKeys(env, mode, problems, warnings, defaulted)

  // ── 连接器凭证 ──
  if (env.BOSS_AGENT_CONNECTOR_ALLOW_DEV_CREDENTIALS === 'true' && skeleton) {
    problems.push('skeleton-acceptance 禁止 BOSS_AGENT_CONNECTOR_ALLOW_DEV_CREDENTIALS=true')
  }
  const baseUrl = nonEmpty(env.BOSS_AGENT_CONNECTOR_INVENTORY_BASE_URL)
  const apiKey = nonEmpty(env.BOSS_AGENT_CONNECTOR_INVENTORY_API_KEY)
  if (skeleton) {
    if (baseUrl === undefined) problems.push('BOSS_AGENT_CONNECTOR_INVENTORY_BASE_URL 必填')
    if (apiKey === undefined) problems.push('BOSS_AGENT_CONNECTOR_INVENTORY_API_KEY 必填')
    if (apiKey === DEV_CONNECTOR_KEY) problems.push('连接器 API Key 不得为开发占位 dev-mock-key')
  }
  const resolvedBaseUrl = baseUrl ?? DEV_MOCK_URL
  if (baseUrl === undefined) defaulted.push('BOSS_AGENT_CONNECTOR_INVENTORY_BASE_URL')
  let resolvedApiKey = apiKey
  if (resolvedApiKey === undefined) {
    const allowDev = env.BOSS_AGENT_CONNECTOR_ALLOW_DEV_CREDENTIALS === 'true' && isDev
    if (allowDev) {
      resolvedApiKey = DEV_CONNECTOR_KEY
      defaulted.push('BOSS_AGENT_CONNECTOR_INVENTORY_API_KEY')
      warnings.push('连接器使用开发占位凭证 dev-mock-key（仅限 development）')
    } else if (isDev) {
      problems.push(
        '缺少 BOSS_AGENT_CONNECTOR_INVENTORY_API_KEY：development 下需同时设置 BOSS_AGENT_CONNECTOR_ALLOW_DEV_CREDENTIALS=true 才允许占位凭证',
      )
    }
  }
  if (isDev && baseUrl === undefined) warnings.push('连接器 baseUrl 使用开发默认值 http://127.0.0.1:8787')

  // ── 审计库 ──
  const auditDbPath = nonEmpty(env.BOSS_AGENT_AUDIT_DB_PATH)
  if (auditDbPath === undefined) defaulted.push('BOSS_AGENT_AUDIT_DB_PATH')
  if (skeleton && auditDbPath === undefined) {
    problems.push('BOSS_AGENT_AUDIT_DB_PATH 必填（skeleton-acceptance 必须持久化审计）')
  }

  // ── W3：Embedding（可选配置——四项全配才启用向量通道；缺省只走关键词检索）──
  // apiKey 与 connector.apiKey 同级敏感：只进 Authorization 头，不进 warnings/
  // 快照/日志（config-snapshot 只回 defaulted 的变量名，见其头注释约束）。
  const embeddingBaseUrl = nonEmpty(env.BOSS_AGENT_EMBEDDING_BASE_URL)
  const embeddingApiKey = nonEmpty(env.BOSS_AGENT_EMBEDDING_API_KEY)
  const embeddingModel = nonEmpty(env.BOSS_AGENT_EMBEDDING_MODEL)
  const embeddingDimRaw = nonEmpty(env.BOSS_AGENT_EMBEDDING_DIM)
  let embeddingDim: number | undefined
  const embeddingPartiallyConfigured =
    (embeddingBaseUrl !== undefined ? 1 : 0) +
      (embeddingApiKey !== undefined ? 1 : 0) +
      (embeddingModel !== undefined ? 1 : 0) +
      (embeddingDimRaw !== undefined ? 1 : 0) > 0
  if (embeddingPartiallyConfigured) {
    if (embeddingBaseUrl === undefined) problems.push('BOSS_AGENT_EMBEDDING_BASE_URL 与其余 EMBEDDING 配置须同时设置')
    if (embeddingApiKey === undefined) problems.push('BOSS_AGENT_EMBEDDING_API_KEY 与其余 EMBEDDING 配置须同时设置')
    if (embeddingModel === undefined) problems.push('BOSS_AGENT_EMBEDDING_MODEL 与其余 EMBEDDING 配置须同时设置')
    if (embeddingDimRaw === undefined) {
      problems.push('BOSS_AGENT_EMBEDDING_DIM 与其余 EMBEDDING 配置须同时设置')
    } else if (!/^\d+$/.test(embeddingDimRaw) || Number(embeddingDimRaw) <= 0 || Number(embeddingDimRaw) > 4096) {
      problems.push(`BOSS_AGENT_EMBEDDING_DIM 必须是 1..4096 整数，实际 ${embeddingDimRaw}`)
    } else {
      embeddingDim = Number(embeddingDimRaw)
    }
  }
  const embedding =
    embeddingBaseUrl !== undefined && embeddingApiKey !== undefined && embeddingModel !== undefined && embeddingDim !== undefined
      ? {
          provider: resolveEmbeddingProviderKind(env.BOSS_AGENT_EMBEDDING_PROVIDER),
          baseUrl: embeddingBaseUrl, apiKey: embeddingApiKey, model: embeddingModel, dimensions: embeddingDim, timeoutMs: optionalPositiveInt(env, 'BOSS_AGENT_EMBEDDING_TIMEOUT_MS', problems),
          vectorMinScore: optionalUnitInterval(env, 'BOSS_AGENT_EMBEDDING_VECTOR_MIN_SCORE', problems),
        }
      : undefined
  if (embedding === undefined && !embeddingPartiallyConfigured) defaulted.push('BOSS_AGENT_EMBEDDING_*（未配置，检索只走关键词通道）')

  const timeoutMs = optionalPositiveInt(env, 'BOSS_AGENT_CONNECTOR_TIMEOUT_MS', problems)
  const maxRetries = optionalPositiveInt(env, 'BOSS_AGENT_CONNECTOR_MAX_RETRIES', problems)
  const totalDeadlineMs = optionalPositiveInt(env, 'BOSS_AGENT_CONNECTOR_TOTAL_DEADLINE_MS', problems)
  // 可选连接器参数：未设置即"未配置"（不是默认值），由快照报 unset

  // 调试工作流路由：仅 development 且显式 BOSS_AGENT_DEBUG_WORKFLOWS=on；其他模式恒关
  const debugRequested = env.BOSS_AGENT_DEBUG_WORKFLOWS === 'on'
  if (debugRequested && !isDev) {
    problems.push('BOSS_AGENT_DEBUG_WORKFLOWS=on 仅允许 development 模式（skeleton-acceptance/production 不注册调试路由）')
  }
  const debugWorkflows = isDev && debugRequested

  // 阶段六：管理面总开关。只有 development 显式 BOSS_AGENT_ADMIN_API=on 才注册；
  // 其他模式下该变量被有意忽略（不报错，避免环境探测），但产生 warning，
  // 启动入口据此输出 securityLog。
  const adminRequested = env.BOSS_AGENT_ADMIN_API === 'on'
  const adminApiIgnored = adminRequested && !isDev
  if (adminApiIgnored) {
    warnings.push('BOSS_AGENT_ADMIN_API=on 在非 development 模式被忽略（管理路由不注册）')
  }
  const adminApiEnabled = isDev && adminRequested

  if (problems.length > 0) throw new ConfigError(problems)

  return {
    mode,
    host,
    port,
    authnProviderId: 'workbench-jwt',
    jwtIssuer: resolvedIssuer,
    jwtAudience: resolvedAudience,
    jwtKeys: keys,
    connector: {
      baseUrl: resolvedBaseUrl,
      apiKey: resolvedApiKey!,
      timeoutMs,
      maxRetries,
      totalDeadlineMs,
    },
    auditDbPath: auditDbPath ?? extras.defaultDevAuditDbPath,
    embedding,
    debugWorkflows,
    adminApiEnabled,
    adminApiIgnored,
    warnings,
    defaulted,
  }
}

function resolveJwtKeys(
  env: NodeJS.ProcessEnv,
  mode: OperationMode,
  problems: string[],
  warnings: string[],
  defaulted: string[],
): Record<string, JwtKeySpec> {
  const skeleton = mode === 'skeleton-acceptance'
  const rawKeys = nonEmpty(env.BOSS_AGENT_WORKBENCH_JWT_KEYS)
  const singleSecret = nonEmpty(env.BOSS_AGENT_WORKBENCH_JWT_SECRET)

  if (rawKeys !== undefined) {
    try {
      const parsed = JSON.parse(rawKeys) as unknown
      if (parsed === null || typeof parsed !== 'object' || Object.keys(parsed).length === 0) {
        throw new Error('空对象')
      }
      const out: Record<string, JwtKeySpec> = {}
      for (const [kid, spec] of Object.entries(parsed as Record<string, unknown>)) {
        const key = validateKeySpec(kid, spec)
        if (typeof key === 'string') problems.push(`BOSS_AGENT_WORKBENCH_JWT_KEYS ${key}`)
        else out[kid] = key
      }
      guardNoDevSecret(out, skeleton, problems)
      return out
    } catch (error) {
      problems.push(`BOSS_AGENT_WORKBENCH_JWT_KEYS 不是合法 JSON：${(error as Error).message}`)
      return {}
    }
  }

  if (singleSecret !== undefined) {
    if (Buffer.byteLength(singleSecret, 'utf8') < 32) {
      problems.push('BOSS_AGENT_WORKBENCH_JWT_SECRET 不足 32 字节')
    }
    if (skeleton && singleSecret === DEV_JWT_SECRET) {
      problems.push('JWT 密钥不得为开发内置常量')
    }
    return { k1: { alg: 'HS256', secret: singleSecret } }
  }

  if (skeleton) {
    problems.push('必须提供 BOSS_AGENT_WORKBENCH_JWT_KEYS（或 BOSS_AGENT_WORKBENCH_JWT_SECRET）')
    return {}
  }
  warnings.push('JWT 使用内置开发密钥（仅限 development；skeleton-acceptance 拒绝）')
  defaulted.push('BOSS_AGENT_WORKBENCH_JWT_KEYS')
  return { k1: { alg: 'HS256', secret: DEV_JWT_SECRET } }
}

function validateKeySpec(kid: string, spec: unknown): JwtKeySpec | string {
  if (spec === null || typeof spec !== 'object') return `${kid} 不是对象`
  const s = spec as Record<string, unknown>
  if (s.alg === 'HS256') {
    if (typeof s.secret !== 'string' || Buffer.byteLength(s.secret, 'utf8') < 32) {
      return `${kid}.secret 缺失或不足 32 字节`
    }
    return { alg: 'HS256', secret: s.secret }
  }
  if (s.alg === 'RS256' || s.alg === 'EdDSA') {
    if (typeof s.publicKey !== 'string' || s.publicKey.trim() === '') {
      return `${kid}.publicKey(PEM) 缺失`
    }
    return { alg: s.alg, publicKey: s.publicKey }
  }
  return `${kid}.alg 仅支持 HS256/RS256/EdDSA（实际 ${String(s.alg)}）`
}

function guardNoDevSecret(
  keys: Record<string, JwtKeySpec>,
  skeleton: boolean,
  problems: string[],
): void {
  if (!skeleton) return
  for (const [kid, spec] of Object.entries(keys)) {
    if (spec.alg === 'HS256' && spec.secret === DEV_JWT_SECRET) {
      problems.push(`kid=${kid} 的 JWT 密钥不得为开发内置常量`)
    }
  }
}

function nonEmpty(value: string | undefined): string | undefined {
  const v = (value ?? '').trim()
  return v.length > 0 ? v : undefined
}

/** K2-EVAL-02 任务 3：可选 0..1 小数（向量相关性门槛；未设置返回 0 = 不过滤）。 */
function optionalUnitInterval(
  env: NodeJS.ProcessEnv,
  name: string,
  problems: string[],
): number {
  const raw = env[name]
  if (raw === undefined || raw.trim() === '') return 0
  const n = Number(raw)
  if (!Number.isFinite(n) || n < 0 || n > 1) {
    problems.push(`${name} 必须是 0..1 小数`)
    return 0
  }
  return n
}

function optionalPositiveInt(
  env: NodeJS.ProcessEnv,
  name: string,
  problems: string[],
): number | undefined {
  const raw = env[name]
  if (raw === undefined || raw.trim() === '') return undefined
  const n = Number(raw)
  if (!Number.isInteger(n) || n <= 0) {
    problems.push(`${name} 必须是正整数`)
    return undefined
  }
  return n
}

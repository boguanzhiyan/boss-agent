/**
 * Gateway Connect 契约基线。
 *
 * 本模块只定义纯类型、确定性校验和协商状态；不实现 HTTP 路由、不访问网络、
 * 不读取凭据，也不把 /boss-agent/connect/v1 端点加入既有 Capability API 公开面。
 * 生产 Gateway 运行时与正式版本范围仍待架构裁决。
 */

export const CONNECT_CREDENTIAL_DOMAIN = 'connect-instance' as const
export const CONNECT_TOOL_ENDPOINTS = Object.freeze({
  tools: '/boss-agent/connect/v1/tools',
  invokeTool: '/boss-agent/connect/v1/tools/:name',
  capabilities: '/boss-agent/connect/v1/capabilities',
  pair: '/boss-agent/connect/v1/pair',
  rotate: '/boss-agent/connect/v1/rotate',
})

export type ConnectWorkbenchState = 'S0' | 'S1' | 'S2' | 'S3'

export interface ConnectVersionRange {
  /** 契约占位：正式版本格式、支持区间和错误载荷须另行裁决。 */
  readonly supported: readonly string[]
  readonly current: string
}

export interface ConnectInstanceCredentialRef {
  /** 凭据分域；跨域引用必须拒绝并审计。 */
  readonly domain: typeof CONNECT_CREDENTIAL_DOMAIN
  /** 不透明引用，绝不包含实例 Token 或配对码明文。 */
  readonly ref: string
}

export interface ConnectUserContext {
  readonly tenantId: string
  readonly userId: string
  readonly dataScopes: readonly string[]
  readonly permissions: readonly string[]
}

/** Gateway 在实例认证和用户会话认证后解析的可信用户上下文；禁止来自原始请求字段或模型参数。 */
export interface TrustedUserContextInput {
  /** Gateway 完成用户会话认证后才可置 true；纯函数不自行验证会话存储。 */
  readonly userSessionAuthenticated: boolean
  /** Gateway/治理服务按最终用户身份解析，不信任请求体自带的范围或权限。 */
  readonly userContext: ConnectUserContext
  /** 已登记实体中承载 DataScope 的字段名；由映射配置提供，不来自模型参数。 */
  readonly scopeField?: string
}

export interface ConnectGatewayEnvelope {
  readonly bossAgentApiVersion: string
  readonly turnRequestId: string
  readonly requestId: string
  readonly callId?: string
  /** 实例层只证明连接；数据范围始终由最终用户身份解析。 */
  readonly instanceCredentialRef: ConnectInstanceCredentialRef
  readonly userSessionId: string
  readonly operation: string
  readonly payload?: unknown
}

export type ConnectErrorCode =
  | 'version-unsupported'
  | 'instance-credential-invalid'
  | 'user-session-required'
  | 'user-context-missing'
  | 'tenant-mismatch'
  | 'datasource-binding-invalid'
  | 'authorization-unavailable'
  | 'authorization-denied'
  | 'invalid-gateway-envelope'
  | 'evidence-insufficient'
  | 'external-write-not-approved'

export interface ConnectError {
  readonly error: {
    readonly code: ConnectErrorCode
    readonly message: string
    readonly requestId?: string
    readonly upgradeHint?: string
  }
}

const ID_PATTERN = /^[A-Za-z0-9_-]{8,128}$/
const VERSION_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/

export class GatewayContractError extends Error {
  readonly code: ConnectError['error']['code']
  constructor(code: ConnectError['error']['code']) {
    super(code)
    this.name = 'GatewayContractError'
    this.code = code
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function nonemptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 256
}

function id(value: unknown): value is string {
  return typeof value === 'string' && ID_PATTERN.test(value)
}

export function validateConnectVersion(
  offered: unknown,
  range: ConnectVersionRange,
): { readonly compatible: true; readonly version: string } | { readonly compatible: false; readonly error: ConnectError } {
  if (typeof offered !== 'string' || !VERSION_PATTERN.test(offered) || !range.supported.includes(offered)) {
    return {
      compatible: false,
      error: {
        error: {
          code: 'version-unsupported',
          message: '插件与底座的 bossAgentApiVersion 不兼容',
          upgradeHint: '请升级底座或插件后重新协商，不降级执行业务请求',
        },
      },
    }
  }
  return { compatible: true, version: offered }
}

export function validateGatewayEnvelope(
  value: unknown,
  range: ConnectVersionRange,
): { readonly ok: true; readonly envelope: ConnectGatewayEnvelope } | { readonly ok: false; readonly error: ConnectError } {
  if (!isRecord(value)) return invalid()
  const version = validateConnectVersion(value.bossAgentApiVersion, range)
  if (!version.compatible) return { ok: false, error: version.error }

  const ref = value.instanceCredentialRef
  if (!isRecord(ref) || ref.domain !== CONNECT_CREDENTIAL_DOMAIN || !id(ref.ref)) return invalid()
  if (!id(value.turnRequestId) || !id(value.requestId) || !id(value.userSessionId)
    || !nonemptyString(value.operation) || (value.callId !== undefined && !id(value.callId))) return invalid()

  // 原始请求信封禁止声明用户身份、DataScope 或权限；这些字段只能由 Gateway 认证后经 trustedUserContext 注入。
  if (Object.hasOwn(value, 'userContext')) return invalid()

  return {
    ok: true,
    envelope: {
      bossAgentApiVersion: version.version,
      turnRequestId: value.turnRequestId,
      requestId: value.requestId,
      ...(typeof value.callId === 'string' ? { callId: value.callId } : {}),
      instanceCredentialRef: { domain: CONNECT_CREDENTIAL_DOMAIN, ref: ref.ref },
      userSessionId: value.userSessionId,
      operation: value.operation,
      ...(value.payload !== undefined ? { payload: value.payload } : {}),
    },
  }
}

function invalid(): { readonly ok: false; readonly error: ConnectError } {
  return {
    ok: false,
    error: {
      error: {
        code: 'invalid-gateway-envelope',
        message: 'Gateway 请求信封字段缺失、格式非法或凭据域不匹配',
      },
    },
  }
}

/** S3 前不注册业务工具；S0 零网络；每次打开 S3 工作台须有用户登录。 */
export interface ConnectStateExpectation {
  readonly state: ConnectWorkbenchState
  readonly userLoggedIn: boolean
  readonly networkRequest: 'none' | 'probe' | 'pair' | 'business'
  readonly businessToolsRegistered: boolean
}

export function validateConnectState(input: ConnectStateExpectation): string[] {
  const problems: string[] = []
  if (input.state === 'S0' && input.networkRequest !== 'none') problems.push('S0 必须零网络请求')
  if (input.state === 'S1' && input.networkRequest !== 'probe') problems.push('S1 只允许 Gateway 探测')
  if (input.state === 'S2' && (input.networkRequest !== 'pair' || input.businessToolsRegistered)) {
    problems.push('S2 只允许配对且不注册业务工具')
  }
  if (input.state === 'S3' && (!input.userLoggedIn || input.networkRequest !== 'business' || !input.businessToolsRegistered)) {
    problems.push('S3 须登录、经 Gateway 调用并注册已授权业务工具')
  }
  if (input.state !== 'S3' && input.businessToolsRegistered) problems.push('S3 前不得注册业务工具')
  return problems
}

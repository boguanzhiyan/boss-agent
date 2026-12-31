/**
 * Owner 会话桥——票据签发端（Owner Web 企业知识视图 v2.1 提交 1）。
 *
 * 设计（docs/plans/owner-web-knowledge-view-design-2026-11-19.md §〇）：
 * - 浏览器只持 HttpOnly Session Cookie；本模块由 Owner Gateway 在既有 ownerRpc
 *   链（cookie 认证 + 矩阵闸 assertActive（knowledge/ticket 成员可用）+ CSRF 恒查）内签发短期 JWT，供浏览器直连
 *   capability-api 数据面（Bearer）。Gateway 不代理数据面。
 * - claims 全部服务端派生：sub/tenant/lsid 来自登录会话行，permissions 来自
 *   固定常量表——签发器不读请求体的任何身份/权限字段（输入面不存在）。
 * - lsid 绑定真实登录会话：capability-api 侧凭 lsid 查 boss_agent_owner_login_sessions
 *   实时校验（方案 B），注销删除会话行后旧票据立即 403。
 * - 票据只出现在签发 RPC 的 JSON 响应体：不写 URL/日志/持久化存储/cookie；
 *   Gateway 审计行只记 subject/tenant/lsid/exp 元数据。
 * - 签发失败 fail-closed：bridge 未配置或任何异常 → RPC 报错拒绝，绝不退化成
 *   宽权限或匿名票据。
 */
import { createHmac } from 'node:crypto'

export interface KnowledgeBridgeConfig {
  /** 票据签发方（与 capability-api 验票配置同源，防漂移）。 */
  readonly issuer: string
  /** 票据受众（capability-api）。 */
  readonly audience: string
  /** HS256 kid（capability-api 验票密钥表的键）。 */
  readonly kid: string
  /** HS256 签名密钥（≥32 字节）；与 capability-api 侧同密钥（共享信任域）。 */
  readonly secret: string
  /** 票据 TTL 秒（60..900；缺省 300）。滑续 = 重新走完整 ownerRpc 认证取新票。 */
  readonly ttlSeconds: number
}

/**
 * 桥票据的固定权限常量表（v2.1 批复：claims 服务端派生，浏览器不可指定）。
 * 覆盖 Owner Web 三 Tab 的知识数据面动作；空间成员管理经 self-join/管理 RPC
 * 落到 Owner Gateway 服务端派生上下文，不依赖票据 permissions 放大。
 */
export const KNOWLEDGE_BRIDGE_PERMISSIONS: readonly string[] = Object.freeze([
  'knowledge:search',
  'knowledge:read',
  'knowledge:ingest',
  'knowledge:space:create',
  'knowledge:space:admin',
])

/** 桥票据固定 clientId（CallerOrigin.type='workbench-jwt' 的认证客户端标识）。 */
export const KNOWLEDGE_BRIDGE_CLIENT_ID = 'boss-agent-owner-gateway'

const HS256_MIN_SECRET_BYTES = 32
const KID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/

/** 装配期校验（构造即失败，避免首请求才暴露配置错误）。 */
export function assertKnowledgeBridgeConfig(config: KnowledgeBridgeConfig): KnowledgeBridgeConfig {
  if (!config.issuer || !config.audience || !KID_PATTERN.test(config.kid)) {
    throw new Error('knowledge-bridge-config-invalid')
  }
  if (Buffer.byteLength(config.secret, 'utf8') < HS256_MIN_SECRET_BYTES) {
    throw new Error('knowledge-bridge-secret-too-short')
  }
  if (!Number.isSafeInteger(config.ttlSeconds) || config.ttlSeconds < 60 || config.ttlSeconds > 900) {
    throw new Error('knowledge-bridge-ttl-invalid')
  }
  return config
}

export interface KnowledgeTicketInput {
  /** 登录用户（服务端派生自会话行，不读请求体）。 */
  readonly subject: string
  /** 登录租户（服务端派生）。 */
  readonly tenant: string
  /** 登录会话 ID（撤权方案 B 的实时校验锚点）。 */
  readonly lsid: string
  /** 签发时刻。 */
  readonly now: Date
}

export interface KnowledgeTicket {
  readonly token: string
  /** ISO-8601 过期时刻（审计元数据；绝不记 token 本体）。 */
  readonly expiresAt: string
  /** Unix 秒（审计元数据）。 */
  readonly exp: number
}

/** HS256 签发（单信任域：Owner Gateway ↔ capability-api 同密钥；跨域用非对称属后续演进）。 */
export function signKnowledgeBridgeToken(config: KnowledgeBridgeConfig, input: KnowledgeTicketInput): KnowledgeTicket {
  assertKnowledgeBridgeConfig(config)
  const iat = Math.floor(input.now.getTime() / 1000)
  const exp = iat + config.ttlSeconds
  const header = { alg: 'HS256', kid: config.kid, typ: 'JWT' }
  const payload = {
    iss: config.issuer,
    aud: config.audience,
    iat,
    exp,
    sub: input.subject,
    tenant: input.tenant,
    clientId: KNOWLEDGE_BRIDGE_CLIENT_ID,
    subjectType: 'user',
    scopes: [] as string[],
    permissions: [...KNOWLEDGE_BRIDGE_PERMISSIONS],
    lsid: input.lsid,
  }
  const encode = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString('base64url')
  const signingInput = `${encode(header)}.${encode(payload)}`
  const signature = createHmac('sha256', Buffer.from(config.secret, 'utf8')).update(signingInput).digest('base64url')
  return {
    token: `${signingInput}.${signature}`,
    expiresAt: new Date(exp * 1000).toISOString(),
    exp,
  }
}

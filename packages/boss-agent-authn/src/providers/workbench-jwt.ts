import { createHmac, createPublicKey, createVerify, timingSafeEqual, verify as cryptoVerify } from 'node:crypto'
import type { CallerOrigin, SubjectType } from '@boss-agent/contracts'
import { AuthenticationError } from '../errors.js'
import type { AuthenticationRequest, AuthenticatedPrincipal, IdentityProvider } from '../types.js'

/** 工作台签名 JWT 的 claim 集（由工作台后端受信签发逻辑生成，禁止直抄客户端字段）。 */
export interface WorkbenchJwtClaims {
  iss: string
  aud: string | string[]
  exp: number
  iat?: number
  sub: string
  tenant: string
  subjectType?: SubjectType
  roles?: string[]
  /** 数据范围（库存域为工厂代码集合）；缺省表示无任何范围，类型错则拒票。 */
  scopes?: string[]
  /** 动作权限；缺省表示无任何权限。底座只按自己的动作白名单解释，未知值不授权。 */
  permissions?: string[]
  clientId: string
}

export type JwtKeySpec =
  | { alg: 'HS256'; secret: string }
  | { alg: 'RS256' | 'EdDSA'; publicKey: string }

export interface WorkbenchJwtConfig {
  issuer: string
  audience: string
  /** kid → 验票密钥；多 kid 并存支持平滑轮换，移除 kid 后旧票立即失效。 */
  keys: Record<string, JwtKeySpec>
  clockSkewSeconds?: number
  now?: () => Date
}

const HS256_MIN_SECRET_BYTES = 32

/**
 * 工作台签名 JWT 适配器（一期唯一可用的真实适配器）。
 *
 * 信任边界：验签通过只证明票据由持密钥方签发且未被篡改，
 * 不证明 claim 中的权限判断正确——授权仍由底座 GovernanceService 独立判定。
 * HS256 仅适用工作台↔底座单信任域；跨管理域用 RS256/EdDSA（底座只持公钥）。
 * 真实 OIDC Discovery/JWKS 自动轮换属 M4b，不在本适配器范围。
 */
export class WorkbenchJwtIdentityProvider implements IdentityProvider {
  readonly id = 'workbench-jwt'
  private readonly issuer: string
  private readonly audience: string
  private readonly keys: Record<string, JwtKeySpec>
  private readonly skewSeconds: number
  private readonly now: () => Date

  constructor(config: WorkbenchJwtConfig) {
    this.issuer = requireNonEmpty(config.issuer, 'issuer')
    this.audience = requireNonEmpty(config.audience, 'audience')
    this.keys = config.keys
    this.skewSeconds = config.clockSkewSeconds ?? 60
    this.now = config.now ?? (() => new Date())

    const kidList = Object.keys(config.keys ?? {})
    if (kidList.length === 0) throw new Error('WorkbenchJwtIdentityProvider: keys 至少配置一个 kid')
    for (const kid of kidList) {
      const spec = config.keys[kid]!
      if (spec.alg === 'HS256') {
        if (Buffer.byteLength(spec.secret, 'utf8') < HS256_MIN_SECRET_BYTES) {
          throw new Error(`WorkbenchJwtIdentityProvider: kid=${kid} 的 HS256 密钥不足 ${HS256_MIN_SECRET_BYTES} 字节`)
        }
      } else {
        // 构造期即验证 PEM 可用，避免首请求才暴露配置错误。
        createPublicKey(spec.publicKey)
      }
    }
  }

  async authenticate(request: AuthenticationRequest): Promise<AuthenticatedPrincipal> {
    const token = extractBearer(request.authorizationHeader)
    const segments = token.split('.')
    if (segments.length !== 3) throw new AuthenticationError('malformed-credentials', 'JWT 必须为三段式')

    const header = decodeJson(segments[0]!, 'header') as { alg?: unknown; kid?: unknown }
    if (typeof header.alg !== 'string' || typeof header.kid !== 'string') {
      throw new AuthenticationError('malformed-credentials', 'JWT header 缺少 alg/kid')
    }
    const keySpec = this.keys[header.kid]
    if (keySpec === undefined) {
      throw new AuthenticationError('bad-signature', `未知 kid：${header.kid}`)
    }
    // 严格相等：拒 alg=none、拒 RS→HS 混淆；算法只能由服务端按 kid 配置决定。
    if (header.alg !== keySpec.alg || !['HS256', 'RS256', 'EdDSA'].includes(header.alg)) {
      throw new AuthenticationError('bad-signature', `alg ${String(header.alg)} 不被接受`)
    }

    const signingInput = `${segments[0]}.${segments[1]}`
    const signature = base64UrlDecode(segments[2]!)
    if (!this.verifySignature(keySpec, signingInput, signature)) {
      throw new AuthenticationError('bad-signature', '签名校验失败')
    }

    const claims = decodeJson(segments[1]!, 'payload') as Partial<WorkbenchJwtClaims>
    this.validateClaims(claims)

    const origin: CallerOrigin = { type: this.id, clientId: claims.clientId! }
    return {
      subject: claims.sub!,
      tenant: claims.tenant!,
      subjectType: claims.subjectType ?? 'user',
      roles: optionalStrings(claims.roles, 'roles'),
      permissions: optionalStrings(claims.permissions, 'permissions'),
      dataScopes: optionalStrings(claims.scopes, 'scopes'),
      origin,
      authContext: {
        issuer: claims.iss!,
        authenticatedAt: new Date().toISOString(),
        authMethod: this.id,
      },
    }
  }

  private verifySignature(spec: JwtKeySpec, signingInput: string, signature: Buffer): boolean {
    try {
      if (spec.alg === 'HS256') {
        const expected = createHmac('sha256', Buffer.from(spec.secret, 'utf8')).update(signingInput).digest()
        return signature.length === expected.length && timingSafeEqual(signature, expected)
      }
      if (spec.alg === 'RS256') {
        return createVerify('RSA-SHA256').update(signingInput).verify(spec.publicKey, signature)
      }
      // EdDSA（Ed25519）：algorithm 参数必须为 null
      return cryptoVerify(null, Buffer.from(signingInput), createPublicKey(spec.publicKey), signature)
    } catch {
      return false
    }
  }

  private validateClaims(c: Partial<WorkbenchJwtClaims>): void {
    const invalid = (msg: string) => new AuthenticationError('invalid-claims', msg)
    if (typeof c.iss !== 'string' || c.iss !== this.issuer) {
      throw new AuthenticationError('invalid-issuer', 'iss 与配置不符')
    }
    const audiences = Array.isArray(c.aud) ? c.aud : [c.aud]
    if (!audiences.includes(this.audience)) {
      throw new AuthenticationError('invalid-audience', 'aud 不含本服务')
    }
    if (typeof c.exp !== 'number' || !Number.isFinite(c.exp)) throw invalid('exp 缺失或非法')
    const skewMs = this.skewSeconds * 1000
    if (c.exp * 1000 <= this.now().getTime() - skewMs) {
      throw new AuthenticationError('token-expired', 'token 已过期')
    }
    for (const field of ['sub', 'tenant', 'clientId'] as const) {
      if (typeof c[field] !== 'string' || c[field]!.length === 0) throw invalid(`${field} 缺失或为空`)
    }
    if (c.subjectType !== undefined && c.subjectType !== 'user' && c.subjectType !== 'service') {
      throw invalid('subjectType 非法')
    }
    optionalStrings(c.roles, 'roles')
    optionalStrings(c.scopes, 'scopes')
    optionalStrings(c.permissions, 'permissions')
  }
}

function extractBearer(header: string | undefined): string {
  if (header === undefined || header.trim() === '') {
    throw new AuthenticationError('missing-credentials', '缺少 Authorization 头')
  }
  const match = /^Bearer[ \t]+(.+)$/i.exec(header.trim())
  if (!match) {
    throw new AuthenticationError('unsupported-scheme', '仅接受 Bearer 方案')
  }
  return match[1]!.trim()
}

function decodeJson(segment: string, part: string): unknown {
  try {
    return JSON.parse(base64UrlDecode(segment).toString('utf8')) as unknown
  } catch {
    throw new AuthenticationError('malformed-credentials', `JWT ${part} 不是合法 base64url-JSON`)
  }
}

function base64UrlDecode(segment: string): Buffer {
  return Buffer.from(segment, 'base64url')
}

/** undefined 合法（缺省=无范围/无权限）；只要字段出现就必须是字符串数组，畸形即拒票。 */
function optionalStrings(value: unknown, field: string): readonly string[] {
  if (value === undefined) return Object.freeze([])
  if (!Array.isArray(value) || value.some((v) => typeof v !== 'string')) {
    throw new AuthenticationError('invalid-claims', `${field} 必须是字符串数组；畸形值不得静默放行`)
  }
  return Object.freeze([...value])
}

function requireNonEmpty(value: string | undefined, field: string): string {
  if (value === undefined || value.trim() === '') {
    throw new Error(`WorkbenchJwtIdentityProvider: ${field} 不能为空`)
  }
  return value
}

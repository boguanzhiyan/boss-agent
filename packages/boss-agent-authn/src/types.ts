import type {
  CallerAuthContext,
  CallerOrigin,
  SubjectType,
} from '@boss-agent/contracts'

/** 适配器入参：只接收 HTTP 边界事实，不接受任何身份/权限自报字段。 */
export interface AuthenticationRequest {
  readonly authorizationHeader: string | undefined
  /** gateway-mtls 占位适配器的接入口；一期无人填充，绝不从 X-User-* 头取身份。 */
  readonly peerCertificate?: {
    readonly subject?: string
    readonly issuer?: string
    readonly fingerprint256?: string
  }
}

/** 验票通过后的标准主体：适配层的唯一产物，再经映射变为 CallerContext。 */
export interface AuthenticatedPrincipal {
  readonly subject: string
  readonly tenant: string
  readonly subjectType: SubjectType
  readonly roles: readonly string[]
  readonly permissions: readonly string[]
  readonly dataScopes: readonly string[]
  readonly origin: CallerOrigin
  readonly authContext: CallerAuthContext
}

/** 身份提供者端口：不同企业身份系统只替换这一层，授权引擎不感知差异。 */
export interface IdentityProvider {
  readonly id: string
  authenticate(request: AuthenticationRequest): Promise<AuthenticatedPrincipal>
}

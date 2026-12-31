/** 认证失败码：与 HTTP 401 的 WWW-Authenticate error 参数一一对应。 */
export type AuthenticationFailureCode =
  | 'missing-credentials'
  | 'malformed-credentials'
  | 'unsupported-scheme'
  | 'bad-signature'
  | 'token-expired'
  | 'invalid-issuer'
  | 'invalid-audience'
  | 'invalid-claims'
  | 'provider-unconfigured'

export class AuthenticationError extends Error {
  constructor(
    readonly code: AuthenticationFailureCode,
    message: string,
  ) {
    super(message)
    this.name = 'AuthenticationError'
  }
}

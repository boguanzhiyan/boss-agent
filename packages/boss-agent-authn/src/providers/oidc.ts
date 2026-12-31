import { AuthenticationError } from '../errors.js'
import type { AuthenticationRequest, AuthenticatedPrincipal, IdentityProvider } from '../types.js'

/**
 * OIDC 适配器占位：真实 OIDC Discovery/JWKS 验票（Access Token，非 ID Token）
 * 与密钥自动轮换属 M4b，未实现期间 authenticate 恒拒绝，绝不静默放行。
 */
export class OidcIdentityProvider implements IdentityProvider {
  readonly id = 'oidc'
  constructor(config: { issuer: string; audience: string; jwksUri: string }) {
    for (const [key, value] of Object.entries(config)) {
      if (typeof value !== 'string' || value.trim() === '') {
        throw new Error(`OidcIdentityProvider: ${key} 不能为空`)
      }
    }
  }
  async authenticate(_request: AuthenticationRequest): Promise<AuthenticatedPrincipal> {
    throw new AuthenticationError('provider-unconfigured', 'OIDC 验票尚未实现（M4b），拒绝执行')
  }
}

import { AuthenticationError } from '../errors.js'
import type { AuthenticationRequest, AuthenticatedPrincipal, IdentityProvider } from '../types.js'

/**
 * SAML 适配器占位：SAML 属浏览器 SSO 轮廓，服务间 API 调用不走它；
 * 真实接入属 M4b。未实现期间 authenticate 恒拒绝。
 */
export class SamlIdentityProvider implements IdentityProvider {
  readonly id = 'saml'
  constructor(config: { entryPoint: string; audience: string }) {
    for (const [key, value] of Object.entries(config)) {
      if (typeof value !== 'string' || value.trim() === '') {
        throw new Error(`SamlIdentityProvider: ${key} 不能为空`)
      }
    }
  }
  async authenticate(_request: AuthenticationRequest): Promise<AuthenticatedPrincipal> {
    throw new AuthenticationError('provider-unconfigured', 'SAML 验票尚未实现（M4b），拒绝执行')
  }
}

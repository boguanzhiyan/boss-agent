import { AuthenticationError } from '../errors.js'
import type { AuthenticationRequest, AuthenticatedPrincipal, IdentityProvider } from '../types.js'

/**
 * 可信网关 mTLS 适配器占位。
 * 铁律：任何情况下都不得信任 X-User-* / X-Tenant 等明文头作为身份，
 * 身份只可能来自 TLS 对端证书（request.peerCertificate），
 * 且网络层必须阻断绕过网关直连底座。真实实现属 M4b。
 */
export class GatewayMtlsIdentityProvider implements IdentityProvider {
  readonly id = 'gateway-mtls'
  constructor(config: { trustedCaFingerprint?: string } = {}) {
    if (
      config.trustedCaFingerprint !== undefined &&
      (typeof config.trustedCaFingerprint !== 'string' || config.trustedCaFingerprint.trim() === '')
    ) {
      throw new Error('GatewayMtlsIdentityProvider: trustedCaFingerprint 必须是非空字符串')
    }
  }
  async authenticate(_request: AuthenticationRequest): Promise<AuthenticatedPrincipal> {
    throw new AuthenticationError('provider-unconfigured', '网关 mTLS 验票尚未实现（M4b），拒绝执行')
  }
}

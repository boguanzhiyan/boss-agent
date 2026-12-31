import { describe, expect, it } from 'vitest'
import {
  AuthenticationError,
  GatewayMtlsIdentityProvider,
  OidcIdentityProvider,
  SamlIdentityProvider,
} from '@boss-agent/authn'

const req = { authorizationHeader: 'Bearer whatever' }

describe('三个占位适配器：未实现即恒拒，永不放行', () => {
  it('OIDC：配置字段必填；authenticate 恒抛 provider-unconfigured', async () => {
    expect(() => new OidcIdentityProvider({ issuer: '', audience: 'a', jwksUri: 'u' })).toThrow()
    const provider = new OidcIdentityProvider({ issuer: 'i', audience: 'a', jwksUri: 'u' })
    expect(provider.id).toBe('oidc')
    await expect(provider.authenticate(req)).rejects.toMatchObject({ code: 'provider-unconfigured' })
    await expect(provider.authenticate(req)).rejects.toBeInstanceOf(AuthenticationError)
  })

  it('SAML：配置字段必填；恒拒', async () => {
    expect(() => new SamlIdentityProvider({ entryPoint: '', audience: 'a' })).toThrow()
    const provider = new SamlIdentityProvider({ entryPoint: 'e', audience: 'a' })
    await expect(provider.authenticate(req)).rejects.toMatchObject({ code: 'provider-unconfigured' })
  })

  it('Gateway mTLS：空指纹允许构造（可选配置），但恒拒；X-User 头无入口可注入', async () => {
    const provider = new GatewayMtlsIdentityProvider()
    expect(provider.id).toBe('gateway-mtls')
    await expect(
      provider.authenticate({
        authorizationHeader: 'Bearer x',
        // 即使伪造对端证书结构，未实现也一律拒绝
        peerCertificate: { subject: 'CN=gateway', fingerprint256: 'AA:BB' },
      }),
    ).rejects.toMatchObject({ code: 'provider-unconfigured' })
    expect(() => new GatewayMtlsIdentityProvider({ trustedCaFingerprint: '' })).toThrow()
  })
})

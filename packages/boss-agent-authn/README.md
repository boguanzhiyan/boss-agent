# @boss-agent/authn — 身份适配层

外部身份系统 → 底座统一 `CallerContext` 的唯一转换层。`IdentityProvider.authenticate()`
只接收 HTTP 边界事实（Authorization 头 / 对端证书），**不接受任何身份、租户、权限自报字段**。

## 适配器现状

| 适配器 | 状态 |
|---|---|
| `WorkbenchJwtIdentityProvider` | 骨架可用：HS256 / RS256 / EdDSA 验签，按 `kid` 选密钥（支持轮换）、iss/aud/exp、claim 类型白名单 |
| `OidcIdentityProvider` | **占位，恒拒**（provider-unconfigured）。真实 OIDC Discovery/JWKS 属 M4b |
| `SamlIdentityProvider` | **占位，恒拒**。SAML 属浏览器 SSO 轮廓，M4b |
| `GatewayMtlsIdentityProvider` | **占位，恒拒**。只接受 TLS 对端证书，永不信任 X-User-* 头 |

## 信任边界（务必牢记）

- 验签通过只证明票据由持密钥方签发且未被篡改，**不证明 claim 中的权限正确**；
  授权由 `@boss-agent/governance` 独立判定，未知权限/通配 claim 不产生任何授权。
- HS256 仅适用工作台↔底座单信任域；跨管理域投产必须用 RS256/EdDSA（底座只持公钥）。
- 无状态 JWT 无主动撤销；一期靠短 exp + kid 撤换，jti 吊销/JWKS 自动轮换属 M4b 投产门槛。
- **WorkbenchJwt 适配器测试通过 ≠ 企业 SSO/OIDC 真实认证完成。**

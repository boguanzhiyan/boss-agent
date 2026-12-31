export type {
  AuthenticationRequest,
  AuthenticatedPrincipal,
  IdentityProvider,
} from './types.js'
export { AuthenticationError } from './errors.js'
export type { AuthenticationFailureCode } from './errors.js'
export { principalToCallerContext } from './principal-mapping.js'
export {
  WorkbenchJwtIdentityProvider,
  type WorkbenchJwtConfig,
  type WorkbenchJwtClaims,
  type JwtKeySpec,
} from './providers/workbench-jwt.js'
export { OidcIdentityProvider } from './providers/oidc.js'
export { SamlIdentityProvider } from './providers/saml.js'
export { GatewayMtlsIdentityProvider } from './providers/gateway-mtls.js'

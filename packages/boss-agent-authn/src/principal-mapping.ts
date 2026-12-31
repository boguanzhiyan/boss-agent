import type { CallerContext } from '@boss-agent/contracts'
import type { AuthenticatedPrincipal } from './types.js'

/**
 * 验票产物 → 底座统一身份契约。
 * source 恒为 trusted-entry；数组一律冻结拷贝，防止请求对象后续突变污染 ALS 身份。
 */
export function principalToCallerContext(p: AuthenticatedPrincipal): CallerContext {
  return Object.freeze({
    subject: p.subject,
    tenant: p.tenant,
    dataScopes: Object.freeze([...p.dataScopes]),
    permissions: Object.freeze([...p.permissions]),
    source: 'trusted-entry' as const,
    subjectType: p.subjectType,
    roles: Object.freeze([...p.roles]),
    caller: p.origin,
    authContext: p.authContext,
  })
}

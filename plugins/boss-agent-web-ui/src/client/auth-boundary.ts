import { resetOwnerProduct } from './product-store.js'
import { publishOwnerStatus } from './surface-state.js'

/**
 * OMU TASK-OMU-09：401 身份终止的统一前端出口。
 *
 * 后端禁用账号、重置密码、改平台角色与登录态失效都返回固定 reason code；
 * 客户端在任何 Owner RPC 上看到这些码都必须清掉当前 Principal 的缓存、
 * 显示同一条“权限已变更，请重新登录”引导并回到登录页。错误仍由调用链
 * 抛出（只在页面会话内收敛成一次重定向），不静默吞掉。
 */
export const OWNER_REAUTH_REASONS = [
  'principal-disabled',
  'principal-password-reset',
  'principal-role-changed',
  'boss-agent-login-required',
] as const

export type OwnerReauthReason = typeof OWNER_REAUTH_REASONS[number]

/**
 * 兼容三类来源：OwnerApiError.code、历史错误文本（code 在 message 内）、
 * 流式错误帧 `{ reasonCode }`（可能作为非 Error 对象冒泡到客户端）。
 */
export function ownerReauthReason(error: unknown): OwnerReauthReason | undefined {
  const reasonCode = typeof error === 'object' && error !== null
    ? (error as { reasonCode?: unknown }).reasonCode : undefined
  if (typeof reasonCode === 'string' && OWNER_REAUTH_REASONS.includes(reasonCode as OwnerReauthReason)) {
    return reasonCode as OwnerReauthReason
  }
  if (!(error instanceof Error)) return undefined
  const code = (error as Error & { code?: unknown }).code
  const text = typeof code === 'string' ? `${code} ${error.message}` : error.message
  return OWNER_REAUTH_REASONS.find(reason => text.split(/\s|:/u).includes(reason))
}

let redirecting = false

/** 可在测试中断言/复位；生产代码不依赖这个钩子。 */
export function ownerReauthRedirected(): boolean {
  return redirecting
}

export function resetOwnerReauthRedirect(): void {
  redirecting = false
}

export function handleOwnerReauth(reason: OwnerReauthReason): void {
  // 清掉上一位 Principal 的产品数据；新登录由 ownerProductInit 重新装配。
  resetOwnerProduct()
  publishOwnerStatus('boot', `权限已变更（${reason}），请重新登录后再继续。`)
  if (redirecting || typeof window === 'undefined') return
  redirecting = true
  // 登录页是唯一重新认证入口；401 不再被当作可重试的普通业务失败。
  window.location.assign('/login')
}

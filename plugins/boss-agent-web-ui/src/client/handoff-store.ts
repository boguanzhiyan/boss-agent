/**
 * Handoff nonce 只存在于当前 JS realm 的内存中。
 *
 * 浏览器原生 WebSocket 不能设置请求头，因此升级时用 URL query 携带 nonce；
 * 轮换结果由服务端在 101 之后的第一个 WS 帧 `boss-agent-handoff` 下发。每个标签页
 * 有独立 realm，内存变量天然隔离；这里禁止 localStorage/sessionStorage/cookie。
 */
export interface HandoffValue {
  readonly nonce: string
  readonly expiresAt: string
}

let current: HandoffValue | undefined

export function setOwnerHandoff(value: unknown): void {
  if (typeof value !== 'object' || value === null) return
  const record = value as Record<string, unknown>
  if (typeof record.nonce !== 'string' || record.nonce.length === 0
    || typeof record.expiresAt !== 'string' || record.expiresAt.length === 0) return
  current = { nonce: record.nonce, expiresAt: record.expiresAt }
}

export function ownerHandoff(): HandoffValue | undefined {
  return current
}

export function clearOwnerHandoff(): void {
  current = undefined
}

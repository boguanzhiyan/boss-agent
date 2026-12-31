import { setOwnerHandoff } from './handoff-store.js'

export interface OwnerApi {
  request<T = unknown>(method: string, args?: Record<string, unknown>): Promise<T>
}

/**
 * Owner RPC 失败：message 仍是**错误码**（调用方按码分支的既有约定不变），
 * 服务端附带的真实原因放在 detail 里。
 *
 * 2026-11-24 实测：网关一直返回 {error:{code, message}}，但这里只取了 code，
 * detail 被丢掉——发布失败只显示「发布没有成功，请稍候再试一次」，真实原因
 * （字段校验/数据面权限等）谁都看不到。
 */
export class OwnerApiError extends Error {
  constructor(readonly code: string, readonly detail?: string) {
    super(code)
    this.name = 'OwnerApiError'
  }
}

/** 面向主用户的错误文案：优先服务端真实原因，其次错误码。 */
export function ownerErrorText(error: unknown, fallback = 'owner-request-failed'): string {
  if (error instanceof OwnerApiError) return error.detail ?? error.code
  if (error instanceof Error) return error.message
  return fallback
}

export function createOwnerApi(
  fetchImplementation: typeof fetch = fetch,
  cookie = (): string => document.cookie,
): OwnerApi {
  return {
    async request<T>(method: string, args: Record<string, unknown> = {}): Promise<T> {
      if (!/^[a-z][a-z0-9/-]*$/iu.test(method) || method.includes('..') || method.includes('//')) {
        throw new Error('owner-rpc-not-allowed')
      }
      const csrf = readCookie(cookie(), 'boss-agent-csrf')
      const response = await fetchImplementation(`/api/boss-agent/owner/${method}`, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json', 'x-boss-agent-csrf': csrf },
        body: JSON.stringify({ payload: { args } }),
      })
      const body = await response.json() as {
        result?: { ok?: boolean; value?: T; error?: { code?: string; message?: string } }
        error?: { code?: string; message?: string }
        handoff?: { nonce?: string; expiresAt?: string }
      }
      // 登录/重签返回的新 nonce 只落本标签页内存；旧 cookie 通道不再参与。
      setOwnerHandoff(body.handoff)
      if (!response.ok || body.result?.ok !== true) {
        const failure = body.error ?? body.result?.error
        const code = failure?.code ?? `owner-http-${response.status}`
        const detail = typeof failure?.message === 'string' && failure.message !== '' && failure.message !== code
          ? failure.message
          : undefined
        throw new OwnerApiError(code, detail)
      }
      return body.result.value as T
    },
  }
}

function readCookie(header: string, name: string): string {
  for (const part of header.split(';')) {
    const separator = part.indexOf('=')
    if (separator > 0 && part.slice(0, separator).trim() === name) return part.slice(separator + 1).trim()
  }
  return ''
}

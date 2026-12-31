import type { OwnerApi } from './api.js'
import { handleOwnerReauth, ownerReauthReason } from './auth-boundary.js'

/** Client-side generation fencing (A4-F3): a response that lands on a
 * different connection generation than the one its request was issued on is
 * stale-generation data and is discarded. The native WS message path is
 * fenced per frame by the server gateway; this fence covers the Boss Agent Owner RPC
 * channel and every cache it feeds (product store, session restore reads). */
export const OWNER_FENCED_GENERATION = 'owner-fenced-generation'

export interface GenerationReader {
  /** Current connection generation id, or undefined while disconnected. */
  (): number | undefined
}

/** Wrap an OwnerApi so responses crossing a generation change are dropped.
 * Requests issued with no live generation (cold boot before the connection
 * service installs, or mid-recovery) are not fenced: an undefined generation
 * cannot prove staleness, and the connection watcher's own rotation relies on
 * that channel through the raw api. */
export function createFencedOwnerApi(base: OwnerApi, currentGeneration: GenerationReader): OwnerApi {
  return {
    async request<T>(method: string, args: Record<string, unknown> = {}): Promise<T> {
      const issuedGeneration = currentGeneration()
      let value: T
      try {
        value = await base.request<T>(method, args)
      } catch (cause) {
        // 401 身份终止 reason code：统一清缓存/引导重登/重定向，但保留原错误。
        const reason = ownerReauthReason(cause)
        if (reason !== undefined) handleOwnerReauth(reason)
        throw cause
      }
      if (issuedGeneration !== undefined && currentGeneration() !== issuedGeneration) {
        throw new Error(OWNER_FENCED_GENERATION)
      }
      return value
    },
  }
}

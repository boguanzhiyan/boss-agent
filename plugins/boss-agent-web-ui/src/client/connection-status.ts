import type { Context } from '@deepseek-ai/cordis'
import type { OwnerApi } from './api.js'
import { clearOwnerStatus, publishOwnerStatus } from './surface-state.js'

const HANDOFF_CONFIRM_MS = 12_000
const ROTATION_BACKOFF_BASE_MS = 1_000
const ROTATION_BACKOFF_CAP_MS = 8_000
const DENIAL_PATTERN = /(?:native-stream|native-session|runtime-generation|session-ownership|owner-client-handoff|boss-agent-login|authorization|revoked|denied|fenced)[a-z0-9-]*/u
/** Denials that recovery rotation must never retry (fail-closed). Codes from a
 * still-reconciling server (`runtime-generation-fenced`, handoff expiry, empty
 * session) stay retryable — suppressing them would strand the 403 loop. */
const ROTATION_STOP_PATTERN = /(?:boss-agent-login|authorization|revoked|ownership-denied|binding-denied|handoff-replayed)[a-z0-9-]*/u

/** Explicit connection lifecycle the visible banner follows. DEGRADED and
 * RECOVERING both keep the banner up; only a full recovery confirmation
 * clears it. */
export type OwnerConnectionPhase = 'CONNECTED' | 'DISCONNECTED' | 'DEGRADED' | 'RECOVERING'

/** Recovery completion hook: invoked once per completed recovery with the
 * authoritative butler Session id, so the shell wiring can re-bind it. */
export interface OwnerConnectionRecoveryHooks {
  onRecovered?: (butlerSessionId: string) => void
  /** F3: a new connection generation replaced the fenced one. All cached
   * old-generation client state must be re-derived from the server now. */
  onGenerationReplaced?: (generationId: number) => void
}

/** Observable connection phase for targeted tests; production code does not
 * subscribe to it. */
let currentPhase: OwnerConnectionPhase = 'CONNECTED'
export function ownerConnectionPhase(): OwnerConnectionPhase {
  return currentPhase
}

export interface ConnectionGenerationFace {
  readonly generation: {
    getSnapshot(): { readonly id: number } | undefined
    subscribe(listener: () => void): () => void
  }
  /** Harness recovery lifecycle; `connecting` means a reconnect attempt is in flight. */
  readonly state?: {
    getSnapshot(): 'connected' | 'disconnected' | 'connecting' | undefined
    subscribe(listener: () => void): () => void
  }
  /** Official Cordis verb: reset retry progression and force one immediate
   * reconnect attempt (used after a fresh handoff rotation). */
  readonly reconnect?: () => void
}

/** On an explicit Boss Agent denial or native generation loss, drive the connection
 * state machine and the F2 recovery sequence: rotate the server handoff with
 * bounded backoff (each `butler/session` success replaces the opaque HttpOnly
 * cookie), force one immediate native reconnect per rotation instead of
 * replaying the expired handoff, and confirm new generation + fresh handoff
 * before clearing the banner. */
export function watchOwnerConnection(
  ctx: Context,
  api: OwnerApi,
  hooks: OwnerConnectionRecoveryHooks = {},
): () => void {
  const connection = (ctx as Context & { connection?: ConnectionGenerationFace }).connection
  const reasons: string[] = []
  let phase: OwnerConnectionPhase = 'CONNECTED'
  let handoffTimer: ReturnType<typeof setTimeout> | undefined
  let rotationTimer: ReturnType<typeof setTimeout> | undefined
  let rotationAttempt = 0
  let confirming: Promise<string | undefined> | undefined
  let disposed = false
  let recoveredButlerSessionId: string | undefined

  const setPhase = (next: OwnerConnectionPhase): void => { phase = next; currentPhase = next }

  const denialCode = (cause: unknown): string => {
    if (typeof cause === 'string') return DENIAL_PATTERN.exec(cause)?.[0] ?? ''
    let nested: unknown = cause
    for (let depth = 0; nested instanceof Error && depth < 5; depth++) {
      const match = DENIAL_PATTERN.exec(nested.message)
      if (match !== null) return match[0]
      nested = nested.cause
    }
    return ''
  }
  const status = (text: string): void => publishOwnerStatus(
    'connection', `网络连接暂时不稳定${text ? `（${text}）` : ''}。别担心，我们正在自动恢复，通常几秒到一分钟内就好；恢复前请先不要发送新的业务消息，已发的内容不会丢失。`,
  )
  const remember = (code: string): void => {
    reasons.push(code)
    if (reasons.length > 5) reasons.shift()
  }

  /** A `butler/session` call is the F2 handoff rotation: success returns the
   * authoritative butler Session id and the response body carries a fresh
   * in-memory nonce. Returns the session id on success, undefined otherwise.
   * Single-flight: never two rotations in flight. */
  const rotateHandoff = (): Promise<string | undefined> => {
    if (disposed) return Promise.resolve(undefined)
    if (confirming !== undefined) return confirming
    confirming = api.request<{ sessionId?: string }>('butler/session').then(value => {
      confirming = undefined
      if (typeof value?.sessionId !== 'string' || value.sessionId.length === 0) {
        remember('owner-default-butler-session-unavailable')
        return undefined
      }
      return value.sessionId
    }).catch((cause: unknown) => {
      confirming = undefined
      const code = denialCode(cause)
      remember(code || '服务端 Session 状态刷新失败')
      return undefined
    })
    return confirming
  }

  const stopRotation = (): void => {
    if (rotationTimer !== undefined) {
      clearTimeout(rotationTimer)
      rotationTimer = undefined
    }
    rotationAttempt = 0
  }

  /** F2 rotation loop: while the connection is not restored, re-issue
   * `butler/session` with exponential backoff so the next native WS attempt
   * carries a fresh handoff instead of replaying the expired one. Explicit
   * fail-closed denials stop the loop — only a generation re-establishment
   * re-evaluates. */
  const scheduleRotation = (): void => {
    if (disposed || rotationTimer !== undefined || confirming !== undefined) return
    if (phase === 'CONNECTED') return
    rotationAttempt++
    // The first attempt fires immediately (a loss should rotate the handoff
    // at once); retries back off exponentially up to the cap.
    const delay = rotationAttempt === 1
      ? 0
      : Math.min(ROTATION_BACKOFF_BASE_MS * 2 ** (rotationAttempt - 2), ROTATION_BACKOFF_CAP_MS)
    rotationTimer = setTimeout(() => {
      rotationTimer = undefined
      void rotateHandoff().then(sessionId => {
        if (disposed) return
        // A hard denial while this rotation was in flight is fail-closed:
        // discard its outcome and end the loop.
        if (phase === 'DEGRADED') {
          rotationAttempt = 0
          return
        }
        if (sessionId === undefined) {
          // Fail-closed stop: a hard authorization denial ends rotation.
          if (reasons.some(code => ROTATION_STOP_PATTERN.test(code))) {
            rotationAttempt = 0
            return
          }
          scheduleRotation()
          return
        }
        // Fresh handoff issued: force one immediate native reconnect so the
        // next WS upgrade consumes it rather than waiting out the backoff or
        // replaying the expired handoff (the observed 403 loop).
        rotationAttempt = 0
        recoveredButlerSessionId = sessionId
        connection?.reconnect?.()
        if (phase !== 'CONNECTED') {
          setPhase('RECOVERING')
          if (handoffTimer === undefined) {
            handoffTimer = setTimeout(() => {
              handoffTimer = undefined
              void evaluateRecovery()
            }, HANDOFF_CONFIRM_MS)
          }
        }
      })
    }, delay)
  }

  /** Only new generation (WS handshake done) + valid handoff together clear
   * the banner. One missing fact keeps RECOVERING (an explicit denial stays
   * DEGRADED) and schedules the other confirmation. */
  const evaluateRecovery = (): void => {
    if (disposed || phase === 'CONNECTED' || phase === 'DEGRADED') return
    const generation = connection?.generation.getSnapshot()?.id
    if (generation === undefined) {
      setPhase('RECOVERING')
      // A rotated handoff expires after 20s (HANDOFF_TTL_MS). If the native
      // WS still cannot re-establish by confirmation time — e.g. the harness
      // outage outlived the rotated handoff — every upgrade is denied with
      // owner-client-handoff-required and no new generation can ever arrive.
      // Refresh the handoff through a bounded re-rotation (a fresh
      // butler/session, never a replay of the stale one) so the next upgrade
      // can consume it; explicit denials stop the loop as usual.
      if (recoveredButlerSessionId !== undefined) {
        recoveredButlerSessionId = undefined
        scheduleRotation()
      }
      if (handoffTimer === undefined) {
        handoffTimer = setTimeout(() => {
          handoffTimer = undefined
          void evaluateRecovery()
        }, HANDOFF_CONFIRM_MS)
      }
      return
    }
    if (recoveredButlerSessionId === undefined) {
      setPhase('RECOVERING')
      if (handoffTimer === undefined) {
        handoffTimer = setTimeout(() => {
          handoffTimer = undefined
          void evaluateRecovery()
        }, HANDOFF_CONFIRM_MS)
      }
      return
    }
    // Both recovery facts confirmed on the same runtime generation.
    setPhase('CONNECTED')
    stopRotation()
    reasons.length = 0
    const butlerSessionId = recoveredButlerSessionId
    recoveredButlerSessionId = undefined
    clearOwnerStatus('connection')
    hooks.onRecovered?.(butlerSessionId)
  }

  const enterDisconnected = (reason: string): void => {
    // Phase flips BEFORE scheduleRotation: the loop only arms while the
    // connection is not CONNECTED.
    if (phase === 'CONNECTED' || phase === 'DISCONNECTED') setPhase('DISCONNECTED')
    else setPhase('RECOVERING')
    status(reason)
    recoveredButlerSessionId = undefined
    stopRotation()
    scheduleRotation()
  }

  /** Explicit authorization denial is fail-closed: publish the banner,
   * record the reason, and stop the rotation loop — only a real generation
   * re-establishment re-evaluates recovery. */
  const recordDenial = (cause: unknown): void => {
    const code = denialCode(cause)
    if (code === '') return
    remember(code)
    stopRotation()
    setPhase('DEGRADED')
    status(code)
  }
  const onWindowError = (event: ErrorEvent): void => { recordDenial(event.error ?? event.message) }
  const onUnhandledRejection = (event: PromiseRejectionEvent): void => { recordDenial(event.reason) }
  window.addEventListener('error', onWindowError)
  window.addEventListener('unhandledrejection', onUnhandledRejection)

  // A physical WS loss clears the official connection generation and stays
  // cleared while reconnect attempts fail; the harness `state` observable
  // distinguishes in-flight reconnect attempts (`connecting`) from idle loss.
  const onStateChange = (): void => {
    if (disposed || phase === 'CONNECTED') return
    const state = connection?.state?.getSnapshot()
    if (state === 'connecting') setPhase('RECOVERING')
    else if (state === 'disconnected' && phase !== 'DEGRADED') setPhase('RECOVERING')
  }
  const offState = connection?.state?.subscribe(onStateChange) ?? (() => {})

  // Generation loss never reads as recovery: a loss with no reason on record
  // still degrades the banner until a new generation + handoff both confirm.
  const offGeneration = connection?.generation.subscribe(() => {
    const generation = connection.generation.getSnapshot()?.id
    if (generation !== undefined) {
      // F3: any new generation invalidates old-generation client state, on
      // recovery re-establishment and on the very first establishment alike.
      hooks.onGenerationReplaced?.(generation)
      // A new WS handshake landed. The server validated and rotated the
      // handoff at upgrade time, but a handshake alone cannot clear the
      // degraded state: fetch the authoritative butler Session id once and
      // re-evaluate both recovery facts.
      if (phase !== 'CONNECTED') {
        setPhase('RECOVERING')
        status('已重新连上服务，正在做最后的安全确认')
        stopRotation()
        void rotateHandoff().then(sessionId => {
          if (disposed || phase === 'CONNECTED' || phase === 'DEGRADED') return
          if (sessionId !== undefined) recoveredButlerSessionId = sessionId
          else scheduleRotation()
          evaluateRecovery()
        })
      }
      return
    }
    // A generation loss never downgrades an explicit denial (fail-closed
    // banner stays), never reads as recovery, and only starts a recovery
    // evaluation when it interrupts a previously connected generation.
    if (phase === 'CONNECTED') {
      enterDisconnected(reasons.at(-1) ?? '与服务的连接刚断开，正在为您自动重连')
    }
  }) ?? (() => {})

  return () => {
    disposed = true
    window.removeEventListener('error', onWindowError)
    window.removeEventListener('unhandledrejection', onUnhandledRejection)
    offGeneration()
    offState()
    stopRotation()
    if (handoffTimer !== undefined) clearTimeout(handoffTimer)
  }
}

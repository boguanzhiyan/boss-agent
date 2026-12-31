/** One-shot "put the caret in the composer" request, published by the session
 * open verbs (rail row click, blank-conversation start) and consumed by the
 * Owner conversation panel once the Session finishes loading. A module flag —
 * not React state — because the request crosses a remount: the panel that
 * consumes it is not the one whose click raised it. */
let pending = false

export function requestComposerFocus(): void {
  pending = true
}

/** Take the pending request; exactly one consumer wins. */
export function consumeComposerFocus(): boolean {
  const value = pending
  pending = false
  return value
}

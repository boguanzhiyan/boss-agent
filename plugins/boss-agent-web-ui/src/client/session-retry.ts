/** One-shot "re-open this failed Session" request, published by the retry
 * button in the Boss Agent conversation flow (the factory `views` local slot, which
 * receives no Owner inject face) and consumed by the Owner conversation panel
 * (which holds the injected reopen verb). A module channel, not React state —
 * publisher and consumer are different Slot subtrees. */
let pendingSessionId: string | undefined

export function requestSessionRetry(sessionId: string): void {
  pendingSessionId = sessionId
}

/** Take the pending retry target, if any. Exactly one consumer wins. */
export function consumeSessionRetry(): string | undefined {
  const value = pendingSessionId
  pendingSessionId = undefined
  return value
}

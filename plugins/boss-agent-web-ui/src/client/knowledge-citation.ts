/** W5.4 cross-panel citation locator channel. The conversation's citation
 * cards publish a locator; the shell wiring performs selectPanel('owner-knowledge')
 * and the knowledge page consumes the locator to open the document detail
 * drawer with the target chunk highlighted. Module-level store (butlerChat
 * seed precedent): it must survive the panel remount that selectPanel causes.
 * Non-secret UI selection only — no session identity, no authorization data.
 * React-facing subscribe helpers live in OwnerKnowledgePanels (this module
 * stays framework-free so the shell wiring can import it from the host side). */

export interface KnowledgeCitationLocator {
  /** citationRef contract: `<documentId>#v<version>:<chunkId>` (v0.2 §六). */
  readonly citationRef: string
  /** Monotonic publish counter so repeated clicks on the same ref re-notify. */
  readonly publishedAt: number
}

let locatorSnapshot: KnowledgeCitationLocator | null = null
const locatorListeners = new Set<() => void>()

/** Framework-free observable source (HostObservable shape minus the type
 * import): the conversation panel publishes, the knowledge page subscribes
 * through React useState in its own file. */
export const knowledgeCitationLocator = {
  getSnapshot: (): KnowledgeCitationLocator | null => locatorSnapshot,
  subscribe(listener: () => void): () => void {
    locatorListeners.add(listener)
    return () => { locatorListeners.delete(listener) }
  },
}

/** Parse one citationRef; null keeps the click inert (never navigates on a
 * malformed ref). */
export function parseCitationRef(citationRef: string): { documentId: string; version: number; chunkId: string } | null {
  const match = /^([^#]+)#v(\d+):(.+)$/.exec(citationRef)
  if (match === null) return null
  const documentId = match[1]!
  const version = Number(match[2])
  const chunkId = match[3]!
  return documentId === '' || chunkId === '' || !Number.isFinite(version) ? null : { documentId, version, chunkId }
}

/** Conversation side: publish one clicked citation (idempotent compare keeps
 * repeated identical clicks silent — the consumer keys its effect on the
 * snapshot object identity, so a genuine republish replaces the object). */
export function publishKnowledgeCitation(citationRef: string): void {
  locatorSnapshot = { citationRef, publishedAt: Date.now() }
  for (const listener of [...locatorListeners]) listener()
}

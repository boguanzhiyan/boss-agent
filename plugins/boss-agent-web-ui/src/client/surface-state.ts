import type { HostObservable } from '@deepseek-ai/dsh-client-ui-slots'
import type { OwnerSurfaceState } from './product-types.js'

const listeners = new Set<() => void>()
let snapshot: OwnerSurfaceState = { role: 'butler', status: '' }
const statuses: Record<OwnerStatusChannel, string> = { boot: '', connection: '', module: '', archive: '' }

/** Independent visible-failure channels: one recovery must not clear another. */
export type OwnerStatusChannel = 'boot' | 'connection' | 'module' | 'archive'

/** Root-scoped navigation mirror. `selectPanel` writes it before the native
 * layout action, so the sidebar highlight follows the click even when the
 * layout slot's selector does not propagate. No Session identity or auth data. */
const navigationListeners = new Set<() => void>()
let navigationSnapshot: { readonly activePanelId: string | null } = { activePanelId: null }

export const ownerNavigation: HostObservable<{ readonly activePanelId: string | null }> = {
  getSnapshot: () => navigationSnapshot,
  subscribe(listener) {
    navigationListeners.add(listener)
    return () => { navigationListeners.delete(listener) }
  },
}

export function publishOwnerNavigation(panelId: string | null): void {
  if (navigationSnapshot.activePanelId === panelId) return
  navigationSnapshot = { activePanelId: panelId }
  for (const listener of [...navigationListeners]) listener()
}

/** One root-scoped, non-secret presentation snapshot. The renderer binds it
 * into `useOwnerSurface`; it never carries Session identity or authorization. */
export const ownerSurface: HostObservable<OwnerSurfaceState> = {
  getSnapshot: () => snapshot,
  subscribe(listener) {
    listeners.add(listener)
    return () => { listeners.delete(listener) }
  },
}

export function publishOwnerSurface(next: OwnerSurfaceState): void {
  if (next.role === snapshot.role && next.employeeName === snapshot.employeeName
    && next.employeeDescription === snapshot.employeeDescription
    && next.status === snapshot.status) return
  snapshot = next
  for (const listener of [...listeners]) listener()
}

/** Set one visible failure channel without changing the non-secret product role. */
export function publishOwnerStatus(channel: OwnerStatusChannel, text: string): void {
  statuses[channel] = text
  const status = Object.values(statuses).filter(Boolean).join('；')
  publishOwnerSurface({ ...snapshot, status })
}

/** Clear only the failure channel that recovery actually confirmed. */
export function clearOwnerStatus(channel: OwnerStatusChannel): void {
  publishOwnerStatus(channel, '')
}

/** Preserve the current failure status while changing the non-secret product
 * role; a navigation must never mask a degraded connection. */
export function setOwnerSurfaceState(
  role: OwnerSurfaceState['role'],
  employeeName?: string,
  employeeDescription?: string,
): void {
  document.documentElement.setAttribute('data-boss-agent-owner-surface',
    role === 'butler' ? 'butler' : 'employee')
  publishOwnerSurface({
    role,
    ...(employeeName === undefined ? {} : { employeeName }),
    ...(employeeDescription === undefined ? {} : { employeeDescription }),
    status: snapshot.status,
  })
}

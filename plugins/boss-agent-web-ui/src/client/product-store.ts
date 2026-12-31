import { loadOwnerProductData, type OwnerProductData } from './product-types.js'
import { ownerErrorText, type OwnerApi } from './api.js'

/**
 * Harness renders each slot (sidebar.footer.action, main, shell.overlay) in a
 * separate React subtree, so a React context would not cross them. The product
 * UI therefore shares one module-level store, seeded lazily from the Owner API
 * and updated by every real owner operation.
 */
interface OwnerProductStore {
  data: OwnerProductData | null
  busy: boolean
  status: string
  error: string
  listeners: Set<() => void>
}

const store: OwnerProductStore = {
  data: null,
  busy: false,
  status: '',
  error: '',
  listeners: new Set(),
}

let api: OwnerApi | null = null

/**
 * Principal-boundary reset (TEST-OMU-029): drop every cached product fact and
 * observable status before a new login reads data. Listeners stay registered —
 * a Slot subtree remount resubscribes, and clearing data while mounted makes
 * the panels render their empty state instead of the previous user's data.
 *
 * Secrets (cookies, credentials, handoff nonces) never enter this store: this
 * resets only cached business data and its presentation status/error/busy.
 */
export function resetOwnerProduct(): void {
  store.data = null
  store.busy = false
  store.status = ''
  store.error = ''
  emit()
}

export function ownerProductInit(ownerApi: OwnerApi): Promise<void> {
  resetOwnerProduct()
  api = ownerApi
  return reload()
}

export function subscribeOwnerProduct(listener: () => void): () => void {
  store.listeners.add(listener)
  return () => { store.listeners.delete(listener) }
}

function emit(): void {
  for (const listener of store.listeners) listener()
}

export function getOwnerProduct() {
  return {
    data: store.data,
    busy: store.busy,
    status: store.status,
    error: store.error,
  }
}

export async function reload(): Promise<void> {
  if (!api) return
  try {
    store.data = await loadOwnerProductData(api)
    store.error = ''
  } catch (cause) {
    store.error = cause instanceof Error ? cause.message : 'owner-request-failed'
    emit()
    throw new Error(store.error)
  }
  emit()
}

/** Surface a boot/connection failure through the already-visible product
 * panels instead of swallowing it in an empty catch. */
export function setOwnerError(message: string): void {
  store.error = message
  emit()
}

/** Run an owner operation through the real API, then reread real state. */
export async function runOwnerOperation(operation: () => Promise<void>): Promise<void> {
  if (!api) throw new Error('owner-api-not-initialized')
  store.busy = true
  store.status = ''
  store.error = ''
  emit()
  try {
    await operation()
    await reload()
  } catch (cause) {
    // OwnerApiError.message 只有错误码；优先展示网关返回的可操作中文原因。
    store.error = ownerErrorText(cause)
  } finally {
    store.busy = false
    emit()
  }
}

export function setOwnerStatus(value: string): void {
  store.status = value
  emit()
}

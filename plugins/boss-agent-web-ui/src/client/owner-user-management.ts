/**
 * TASK-OMU-06 · 用户管理 UI 的可测状态机与 RPC 门面。
 *
 * 设计基线：03-design §3/§4/§5.1/§9。
 * - admin 可见：入口由 `principal/list` 的矩阵保护结果决定；
 *   member 直达时服务端矩阵仍以 403 owner-current-principal-required 兜底。
 * - 临时密码：create/reset-password 返回的 initialPassword 只进内存中的
 *   一次性结果状态，弹窗关闭即清空；不写任何浏览器持久化存储，不在列表重读。
 * - 三态：loading（骨架）→ ready（列表/空态）→ error（可重试）。
 * - 在途锁：同一时刻只允许一个管理动作（含列表重载），重复点击返回 NOOP。
 */
import type { OwnerApi, OwnerApiError } from './api.js'
import { ownerErrorText } from './api.js'

export type OwnerRole = 'admin' | 'member'

export interface PrincipalView {
  readonly userId: string
  readonly displayName: string
  readonly role: OwnerRole
  readonly disabled: boolean
  /** 由 locked_until 派生；服务端不回传时间戳（03-design §2.2）。 */
  readonly lockedUntil: boolean
}

export type PrincipalLoadState = 'loading' | 'ready' | 'error'
export type UserManagementAction =
  | 'create' | 'disable' | 'enable' | 'unlock' | 'reset-password' | 'change-role'

export interface UserManagementState {
  readonly phase: PrincipalLoadState
  readonly principals: readonly PrincipalView[]
  readonly error: string
  readonly busyAction: string | null
  readonly notice: string
  /** 一次性临时密码；只在结果弹窗存活，关闭后由 closePasswordDialog 清空。 */
  readonly passwordDialog: {
    readonly userId: string
    readonly kind: 'create' | 'reset-password'
    readonly initialPassword: string
  } | null
}

export interface ActionResult {
  readonly ok: boolean
  readonly code?: string
}

export const USER_MANAGEMENT_ADMIN_DENY_CODES: ReadonlySet<string> = new Set([
  'owner-current-principal-required',
  'owner-rpc-not-allowed',
])

export function isAdminDenied(code: string | undefined): boolean {
  return code !== undefined && USER_MANAGEMENT_ADMIN_DENY_CODES.has(code)
}

export function userManagementErrorText(error: unknown): string {
  const code = error instanceof Error ? (error as OwnerApiError).code : undefined
  if (isAdminDenied(code)) return '当前账号没有用户管理权限，如需管理请让管理员调整角色。'
  if (code === 'last-admin-protected') return '不能停用或降级最后一个管理员。'
  if (code === 'principal-self-action-denied') return '不能对自己执行该操作。'
  if (code === 'principal-already-exists') return '该用户 ID 已存在，请换一个。'
  if (code === 'user-invalid') return '用户 ID 只能包含字母、数字、点、下划线和短横线。'
  if (code === 'role-invalid') return '角色只能选择管理员或成员。'
  return ownerErrorText(error, '操作没有成功，请稍后重试。')
}

export function initialUserManagementState(): UserManagementState {
  return {
    phase: 'loading',
    principals: [],
    error: '',
    busyAction: null,
    notice: '',
    passwordDialog: null,
  }
}

export interface UserManagementBootstrap {
  readonly profile: { readonly role?: string; readonly userId?: string }
  readonly principals: readonly PrincipalView[]
  /** 单一可见性事实源：profile/me 的显式 role 快照，缺省时按 principal/list 成功推导。 */
  readonly canManageUsers: boolean
}

export function canManageUsersFromProfile(profile: { readonly role?: string } | null): boolean {
  return profile !== null && (profile.role === undefined || profile.role === 'admin')
}

/** profile/me 当前不带 role；principal/list 是服务端矩阵保护的权威探针。
 * member 直达时这里收到 403 owner-current-principal-required，页面保持隐藏。 */
export async function loadUserManagement(api: OwnerApi): Promise<UserManagementBootstrap> {
  const [profile, principals] = await Promise.all([
    api.request<{ role?: string; readonly userId?: string }>('profile/me'),
    api.request<PrincipalView[]>('principal/list'),
  ])
  if (!canManageUsersFromProfile(profile)) throw new Error('owner-current-principal-required')
  return {
    profile,
    principals: Array.isArray(principals) ? principals : [],
    canManageUsers: true,
  }
}

export async function probeUserManagement(api: OwnerApi): Promise<boolean> {
  try {
    await api.request('principal/list')
    return true
  } catch (error) {
    const code = (error as OwnerApiError).code
    if (isAdminDenied(code)) return false
    throw error
  }
}

/** 跨 Slot 共享的 admin 能力快照。boot 与每次连接代次变化都重新探测：
 * member 的确定性 403 保持隐藏，启动期早到的 403/网络失败不会永久锁死入口。 */
const capabilityListeners = new Set<(allowed: boolean) => void>()
let canManageUsers = false

export function getCanManageUsers(): boolean {
  return canManageUsers
}

export function subscribeCanManageUsers(listener: (allowed: boolean) => void): () => void {
  capabilityListeners.add(listener)
  return () => { capabilityListeners.delete(listener) }
}

export async function refreshCanManageUsers(api: OwnerApi): Promise<boolean> {
  const allowed = await probeUserManagement(api)
  if (canManageUsers !== allowed) {
    canManageUsers = allowed
    for (const listener of [...capabilityListeners]) listener(allowed)
  }
  return allowed
}

/** 启动期网络失败不写 false：保持未决，交给下一次代次/重试刷新。 */
export async function refreshCanManageUsersSafely(api: OwnerApi): Promise<void> {
  try {
    await refreshCanManageUsers(api)
  } catch {
    // fail-closed: 等待下一次刷新
  }
}

export interface UserManagementDeps {
  readonly api: OwnerApi
}

/** 纯 reducer：组件只负责把 action 送到这里并重绘，便于组件测试逐状态断言。 */
export class UserManagementController {
  private state: UserManagementState = initialUserManagementState()
  private readonly listeners = new Set<(state: UserManagementState) => void>()

  constructor(private readonly deps: UserManagementDeps) {}

  getSnapshot = (): UserManagementState => this.state

  subscribe = (listener: (state: UserManagementState) => void): (() => void) => {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  private publish(next: UserManagementState): void {
    this.state = next
    for (const listener of [...this.listeners]) listener(next)
  }

  reset(): void {
    this.publish(initialUserManagementState())
  }

  /** 三态入口：每次重试都从 loading 开始，成功后 ready，失败落 error。 */
  async reload(): Promise<ActionResult> {
    if (this.state.busyAction !== null) return { ok: false, code: 'NOOP' }
    this.publish({ ...this.state, phase: 'loading', error: '', busyAction: 'reload' })
    try {
      const { principals } = await loadUserManagement(this.deps.api)
      this.publish({ ...this.state, phase: 'ready', principals, error: '', busyAction: null })
      return { ok: true }
    } catch (error) {
      this.publish({
        ...this.state, phase: 'error', error: userManagementErrorText(error), busyAction: null,
      })
      return { ok: false, code: (error as OwnerApiError).code }
    }
  }

  /**
   * 管理动作：在途锁只放第一个；写成功后重新拉列表（让服务端状态成为事实源）。
   * create/reset-password 的 initialPassword 仅存进一次性弹窗状态。
   */
  async act(
    action: UserManagementAction,
    input: { readonly userId: string; readonly displayName?: string; readonly role?: OwnerRole },
  ): Promise<ActionResult> {
    if (this.state.busyAction !== null) return { ok: false, code: 'NOOP' }
    const lock = `${action}:${input.userId}`
    this.publish({ ...this.state, busyAction: lock, error: '', notice: '' })
    try {
      const result = await this.request(action, input)
      const password = (result as { initialPassword?: unknown } | undefined)?.initialPassword
      const passwordDialog = typeof password === 'string' && password.length > 0
        ? {
            userId: input.userId,
            kind: action === 'reset-password' ? 'reset-password' as const : 'create' as const,
            initialPassword: password,
          }
        : null
      const { principals } = await loadUserManagement(this.deps.api)
      const verb = ACTION_VERB[action]
      this.publish({
        phase: 'ready', principals, error: '', busyAction: null,
        notice: passwordDialog === null
          ? `${input.userId} ${verb}完成。`
          : `${input.userId} ${verb}完成；临时密码只会显示这一次。`,
        passwordDialog,
      })
      return { ok: true }
    } catch (error) {
      this.publish({
        ...this.state, error: userManagementErrorText(error), busyAction: null,
        notice: '', passwordDialog: null,
      })
      return { ok: false, code: (error as OwnerApiError).code }
    }
  }

  private request(action: UserManagementAction, input: {
    readonly userId: string
    readonly displayName?: string
    readonly role?: OwnerRole
  }): Promise<unknown> {
    const api = this.deps.api
    switch (action) {
      case 'create':
        return api.request('principal/create', {
          userId: input.userId,
          ...(input.displayName === undefined ? {} : { displayName: input.displayName }),
          role: input.role,
        })
      case 'disable':
        return api.request('principal/disable', { userId: input.userId })
      case 'enable':
        return api.request('principal/enable', { userId: input.userId })
      case 'unlock':
        return api.request('principal/unlock', { userId: input.userId })
      case 'reset-password':
        return api.request('principal/reset-password', { userId: input.userId })
      case 'change-role':
        return api.request('principal/change-role', { userId: input.userId, role: input.role })
    }
  }

  closePasswordDialog(): void {
    if (this.state.passwordDialog === null) return
    this.publish({ ...this.state, passwordDialog: null })
  }
}

const ACTION_VERB: Record<UserManagementAction, string> = {
  create: '创建',
  disable: '停用',
  enable: '启用',
  unlock: '解锁',
  'reset-password': '重置密码',
  'change-role': '角色变更',
}

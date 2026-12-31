/**
 * TASK-OMU-06 · TEST-OMU-019~021 用户管理 UI 组件/集成测试。
 *
 * 无 jsdom/testing-library 依赖：组件行为通过源码/构建产物契约 + 可独立运行的
 * UserManagementController 状态机与 RPC 门面双向验证；三态/在途锁/秘密生命周期
 * 均由控制器逐状态断言，组件仅是把这些状态映射为 DOM。
 */
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import type { OwnerApi } from '../../plugins/boss-agent-web-ui/src/client/api.js'
import { OwnerApiError } from '../../plugins/boss-agent-web-ui/src/client/api.js'
import {
  canManageUsersFromProfile,
  initialUserManagementState,
  isAdminDenied,
  loadUserManagement,
  probeUserManagement,
  getCanManageUsers,
  refreshCanManageUsers,
  refreshCanManageUsersSafely,
  subscribeCanManageUsers,
  UserManagementController,
  userManagementErrorText,
  type OwnerRole,
  type PrincipalView,
} from '../../plugins/boss-agent-web-ui/src/client/owner-user-management.js'

const pluginRoot = new URL('../../plugins/boss-agent-web-ui/', import.meta.url)

const USER_A: PrincipalView = {
  userId: 'user-a', displayName: '甲', role: 'member', disabled: false, lockedUntil: false,
}
const USER_B: PrincipalView = {
  userId: 'user-b', displayName: '乙', role: 'admin', disabled: true, lockedUntil: true,
}

interface Call { method: string; args?: Record<string, unknown> }

function recordingApi(options: {
  principals?: PrincipalView[]
  listError?: Error
  responses?: Record<string, unknown>
  rejections?: Record<string, Error>
} = {}): { api: OwnerApi; calls: Call[] } {
  const calls: Call[] = []
  const api: OwnerApi = {
    async request<T>(method: string, args?: Record<string, unknown>): Promise<T> {
      calls.push({ method, args })
      if (method === 'profile/me') return { tenantId: 't1', userId: 'admin', displayName: '管理员' } as T
      if (method === 'principal/list') {
        if (options.listError) throw options.listError
        return (options.principals ?? [USER_A, USER_B]) as T
      }
      if (options.rejections?.[method]) throw options.rejections[method]
      if (Object.prototype.hasOwnProperty.call(options.responses ?? {}, method)) {
        return options.responses?.[method] as T
      }
      return { ok: true } as T
    },
  }
  return { api, calls }
}

describe('TASK-OMU-06 · TEST-OMU-019 用户管理弹窗装配与 admin 菜单可见性', () => {
  it('admin 用户管理弹窗存在：账户菜单入口、独立弹窗、RPC 方法齐全', () => {
    const source = readFileSync(new URL('src/client/index.ts', pluginRoot), 'utf8')
    const sidebar = readFileSync(new URL('src/client/OwnerSidebar.tsx', pluginRoot), 'utf8')
    const accountMenu = readFileSync(new URL('src/client/OwnerAccountMenu.tsx', pluginRoot), 'utf8')
    const panel = readFileSync(new URL('src/client/OwnerUsersPanel.tsx', pluginRoot), 'utf8')
    expect(accountMenu).toContain('OwnerUsersDialog')
    expect(accountMenu).toContain('用户管理')
    expect(accountMenu.indexOf('用户管理')).toBeLessThan(accountMenu.indexOf('{gearIcon}设置'))
    expect(source).not.toContain("registerSlot('main:owner-users'")
    expect(sidebar).not.toContain("{ key: 'owner-users', label: '用户管理' }")
    expect(panel).toContain('export function OwnerUsersDialog')
    for (const method of [
      'principal/list', 'principal/create', 'principal/disable', 'principal/enable',
      'principal/unlock', 'principal/reset-password', 'principal/change-role',
    ]) {
      expect(panel + readFileSync(new URL('src/client/owner-user-management.ts', pluginRoot), 'utf8'))
        .toContain(method)
    }
  })

  it('admin 菜单可见性与 member 403 兜底：探针只认矩阵拒绝码，其他故障 fail-closed', async () => {
    expect(canManageUsersFromProfile({ role: 'admin' })).toBe(true)
    expect(canManageUsersFromProfile({})).toBe(true) // 服务端身份卡当前不回 role
    expect(canManageUsersFromProfile(null)).toBe(false)

    const denied = new OwnerApiError('owner-current-principal-required')
    const admin = recordingApi()
    const member = recordingApi({ listError: denied })
    expect(await probeUserManagement(admin.api)).toBe(true)
    expect(await probeUserManagement(member.api)).toBe(false)
    expect(isAdminDenied(denied.code)).toBe(true)
    expect(isAdminDenied('owner-rpc-not-allowed')).toBe(true)
    expect(isAdminDenied('network-500')).toBe(false)

    const net = recordingApi({ listError: new OwnerApiError('network-500') })
    await expect(probeUserManagement(net.api)).rejects.toMatchObject({ code: 'network-500' })
    await expect(loadUserManagement(member.api)).rejects.toThrow('owner-current-principal-required')

    // 账户菜单单一入口：member 不渲染菜单项；网络失败只保留未决快照。
    const accountMenu = readFileSync(new URL('src/client/OwnerAccountMenu.tsx', pluginRoot), 'utf8')
    expect(accountMenu).toContain('canManageUsers &&')
    expect(accountMenu).toContain('subscribeCanManageUsers(setCanManageUsers)')
    const sidebar = readFileSync(new URL('src/client/OwnerSidebar.tsx', pluginRoot), 'utf8')
    expect(sidebar).not.toContain('owner-users')
  })

  it('用户管理不进入左侧导航与主 Slot：只在账户菜单打开独立弹窗', () => {
    const source = readFileSync(new URL('src/client/index.ts', pluginRoot), 'utf8')
    const sidebar = readFileSync(new URL('src/client/OwnerSidebar.tsx', pluginRoot), 'utf8')
    const accountMenu = readFileSync(new URL('src/client/OwnerAccountMenu.tsx', pluginRoot), 'utf8')
    expect(sidebar).not.toContain('owner-users')
    expect(sidebar).toMatch(/else selectPanel\(key\)/)
    expect(source).not.toContain("registerSlot('main:owner-users'")
    expect(accountMenu).toContain('setUsersOpen(true)')
    expect(accountMenu).toContain('setUsersOpen(false)')
  })

  it('能力快照可重试：启动期失败不会永久隐藏 admin 入口，member 403 仍保持隐藏', async () => {
    let allow = false
    let rejectOnce = true
    const api: OwnerApi = {
      async request<T>(method: string): Promise<T> {
        if (method !== 'principal/list') throw new Error(`unexpected-rpc-${method}`)
        if (rejectOnce) {
          rejectOnce = false
          throw new OwnerApiError('network-500')
        }
        if (!allow) throw new OwnerApiError('owner-current-principal-required')
        return [] as T
      },
    }
    const observed: boolean[] = []
    const unsubscribe = subscribeCanManageUsers(value => observed.push(value))
    await refreshCanManageUsersSafely(api) // 网络失败：不改写快照，等待下一次刷新
    expect(getCanManageUsers()).toBe(false)
    expect(observed).toEqual([])

    await refreshCanManageUsers(api) // member 权威 403
    expect(getCanManageUsers()).toBe(false)

    allow = true
    await refreshCanManageUsers(api) // 重登/连接恢复后同租户 admin
    expect(getCanManageUsers()).toBe(true)
    expect(observed).toEqual([true])
    unsubscribe()
  })

  it('member 403 文案可操作，不泄露后端细节', () => {
    expect(userManagementErrorText(new OwnerApiError('owner-current-principal-required')))
      .toContain('没有用户管理权限')
    expect(userManagementErrorText(new OwnerApiError('last-admin-protected')))
      .toContain('最后一个管理员')
    expect(userManagementErrorText(new OwnerApiError('principal-self-action-denied')))
      .toContain('不能对自己')
  })
})

describe('TASK-OMU-06 · TEST-OMU-020 三态、在途锁与操作覆盖', () => {
  it('加载三态：loading → ready（含空态），失败 error 可重试', async () => {
    const empty = recordingApi({ principals: [] })
    const controller = new UserManagementController({ api: empty.api })
    expect(controller.getSnapshot().phase).toBe('loading')
    expect(initialUserManagementState().passwordDialog).toBe(null)

    expect(await controller.reload()).toMatchObject({ ok: true })
    expect(controller.getSnapshot()).toMatchObject({ phase: 'ready', principals: [], error: '' })

    const failing = recordingApi({ listError: new OwnerApiError('network-500') })
    const failed = new UserManagementController({ api: failing.api })
    expect(await failed.reload()).toMatchObject({ ok: false, code: 'network-500' })
    expect(failed.getSnapshot().phase).toBe('error')
    expect(failed.getSnapshot().error).not.toBe('')
  })

  it('在途锁：两个并发动作只有第一个发出 RPC，第二个 NOOP', async () => {
    let release!: () => void
    const pending = new Promise<void>(resolve => { release = resolve })
    const { api, calls } = recordingApi()
    const wrapped: OwnerApi = {
      async request<T>(method: string, args?: Record<string, unknown>): Promise<T> {
        const result = await api.request<T>(method, args)
        if (method === 'principal/disable') await pending
        return result
      },
    }
    const controller = new UserManagementController({ api: wrapped })
    await controller.reload()
    const first = controller.act('disable', { userId: 'user-a' })
    const second = controller.act('enable', { userId: 'user-a' })
    expect(await second).toMatchObject({ ok: false, code: 'NOOP' })
    expect(calls.filter(call => call.method === 'principal/disable')).toHaveLength(1)
    expect(calls.some(call => call.method === 'principal/enable')).toBe(false)
    expect(controller.getSnapshot().busyAction).toBe('disable:user-a')
    release()
    expect(await first).toMatchObject({ ok: true })
    expect(controller.getSnapshot().busyAction).toBe(null)
  })

  it('五种状态/角色操作都映射到服务端 RPC 白名单入参', async () => {
    const { api, calls } = recordingApi()
    const controller = new UserManagementController({ api })
    await controller.reload()
    const role: OwnerRole = 'admin'

    await controller.act('create', { userId: 'new-user', displayName: '新人', role })
    await controller.act('disable', { userId: 'user-a' })
    await controller.act('enable', { userId: 'user-a' })
    await controller.act('unlock', { userId: 'user-a' })
    await controller.act('reset-password', { userId: 'user-a' })
    await controller.act('change-role', { userId: 'user-a', role })

    expect(calls.map(call => call.method)).toEqual([
      'profile/me', 'principal/list',
      'principal/create', 'profile/me', 'principal/list',
      'principal/disable', 'profile/me', 'principal/list',
      'principal/enable', 'profile/me', 'principal/list',
      'principal/unlock', 'profile/me', 'principal/list',
      'principal/reset-password', 'profile/me', 'principal/list',
      'principal/change-role', 'profile/me', 'principal/list',
    ])
    const create = calls.find(call => call.method === 'principal/create')!.args!
    expect(create).toMatchObject({ userId: 'new-user', displayName: '新人', role: 'admin' })
    expect(calls.find(call => call.method === 'principal/change-role')!.args)
      .toEqual({ userId: 'user-a', role: 'admin' })
    expect(calls.find(call => call.method === 'principal/disable')!.args).toEqual({ userId: 'user-a' })
  })

  it('写失败回填错误信封且保留列表，不误报成功', async () => {
    const { api } = recordingApi({
      rejections: { 'principal/disable': new OwnerApiError('last-admin-protected', '不能停用最后一个管理员') },
    })
    const controller = new UserManagementController({ api })
    await controller.reload()
    expect(await controller.act('disable', { userId: 'user-b' })).toMatchObject({ ok: false })
    expect(controller.getSnapshot()).toMatchObject({ phase: 'ready', busyAction: null })
    expect(controller.getSnapshot().principals).toHaveLength(2)
    expect(controller.getSnapshot().error).toContain('最后一个管理员')
  })
})

describe('TASK-OMU-06 · TEST-OMU-021 临时密码一次性弹窗与秘密纪律', () => {
  it('create/reset-password 结果进入一次性弹窗，关闭即清空且不会再从列表读取', async () => {
    const { api, calls } = recordingApi({ responses: {
      'principal/create': { initialPassword: 'one-time-secret-create' },
      'principal/reset-password': { initialPassword: 'one-time-secret-reset' },
    } })
    const controller = new UserManagementController({ api })
    await controller.reload()
    await controller.act('create', { userId: 'new-user', role: 'member' })
    expect(controller.getSnapshot().passwordDialog).toEqual({
      userId: 'new-user', kind: 'create', initialPassword: 'one-time-secret-create',
    })
    const listReadsAfterCreate = calls.filter(call => call.method === 'principal/list').length
    controller.closePasswordDialog()
    expect(controller.getSnapshot().passwordDialog).toBe(null)
    expect(calls.filter(call => call.method === 'principal/list')).toHaveLength(listReadsAfterCreate)

    await controller.act('reset-password', { userId: 'user-a' })
    expect(controller.getSnapshot().passwordDialog).toEqual({
      userId: 'user-a', kind: 'reset-password', initialPassword: 'one-time-secret-reset',
    })
    controller.closePasswordDialog()
    expect(controller.getSnapshot().passwordDialog).toBe(null)
    expect(controller.getSnapshot().notice).not.toContain('one-time-secret')

    // 普通操作不会重新暴露密码。
    await controller.act('enable', { userId: 'user-a' })
    expect(controller.getSnapshot().passwordDialog).toBe(null)
  })

  it('DOM 构造无 innerHTML；秘密只存内存不落任何浏览器存储', () => {
    const panel = readFileSync(new URL('src/client/OwnerUsersPanel.tsx', pluginRoot), 'utf8')
    const state = readFileSync(new URL('src/client/owner-user-management.ts', pluginRoot), 'utf8')
    expect(panel).not.toContain('dangerouslySetInnerHTML')
    expect(panel).toContain('data-testid="initial-password"')
    expect(panel).toContain('controller.closePasswordDialog()')
    expect(state).not.toContain('localStorage')
    expect(state).not.toContain('sessionStorage')
    expect(panel).toContain('aria-label="用户管理"')
    expect(panel).toContain('role="alert"')
    expect(panel).toContain('role="dialog"')
    expect(panel).toContain('aria-label="正在加载用户列表"')
    expect(panel).toContain('aria-label="关闭用户管理"')
  })

  it('构建产物包含用户管理弹窗与全部生命周期 RPC', () => {
    const bundle = readFileSync(new URL('lib/client.js', pluginRoot), 'utf8')
    expect(bundle).toContain('用户管理')
    expect(bundle).toContain('OwnerUsersDialog')
    expect(bundle).toContain('principal/create')
    expect(bundle).toContain('principal/change-role')
    expect(bundle).toContain('principal/reset-password')
    expect(bundle).toContain('临时密码')
    expect(bundle).not.toContain('dangerouslySetInnerHTML')
  })
})

/**
 * TASK-OMU-12 / TEST-OMU-086（smoke v3 阻断修复回归）：admin 账户菜单的
 * 「用户管理」入口依赖模块级 canManageUsers 快照，而该快照只能由
 * refreshCanManageUsers(Safely) 翻转。owner-user-management.ts 契约注释承诺
 * 「boot 与每次连接代次变化都重新探测」，本测试把这两条接线钉成红测试：
 * 任一调用点缺失、或探针绕过世代围栏用裸 api，立即转红。
 * 真实浏览器行为由 scripts/owner-web-production-smoke.mjs 端到端佐证。
 */
describe('TASK-OMU-12 · TEST-OMU-086 用户管理能力探针启动/代次接线', () => {
  it('boot ownerFacts 与连接代次替换两处都经围栏 API 触发能力探针', () => {
    const sourceRaw = readFileSync(new URL('src/client/index.ts', pluginRoot), 'utf8')
    // 剥离块/行注释后再断言：注释里的文本不得冒充真实接线（变异探针要求）。
    const source = sourceRaw
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .split('\n')
      .map(line => {
        const idx = line.indexOf('//')
        return idx === -1 ? line : line.slice(0, idx)
      })
      .join('\n')

    // 导入接线：探针必须来自 owner-user-management 模块而非本地重写。
    expect(source, 'index.ts 必须导入 refreshCanManageUsersSafely').toMatch(
      /import\s*{[^}]*\brefreshCanManageUsersSafely\b[^}]*}\s*from\s*'\.\/owner-user-management\.js'/,
    )

    // 恰好两个接线点：boot ownerFacts + invalidateGenerationCaches。
    const wired = source.match(/refreshCanManageUsersSafely\(fencedApi\)/g) ?? []
    expect(wired, '能力探针必须且只能在 boot 与代次替换两处接线').toHaveLength(2)

    // 结构位置 1：boot 的 ownerFacts Promise.all 聚合内。
    const bootIdx = source.indexOf('const ownerFacts')
    const firstProbe = source.indexOf('refreshCanManageUsersSafely(fencedApi)')
    expect(bootIdx).toBeGreaterThan(-1)
    expect(firstProbe).toBeGreaterThan(bootIdx)
    expect(source.slice(bootIdx, firstProbe), 'boot 探针必须在 ownerFacts 的 Promise.all 内')
      .toContain('Promise.all')

    // 结构位置 2：连接代次替换的缓存失效钩子内。
    const invalidationIdx = source.indexOf('const invalidateGenerationCaches')
    const secondProbe = source.indexOf('refreshCanManageUsersSafely(fencedApi)', firstProbe + 1)
    expect(invalidationIdx).toBeGreaterThan(firstProbe)
    expect(secondProbe).toBeGreaterThan(invalidationIdx)
    expect(
      source.slice(invalidationIdx, secondProbe),
      '代次替换探针必须在 invalidateGenerationCaches 函数体内',
    ).toContain('=>')

    // 世代围栏不变量：探针只能走 fencedApi，裸 api 会让旧代次 403 永久隐藏入口。
    expect(source).not.toContain('refreshCanManageUsersSafely(api)')
    expect(source).not.toMatch(/refreshCanManageUsers\(api\)/)
  })
})

/**
 * TASK-OMU-11 / TEST-OMU-036（批次 1 UI 侧）：用户管理秘密与错误文案不串租户，
 * member 403 后控制器不再继续读取用户列表；与服务端矩阵测试形成双层断言。
 */
describe('TASK-OMU-11 · TEST-OMU-036 用户管理跨 Principal 失败边界', () => {
  it('member 403 后 error 文案稳定且不回显任何临时密码/其他租户数据', async () => {
    const { api, calls } = recordingApi({
      listError: new OwnerApiError('owner-current-principal-required'),
      responses: { 'principal/reset-password': { initialPassword: 'should-never-surface' } },
    })
    const controller = new UserManagementController({ api })
    expect(await controller.reload()).toMatchObject({ ok: false })
    expect(controller.getSnapshot().principals).toEqual([])
    expect(controller.getSnapshot().error).toBe('当前账号没有用户管理权限，如需管理请让管理员调整角色。')
    expect(JSON.stringify(controller.getSnapshot())).not.toContain('should-never-surface')
    expect(calls.filter(call => call.method === 'principal/reset-password')).toEqual([])
  })
})

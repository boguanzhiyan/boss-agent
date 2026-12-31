import { describe, expect, it } from 'vitest'
import {
  NATIVE_ADMIN_ONLY_METHODS,
  NATIVE_GLOBAL_METHODS,
  NATIVE_RPC_ALLOWLIST,
  NATIVE_STREAM_ALLOWLIST,
  assertNativeMethodRole,
  filterNativeValue,
  isPlainRecord,
  parseNativeRpcEnvelope,
  parseNativeStreamRequest,
  sessionIdFromArgs,
  stripForgedIdentity,
} from '../../apps/owner-web/src/runtime/native-rpc.js'

describe('native RPC validation and filtering', () => {
  it('accepts allowlisted typed envelopes and session-scoped streams only', () => {
    const rpc = parseNativeRpcEnvelope({
      type: 'client-request', rpcId: 'call-1', method: 'session/prompt',
      payload: { args: { sessionId: 'native-1', content: [{ type: 'text', text: 'hello' }] } },
    })
    expect(sessionIdFromArgs(rpc.payload.args)).toBe('native-1')
    const stream = parseNativeStreamRequest({
      type: 'open', streamId: 'stream-1', endpoint: 'session/follow',
      payload: { args: { request: { address: { kind: 'session', sessionId: 'native-1' } } } },
    })
    expect(sessionIdFromArgs(stream.payload.args)).toBe('native-1')
    expect(() => parseNativeRpcEnvelope({ ...rpc, method: 'pluginManager/write' })).toThrow('native-rpc-invalid')
    expect(() => parseNativeStreamRequest({ ...stream, endpoint: 'pluginManager/installBundle' })).toThrow('native-stream-invalid')
  })

  it('filters list and projection responses to owned native sessions', () => {
    const sessions = new Set(['native-1'])
    expect(filterNativeValue('session/list', { items: [
      { sessionId: 'native-1' }, { sessionId: 'native-2' },
    ] }, sessions)).toEqual({ items: [{ sessionId: 'native-1' }] })
    expect(filterNativeValue('session/list', { sessions: [
      { sessionId: 'native-1' }, { sessionId: 'native-2' },
    ] }, sessions)).toEqual({ sessions: [{ sessionId: 'native-1' }] })
  })

  it('SEC-OMU native 分级闸：租户配置写 admin-only，读面与对话面角色不限', () => {
    // admin-only 方法：member 一律 native-rpc-admin-only，admin 放行。
    for (const method of NATIVE_ADMIN_ONLY_METHODS) {
      expect(() => assertNativeMethodRole(method, 'member'), method).toThrow('native-rpc-admin-only')
      expect(() => assertNativeMethodRole(method, 'admin'), method).not.toThrow()
    }
    // 读面/对话面（未入表）对任意角色放行：预设名册、目录、凭据状态、会话。
    for (const method of ['agentPresets/list', 'agentPresets/read', 'llm/listProviders',
      'llm/listConfigurableProviders', 'credentials/describe', 'settings/describe', 'session/prompt']) {
      expect(() => assertNativeMethodRole(method, 'member'), method).not.toThrow()
    }
  })

  it('SEC-OMU native 分级闸登记完整性：admin-only 集是白名单子集且必须含模型/凭据写', () => {
    for (const method of NATIVE_ADMIN_ONLY_METHODS) {
      expect(NATIVE_RPC_ALLOWLIST.has(method), `${method} 必须已登记白名单`).toBe(true)
    }
    // 关键租户配置写面必须仍在 admin-only 表中（防误删）。
    for (const method of ['settings/update', 'settings/mutate', 'credentials/set',
      'credentials/unset', 'llm/discoverModels']) {
      expect(NATIVE_ADMIN_ONLY_METHODS.has(method), method).toBe(true)
    }
    // 读面不得入表（member 会话创建也要读预设名册）。
    for (const method of ['agentPresets/list', 'agentPresets/read', 'settings/describe',
      'credentials/describe', 'llm/listProviders', 'llm/listConfigurableProviders']) {
      expect(NATIVE_ADMIN_ONLY_METHODS.has(method), method).toBe(false)
    }
  })
})

/**
 * TEST-OMU-079（R3 安全复审 F1/F4 收口）：harness 工作区注册表是进程级全局结构，
 * 没有 Principal/租户模型——workspace 注册表写方法按裸 workspaceId 变更全运行时，
 * directoryPicker 枚举/创建宿主目录。两类能力对 member 一律 native-rpc-admin-only；
 * member 保留的工作区面只有经适配器归属拦截的 archive/unarchive 两个会话级方法。
 * 适配器服务端 vaulted 调用不经浏览器网关，不在此闸限制内。
 */
describe('TEST-OMU-079 native 工作区注册表写与宿主目录面 admin-only', () => {
  const REGISTRY_WRITE_METHODS = [
    'workspace/create', 'workspace/rename', 'workspace/delete',
    'workspace/insertBefore', 'workspace/insertSessionBefore',
    'workspace/pinSession', 'workspace/unpinSession',
  ]
  const HOST_DIRECTORY_METHODS = [
    'directoryPicker/pick', 'directoryPicker/list', 'directoryPicker/createDirectory',
  ]
  const MEMBER_RETAINED_WORKSPACE_METHODS = [
    'workspace/archiveSession', 'workspace/unarchiveSession',
  ]

  it('10 个宿主/注册表方法 member 全拒绝、admin 全放行', () => {
    for (const method of [...REGISTRY_WRITE_METHODS, ...HOST_DIRECTORY_METHODS]) {
      expect(() => assertNativeMethodRole(method, 'member'), method)
        .toThrow('native-rpc-admin-only')
      expect(() => assertNativeMethodRole(method, 'admin'), method).not.toThrow()
    }
  })

  it('member 对话面保留的 archive/unarchive 不入 admin-only 表', () => {
    for (const method of MEMBER_RETAINED_WORKSPACE_METHODS) {
      expect(NATIVE_ADMIN_ONLY_METHODS.has(method), `${method} 属适配器归属拦截面`).toBe(false)
      expect(NATIVE_RPC_ALLOWLIST.has(method), `${method} 仍在白名单内`).toBe(true)
    }
  })

  it('admin-only 内容级快照：21 项精确成员（换名不换量也红）', () => {
    const EXPECTED_ADMIN_ONLY = [
      'credentials/set', 'credentials/unset',
      'directoryPicker/createDirectory', 'directoryPicker/list', 'directoryPicker/pick',
      'llm/discoverModels', 'pluginInventory/list', 'pluginManager/inspect',
      'pluginManager/listBundles', 'pluginManager/listPlugins', 'pluginManager/registries',
      'pluginRegistryProbe/fastest', 'settings/mutate', 'settings/update',
      'workspace/create', 'workspace/delete', 'workspace/insertBefore',
      'workspace/insertSessionBefore', 'workspace/pinSession', 'workspace/rename',
      'workspace/unpinSession',
    ]
    expect([...NATIVE_ADMIN_ONLY_METHODS].sort()).toEqual(EXPECTED_ADMIN_ONLY)
    expect(NATIVE_ADMIN_ONLY_METHODS.size).toBe(21)
  })
})

// MINOR-1 复审收口：native 面不能只锁尺寸——「换出一个方法、总数不变」必须判红。
// 内容级快照锁定 RPC 50 项、STREAM 5 项与 GLOBAL 36 项的完整成员；任一增删换都要先改本快照。
describe('native 白名单内容级快照与集合关系（TASK-OMU-05 复审补强）', () => {
  const EXPECTED_RPC = [
    'account/getBalance', 'account/getProfile', 'agentPresets/list', 'agentPresets/read',
    'agentPresets/select', 'commands/list', 'credentials/describe', 'credentials/set',
    'credentials/unset', 'directoryPicker/createDirectory', 'directoryPicker/list',
    'directoryPicker/pick', 'dynamicCordisRunner/inventory',
    'dynamicCordisRunner/syncInspectManifest', 'llm/discoverModels',
    'llm/listConfigurableProviders', 'llm/listProviders', 'permissionPresets/catalog',
    'pluginInventory/list', 'pluginManager/inspect', 'pluginManager/listBundles',
    'pluginManager/listPlugins', 'pluginManager/registries', 'pluginRegistryProbe/fastest',
    'session/attachment', 'session/canOpenWorkspacePath', 'session/cancel', 'session/create',
    'session/list', 'session/modelCatalog', 'session/page', 'session/projections',
    'session/prompt', 'session/search', 'session/selectModel', 'session/updateQueue',
    'settings/describe', 'settings/mutate', 'settings/openSettingsDocument', 'settings/update',
    'skills/list', 'workspace/archiveSession', 'workspace/create', 'workspace/delete',
    'workspace/insertBefore', 'workspace/insertSessionBefore', 'workspace/pinSession',
    'workspace/rename', 'workspace/unarchiveSession', 'workspace/unpinSession',
  ]
  const EXPECTED_STREAM = ['$events', 'account/watch', 'session/control', 'session/follow', 'workspace/follow']
  const EXPECTED_GLOBAL = [
    'account/getBalance', 'account/getProfile', 'agentPresets/list', 'agentPresets/read',
    'commands/list', 'credentials/describe', 'credentials/set', 'credentials/unset',
    'directoryPicker/createDirectory', 'directoryPicker/list', 'directoryPicker/pick',
    'dynamicCordisRunner/inventory', 'dynamicCordisRunner/syncInspectManifest',
    'llm/discoverModels', 'llm/listConfigurableProviders', 'llm/listProviders',
    'permissionPresets/catalog', 'pluginInventory/list', 'pluginManager/inspect',
    'pluginManager/listBundles', 'pluginManager/listPlugins', 'pluginManager/registries',
    'pluginRegistryProbe/fastest', 'session/canOpenWorkspacePath', 'session/create',
    'session/list', 'session/modelCatalog', 'settings/describe', 'settings/mutate',
    'settings/openSettingsDocument', 'settings/update', 'skills/list', 'workspace/create',
    'workspace/delete', 'workspace/insertBefore', 'workspace/rename',
  ]

  it('RPC/STREAM/GLOBAL 三集内容与快照精确一致（换名不换量也红）', () => {
    expect([...NATIVE_RPC_ALLOWLIST].sort()).toEqual(EXPECTED_RPC)
    expect([...NATIVE_STREAM_ALLOWLIST].sort()).toEqual(EXPECTED_STREAM)
    expect([...NATIVE_GLOBAL_METHODS].sort()).toEqual(EXPECTED_GLOBAL)
    expect(NATIVE_RPC_ALLOWLIST.size).toBe(50)
    expect(NATIVE_STREAM_ALLOWLIST.size).toBe(5)
    expect(NATIVE_GLOBAL_METHODS.size).toBe(36)
  })

  it('GLOBAL 与 ADMIN_ONLY 都是 RPC 白名单子集；STREAM 与 RPC 命名空间零交集', () => {
    for (const method of NATIVE_GLOBAL_METHODS) {
      expect(NATIVE_RPC_ALLOWLIST.has(method), `GLOBAL ${method} 必须在 RPC 白名单内`).toBe(true)
    }
    for (const method of NATIVE_ADMIN_ONLY_METHODS) {
      expect(NATIVE_RPC_ALLOWLIST.has(method), `ADMIN_ONLY ${method} 必须在 RPC 白名单内`).toBe(true)
    }
    for (const method of NATIVE_STREAM_ALLOWLIST) {
      expect(NATIVE_RPC_ALLOWLIST.has(method), `STREAM ${method} 不得混入 RPC 白名单`).toBe(false)
    }
  })
})

/**
 * TASK-OMU-10 / TEST-OMU-034：未登记到归属过滤器的原生方法若返回会话数组，
 * 必须整值拒绝；已知对话面继续按 owned session 集合逐项过滤。
 */
describe('TASK-OMU-10 · TEST-OMU-034 native 响应归属过滤兜底', () => {
  it('未知方法返回的 Session 列表整值拒绝；已知 session/list 仅保留本人会话', () => {
    const owned = new Set(['native-1'])
    expect(filterNativeValue('workspace/unknownFutureList', [
      { sessionId: 'native-1' }, { sessionId: 'native-2' },
    ], owned)).toEqual([])
    expect(filterNativeValue('session/list', { items: [
      { sessionId: 'native-1' }, { sessionId: 'native-2' },
    ] }, owned)).toEqual({ items: [{ sessionId: 'native-1' }] })
  })
})

/**
 * R3 安全复审 N1 / TEST-OMU-083：JSON 边界的 __proto__ 自有键不得经参数剥离
 * 或响应呈现函数的裸对象赋值下沉为本地原型替换（链可读污染）。两层防护：
 * 1) 信任边界剥离显式丢弃 __proto__ 实参，且结果对象为 null 原型；
 * 2) isPlainRecord 拒绝原型被替换的对象，与 native-stream-protocol 同口径。
 * 任何情况下全局 Object.prototype 保持零污染。
 */
describe('R3 N1 · TEST-OMU-083 __proto__ 输入不产生链可读原型污染', () => {
  it('stripForgedIdentity 丢弃 __proto__ 实参且结果对象无原型链污染', () => {
    const args = JSON.parse(
      '{"__proto__":{"chainMarker":1},"tenantId":"forged",'
      + '"request":{"__proto__":{"nestedMarker":2},"keep":"ok"}}',
    ) as Record<string, unknown>
    const stripped = stripForgedIdentity(args)
    // 伪造身份键仍被剥离（既有行为不回退）
    expect(Object.prototype.hasOwnProperty.call(stripped, 'tenantId')).toBe(false)
    // __proto__ 实参在信任边界被丢弃，不作为自有键保留
    expect(Object.prototype.hasOwnProperty.call(stripped, '__proto__')).toBe(false)
    expect(Object.getPrototypeOf(stripped) === Object.prototype
      || Object.getPrototypeOf(stripped) === null).toBe(true)
    expect(stripped.chainMarker).toBeUndefined()
    const request = stripped.request as Record<string, unknown>
    expect(Object.prototype.hasOwnProperty.call(request, '__proto__')).toBe(false)
    expect(Object.getPrototypeOf(request) === Object.prototype
      || Object.getPrototypeOf(request) === null).toBe(true)
    expect(request.nestedMarker).toBeUndefined()
    expect(request.keep).toBe('ok')
    // 全局原型零污染
    expect(({} as Record<string, unknown>).chainMarker).toBeUndefined()
    expect(({} as Record<string, unknown>).nestedMarker).toBeUndefined()
  })

  it('isPlainRecord 拒绝原型被替换的对象，接受普通对象与 null 原型对象', () => {
    expect(isPlainRecord({ a: 1 })).toBe(true)
    expect(isPlainRecord(Object.create(null))).toBe(true)
    const swapped = Object.assign(Object.create({ swappedMarker: 1 }), { a: 1 })
    expect(isPlainRecord(swapped)).toBe(false)
    expect(isPlainRecord([])).toBe(false)
    expect(isPlainRecord(null)).toBe(false)
    expect(isPlainRecord('x')).toBe(false)
  })

  it('parseNativeRpcEnvelope 仍接受 JSON 边界携带 __proto__ 自有键的合法信封', () => {
    const envelope = JSON.parse(
      '{"type":"client-request","rpcId":"r1","method":"session/list",'
      + '"payload":{"args":{"__proto__":{"envelopeMarker":1}}}}',
    )
    const parsed = parseNativeRpcEnvelope(envelope)
    expect(parsed.method).toBe('session/list')
    expect(({} as Record<string, unknown>).envelopeMarker).toBeUndefined()
  })

  it('filterNativeValue 插件呈现路径不产生链可读污染', () => {
    const value = JSON.parse('{"__proto__":{"pluginMarker":1},"bundles":[]}')
    const presented = filterNativeValue(
      'pluginInventory/list', value, new Set(),
    ) as Record<string, unknown>
    expect(Object.getPrototypeOf(presented) === Object.prototype
      || Object.getPrototypeOf(presented) === null).toBe(true)
    expect(presented.pluginMarker).toBeUndefined()
    expect(({} as Record<string, unknown>).pluginMarker).toBeUndefined()
  })
})

describe('model catalog projection', () => {
  it('keeps only model metadata and excludes nested identities and diagnostics', () => {
    const privateFields = { sessionId: 'other', apiKey: 'secret', nested: { token: 'secret' } }
    const project = (method: string, value: unknown) => filterNativeValue(method, value, new Set())
    expect(project('llm/listProviders', [{ id: 'p', name: 'P', ...privateFields }, null]))
      .toEqual([{ id: 'p', name: 'P' }])
    const route = { provider: 'p', displayName: 'P', settingsNs: 'llm-pi-ai', settingsPath: ['providers', 'p'] }
    expect(project('llm/listConfigurableProviders', [
      { ...route, ...privateFields, error: 'secret' }, { ...route, settingsPath: [privateFields] },
    ])).toEqual([{ ...route, error: 'provider-configuration-invalid' }])
    expect(project('llm/discoverModels', [
      { id: 'm', ...privateFields, contextWindow: 32768, maxTokens: {}, inputModalities: ['text', privateFields] },
    ])).toEqual([{ id: 'm', name: 'm', contextWindow: 32768, inputModalities: ['text'] }])
    expect(project('llm/listProviders', privateFields)).toEqual([])
    expect(project('llm/unknown', [{ id: 'm' }])).toEqual([])
  })
})

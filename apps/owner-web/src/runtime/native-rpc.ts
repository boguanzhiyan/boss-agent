export interface NativeRpcEnvelope {
  readonly type: 'client-request'
  readonly rpcId: string
  readonly method: string
  readonly payload: { readonly args: Record<string, unknown> }
}

export interface NativeStreamRequest {
  readonly type: 'open'
  readonly streamId: string
  readonly endpoint: string
  readonly payload: { readonly args: Record<string, unknown> }
}

export const NATIVE_RPC_ALLOWLIST = new Set([
  'settings/describe',
  'settings/openSettingsDocument',
  'settings/update',
  'settings/mutate',
  'agentPresets/list',
  'agentPresets/read',
  'agentPresets/select',
  'dynamicCordisRunner/syncInspectManifest',
  'dynamicCordisRunner/inventory',
  'credentials/describe',
  'credentials/set',
  'credentials/unset',
  'directoryPicker/pick',
  'directoryPicker/list',
  'directoryPicker/createDirectory',
  'permissionPresets/catalog',
  'account/getProfile',
  'account/getBalance',
  'session/modelCatalog',
  'session/create',
  'session/list',
  'session/prompt',
  'session/page',
  'session/projections',
  'session/cancel',
  'session/updateQueue',
  'session/search',
  'session/attachment',
  'session/canOpenWorkspacePath',
  'session/selectModel',
  'commands/list',
  'workspace/create',
  'workspace/rename',
  'workspace/delete',
  'workspace/insertBefore',
  'workspace/insertSessionBefore',
  'workspace/archiveSession',
  'workspace/unarchiveSession',
  'workspace/pinSession',
  'workspace/unpinSession',
  'skills/list',
  'llm/listProviders',
  'llm/listConfigurableProviders',
  'llm/discoverModels',
  'pluginInventory/list',
  'pluginManager/listBundles',
  'pluginManager/listPlugins',
  'pluginManager/registries',
  'pluginManager/inspect',
  'pluginRegistryProbe/fastest',
])

/**
 * SEC-OMU 矩阵 native 面：租户级配置写方法，仅 admin 可调（网关 nativeRpc
 * 在方法白名单后叠加断言）。member 调用一律 native-rpc-admin-only。
 * 读方法（describe/list/read）不入此表：member 会话创建也要读预设名册。
 *
 * TEST-OMU-079（R3 安全复审 F1/F4）补入两类宿主级能力：
 * - workspace 注册表写（create/rename/delete/insertBefore/insertSessionBefore/
 *   pinSession/unpinSession）：harness 注册表是进程级全局结构，无 Principal
 *   模型，命令按裸 workspaceId/sessionId 变更全运行时，member 可调即跨租户改写。
 *   member 保留的 workspace 面只有 archiveSession/unarchiveSession，二者在
 *   网关走适配器归属拦截，不经通用 rawRpc 透传。
 * - directoryPicker 三方法：枚举并创建宿主目录，Boss Agent 产品面零调用方，仅原生
 *   客户端透传需要，member 不可获得宿主文件系统视图。
 * 适配器服务端经 vaulted runtime.rpc 的调用不经浏览器网关，不受此闸限制。
 */
export const NATIVE_ADMIN_ONLY_METHODS = new Set([
  'settings/update',
  'settings/mutate',
  'credentials/set',
  'credentials/unset',
  'llm/discoverModels',
  'pluginInventory/list',
  'pluginManager/listBundles',
  'pluginManager/listPlugins',
  'pluginManager/registries',
  'pluginManager/inspect',
  'pluginRegistryProbe/fastest',
  'workspace/create',
  'workspace/rename',
  'workspace/delete',
  'workspace/insertBefore',
  'workspace/insertSessionBefore',
  'workspace/pinSession',
  'workspace/unpinSession',
  'directoryPicker/pick',
  'directoryPicker/list',
  'directoryPicker/createDirectory',
])

export const NATIVE_STREAM_ALLOWLIST = new Set([
  '$events',
  'session/control',
  'session/follow',
  'account/watch',
  'workspace/follow',
])

export const NATIVE_GLOBAL_METHODS = new Set([
  'settings/describe',
  'settings/openSettingsDocument',
  'settings/update',
  'settings/mutate',
  'agentPresets/list',
  'agentPresets/read',
  'dynamicCordisRunner/syncInspectManifest',
  'dynamicCordisRunner/inventory',
  'credentials/describe',
  'credentials/set',
  'credentials/unset',
  'directoryPicker/pick',
  'directoryPicker/list',
  'directoryPicker/createDirectory',
  'permissionPresets/catalog',
  'account/getProfile',
  'account/getBalance',
  'session/modelCatalog',
  'session/create',
  'session/list',
  'commands/list',
  'session/canOpenWorkspacePath',
  'workspace/create',
  'workspace/rename',
  'workspace/delete',
  'workspace/insertBefore',
  'skills/list',
  'llm/listProviders',
  'llm/listConfigurableProviders',
  'llm/discoverModels',
  'pluginInventory/list',
  'pluginManager/listBundles',
  'pluginManager/listPlugins',
  'pluginManager/registries',
  'pluginManager/inspect',
  'pluginRegistryProbe/fastest',
])

const FORGED_IDENTITY_KEYS = new Set([
  'tenantId', 'userId', 'principal', 'runtimeGeneration', 'employeeDefinitionVersion',
  'employeeDefinitionId', 'employeeSessionId', 'turnRequestId', 'runtimeCallId',
  'permissions', 'dataScopes', 'invokerSubject', 'expertInstanceId',
])

/**
 * R3 N1 / TEST-OMU-083：仅接受原型为 Object.prototype 或 null 的普通记录，
 * 拒绝原型被替换的对象（本地原型污染链）。与 native-stream-protocol 同口径。
 */
export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const prototype: unknown = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

export const NATIVE_EVENT_RESULT_METHOD = '$events/result'

export function parseNativeRpcEnvelope(value: unknown): NativeRpcEnvelope {
  if (
    !isPlainRecord(value) || value.type !== 'client-request'
    || typeof value.rpcId !== 'string' || value.rpcId.length === 0
    || typeof value.method !== 'string'
    || (!NATIVE_RPC_ALLOWLIST.has(value.method) && value.method !== NATIVE_EVENT_RESULT_METHOD)
    || !isPlainRecord(value.payload) || !isPlainRecord(value.payload.args)
  ) throw new Error('native-rpc-invalid')
  return value as unknown as NativeRpcEnvelope
}

/**
 * R3 N1 / TEST-OMU-083：结果对象使用 null 原型，裸键赋值不触发 __proto__
 * setter；同时在信任边界显式丢弃 __proto__ 实参，伪造原型载荷不进入 harness
 * 报文。两层防护缺一不可：null 原型保证结构安全，显式丢弃保证线网清洁。
 */
export function stripForgedIdentity(args: Record<string, unknown>): Record<string, unknown> {
  const result: Record<string, unknown> = Object.create(null) as Record<string, unknown>
  for (const [key, value] of Object.entries(args)) {
    if (FORGED_IDENTITY_KEYS.has(key) || key === '__proto__') continue
    if (key === 'request' && isPlainRecord(value)) {
      result[key] = stripForgedIdentity(value)
      continue
    }
    result[key] = value
  }
  return result
}

export function assertNativeMethodArgs(method: string, args: Record<string, unknown>): void {
  const settingsNamespace = typeof args.ns === 'string'
    ? args.ns
    : typeof args.namespace === 'string' ? args.namespace
      : typeof args[0] === 'string' ? args[0] : undefined
  const settingsAllowed = settingsNamespace === 'ui-theme'
    || settingsNamespace === 'settings.theme'
    || settingsNamespace === 'locale'
    || settingsNamespace === 'agent-preset-registry'
    || settingsNamespace?.startsWith('llm-') === true
  if (method === 'settings/update' && settingsNamespace !== 'agent-preset-registry') {
    throw new Error('native-settings-namespace-denied')
  }
  if (method === 'settings/mutate' && !settingsAllowed) {
    throw new Error('native-settings-namespace-denied')
  }
  if (method === 'llm/discoverModels'
    && (typeof args.settingsNs !== 'string' || !args.settingsNs.startsWith('llm-'))) {
    throw new Error('native-settings-namespace-denied')
  }
}

/**
 * SEC-OMU 矩阵 native 面分级闸：租户级配置写方法仅 admin。网关 nativeRpc
 * 在 assertActive 之后调用（member 通过活跃检查但角色不是 admin 时在此拒绝）。
 * @param method - 已过白名单的 native RPC 方法名。
 * @param role - 实时读库断言后的调用方平台角色（快照与库一致才到达这里）。
 * @throws native-rpc-admin-only 当方法属租户配置写且角色非 admin。
 */
export function assertNativeMethodRole(method: string, role: string): void {
  if (NATIVE_ADMIN_ONLY_METHODS.has(method) && role !== 'admin') {
    throw new Error('native-rpc-admin-only')
  }
}

export function parseNativeStreamRequest(value: unknown): NativeStreamRequest {
  if (
    !isPlainRecord(value) || value.type !== 'open'
    || typeof value.streamId !== 'string' || value.streamId.length === 0
    || typeof value.endpoint !== 'string' || !NATIVE_STREAM_ALLOWLIST.has(value.endpoint)
    || !isPlainRecord(value.payload) || !isPlainRecord(value.payload.args)
  ) throw new Error('native-stream-invalid')
  return value as unknown as NativeStreamRequest
}

export function sessionIdFromArgs(args: Record<string, unknown>): string | undefined {
  const candidates = [args.sessionId, args.agentId, args.employeeSessionId]
  const request = isPlainRecord(args.request) ? args.request : undefined
  if (request) candidates.push(request.sessionId, request.employeeSessionId)
  const nestedAddress = request && isPlainRecord(request.address) ? request.address : undefined
  if (nestedAddress) candidates.push(nestedAddress.sessionId, nestedAddress.employeeSessionId)
  if (isPlainRecord(args.address)) candidates.push(args.address.sessionId, args.address.employeeSessionId)
  if (isPlainRecord(args.scope)) candidates.push(args.scope.sessionId, args.scope.agentId)
  return candidates.find((value): value is string => typeof value === 'string' && value.length > 0)
}

function presentPluginMeta(meta: unknown): unknown {
  if (!isPlainRecord(meta)) return undefined
  if (typeof meta.error === 'string') return undefined
  const result: Record<string, unknown> = { ...meta }
  return Object.keys(result).length > 0 ? result : undefined
}

function presentPluginValue(value: unknown, key?: string): unknown {
  if (key === 'meta') return presentPluginMeta(value)
  if (Array.isArray(value)) return value.map(item => presentPluginValue(item))
  if (!isPlainRecord(value)) return value
  // TEST-OMU-083：null 原型目标，上游 __proto__ 自有键只成为惰性自有数据键。
  const result: Record<string, unknown> = Object.create(null) as Record<string, unknown>
  for (const [entryKey, entryValue] of Object.entries(value)) {
    const presented = presentPluginValue(entryValue, entryKey)
    if (entryKey === 'error' && typeof entryValue === 'string' && entryValue.includes('Plugin metadata for')) continue
    if (presented !== undefined) result[entryKey] = presented
  }
  return result
}

// These three methods return global catalogs, never session lists. Project only
// typed display fields. A future upstream field may contain private diagnostics.
function modelCatalog(method: string, value: unknown): unknown[] {
  const rows: Record<string, unknown>[] = []
  if (!Array.isArray(value)) return rows
  for (const row of value) {
    if (!isPlainRecord(row)) continue
    if (method === 'llm/listConfigurableProviders') {
      const { provider, displayName, settingsNs, settingsPath, declared } = row
      if (typeof provider !== 'string' || typeof displayName !== 'string'
        || typeof settingsNs !== 'string' || !settingsNs.startsWith('llm-')
        || !Array.isArray(settingsPath) || !settingsPath.every(item => typeof item === 'string')) continue
      rows.push({ provider, displayName, settingsNs, settingsPath,
        ...(typeof declared === 'boolean' ? { declared } : {}),
        ...(row.error ? { error: 'provider-configuration-invalid' } : {}),
      })
    } else if (typeof row.id === 'string') {
      const item: Record<string, unknown> = { id: row.id, name: typeof row.name === 'string' ? row.name : row.id }
      if (method === 'llm/discoverModels') {
        for (const key of ['contextWindow', 'maxTokens']) {
          if (Number.isSafeInteger(row[key])) item[key] = row[key]
        }
        if (Array.isArray(row.inputModalities)) {
          item.inputModalities = row.inputModalities.filter(input => input === 'text' || input === 'image')
        }
      }
      rows.push(item)
    }
  }
  return rows
}

export function filterNativeValue(
  method: string,
  value: unknown,
  sessionIds: ReadonlySet<string>,
): unknown {
  if (method === 'llm/listProviders' || method === 'llm/listConfigurableProviders'
    || method === 'llm/discoverModels') return modelCatalog(method, value)
  // TEST-OMU-034：新增未登记方法没有确定归属形状时一律整值拒绝，
  // 避免把另一 Principal 的对象/数组原样透传；已知列表与投影方法才按
  // 归属集合逐个过滤。
  const filteringMethods = new Set([
    'pluginInventory/list', 'session/list', 'session/search', 'session/projections',
  ])
  const knownWorkspaceMethod = method.startsWith('workspace/') && [
    'workspace/list', 'workspace/get', 'workspace/describe', 'workspace/create',
    'workspace/archiveSession', 'workspace/unarchiveSession', 'workspace/insertBefore',
    'workspace/insertSessionBefore', 'workspace/pinSession', 'workspace/unpinSession',
    'workspace/rename', 'workspace/delete', 'workspace/canOpenWorkspacePath',
    'workspace/follow',
  ].includes(method)
  if (!filteringMethods.has(method) && !knownWorkspaceMethod
    && Array.isArray(value)) return []
  if (!isPlainRecord(value)) return value
  const result: Record<string, unknown> = { ...value }
  if (method === 'pluginInventory/list' || method.startsWith('pluginManager/list')) {
    return presentPluginValue(value)
  }
  if (method.startsWith('workspace/')) {
    if (isPlainRecord(value.workspace) && Array.isArray(value.workspace.sessionIds)) {
      result.workspace = {
        ...value.workspace,
        sessionIds: value.workspace.sessionIds.filter(id => typeof id === 'string' && sessionIds.has(id)),
      }
    }
    if (Array.isArray(value.archivedSessionIds)) {
      result.archivedSessionIds = value.archivedSessionIds.filter(id => typeof id === 'string' && sessionIds.has(id))
    }
    if (Array.isArray(value.pinnedSessionIds)) {
      result.pinnedSessionIds = value.pinnedSessionIds.filter(id => typeof id === 'string' && sessionIds.has(id))
    }
    return result
  }
  if ((method === 'session/list' || method === 'session/search') && Array.isArray(value.items)) {
    result.items = value.items.filter(item => ownedSessionValue(item, sessionIds))
  }
  if ((method === 'session/list' || method === 'session/search') && Array.isArray(value.sessions)) {
    result.sessions = value.sessions.filter(item => ownedSessionValue(item, sessionIds))
  }
  if (method === 'session/list' && Array.isArray(value.value)) {
    result.value = value.value.filter(item => ownedSessionValue(item, sessionIds))
  }
  if (method === 'session/list') {
    for (const key of ['archivedSessionIds', 'pinnedSessionIds'] as const) {
      if (Array.isArray(value[key])) {
        result[key] = value[key].filter((id): id is string =>
          typeof id === 'string' && sessionIds.has(id))
      }
    }
  }
  if ((method === 'session/list' || method === 'session/projections') && isPlainRecord(value.projections)) {
    result.projections = Object.fromEntries(
      Object.entries(value.projections).filter(([id]) => sessionIds.has(id)),
    )
  }
  return result
}

function ownedSessionValue(value: unknown, sessionIds: ReadonlySet<string>): boolean {
  if (!isPlainRecord(value)) return false
  const id = value.sessionId
  return typeof id === 'string' && sessionIds.has(id)
}

/** Session 标题读取：harness session/list 把标题放在 projections.values.title
 * （titleProjectionDefinition 投影），顶层 title 字段不存在。两条来源都兜底。 */
export function sessionTitleOf(item: unknown): string | null {
  if (!isPlainRecord(item)) return null
  if (typeof item.title === 'string' && item.title !== '') return item.title
  const projections = item.projections
  if (isPlainRecord(projections)) {
    const values = projections.values
    if (isPlainRecord(values) && typeof values.title === 'string' && values.title !== '') {
      return values.title
    }
  }
  return null
}

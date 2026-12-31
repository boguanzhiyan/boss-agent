/**
 * Owner 设置「大模型」与「Agent 预设」两页签的原生 harness 数据通道。
 *
 * 利旧口径（方案 v1 2026-12-02 批复）：数据与写入语义全部沿用原生 DeepSeek
 * harness——服务商目录 join（llm/listProviders × llm/listConfigurableProviders）、
 * 设置文档读写（settings/describe + settings/mutate，带 revision 防冲突）、
 * API Key 凭据（credentials/*，只写不读）、远端模型发现（llm/discoverModels）、
 * 预设名册（agentPresets/list/read）与默认预设写入（settings/update，ns=
 * agent-preset-registry）。Boss Agent 侧零自建存储：外部生态看到的仍是标准 harness
 * 智能体配置形态。请求全部走网关 native RPC 面（POST /api/<method>，
 * client-request 信封），分级闸在网关侧（NATIVE_ADMIN_ONLY_METHODS）。
 */

/** settings/mutate 的单条路径操作（wire 格式与 dsh-settings types 一致）。 */
export type SettingsPathOp =
  | { op: 'set'; path: string[]; value: unknown }
  | { op: 'unset'; path: string[] }

/** credentials/describe 的单条凭据状态（dsh CredentialInfo wire 字段；值永不回传）。 */
export interface CredentialInfo {
  readonly configured: boolean
  readonly source?: string
  readonly writable: boolean
}

/** settings/describe 的单命名空间视图（wire 字段子集，红acted 已由宿主完成）。 */
export interface SettingsNamespaceView {
  readonly ns: string
  readonly schema: unknown
  readonly value: unknown
  readonly base?: unknown
  readonly user?: unknown
  readonly secrets: readonly { path: string[]; set: boolean }[]
  readonly revision: number
}

export interface SettingsDescribeValue {
  readonly writable: boolean
  readonly hasDocument: boolean
  readonly namespaces: readonly SettingsNamespaceView[]
}

/** llm/listProviders 行。 */
export interface LlmProviderInfo {
  readonly id: string
  readonly name: string
}

/** llm/listConfigurableProviders 行（目录声明）。 */
export interface LlmConfigurableProvider {
  readonly provider: string
  readonly displayName: string
  readonly settingsNs: string
  readonly settingsPath: string[]
  readonly declared?: boolean
  readonly error?: string
}

/** llm/discoverModels 的候选行。 */
export interface LlmDiscoveredModel {
  readonly id: string
  readonly name?: string
  readonly contextWindow?: number
  readonly maxTokens?: number
  readonly inputModalities?: readonly string[]
}

/** agentPresets/list 的名册。 */
export interface AgentPresetRoster {
  readonly presets: readonly {
    readonly id: string
    readonly name?: string
    readonly description?: string
    readonly broken?: string
    readonly isDefault?: boolean
    readonly order?: number
  }[]
  readonly modeSelectionEnabled: boolean
}

/** agentPresets/read 的组成文档。 */
export interface AgentPresetDocument {
  readonly agentPreset: string
  readonly content: string
  readonly name?: string
  readonly description?: string
}

/** Native RPC 调用失败：code 是网关稳定错误码，message 是宿主诊断。 */
export class NativeRpcError extends Error {
  constructor(readonly code: string, message?: string) {
    super(message ?? code)
    this.name = 'NativeRpcError'
  }
}

interface NativeEnvelopeOk<T> {
  readonly type: 'server-response'
  readonly rpcId: string
  readonly result: { readonly ok: true; readonly value: T }
}

interface NativeEnvelopeError {
  readonly type: 'server-response'
  readonly rpcId: string
  readonly result?: { readonly ok: false; readonly error: { readonly code: string; readonly message?: string } }
  readonly error?: { readonly code: string; readonly message?: string }
}

/** settings/mutate 的单命名空间写答复。 */
export type SettingsWriteOutcome =
  | { readonly kind: 'written'; readonly view: SettingsNamespaceView }
  | { readonly kind: 'conflict'; readonly message: string }
  | { readonly kind: 'refused'; readonly message: string }

/**
 * Owner native RPC 客户端：POST /api/<method>，client-request 信封，CSRF 头
 * 与 boss-agent-owner 的 OwnerApi 同源约定。宿主 refusal 映射为 NativeRpcError。
 */
export function createNativeRpc(
  fetchImplementation: typeof fetch = fetch,
  cookie = (): string => document.cookie,
): {
  call<T>(method: string, args: Record<string, unknown>): Promise<T>
  settingsWrite(ns: string, ops: SettingsPathOp[], expectedRevision: number | undefined): Promise<SettingsWriteOutcome>
} {
  async function call<T>(method: string, args: Record<string, unknown>): Promise<T> {
    const csrf = /(?:^|;\s*)boss-agent-csrf=([^;]*)/.exec(cookie())?.[1] ?? ''
    const rpcId = `owner-settings-${crypto.randomUUID()}`
    const response = await fetchImplementation(`/api/${method}`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json', 'x-boss-agent-csrf': decodeURIComponent(csrf) },
      body: JSON.stringify({ type: 'client-request', rpcId, method, payload: { args } }),
    })
    const body = await response.json().catch(() => undefined) as (NativeEnvelopeOk<T> | NativeEnvelopeError) | undefined
    if (!response.ok || !body) throw new NativeRpcError(`native-http-${response.status}`)
    const result = body.result
    const failure = result && result.ok === false
      ? result.error
      : 'error' in body ? body.error : undefined
    if (failure) throw new NativeRpcError(failure.code, failure.message)
    if (!body.result || body.result.ok !== true) throw new NativeRpcError('native-rpc-response-invalid')
    return body.result.value as T
  }
  return {
    call,
    async settingsWrite(ns, ops, expectedRevision) {
      try {
        const view = await call<SettingsNamespaceView>('settings/mutate', {
          ns, ops, ...(expectedRevision === undefined ? {} : { expectedRevision }),
        })
        return { kind: 'written', view }
      } catch (error) {
        if (error instanceof NativeRpcError && error.code === 'settings/conflict') {
          return { kind: 'conflict', message: error.message }
        }
        return {
          kind: 'refused',
          message: error instanceof Error ? error.message : String(error),
        }
      }
    },
  }
}

/** 由 provider 路由 id 推导常规凭据引用名（dsh-client-ui-settings-models deriveKeyRef 同款）。 */
export function deriveKeyRef(provider: string): string {
  return `${provider.toUpperCase().replace(/[^A-Z0-9]+/g, '_')}_API_KEY`
}

/** 目录行 join 活跃路由（dsh 同款语义：声明序在前，未声明活跃路由补后）。 */
export interface ProviderDirectoryEntry {
  readonly provider: string
  readonly displayName: string
  readonly settingsNs: string
  readonly settingsPath: readonly string[]
  readonly active: boolean
  readonly declared?: boolean
  readonly error?: string
}

export function joinProviderDirectory(
  registered: readonly LlmProviderInfo[],
  directory: readonly LlmConfigurableProvider[],
): ProviderDirectoryEntry[] {
  const active = new Set(registered.map(provider => provider.id))
  const declared = new Set(directory.map(entry => entry.provider))
  const rows: ProviderDirectoryEntry[] = directory.map(entry => ({
    provider: entry.provider,
    displayName: entry.displayName,
    settingsNs: entry.settingsNs,
    settingsPath: [...entry.settingsPath],
    active: active.has(entry.provider),
    ...entry.declared === undefined ? {} : { declared: entry.declared },
    ...entry.error === undefined ? {} : { error: entry.error },
  }))
  for (const provider of registered) {
    if (declared.has(provider.id)) continue
    rows.push({
      provider: provider.id,
      displayName: provider.name,
      settingsNs: '',
      settingsPath: [],
      active: true,
    })
  }
  return rows
}

/** 取对象路径下的值；路径不存在返回 undefined。 */
export function getPath(value: unknown, path: readonly string[]): unknown {
  let current: unknown = value
  for (const key of path) {
    if (current === null || typeof current !== 'object' || Array.isArray(current)) return undefined
    current = (current as Record<string, unknown>)[key]
  }
  return current
}

/** 路径是否存在于对象中（显式 undefined 也算存在）。 */
export function hasPath(value: unknown, path: readonly string[]): boolean {
  let current: unknown = value
  for (let index = 0; index < path.length; index += 1) {
    if (current === null || typeof current !== 'object' || Array.isArray(current)) return false
    const source = current as Record<string, unknown>
    const key = path[index]!
    if (!(key in source)) return false
    current = source[key]
  }
  return true
}

/** 不可变设值：返回新对象，不改动输入。 */
export function setPath(root: unknown, path: readonly string[], value: unknown): Record<string, unknown> {
  if (path.length === 0) return value as Record<string, unknown>
  const base = root !== null && typeof root === 'object' && !Array.isArray(root)
    ? root as Record<string, unknown>
    : {}
  const [key, ...rest] = path
  return { ...base, [key!]: setPath(base[key!], rest, value) }
}

/** 不可变删值：路径不存在时原样返回。 */
export function deletePath(root: unknown, path: readonly string[]): Record<string, unknown> {
  if (root === null || typeof root !== 'object' || Array.isArray(root)) return {}
  if (path.length === 0) return {}
  const source = root as Record<string, unknown>
  const [key, ...rest] = path
  if (!(key! in source)) return { ...source }
  if (rest.length === 0) {
    const { [key!]: _removed, ...remainder } = source
    return remainder
  }
  return { ...source, [key!]: deletePath(source[key!], rest) }
}

/**
 * 编辑卡 diff → wire path ops（dsh ProviderEditor pathOps 同款语义）：
 * 只对卡可见字段出 set/unset，避免红acted 快照整写删除卡外字段。
 */
export function pathOps(
  base: readonly string[],
  before: unknown,
  after: Record<string, unknown>,
): SettingsPathOp[] {
  const previous = before !== null && typeof before === 'object' && !Array.isArray(before)
    ? before as Record<string, unknown>
    : {}
  const ops: SettingsPathOp[] = []
  for (const [key, value] of Object.entries(after)) {
    if (JSON.stringify(previous[key]) === JSON.stringify(value)) continue
    ops.push({ op: 'set', path: [...base, key], value })
  }
  for (const key of Object.keys(previous)) {
    if (!(key in after)) ops.push({ op: 'unset', path: [...base, key] })
  }
  return ops
}

/** 大模型页一次性快照：目录 join + 命名空间视图 + 凭据状态。 */
export interface ModelsSnapshot {
  readonly rows: readonly (ProviderDirectoryEntry & {
    readonly configured: boolean
    readonly removable: boolean
    readonly apiKeyEnv: string | undefined
    readonly credentialSet: boolean | undefined
  })[]
  readonly namespaces: ReadonlyMap<string, SettingsNamespaceView>
  readonly writable: boolean
}

/** 拉取大模型页快照；credential describe 失败只降级红绿点，不失败整页。 */
export async function loadModelsSnapshot(rpc: ReturnType<typeof createNativeRpc>): Promise<ModelsSnapshot> {
  const [registered, declared, describe] = await Promise.all([
    rpc.call<LlmProviderInfo[]>('llm/listProviders', {}),
    rpc.call<LlmConfigurableProvider[]>('llm/listConfigurableProviders', {}),
    rpc.call<SettingsDescribeValue>('settings/describe', {}),
  ])
  const namespaces = new Map(describe.namespaces.map(view => [view.ns, view]))
  const rows = joinProviderDirectory(registered, declared).map((entry) => {
    const namespace = namespaces.get(entry.settingsNs)
    const configured = namespace !== undefined
      && (entry.settingsPath.length === 0 || getPath(namespace.value, entry.settingsPath) !== undefined)
    const removable = namespace !== undefined
      && entry.settingsPath.length > 0
      && hasPath(namespace.user, entry.settingsPath)
      && !hasPath(namespace.base, entry.settingsPath)
    const profile = namespace === undefined ? undefined : getPath(namespace.value, entry.settingsPath)
    const named = typeof profile === 'object' && profile !== null
      ? (profile as { apiKeyEnv?: unknown }).apiKeyEnv
      : undefined
    const apiKeyEnv = typeof named === 'string' && named.length > 0 ? named : undefined
    return { ...entry, configured, removable, apiKeyEnv, credentialSet: undefined }
  })
  const refs = [...new Set(rows.map(row => row.apiKeyEnv ?? deriveKeyRef(row.provider)))]
  let credentialSet: Record<string, boolean> = {}
  let credentialError: string | undefined
  if (refs.length > 0) {
    try {
      const described = await rpc.call<Record<string, CredentialInfo>>('credentials/describe', { refs })
      credentialSet = Object.fromEntries(Object.entries(described).map(([ref, info]) => [ref, info.configured]))
    } catch (error) {
      credentialError = error instanceof Error ? error.message : String(error)
    }
  }
  return {
    rows: rows.map(row => ({
      ...row,
      credentialSet: credentialSet[row.apiKeyEnv ?? deriveKeyRef(row.provider)],
    })),
    namespaces,
    writable: describe.writable,
    ...(credentialError === undefined ? {} : { credentialError }),
  } as ModelsSnapshot
}

/** Never render provider responses: they may echo request headers or credentials. */
export function modelErrorHint(error: unknown, context: 'settings' | 'conversation' = 'settings'): string {
  const value = error instanceof Error ? error.message : typeof error === 'string' ? error : ''
  const code = error instanceof NativeRpcError ? error.code : ''
  const diagnostic = code + ' ' + value
  if (/native-rpc-admin-only|owner-current-principal-required/u.test(diagnostic)) return '请联系管理员配置模型服务。'
  if (/native-http-401|login-required/u.test(code)) return '登录已过期，请重新登录。'
  if (/insufficient[_ -]?(quota|balance|credit)|billing|balance|余额|欠费|\b402\b/iu.test(diagnostic)) {
    return '请检查模型服务商的账户余额和可用额度。'
  }
  if (/\b401\b|invalid[_ -]?api[_ -]?key|authentication|unauthorized|credential.*(missing|required)|密钥无效/iu.test(diagnostic)) {
    return '请在「设置 → 大模型」核对服务商、API 地址和密钥，勿将密钥发到对话中。'
  }
  if (/model[_ -]?not[_ -]?open/iu.test(diagnostic)) return '当前账号尚未开通该模型，请核对模型 ID 或选择其他已开通的模型。'
  if (/\b403\b|forbidden|access[_ -]?denied|permission denied/iu.test(diagnostic)) return '访问被拒绝，请检查账号权限和模型开通状态。'
  if (/\b429\b|rate[_ -]?limit|too many requests/iu.test(diagnostic)) return '请求过于频繁，请稍后再试或检查服务商的限额。'
  if (/\b404\b|model.*(not.found|not.exist|unknown|unavailable|missing)|no (available )?model|unknown model/iu.test(diagnostic)) {
    return '未找到可用模型，请核对 API 地址、协议和模型 ID，并在会话中选择已开通的模型。'
  }
  if (/timeout|timed out|fetch failed|failed to fetch|ECONN|ENOTFOUND|network|\b50[0234]\b/iu.test(diagnostic)) {
    return '暂时无法连接，请检查网络和 API 地址，稍后重试。'
  }
  if (context === 'conversation') return '请检查连接并重试，若问题持续，请联系管理员。'
  return '操作未完成，请检查模型配置后重试。如果服务商不提供模型列表，可手动填写模型 ID。'
}

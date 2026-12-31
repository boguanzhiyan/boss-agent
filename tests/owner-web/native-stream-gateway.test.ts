import { describe, expect, it } from 'vitest'
import {
  NATIVE_GLOBAL_METHODS,
  NATIVE_RPC_ALLOWLIST,
  NATIVE_STREAM_ALLOWLIST,
  assertNativeMethodArgs,
  filterNativeValue,
  parseNativeRpcEnvelope,
  parseNativeStreamRequest,
  sessionIdFromArgs,
  stripForgedIdentity,
} from '../../apps/owner-web/src/runtime/native-rpc.js'
import { filterStreamValue } from '../../apps/owner-web/src/server/native-stream-gateway.js'

describe('native RPC and stream allowlists', () => {
  // TEST-PLG-013：native RPC 写白名单保持关闭，pluginManager/installBundle 客户端直达被拒（SEC-PLG-002/ACC-PLG-007）。
  it('TEST-PLG-013: admits fixed Harness read-only boot endpoints and rejects Host writes', () => {
    for (const method of [
      'dynamicCordisRunner/syncInspectManifest',
      'dynamicCordisRunner/inventory',
      'credentials/describe',
      'directoryPicker/pick',
      'settings/openSettingsDocument',
      'workspace/create',
      'agentPresets/select',
      'session/selectModel',
      'llm/listProviders',
      'pluginInventory/list',
      'permissionPresets/catalog',
      'account/getProfile',
      'account/getBalance',
      'session/modelCatalog',
      'skills/list',
      'commands/list',
    ]) expect(NATIVE_RPC_ALLOWLIST.has(method)).toBe(true)
    expect(NATIVE_GLOBAL_METHODS.has('commands/list')).toBe(true)
    expect(NATIVE_GLOBAL_METHODS.has('commands/execute')).toBe(false)
    expect(NATIVE_RPC_ALLOWLIST.has('commands/execute')).toBe(false)
    for (const endpoint of ['$events', 'session/control', 'session/follow', 'account/watch', 'workspace/follow']) {
      expect(NATIVE_STREAM_ALLOWLIST.has(endpoint)).toBe(true)
    }
    for (const method of [
      'pluginManager/installBundle',
      'dynamicCordisRunner/stopFromPanel', 'dynamicCordisRunner/undefineFromPanel',
      'session/reconcile', 'workspace/initializeDefault',
    ]) expect(NATIVE_RPC_ALLOWLIST.has(method)).toBe(false)
    expect(() => parseNativeRpcEnvelope({
      type: 'client-request', rpcId: 'call-1', method: 'pluginManager/installBundle',
      payload: { args: {} },
    })).toThrow('native-rpc-invalid')
    expect(() => parseNativeStreamRequest({
      type: 'open', streamId: 'stream-1', endpoint: 'pluginManager/installBundle',
      payload: { args: {} },
    })).toThrow('native-stream-invalid')
  })

  it('strips browser-asserted identity and preserves nested session ownership', () => {
    const args = stripForgedIdentity({
      tenantId: 'forged-tenant', userId: 'forged-user', principal: { role: 'admin' },
      runtimeGeneration: 'forged-generation', employeeDefinitionVersion: 99,
      turnRequestId: 'forged-turn', runtimeCallId: 'forged-call',
      sessionId: 'native-1',
      request: { sessionId: 'native-1', tenantId: 'forged-tenant', mode: 'queue' },
    })
    expect(args).toEqual({
      sessionId: 'native-1',
      request: { sessionId: 'native-1', mode: 'queue' },
    })
    expect(sessionIdFromArgs(args)).toBe('native-1')
    expect(sessionIdFromArgs({ agentId: 'native-1', agentPreset: 'cordis' })).toBe('native-1')
    expect(sessionIdFromArgs({
      request: { address: { kind: 'session', sessionId: 'native-2' } },
    })).toBe('native-2')
  })

  it('limits settings writes to preset preferences and model namespaces', () => {
    expect(() => assertNativeMethodArgs('settings/update', { ns: 'agent-preset-registry' })).not.toThrow()
    expect(() => assertNativeMethodArgs('settings/update', { ns: 'cordis' })).toThrow('native-settings-namespace-denied')
    expect(() => assertNativeMethodArgs('settings/mutate', { ns: 'llm-pi-ai' })).not.toThrow()
    expect(() => assertNativeMethodArgs('settings/mutate', { ns: 'ui-theme' })).not.toThrow()
    expect(() => assertNativeMethodArgs('settings/mutate', { ns: 'settings.theme' })).not.toThrow()
    expect(() => assertNativeMethodArgs('settings/mutate', { ns: 'locale' })).not.toThrow()
    expect(() => assertNativeMethodArgs('settings/mutate', { namespace: 'ui-theme' })).not.toThrow()
    expect(() => assertNativeMethodArgs('settings/mutate', { 0: 'ui-theme' })).not.toThrow()
    expect(() => assertNativeMethodArgs('settings/mutate', { 0: 'cordis' })).toThrow('native-settings-namespace-denied')
    expect(() => assertNativeMethodArgs('settings/mutate', { ns: 'cordis' })).toThrow('native-settings-namespace-denied')
    expect(() => assertNativeMethodArgs('llm/discoverModels', { settingsNs: 'llm-pi-ai' })).not.toThrow()
    expect(() => assertNativeMethodArgs('llm/discoverModels', { settingsNs: 'cordis' })).toThrow('native-settings-namespace-denied')
  })

  it('hides plugin metadata diagnostics from the read-only inventory', () => {
    const value = {
      entries: [
        { moduleName: 'healthy', enabled: true, meta: { title: 'Healthy' } },
        { moduleName: 'broken', enabled: true, meta: { error: 'missing locale export' } },
      ],
      agentPresets: [{ id: 'standard', rows: [
        { moduleName: 'preset-healthy', meta: { title: 'Preset' } },
        { moduleName: 'preset-broken', meta: { error: 'missing locale export' } },
      ] }],
      result: { value: { entries: [{ moduleName: 'nested-broken', meta: { error: 'Plugin metadata for nested: bad' } }] } },
    }
    const filtered = filterNativeValue('pluginInventory/list', value, new Set())
    expect(filtered).toEqual({
      entries: [
        { moduleName: 'healthy', enabled: true, meta: { title: 'Healthy' } },
        { moduleName: 'broken', enabled: true },
      ],
      agentPresets: [{ id: 'standard', rows: [
        { moduleName: 'preset-healthy', meta: { title: 'Preset' } },
        { moduleName: 'preset-broken' },
      ] }],
      result: { value: { entries: [{ moduleName: 'nested-broken' }] } },
    })
    expect(JSON.stringify(filtered)).not.toContain('Plugin metadata for')
    expect(JSON.stringify(filtered)).not.toContain('"error"')
  })

  it('filters list, projection-map and workspace follow responses by ownership', () => {
    const owned = new Set(['native-1'])
    expect(filterNativeValue('session/list', {
      items: [{ sessionId: 'native-1' }, { sessionId: 'native-2' }],
      archivedSessionIds: ['native-1', 'native-2'],
      projections: { 'native-1': { ok: true }, 'native-2': { secret: true } },
    }, owned)).toEqual({
      items: [{ sessionId: 'native-1' }],
      archivedSessionIds: ['native-1'],
      projections: { 'native-1': { ok: true } },
    })
    expect(filterNativeValue('session/projections', {
      projections: { 'native-1': { ok: true }, 'native-2': { secret: true } },
    }, owned)).toEqual({ projections: { 'native-1': { ok: true } } })
    expect(filterNativeValue('pluginInventory/list', {
      items: [{ name: 'builtin-model' }, { name: 'builtin-workspace' }],
    }, owned)).toEqual({ items: [{ name: 'builtin-model' }, { name: 'builtin-workspace' }] })
    expect(filterNativeValue('pluginManager/listBundles', {
      value: [
        { name: 'healthy', meta: { title: 'Healthy' }, rows: [{ moduleName: 'ok', meta: { title: 'OK' } }] },
        { name: 'broken', meta: { error: 'Plugin metadata for broken: missing locale export' }, rows: [
          { moduleName: 'broken-row', meta: { error: 'Plugin metadata for broken-row: missing locale export' } },
        ] },
      ],
    }, owned)).toEqual({
      value: [
        { name: 'healthy', meta: { title: 'Healthy' }, rows: [{ moduleName: 'ok', meta: { title: 'OK' } }] },
        { name: 'broken', rows: [{ moduleName: 'broken-row' }] },
      ],
    })
    // TEST-OMU-080 修订（R3 安全复审 F2）：多租户下零归属工作区整实体丢弃。
    // 旧断言保留 sessionIds 被清空的外部工作区，编码了跨租户 title/path 泄漏，
    // 属安全驱动的测试期望修订，非弱化：归属集合改由第五参数显式传入。
    expect(filterStreamValue({
      items: [
        { workspaceId: 'workspace-1', title: 'Finance', sessionIds: ['native-1', 'native-2'] },
        { workspaceId: 'workspace-2', title: 'Sales', sessionIds: [] },
      ],
      archivedSessionIds: ['native-1', 'native-2'],
    }, undefined, owned, 'workspace/follow', new Set(['workspace-1']))).toEqual({
      items: [
        { workspaceId: 'workspace-1', title: 'Finance', sessionIds: ['native-1'] },
      ],
      archivedSessionIds: ['native-1'],
    })
  })

  /**
   * TEST-OMU-080（R3 安全复审 F2）：harness workspace/follow 每代恰好一帧
   * {type:'baseline',value:WorkspaceBaseline}，其后是 upsert/remove/order/
   * archived/pinned 增量帧。过滤器必须识别判别字段并按 Principal 归属收敛，
   * 外部工作区的 path/title/workspaceId 零泄漏，未知判别帧 fail-closed 丢弃。
   */
  it('TEST-OMU-080: workspace/follow baseline 嵌套帧与全部增量帧按归属过滤', () => {
    const ownedSessions = new Set(['native-1'])
    const ownedWorkspaces = new Set(['ws-owned'])
    const foreignWorkspace = {
      workspaceId: 'ws-foreign',
      path: '/Users/victim/Boss Agent-租户工作区/t/u/Boss Agent 默认工作区',
      title: '其他 Principal 工作区',
      sessionIds: ['native-2'],
      createdAt: '2026-11-01T00:00:00.000Z',
      updatedAt: '2026-11-01T00:00:00.000Z',
    }
    const ownedWorkspace = {
      workspaceId: 'ws-owned',
      path: '/Users/me/Boss Agent-租户工作区/tenant-a/owner-a/Boss Agent 默认工作区',
      title: 'Boss Agent 默认工作区',
      sessionIds: ['native-1', 'native-2'],
      createdAt: '2026-11-01T00:00:00.000Z',
      updatedAt: '2026-11-01T00:00:00.000Z',
    }
    const follow = (value: unknown) => filterStreamValue(
      value, undefined, ownedSessions, 'workspace/follow', ownedWorkspaces,
    )

    // baseline：外部工作区整实体消失；保留工作区内的外部会话 id 一并清除。
    const baseline = follow({
      type: 'baseline',
      value: {
        items: [foreignWorkspace, ownedWorkspace],
        archivedSessionIds: ['native-1', 'native-2'],
        pinnedSessionIds: ['native-2', 'native-1'],
      },
    })
    expect(baseline).toEqual({
      type: 'baseline',
      value: {
        items: [{ ...ownedWorkspace, sessionIds: ['native-1'] }],
        archivedSessionIds: ['native-1'],
        pinnedSessionIds: ['native-1'],
      },
    })
    expect(JSON.stringify(baseline)).not.toContain('ws-foreign')
    expect(JSON.stringify(baseline)).not.toContain('victim')
    expect(JSON.stringify(baseline)).not.toContain('其他 Principal')

    // upsert：外部工作区增量整帧丢弃；本人工作区增量保留并清洗会话列表。
    expect(follow({ type: 'upsert', workspace: foreignWorkspace })).toBeUndefined()
    expect(follow({ type: 'upsert', workspace: ownedWorkspace })).toEqual({
      type: 'upsert',
      workspace: { ...ownedWorkspace, sessionIds: ['native-1'] },
    })

    // remove：外部工作区删除帧不下发；本人工作区删除帧原样透传。
    expect(follow({ type: 'remove', workspaceId: 'ws-foreign' })).toBeUndefined()
    expect(follow({ type: 'remove', workspaceId: 'ws-owned' })).toEqual({
      type: 'remove', workspaceId: 'ws-owned',
    })

    // order：注册表顺序只保留本人工作区，相对顺序不变。
    expect(follow({ type: 'order', workspaceIds: ['ws-foreign', 'ws-owned', 'ws-foreign-2'] }))
      .toEqual({ type: 'order', workspaceIds: ['ws-owned'] })

    // archived/pinned：注册表级会话集合按本人会话过滤。
    expect(follow({ type: 'archived', archivedSessionIds: ['native-2', 'native-1'] })).toEqual({
      type: 'archived', archivedSessionIds: ['native-1'],
    })
    expect(follow({ type: 'pinned', pinnedSessionIds: ['native-1', 'native-2'] })).toEqual({
      type: 'pinned', pinnedSessionIds: ['native-1'],
    })

    // 未知判别帧 fail-closed：即使载荷携带外部工作区也不下发。
    expect(follow({ type: 'future-frame', workspace: foreignWorkspace })).toBeUndefined()
  })

  it('TEST-OMU-080: 缺省归属工作区集合时 workspace/follow 任何帧都不透工作区实体', () => {
    const frame = {
      type: 'baseline',
      value: {
        items: [{ workspaceId: 'ws-1', title: 'x', path: '/etc', sessionIds: [] }],
        archivedSessionIds: [],
        pinnedSessionIds: [],
      },
    }
    // 网关始终显式传集合；纯函数缺省值为空集，fail-closed 丢弃全部工作区实体。
    expect(filterStreamValue(frame, undefined, new Set(), 'workspace/follow')).toEqual({
      type: 'baseline',
      value: { items: [], archivedSessionIds: [], pinnedSessionIds: [] },
    })
  })

  /**
   * TEST-OMU-085（R3 R-3 纵深防御）：workspace/follow 帧契约保证载荷为对象。
   * 原始值/数组/null 无法按归属判别，旧实现原样透传等于放行未过滤载荷；
   * baseline 的非对象 .value 同口径 fail-closed 丢帧（调用方以 undefined 为丢弃信号）。
   */
  it('TEST-OMU-085: workspace/follow 非对象载荷与非对象 baseline.value 一律 fail-closed 丢帧', () => {
    const ownedSessions = new Set(['native-1'])
    const ownedWorkspaces = new Set(['ws-owned'])
    const follow = (value: unknown) => filterStreamValue(
      value, undefined, ownedSessions, 'workspace/follow', ownedWorkspaces,
    )
    for (const malformed of ['raw-string', 42, true, null, ['array-frame']]) {
      expect(follow(malformed), `畸形顶层帧应丢弃：${String(malformed)}`).toBeUndefined()
    }
    // null 原型对象本身是合法记录（isPlainRecord 接受），单独确认不被误拒。
    expect(follow({ ...Object.create(null), type: 'remove', workspaceId: 'ws-owned' }))
      .toEqual({ type: 'remove', workspaceId: 'ws-owned' })
    for (const malformedValue of ['raw-baseline', 42, null, ['array-baseline']]) {
      expect(follow({ type: 'baseline', value: malformedValue }),
        `畸形 baseline.value 应丢弃：${String(malformedValue)}`).toBeUndefined()
    }
    // 对照组：合法 baseline 仍正常过滤，证明未过度硬化。
    expect(follow({
      type: 'baseline',
      value: {
        items: [{ workspaceId: 'ws-owned', title: 't', path: '/p', sessionIds: ['native-1'] }],
        archivedSessionIds: [],
        pinnedSessionIds: [],
      },
    })).toEqual({
      type: 'baseline',
      value: {
        items: [{ workspaceId: 'ws-owned', title: 't', path: '/p', sessionIds: ['native-1'] }],
        archivedSessionIds: [],
        pinnedSessionIds: [],
      },
    })
  })

  it('preserves owned history snapshots and scoped frames without dropping projection values', () => {
    const owned = new Set(['native-1'])
    const snapshot = {
      type: 'snapshot',
      header: { sessionId: 'native-1' },
      cursor: 4,
      records: [],
      hasMore: false,
      projections: { asOfSeq: 4, values: { title: 'Owned history' } },
    }
    expect(filterStreamValue(snapshot, 'native-1', owned, 'session/follow')).toEqual(snapshot)
    const assistantFrame = { type: 'assistant-stream', frame: { revision: 1 } }
    expect(filterStreamValue(assistantFrame, 'native-1', owned, 'session/follow')).toEqual(assistantFrame)
    expect(filterStreamValue({
      ...snapshot, header: { sessionId: 'native-2' },
    }, 'native-1', owned, 'session/follow')).toBeUndefined()
  })

})

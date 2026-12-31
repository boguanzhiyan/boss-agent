import { describe, expect, it } from 'vitest'
import {
  modelErrorHint,
  NativeRpcError,
  deletePath,
  deriveKeyRef,
  getPath,
  hasPath,
  joinProviderDirectory,
  pathOps,
  setPath,
} from '../../plugins/boss-agent-web-ui/src/client/owner-native-settings.js'

describe('owner native settings helpers（方案 v1 利旧语义）', () => {
  it('deriveKeyRef 与原生 dsh-client-ui-settings-models 同款推导', () => {
    expect(deriveKeyRef('deepseek-official')).toBe('DEEPSEEK_OFFICIAL_API_KEY')
    expect(deriveKeyRef('minimax-cn')).toBe('MINIMAX_CN_API_KEY')
    expect(deriveKeyRef('openrouter')).toBe('OPENROUTER_API_KEY')
  })

  it('joinProviderDirectory：声明序在前，未声明活跃路由补后', () => {
    const rows = joinProviderDirectory(
      [{ id: 'zeta', name: 'Zeta' }, { id: 'alpha', name: 'Alpha' }],
      [
        { provider: 'alpha', displayName: 'Alpha', settingsNs: 'llm-alpha', settingsPath: ['providers', 'alpha'] },
        { provider: 'beta', displayName: 'Beta', settingsNs: 'llm-beta', settingsPath: ['providers', 'beta'] },
      ],
    )
    expect(rows.map(row => row.provider)).toEqual(['alpha', 'beta', 'zeta'])
    expect(rows[0]).toMatchObject({ active: true, settingsNs: 'llm-alpha' })
    expect(rows[2]).toMatchObject({ provider: 'zeta', displayName: 'Zeta', settingsNs: '', active: true })
  })

  it('pathOps：只对卡可见字段出 set/unset，未变更字段不出操作', () => {
    const ops = pathOps(['providers', 'p1'], { baseURL: 'https://a', models: [{ id: 'x' }] }, {
      baseURL: 'https://b',
      models: [{ id: 'x' }],
    })
    expect(ops).toEqual([{ op: 'set', path: ['providers', 'p1', 'baseURL'], value: 'https://b' }])
    const removal = pathOps(['p'], { baseURL: 'https://a', api: 'openai-completions' }, { baseURL: 'https://a' })
    expect(removal).toEqual([{ op: 'unset', path: ['p', 'api'] }])
  })

  it('setPath/deletePath/hasPath/getPath：不可变嵌套读写', () => {
    const original = { providers: { p1: { baseURL: 'https://a' } } }
    const next = setPath(original, ['providers', 'p1', 'baseURL'], 'https://b')
    expect(getPath(next, ['providers', 'p1', 'baseURL'])).toBe('https://b')
    // 不可变：原对象不被改动。
    expect(getPath(original, ['providers', 'p1', 'baseURL'])).toBe('https://a')
    const removed = deletePath(next, ['providers', 'p1', 'baseURL'])
    expect(hasPath(removed, ['providers', 'p1', 'baseURL'])).toBe(false)
    expect(hasPath(removed, ['providers', 'p1'])).toBe(true)
    expect(hasPath(next, ['providers', 'p1', 'baseURL'])).toBe(true)
  })
})

describe('model diagnostics', () => {
  it.each([
    ['native-http-401', '登录已过期'], ['native-rpc-admin-only', '联系管理员'],
    ['model-discovery-401', '密钥'], ['invalid_api_key', '密钥'], ['ModelNotOpen', '尚未开通'],
    ['403', '权限'], ['404', '模型 ID'], ['insufficient_quota', '余额'],
    ['429', '频繁'], ['ECONNRESET', '网络'], ['timeout', '网络'], ['unknown', '手动填写'],
  ])('explains %s without repeating the upstream message', (code, hint) => {
    const result = modelErrorHint(new NativeRpcError(code, 'redacted-test-secret'))
    expect(result).toContain(hint)
    expect(result).not.toContain('redacted-test-secret')
  })
  it('does not recommend model setup for unrelated conversation failures', () => {
    expect(modelErrorHint('other', 'conversation')).not.toContain('模型')
  })
})

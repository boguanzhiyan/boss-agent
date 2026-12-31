import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { resolveConfig } from '@boss-agent/boss-agent-supply-chain-tools'

describe('连接器凭证装配（T14）', () => {
  const originalEnv = { ...process.env }

  beforeEach(() => {
    delete process.env.BOSS_AGENT_CONNECTOR_INVENTORY_API_KEY
    process.env.NODE_ENV = 'test'
  })
  afterEach(() => {
    process.env = { ...originalEnv }
  })

  it('开发 Profile 显式允许时使用占位 key', () => {
    const cfg = resolveConfig({ baseUrl: 'http://127.0.0.1:9', allowDevCredentials: true })
    expect(cfg.apiKey).toBe('dev-mock-key')
  })

  it('生产环境即使指向 localhost 且无 key，也不按 host 自动降级', () => {
    process.env.NODE_ENV = 'production'
    expect(() => resolveConfig({ baseUrl: 'http://localhost:9', allowDevCredentials: true })).toThrow(/凭证/)
  })

  it('开发环境但未显式允许（allowDevCredentials 缺省）→ fail-loud', () => {
    expect(() => resolveConfig({ baseUrl: 'http://localhost:9' })).toThrow(/凭证/)
  })

  it('生产环境有环境变量 key 时使用真实 key', () => {
    process.env.NODE_ENV = 'production'
    process.env.BOSS_AGENT_CONNECTOR_INVENTORY_API_KEY = 'real-secret'
    const cfg = resolveConfig({ baseUrl: 'https://erp.example' })
    expect(cfg.apiKey).toBe('real-secret')
  })

  it('环境变量优先于开发占位 key', () => {
    process.env.BOSS_AGENT_CONNECTOR_INVENTORY_API_KEY = 'env-key'
    const cfg = resolveConfig({ baseUrl: 'http://127.0.0.1:9', allowDevCredentials: true })
    expect(cfg.apiKey).toBe('env-key')
  })
})

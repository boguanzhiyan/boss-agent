import { describe, expect, it } from 'vitest'
import { loadConfig, type OperationMode } from '@boss-agent/capability-api/lib/config.js'

const extras = { defaultDevAuditDbPath: '/tmp/boss-agent-default-dev.db' }

/**
 * 与 production-gate.test.ts 同口径的非 dev 常量（该模式下 dev 常量/占位凭证
 * 一律被拒，这里**不**为此放宽任何约束，只提供形态合法的值让用例聚焦
 * BOSS_AGENT_ADMIN_API 开关本身）。
 */
const SKELETON_BASE = {
  BOSS_AGENT_WORKBENCH_JWT_ISSUER: 'iss',
  BOSS_AGENT_WORKBENCH_JWT_AUDIENCE: 'aud',
  BOSS_AGENT_WORKBENCH_JWT_SECRET: 'skeleton-jwt-secret-aaaaaaaaaaaaaaaaaaaaaaaa',
  BOSS_AGENT_CONNECTOR_INVENTORY_BASE_URL: 'http://erp.example',
  BOSS_AGENT_CONNECTOR_INVENTORY_API_KEY: 'skeleton-connector-api-key-bbbbbbbbbbbb',
  BOSS_AGENT_AUDIT_DB_PATH: '/tmp/audit.db',
}

/**
 * development 下 mock 占位凭证需显式 allow（与 production-gate 同口径），
 * 否则 loadConfig 在到达开关判定前就抛 ConfigError——那不是本文件要测的。
 */
function env(overrides: Record<string, string> = {}, mode: OperationMode = 'development'): NodeJS.ProcessEnv {
  return {
    BOSS_AGENT_OPERATION_MODE: mode,
    ...(mode === 'development' ? { BOSS_AGENT_CONNECTOR_ALLOW_DEV_CREDENTIALS: 'true' } : {}),
    ...(mode === 'skeleton-acceptance' ? SKELETON_BASE : {}),
    ...overrides,
  }
}

describe('T3 管理面总开关（BOSS_AGENT_ADMIN_API）', () => {
  it('development 缺省不开（必须显式 on）', () => {
    const cfg = loadConfig(env(), extras)
    expect(cfg.adminApiEnabled).toBe(false)
    expect(cfg.adminApiIgnored).toBe(false)
  })

  it('development + BOSS_AGENT_ADMIN_API=on 才开启', () => {
    const cfg = loadConfig(env({ BOSS_AGENT_ADMIN_API: 'on' }), extras)
    expect(cfg.adminApiEnabled).toBe(true)
  })

  it('development 下其他值（yes/1/true）一律不开，避免拼写误用', () => {
    for (const v of ['1', 'true', 'yes', 'ON', 'off']) {
      expect(loadConfig(env({ BOSS_AGENT_ADMIN_API: v }), extras).adminApiEnabled).toBe(false)
    }
  })

  it('skeleton-acceptance 请求 on：不开启，记 ignored warning（securityLog 依据）', () => {
    const cfg = loadConfig(env({ BOSS_AGENT_ADMIN_API: 'on' }, 'skeleton-acceptance'), extras)
    expect(cfg.adminApiEnabled).toBe(false)
    expect(cfg.adminApiIgnored).toBe(true)
    expect(cfg.warnings.some((w) => w.includes('BOSS_AGENT_ADMIN_API'))).toBe(true)
  })

  it('skeleton-acceptance 未请求 on：不开启、不告警（无环境探测面）', () => {
    const cfg = loadConfig(env({}, 'skeleton-acceptance'))
    expect(cfg.adminApiEnabled).toBe(false)
    expect(cfg.adminApiIgnored).toBe(false)
    expect(cfg.warnings.some((w) => w.includes('BOSS_AGENT_ADMIN_API'))).toBe(false)
  })
})

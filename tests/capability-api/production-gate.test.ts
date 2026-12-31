import { describe, expect, it } from 'vitest'
import { ConfigError, loadConfig, type OperationMode } from '@boss-agent/capability-api/lib/config.js'

const extras = { defaultDevAuditDbPath: '/tmp/boss-agent-default-dev.db' }
const LONG_SECRET = 'skeleton-jwt-secret-aaaaaaaaaaaaaaaaaaaaaaaa'
const LONG_KEY = 'skeleton-connector-api-key-bbbbbbbbbbbb'

function env(overrides: Record<string, string> = {}, mode: OperationMode = 'development'): NodeJS.ProcessEnv {
  return { BOSS_AGENT_OPERATION_MODE: mode, ...overrides }
}

describe('loadConfig 三模式门禁', () => {
  it('production：一期代码不可进入，报错列出 M4b 门槛', () => {
    expect(() => loadConfig(env({}, 'production'), extras)).toThrow(/M4b/)
    try {
      loadConfig(env({}, 'production'), extras)
      throw new Error('必须拒绝')
    } catch (e) {
      expect(e).toBeInstanceOf(ConfigError)
    }
  })

  it('未设置 BOSS_AGENT_OPERATION_MODE：拒绝启动（无安全默认值，防止漏配落到 dev 密钥）', () => {
    expect(() => loadConfig({}, extras)).toThrow(/显式设置 BOSS_AGENT_OPERATION_MODE/)
  })

  it('非法 mode 拒绝', () => {
    expect(() => loadConfig({ BOSS_AGENT_OPERATION_MODE: 'staging' }, extras)).toThrow(ConfigError)
  })

  it('development：零配置可用（内置 JWT 密钥、mock url 占位凭证需显式 allow）', () => {
    expect(() => loadConfig(env(), extras)).toThrow(/BOSS_AGENT_CONNECTOR_INVENTORY_API_KEY/)
    const config = loadConfig(
      env({ BOSS_AGENT_CONNECTOR_ALLOW_DEV_CREDENTIALS: 'true' }),
      extras,
    )
    expect(config.mode).toBe('development')
    expect(config.connector.apiKey).toBe('dev-mock-key')
    expect(config.jwtKeys.k1!.alg).toBe('HS256')
    expect(config.warnings.length).toBeGreaterThan(0)
    expect(config.auditDbPath).toBe(extras.defaultDevAuditDbPath)
  })

  it('skeleton-acceptance：缺任一必填项一次性报告；dev 常量/占位凭证一律拒绝', () => {
    try {
      loadConfig(env({}, 'skeleton-acceptance'), extras)
      throw new Error('必须拒绝')
    } catch (e) {
      expect(e).toBeInstanceOf(ConfigError)
      const problems = (e as ConfigError).problems.join('\n')
      expect(problems).toMatch(/BOSS_AGENT_WORKBENCH_JWT_ISSUER/)
      expect(problems).toMatch(/BOSS_AGENT_WORKBENCH_JWT_KEYS|BOSS_AGENT_WORKBENCH_JWT_SECRET/)
      expect(problems).toMatch(/BOSS_AGENT_CONNECTOR_INVENTORY_BASE_URL/)
      expect(problems).toMatch(/BOSS_AGENT_CONNECTOR_INVENTORY_API_KEY/)
      expect(problems).toMatch(/BOSS_AGENT_AUDIT_DB_PATH/)
    }
  })

  it('skeleton：使用 dev JWT 常量 / dev-mock-key / allowDevCredentials 均拒绝', () => {
    const base = {
      BOSS_AGENT_WORKBENCH_JWT_ISSUER: 'iss',
      BOSS_AGENT_WORKBENCH_JWT_AUDIENCE: 'aud',
      BOSS_AGENT_WORKBENCH_JWT_SECRET: 'dev-workbench-jwt-secret-0123456789abcdef',
      BOSS_AGENT_CONNECTOR_INVENTORY_BASE_URL: 'http://erp.example',
      BOSS_AGENT_CONNECTOR_INVENTORY_API_KEY: LONG_KEY,
      BOSS_AGENT_AUDIT_DB_PATH: '/tmp/audit.db',
    }
    expect(() => loadConfig(env(base, 'skeleton-acceptance'), extras)).toThrow(/开发内置常量/)

    expect(
      () =>
        loadConfig(
          env({ ...base, BOSS_AGENT_WORKBENCH_JWT_SECRET: LONG_SECRET, BOSS_AGENT_CONNECTOR_INVENTORY_API_KEY: 'dev-mock-key' }, 'skeleton-acceptance'),
          extras,
        ),
    ).toThrow(/dev-mock-key/)

    expect(
      () =>
        loadConfig(
          env({ ...base, BOSS_AGENT_WORKBENCH_JWT_SECRET: LONG_SECRET, BOSS_AGENT_CONNECTOR_ALLOW_DEV_CREDENTIALS: 'true' }, 'skeleton-acceptance'),
          extras,
        ),
    ).toThrow(/ALLOW_DEV_CREDENTIALS/)
  })

  it('skeleton：HS256 正式密钥 + RS256 PEM 混合 kid 配置通过', () => {
    const pem = `-----BEGIN PUBLIC KEY-----
MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAtest
-----END PUBLIC KEY-----`
    const keys = JSON.stringify({
      k1: { alg: 'HS256', secret: LONG_SECRET },
      rk1: { alg: 'RS256', publicKey: pem },
    })
    const config = loadConfig(
      env(
        {
          BOSS_AGENT_WORKBENCH_JWT_ISSUER: 'iss',
          BOSS_AGENT_WORKBENCH_JWT_AUDIENCE: 'aud',
          BOSS_AGENT_WORKBENCH_JWT_KEYS: keys,
          BOSS_AGENT_CONNECTOR_INVENTORY_BASE_URL: 'http://erp.example',
          BOSS_AGENT_CONNECTOR_INVENTORY_API_KEY: LONG_KEY,
          BOSS_AGENT_AUDIT_DB_PATH: '/tmp/audit.db',
        },
        'skeleton-acceptance',
      ),
      extras,
    )
    expect(Object.keys(config.jwtKeys).sort()).toEqual(['k1', 'rk1'])
  })

  it('未实现的 provider / 非法 JSON / 短密钥 / 坏 keySpec 都报具体问题', () => {
    const good = {
      BOSS_AGENT_WORKBENCH_JWT_ISSUER: 'iss',
      BOSS_AGENT_WORKBENCH_JWT_AUDIENCE: 'aud',
      BOSS_AGENT_WORKBENCH_JWT_SECRET: LONG_SECRET,
      BOSS_AGENT_CONNECTOR_INVENTORY_BASE_URL: 'http://erp.example',
      BOSS_AGENT_CONNECTOR_INVENTORY_API_KEY: LONG_KEY,
      BOSS_AGENT_AUDIT_DB_PATH: '/tmp/audit.db',
    }
    expect(() => loadConfig(env({ ...good, BOSS_AGENT_AUTHN_PROVIDER: 'oidc' }, 'skeleton-acceptance'), extras)).toThrow(/尚未实现/)
    expect(() => loadConfig(env({ ...good, BOSS_AGENT_WORKBENCH_JWT_KEYS: '{bad', BOSS_AGENT_WORKBENCH_JWT_SECRET: '' }, 'skeleton-acceptance'), extras)).toThrow(/不是合法 JSON/)
    expect(() => loadConfig(env({ ...good, BOSS_AGENT_WORKBENCH_JWT_SECRET: 'short' }, 'skeleton-acceptance'), extras)).toThrow(/32 字节/)
    expect(
      () =>
        loadConfig(
          env({ ...good, BOSS_AGENT_WORKBENCH_JWT_KEYS: JSON.stringify({ x: { alg: 'ES256' } }), BOSS_AGENT_WORKBENCH_JWT_SECRET: '' }, 'skeleton-acceptance'),
          extras,
        ),
    ).toThrow(/HS256\/RS256\/EdDSA/)
  })
})

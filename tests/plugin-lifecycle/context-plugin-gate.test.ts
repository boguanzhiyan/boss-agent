import { Context } from '@deepseek-ai/cordis'
import { describe, expect, it } from 'vitest'
import { BOSS_AGENT_SERVICE_KEY, type CallerContext } from '@boss-agent/contracts'
import * as ContextPlugin from '@boss-agent/boss-agent-context-plugin'

const devCaller: CallerContext = {
  subject: 'dev-user',
  tenant: 't-dev',
  dataScopes: ['F01'],
  permissions: ['stock:read'],
  source: 'development-config',
}

describe('boss-agent-context-plugin 生产装配门禁', () => {
  it('rejectDevelopmentCaller=true 且配置开发身份：apply 直接抛错（装配期 fail-loud）', () => {
    const ctx = new Context()
    expect(() => ContextPlugin.apply(ctx, { rejectDevelopmentCaller: true, developmentCaller: devCaller })).toThrow(
      /rejectDevelopmentCaller/,
    )
  })

  it('rejectDevelopmentCaller=true 但未配置开发身份：正常启动', () => {
    const ctx = new Context()
    const registry = ContextPlugin.apply(ctx, { rejectDevelopmentCaller: true })
    expect(registry).toBeDefined()
    expect(ctx.get(BOSS_AGENT_SERVICE_KEY.callerContext)).toBe(registry)
  })

  it('缺省（不传开关）：配置开发身份仍可用，开发 profile 行为不变', () => {
    const ctx = new Context()
    expect(() => ContextPlugin.apply(ctx, { developmentCaller: devCaller })).not.toThrow()
  })
})

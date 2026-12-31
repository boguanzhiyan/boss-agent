import { describe, expect, it } from 'vitest'
import { BOSS_AGENT_TOOL, type CallerContext } from '@boss-agent/contracts'
import { GovernanceService } from '@boss-agent/governance'

function caller(overrides: Partial<CallerContext> = {}): CallerContext {
  return {
    subject: 'emp-1',
    tenant: 't-dev',
    dataScopes: ['F01'],
    permissions: ['stock:read'],
    source: 'trusted-entry',
    ...overrides,
  }
}

const stockArgs = { plant: 'F01', materialCode: 'M-1001' }

describe('GovernanceService source 强校验', () => {
  it('白名单含 trusted-entry：trusted-entry 放行', () => {
    const decision = new GovernanceService({ allowedSources: ['trusted-entry'] }).authorize({
      caller: caller(),
      toolName: BOSS_AGENT_TOOL.queryStock,
      arguments: stockArgs,
    })
    expect(decision).toMatchObject({ permitted: true })
  })

  it('白名单不含 development-config：开发身份被拒为 untrusted-source', () => {
    const decision = new GovernanceService({ allowedSources: ['trusted-entry'] }).authorize({
      caller: caller({ source: 'development-config' }),
      toolName: BOSS_AGENT_TOOL.queryStock,
      arguments: stockArgs,
    })
    expect(decision.permitted).toBe(false)
    if (!decision.permitted) expect(decision.code).toBe('untrusted-source')
  })

  it('缺身份仍判 missing-identity，优先于 source 校验', () => {
    const decision = new GovernanceService({ allowedSources: ['trusted-entry'] }).authorize({
      caller: undefined,
      toolName: BOSS_AGENT_TOOL.queryStock,
      arguments: stockArgs,
    })
    expect(decision.permitted).toBe(false)
    if (!decision.permitted) expect(decision.code).toBe('missing-identity')
  })

  it('不传 allowedSources：两类 source 均允许（开发 profile 回归保护）', () => {
    const governance = new GovernanceService()
    for (const source of ['trusted-entry', 'development-config'] as const) {
      const decision = governance.authorize({
        caller: caller({ source }),
        toolName: BOSS_AGENT_TOOL.queryStock,
        arguments: stockArgs,
      })
      expect(decision).toMatchObject({ permitted: true })
    }
  })

  it('untrusted-source 之后不做资源判定：越工厂身份先撞 source 关', () => {
    const decision = new GovernanceService({ allowedSources: ['trusted-entry'] }).authorize({
      caller: caller({ source: 'development-config', dataScopes: ['F99'] }),
      toolName: BOSS_AGENT_TOOL.queryStock,
      arguments: { plant: 'F99', materialCode: 'M-1001' },
    })
    if (decision.permitted) throw new Error('必须拒绝')
    expect(decision.code).toBe('untrusted-source')
  })
})

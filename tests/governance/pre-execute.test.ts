import { describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import { BossAgentCapabilityService } from '@boss-agent/capabilities'
import { BOSS_AGENT_TOOL, type CallerContext } from '@boss-agent/contracts'
import * as ContextPlugin from '@boss-agent/boss-agent-context-plugin'
import * as PolicyPlugin from '@boss-agent/boss-agent-policy-plugin'
import * as BusinessPlugin from '@boss-agent/boss-agent-business-tools'

const signal = new AbortController().signal

const allowedCaller: CallerContext = {
  subject: 'u-allowed',
  tenant: 't-dev',
  dataScopes: ['CN-NORTH', 'CN-EAST'],
  permissions: ['region:read'],
  source: 'trusted-entry',
}

const southOnlyCaller: CallerContext = {
  subject: 'u-south',
  tenant: 't-dev',
  dataScopes: ['CN-SOUTH'],
  permissions: ['region:read'],
  source: 'trusted-entry',
}

async function mountBossAgent(): Promise<Context> {
  const ctx = new Context()
  await ctx.plugin(SystemPrompt, {})
  await ctx.plugin(ToolRuntime)
  ContextPlugin.apply(ctx, {})
  PolicyPlugin.apply(ctx)
  BusinessPlugin.apply(ctx)
  return ctx
}

function run(
  ctx: Context,
  registry: ReturnType<typeof ContextPlugin.apply>,
  caller: CallerContext | undefined,
  name: string,
  callArgs: Record<string, unknown> = {},
  sequence = 0,
) {
  const invocation = () =>
    ctx.tools.execute({
      signal,
      callId: ToolCallId(`call-${name}-${sequence}-${String(Math.random()).slice(2, 8)}`),
      name,
      arguments: callArgs,
    })
  if (caller === undefined) return invocation()
  return registry.withCaller(caller, invocation)
}

describe('阶段二验收：pre-execute 治理闭环（真实 ToolRuntime 执行链）', () => {
  it('验收 1：授权主体读取其范围内区域', async () => {
    const local = await mountBossAgent()
    const reg = local.get('bossAgentCallerContext') as ReturnType<typeof ContextPlugin.apply>
    const result = await run(local, reg, allowedCaller, BOSS_AGENT_TOOL.listReadableRegions)
    expect(result.isError).toBe(false)
    expect(JSON.stringify(result.content)).toContain('CN-NORTH')
    expect(JSON.stringify(result.content)).toContain('CN-EAST')
    expect(JSON.stringify(result.content)).not.toContain('CN-SOUTH')
  })

  it('验收 2：越权访问华南被拒绝，业务函数调用次数为 0', async () => {
    const local = await mountBossAgent()
    const reg = local.get('bossAgentCallerContext') as ReturnType<typeof ContextPlugin.apply>
    const describeSpy = vi.spyOn(BossAgentCapabilityService.prototype, 'describeRegion')
    const result = await run(local, reg, allowedCaller, BOSS_AGENT_TOOL.describeRegion, { code: 'CN-SOUTH' })
    expect(result.isError).toBe(true)
    expect(JSON.stringify(result.content)).toContain('无权访问区域 CN-SOUTH')
    expect(describeSpy).not.toHaveBeenCalled()
    describeSpy.mockRestore()
  })

  it('验收 3：身份缺失 fail-closed，业务函数调用次数为 0', async () => {
    const local = await mountBossAgent()
    const reg = local.get('bossAgentCallerContext') as ReturnType<typeof ContextPlugin.apply>
    const describeSpy = vi.spyOn(BossAgentCapabilityService.prototype, 'describeRegion')
    const result = await run(local, reg, undefined, BOSS_AGENT_TOOL.describeRegion, { code: 'CN-NORTH' })
    expect(result.isError).toBe(true)
    expect(JSON.stringify(result.content)).toContain('缺少可信调用主体')
    expect(describeSpy).not.toHaveBeenCalled()
    describeSpy.mockRestore()
  })

  it('验收 4：治理解析异常时拒绝执行，不降级放行', async () => {
    const local = await mountBossAgent()
    const reg = local.get('bossAgentCallerContext') as ReturnType<typeof ContextPlugin.apply>
    vi.spyOn(reg, 'resolve').mockImplementation(() => {
      throw new Error('identity backend down')
    })
    const result = await run(local, reg, allowedCaller, BOSS_AGENT_TOOL.listReadableRegions)
    expect(result.isError).toBe(true)
    expect(JSON.stringify(result.content)).toContain('治理服务不可用')
  })

  it('验收 4b：策略表外工具即使有身份也被拒绝', async () => {
    const local = await mountBossAgent()
    const reg = local.get('bossAgentCallerContext') as ReturnType<typeof ContextPlugin.apply>
    local.tools.register({
      name: 'dangerous_side_effect',
      description: 'not in Boss Agent governance policy',
      parameters: {},
      output: { schema: { type: 'string' }, render: () => [{ type: 'text', text: 'ran' }] },
      async execute() {
        return 'ran'
      },
    } as never)
    const result = await run(local, reg, allowedCaller, 'dangerous_side_effect')
    expect(result.isError).toBe(true)
    expect(JSON.stringify(result.content)).toContain('不在 Boss Agent 治理策略内')
  })

  it('验收 5a：拒绝后重试仍受治理约束（两次拒绝，业务函数 0 次）', async () => {
    const local = await mountBossAgent()
    const reg = local.get('bossAgentCallerContext') as ReturnType<typeof ContextPlugin.apply>
    const describeSpy = vi.spyOn(BossAgentCapabilityService.prototype, 'describeRegion')
    const first = await run(local, reg, allowedCaller, BOSS_AGENT_TOOL.describeRegion, { code: 'CN-SOUTH' }, 1)
    const second = await run(local, reg, allowedCaller, BOSS_AGENT_TOOL.describeRegion, { code: 'CN-SOUTH' }, 2)
    expect(first.isError).toBe(true)
    expect(second.isError).toBe(true)
    expect(describeSpy).not.toHaveBeenCalled()
    describeSpy.mockRestore()
  })

  it('验收 5b：多主体并发不串用身份（ALS 请求级隔离）', async () => {
    const local = await mountBossAgent()
    const reg = local.get('bossAgentCallerContext') as ReturnType<typeof ContextPlugin.apply>
    const [northList, southDescribe, northDenied, southListScoped] = await Promise.all([
      run(local, reg, allowedCaller, BOSS_AGENT_TOOL.listReadableRegions, {}, 1),
      run(local, reg, southOnlyCaller, BOSS_AGENT_TOOL.describeRegion, { code: 'CN-SOUTH' }, 2),
      run(local, reg, southOnlyCaller, BOSS_AGENT_TOOL.describeRegion, { code: 'CN-NORTH' }, 3),
      run(local, reg, southOnlyCaller, BOSS_AGENT_TOOL.listReadableRegions, {}, 4),
    ])
    expect(northList.isError).toBe(false)
    expect(JSON.stringify(northList.content)).toContain('CN-NORTH')
    expect(southDescribe.isError).toBe(false)
    expect(JSON.stringify(southDescribe.content)).toContain('华南')
    expect(northDenied.isError).toBe(true)
    expect(JSON.stringify(northDenied.content)).toContain('无权访问区域 CN-NORTH')
    expect(JSON.stringify(southListScoped.content)).toContain('CN-SOUTH')
    expect(JSON.stringify(southListScoped.content)).not.toContain('CN-NORTH')
  })

  it('验收 5c：身份绑定可显式解绑，clear 后不残留旧身份', async () => {
    const local = await mountBossAgent()
    const registryInstance = local.get('bossAgentCallerContext') as {
      bind: (s: string, c: CallerContext) => () => void
      resolve: (s?: string) => CallerContext | undefined
      clear: () => void
      size: number
    }
    const unbind = registryInstance.bind('session-z', allowedCaller)
    registryInstance.bind('session-y', southOnlyCaller)
    expect(registryInstance.size).toBe(2)
    expect(registryInstance.resolve('session-z')).toBe(allowedCaller)
    unbind()
    expect(registryInstance.resolve('session-z')).toBeUndefined()
    expect(registryInstance.resolve('session-y')).toBe(southOnlyCaller)
    registryInstance.clear()
    expect(registryInstance.size).toBe(0)
    expect(registryInstance.resolve('session-y')).toBeUndefined()
  })
})

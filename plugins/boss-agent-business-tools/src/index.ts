import type { Context } from '@deepseek-ai/cordis'
import { defineTool, type ToolRunContext } from '@deepseek-ai/dsh-tools'
import { BossAgentCapabilityService, ScopeViolationError } from '@boss-agent/capabilities'
import { BOSS_AGENT_SERVICE_KEY } from '@boss-agent/contracts'
import type { CallerContextRegistry } from '@boss-agent/identity'

export const name = 'boss-agent-business-tools'
export const inject = ['tools']

function ok(summary: string, facts: Record<string, unknown>, next: string[]): string {
  return JSON.stringify({ ok: true, summary, facts, next })
}

function toolError(code: string, summary: string, next: string): Error {
  return new Error(JSON.stringify({
    __bossAgentError: true,
    ok: false,
    error: { code, summary, reason: summary, next, retry: false },
  }))
}

/**
 * Boss Agent 业务 Tool 插件（阶段二）。
 *
 * pre-execute 屏障负责拦截未授权调用；业务执行时仍独立解析可信主体并按
 * dataScopes 过滤数据——业务服务自带第二道关，不把安全建立在插件一定在场。
 */
export function apply(ctx: Context): void {
  const service = new BossAgentCapabilityService()

  function resolveCaller(exec: ToolRunContext) {
    const registry = ctx.get(BOSS_AGENT_SERVICE_KEY.callerContext) as CallerContextRegistry | undefined
    const caller = registry?.resolve(exec.agent?.session?.id)
    if (caller === undefined) throw toolError('identity-unavailable', '缺少可信调用主体，业务查询被拒绝。', '重新打开当前会话后再试；问题持续时联系 Owner。')
    return caller
  }

  ctx.effect(() =>
    ctx.tools.register(
      defineTool({
        name: 'boss_agent_list_readable_regions',
        description:
          'Boss Agent 只读业务查询：列出当前调用主体数据范围内允许查询的区域。无参数，不产生副作用。',
        parameters: {},
        output: {
          schema: { type: 'string' },
          render: (_args, value) => [{ type: 'text', text: value }],
        },
        async execute(_args, exec) {
          const caller = resolveCaller(exec)
          const regions = service.listReadableRegions(caller.dataScopes)
          return ok(
            `当前账号有 ${regions.length} 个可查询区域。`,
            { subject: caller.subject, tenant: caller.tenant, regions },
            ['只在这些区域范围内回答业务问题；不要推断范围外的数据。'],
          )
        },
      }),
    ),
  )

  ctx.effect(() =>
    ctx.tools.register(
      defineTool({
        name: 'boss_agent_describe_region',
        description: 'Boss Agent 只读业务查询：按区域代码获取单个区域信息。需要该区域在调用主体数据范围内。',
        parameters: {
          code: { type: 'string', required: true, description: '区域代码，如 CN-NORTH' },
        },
        output: {
          schema: { type: 'string' },
          render: (_args, value) => [{ type: 'text', text: value }],
        },
        async execute(args, exec) {
          const caller = resolveCaller(exec)
          try {
            const region = service.describeRegion(caller.dataScopes, args.code)
            return ok(
              `已查询区域「${region.name}」，` + (region.readonlyEnabled ? '当前只读开放。' : '当前未开放只读查询。'),
              { region },
              region.readonlyEnabled
                ? ['按返回字段回答，不要推断范围外的数据。']
                : ['说明该区域当前不可查询，并联系 Owner 检查授权。'],
            )
          } catch (error) {
            if (error instanceof ScopeViolationError) {
              throw toolError('permission-denied', '当前账号无权查询这个区域。', '请 Owner 检查数据范围授权；不要换区域代码探测。')
            }
            throw toolError('region-query-failed', '区域信息查询未完成。', '核对区域代码后重试；问题持续时联系 Owner。')
          }
        },
      }),
    ),
  )
}

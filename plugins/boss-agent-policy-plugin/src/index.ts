import type { Context } from '@deepseek-ai/cordis'
import type { PreToolDecision, ToolExecution } from '@deepseek-ai/dsh-tools'
import {
  BOSS_AGENT_SERVICE_KEY,
  type CallerContext,
  type CallerSource,
} from '@boss-agent/contracts'
import { GovernanceService } from '@boss-agent/governance'
import type { CallerContextRegistry } from '@boss-agent/identity'

export const name = 'boss-agent-policy-plugin'
export const inject = ['tools']

export interface Config {
  /**
   * 身份来源白名单；不传 = 不限制（开发 profile 现状）。
   * 生产/骨架验收装配传 ['trusted-entry']，development-config 身份被拒。
   */
  readonly allowedSources?: readonly CallerSource[]
}

/**
 * Boss Agent 执行前治理插件：挂载 tools/pre-execute 屏障。
 *
 * 只做桥接——从 Harness 执行对象取标识，从 Boss Agent 身份注册表取可信主体，
 * 授权规则全部在 @boss-agent/governance。任何异常（含治理服务不可用）一律拒绝。
 */
export function apply(ctx: Context, config: Config = {}): void {
  const governance = new GovernanceService(config)

  ctx.effect(() =>
    ctx.on(
      'tools/pre-execute',
      async (exec: ToolExecution, next: () => Promise<PreToolDecision>): Promise<PreToolDecision> => {
        try {
          const registry = ctx.get(BOSS_AGENT_SERVICE_KEY.callerContext) as CallerContextRegistry | undefined
          const caller: CallerContext | undefined = registry?.resolve(exec.agent?.session?.id)
          const decision = governance.authorize({
            caller,
            toolName: exec.name,
            arguments: (exec.arguments ?? {}) as Record<string, unknown>,
          })
          if (decision.permitted) {
            ctx.logger?.info?.(`[${name}] allow ${exec.name} for ${caller?.subject ?? '<unknown>'}`)
            return next()
          }
          ctx.logger?.warn?.(`[${name}] deny ${exec.name}: ${decision.code} ${decision.reason}`)
          return { kind: 'deny', reason: decision.reason, info: { name: decision.code, code: decision.code } }
        } catch (error) {
          const reason = error instanceof Error ? error.message : String(error)
          ctx.logger?.error?.(`[${name}] governance unavailable for ${exec.name}: ${reason}`)
          return { kind: 'deny', reason: `治理服务不可用，拒绝执行：${reason}`, info: { name: 'governance-unavailable', code: 'governance-unavailable' } }
        }
      },
    ),
  )
}

import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-agent-loop'
import { BOSS_AGENT_SERVICE_KEY, type CallerContext } from '@boss-agent/contracts'
import { CallerContextRegistry } from '@boss-agent/identity'

export const name = 'boss-agent-context-plugin'

export interface Config {
  /**
   * DEVELOPMENT ONLY：启动时注入的演示主体（agent/created 时绑定到会话）。
   * 生产环境必须留空，主体只能来自可信入口；禁止由模型参数或用户字段构造。
   * 本插件刻意不导出 Config schema：该字段是开发期裸 JSON，Loader 对无 schema
   * 插件的额外字段不予拒绝；生产配置由可信入口在代码中显式建立。
   */
  developmentCaller?: CallerContext
  /**
   * 生产装配置 true：一旦配置了 developmentCaller，apply 直接抛错，
   * 把"生产出现 development-config 身份"拦截在装配期（fail-loud）。
   */
  rejectDevelopmentCaller?: boolean
}

/**
 * Boss Agent 上下文插件：提供调用主体注册表，并在会话创建时绑定可信身份。
 * 身份生命周期按会话隔离，插件卸载时清理全部绑定。
 */
export function apply(ctx: Context, config: Config): CallerContextRegistry {
  if (config.rejectDevelopmentCaller === true && config.developmentCaller !== undefined) {
    throw new Error(`${name}: 生产装配禁止配置 developmentCaller（rejectDevelopmentCaller=true）`)
  }
  const registry = new CallerContextRegistry()
  const disposeService = ctx.provide(BOSS_AGENT_SERVICE_KEY.callerContext, registry)

  if (config.developmentCaller !== undefined) {
    if (config.developmentCaller.source !== 'development-config') {
      throw new Error(`${name}: developmentCaller.source 必须为 development-config`)
    }
    const disposables: Array<() => void> = []
    ctx.on('agent/created', async function (payload) {
      disposables.push(registry.bind(payload.agent.session.id, config.developmentCaller!))
    })
    ctx.effect(() => () => {
      for (const dispose of disposables) dispose()
      disposables.length = 0
    })
    ctx.logger?.warn(`[${name}] developmentCaller 已启用（仅限开发环境）：${config.developmentCaller.subject}`)
  }

  ctx.effect(() => () => {
    registry.clear()
    disposeService()
  })

  return registry
}

import { AsyncLocalStorage } from 'node:async_hooks'
import type { CallerContext } from '@boss-agent/contracts'

/**
 * 调用主体注册表：按会话绑定 + 请求级 AsyncLocalStorage 双通道。
 *
 * 生命周期约束：
 * - 不使用跨请求共享的可变"当前用户"变量；会话绑定必须显式 unbind。
 * - withCaller 仅在其回调的异步连续区内有效，退出即清除。
 * - resolve 找不到主体时返回 undefined，由治理层 fail-closed。
 */
export class CallerContextRegistry {
  private readonly bySession = new Map<string, CallerContext>()
  private readonly als = new AsyncLocalStorage<CallerContext>()

  /** 绑定主体到会话（如 agent/created 时），返回解绑函数。 */
  bind(sessionId: string, caller: CallerContext): () => void {
    this.bySession.set(sessionId, caller)
    return () => this.unbind(sessionId, caller)
  }

  private unbind(sessionId: string, caller: CallerContext): void {
    if (this.bySession.get(sessionId) === caller) this.bySession.delete(sessionId)
  }

  /** 编程式入口（如未来 capability-api）的请求级身份通道。 */
  withCaller<T>(caller: CallerContext, fn: () => Promise<T>): Promise<T> {
    return this.als.run(caller, fn)
  }

  /** 解析当前调用主体：请求级通道优先，其次会话绑定；均无则 undefined。 */
  resolve(sessionId?: string): CallerContext | undefined {
    return this.als.getStore() ?? (sessionId === undefined ? undefined : this.bySession.get(sessionId))
  }

  /** 插件卸载/清理时移除全部绑定。 */
  clear(): void {
    this.bySession.clear()
  }

  get size(): number {
    return this.bySession.size
  }
}

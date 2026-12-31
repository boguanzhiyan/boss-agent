/* useConditionalPoll（W5.2）：「存在进行中状态才轮询」的轻量自刷新 hook。
 *
 * 抽取自 Tab 2 知识资产的两处既有模式（文档列表 3s 轮询 + 详情任务历史
 * 3s 轮询）——同一模式原为两份 useEffect 复制。语义保持不变：
 * - pending 为 false 时不排定时器（无后台定时器常驻）；
 * - pending 翻转或依赖变化时，先清旧定时器再排新的（3s 后回调）。
 * 轮询间隔 3000ms 与视觉原型/既有契约一致（测试断言 3e3|3000）。
 */
import { useEffect, type DependencyList } from 'react'

const POLL_INTERVAL_MS = 3000

export function useConditionalPoll(pending: boolean, refresh: () => void, deps: DependencyList): void {
  useEffect(() => {
    if (!pending) return
    const timer = setTimeout(refresh, POLL_INTERVAL_MS)
    return () => clearTimeout(timer)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pending, ...deps])
}

/**
 * 可注入调度器：生产用真实定时器，测试用虚拟队列实现确定性。
 */
export interface Scheduler {
  now(): number
  /** 在 ms 后触发的 AbortSignal；可被 parent 联动取消。 */
  timeoutSignal(ms: number, parent: AbortSignal): AbortSignal
  sleep(ms: number, signal: AbortSignal): Promise<void>
}

export const realScheduler: Scheduler = {
  now: () => Date.now(),
  timeoutSignal(ms, parent) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(new Error('attempt-timeout')), ms)
    if (typeof timer.unref === 'function') timer.unref()
    if (parent.aborted) controller.abort(parent.reason)
    parent.addEventListener('abort', () => controller.abort(parent.reason), { once: true })
    return controller.signal
  },
  sleep(ms, signal) {
    return new Promise<void>((resolve, reject) => {
      if (signal.aborted) return reject(signal.reason ?? new Error('aborted'))
      const timer = setTimeout(resolve, ms)
      if (typeof timer.unref === 'function') timer.unref()
      signal.addEventListener(
        'abort',
        () => {
          clearTimeout(timer)
          reject(signal.reason ?? new Error('aborted'))
        },
        { once: true },
      )
    })
  },
}

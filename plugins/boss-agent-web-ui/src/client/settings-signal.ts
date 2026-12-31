/** Owner 设置弹窗打开信号。
 *
 * 保留给侧栏账户组件内部使用；企业系统接入已统一走 Boss Agent 对话，
 * 产品页不再通过此信号打开旧管理表单。 */
const listeners = new Set<() => void>()
let counter = 0

export function subscribeSettingsOpen(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

export function settingsOpenCount(): number {
  return counter
}

export function requestModelSettings(): void {
  counter += 1
  for (const listener of [...listeners]) listener()
}

export const requestSettingsOpen = requestModelSettings

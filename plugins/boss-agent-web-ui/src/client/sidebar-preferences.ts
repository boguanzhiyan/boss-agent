/** Owner 侧栏的会话内视觉偏好。只处理菜单顺序，不含身份或授权信息。 */

/** 把未记录的新菜单置顶，避免新增入口因旧顺序被隐藏在末尾。 */
export function applyMenuOrder<T extends { readonly key: string }>(
  menus: readonly T[],
  savedOrder: readonly string[],
): T[] {
  if (savedOrder.length === 0) return [...menus]
  const ranks = new Map(savedOrder.map((key, index) => [key, index]))
  return [...menus].sort((a, b) => {
    const aRank = ranks.get(a.key)
    const bRank = ranks.get(b.key)
    if (aRank === undefined && bRank === undefined) return 0
    if (aRank === undefined) return -1
    if (bRank === undefined) return 1
    return aRank - bRank
  })
}

/** 把同一列表中的菜单从 fromKey 移到 toKey。 */
export function reorderMenu<T extends { readonly key: string }>(
  menus: readonly T[],
  fromKey: string,
  toKey: string,
): T[] {
  const from = menus.findIndex(item => item.key === fromKey)
  const to = menus.findIndex(item => item.key === toKey)
  if (from === -1 || to === -1 || from === to) return [...menus]
  const next = [...menus]
  const [moved] = next.splice(from, 1)
  next.splice(to, 0, moved)
  return next
}

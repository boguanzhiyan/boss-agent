import type { OwnerProductData } from './product-types.js'

export function overviewData(data: OwnerProductData, days: number, now = new Date()) {
  const experts = data.employees.filter(e => e.status === 'published' && e.employeeId !== 'ai-butler')
  const capabilities = new Map<string, Set<string>>()
  for (const expert of experts) {
    for (const kind of ['skills', 'tools'] as const) {
      for (const name of expert[kind]) {
        const key = (kind === 'skills' ? '技能 · ' : '工具 · ') + name
        const names = capabilities.get(key) ?? new Set<string>()
        names.add(expert.name)
        capabilities.set(key, names)
      }
    }
  }
  const start = new Date(now)
  start.setHours(0, 0, 0, 0)
  start.setDate(start.getDate() - days + 1)
  const all = [...data.butler.tasks].sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))
  // 验收通过时服务端将任务置为 done 并更新 updatedAt。
  const delivered = all.filter(t => t.status === 'done')
  return {
    experts, capabilities, delivered,
    pending: data.butler.drafts.filter(d => d.status === 'draft'),
    tasks: {
      all,
      running: all.filter(t => t.status === 'running'),
      done: delivered.filter(t => Date.parse(t.updatedAt) >= start.getTime() && Date.parse(t.updatedAt) <= now.getTime()),
      issues: all.filter(t => t.status === 'blocked' || t.status === 'failed'),
    },
  }
}

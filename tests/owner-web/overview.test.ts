import { expect, it } from 'vitest'
import { overviewData } from '../../plugins/boss-agent-web-ui/src/client/overview.js'
import { loadOwnerProductData, type OwnerProductData } from '../../plugins/boss-agent-web-ui/src/client/product-types.js'

const now = new Date(2026, 11, 14, 12)
const start = new Date(2026, 11, 8)
const task = (status: string, date = now) => ({ status, updatedAt: date.toISOString() })
const expert = { status: 'published', skills: ['lookup'], tools: ['lookup'] }
const data = {
  employees: [
    { ...expert, name: 'A', employeeId: 'a' }, { ...expert, name: 'B', employeeId: 'b' },
    { ...expert, employeeId: 'ai-butler' }, { ...expert, status: 'draft' },
  ],
  butler: {
    tasks: [task('done', new Date(+start - 1)), task('done', start), task('done'),
      ...['open', 'assigned', 'running', 'reported_done', 'blocked', 'cancelled', 'failed'].map(s => task(s))],
    drafts: [{ status: 'draft' }, { status: 'approved' }],
  },
} as unknown as OwnerProductData

it('keeps agent verification separate from owner decisions and running tasks', () => {
  const { tasks, pending, delivered } = overviewData(data, 7, now)
  expect(tasks.running.map(t => t.status)).toEqual(['running'])
  expect(tasks.issues.map(t => t.status)).toEqual(['blocked', 'failed'])
  expect(pending).toHaveLength(1)
  expect(tasks.done.map(t => t.updatedAt)).toEqual([now.toISOString(), start.toISOString()])
  expect(delivered).toHaveLength(3)
  expect(overviewData(data, 1, now).tasks.done).toHaveLength(1)
  expect(overviewData(data, 30, now).tasks.done).toHaveLength(3)
})

it('counts configuration once per type across published specialists', () => {
  const { experts, capabilities } = overviewData(data, 7, now)
  expect(experts).toHaveLength(2)
  expect(capabilities.size).toBe(2)
  expect(capabilities.get('技能 · lookup')).toEqual(new Set(['A', 'B']))
})

it('keeps member tasks available on connection denial but propagates other failures', async () => {
  const load = (code: string) => loadOwnerProductData({
    async request<T>(method: string) {
      if (method === 'connection/list') throw new Error(code)
      return (method === 'butler/state' ? { tasks: [], drafts: [] } : []) as T
    },
  })
  const member = await load('owner-current-principal-required')
  expect(member.connectionsRestricted).toBe(true)
  expect(overviewData(member, 7).tasks.all).toEqual([])
  await expect(load('offline')).rejects.toThrow('offline')
})

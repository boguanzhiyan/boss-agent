import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { BossAgentStorage } from '@boss-agent/storage'
import { loadMigrations } from '@boss-agent/storage/migrations'
import { PluginInstanceService } from '../../apps/owner-web/src/domain/plugin-instance-service.js'

const migrationsDir = new URL('../../storage/migrations/', import.meta.url)
const directories: string[] = []

afterEach(() => {
  while (directories.length) rmSync(directories.pop()!, { recursive: true, force: true })
})

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'plugin-isolation-'))
  directories.push(dir)
  const storage = BossAgentStorage.open(join(dir, 'owner.db'))
  storage.runMigrations(loadMigrations(migrationsDir.pathname))
  return {
    storage,
    service: new PluginInstanceService(storage),
    alice: { tenantId: 't1', userId: 'alice' },
    bob: { tenantId: 't1', userId: 'bob' },
    otherTenant: { tenantId: 't2', userId: 'alice' },
  }
}

describe('plugin instance isolation', () => {
  // TEST-PLG-019：实例列表/读取按 (tenantId, userId) 过滤；跨用户与不存在同形态 plugin-not-found（REQ-PLG-013）。
  it('TEST-PLG-019: 只返回当前用户的插件实例', () => {
    const f = fixture()
    try {
      const installed = f.service.install(f.alice, {
        packageName: 'sample-plugin', version: '1.0.0', source: 'controlled-registry',
        capabilities: [{
          id: 'orders.read', kind: 'read', resource: 'business-row',
          explanation: '只读订单，按当前用户范围授权。',
        }],
      })
      expect(installed.instanceId).toMatch(/^[A-Za-z0-9_-]{24,}$/)
      expect(f.service.list(f.alice)).toHaveLength(1)
      expect(f.service.list(f.bob)).toHaveLength(0)
      expect(() => f.service.get(f.bob, installed.instanceId)).toThrow('plugin-not-found')
      expect(() => f.service.get(f.otherTenant, installed.instanceId)).toThrow('plugin-not-found')
    } finally {
      f.storage.close()
    }
  })

  // TEST-PLG-021：跨用户启停/卸载/能力调用全部拒绝；停用即撤销能力授权（SEC-PLG-011）。
  it('TEST-PLG-021: 跨用户无法启用、停用、卸载或调用能力', () => {
    const f = fixture()
    try {
      const instance = f.service.install(f.alice, {
        packageName: 'sample-plugin', version: '1.0.0', source: 'controlled-registry',
        capabilities: [{
          id: 'orders.read', kind: 'read', resource: 'business-row',
          explanation: '只读订单，按当前用户范围授权。',
        }],
      })
      expect(() => f.service.setEnabled(f.bob, instance.instanceId, true)).toThrow('plugin-not-found')
      expect(() => f.service.remove(f.bob, instance.instanceId)).toThrow('plugin-not-found')
      expect(f.service.findGrant(f.bob, 'orders.read')).toBeNull()
      expect(f.service.findGrant(f.alice, 'orders.read')).toBeNull()
      expect(f.service.setEnabled(f.alice, instance.instanceId, true).enabled).toBe(true)
      expect(f.service.findGrant(f.alice, 'orders.read')?.grant.capabilityId).toBe('orders.read')
      expect(f.service.findGrant(f.bob, 'orders.read')).toBeNull()
      expect(f.service.remove(f.alice, instance.instanceId).status).toBe('removed')
      expect(f.service.findGrant(f.alice, 'orders.read')).toBeNull()
    } finally {
      f.storage.close()
    }
  })

  // TEST-PLG-017：能力声明含身份字段即拒装（SEC-PLG-009/REQ-PLG-011）。
  it('TEST-PLG-017: 拒绝包含身份或范围事实的能力声明', () => {
    const f = fixture()
    try {
      expect(() => f.service.install(f.alice, {
        packageName: 'bad-plugin', version: '1.0.0', source: 'uncontrolled',
        capabilities: [{
          id: 'all', kind: 'read', resource: 'business-row',
          explanation: '读取所有数据',
          tenantId: 't2',
        } as never],
      })).toThrow('plugin-capability-forbidden-field')
    } finally {
      f.storage.close()
    }
  })
})

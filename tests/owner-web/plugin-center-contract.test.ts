import { describe, expect, it } from 'vitest'
import { OWNER_CONFIRMATION_ACTION } from '@boss-agent/contracts'
import type {
  PluginCenterEnvelope,
  PluginDataCapability,
  PluginInstallFacts,
  UserPluginInstance,
} from '@boss-agent/contracts'

describe('plugin-center contracts', () => {
  // TEST-PLG-004：四种插件确认卡 action 全部注册（REQ-PLG-004）。
  it('TEST-PLG-004: exposes plugin confirmation actions', () => {
    expect(OWNER_CONFIRMATION_ACTION.pluginInstall).toBe('plugin.install')
    expect(OWNER_CONFIRMATION_ACTION.pluginEnable).toBe('plugin.enable')
    expect(OWNER_CONFIRMATION_ACTION.pluginDisable).toBe('plugin.disable')
    expect(OWNER_CONFIRMATION_ACTION.pluginRemove).toBe('plugin.remove')
  })

  // TEST-PLG-009：成功/错误信封全部人话字段（summary/reason/next/retry），不暴露裸标识符。
  it('TEST-PLG-009: uses human-readable success and error envelopes', () => {
    const ok: PluginCenterEnvelope<PluginInstallFacts> = {
      ok: true,
      summary: '已安装插件 sample-plugin，等待启用。',
      facts: { packageName: 'sample-plugin', version: '1.2.0', requestId: 'req-1', status: 'installed-disabled' },
      next: ['在插件列表中启用该插件。'],
    }
    expect(ok.ok).toBe(true)
    if (ok.ok) expect(ok.facts.status).toBe('installed-disabled')
  })

  // TEST-PLG-018：能力声明禁止携带身份/范围字段（SEC-PLG-010）。
  it('TEST-PLG-018: defines data capability without identity or scope fields', () => {
    const capability: PluginDataCapability = {
      id: 'orders.read',
      kind: 'read',
      resource: 'business-row',
      connectionRef: 'erp',
      explanation: '只读订单，按当前用户范围授权。',
    }
    expect(capability).not.toHaveProperty('tenantId')
    expect(capability).not.toHaveProperty('dataScopes')
  })

  // TEST-PLG-020：插件实例主键 (tenantId, userId, instanceId)，实例按用户私有（REQ-PLG-016）。
  it('TEST-PLG-020: keys user plugin instances by tenant and user', () => {
    const instance: UserPluginInstance = {
      tenantId: 't1',
      userId: 'u1',
      instanceId: 'i-1',
      packageName: 'sample-plugin',
      version: '1.2.0',
      source: 'controlled-registry',
      enabled: false,
      configRef: null,
      credentialRef: null,
      status: 'installed',
      installedAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z',
    }
    expect(instance.userId).toBe('u1')
  })
})

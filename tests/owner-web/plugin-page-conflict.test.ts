import { describe, expect, it } from 'vitest'

export const OWNER_FIXED_PANEL_KEYS = Object.freeze([
  'conversation', 'owner-overview', 'owner-results', 'owner-experts',
  'owner-skills', 'owner-systems', 'owner-knowledge', 'owner-approvals', 'owner-plugins',
])

export function assertPluginPanelKey(key: string): void {
  if (OWNER_FIXED_PANEL_KEYS.includes(key)) throw new Error('page-conflict')
}

describe('plugin page conflict protection', () => {
  it('protects fixed Boss Agent pages from third-party overrides', () => {
    for (const key of OWNER_FIXED_PANEL_KEYS) {
      expect(() => assertPluginPanelKey(key)).toThrow('page-conflict')
    }
    expect(() => assertPluginPanelKey('third-party-panel')).not.toThrow()
  })
})

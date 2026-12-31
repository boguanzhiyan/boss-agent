import { describe, expect, it } from 'vitest'
import { deriveOnboardingReadiness } from '../../plugins/boss-agent-web-ui/src/client/onboarding-readiness.js'
import type {
  OwnerConnection,
  OwnerIntegrationFlowRow,
} from '../../plugins/boss-agent-web-ui/src/client/product-types.js'

function fixture() {
  const connection: OwnerConnection = {
    connectionId: 'erp', type: 'mysql', config: {}, credentialRef: 'secret:erp',
    status: 'enabled', version: 1, createdAt: '', updatedAt: '',
  }
  const flow = (step: string, status = 'mapped'): OwnerIntegrationFlowRow => ({
    flowId: 'flow-1', connectionId: 'erp', status, step, updatedAt: '2026-11-25T10:00:00Z',
  })
  return { connection, flow }
}

describe('database onboarding readiness', () => {
  it('shows only user-visible onboarding steps', () => {
    const { connection, flow } = fixture()

    const incomplete = deriveOnboardingReadiness({
      connection, flows: [flow('schema-discovered')],
    })
    expect(incomplete.status).toBe('incomplete')
    expect(incomplete.steps.map(step => step.id)).toEqual([
      'connection', 'schema', 'ontology', 'capabilities',
    ])
    expect(incomplete.steps.filter(step => step.done).map(step => step.id)).toEqual(['connection', 'schema'])
    expect(incomplete.badge).toBe('接入中 2/4')
    expect(incomplete.note).not.toContain('重新打开专家会话')
    expect(incomplete.note).not.toContain('对齐')

    const ready = deriveOnboardingReadiness({
      connection, flows: [flow('capabilities-published', 'published')],
    })
    expect(ready.status).toBe('ready')
    expect(ready.badge).toBe('服务已更新')
    expect(ready.doneCount).toBe(4)
    expect(ready.headline).toBe('接入内容已就绪，可以让 AI 专家使用新数据')
  })

  it('never reports service updated for disabled connections or failed flows', () => {
    const { connection, flow } = fixture()

    expect(deriveOnboardingReadiness({
      connection: { ...connection, status: 'disabled' },
      flows: [flow('capabilities-published', 'published')],
    }).status).toBe('incomplete')

    expect(deriveOnboardingReadiness({
      connection, flows: [flow('capabilities-published', 'failed')],
    }).status).toBe('incomplete')
  })

  it('uses the highest reached step when published and newer flows coexist', () => {
    const { connection, flow } = fixture()
    const readiness = deriveOnboardingReadiness({
      connection,
      flows: [flow('mapping-proposed'), flow('capabilities-published', 'published')],
    })
    expect(readiness.status).toBe('ready')
    expect(readiness.steps.find(step => step.id === 'ontology')?.done).toBe(true)
    expect(readiness.note).toContain('授权仍需在「AI 员工」里单独确认')
  })
})

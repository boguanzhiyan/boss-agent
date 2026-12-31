import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { BossAgentStorage } from '@boss-agent/storage'
import { loadMigrations } from '@boss-agent/storage/migrations'
import { WorkflowAuditRepository } from '@boss-agent/workflow-service'

function openCtx() {
  const dir = mkdtempSync(join(tmpdir(), 'svc-audit-'))
  const storage = BossAgentStorage.open(join(dir, 'wf.db'))
  storage.runMigrations(loadMigrations(fileURLToPath(new URL('../../storage/migrations/', import.meta.url))))
  return { dir, storage, repo: new WorkflowAuditRepository(storage) }
}

const NOW = new Date('2026-10-19T00:00:00Z')

describe('WorkflowAuditRepository', () => {
  let ctx: ReturnType<typeof openCtx>
  beforeEach(() => {
    ctx = openCtx()
  })
  afterEach(() => {
    ctx.storage.close()
    rmSync(ctx.dir, { recursive: true, force: true })
  })

  it('appendEvent：新建 true；同 event_key 重放 false（不重复）', () => {
    const base = { eventKey: 'lifecycle:i1:created', tenant: 't', subject: 'u', kind: 'WORKFLOW_CREATED', occurredAt: NOW }
    expect(ctx.repo.appendEvent(base)).toBe(true)
    expect(ctx.repo.appendEvent({ ...base, reconstructed: 1 })).toBe(false)
    const rows = ctx.storage.prepare('SELECT COUNT(*) AS c FROM boss_agent_workflow_audit_events').get() as { c: number }
    expect(rows.c).toBe(1)
    const ev = ctx.repo.getEvent(base.eventKey)!
    expect(ev.reconstructed).toBe(0)
    expect(ev.tenant).toBe('t')
  })

  it('表 append-only：UPDATE/DELETE 被触发器拒绝', () => {
    ctx.repo.appendEvent({ eventKey: 'k1', tenant: 't', subject: 'u', kind: 'K', occurredAt: NOW })
    expect(() => ctx.storage.exec("UPDATE boss_agent_workflow_audit_events SET kind='X' WHERE event_key='k1'")).toThrow()
    expect(() => ctx.storage.exec("DELETE FROM boss_agent_workflow_audit_events WHERE event_key='k1'")).toThrow()
  })

  it('listByIntent 按 occurred_at 排序', () => {
    ctx.repo.appendEvent({ eventKey: 'a', intentId: 'i1', tenant: 't', subject: 'u', kind: 'K2', occurredAt: new Date('2026-10-19T02:00:00Z') })
    ctx.repo.appendEvent({ eventKey: 'b', intentId: 'i1', tenant: 't', subject: 'u', kind: 'K1', occurredAt: new Date('2026-10-19T01:00:00Z') })
    ctx.repo.appendEvent({ eventKey: 'c', intentId: 'i2', tenant: 't', subject: 'u', kind: 'K0', occurredAt: NOW })
    expect(ctx.repo.listByIntent('i1').map((e) => e.eventKey)).toEqual(['b', 'a'])
  })

  it('openGap：同三元组去重（新建 true/重复 false），含 null expected_event_key', () => {
    expect(ctx.repo.openGap({ gapId: 'g1', intentId: 'i1', reason: 'unexplained-step-terminal' })).toBe(true)
    expect(ctx.repo.openGap({ gapId: 'g2', intentId: 'i1', reason: 'unexplained-step-terminal' })).toBe(false)
    // 不同 reason 可并存
    expect(ctx.repo.openGap({ gapId: 'g3', intentId: 'i1', reason: 'evidence-mismatch' })).toBe(true)
    expect(ctx.repo.listOpenGaps()).toHaveLength(2)
  })

  it('acknowledgeGap：open→acknowledged CAS；空理由/重复确认失败', () => {
    ctx.repo.openGap({ gapId: 'g1', intentId: 'i1', reason: 'r' })
    expect(ctx.repo.acknowledgeGap('g1', 'ops', '  ')).toBe(false)
    expect(ctx.repo.acknowledgeGap('g1', 'ops', '人工核实')).toBe(true)
    expect(ctx.repo.acknowledgeGap('g1', 'ops', '再确认')).toBe(false)
    const gap = ctx.repo.listGapsByIntent('i1')[0]
    expect(gap.status).toBe('acknowledged')
    expect(gap.acknowledgedBy).toBe('ops')
    expect(ctx.repo.listOpenGaps()).toHaveLength(0)
  })
})

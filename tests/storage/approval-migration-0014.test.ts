import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { BossAgentStorage } from '@boss-agent/storage'
import { loadMigrations } from '@boss-agent/storage/migrations'

/**
 * 迁移 0014：独立审批实体 v2（ADR-0004）。
 * 对象模型新列、step_id 可空、active pending 部分唯一、attempt_no 排序、
 * 回填口径（requested_at+24h / cancelled reason 补 / attempt_no=1）、幂等。
 */
const migrationsDir = fileURLToPath(new URL('../../storage/migrations/', import.meta.url))
const MIGRATIONS = loadMigrations(migrationsDir)

describe('迁移 0014：审批实体 v2', () => {
  const dirs: string[] = []
  afterEach(() => {
    while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true })
  })

  function open(): BossAgentStorage {
    const dir = mkdtempSync(join(tmpdir(), 'm0014-'))
    dirs.push(dir)
    return BossAgentStorage.open(join(dir, 't.db'))
  }

  function seedOldRow(storage: BossAgentStorage, opts: {
    approvalId: string; stepId: string; status: string; reason?: string | null
    requestedAt?: string
  }): void {
    // 0010 旧形态插入（新表建成前；本用例先跑前 13 个迁移）
    const terminal = opts.status === 'approved' || opts.status === 'rejected'
    storage
      .prepare(
        `INSERT INTO boss_agent_workflow_approvals
           (approval_id, intent_id, workflow_id, step_id, tenant, applicant_subject,
            status, decision_id, approver_subject, reason, self_approved, decided_at,
            requested_at, updated_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        opts.approvalId, 'i-1', 'wf-1', opts.stepId, 't-1', 'emp-001', opts.status,
        terminal ? 'dec-1' : null, terminal ? 'boss-1' : null,
        terminal ? 'ok' : (opts.reason ?? null),
        terminal ? 0 : null, terminal ? opts.requestedAt ?? '2026-10-20T01:00:00.000Z' : null,
        opts.requestedAt ?? '2026-10-20T01:00:00.000Z',
        opts.requestedAt ?? '2026-10-20T01:00:00.000Z',
      )
  }

  it('从 0013 旧库升级：全部行保留、回填口径正确、索引就位、幂等', () => {
    const storage = open()
    try {
      storage.runMigrations(MIGRATIONS.filter((m) => m.version <= 13))
      seedOldRow(storage, { approvalId: 'appr:wf-1:s-pending', stepId: 's-pending', status: 'pending', requestedAt: '2026-10-01T08:00:00.000Z' })
      seedOldRow(storage, { approvalId: 'appr:wf-1:s-approved', stepId: 's-approved', status: 'approved' })
      seedOldRow(storage, { approvalId: 'appr:wf-1:s-cancelled', stepId: 's-cancelled', status: 'cancelled' })

      expect(storage.runMigrations(MIGRATIONS)).toBe(MIGRATIONS.filter((m) => m.version > 13).length)

      type Row = {
        approval_id: string; object_type: string; object_id: string | null
        attempt_no: number; expires_at: string | null; reason: string | null
        required_permission: string; self_approve_policy: string; snapshot_hash: string | null
      }
      const rows = storage.prepare('SELECT * FROM boss_agent_workflow_approvals ORDER BY approval_id').all() as unknown as Row[]
      expect(rows).toHaveLength(3)

      const pending = rows.find((r) => r.approval_id === 'appr:wf-1:s-pending')!
      expect(pending.object_type).toBe('workflow-step')
      expect(pending.object_id).toBe('s-pending')
      expect(pending.attempt_no).toBe(1)
      expect(pending.required_permission).toBe('workflow:approve')
      expect(pending.self_approve_policy).toBe('record')
      expect(pending.snapshot_hash).toBeNull()
      // requested_at+24h（ISO T/Z 格式，非 SQLite datetime 的空格格式）
      expect(pending.expires_at).toMatch(/^2026-10-02T08:00:00(\.\d+)?Z$/)

      const approved = rows.find((r) => r.approval_id === 'appr:wf-1:s-approved')!
      expect(approved.expires_at).toBeNull()

      const cancelled = rows.find((r) => r.approval_id === 'appr:wf-1:s-cancelled')!
      expect(cancelled.reason).toBe('workflow-cancel')

      // 部分唯一：同对象第二个 pending 被拒，终局行共存合法
      expect(() =>
        storage.prepare(
          `INSERT INTO boss_agent_workflow_approvals
             (approval_id, intent_id, workflow_id, step_id, object_type, object_id,
              tenant, applicant_subject, status, requested_at, updated_at)
           VALUES ('appr:wf-1:s-pending:r2','i-1','wf-1','s-pending','workflow-step','s-pending',
                   't-1','emp-001','pending',
                   '2026-10-23T00:00:00.000Z','2026-10-23T00:00:00.000Z')`,
        ).run(),
      ).toThrow()

      // 备份表保留原数据
      const backup = storage.prepare('SELECT COUNT(*) AS c FROM boss_agent_workflow_approvals_backup_0014').get() as { c: number }
      expect(backup.c).toBe(3)

      expect(storage.runMigrations(MIGRATIONS)).toBe(0) // 幂等
    } finally {
      storage.close()
    }
  })

  it('干净库全量迁移后新表约束生效：tool-call 对象类型、cancelled 必须带 reason', () => {
    const storage = open()
    try {
      storage.runMigrations(MIGRATIONS)
      // cancelled 无 reason → CHECK 拒绝
      expect(() =>
        storage.prepare(
          `INSERT INTO boss_agent_workflow_approvals
             (approval_id, intent_id, workflow_id, step_id, tenant, applicant_subject,
              status, requested_at, updated_at)
           VALUES ('appr:x','i-1','wf-1','s-x','t-1','u','cancelled',
                   '2026-10-23T00:00:00.000Z','2026-10-23T00:00:00.000Z')`,
        ).run(),
      ).toThrow()
      // tool-call 对象（step_id 可空）
      expect(() =>
        storage.prepare(
          `INSERT INTO boss_agent_workflow_approvals
             (approval_id, intent_id, workflow_id, step_id, object_type, object_id,
              tenant, applicant_subject, status, requested_at, updated_at)
           VALUES ('appr:tool:k1','i-1','wf-1',NULL,'tool-call','k1','t-1','u','pending',
                   '2026-10-23T00:00:00.000Z','2026-10-23T00:00:00.000Z')`,
        ).run(),
      ).not.toThrow()
      // 非法 object_type / self_approve_policy 被拒
      expect(() =>
        storage.prepare(
          `INSERT INTO boss_agent_workflow_approvals
             (approval_id, intent_id, workflow_id, step_id, object_type,
              tenant, applicant_subject, status, requested_at, updated_at)
           VALUES ('appr:y','i-1','wf-1','s-y','bogus','t-1','u','pending',
                   '2026-10-23T00:00:00.000Z','2026-10-23T00:00:00.000Z')`,
        ).run(),
      ).toThrow()
    } finally {
      storage.close()
    }
  })
})

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { BossAgentStorage } from '@boss-agent/storage'
import { loadMigrations } from '@boss-agent/storage/migrations'
import { AuditService } from '@boss-agent/audit'

/**
 * 迁移 0013：boss_agent_audit_events 增加 policy_version / authz_decision_id
 * （development-plan 2.1 决策元数据的持久化，审计重放关联键）。
 */
const migrationsDir = fileURLToPath(new URL('../../storage/migrations/', import.meta.url))
const MIGRATIONS = loadMigrations(migrationsDir)

describe('迁移 0013：审计决策元数据两列', () => {
  const dirs: string[] = []
  afterEach(() => {
    while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true })
  })

  function open(): BossAgentStorage {
    const dir = mkdtempSync(join(tmpdir(), 'm0013-'))
    dirs.push(dir)
    return BossAgentStorage.open(join(dir, 't.db'))
  }

  it('干净库迁移后两列存在；新事件可写入并读回决策元数据', () => {
    const storage = open()
    try {
      storage.runMigrations(MIGRATIONS)
      const cols = (storage.prepare("PRAGMA table_info(boss_agent_audit_events)").all() as Array<{ name: string }>)
        .map((c) => c.name)
      expect(cols).toContain('policy_version')
      expect(cols).toContain('authz_decision_id')

      const audit = new AuditService(storage)
      const event = storage.transaction((tx) =>
        audit.append(tx, {
          kind: 'AUTH_DENIED',
          subject: 'u1',
          tenant: 't1',
          toolName: 'boss_agent_query_stock',
          callId: 'c1',
          rootCallId: 'c1',
          denyCode: 'tenant-mismatch',
          message: '租户不匹配',
          arguments: {},
          policyVersion: 'boss-agent-governance-builtin:v1',
          authzDecisionId: 'dec-test-1',
        }),
      )
      expect(event.policyVersion).toBe('boss-agent-governance-builtin:v1')
      expect(event.authzDecisionId).toBe('dec-test-1')

      // 直读库验证真实落列
      const row = storage
        .prepare('SELECT policy_version, authz_decision_id FROM boss_agent_audit_events WHERE call_id=?')
        .get('c1') as { policy_version: string; authz_decision_id: string }
      expect(row.policy_version).toBe('boss-agent-governance-builtin:v1')
      expect(row.authz_decision_id).toBe('dec-test-1')

      // 不携带元数据的事件：两列 NULL（其他事件不误填）
      storage.transaction((tx) =>
        audit.append(tx, {
          kind: 'TOOL_SUCCEEDED',
          subject: 'u1', tenant: 't1', toolName: 'boss_agent_query_stock',
          callId: 'c2', rootCallId: 'c2', arguments: {},
        }),
      )
      const plain = storage
        .prepare('SELECT policy_version, authz_decision_id FROM boss_agent_audit_events WHERE call_id=?')
        .get('c2') as { policy_version: string | null; authz_decision_id: string | null }
      expect(plain.policy_version).toBeNull()
      expect(plain.authz_decision_id).toBeNull()
    } finally {
      storage.close()
    }
  })

  it('从 0012 旧库升级：既有行保留且新列为 NULL；0013 幂等', () => {
    const storage = open()
    try {
      // 先只跑到 0012（取前 12 个迁移）
      storage.runMigrations(MIGRATIONS.filter((m) => m.version <= 12))
      // 用 16 列旧形态直插一行（0013 前的 AuditService 形状；新构造器预编译
      // 含新列的 INSERT，不能在 0013 前使用——这正是迁移顺序敏感点）
      storage
        .prepare(
          `INSERT INTO boss_agent_audit_events
             (event_id, task_id, seq, kind, at, subject, tenant, tool_name, call_id,
              root_call_id, session_id, deny_code, message, arguments_snapshot, arguments_hash,
              request_id)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        )
        .run('old-ev-1', null, 1, 'AUTH_DENIED', new Date().toISOString(), 'u1', 't1', 't',
          'old-1', 'old-1', null, 'unauthorized-tool', null, null, null, null)
      expect(storage.runMigrations(MIGRATIONS)).toBe(MIGRATIONS.filter((m) => m.version > 12).length)
      const row = storage
        .prepare('SELECT deny_code, policy_version, authz_decision_id FROM boss_agent_audit_events WHERE call_id=?')
        .get('old-1') as { deny_code: string; policy_version: string | null; authz_decision_id: string | null }
      expect(row.deny_code).toBe('unauthorized-tool')
      expect(row.policy_version).toBeNull()
      expect(row.authz_decision_id).toBeNull()
      expect(storage.runMigrations(MIGRATIONS)).toBe(0) // 幂等
    } finally {
      storage.close()
    }
  })
})

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { BossAgentStorage } from '@boss-agent/storage'
import { loadMigrations } from '@boss-agent/storage/migrations'

/**
 * 迁移 0006（阶段 F）：intents.caller_context_json。
 * 迁移主体由既有 0004/0005 升级测试覆盖；这里验证新列存在、可空、可读写。
 */
describe('迁移 0006 caller_context_json', () => {
  let dir: string
  let storage: BossAgentStorage
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'mig-0006-'))
    storage = BossAgentStorage.open(join(dir, 'wf.db'))
    storage.runMigrations(loadMigrations(fileURLToPath(new URL('../../storage/migrations/', import.meta.url))))
  })
  afterEach(() => {
    storage.close()
    rmSync(dir, { recursive: true, force: true })
  })

  it('新列可空；写入发起者快照后可读回，且不改变 phase/arguments_json', () => {
    storage
      .prepare(
        `INSERT INTO boss_agent_workflow_intents
           (intent_id,def_name,def_version,tenant,subject,created_by,arguments_hash,
            arguments_json,caller_context_json,phase,created_at)
         VALUES ('i1','d','1','t','u','u','h','{"plant":"HB01"}',
           '{"tenant":"t","subject":"u","permissions":["stock:read"],"dataScopes":["HB01"]}',
           'created','2026-10-19T00:00:00Z')`,
      )
      .run()
    const row = storage
      .prepare('SELECT arguments_json, caller_context_json, phase FROM boss_agent_workflow_intents WHERE intent_id=?')
      .get('i1') as { arguments_json: string; caller_context_json: string; phase: string }
    expect(row.phase).toBe('created')
    expect(JSON.parse(row.caller_context_json).permissions).toEqual(['stock:read'])
    expect(JSON.parse(row.arguments_json).plant).toBe('HB01')
  })

  it('历史意图（0005 升级而来）caller_context_json 为 NULL，不影响读取', () => {
    storage
      .prepare(
        `INSERT INTO boss_agent_workflow_intents
           (intent_id,def_name,def_version,tenant,subject,created_by,arguments_hash,phase,created_at)
         VALUES ('i2','d','1','t','u','u','h','created','2026-10-19T00:00:00Z')`,
      )
      .run()
    const row = storage
      .prepare('SELECT caller_context_json FROM boss_agent_workflow_intents WHERE intent_id=?')
      .get('i2') as { caller_context_json: string | null }
    expect(row.caller_context_json).toBeNull()
  })
})

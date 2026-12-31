import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { BossAgentStorage } from '@boss-agent/storage'
import { loadMigrations } from '@boss-agent/storage/migrations'

/**
 * 阶段 F：API 与 Worker 两进程共享同一 SQLite 并并发跑迁移。
 * BEGIN IMMEDIATE + 事务内版本复查必须保证只应用一次、不抛 UNIQUE 冲突。
 */
describe('runMigrations 跨进程并发安全', () => {
  const dirs: string[] = []
  afterEach(() => {
    while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true })
  })

  it('两个连接并发 runMigrations：每个版本恰好应用一次，无冲突', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mig-concurrent-'))
    dirs.push(dir)
    const dbPath = join(dir, 'shared.db')
    const migrations = loadMigrations(fileURLToPath(new URL('../../storage/migrations/', import.meta.url)))

    const results = await Promise.allSettled([
      Promise.resolve().then(() => {
        const s = BossAgentStorage.open(dbPath)
        try {
          return s.runMigrations(migrations)
        } finally {
          s.close()
        }
      }),
      Promise.resolve().then(() => {
        const s = BossAgentStorage.open(dbPath)
        try {
          return s.runMigrations(migrations)
        } finally {
          s.close()
        }
      }),
    ])

    const fulfilled = results.filter((r): r is PromiseFulfilledResult<number> => r.status === 'fulfilled')
    expect(results.every((r) => r.status === 'fulfilled')).toBe(true)
    // 一个连接应用全部 N 个，另一个复查后应用 0 个（顺序取决于锁），合计 N
    const total = fulfilled.reduce((sum, r) => sum + r.value, 0)
    const verify = BossAgentStorage.open(dbPath)
    try {
      const rows = verify.prepare('SELECT COUNT(*) AS c, MAX(version) AS max FROM boss_agent_schema_migrations').get() as { c: number; max: number }
      expect(rows.c).toBe(total)
      expect(rows.c).toBe(migrations.length)
      expect(rows.max).toBe(migrations[migrations.length - 1]!.version)
    } finally {
      verify.close()
    }
  })
})

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { afterEach, describe, expect, it } from 'vitest'
import { BossAgentStorage } from '@boss-agent/storage'
import { loadMigrations } from '@boss-agent/storage/migrations'
import { AuditService } from '@boss-agent/audit'
import { TaskService } from '@boss-agent/workflow'

const migrationsDir = new URL('../../storage/migrations/', import.meta.url).pathname

describe('审计写入性能（记录型，非 CI 阻断）', () => {
  const dirs: string[] = []
  afterEach(() => dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true })))

  it('1000 个任务的事件追加 p95 < 5ms（开发机）', () => {
    const dir = mkdtempSync(join(tmpdir(), 'boss-agent-perf-'))
    dirs.push(dir)
    const storage = BossAgentStorage.open(join(dir, 'boss-agent.db'))
    storage.runMigrations(loadMigrations(migrationsDir))
    const audit = new AuditService(storage)
    const tasks = new TaskService(storage, audit, {})

    const samples: number[] = []
    for (let i = 0; i < 1000; i++) {
      const callId = `perf-${i}`
      const start = performance.now()
      const task = tasks.start({
        callId, rootCallId: callId, sessionId: 's1',
        subject: 'u', tenant: 'te', toolName: 'boss_agent_list_readable_regions',
      })
      tasks.finishSuccess(callId)
      samples.push(performance.now() - start)
      void task
    }
    const sorted = samples.sort((a, b) => a - b)
    const p95 = sorted[Math.floor(sorted.length * 0.95)]!
    // eslint-disable-next-line no-console
    console.log(`审计任务生命周期 p50=${sorted[500]!.toFixed(3)}ms p95=${p95.toFixed(3)}ms`)
    expect(p95).toBeLessThan(5)
    storage.close()
  })
})

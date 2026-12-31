import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import type { OwnerPrincipal } from '@boss-agent/contracts'
import { OwnerOperationJournal } from '@boss-agent/owner-web'
import { BossAgentStorage } from '@boss-agent/storage'
import { loadMigrations } from '@boss-agent/storage/migrations'

const migrationsDir = fileURLToPath(new URL('../../storage/migrations/', import.meta.url))
const directories: string[] = []
const stores: BossAgentStorage[] = []
const principal: OwnerPrincipal = { tenantId: 'tenant-a', userId: 'owner-a', role: 'admin' }

afterEach(() => {
  while (stores.length) stores.pop()!.close()
  while (directories.length) rmSync(directories.pop()!, { recursive: true, force: true })
})

function open() {
  const directory = mkdtempSync(join(tmpdir(), 'boss-agent-owner-operation-'))
  directories.push(directory)
  const storage = BossAgentStorage.open(join(directory, 'operations.db'))
  stores.push(storage)
  storage.runMigrations(loadMigrations(migrationsDir))
  return { directory, storage, journal: new OwnerOperationJournal(storage) }
}

describe('OwnerOperationJournal', () => {
  it('deduplicates concurrent and repeated operations with scoped fingerprints', async () => {
    const { journal } = open()
    const input = { principal, action: 'connection.test', key: 'same-key', params: { enabled: true } }
    let sideEffects = 0
    let release!: (value: { enabled: boolean }) => void
    const first = journal.run(input, () => {
      sideEffects += 1
      return new Promise<{ enabled: boolean }>((resolve) => { release = resolve })
    })
    const concurrent = journal.run(input, () => {
      sideEffects += 1
      return { enabled: true }
    })
    await new Promise((resolve) => setImmediate(resolve))
    release({ enabled: true })
    const [firstResult, concurrentResult] = await Promise.all([first, concurrent])
    expect(firstResult.status).toBe('succeeded')
    expect(concurrentResult.response).toEqual(firstResult.response)
    expect(sideEffects).toBe(1)
    expect((await journal.run(input, () => { sideEffects += 1 })).replayed).toBe(true)
    expect(sideEffects).toBe(1)
    await expect(journal.run({ ...input, params: { enabled: false } }, () => ({ enabled: false })))
      .rejects.toThrow('idempotency-parameter-conflict')
    await journal.run({
      ...input,
      principal: { ...principal, userId: 'owner-b' },
    }, () => {
      sideEffects += 1
      return { enabled: true }
    })
    expect(sideEffects).toBe(2)
  })

  it('persists unknown outcomes, blocks silent replay and reconciles after reopen', async () => {
    const { directory, storage, journal } = open()
    const input = { principal, action: 'connection.test', key: 'unknown-key', params: { enabled: true } }
    let sideEffects = 0
    expect((await journal.run(input, () => {
      sideEffects += 1
      throw new Error('timeout-after-remote-commit')
    })).status).toBe('unknown')
    expect((await journal.run(input, () => { sideEffects += 1 })).status).toBe('unknown')
    expect(sideEffects).toBe(1)
    storage.close()
    stores.splice(stores.indexOf(storage), 1)
    const reopenedStorage = BossAgentStorage.open(join(directory, 'operations.db'))
    stores.push(reopenedStorage)
    reopenedStorage.runMigrations(loadMigrations(migrationsDir))
    const reopened = new OwnerOperationJournal(reopenedStorage)
    expect((await reopened.run(input, () => { sideEffects += 1 })).status).toBe('unknown')
    reopened.reconcile(input, { status: 'succeeded', response: { enabled: true } })
    expect((await reopened.run(input, () => { sideEffects += 1 })).status).toBe('succeeded')
    expect(sideEffects).toBe(1)
  })

  it('marks interrupted pending work unknown and never persists secret responses', async () => {
    const { storage, journal } = open()
    const input = { principal, action: 'connection.test', key: 'pending-key', params: { value: 1 } }
    const second = new OwnerOperationJournal(storage)
    let release!: () => void
    const running = journal.run(input, () => new Promise<{ value: number }>((resolve) => {
      release = () => resolve({ value: 1 })
    }))
    await new Promise((resolve) => setImmediate(resolve))
    expect((await second.run(input, () => ({ value: 2 }))).status).toBe('pending')
    release()
    await running
    storage.prepare(
      `INSERT INTO boss_agent_owner_operations
        (tenant_id,user_id,action,key,parameter_hash,status,created_at,updated_at)
       VALUES ('tenant-a','owner-a','connection.test','interrupted','hash','pending','now','now')`,
    ).run()
    expect(journal.recoverPending()).toBe(1)
    const secretInput = { principal, action: 'connection.test', key: 'secret-key', params: { value: 1 } }
    const unknown = await journal.run(secretInput, () => ({ token: 'synthetic-secret-canary' }))
    expect(unknown.status).toBe('unknown')
    expect(storage.prepare('SELECT response_json FROM boss_agent_owner_operations WHERE key=?').get('secret-key'))
      .toEqual({ response_json: null })
  })
})

import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Worker } from 'node:worker_threads'
import { afterEach, describe, expect, it } from 'vitest'
import type { OwnerPrincipal } from '@boss-agent/contracts'
import { OwnerService, OwnerSessionAdapter } from '@boss-agent/owner-web'
import { BossAgentStorage } from '@boss-agent/storage'
import { loadMigrations } from '@boss-agent/storage/migrations'
import { FakeHarnessRuntime } from '../helpers/fake-harness-runtime.js'

const migrationsDir = fileURLToPath(new URL('../../storage/migrations/', import.meta.url))
const workerPath = fileURLToPath(new URL('./fixtures/principal-race-worker.mjs', import.meta.url))
const directories: string[] = []
const stores: BossAgentStorage[] = []
const workers: Worker[] = []
const mailboxes = new WeakMap<Worker, {
  messages: Record<string, unknown>[]
  waiters: Array<(message: Record<string, unknown>) => void>
}>()

afterEach(async () => {
  await Promise.all(workers.splice(0).map(worker => worker.terminate().catch(() => 0)))
  while (stores.length) stores.pop()!.close()
  while (directories.length) rmSync(directories.pop()!, { recursive: true, force: true })
})

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), 'boss-agent-omu-concurrency-'))
  directories.push(directory)
  const dbPath = join(directory, 'owner.db')
  const storage = BossAgentStorage.open(dbPath)
  stores.push(storage)
  storage.runMigrations(loadMigrations(migrationsDir))
  const service = new OwnerService(storage, {
    now: () => new Date('2026-12-03T00:00:00.000Z'),
  })
  const tenantId = 'tenant-race'
  const initial = service.initializeOwner(tenantId, 'admin-a')
  service.changePassword(tenantId, 'admin-a', initial.initialPassword, 'probe-password-a-1')
  const adminA: OwnerPrincipal = { tenantId, userId: 'admin-a', role: 'admin' }
  const created = service.createPrincipal(adminA, {
    userId: 'admin-b', role: 'admin', displayName: 'Admin B',
  })
  service.changePassword(tenantId, 'admin-b', created.initialPassword, 'probe-password-b-1')
  const adminB: OwnerPrincipal = { tenantId, userId: 'admin-b', role: 'admin' }
  return { directory, dbPath, storage, service, tenantId, adminA, adminB }
}

function startWorker(
  dbPath: string,
  tenantId: string,
  mode: string,
  barrier: SharedArrayBuffer,
  targetUserId = 'admin-a',
  employeeSessionId?: string,
) {
  const worker = new Worker(workerPath, {
    workerData: {
      dbPath,
      tenantId,
      mode,
      barrier,
      actorUserId: 'admin-a',
      targetUserId,
      displayName: 'race-write',
      employeeSessionId,
    },
  })
  const mailbox: {
    messages: Record<string, unknown>[]
    waiters: Array<(message: Record<string, unknown>) => void>
  } = { messages: [], waiters: [] }
  mailboxes.set(worker, mailbox)
  const deliver = (message: Record<string, unknown>) => {
    const waiter = mailbox.waiters.shift()
    if (waiter) waiter(message)
    else mailbox.messages.push(message)
  }
  worker.on('message', message => deliver(message as Record<string, unknown>))
  worker.on('error', error => deliver({ type: 'worker-error', message: error.message }))
  workers.push(worker)
  return worker
}

async function nextMessage(worker: Worker): Promise<Record<string, unknown>> {
  const mailbox = mailboxes.get(worker)!
  const queued = mailbox.messages.shift()
  if (queued) return queued
  return new Promise(resolve => mailbox.waiters.push(resolve))
}

describe('OMU 收敛补证 · 多连接并发', () => {
  it('TEST-OMU-075: 四个独立连接同时禁用同一目标，恰好一人成功且始终保留最后 admin', async () => {
    const { dbPath, storage, tenantId } = fixture()
    const barrier = new SharedArrayBuffer(4)
    const view = new Int32Array(barrier)
    const racers = Array.from({ length: 4 }, () => startWorker(dbPath, tenantId, 'disable', barrier, 'admin-b'))

    for (const worker of racers) {
      const ready = await nextMessage(worker)
      expect(ready).toEqual({ type: 'ready' })
    }
    Atomics.store(view, 0, 1)
    Atomics.notify(view, 0)

    const outcomes = await Promise.all(racers.map(async worker => {
      const message = await nextMessage(worker)
      expect(message.type).toBe('result')
      return message
    }))
    expect(outcomes.filter(outcome => outcome.ok === true)).toHaveLength(1)
    const denied = outcomes.filter(outcome => outcome.ok === false)
    expect(denied).toHaveLength(3)
    for (const outcome of denied) expect(outcome.code).toBe('last-admin-protected')

    const row = storage.prepare<{ role: string; disabled: number }>(
      'SELECT role,disabled FROM boss_agent_owner_principals WHERE tenant_id=? AND user_id=?',
    ).get(tenantId, 'admin-b')
    expect(row).toMatchObject({ role: 'admin', disabled: 1 })
    const activeAdmins = storage.prepare<{ count: number }>(
      `SELECT COUNT(*) AS count FROM boss_agent_owner_principals
       WHERE tenant_id=? AND role='admin' AND disabled=0`,
    ).get(tenantId)
    expect(activeAdmins?.count).toBe(1)
    const authorized = storage.prepare<{ count: number }>(
      `SELECT COUNT(*) AS count FROM boss_agent_audit_events
       WHERE tenant=? AND tool_name='boss_agent_owner_principal.disable' AND kind='AUTHORIZED'`,
    ).get(tenantId)
    const deniedAudits = storage.prepare<{ count: number }>(
      `SELECT COUNT(*) AS count FROM boss_agent_audit_events
       WHERE tenant=? AND tool_name='boss_agent_owner_principal.disable'
         AND kind='AUTH_DENIED' AND deny_code='last-admin-protected'`,
    ).get(tenantId)
    expect(authorized?.count).toBe(1)
    expect(deniedAudits?.count).toBe(3)
  }, 30_000)

  it('TEST-OMU-088: profile/rename 在实时校验后被禁用，条件 UPDATE 阻止禁用后的写入', async () => {
    const { dbPath, storage, service, tenantId, adminB } = fixture()
    service.renameDisplay({ tenantId, userId: 'admin-a', role: 'admin' }, 'before-race')
    const barrier = new SharedArrayBuffer(4)
    const view = new Int32Array(barrier)
    const worker = startWorker(dbPath, tenantId, 'rename', barrier)

    const checked = await nextMessage(worker)
    expect(checked).toEqual({ type: 'checked' })
    expect(service.disablePrincipal(adminB, 'admin-a')).toEqual({ ok: true })
    Atomics.store(view, 0, 1)
    Atomics.notify(view, 0)

    const result = await nextMessage(worker)
    expect(result).toMatchObject({ type: 'result', ok: false, code: 'owner-current-principal-required' })
    const row = storage.prepare<{ display_name: string | null; disabled: number }>(
      'SELECT display_name,disabled FROM boss_agent_owner_principals WHERE tenant_id=? AND user_id=?',
    ).get(tenantId, 'admin-a')
    expect(row).toMatchObject({ display_name: 'before-race', disabled: 1 })
  }, 30_000)

  it('TEST-OMU-089: saveMessage 的事务内实时校验阻止禁用提交后的消息写入', async () => {
    const { dbPath, storage, service, tenantId, adminB } = fixture()
    const barrier = new SharedArrayBuffer(4)
    const view = new Int32Array(barrier)
    const worker = startWorker(dbPath, tenantId, 'save-message', barrier)

    const checked = await nextMessage(worker)
    expect(checked).toEqual({ type: 'checked' })
    expect(service.disablePrincipal(adminB, 'admin-a')).toEqual({ ok: true })
    Atomics.store(view, 0, 1)
    Atomics.notify(view, 0)

    const result = await nextMessage(worker)
    expect(result).toMatchObject({ type: 'result', ok: false, code: 'owner-current-principal-required' })
    const messages = storage.prepare<{ count: number }>(
      'SELECT COUNT(*) AS count FROM boss_agent_owner_messages WHERE tenant_id=? AND user_id=?',
    ).get(tenantId, 'admin-a')
    expect(messages?.count).toBe(0)
  }, 30_000)

  it('TEST-OMU-099: capability ticket 检查与 INSERT 同写事务；禁用要么先拒绝，要么等事务提交后生效', async () => {
    const { directory, dbPath, storage, service, tenantId, adminA, adminB } = fixture()
    const runtimeHome = join(directory, 'harness-home')
    mkdirSync(runtimeHome, { recursive: true, mode: 0o700 })
    const runtime = new FakeHarnessRuntime(runtimeHome, {
      runtimeGeneration: 'generation-1', authority: '127.0.0.1:3000',
      profileVersion: 'owner-v1', harnessCommit: '46a7f68',
    })
    const sessions = new OwnerSessionAdapter(storage, service, runtime)
    const created = await sessions.createSession(adminA)
    const barrier = new SharedArrayBuffer(4)
    const view = new Int32Array(barrier)
    const worker = startWorker(
      dbPath, tenantId, 'issue-ticket', barrier, 'admin-a', created.employeeSessionId,
    )

    const checked = await nextMessage(worker)
    expect(checked).toEqual({ type: 'checked' })
    let disableCommitted = false
    let disableError: unknown
    try {
      expect(service.disablePrincipal(adminB, 'admin-a')).toEqual({ ok: true })
      disableCommitted = true
    } catch (error) {
      // 修复后的 worker 在 assertCurrentSession 前已取得 BEGIN IMMEDIATE 写锁。
      // 另一连接的禁用必须等待锁；超时说明 ticket 事务先线性化，而不是禁用后写入。
      disableError = error
    }
    Atomics.store(view, 0, 1)
    Atomics.notify(view, 0)
    const result = await nextMessage(worker)
    const tickets = storage.prepare<{ count: number }>(
      'SELECT COUNT(*) AS count FROM boss_agent_owner_capability_tickets WHERE tenant_id=? AND user_id=?',
    ).get(tenantId, 'admin-a')

    if (disableCommitted) {
      expect(result).toMatchObject({
        type: 'result', ok: false, code: 'owner-current-principal-required',
      })
      expect(tickets?.count).toBe(0)
    } else {
      expect(String(disableError instanceof Error ? disableError.message : disableError))
        .toMatch(/database is locked|database table is locked|SQLITE_BUSY/u)
      expect(result).toMatchObject({ type: 'result', ok: true })
      expect(tickets?.count).toBe(1)
      // 写事务结束后禁用必须生效；此后不得再签发新票。
      expect(service.disablePrincipal(adminB, 'admin-a')).toEqual({ ok: true })
      expect(() => sessions.issueCapabilityTicket(adminA, {
        employeeSessionId: created.employeeSessionId,
        turnRequestId: 'turn-after-disable', runtimeCallId: 'call-after-disable',
      })).toThrow('owner-current-principal-required')
      expect(storage.prepare<{ count: number }>(
        'SELECT COUNT(*) AS count FROM boss_agent_owner_capability_tickets WHERE tenant_id=? AND user_id=?',
      ).get(tenantId, 'admin-a')?.count).toBe(1)
    }
  }, 30_000)
})

/**
 * TASK-OMU-11 / TEST-OMU-037~040：同租户 U1/U2 与跨租户的持久化归属谓词。
 * 这里的断言针对服务端服务层（网关 RPC 的身份字段在 TASK-05 已断言剥离），
 * 覆盖会话映射、确认卡/草稿、幂等记录与工作区路径。
 */
import { mkdtempSync, mkdirSync, rmSync, readdirSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { OWNER_CONFIRMATION_ACTION } from '@boss-agent/contracts'
import { OwnerService, OwnerSessionAdapter } from '@boss-agent/owner-web'
import { BossAgentStorage } from '@boss-agent/storage'
import { loadMigrations } from '@boss-agent/storage/migrations'
import { FakeHarnessRuntime } from '../helpers/fake-harness-runtime.js'

const migrationsDir = fileURLToPath(new URL('../../storage/migrations/', import.meta.url))
const directories: string[] = []

afterEach(() => {
  while (directories.length) rmSync(directories.pop()!, { recursive: true, force: true })
})

interface Fixture {
  storage: BossAgentStorage
  owners: OwnerService
  sessions: OwnerSessionAdapter
  runtime: FakeHarnessRuntime
  directory: string
}

function fixture(): Fixture {
  const directory = mkdtempSync(join(tmpdir(), 'boss-agent-omu-isolation-'))
  directories.push(directory)
  const storage = BossAgentStorage.open(join(directory, 'owner.db'))
  storage.runMigrations(loadMigrations(migrationsDir))
  const owners = new OwnerService(storage)
  const initialized = owners.initializeOwner('tenant-a', 'owner-a')
  owners.changePassword('tenant-a', 'owner-a', initialized.initialPassword, 'owner-a-password-1')
  const runtimeHome = join(directory, 'harness-home')
  mkdirSync(runtimeHome, { recursive: true, mode: 0o700 })
  const runtime = new FakeHarnessRuntime(runtimeHome, {
    runtimeGeneration: 'generation-1', authority: '127.0.0.1:3000',
    profileVersion: 'owner-v1', harnessCommit: '46a7f68',
  })
  const sessions = new OwnerSessionAdapter(storage, owners, runtime)
  return { storage, owners, sessions, runtime, directory }
}

function activate(f: Fixture, tenantId: string, userId: string): void {
  if (tenantId === 'tenant-a' && userId === 'owner-a') return
  const created = f.owners.createPrincipal(
    { tenantId: 'tenant-a', userId: 'owner-a', role: 'admin' },
    { userId, role: 'admin', displayName: userId },
  )
  f.owners.changePassword(tenantId, userId, created.initialPassword, `${userId}-password-1`)
}

function bootstrapTenantB(f: Fixture): void {
  // 跨租户 principal 直接落库；生产创建路径始终限定 admin 的自身 tenant。
  const timestamp = '2026-12-02T00:00:00.000Z'
  f.storage.prepare(
    `INSERT INTO boss_agent_owner_principals
      (tenant_id,user_id,role,password_salt,password_hash,must_change,failed_attempts,disabled,display_name,created_at,updated_at)
     VALUES ('tenant-b','owner-a','admin','salt','hash',0,0,0,'tenant-b owner',?,?)`,
  ).run(timestamp, timestamp)
  f.storage.prepare(
    `INSERT INTO boss_agent_owner_employee_definitions
      (tenant_id,employee_id,version,name,description,persona,skills_json,connection_ids_json,
       tools_json,scopes_json,status,created_at)
     VALUES ('tenant-b','ai-butler',1,'Boss Agent','','','[]','[]','[]','[]','published',?)`,
  ).run(timestamp)
}

function principal(tenantId: string, userId: string) {
  return { tenantId, userId, role: 'admin' as const }
}

describe('TASK-OMU-11 · TEST-OMU-037 会话映射跨用户/跨租户不可见', () => {
  it('同租户 U1/U2 与跨租户 U3 的 ownedHarnessSessionIds 互不交叉', async () => {
    const f = fixture()
    activate(f, 'tenant-a', 'owner-a')
    activate(f, 'tenant-a', 'user-2')
    bootstrapTenantB(f)
    const p1 = principal('tenant-a', 'owner-a')
    const p2 = principal('tenant-a', 'user-2')
    const p3 = principal('tenant-b', 'owner-a')
    const s1 = await f.sessions.currentButlerSession(p1)
    const s2 = await f.sessions.currentButlerSession(p2)
    const s3 = await f.sessions.currentButlerSession(p3)
    expect(f.sessions.ownedHarnessSessionIds(p1)).toContain(s1.sessionId)
    expect(f.sessions.ownedHarnessSessionIds(p1)).not.toContain(s2.sessionId)
    expect(f.sessions.ownedHarnessSessionIds(p1)).not.toContain(s3.sessionId)
    expect(f.sessions.ownedHarnessSessionIds(p2)).not.toContain(s1.sessionId)
    expect(f.sessions.ownedHarnessSessionIds(p3)).toEqual([s3.sessionId])
    expect(() => f.sessions.assertCurrentSession(p2, s1.sessionId)).toThrow('session-ownership-denied')
    expect(() => f.sessions.assertCurrentSession(p3, s1.sessionId)).toThrow('session-ownership-denied')
  })
})

describe('TASK-OMU-11 · TEST-OMU-038 确认卡与智能助手草稿按 tenant+user 隔离', () => {
  it('两条同租户 principal 的确认卡/草稿不能互相 approve 或 decide', () => {
    const f = fixture()
    activate(f, 'tenant-a', 'owner-a')
    activate(f, 'tenant-a', 'user-2')
    const p1 = principal('tenant-a', 'owner-a')
    const p2 = principal('tenant-a', 'user-2')
    const actor1 = { kind: 'human-owner', channel: 'owner-ui', sessionId: 'login-u1' } as const
    const actor2 = { kind: 'human-owner', channel: 'owner-ui', sessionId: 'login-u2' } as const
    f.owners.createEmployee(p1, { employeeId: 'employee-1', name: 'Employee One', idempotencyKey: 'create-employee-1' })
    const challenge = f.owners.requestConfirmation(p1, actor1, {
      action: OWNER_CONFIRMATION_ACTION.publishEmployee, resourceId: 'employee-1', resourceVersion: 1,
      params: { employeeId: 'employee-1', version: 1, publish: true },
    }) as { confirmation: { confirmationId: string }; nonce: string }
    expect(() => f.owners.approveConfirmation(p2, actor2, challenge.confirmation.confirmationId, challenge.nonce))
      .toThrow(/confirmation-not-found|confirmation-nonce-invalid/)
    const draft = f.owners.createButlerDraft(p1, {
      kind: OWNER_CONFIRMATION_ACTION.publishEmployee, resourceId: 'employee-1', resourceVersion: 1,
      payload: { employeeId: 'employee-1', version: 1, publish: true }, idempotencyKey: 'draft-by-u1',
    })
    expect(() => f.owners.decideButlerDraft(p2, actor2, {
      draftId: draft.draftId, approved: true,
    })).toThrow(/butler-draft-not-found|butler-draft-actor-denied/)
    expect(f.owners.getButlerState(p2).drafts).toEqual([])
  })
})

describe('TASK-OMU-11 · TEST-OMU-039 幂等记录按 tenant+user+action+key 隔离', () => {
  it('U2 使用 U1 的幂等键不会命中 U1 的缓存结果', () => {
    const f = fixture()
    activate(f, 'tenant-a', 'owner-a')
    activate(f, 'tenant-a', 'user-2')
    const p1 = principal('tenant-a', 'owner-a')
    const p2 = principal('tenant-a', 'user-2')
    const input = {
      connectionId: 'metrics', type: 'sqlite' as const,
      config: {}, idempotencyKey: 'shared-key',
    }
    const first = f.owners.createConnection(p1, input)
    const second = f.owners.createConnection(p2, { ...input, config: { different: true } })
    expect(second.connectionId).toBe(first.connectionId)
    const rows = f.storage.prepare<{ user_id: string }>(
      `SELECT user_id FROM boss_agent_owner_operations WHERE tenant_id='tenant-a' AND key='shared-key' AND action='connection.create'`,
    ).all()
    expect(rows.map(row => row.user_id).sort()).toEqual(['owner-a', 'user-2'])
  })
})

describe('TASK-OMU-11 · TEST-OMU-040 工作区物理目录与知识 subject 边界', () => {
  it('同租户不同用户的工作区目录分离；知识 subject 只能由登录会话派生', async () => {
    const f = fixture()
    activate(f, 'tenant-a', 'owner-a')
    activate(f, 'tenant-a', 'user-2')
    const p1 = principal('tenant-a', 'owner-a')
    const p2 = principal('tenant-a', 'user-2')
    await f.sessions.currentButlerSession(p1)
    await f.sessions.currentButlerSession(p2)
    const paths = readdirSync(join(f.directory, 'Boss Agent-租户工作区', 'tenant-a'))
    expect(paths.sort()).toEqual(['owner-a', 'user-2'])

    const source = fileURLToPath(new URL('../../apps/owner-web/src/server/owner-gateway.ts', import.meta.url))
    const { readFileSync } = await import('node:fs')
    const gateway = readFileSync(source, 'utf8')
    expect(gateway).toContain('principalOf(login)')
    const selfJoinSlice = gateway.slice(gateway.indexOf("case 'knowledge/self-join'"))
    expect(selfJoinSlice.slice(0, 1600)).toContain('principal.userId')
    expect(selfJoinSlice.slice(0, 1600)).not.toContain('args.subject')
  })
})

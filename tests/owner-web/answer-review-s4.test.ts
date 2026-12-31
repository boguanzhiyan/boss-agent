// K2-EVAL-02 任务 5 S4：未复核标记呈现（审计投影读路径）+ 降级统计（D7）+ §7
// 审计字段补齐。覆盖三面：
// 1) answer-review-audit 内部桥：dimensions/evidenceDigest 紧凑字符串落审计、
//    degraded → answerReviewDegraded 独立布尔（toolName 仍 boss_agent_owner_answer.review）；
// 2) answer-review/stats owner RPC：D7 窗口/最小样本/阈值判定（不足样本 measured=false）；
// 3) answer-review/status owner RPC：属主校验 + 按 harnessSessionId/turn 投影判定；
//    非 Owner 名下会话拒绝。
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import {
  OwnerConnectionService, OwnerGateway, OwnerNativeToolService, OwnerOperationJournal,
  OwnerService, OwnerSessionAdapter, ReadOnlyConnectionExecutor,
} from '@boss-agent/owner-web'
import { OwnerReadOnlyService } from '@boss-agent/capability-api/lib/owner-readonly.js'
import { BossAgentStorage } from '@boss-agent/storage'
import { loadMigrations } from '@boss-agent/storage/migrations'
import { CredentialVault } from '@boss-agent/credential-vault'
import { FakeHarnessRuntime } from '../helpers/fake-harness-runtime.js'
import { FakeKms } from '../helpers/fake-kms.js'

const migrationsDir = fileURLToPath(new URL('../../storage/migrations/', import.meta.url))
const directories: string[] = []
const cleanups: Array<() => void | Promise<void>> = []

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!()
  while (directories.length) rmSync(directories.pop()!, { recursive: true, force: true })
})

interface Auth { readonly cookie: string; readonly csrf: string }

async function fixture(): Promise<{
  storage: BossAgentStorage
  rpc(auth: Auth, method: string, args?: Record<string, unknown>): Promise<{ status: number; body: Record<string, any> }>
  login(): Promise<Auth>
  /** 属主会话（butler mapping 行真实存在——内部桥按 harness 会话反查身份，fail-closed）。 */
  createOwnedSession(auth: Auth): Promise<{ harnessSessionId: string }>
  internal(method: string, body: Record<string, unknown>): Promise<{ status: number; body: Record<string, any> }>
  auditRows(): Array<Record<string, unknown>>
}> {
  const directory = mkdtempSync(join(tmpdir(), 'boss-agent-owner-review-s4-'))
  directories.push(directory)
  const storage = BossAgentStorage.open(join(directory, 'owner.db'))
  storage.runMigrations(loadMigrations(migrationsDir))
  const owners = new OwnerService(storage)
  const initialized = owners.initializeOwner('tenant-a', 'owner-a')
  // must_change 账号不能发业务 RPC（task-bridge fixture 同款）：先改密再登录。
  owners.changePassword('tenant-a', 'owner-a', initialized.initialPassword, 's4-owner-password')
  // TEST-OMU-082 夹具对齐：home 嵌套在私有 mkdtemp 内，适配器托管根
  // （Boss Agent-租户工作区/Boss Agent-AI-员工工作区）不得逃逸到共享 TMPDIR 造成跨用例污染。
  const runtimeHome = join(directory, 'harness-home')
  mkdirSync(runtimeHome, { recursive: true, mode: 0o700 })
  const runtime = new FakeHarnessRuntime(runtimeHome, {
    runtimeGeneration: 'generation-1', authority: '127.0.0.1:3000',
    profileVersion: 'owner-v1', harnessCommit: '46a7f68',
  })
  const sessions = new OwnerSessionAdapter(storage, owners, runtime)
  const vault = CredentialVault.open(join(directory, 'credentials.db'), new FakeKms(), 'data-source')
  const journal = new OwnerOperationJournal(storage)
  const connections = new OwnerConnectionService(
    owners, vault, new ReadOnlyConnectionExecutor({ sqliteRoots: [directory] }),
    journal,
  )
  const analysis = new OwnerReadOnlyService(storage, owners, sessions, connections, journal)
  const nativeTools = new OwnerNativeToolService(sessions, analysis, owners, connections)
  const gateway = new OwnerGateway(storage, {
    owners, connections, sessions, runtime, analysis, capabilities: analysis, nativeTools,
  }, { toolBridgeToken: 'synthetic-native-bridge-token-abcdefghijklmnopqrstuvwxyz-1234567890' })
  const origin = await gateway.listen()
  cleanups.push(async () => {
    await gateway.close()
    vault.close()
    storage.close()
  })

  const login = async (): Promise<Auth> => {
    const response = await fetch(`${origin}/login`, {
      method: 'POST', headers: { 'content-type': 'application/json', origin },
      body: JSON.stringify({ tenantId: 'tenant-a', userId: 'owner-a', password: 's4-owner-password' }),
    })
    const body = await response.json() as Record<string, unknown>
    const setCookie = (response.headers as Headers & { getSetCookie?: () => string[] }).getSetCookie?.().join('; ')
      ?? response.headers.get('set-cookie') ?? ''
    const session = /boss-agent-session=([^;]+)/u.exec(setCookie)?.[1] ?? ''
    const csrfCookie = /boss-agent-csrf=([^;]+)/u.exec(setCookie)?.[1] ?? ''
    if (session === '' || csrfCookie === '') throw new Error(`fixture-login-cookie-missing: ${JSON.stringify(body).slice(0,200)} setCookie=${setCookie.slice(0,200)}`)
    return { cookie: `boss-agent-session=${session}; boss-agent-csrf=${csrfCookie}`, csrf: String(body.csrf ?? '') }
  }

  const rpc = async (auth: Auth, method: string, args: Record<string, unknown> = {}) => {
    const response = await fetch(`${origin}/api/boss-agent/owner/${method}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: auth.cookie, 'x-boss-agent-csrf': auth.csrf, origin },
      body: JSON.stringify({ payload: { args } }),
    })
    return { status: response.status, body: await response.json() as Record<string, any> }
  }

  // 属主会话：butler/session 确保 butler 会话存在（ensureButlerSession +
  // createNativeSession），mapping 行真实存在——内部桥按 harness 会话反查身份。
  const createOwnedSession = async (auth: Auth) => {
    const sessionId = await this_butler(auth)
    return { harnessSessionId: sessionId }
  }
  async function this_butler(auth: Auth): Promise<string> {
    const { body } = await rpc(auth, 'butler/session')
    const sessionId = (body.result?.value as { sessionId?: string } | undefined)?.sessionId
    if (typeof sessionId !== 'string' || sessionId === '') {
      throw new Error(`fixture-butler-session-missing: ${JSON.stringify(body).slice(0, 200)}`)
    }
    return sessionId
  }

  const internal = async (method: string, body: Record<string, unknown>) => {
    const response = await fetch(`${origin}/internal/boss-agent/runtime/${method}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer synthetic-native-bridge-token-abcdefghijklmnopqrstuvwxyz-1234567890' },
      body: JSON.stringify(body),
    })
    return { status: response.status, body: await response.json() as Record<string, any> }
  }

  const auditRows = () => storage.prepare<Record<string, unknown>>(
    'SELECT * FROM boss_agent_audit_events WHERE tool_name=? ORDER BY seq ASC',
  ).all('boss_agent_owner_answer.review') as Array<Record<string, unknown>>

  return { storage, rpc, login, createOwnedSession, internal, auditRows }
}

/** 审计桥入参（host-runtime 过桥后的紧凑形态——§7 白名单只收字符串/数值/布尔）。 */
function auditBody(overrides: Record<string, unknown>): Record<string, unknown> {
  return {
    sessionId: 'sess-native-1', turn: 1, outcome: 'pass',
    dimensions: 'intent:1,capability:1,evidence:1,citation:1',
    evidenceDigest: 't:1,c:2,r:2',
    ...overrides,
  }
}

describe('Answer Review S4：审计字段 + 降级统计 + 标记投影', () => {
  it('answer-review-audit 落 dimensions/evidenceDigest 紧凑字符串与 degraded 独立布尔', async () => {
    const f = await fixture()
    const auth = await f.login()
    const owned = await f.createOwnedSession(auth)
    expect((await f.internal('answer-review-audit', auditBody({ sessionId: owned.harnessSessionId }))).status).toBe(200)
    expect((await f.internal('answer-review-audit', auditBody({
      sessionId: owned.harnessSessionId, outcome: 'unavailable', reason: 'review-timeout', degraded: true,
    }))).status).toBe(200)
    const rows = f.auditRows()
    expect(rows.length).toBe(2)
    const first = JSON.parse(rows[0]!['arguments_snapshot'] as string) as Record<string, unknown>
    expect(first['dimensions']).toBe('intent:1,capability:1,evidence:1,citation:1')
    expect(first['evidenceDigest']).toBe('t:1,c:2,r:2')
    expect(first['answerReviewDegraded']).toBeUndefined()
    const second = JSON.parse(rows[1]!['arguments_snapshot'] as string) as Record<string, unknown>
    expect(second['answerReviewDegraded']).toBe(true)
    expect(second['event']).toBe('unavailable')
  })

  it('answer-review/stats 按 D7 口径返回计数；样本不足时 measured=false 不判定', async () => {
    const f = await fixture()
    const auth = await f.login()
    const owned = await f.createOwnedSession(auth)
    for (let i = 0; i < 3; i++) {
      await f.internal('answer-review-audit', auditBody({
        sessionId: owned.harnessSessionId, turn: i + 1,
        outcome: i === 2 ? 'unavailable' : 'pass',
        ...(i === 2 ? { degraded: true } : {}),
      }))
    }
    const { body } = await f.rpc(auth, 'answer-review/stats')
    const stats = body.result.value as Record<string, unknown>
    expect(stats['reviewed']).toBe(3)
    expect(stats['unavailable']).toBe(1)
    expect(stats['threshold']).toBe(0.05)
    // D7：最小样本 50 未达 → 只记录数据不判定达标。
    expect(stats['measured']).toBe(false)
    expect((stats['counts'] as Record<string, number>)['pass']).toBe(2)
  })

  it('answer-review/status 只投影 Owner 名下会话的判定；未记录 turn 不返回', async () => {
    const f = await fixture()
    const auth = await f.login()
    const owned = await f.createOwnedSession(auth)
    const nativeId = owned.harnessSessionId
    await f.internal('answer-review-audit', auditBody({
      sessionId: nativeId, turn: 1, outcome: 'unavailable_high_risk',
      reason: 'review-timeout', degraded: true,
    }))
    await f.internal('answer-review-audit', auditBody({ sessionId: nativeId, turn: 3, outcome: 'pass' }))
    const status = async (args: Record<string, unknown>) =>
      (await f.rpc(auth, 'answer-review/status', args)).body
    // turn 2 无记录 → 不返回；turn 1/3 投影 outcome/degraded。
    const value = (await status({ sessionId: nativeId, turns: [1, 2, 3] })).result.value as Record<string, unknown>
    expect(Object.keys(value).sort()).toEqual([`${nativeId}#1`, `${nativeId}#3`])
    expect(value[`${nativeId}#1`]).toMatchObject({ outcome: 'unavailable_high_risk', degraded: true, reason: 'review-timeout' })
    expect(value[`${nativeId}#3`]).toMatchObject({ outcome: 'pass', degraded: false })
    // 属主校验：非名下会话拒绝。
    const denied = await status({ sessionId: 'sess-foreign', turns: [1] })
    expect((denied.error as { code?: string }).code).toBe('session-ownership-denied')
    // turns 非法形态拒绝。
    const invalid = await status({ sessionId: nativeId, turns: 'all' })
    expect((invalid.error as { code?: string }).code).toBe('turns-invalid')
  })

  it('2026-12-11 折叠投影：reject 纠偏后 pass 的 turn 投影 steered 计数与最近拦截原因', async () => {
    const f = await fixture()
    const auth = await f.login()
    const owned = await f.createOwnedSession(auth)
    const nativeId = owned.harnessSessionId
    // turn 1：reject ×2 纠偏后 pass（真实栈 reject→reject→pass 链形态）。
    await f.internal('answer-review-audit', auditBody({
      sessionId: nativeId, turn: 1, outcome: 'reject',
      reason: 'data-fidelity: 回答中的数字（999）在查询结果中找不到来源',
      fidelityViolation: 'fabricated-number', steerRounds: 1,
    }))
    await f.internal('answer-review-audit', auditBody({
      sessionId: nativeId, turn: 1, outcome: 'reject',
      reason: 'data-fidelity: 回答中的数字（888）在查询结果中找不到来源',
      fidelityViolation: 'fabricated-number', steerRounds: 2,
    }))
    await f.internal('answer-review-audit', auditBody({ sessionId: nativeId, turn: 1, outcome: 'pass' }))
    // turn 2：一次 pass，无纠偏。
    await f.internal('answer-review-audit', auditBody({ sessionId: nativeId, turn: 2, outcome: 'pass' }))
    const value = (await f.rpc(auth, 'answer-review/status', { sessionId: nativeId, turns: [1, 2] })).body.result.value as Record<string, any>
    expect(value[`${nativeId}#1`]).toMatchObject({
      outcome: 'pass',
      steered: 2,
      lastRejectReason: 'data-fidelity: 回答中的数字（888）在查询结果中找不到来源',
    })
    expect(value[`${nativeId}#2`]).toMatchObject({ outcome: 'pass', steered: 0, lastRejectReason: '' })
  })
})

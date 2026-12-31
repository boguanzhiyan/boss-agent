import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { OWNER_CONFIRMATION_ACTION } from '@boss-agent/contracts'
import { CredentialVault } from '@boss-agent/credential-vault'
import { OwnerReadOnlyService } from '@boss-agent/capability-api/lib/owner-readonly.js'
import {
  OwnerConnectionService,
  OwnerGateway,
  OwnerNativeToolService,
  OwnerOperationJournal,
  OwnerService,
  OwnerSessionAdapter,
  ReadOnlyConnectionExecutor,
  type KnowledgeRuntimeService,
} from '@boss-agent/owner-web'
import { BossAgentStorage } from '@boss-agent/storage'
import { loadMigrations } from '@boss-agent/storage/migrations'
import { FakeHarnessRuntime } from '../helpers/fake-harness-runtime.js'
import { FakeKms } from '../helpers/fake-kms.js'

const migrationsDir = fileURLToPath(new URL('../../storage/migrations/', import.meta.url))
const directories: string[] = []
const cleanups: Array<() => void | Promise<void>> = []

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!()
  while (directories.length) rmSync(directories.pop()!, { recursive: true, force: true })
})

const BRIDGE = 'Bearer synthetic-native-bridge-token-abcdefghijklmnopqrstuvwxyz-1234567890'

async function fixture(options: {
  knowledgeRuntime?: KnowledgeRuntimeService
  /** 接入引导桩：验证内部路由是否真的走到了服务层（null = 未装配）。 */
  integration?: { proposeConnection: (...args: unknown[]) => Promise<unknown> } | null
} = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'boss-agent-owner-task-bridge-'))
  directories.push(directory)
  const storage = BossAgentStorage.open(join(directory, 'owner.db'))
  storage.runMigrations(loadMigrations(migrationsDir))
  const owners = new OwnerService(storage)
  const initialized = owners.initializeOwner('tenant-a', 'owner-a')
  owners.changePassword('tenant-a', 'owner-a', initialized.initialPassword, 'bridge-owner-password')
  // TEST-OMU-082 夹具对齐：home 嵌套在私有 mkdtemp 内，托管根不逃逸共享 TMPDIR。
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
    owners, vault, new ReadOnlyConnectionExecutor({ sqliteRoots: [directory] }), journal,
  )
  const analysis = new OwnerReadOnlyService(storage, owners, sessions, connections, journal)
  const nativeTools = new OwnerNativeToolService(
    sessions, analysis, owners, connections,
    (options.integration ?? undefined) as unknown as ConstructorParameters<typeof OwnerNativeToolService>[4],
  )
  const gateway = new OwnerGateway(storage, {
    owners, connections, sessions, runtime, analysis, capabilities: analysis, nativeTools,
    ...(options.knowledgeRuntime ? { knowledgeRuntime: options.knowledgeRuntime } : {}),
  }, { toolBridgeToken: 'synthetic-native-bridge-token-abcdefghijklmnopqrstuvwxyz-1234567890' })
  const origin = await gateway.listen()
  cleanups.push(async () => {
    await gateway.close()
    vault.close()
    storage.close()
  })

  async function request(path: string, options: { body?: unknown; authorization?: string } = {}) {
    return fetch(`${origin}${path}`, {
      method: 'POST',
      headers: {
        ...(options.body === undefined ? {} : { 'content-type': 'application/json' }),
        ...(options.authorization ? { authorization: options.authorization } : {}),
      },
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
    })
  }

  async function rpc(method: string, args: Record<string, unknown> = {}, auth?: { cookie: string; csrf: string }) {
    const response = await fetch(`${origin}/api/boss-agent/owner/${method}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin,
        ...(auth ? { cookie: auth.cookie, 'x-boss-agent-csrf': auth.csrf } : {}),
      },
      body: JSON.stringify({ payload: { args } }),
    })
    return { response, body: await response.json() as Record<string, any> }
  }

  async function login() {
    const response = await fetch(`${origin}/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin },
      body: JSON.stringify({ tenantId: 'tenant-a', userId: 'owner-a', password: 'bridge-owner-password' }),
    })
    const body = await response.json() as Record<string, unknown>
    const entries = (response.headers as Headers & { getSetCookie?: () => string[] }).getSetCookie?.() ?? []
    const cookieOf = (name: string): string =>
      entries.find(entry => entry.startsWith(`${name}=`))?.split(';')[0].slice(name.length + 1) ?? ''
    return {
      body,
      cookie: `boss-agent-session=${cookieOf('boss-agent-session')}; boss-agent-csrf=${cookieOf('boss-agent-csrf')}`,
      csrf: String(body.csrf ?? ''),
    }
  }

  return { directory, storage, owners, sessions, request, rpc, login, initialized }
}

describe('butler task bridge endpoints', () => {
  it('creates, assigns, reports and verifies task cards over the runtime bridge with auth enforced', async () => {
    const f = await fixture()
    const auth = await f.login()
    expect(auth.body.passwordChangeRequired).toBe(false)
    const sessions = await f.rpc('session/list', {}, auth)
    const butlerNativeSessionId = sessions.body.result.value.find((item: Record<string, unknown>) =>
      item.employeeDefinitionId === 'ai-butler' && typeof item.sessionId === 'string')?.sessionId
    expect(typeof butlerNativeSessionId).toBe('string')

    // Publish an expert and give it a session.
    await f.rpc('employee/create', {
      employeeId: 'analyst', name: 'Analyst', skills: ['analysis'],
      tools: ['connection.query', 'data.analyze'], scopes: ['metrics:read'],
      idempotencyKey: 'create-analyst',
    }, auth)
    const publishing = await f.rpc('confirmation/request', {
      action: OWNER_CONFIRMATION_ACTION.publishEmployee,
      resourceId: 'analyst', resourceVersion: 1,
      params: { employeeId: 'analyst', version: 1, publish: true },
    }, auth)
    const publishChallenge = publishing.body.result.value
    await f.rpc('confirmation/approve', {
      confirmationId: publishChallenge.confirmation.confirmationId, nonce: publishChallenge.nonce,
    }, auth)
    await f.rpc('employee/publish', {
      employeeId: 'analyst', resourceVersion: 1,
      confirmationId: publishChallenge.confirmation.confirmationId, nonce: publishChallenge.nonce,
      idempotencyKey: 'publish-analyst',
    }, auth)
    await f.rpc('employee/project', { employeeDefinitionId: 'analyst', employeeDefinitionVersion: 1 }, auth)
    const expertSession = await f.rpc('session/create', {}, auth)
    const expertSessionId = expertSession.body.result.value.employeeSessionId
    const expertNativeSessionId = expertSession.body.result.value.sessionId

    // Auth: missing bearer token is denied before anything else.
    expect((await f.request('/internal/boss-agent/runtime/butler-task-assign', {
      body: { sessionId: butlerNativeSessionId, turn: 1, callId: 'unauth-1', action: 'assign' },
    })).status).toBe(403)

    // An expert session cannot drive the butler dispatch tool.
    expect((await f.request('/internal/boss-agent/runtime/butler-task-assign', {
      authorization: BRIDGE,
      body: {
        sessionId: expertNativeSessionId, turn: 1, callId: 'expert-dispatch-denied',
        action: 'assign', title: 'x', brief: 'x', deliverable: 'x',
        acceptanceCriteria: ['c1'], employeeId: 'analyst', employeeSessionId: expertSessionId,
      },
    })).status).toBe(403)

    // Butler assigns a card; the result carries dispatch evidence.
    const assignResponse = await f.request('/internal/boss-agent/runtime/butler-task-assign', {
      authorization: BRIDGE,
      body: {
        sessionId: butlerNativeSessionId, turn: 1, callId: 'butler-task-1',
        action: 'assign',
        title: '整理季度财务摘要',
        brief: '已有连接 finance-db。',
        deliverable: '季度摘要',
        acceptanceCriteria: ['包含收入与成本', '数字与账目一致'],
        priority: 2,
        employeeId: 'analyst',
        employeeSessionId: expertSessionId,
      },
    })
    expect(assignResponse.status).toBe(200)
    const assigned = (await assignResponse.json() as any).result.value
    expect(assigned.task).toMatchObject({
      title: '整理季度财务摘要', status: 'assigned', assignedEmployeeId: 'analyst',
      assignedEmployeeSessionId: expertSessionId,
    })
    expect(assigned.evidence).toEqual({ employeeId: 'analyst', employeeSessionId: expertSessionId })
    const taskId = assigned.task.taskId

    // Idempotent replay of the same call returns the same card.
    const replayResponse = await f.request('/internal/boss-agent/runtime/butler-task-assign', {
      authorization: BRIDGE,
      body: {
        sessionId: butlerNativeSessionId, turn: 1, callId: 'butler-task-1',
        action: 'assign',
        title: '整理季度财务摘要',
        brief: '已有连接 finance-db。',
        deliverable: '季度摘要',
        acceptanceCriteria: ['包含收入与成本', '数字与账目一致'],
        priority: 2,
        employeeId: 'analyst',
        employeeSessionId: expertSessionId,
      },
    })
    expect((await replayResponse.json() as any).result.value.task.taskId).toBe(taskId)

    // The butler session cannot use the expert report tool.
    expect((await f.request('/internal/boss-agent/runtime/task-report', {
      authorization: BRIDGE,
      body: { sessionId: butlerNativeSessionId, turn: 1, callId: 'butler-report-denied', taskId, outcome: 'done', summary: 'x' },
    })).status).toBe(403)

    // Expert reports done over the bridge.
    const reportResponse = await f.request('/internal/boss-agent/runtime/task-report', {
      authorization: BRIDGE,
      body: {
        sessionId: expertNativeSessionId, turn: 2, callId: 'expert-report-1',
        taskId, outcome: 'done', summary: '摘要已完成', deliverableRef: 'reports/q3.md',
      },
    })
    expect(reportResponse.status).toBe(200)
    expect((await reportResponse.json() as any).result.value.task.status).toBe('reported_done')

    // Butler verifies; accepted moves the card to done.
    const verifyResponse = await f.request('/internal/boss-agent/runtime/butler-task-assign', {
      authorization: BRIDGE,
      body: {
        sessionId: butlerNativeSessionId, turn: 2, callId: 'butler-task-verify-1',
        action: 'verify', taskId, accepted: true, note: '验收通过',
      },
    })
    expect(verifyResponse.status).toBe(200)
    expect((await verifyResponse.json() as any).result.value.task.status).toBe('done')

    // Butler state read over the bridge includes the task card.
    const statusResponse = await f.request('/internal/boss-agent/runtime/butler-status', {
      authorization: BRIDGE,
      body: { sessionId: butlerNativeSessionId, turn: 3, callId: 'butler-status-tasks' },
    })
    expect(statusResponse.status).toBe(200)
    const state = (await statusResponse.json() as any).result.value
    expect(state.tasks).toHaveLength(1)
    expect(state.tasks[0]).toMatchObject({ taskId, status: 'done' })
  })

  it('rejects blocked reports without reason and unknown experts reporting foreign cards', async () => {
    const f = await fixture()
    const auth = await f.login()
    const sessions = await f.rpc('session/list', {}, auth)
    const butlerNativeSessionId = sessions.body.result.value.find((item: Record<string, unknown>) =>
      item.employeeDefinitionId === 'ai-butler' && typeof item.sessionId === 'string')?.sessionId

    await f.rpc('employee/create', {
      employeeId: 'analyst', name: 'Analyst', skills: ['analysis'],
      idempotencyKey: 'create-analyst',
    }, auth)
    const publishing = await f.rpc('confirmation/request', {
      action: OWNER_CONFIRMATION_ACTION.publishEmployee,
      resourceId: 'analyst', resourceVersion: 1,
      params: { employeeId: 'analyst', version: 1, publish: true },
    }, auth)
    const publishChallenge = publishing.body.result.value
    await f.rpc('confirmation/approve', {
      confirmationId: publishChallenge.confirmation.confirmationId, nonce: publishChallenge.nonce,
    }, auth)
    await f.rpc('employee/publish', {
      employeeId: 'analyst', resourceVersion: 1,
      confirmationId: publishChallenge.confirmation.confirmationId, nonce: publishChallenge.nonce,
      idempotencyKey: 'publish-analyst',
    }, auth)
    await f.rpc('employee/project', { employeeDefinitionId: 'analyst', employeeDefinitionVersion: 1 }, auth)
    const expertSession = await f.rpc('session/create', {}, auth)
    const expertSessionId = expertSession.body.result.value.employeeSessionId
    const expertNativeSessionId = expertSession.body.result.value.sessionId

    const assignResponse = await f.request('/internal/boss-agent/runtime/butler-task-assign', {
      authorization: BRIDGE,
      body: {
        sessionId: butlerNativeSessionId, turn: 1, callId: 'butler-task-2',
        action: 'assign',
        title: '整理季度财务摘要', brief: '上下文已侦察。', deliverable: '季度摘要',
        acceptanceCriteria: ['包含收入与成本'],
        employeeId: 'analyst', employeeSessionId: expertSessionId,
      },
    })
    const taskId = (await assignResponse.json() as any).result.value.task.taskId

    // blocked without a reason is rejected.
    expect((await f.request('/internal/boss-agent/runtime/task-report', {
      authorization: BRIDGE,
      body: { sessionId: expertNativeSessionId, turn: 1, callId: 'blocked-no-reason', taskId, outcome: 'blocked', summary: '受阻' },
    })).status).toBe(403)

    // A foreign expert session cannot report the card.
    await f.rpc('employee/create', {
      employeeId: 'other', name: 'Other', skills: ['x'], idempotencyKey: 'create-other',
    }, auth)
    const publishingOther = await f.rpc('confirmation/request', {
      action: OWNER_CONFIRMATION_ACTION.publishEmployee,
      resourceId: 'other', resourceVersion: 1,
      params: { employeeId: 'other', version: 1, publish: true },
    }, auth)
    const otherChallenge = publishingOther.body.result.value
    await f.rpc('confirmation/approve', {
      confirmationId: otherChallenge.confirmation.confirmationId, nonce: otherChallenge.nonce,
    }, auth)
    await f.rpc('employee/publish', {
      employeeId: 'other', resourceVersion: 1,
      confirmationId: otherChallenge.confirmation.confirmationId, nonce: otherChallenge.nonce,
      idempotencyKey: 'publish-other',
    }, auth)
    await f.rpc('employee/project', { employeeDefinitionId: 'other', employeeDefinitionVersion: 1 }, auth)
    const otherSession = await f.rpc('session/create', {}, auth)
    const foreignResponse = await f.request('/internal/boss-agent/runtime/task-report', {
      authorization: BRIDGE,
      body: {
        sessionId: otherSession.body.result.value.sessionId, turn: 1, callId: 'foreign-report',
        taskId, outcome: 'done', summary: '越权上报',
      },
    })
    expect(foreignResponse.status).toBe(400)
  })

  describe('W5.3 knowledge runtime bridge endpoints', () => {
    /** 记录每次调用的入参（供权限面/审计面断言），可编程返回值或抛错。 */
    function fakeKnowledgeRuntime(): KnowledgeRuntimeService & { calls: Array<{ method: string; input: Record<string, unknown> }> } {
      const calls: Array<{ method: string; input: Record<string, unknown> }> = []
      return {
        calls,
        async search(input) {
          calls.push({ method: 'search', input: { ...input } })
          return { hits: [], totalHits: 0, vectorDegraded: true }
        },
        async getDocument(input) {
          calls.push({ method: 'getDocument', input: { ...input } })
          return { documentId: input.documentId, status: 'indexed', version: 1 }
        },
        async ingestDocument(input) {
          calls.push({ method: 'ingestDocument', input: { ...input } })
          return { documentId: 'doc-x', version: 1, reused: false, jobId: 'job-x', status: 'queued' }
        },
        async retryJob(input) {
          calls.push({ method: 'retryJob', input: { ...input } })
          return { documentId: input.documentId, jobId: 'job-y', status: 'queued' }
        },
      }
    }

    it('routes the four knowledge methods to the runtime adapter with server-derived identity and fail-closed gates', async () => {
      const runtime = fakeKnowledgeRuntime()
      const f = await fixture({ knowledgeRuntime: runtime })
      // 注：task-bridge 基线 2 例（session/create 无参 defaults 覆写竞态）为
      // 存量失败（46ad2f1 引入即失败，W4 批复已归因），本用例显式传
      // employeeDefinitionId 规避，与该基线无关。
      const auth = await f.login()
      const sessions = await f.rpc('session/list', {}, auth)
      const butlerNativeSessionId = sessions.body.result.value.find((item: Record<string, unknown>) =>
        item.employeeDefinitionId === 'ai-butler' && typeof item.sessionId === 'string')?.sessionId
      expect(typeof butlerNativeSessionId).toBe('string')

      // 未装配适配器 = fail-closed（整个端点族拒绝，而非静默放行；
      // knowledge-runtime-not-configured 走 sendError 非 403 词表 → 400）
      const bare = await fixture()
      expect((await bare.request('/internal/boss-agent/runtime/knowledge-search', {
        authorization: BRIDGE,
        body: { sessionId: butlerNativeSessionId, query: 'x' },
      })).status).toBe(400)

      // search：入参透传 + 身份只服务端派生（请求体无身份输入面）
      const searchResponse = await f.request('/internal/boss-agent/runtime/knowledge-search', {
        authorization: BRIDGE,
        body: { sessionId: butlerNativeSessionId, turn: 1, callId: 'kb-s1', query: '采购', limit: 3 },
      })
      expect(searchResponse.status).toBe(200)
      expect((await searchResponse.json() as any).result.value).toEqual({ hits: [], totalHits: 0, vectorDegraded: true })
      expect(runtime.calls[0].method).toBe('search')
      expect(runtime.calls[0].input.query).toBe('采购')
      expect(runtime.calls[0].input.limit).toBe(3)
      expect(runtime.calls[0].input.tenant).toBe('tenant-a')
      expect(runtime.calls[0].input.subject).toBe('owner-a')
      expect(runtime.calls[0].input.permissions).toEqual(['knowledge:search', 'knowledge:read'])
      expect(runtime.calls[0].input.invokerSubject).toBe('owner-a')
      expect(typeof runtime.calls[0].input.expertInstanceId).toBe('string')
      expect(runtime.calls[0].input.permissions).not.toContain('knowledge:ingest')
      // 请求体伪造身份/权限字段一律无效，不能改变服务端交集锚点。
      const forged = await f.request('/internal/boss-agent/runtime/knowledge-search', {
        authorization: BRIDGE,
        body: {
          sessionId: butlerNativeSessionId, query: '采购',
          tenantId: 'tenant-forged', userId: 'owner-forged',
          permissions: ['knowledge:ingest'], dataScopes: ['*'],
          invokerSubject: 'owner-forged', expertInstanceId: 'expert-forged',
        },
      })
      expect(forged.status).toBe(200)
      expect(runtime.calls[1].input).toMatchObject({
        tenant: 'tenant-a', subject: 'owner-a', invokerSubject: 'owner-a',
        permissions: ['knowledge:search', 'knowledge:read'],
      })
      expect(runtime.calls[1].input.expertInstanceId).not.toBe('expert-forged')

      // 登录用户有三件 KB 权限，但智能助手投影只授予 search/read → 写权限被交集剔除。
      // fake adapter 不做治理，因此仍观察调用，但 permissions 必须是交集结果。
      const ungrantedIngest = await f.request('/internal/boss-agent/runtime/knowledge-ingest-document', {
        authorization: BRIDGE,
        body: { sessionId: butlerNativeSessionId, title: 't', text: '未授予写入' },
      })
      expect(ungrantedIngest.status).toBe(200)
      expect(runtime.calls).toHaveLength(3)
      expect(runtime.calls[2].input.permissions).toEqual(['knowledge:search', 'knowledge:read'])
      expect(runtime.calls[2].input.permissions).not.toContain('knowledge:ingest')

      // 委托锚点审计：只落 ID/权限紧凑字段，不落检索词或文档正文。
      const delegationAudit = f.storage.prepare<{ arguments_snapshot: string | null; message: string | null }>(
        `SELECT arguments_snapshot, message FROM boss_agent_audit_events
         WHERE tool_name='knowledge.delegation.decision' AND kind='AUTHORIZED'
         ORDER BY seq DESC LIMIT 1`,
      ).get()
      expect(delegationAudit?.arguments_snapshot).toContain('invokerSubject')
      expect(delegationAudit?.arguments_snapshot).toContain('expertInstanceId')
      expect(delegationAudit?.arguments_snapshot).not.toContain('采购')
      expect(delegationAudit?.arguments_snapshot).not.toContain('未授予写入')
      expect(delegationAudit?.message).not.toContain('采购')
      expect(delegationAudit?.message).not.toContain('未授予写入')

      // 撤权下一次调用即时生效：投影快照失去 knowledge.search 后权限为空。
      f.storage.prepare(
        `UPDATE boss_agent_owner_employee_projections SET snapshot_json=?
         WHERE tenant_id='tenant-a' AND employee_definition_id='ai-butler' AND employee_definition_version=1`,
      ).run(JSON.stringify({ tools: ['butler.status'], scopes: ['butler.task.dispatch'] }))
      const revoked = await f.request('/internal/boss-agent/runtime/knowledge-search', {
        authorization: BRIDGE,
        body: { sessionId: butlerNativeSessionId, query: '撤权后查询' },
      })
      expect(revoked.status).toBe(200)
      expect(runtime.calls[3].input.permissions).toEqual([])
      expect(runtime.calls[3].input.invokerSubject).toBe('owner-a')
      expect(typeof runtime.calls[3].input.expertInstanceId).toBe('string')
      const revokedAudit = f.storage.prepare<{ arguments_snapshot: string | null }>(
        `SELECT arguments_snapshot FROM boss_agent_audit_events
         WHERE tool_name='knowledge.delegation.decision' AND kind='AUTHORIZED'
         ORDER BY seq DESC LIMIT 1`,
      ).get()
      expect(revokedAudit?.arguments_snapshot).toContain('"effectivePermissions":""')
      expect(revokedAudit?.arguments_snapshot).not.toContain('撤权后查询')

      // 投影恢复后 get / ingest / retry 同链路
      f.storage.prepare(
        `UPDATE boss_agent_owner_employee_projections SET snapshot_json=?
         WHERE tenant_id='tenant-a' AND employee_definition_id='ai-butler' AND employee_definition_version=1`,
      ).run(JSON.stringify({ tools: ['butler.status', 'knowledge.search', 'knowledge.read'], scopes: ['butler.task.dispatch'] }))
      expect((await f.request('/internal/boss-agent/runtime/knowledge-get-document', {
        authorization: BRIDGE,
        body: { sessionId: butlerNativeSessionId, documentId: 'doc-1' },
      })).status).toBe(200)
      expect((await f.request('/internal/boss-agent/runtime/knowledge-ingest-document', {
        authorization: BRIDGE,
        body: { sessionId: butlerNativeSessionId, title: 't', text: '正文', source: 'test' },
      })).status).toBe(200)
      expect((await f.request('/internal/boss-agent/runtime/knowledge-retry-job', {
        authorization: BRIDGE,
        body: { sessionId: butlerNativeSessionId, documentId: 'doc-1' },
      })).status).toBe(200)
      expect(runtime.calls.map(call => call.method)).toEqual([
        'search', 'search', 'ingestDocument', 'search', 'getDocument', 'ingestDocument', 'retryJob',
      ])
      expect(runtime.calls[5].input).toMatchObject({ tenant: 'tenant-a', subject: 'owner-a', title: 't', text: '正文' })

      // 参数校验：缺 query / 缺 documentId / 空 text → 稳定错误码
      expect(((await (await f.request('/internal/boss-agent/runtime/knowledge-search', {
        authorization: BRIDGE,
        body: { sessionId: butlerNativeSessionId },
      })).json() as any)).error.code).toBe('kb-query-invalid')
      expect(((await (await f.request('/internal/boss-agent/runtime/knowledge-get-document', {
        authorization: BRIDGE,
        body: { sessionId: butlerNativeSessionId },
      })).json() as any)).error.code).toBe('kb-not-found')
      expect(((await (await f.request('/internal/boss-agent/runtime/knowledge-ingest-document', {
        authorization: BRIDGE,
        body: { sessionId: butlerNativeSessionId, title: 't' },
      })).json() as any)).error.code).toBe('kb-file-missing')
      // 假 sessionId → session-ownership-denied（fail-closed）
      expect(((await (await f.request('/internal/boss-agent/runtime/knowledge-search', {
        authorization: BRIDGE,
        body: { sessionId: 'no-such-native-session', query: 'x' },
      })).json() as any)).error.code).toBe('session-ownership-denied')
      // 未知 knowledge 方法 → 方法白名单拒绝
      expect(((await (await f.request('/internal/boss-agent/runtime/knowledge-anything', {
        authorization: BRIDGE,
        body: { sessionId: butlerNativeSessionId },
      })).json() as any)).error.code).toBe('native-tool-method-denied')
    })

    it('propagates adapter denials as readable tool errors (governance deny reaches the agent)', async () => {
      const runtime = fakeKnowledgeRuntime()
      // 越权注入：适配器侧抛治理 deny 错误（与 authorize deny 路径同形）
      runtime.search = async () => { throw new Error('permission-denied') }
      const f = await fixture({ knowledgeRuntime: runtime })
      const auth = await f.login()
      const sessions = await f.rpc('session/list', {}, auth)
      const butlerNativeSessionId = sessions.body.result.value.find((item: Record<string, unknown>) =>
        item.employeeDefinitionId === 'ai-butler' && typeof item.sessionId === 'string')?.sessionId

      const response = await f.request('/internal/boss-agent/runtime/knowledge-search', {
        authorization: BRIDGE,
        body: { sessionId: butlerNativeSessionId, query: 'x' },
      })
      // 治理 deny 错误文本含 denied → sendError 403；code 兜底为 message 首词
      expect(response.status).toBe(403)
      const body = await response.json() as { error?: { code?: string; message?: string } }
      expect(body.error?.code).toBe('permission-denied')
    })
  })
})

describe('internal integration routes re-check projection scopes', () => {
  it('denies a direct bridge call when the butler projection lacks butler.status', async () => {
    const calls: string[] = []
    const f = await fixture({
      integration: {
        proposeConnection: async (principal, input) => {
          calls.push(`${JSON.stringify(principal)}:${JSON.stringify(input)}`)
          return { proposed: true }
        },
      },
    })
    const auth = await f.login()
    const sessions = await f.rpc('session/list', {}, auth)
    const butlerNativeSessionId = sessions.body.result.value.find((item: Record<string, unknown>) =>
      item.employeeDefinitionId === 'ai-butler' && typeof item.sessionId === 'string')?.sessionId
    expect(typeof butlerNativeSessionId).toBe('string')

    const body = (callId: string) => ({
      sessionId: butlerNativeSessionId, turn: 1, callId,
      connectionId: 'retail', type: 'mysql',
      config: { host: '127.0.0.1', port: 33066, database: 'retail', user: 'boss_agent_ro' },
      secret: 'synthetic-secret',
    })

    // 基线：投影带 butler.status 时，路由真的到达服务层（证明下面的 403 来自
    // scope 复核，而不是 integration-flow 未装配或别的错误）。
    const allowed = await f.request('/internal/boss-agent/runtime/integration-propose-connection', {
      authorization: BRIDGE, body: body('integration-allowed'),
    })
    expect(allowed.status).toBe(200)
    expect(calls).toHaveLength(1)

    // 越权：只摘掉投影里的 butler.status（工具可见性可以伪装失效，服务端授权
    // 不能只依赖插件是否注册了工具）。
    f.storage.prepare(
      `UPDATE boss_agent_owner_employee_projections
       SET snapshot_json=json_set(snapshot_json,'$.scopes',json('["butler.connection.bind"]'))
       WHERE employee_definition_id='ai-butler'`,
    ).run()

    const denied = await f.request('/internal/boss-agent/runtime/integration-propose-connection', {
      authorization: BRIDGE, body: body('integration-denied'),
    })
    expect(denied.status).toBe(403)
    const deniedBody = await denied.json() as { error?: { code?: string } }
    expect(deniedBody.error?.code).toBe('butler-scope-required:butler.status')
    // 无副作用：拒绝发生在服务调用之前，接入流程一次都没被触发。
    expect(calls).toHaveLength(1)
  })
})

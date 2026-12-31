import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { Context as CordisContext } from '@deepseek-ai/cordis'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import { BOSS_AGENT_TOOL, type CallerContext } from '@boss-agent/contracts'
import * as ContextPlugin from '@boss-agent/boss-agent-context-plugin'
import * as PolicyPlugin from '@boss-agent/boss-agent-policy-plugin'
import * as WorkflowTools from '@boss-agent/boss-agent-workflow-tools'
import { buildStartWorkflowDescription } from '@boss-agent/boss-agent-workflow-tools'

// ── 测试身份（与注入票据必须描述同一主体，09 §2.2）────────────────────────
const PERMS = ['stock:read', 'purchase:read', 'workflow:start', 'workflow:read']
const caller: CallerContext = {
  subject: 'wf-user',
  tenant: 't-dev',
  dataScopes: ['HB03'],
  permissions: PERMS,
  source: 'development-config',
}

const ARGS = { plant: 'HB03', materialCode: 'M-3003', safetyStock: 200, targetStock: 500 }
const SIG_MARKER = 'sig-marker-7f3k9q'

function makeToken(overrides: Record<string, unknown> = {}): string {
  const enc = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url')
  const now = Math.floor(Date.now() / 1000)
  const payload = {
    iss: 'boss-agent-workbench',
    aud: 'boss-agent-capability-api',
    iat: now,
    exp: now + 900,
    sub: 'wf-user',
    tenant: 't-dev',
    permissions: PERMS,
    scopes: ['HB03'],
    ...overrides,
  }
  return `${enc({ alg: 'HS256', kid: 'k1', typ: 'JWT' })}.${enc(payload)}.${SIG_MARKER}`
}

const SUCCESS_DETAIL = {
  intentId: 'wf-stub-1',
  defName: 'inventory-replenishment-advice',
  defVersion: '1',
  tenant: 't-dev',
  subject: 'wf-user',
  phase: 'started',
  failureCode: null,
  conflictDetail: null,
  engineStatus: 'succeeded',
  engineWorkflowId: 'ewf-1',
  result: { decision: 'REPLENISH', gap: 460, incoming: 40, requiresHumanConfirmation: true },
  steps: [
    { seq: 1, stepType: 'domain-tool', toolName: 'boss_agent_query_stock', status: 'completed', failureCode: null, conditionResult: null },
  ],
}

interface RecordedRequest {
  method: string
  path: string
  hasAuth: boolean
  idem: string | null
}

interface Stub {
  server: Server
  baseUrl: string
  requests: RecordedRequest[]
  /** 可注入：下一次 create 的响应。 */
  createResponse: { status: number; body?: unknown }
  /** GET detail 依次返回的 engineStatus；耗尽后恒为最后一个。 */
  statusSequence: string[]
}

async function startStub(partial?: Partial<Stub>): Promise<Stub> {
  const stub: Stub = {
    server: undefined as unknown as Server,
    baseUrl: '',
    requests: [],
    createResponse: { status: 201, body: { data: { intentId: 'wf-stub-1', phase: 'created', idempotentReplay: false } } },
    statusSequence: ['succeeded'],
    ...partial,
  }
  const server = createServer((req, res) => {
    const send = (status: number, body: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end(JSON.stringify(body))
    }
    const url = new URL(req.url ?? '/', 'http://stub.invalid')
    const path = url.pathname
    stub.requests.push({
      method: req.method ?? '',
      path,
      hasAuth: (req.headers.authorization ?? '').startsWith('Bearer '),
      idem: req.headers['idempotency-key'] as string | null ?? null,
    })
    if (req.method === 'POST' && path === '/api/workflows') {
      send(stub.createResponse.status, stub.createResponse.body ?? { error: { code: 'stub', message: 'stub' } })
      return
    }
    if (req.method === 'POST' && /^\/api\/workflows\/[^/]+\/start$/.test(path)) {
      send(200, { data: { intentId: 'wf-stub-1', phase: 'started' } })
      return
    }
    const detailMatch = /^\/api\/workflows\/([^/]+)$/.exec(path)
    if (req.method === 'GET' && detailMatch) {
      const idx = Math.min(stub.requests.filter((r) => r.method === 'GET').length - 1, stub.statusSequence.length - 1)
      const status = stub.statusSequence[idx] ?? 'succeeded'
      send(200, { data: { ...SUCCESS_DETAIL, engineStatus: status, ...(status === 'succeeded' ? {} : { result: null }) } })
      return
    }
    send(404, { error: { code: 'not-found', message: 'stub 404' } })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  stub.server = server
  stub.baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  return stub
}

interface Chain {
  ctx: CordisContext
  registry: ReturnType<typeof ContextPlugin.apply>
}

async function mountChain(token: string | undefined, opts: { maxPolls?: number; withRegistry?: boolean; catalog?: import('@boss-agent/boss-agent-workflow-tools').WorkflowCatalogEntry[] } = {}): Promise<Chain> {
  const ctx = new Context()
  await ctx.plugin(SystemPrompt, {})
  await ctx.plugin(ToolRuntime)
  let registry: ReturnType<typeof ContextPlugin.apply> | undefined
  if (opts.withRegistry !== false) {
    registry = ContextPlugin.apply(ctx, {})
    PolicyPlugin.apply(ctx)
  }
  WorkflowTools.mount(ctx, {
    baseUrl: stubUrlHolder.url,
    token,
    maxPollsPerInstance: opts.maxPolls,
    ...(opts.catalog ? { workflowCatalog: opts.catalog } : {}),
  })
  return { ctx, registry: registry as unknown as ReturnType<typeof ContextPlugin.apply> }
}

// mount 时 stub 已监听：用模块级变量传递（每个用例先 startStub 再 mountChain）
const stubUrlHolder: { url: string } = { url: '' }

async function run(
  chain: Chain,
  identity: CallerContext | undefined,
  name: string,
  args: Record<string, unknown>,
  callId: string,
) {
  const invocation = () =>
    chain.ctx.tools.execute({
      signal: new AbortController().signal,
      callId: ToolCallId(callId),
      name,
      arguments: args,
    })
  return identity === undefined ? invocation() : chain.registry.withCaller(identity, invocation)
}

type ToolResult = { isError?: boolean; content?: ReadonlyArray<{ type: string; text?: string }>; error?: { message?: string } }
function textOf(result: ToolResult): string {
  return result.content?.[0]?.type === 'text' ? (result.content[0].text ?? '') : ''
}
function envelope(result: ToolResult): Record<string, unknown> {
  // 成功信封是裸 JSON 文本；失败时机器可读信封在 error.message（content 文本带 "Error: " 前缀）
  const raw = result.isError ? String(result.error?.message ?? '{}') : textOf(result)
  return JSON.parse(raw) as Record<string, unknown>
}

let stub: Stub

beforeEach(() => {
  delete process.env.BOSS_AGENT_WORKBENCH_TOKEN
})
afterEach(async () => {
  await new Promise<void>((resolve) => stub.server.close(() => resolve()))
  stubUrlHolder.url = ''
})

describe('boss-agent-workflow-tools 阶段 A：持票薄客户端', () => {
  describe('成功闭环', () => {
    beforeEach(async () => {
      stub = await startStub()
      stubUrlHolder.url = stub.baseUrl
    })

    it('start：create+start 两次正式 API 调用，带 Bearer 与幂等键', async () => {
      const chain = await mountChain(makeToken())
      const result = await run(chain, caller, BOSS_AGENT_TOOL.startWorkflow, { defName: 'inventory-replenishment-advice', arguments: ARGS }, 'wf-1')
      expect(result.isError).toBe(false)
      const out = envelope(result)
      expect((out.facts as Record<string, unknown>).intentId).toBe('wf-stub-1')
      expect((out.facts as Record<string, unknown>).phase).toBe('started')
      expect(out.summary).toContain('工作流')
      const postCreate = stub.requests.find((r) => r.method === 'POST' && r.path === '/api/workflows')
      const postStart = stub.requests.find((r) => r.path.endsWith('/start'))
      expect(postCreate?.hasAuth).toBe(true)
      expect(postStart?.hasAuth).toBe(true)
      expect(postCreate?.idem).toBeTruthy()
    })

    it('幂等键确定：同身份同参同键，换参数换键', async () => {
      const chain = await mountChain(makeToken())
      await run(chain, caller, BOSS_AGENT_TOOL.startWorkflow, { defName: 'inventory-replenishment-advice', arguments: ARGS }, 'idem-1')
      await run(chain, caller, BOSS_AGENT_TOOL.startWorkflow, { defName: 'inventory-replenishment-advice', arguments: ARGS }, 'idem-2')
      await run(chain, caller, BOSS_AGENT_TOOL.startWorkflow, {
        defName: 'inventory-replenishment-advice',
        arguments: { ...ARGS, targetStock: 800 },
      }, 'idem-3')
      const creates = stub.requests.filter((r) => r.method === 'POST' && r.path === '/api/workflows')
      expect(creates).toHaveLength(3)
      expect(creates[0]!.idem).toBe(creates[1]!.idem)
      expect(creates[0]!.idem).not.toBe(creates[2]!.idem)
    })

    it('get：终态成功，terminal=true 且透传 result', async () => {
      const chain = await mountChain(makeToken())
      const result = await run(chain, caller, BOSS_AGENT_TOOL.getWorkflow, { intentId: 'wf-stub-1' }, 'get-1')
      expect(result.isError).toBe(false)
      const out = envelope(result)
      const facts = out.facts as Record<string, unknown>
      expect(facts.terminal).toBe(true)
      expect(facts.engineStatus).toBe('succeeded')
      expect((facts.result as { gap: number }).gap).toBe(460)
      expect(facts.steps).toBeUndefined()
      expect(out.summary).toContain('工作流当前状态')
    })

    it('get：includeSteps=true 时附带步骤明细', async () => {
      const chain = await mountChain(makeToken())
      const result = await run(chain, caller, BOSS_AGENT_TOOL.getWorkflow, { intentId: 'wf-stub-1', includeSteps: true }, 'get-2')
      const out = envelope(result)
      const facts = out.facts as Record<string, unknown>
      expect(Array.isArray(facts.steps)).toBe(true)
      expect((facts.steps as unknown[])[0]).toMatchObject({ seq: 1, toolName: 'boss_agent_query_stock' })
    })
  })

  describe('服务端拒绝映射为统一信封', () => {
    beforeEach(async () => {
      stub = await startStub()
      stubUrlHolder.url = stub.baseUrl
    })

    it('401 → credentials-invalid 归因（禁止换身份重试）', async () => {
      stub.createResponse = { status: 401, body: { error: { code: 'authentication-failed', message: '认证失败' } } }
      const chain = await mountChain(makeToken())
      const result = await run(chain, caller, BOSS_AGENT_TOOL.startWorkflow, { defName: 'x', arguments: ARGS }, 'e401')
      expect(result.isError).toBe(true)
      expect((envelope(result).error as Record<string, unknown>).code).toBe('authentication-failed')
    })

    it('403 → 透传 wf-permission-denied', async () => {
      stub.createResponse = { status: 403, body: { error: { code: 'wf-permission-denied', message: 'denied' } } }
      const chain = await mountChain(makeToken())
      const result = await run(chain, caller, BOSS_AGENT_TOOL.startWorkflow, { defName: 'x', arguments: ARGS }, 'e403')
      expect(result.isError).toBe(true)
      expect((envelope(result).error as Record<string, unknown>).code).toBe('wf-permission-denied')
    })

    it('404 服务端 body → 透传 wf-not-found', async () => {
      stub.server.removeAllListeners('request')
      stub.server.on('request', (_req, res) => {
        res.writeHead(404, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: { code: 'wf-not-found', message: 'not found' } }))
      })
      const chain = await mountChain(makeToken())
      const result = await run(chain, caller, BOSS_AGENT_TOOL.startWorkflow, { defName: 'x', arguments: ARGS }, 'e404b')
      expect(result.isError).toBe(true)
      expect((envelope(result).error as Record<string, unknown>).code).toBe('wf-not-found')
    })

    it('409 → retryable=true', async () => {
      stub.createResponse = { status: 409, body: { error: { code: 'wf-start-in-progress', message: 'busy' } } }
      const chain = await mountChain(makeToken())
      const result = await run(chain, caller, BOSS_AGENT_TOOL.startWorkflow, { defName: 'x', arguments: ARGS }, 'e409')
      expect(result.isError).toBe(true)
      expect((envelope(result).error as Record<string, unknown>).retry).toBe(true)
    })
  })

  describe('身份一致性闸门（不满足则零 HTTP 请求）', () => {
    beforeEach(async () => {
      stub = await startStub()
      stubUrlHolder.url = stub.baseUrl
    })

    async function expectBlocked(identity: CallerContext, token: string | undefined, code: string, callId: string) {
      const before = stub.requests.length
      const chain = await mountChain(token)
      const result = await run(chain, identity, BOSS_AGENT_TOOL.startWorkflow, { defName: 'x', arguments: ARGS }, callId)
      expect(result.isError).toBe(true)
      expect((envelope(result).error as Record<string, unknown>).code).toBe(code)
      expect(stub.requests.length).toBe(before) // 一个请求都没发出
    }

    it('subject 不一致 → identity-mismatch，0 请求', () =>
      expectBlocked(caller, makeToken({ sub: 'someone-else' }), 'identity-mismatch', 'm-sub'))

    it('tenant 不一致 → identity-mismatch，0 请求', () =>
      expectBlocked(caller, makeToken({ tenant: 't-other' }), 'identity-mismatch', 'm-tenant'))

    it('permissions 不一致 → identity-mismatch，0 请求', () =>
      expectBlocked(caller, makeToken({ permissions: ['stock:read'] }), 'identity-mismatch', 'm-perm'))

    it('scopes 与 dataScopes 不一致 → identity-mismatch，0 请求', () =>
      expectBlocked(caller, makeToken({ scopes: ['HB99'] }), 'identity-mismatch', 'm-scope'))

    it('票据过期 → identity-token-expired，0 请求', () => {
      const past = Math.floor(Date.now() / 1000) - 10
      return expectBlocked(caller, makeToken({ exp: past }), 'identity-token-expired', 'm-exp')
    })

    it('票据形态非法（两段式）→ identity-token-malformed，0 请求', async () => {
      const before = stub.requests.length
      const chain = await mountChain('a.b')
      const result = await run(chain, caller, BOSS_AGENT_TOOL.startWorkflow, { defName: 'x', arguments: ARGS }, 'm-shape')
      expect(result.isError).toBe(true)
      expect((envelope(result).error as Record<string, unknown>).code).toBe('identity-token-malformed')
      expect(stub.requests.length).toBe(before)
    })

    it('未配置票据 → credentials-unconfigured，0 请求', async () => {
      const before = stub.requests.length
      const chain = await mountChain(undefined)
      const result = await run(chain, caller, BOSS_AGENT_TOOL.startWorkflow, { defName: 'x', arguments: ARGS }, 'm-notoken')
      expect(result.isError).toBe(true)
      expect((envelope(result).error as Record<string, unknown>).code).toBe('credentials-unconfigured')
      expect(stub.requests.length).toBe(before)
    })

    it('注册表不可用 → identity-unavailable，0 请求', async () => {
      const before = stub.requests.length
      const chain = await mountChain(makeToken(), { withRegistry: false })
      const result = await run(chain, undefined, BOSS_AGENT_TOOL.getWorkflow, { intentId: 'x' }, 'm-noreg')
      expect(result.isError).toBe(true)
      expect((envelope(result).error as Record<string, unknown>).code).toBe('identity-unavailable')
      expect(stub.requests.length).toBe(before)
    })
  })

  describe('本地治理与轮询上限', () => {
    beforeEach(async () => {
      stub = await startStub()
      stubUrlHolder.url = stub.baseUrl
    })

    it('本地 pre-execute 拒绝（缺 workflow:start）时工具体不执行，服务零请求', async () => {
      const restricted: CallerContext = { ...caller, permissions: ['stock:read', 'purchase:read'] }
      const chain = await mountChain(makeToken({ permissions: restricted.permissions }))
      const before = stub.requests.length
      const result = await run(chain, restricted, BOSS_AGENT_TOOL.startWorkflow, { defName: 'x', arguments: ARGS }, 'local-deny')
      expect(result.isError).toBe(true)
      expect(stub.requests.length).toBe(before)
    })

    it('轮询硬上限：maxPolls=3，第 4 次拒绝且不再请求，第 3 次响应带 pollingExhausted', async () => {
      stub.statusSequence = ['running', 'running', 'running']
      const chain = await mountChain(makeToken(), { maxPolls: 3 })
      const r1 = await run(chain, caller, BOSS_AGENT_TOOL.getWorkflow, { intentId: 'wf-stub-1' }, 'poll-1')
      const r2 = await run(chain, caller, BOSS_AGENT_TOOL.getWorkflow, { intentId: 'wf-stub-1' }, 'poll-2')
      const r3 = await run(chain, caller, BOSS_AGENT_TOOL.getWorkflow, { intentId: 'wf-stub-1' }, 'poll-3')
      expect([r1, r2].every((r) => r.isError === false)).toBe(true)
      expect((envelope(r3).facts as Record<string, unknown>).pollingExhausted).toBe(true)
      const r4 = await run(chain, caller, BOSS_AGENT_TOOL.getWorkflow, { intentId: 'wf-stub-1' }, 'poll-4')
      expect(r4.isError).toBe(true)
      expect((envelope(r4).error as Record<string, unknown>).code).toBe('polling-limit-exceeded')
      expect(stub.requests.filter((r) => r.method === 'GET')).toHaveLength(3)
    })

    it('任何输出（含错误信封）都不泄漏票据签名段', async () => {
      stub.createResponse = { status: 403, body: { error: { code: 'wf-permission-denied', message: 'denied' } } }
      const chain = await mountChain(makeToken())
      const denied = await run(chain, caller, BOSS_AGENT_TOOL.startWorkflow, { defName: 'x', arguments: ARGS }, 'leak-1')
      expect(textOf(denied)).not.toContain(SIG_MARKER)
      const okResult = await run(chain, caller, BOSS_AGENT_TOOL.getWorkflow, { intentId: 'wf-stub-1' }, 'leak-2')
      expect(textOf(okResult)).not.toContain(SIG_MARKER)
      // 服务端收到的是完整票据（功能需要），但请求记录里我们只存布尔
      expect(stub.requests.every((r) => !JSON.stringify(r).includes(SIG_MARKER))).toBe(true)
    })
  })

  describe('多流程目录（workflowCatalog：会匹配的选择依据，非白名单）', () => {
    it('buildStartWorkflowDescription：undefined/空目录返回 undefined（缺省回退补货描述）', () => {
      expect(buildStartWorkflowDescription(undefined)).toBeUndefined()
      expect(buildStartWorkflowDescription([])).toBeUndefined()
    })

    it('目录非空：列出每个流程的名称、使用时机、必需参数与选择规则', () => {
      const desc = buildStartWorkflowDescription([
        { defName: 'inventory-replenishment-advice', whenToUse: '库存低于安全库存时算补货缺口', requiredArguments: 'plant, materialCode, safetyStock, targetStock' },
        { defName: 'order-approval', whenToUse: '采购订单审批分诊', requiredArguments: 'orderNo' },
        { defName: 'lead-processing', whenToUse: '销售线索建档路由', requiredArguments: 'company, contact, leadSource' },
      ])!
      expect(desc).toContain('inventory-replenishment-advice')
      expect(desc).toContain('order-approval')
      expect(desc).toContain('lead-processing')
      expect(desc).toContain('必需参数：orderNo')
      expect(desc).toContain('目录没有匹配流程时不要启动')
      expect(desc).toContain('必需参数不齐全时先向用户追问')
    })

    it('M6 未知流程透传服务端 wf-definition-unknown：插件不做第二份白名单拦截', async () => {
      stub = await startStub()
      stub.createResponse = { status: 400, body: { error: { code: 'wf-definition-unknown', message: '流程不存在' } } }
      stubUrlHolder.url = stub.baseUrl
      const chain = await mountChain(makeToken(), {
        catalog: [
          { defName: 'inventory-replenishment-advice', whenToUse: '补货', requiredArguments: 'plant' },
          { defName: 'order-approval', whenToUse: '审批', requiredArguments: 'orderNo' },
        ],
      })
      // 目录之外的 defName：插件照常转发，由服务端注册表裁决
      const result = await run(chain, caller, BOSS_AGENT_TOOL.startWorkflow,
        { defName: 'write-poem', arguments: { topic: 'spring' } }, 'm6-1')
      expect(result.isError).toBe(true)
      expect((envelope(result).error as Record<string, unknown>).code).toBe('wf-definition-unknown')
      expect(stub.requests.some((r) => r.method === 'POST' && r.path === '/api/workflows')).toBe(true)
    })
  })
})

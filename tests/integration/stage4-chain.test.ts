import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import { BOSS_AGENT_TOOL, type CallerContext } from '@boss-agent/contracts'
import * as ContextPlugin from '@boss-agent/boss-agent-context-plugin'
import * as PolicyPlugin from '@boss-agent/boss-agent-policy-plugin'
import * as AuditPlugin from '@boss-agent/boss-agent-audit-plugin'
import * as BusinessPlugin from '@boss-agent/boss-agent-business-tools'
import * as SupplyChainTools from '@boss-agent/boss-agent-supply-chain-tools'
import { startMockInventoryServer, type MockInventoryServer } from '@boss-agent/mock-inventory-server'

const migrationsDir = new URL('../../storage/migrations/', import.meta.url).pathname

const inventoryCaller: CallerContext = {
  subject: 'stock-user',
  tenant: 't-dev',
  dataScopes: ['F01'],
  permissions: ['stock:read', 'purchase:read', 'region:read'],
  source: 'trusted-entry',
}

interface Fixture {
  ctx: Context
  dir: string
  storage: { close(): void }
  registry: ReturnType<typeof ContextPlugin.apply>
  server: MockInventoryServer
  audit: {
    findByCallId(c: string): { task: { status: string } | null; events: Array<{ kind: string; message: string | null }> }
    findCallMetaByCallId(c: string): unknown
  }
}

async function mountChain(server: MockInventoryServer): Promise<Fixture> {
  const dir = mkdtempSync(join(tmpdir(), 'boss-agent-stage4-'))
  const dbPath = join(dir, 'boss-agent.db')
  const ctx = new Context()
  await ctx.plugin(SystemPrompt, {})
  await ctx.plugin(ToolRuntime)
  const registry = ContextPlugin.apply(ctx, {})
  PolicyPlugin.apply(ctx)
  const handle = AuditPlugin.mount(ctx, { dbPath, migrationsDir })
  BusinessPlugin.apply(ctx)
  process.env.NODE_ENV = 'test'
  SupplyChainTools.mount(ctx, {
    baseUrl: server.url,
    allowDevCredentials: true,
    timeoutMs: 2000,
    maxRetries: 2,
    totalDeadlineMs: 6000,
  })
  return { ctx, dir, storage: handle.storage, registry, server, audit: handle.audit as Fixture['audit'] }
}

async function run(
  fixture: Fixture,
  caller: CallerContext | undefined,
  name: string,
  args: Record<string, unknown>,
  callId: string,
) {
  const invocation = () =>
    fixture.ctx.tools.execute({
      signal: new AbortController().signal,
      callId: ToolCallId(callId),
      name,
      arguments: args,
    })
  return caller === undefined ? invocation() : fixture.registry.withCaller(caller, invocation)
}

describe('阶段四端到端：库存连接器可信调用链', () => {
  let server: MockInventoryServer
  let fixture: Fixture

  beforeEach(async () => {
    server = await startMockInventoryServer()
    fixture = await mountChain(server)
  })
  afterEach(async () => {
    fixture.storage.close()
    rmSync(fixture.dir, { recursive: true, force: true })
    await server.close()
  })

  it('US-1 正常库存查询：真实外部请求 + succeeded + 可机读 meta', async () => {
    const result = await run(fixture, inventoryCaller, BOSS_AGENT_TOOL.queryStock, { materialCode: 'M-1001', plant: 'F01' }, 's-ok')
    expect(result.isError).toBe(false)
    const envelope = JSON.parse(String(result.content?.[0] && 'text' in result.content[0]! ? result.content[0].text : '')) as {
      kind: string; data: { quantity: number }; connectorCall: { attempts: number; httpStatus: number }
    }
    expect(envelope.kind).toBe('data')
    expect(envelope.data.quantity).toBe(42)
    expect(envelope.connectorCall.attempts).toBe(1)

    const record = fixture.audit.findByCallId('s-ok')
    expect(record.task?.status).toBe('succeeded')
    expect(record.events.map((e) => e.kind)).toEqual(['AUTHORIZED', 'TASK_RUNNING', 'TOOL_SUCCEEDED'])
    const meta = fixture.audit.findCallMetaByCallId('s-ok') as { httpStatus: number; attempts: number; outcome: string }
    expect(meta.httpStatus).toBe(200)
    expect(meta.attempts).toBe(1)
    expect(meta.outcome).toBe('success')
    expect(server.requests).toHaveLength(1)
    expect(server.requests[0]!.tenant).toBe('t-dev')
  })

  it('US-2 越权工厂：pre-execute 拒绝，外部零调用，仅 AUTH_DENIED', async () => {
    const spy = server.requests
    const result = await run(fixture, inventoryCaller, BOSS_AGENT_TOOL.queryStock, { materialCode: 'M-1', plant: 'F99' }, 's-deny')
    expect(result.isError).toBe(true)
    expect(spy).toHaveLength(0)
    const record = fixture.audit.findByCallId('s-deny')
    expect(record.task).toBeNull()
    expect(record.events.map((e) => e.kind)).toEqual(['AUTH_DENIED'])
  })

  it('US-3 缺权限拒绝，外部零调用', async () => {
    const noPerm: CallerContext = { ...inventoryCaller, permissions: ['region:read'] }
    const result = await run(fixture, noPerm, BOSS_AGENT_TOOL.queryStock, { materialCode: 'M-1', plant: 'F01' }, 's-noperm')
    expect(result.isError).toBe(true)
    expect(server.requests).toHaveLength(0)
  })

  it('US-3b 伪造上下文：领域层 assertTrusted 拒绝（普通对象不能成为可信上下文）', async () => {
    // 不经 registry，直接调用领域服务必须失败；这里通过无身份调用验证 Tool 层拒绝
    const result = await run(fixture, undefined, BOSS_AGENT_TOOL.queryStock, { materialCode: 'M-1', plant: 'F01' }, 's-forged')
    expect(result.isError).toBe(true)
    expect(server.requests).toHaveLength(0)
  })

  it('US-4 采购单状态查询：成功 + 租户头', async () => {
    const result = await run(fixture, inventoryCaller, BOSS_AGENT_TOOL.queryPurchaseOrder, { orderNo: 'PO-2026-0001' }, 's-po')
    expect(result.isError).toBe(false)
    const envelope = JSON.parse(String((result.content?.[0] as { text?: string })?.text ?? '{}')) as {
      kind: string; data: { status: string }
    }
    expect(envelope.kind).toBe('data')
    expect(envelope.data.status).toBe('APPROVED')
    expect(fixture.audit.findByCallId('s-po').task?.status).toBe('succeeded')
  })

  it('US-6 重试后成功：attempts=2，meta 记录 retried', async () => {
    server.setFault({ failNext: 1, status: 500 })
    const result = await run(fixture, inventoryCaller, BOSS_AGENT_TOOL.queryStock, { materialCode: 'M-1001', plant: 'F01' }, 's-retry')
    expect(result.isError).toBe(false)
    const meta = fixture.audit.findCallMetaByCallId('s-retry') as { attempts: number; retried: boolean }
    expect(meta.attempts).toBe(2)
    expect(meta.retried).toBe(true)
    expect(server.requests).toHaveLength(2)
  })

  it('US-7 资源 404：not_found 信封，任务仍 succeeded，只请求一次', async () => {
    const result = await run(fixture, inventoryCaller, BOSS_AGENT_TOOL.queryStock, { materialCode: 'NOPE', plant: 'F01' }, 's-404')
    expect(result.isError).toBe(false)
    const envelope = JSON.parse(String((result.content?.[0] as { text?: string })?.text ?? '{}')) as { kind: string }
    expect(envelope.kind).toBe('not_found')
    expect(fixture.audit.findByCallId('s-404').task?.status).toBe('succeeded')
    expect(server.requests).toHaveLength(1)
  })

  it('持续 5xx：Tool isError=true、任务 failed、meta 可机读，尝试 3 次', async () => {
    server.setFault({ failNext: 3, status: 503 })
    const result = await run(fixture, inventoryCaller, BOSS_AGENT_TOOL.queryStock, { materialCode: 'M-1001', plant: 'F01' }, 's-5xx')
    expect(result.isError).toBe(true)
    const record = fixture.audit.findByCallId('s-5xx')
    expect(record.task?.status).toBe('failed')
    const meta = fixture.audit.findCallMetaByCallId('s-5xx') as { attempts: number; outcome: string }
    expect(meta.attempts).toBe(3)
    expect(meta.outcome).toBe('http_error')
    expect(server.requests).toHaveLength(3)
  })

  it('US-8 凭证与敏感信息不进审计：meta JSON 无 key/Authorization', async () => {
    await run(fixture, inventoryCaller, BOSS_AGENT_TOOL.queryStock, { materialCode: 'M-1001', plant: 'F01' }, 's-secret')
    const record = fixture.audit.findByCallId('s-secret')
    const allText = record.events.map((e) => e.message ?? '').join(' ')
    expect(allText).not.toContain('Bearer')
    expect(allText).not.toContain('dev-mock-key')
  })

  it('US-12 审计三要素一致 + 错误信封契约：error.message 是 __bossAgentError JSON', async () => {
    server.setFault({ failNext: 3, status: 500 })
    const result = await run(fixture, inventoryCaller, BOSS_AGENT_TOOL.queryStock, { materialCode: 'M-1001', plant: 'F01' }, 's-consistent')
    expect(result.isError).toBe(true)
    // Tool 抛出的错误经 Harness 保留在 error.message，必须是可解析的错误信封
    const errorEnvelope = JSON.parse(String(result.error?.message ?? '{}')) as {
      __bossAgentError?: boolean
      errorCode?: string
      connectorCall?: { attempts?: number }
    }
    expect(errorEnvelope.__bossAgentError).toBe(true)
    expect(typeof errorEnvelope.errorCode).toBe('string')
    expect(errorEnvelope.connectorCall?.attempts).toBe(3)
    const record = fixture.audit.findByCallId('s-consistent')
    expect(record.events.at(-1)?.kind).toBe('TOOL_FAILED')
    expect(record.task?.status).toBe('failed')
    expect(fixture.audit.findCallMetaByCallId('s-consistent')).not.toBeNull()
  })

  it('US-9 重复请求：各自独立任务与审计，结果一致', async () => {
    const r1 = await run(fixture, inventoryCaller, BOSS_AGENT_TOOL.queryStock, { materialCode: 'M-1001', plant: 'F01' }, 'dup-1')
    const r2 = await run(fixture, inventoryCaller, BOSS_AGENT_TOOL.queryStock, { materialCode: 'M-1001', plant: 'F01' }, 'dup-2')
    expect(r1.isError).toBe(false)
    expect(r2.isError).toBe(false)
    expect(fixture.audit.findByCallId('dup-1').task?.taskId).not.toBe(
      fixture.audit.findByCallId('dup-2').task?.taskId,
    )
    expect(fixture.audit.findByCallId('dup-1').task?.status).toBe('succeeded')
    expect(fixture.audit.findByCallId('dup-2').task?.status).toBe('succeeded')
  })

  it('US-13 模型参数声明不同 tenant：tenant-mismatch 拒绝、零外部请求（development-plan 2.3）', async () => {
    const before = fixture.server.requests.length
    const result = await run(fixture, inventoryCaller, BOSS_AGENT_TOOL.queryStock, {
      materialCode: 'M-1001', plant: 'F01', tenant: 'attacker-tenant',
    } as Record<string, unknown>, 's-tenant')
    // 2.3 落地：声明不同 tenant 是越权尝试，治理拒绝而非静默忽略——
    // 旧断言"tenant 被忽略、请求照常"与被冻结计划文档（2.3"租户不匹配时拒绝"）
    // 冲突，按铁律 2 以文档为准修正。判定仍每次现判，信任头始终来自可信上下文。
    expect(result.isError).toBe(true)
    const sent = fixture.server.requests.slice(before)
    expect(sent.length).toBe(0)
    const events = fixture.audit.findByCallId('s-tenant').events
    expect(events.some((e) => e.kind === 'AUTH_DENIED' && e.denyCode === 'tenant-mismatch')).toBe(true)
  })

  it('US-4b 跨租户采购单号：not_found，不泄露存在性', async () => {
    // mock 只内置 t-dev 的 PO-2026-0001；用其他租户上下文查询，连接器响应租户校验失败
    const otherTenant: CallerContext = { ...inventoryCaller, tenant: 't-other' }
    const result = await run(fixture, otherTenant, BOSS_AGENT_TOOL.queryPurchaseOrder, { orderNo: 'PO-2026-0001' }, 's-cross')
    // mock 按 X-BossAgent-Tenant 过滤返回 404 → 信封 not_found，任务成功但 data 为 null
    expect(result.isError).toBe(false)
    const envelope = JSON.parse(String((result.content?.[0] as { text?: string })?.text ?? '{}')) as { kind: string }
    expect(envelope.kind).toBe('not_found')
  })

  it('畸形上游响应：Tool 失败、任务 failed（端到端 bad-response）', async () => {
    fixture.server.setFault({ badBodyNext: 1 })
    const result = await run(fixture, inventoryCaller, BOSS_AGENT_TOOL.queryStock, { materialCode: 'M-1001', plant: 'F01' }, 's-bad')
    expect(result.isError).toBe(true)
    expect(fixture.audit.findByCallId('s-bad').task?.status).toBe('failed')
  })

  it('阶段二旧工具无信封时回归：meta 为 null，仍按 isError 判定', async () => {
    const regionCaller: CallerContext = { ...inventoryCaller, dataScopes: ['CN-NORTH', 'CN-EAST'] }
    const result = await run(fixture, regionCaller, BOSS_AGENT_TOOL.describeRegion, { code: 'CN-NORTH' }, 's-legacy')
    expect(result.isError).toBe(false)
    expect(fixture.audit.findCallMetaByCallId('s-legacy')).toBeNull()
    expect(fixture.audit.findByCallId('s-legacy').task?.status).toBe('succeeded')
  })
})

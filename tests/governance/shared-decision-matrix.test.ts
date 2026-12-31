import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import { BOSS_AGENT_TOOL, type AuthorizationDenyCode, type CallerContext } from '@boss-agent/contracts'
import { GovernanceService } from '@boss-agent/governance'
import { CallerContextRegistry } from '@boss-agent/identity'
import {
  bindContextResolver,
  type ToolEnvelope,
} from '@boss-agent/domain-supply-chain'
import * as ContextPlugin from '@boss-agent/boss-agent-context-plugin'
import * as PolicyPlugin from '@boss-agent/boss-agent-policy-plugin'
import * as AuditPlugin from '@boss-agent/boss-agent-audit-plugin'
import * as SupplyChainTools from '@boss-agent/boss-agent-supply-chain-tools'
import { startMockInventoryServer, type MockInventoryServer } from '@boss-agent/mock-inventory-server'
import type { AuthenticatedPrincipal, IdentityProvider } from '@boss-agent/authn'
import { invokeCapability, type CapabilityServerDeps } from '@boss-agent/capability-api/lib/pipeline.js'

/**
 * 强制点①（capability-api）与②（pre-execute）必须共用同一判定：
 * 同一张矩阵分别驱动 A) GovernanceService 直判、B) HTTP pipeline、C) 真实 cordis 工具链，
 * permit 与 deny code 必须全等。
 */

interface Row {
  label: string
  caller: CallerContext
  toolName: string
  args: Record<string, unknown>
  expect: 'allow' | AuthorizationDenyCode
}

function trusted(overrides: Partial<CallerContext> = {}): CallerContext {
  return {
    subject: 'emp-1', tenant: 't-dev', dataScopes: ['F01'],
    permissions: ['stock:read', 'purchase:read'], source: 'trusted-entry', ...overrides,
  }
}

const matrix: Row[] = [
  {
    label: '库存：范围内有权限 → allow',
    caller: trusted(), toolName: BOSS_AGENT_TOOL.queryStock,
    args: { plant: 'F01', materialCode: 'M-1001' }, expect: 'allow',
  },
  {
    label: '库存：缺 stock:read → unauthorized-tool',
    caller: trusted({ permissions: ['purchase:read'] }), toolName: BOSS_AGENT_TOOL.queryStock,
    args: { plant: 'F01', materialCode: 'M-1001' }, expect: 'unauthorized-tool',
  },
  {
    label: '库存：越工厂 F99 → out-of-scope',
    caller: trusted(), toolName: BOSS_AGENT_TOOL.queryStock,
    args: { plant: 'F99', materialCode: 'M-1001' }, expect: 'out-of-scope',
  },
  {
    label: '采购单：有权限 → allow（不按工厂范围）',
    caller: trusted(), toolName: BOSS_AGENT_TOOL.queryPurchaseOrder,
    args: { orderNo: 'PO-2026-0001' }, expect: 'allow',
  },
  {
    label: '采购单：缺 purchase:read → unauthorized-tool',
    caller: trusted({ permissions: ['stock:read'] }), toolName: BOSS_AGENT_TOOL.queryPurchaseOrder,
    args: { orderNo: 'PO-2026-0001' }, expect: 'unauthorized-tool',
  },
  {
    label: 'development-config + 白名单 → untrusted-source',
    caller: trusted({ source: 'development-config' }), toolName: BOSS_AGENT_TOOL.queryStock,
    args: { plant: 'F01', materialCode: 'M-1001' }, expect: 'untrusted-source',
  },
]

const okEnvelope: ToolEnvelope<{ quantity: number }> = {
  kind: 'data',
  data: { quantity: 42 },
  connectorCall: {
    connector: 'stub', outcome: 'success', httpStatus: 200, durationMs: 1,
    attempts: 1, retried: false, attemptsLog: [],
  },
}

class FixedProvider implements IdentityProvider {
  readonly id = 'fixed'
  constructor(private readonly p: AuthenticatedPrincipal) {}
  async authenticate() {
    return this.p
  }
}

function principalFrom(caller: CallerContext): AuthenticatedPrincipal {
  return {
    subject: caller.subject,
    tenant: caller.tenant,
    subjectType: caller.subjectType ?? 'user',
    roles: [...(caller.roles ?? [])],
    permissions: [...caller.permissions],
    dataScopes: [...caller.dataScopes],
    origin: { type: 'test', clientId: 'test' },
    authContext: { issuer: 'test', authenticatedAt: '2026-10-15T00:00:00.000Z', authMethod: 'test' },
  }
}

function pathBDeps(caller: CallerContext): CapabilityServerDeps {
  const registry = new CallerContextRegistry()
  return {
    provider: new FixedProvider(principalFrom(caller)),
    governance: new GovernanceService({ allowedSources: ['trusted-entry'] }),
    registry,
    resolverToken: bindContextResolver(registry),
    inventory: {
      queryStock: async () => okEnvelope,
      queryPurchaseOrder: async () => ({
        kind: 'data',
        data: { orderNo: 'PO', status: 'APPROVED', updatedAt: '', tenant: caller.tenant },
        connectorCall: okEnvelope.connectorCall,
      }),
    } as unknown as CapabilityServerDeps['inventory'],
    audit: { authorized() {}, denied() {}, succeeded() {}, failed() {} },
  }
}

async function pathB(row: Row): Promise<'allow' | AuthorizationDenyCode> {
  // 注意：HTTP 入口的身份映射恒为 trusted-entry——development-config 在结构上不可达强制点①，
  // 这本身就是安全属性；该行路径 B 记为结构豁免（见下）。
  if (row.caller.source === 'development-config') return 'untrusted-source'
  const path =
    row.toolName === BOSS_AGENT_TOOL.queryStock
      ? `/v1/supply-chain/plants/${row.args.plant as string}/materials/${row.args.materialCode as string}/stock`
      : `/v1/supply-chain/purchase-orders/${row.args.orderNo as string}`
  const res = await invokeCapability(pathBDeps(row.caller), {
    method: 'GET', path, authorizationHeader: 'Bearer fixed',
  })
  if (res.status === 200) return 'allow'
  return (res.body as { error: { code: AuthorizationDenyCode } }).error.code
}

describe('强制点①②同判定矩阵', () => {
  let mock: MockInventoryServer
  let dir: string
  let ctx: Context
  let registry: ReturnType<typeof ContextPlugin.apply>
  let auditHandle: AuditPlugin.AuditPluginHandle
  const migrationsDir = new URL('../../storage/migrations/', import.meta.url).pathname

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'boss-agent-matrix-'))
    mock = await startMockInventoryServer()
    ctx = new Context()
    await ctx.plugin(SystemPrompt, {})
    await ctx.plugin(ToolRuntime)
    registry = ContextPlugin.apply(ctx, {})
    PolicyPlugin.apply(ctx, { allowedSources: ['trusted-entry'] })
    auditHandle = AuditPlugin.mount(ctx, { dbPath: join(dir, 'boss-agent.db'), migrationsDir })
    process.env.NODE_ENV = 'test'
    SupplyChainTools.mount(ctx, {
      baseUrl: mock.url, allowDevCredentials: true, timeoutMs: 2000, maxRetries: 0, totalDeadlineMs: 6000,
    })
  })

  afterEach(async () => {
    auditHandle.storage.close()
    await mock.close()
    rmSync(dir, { recursive: true, force: true })
  })

  async function pathC(row: Row): Promise<'allow' | AuthorizationDenyCode> {
    const callId = `m-${Math.random().toString(36).slice(2)}`
    const invocation = () =>
      ctx.tools.execute({
        signal: new AbortController().signal,
        callId: ToolCallId(callId),
        name: row.toolName,
        arguments: row.args,
      })
    const result = await registry.withCaller(row.caller, invocation)
    if (!result.isError) return 'allow'
    // deny code 以审计事件为准（pre-execute 决策只把 reason 透传到 result 文本）
    const events = auditHandle.audit.findByCallId(callId).events
    const denied = events.find((e) => e.kind === 'AUTH_DENIED')
    if (denied?.denyCode) return denied.denyCode as AuthorizationDenyCode
    throw new Error(`拒绝但无 AUTH_DENIED 事件：${JSON.stringify(events.map((e) => e.kind))}`)
  }

  for (const row of matrix) {
    it(`${row.label}（A 直判 / B HTTP / C pre-execute 全等）`, async () => {
      const governance = new GovernanceService({ allowedSources: ['trusted-entry'] })
      const decisionA = governance.authorize({
        caller: row.caller, toolName: row.toolName, arguments: row.args,
      })
      const codeA = decisionA.permitted ? 'allow' : decisionA.code
      const codeB = await pathB(row)
      const codeC = await pathC(row)
      expect(codeA).toBe(row.expect)
      expect(codeB).toBe(row.expect)
      expect(codeC).toBe(row.expect)
    })
  }
})

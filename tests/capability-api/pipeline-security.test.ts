import { describe, expect, it, vi } from 'vitest'
import { BOSS_AGENT_TOOL, type CallerContext } from '@boss-agent/contracts'
import {
  AuthenticationError,
  principalToCallerContext,
  type AuthenticatedPrincipal,
  type IdentityProvider,
} from '@boss-agent/authn'
import { CallerContextRegistry } from '@boss-agent/identity'
import { GovernanceService } from '@boss-agent/governance'
import {
  bindContextResolver,
  createConnectorContext,
  ConnectorContextError,
  type ToolEnvelope,
} from '@boss-agent/domain-supply-chain'
import { invokeCapability, type CapabilityServerDeps } from '@boss-agent/capability-api/lib/pipeline.js'

function principal(overrides: Partial<AuthenticatedPrincipal> = {}): AuthenticatedPrincipal {
  return {
    subject: 'emp-1',
    tenant: 't-dev',
    subjectType: 'user',
    roles: [],
    permissions: ['stock:read', 'purchase:read'],
    dataScopes: ['F01'],
    origin: { type: 'workbench-jwt', clientId: 'wb' },
    authContext: { issuer: 'iss', authenticatedAt: '2026-10-15T00:00:00.000Z', authMethod: 'workbench-jwt' },
    ...overrides,
  }
}

class StubProvider implements IdentityProvider {
  readonly id = 'stub'
  constructor(private readonly p: AuthenticatedPrincipal | { throw: unknown }) {}
  async authenticate() {
    if ('throw' in this.p) throw this.p.throw
    return this.p
  }
}

function stockEnvelope(): ToolEnvelope<{ plant: string; quantity: number }> {
  return {
    kind: 'data',
    data: { plant: 'F01', quantity: 42 },
    connectorCall: {
      connector: 'c', outcome: 'success', httpStatus: 200, durationMs: 1,
      attempts: 1, retried: false, attemptsLog: [],
    },
  }
}

function deps(parts: Partial<CapabilityServerDeps> = {}): CapabilityServerDeps {
  const registry = new CallerContextRegistry()
  return {
    provider: new StubProvider(principal()),
    governance: new GovernanceService(),
    registry,
    resolverToken: bindContextResolver(registry),
    inventory: {
      queryStock: vi.fn(async () => stockEnvelope()),
      queryPurchaseOrder: vi.fn(async () => ({
        kind: 'data',
        data: { orderNo: 'PO', status: 'APPROVED', updatedAt: '', tenant: 't-dev' },
        connectorCall: stockEnvelope().connectorCall,
      })),
    } as unknown as CapabilityServerDeps['inventory'],
    audit: {
      authorized: vi.fn(),
      denied: vi.fn(),
      succeeded: vi.fn(),
      failed: vi.fn(),
    },
    ...parts,
  }
}

const stockRequest = {
  method: 'GET',
  path: '/v1/supply-chain/plants/F01/materials/M-1001/stock',
  authorizationHeader: 'Bearer stub',
}

describe('pipeline 安全语义', () => {
  it('审计 AUTHORIZED 写失败 → 503 且连接器（inventory）零调用', async () => {
    const queryStock = vi.fn()
    const d = deps({
      audit: {
        authorized: vi.fn(() => {
          throw new Error('disk full')
        }),
        denied: vi.fn(),
        succeeded: vi.fn(),
        failed: vi.fn(),
      },
      inventory: { queryStock, queryPurchaseOrder: vi.fn() } as unknown as CapabilityServerDeps['inventory'],
    })
    const res = await invokeCapability(d, stockRequest)
    expect(res.status).toBe(503)
    expect((res.body as { error: { code: string } }).error.code).toBe('audit-unavailable')
    expect(queryStock).not.toHaveBeenCalled()
  })

  it('治理 throw → 503 governance-unavailable，不写 AUTHORIZED、不触达连接器', async () => {
    const queryStock = vi.fn()
    const authorized = vi.fn()
    const d = deps({
      governance: { authorize: vi.fn(() => { throw new Error('boom') }) } as unknown as GovernanceService,
      inventory: { queryStock, queryPurchaseOrder: vi.fn() } as unknown as CapabilityServerDeps['inventory'],
      audit: { authorized, denied: vi.fn(), succeeded: vi.fn(), failed: vi.fn() },
    })
    const res = await invokeCapability(d, stockRequest)
    expect(res.status).toBe(503)
    expect((res.body as { error: { code: string } }).error.code).toBe('governance-unavailable')
    expect(queryStock).not.toHaveBeenCalled()
    expect(authorized).not.toHaveBeenCalled()
  })

  it('验票失败 → 401 + securityLog，审计无任何写入；日志路径不含 query（防票据泄漏）', async () => {
    const audit = { authorized: vi.fn(), denied: vi.fn(), succeeded: vi.fn(), failed: vi.fn() }
    const d = deps({
      provider: new StubProvider({ throw: new AuthenticationError('bad-signature', '签名坏') }),
      audit,
    })
    const res = await invokeCapability(d, {
      ...stockRequest,
      path: `${stockRequest.path}?access_token=should-not-be-logged`,
    })
    expect(res.status).toBe(401)
    expect(res.securityLog?.event).toBe('authentication-failed')
    expect(res.securityLog?.path).toBe('/v1/supply-chain/plants/F01/materials/M-1001/stock')
    expect(JSON.stringify(res.securityLog)).not.toContain('should-not-be-logged')
    expect(audit.authorized).not.toHaveBeenCalled()
    expect(audit.denied).not.toHaveBeenCalled()
  })

  it('ALS 信任边界：回调外解析不到身份；伪造结构 ctx 不能构造连接器上下文', async () => {
    const d = deps()
    const res = await invokeCapability(d, stockRequest)
    expect(res.status).toBe(200)
    // 回调结束后无残留
    expect(d.registry.resolve()).toBeUndefined()
    // 不经 withCaller（ALS 无身份）且无 session：工厂拒绝构造
    expect(() => createConnectorContext(d.resolverToken, null)).toThrow(ConnectorContextError)
    // 结构相同的普通对象不是可信令牌
    const fakeToken = { resolve: () => undefined }
    expect(() =>
      createConnectorContext(fakeToken as Parameters<typeof createConnectorContext>[0], null),
    ).toThrow(ConnectorContextError)
  })

  it('HTTP 路径无法携带 development-config：映射恒为 trusted-entry（白名单下正常放行）', async () => {
    const d = deps({ governance: new GovernanceService({ allowedSources: ['trusted-entry'] }) })
    const res = await invokeCapability(d, stockRequest)
    expect(res.status).toBe(200)
    const recorded = (d.audit.authorized as ReturnType<typeof vi.fn>).mock.calls[0]![0] as {
      caller: CallerContext
    }
    expect(recorded.caller.source).toBe('trusted-entry')
  })

  it('拒绝时 inventory 不被调用，落 AUTH_DENIED', async () => {
    const queryStock = vi.fn()
    const d = deps({
      provider: new StubProvider(principal({ permissions: [] })),
      inventory: { queryStock, queryPurchaseOrder: vi.fn() } as unknown as CapabilityServerDeps['inventory'],
    })
    const res = await invokeCapability(d, stockRequest)
    expect(res.status).toBe(403)
    expect(queryStock).not.toHaveBeenCalled()
    expect((d.audit.denied as ReturnType<typeof vi.fn>).mock.calls[0]![0]).toMatchObject({
      denyCode: 'unauthorized-tool',
    })
  })

  it('工具名不可被请求操纵（路由白名单固定治理键）', () => {
    // 治理键由服务端路由决定；请求路径里没有任何 toolName 参数
    expect(BOSS_AGENT_TOOL.queryStock).toBe('boss_agent_query_stock')
    const caller = principalToCallerContext(principal())
    const governance = new GovernanceService()
    const decision = governance.authorize({
      caller,
      toolName: BOSS_AGENT_TOOL.queryStock,
      arguments: { plant: 'F01', materialCode: 'M-1001' },
    })
    expect(decision).toMatchObject({ permitted: true })
  })
})

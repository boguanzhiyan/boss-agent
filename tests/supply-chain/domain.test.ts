import { describe, expect, it, vi } from 'vitest'
import {
  InventoryService,
  ErpInventoryConnector,
  bindContextResolver,
  createConnectorContext,
  ConnectorContextError,
  assertTrusted,
} from '@boss-agent/domain-supply-chain'
import type { CallerContext } from '@boss-agent/contracts'
import type { CallerContextRegistry } from '@boss-agent/identity'
import type { HttpCallMeta } from '@boss-agent/connector-http'

const meta: HttpCallMeta = {
  connector: 'test',
  outcome: 'success',
  httpStatus: 200,
  durationMs: 1,
  attempts: 1,
  retried: false,
  attemptsLog: [],
}

function caller(overrides: Partial<CallerContext> = {}): CallerContext {
  return {
    subject: 'u',
    tenant: 't-dev',
    dataScopes: ['F01'],
    permissions: ['stock:read', 'purchase:read'],
    source: 'trusted-entry',
    ...overrides,
  }
}

/** 用内存 registry 构造可信令牌/上下文（生产唯一合法路径）。 */
function trustedCtx(sessionCaller: CallerContext, sessionId: string | null = 's1') {
  const registry: CallerContextRegistry = {
    resolve: () => sessionCaller,
    withCaller: vi.fn(),
  } as unknown as CallerContextRegistry
  const token = bindContextResolver(registry)
  return { token, ctx: createConnectorContext(token, sessionId) }
}

function connectorWith(dto: unknown) {
  const http = {
    getJson: vi.fn().mockResolvedValue({ status: 200, data: dto, attempts: 1, meta }),
  } as unknown as ConstructorParameters<typeof ErpInventoryConnector>[0]
  return new ErpInventoryConnector(http)
}

describe('可信上下文运行时防伪造（P0）', () => {
  it('普通结构对象冒充令牌被拒绝（不经过 bindContextResolver）', () => {
    const forgedToken = {
      resolve: () => caller({ tenant: 'tenant-B', dataScopes: ['PLANT_B'], permissions: ['stock:read'] }),
    }
    expect(() => createConnectorContext(forgedToken as never, 's')).toThrow(ConnectorContextError)
  })

  it('普通对象不能通过 assertTrusted', () => {
    expect(() =>
      assertTrusted({ tenant: 't', allowedPlants: ['F01'], hasPermission: () => true }),
    ).toThrow(ConnectorContextError)
    expect(() => assertTrusted(null)).toThrow(ConnectorContextError)
    expect(() => assertTrusted('not-object')).toThrow(ConnectorContextError)
  })

  it('合法令牌解析不到身份（registry 返回 undefined）时拒绝', () => {
    const registry = { resolve: () => undefined, withCaller: vi.fn() } as unknown as CallerContextRegistry
    const token = bindContextResolver(registry)
    expect(() => createConnectorContext(token, 'missing-session')).toThrow(/可信调用主体/)
  })

  it('可信上下文携带 subject 与执行模式：无 delegation 时为 service_account', () => {
    const { ctx } = trustedCtx(caller())
    expect(ctx.subject).toBe('u')
    expect(ctx.executionMode).toBe('service_account')
  })

  it('caller 带 delegation 时执行模式为 user_delegation（M4b 语义占位）', () => {
    const delegated = caller({
      delegation: { actorSubject: 'emp-1', actorTenant: 't-dev', authMethod: 'oidc' },
    })
    const { ctx } = trustedCtx(delegated)
    expect(ctx.executionMode).toBe('user_delegation')
  })
})

describe('InventoryService 领域纵深防御（不经 Agent 直达）', () => {
  it('US-3b 缺 stock:read：领域层直接拒绝，且不调连接器', async () => {
    const http = { getJson: vi.fn() } as never
    const service = new InventoryService(new ErpInventoryConnector(http as never))
    const { ctx } = trustedCtx(caller({ permissions: ['purchase:read'] }))
    await expect(service.queryStock(ctx, { materialCode: 'M-1', plant: 'F01' })).rejects.toThrow(/stock:read/)
    expect((http as { getJson: ReturnType<typeof vi.fn> }).getJson).not.toHaveBeenCalled()
  })

  it('US-2 工厂不在 allowedPlants：领域层拒绝（即使 policy 被绕过）', async () => {
    const http = { getJson: vi.fn() } as never
    const service = new InventoryService(new ErpInventoryConnector(http as never))
    const { ctx } = trustedCtx(caller({ dataScopes: ['F01'] }))
    await expect(service.queryStock(ctx, { materialCode: 'M-1', plant: 'F99' })).rejects.toThrow(/F99/)
  })

  it('非法工厂码格式：领域层拒绝', async () => {
    const http = { getJson: vi.fn() } as never
    const service = new InventoryService(new ErpInventoryConnector(http as never))
    const { ctx } = trustedCtx(caller())
    for (const bad of ['', '../etc', 'a b', 'x'.repeat(20)]) {
      await expect(service.queryStock(ctx, { materialCode: 'M-1', plant: bad })).rejects.toThrow()
    }
  })

  it('非可信上下文（未经 WeakSet 登记）直达领域方法被拒绝', async () => {
    const service = new InventoryService(connectorWith({}))
    const fake = { tenant: 't-dev', allowedPlants: ['F01'], hasPermission: () => true, sourceSessionId: null }
    await expect(service.queryStock(fake as never, { materialCode: 'M-1', plant: 'F01' })).rejects.toThrow(
      ConnectorContextError,
    )
  })

  it('响应租户与可信上下文不一致：安全失败（not_found，不返回数据）', async () => {
    const service = new InventoryService(
      connectorWith({ plant: 'F01', materialCode: 'M-1', quantity: 9, unit: 'PCS', tenant: 'other-tenant' }),
    )
    const { ctx } = trustedCtx(caller())
    const result = await service.queryStock(ctx, { materialCode: 'M-1', plant: 'F01' })
    expect(result.kind).toBe('not_found')
    expect(result.data).toBeNull()
  })

  it('US-1 租户/权限/范围一致：返回 data 信封', async () => {
    const service = new InventoryService(
      connectorWith({ plant: 'F01', materialCode: 'M-1', quantity: 9, unit: 'PCS', tenant: 't-dev' }),
    )
    const { ctx } = trustedCtx(caller())
    const result = await service.queryStock(ctx, { materialCode: 'M-1', plant: 'F01' })
    expect(result.kind).toBe('data')
    expect(result.data?.quantity).toBe(9)
  })

  it('缺 purchase:read：采购单查询被领域层拒绝', async () => {
    const http = { getJson: vi.fn() } as never
    const service = new InventoryService(new ErpInventoryConnector(http as never))
    const { ctx } = trustedCtx(caller({ permissions: ['stock:read'] }))
    await expect(service.queryPurchaseOrder(ctx, 'PO-1')).rejects.toThrow(/purchase:read/)
  })

  it('采购单响应租户不符：not_found 不泄露存在性', async () => {
    const service = new InventoryService(
      connectorWith({ orderNo: 'PO-1', status: 'APPROVED', updatedAt: '2026-01-01', tenant: 'other' }),
    )
    const { ctx } = trustedCtx(caller())
    const result = await service.queryPurchaseOrder(ctx, 'PO-1')
    expect(result.kind).toBe('not_found')
  })

  it('响应缺 tenant 字段（直接注入畸形 dto）：服务层按租户不符 fail-closed，不返回数据', async () => {
    const service = new InventoryService(
      connectorWith({ plant: 'F01', materialCode: 'M-1', quantity: 9, unit: 'PCS' }),
    )
    const { ctx } = trustedCtx(caller())
    const result = await service.queryStock(ctx, { materialCode: 'M-1', plant: 'F01' })
    // dto.tenant 为 undefined，与可信 tenant 不一致 → not_found，绝不返回跨租户数据
    expect(result.kind).toBe('not_found')
    expect(result.data).toBeNull()
  })

  it('采购单响应租户缺失/不符（直接注入）：not_found，不返回单据', async () => {
    const service = new InventoryService(
      connectorWith({ orderNo: 'PO-X', status: 'X', updatedAt: '2026-01-01', tenant: undefined }),
    )
    const { ctx } = trustedCtx(caller())
    const result = await service.queryPurchaseOrder(ctx, 'PO-X')
    expect(result.kind).toBe('not_found')
  })

  it('连接器健康检查透传 HttpClient.checkHealth（up 态）', async () => {
    const http = {
      checkHealth: vi.fn().mockResolvedValue({ status: 'up', httpStatus: 200, durationMs: 2 }),
    } as unknown as ConstructorParameters<typeof ErpInventoryConnector>[0]
    const connector = new ErpInventoryConnector(http)
    const result = await connector.checkHealth()
    expect(result.status).toBe('up')
    expect((http as { checkHealth: ReturnType<typeof vi.fn> }).checkHealth).toHaveBeenCalledWith(
      '/__health',
      undefined,
    )
  })
})

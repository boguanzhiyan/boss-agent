/**
 * H3-3 段 2：ErpInventoryConnector 写方法契约（真实本地 mock ERP）。
 *
 * 覆盖：幂等键必填转发、guard 校验、404/409/响应丢失分类、跨租户 404。
 * 服务端去重语义（同键重放等）属段 7 P38 契约实证，这里只验连接器层契约。
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { ErpInventoryConnector, ConnectorError } from '@boss-agent/domain-supply-chain'
import { startMockInventoryServer, type MockInventoryServer } from '@boss-agent/mock-inventory-server'

describe('ErpInventoryConnector 写方法（H3-3 段 2）', () => {
  let server: MockInventoryServer
  let connector: ErpInventoryConnector

  beforeEach(async () => {
    server = await startMockInventoryServer()
    connector = new ErpInventoryConnector(
      new (await import('@boss-agent/connector-http')).HttpClient({
        connector: 'test-inventory',
        baseUrl: server.url,
        apiKey: 'dev-mock-key',
      }),
    )
  })
  afterEach(async () => {
    await server.close().catch(() => undefined)
  })

  it('建单：幂等键出站、guard 解析 orderNo/ref/duplicated', async () => {
    const res = await connector.createPurchaseOrder(
      {
        idempotencyKey: 'wf:wf-1:step:s1',
        supplier: 'supplier-A',
        amount: 500,
        plant: 'F01',
        materialCode: 'M-1001',
        orderQty: 10,
      },
      't-huabei',
    )
    expect(res.orderNo).toMatch(/^PO-/)
    expect(res.ref).toBe(res.orderNo)
    expect(res.duplicated).toBe(false)
    expect(res.meta.outcome).toBe('success')
    expect(server.requests.at(-1)?.idempotencyKey).toBe('wf:wf-1:step:s1')
    expect(server.requests.at(-1)?.method).toBe('POST')
  })

  it('撤销：comp: 键出站、guard 解析 receipt；同键重放返回同一凭据', async () => {
    // 先建一单（用已知键），再撤销
    const created = await connector.createPurchaseOrder(
      {
        idempotencyKey: 'wf:wf-2:step:create',
        supplier: 's', amount: 1, plant: 'F01', materialCode: 'M-1001', orderQty: 1,
      },
      't-huabei',
    )
    const first = await connector.revokePurchaseOrder(created.orderNo, { idempotencyKey: 'comp:wf-2:s:call-1' }, 't-huabei')
    expect(first.receipt).toMatch(/^REV-/)
    expect(first.idempotent).toBe(false)

    const replay = await connector.revokePurchaseOrder(created.orderNo, { idempotencyKey: 'comp:wf-2:s:call-1' }, 't-huabei')
    expect(replay.receipt).toBe(first.receipt)
    expect(replay.idempotent).toBe(true)
    expect(server.requests.filter((r) => r.path.endsWith('/revoke')).every((r) => r.idempotencyKey === 'comp:wf-2:s:call-1')).toBe(true)
  })

  it('撤销 404（单据不存在）：upstream-4xx 上抛，由调用器映射 not-found-safe', async () => {
    const error = await connector
      .revokePurchaseOrder('PO-NOT-EXIST', { idempotencyKey: 'comp:wf-3:s:call-1' }, 't-huabei')
      .then(() => null)
      .catch((e: unknown) => e as ConnectorError)
    expect(error?.kind).toBe('upstream-4xx')
    expect(error?.httpStatus).toBe(404)
  })

  it('撤销 404（跨租户单据）：同样 404，不泄露存在性', async () => {
    const created = await connector.createPurchaseOrder(
      {
        idempotencyKey: 'wf:wf-4:step:create',
        supplier: 's', amount: 1, plant: 'F01', materialCode: 'M-1001', orderQty: 1,
      },
      't-huabei',
    )
    const error = await connector
      .revokePurchaseOrder(created.orderNo, { idempotencyKey: 'comp:wf-4:s:call-1' }, 't-huanan')
      .then(() => null)
      .catch((e: unknown) => e as ConnectorError)
    expect(error?.httpStatus).toBe(404)
  })

  it('撤销 409 业务拒绝：upstream-4xx 上抛（无状态变更语义由 P38 实证）', async () => {
    const created = await connector.createPurchaseOrder(
      {
        idempotencyKey: 'wf:wf-5:step:create',
        supplier: 's', amount: 1, plant: 'F01', materialCode: 'M-1001', orderQty: 1,
      },
      't-huabei',
    )
    server.setFault({ revokeRejectedNext: 1 })
    const error = await connector
      .revokePurchaseOrder(created.orderNo, { idempotencyKey: 'comp:wf-5:s:call-1' }, 't-huabei')
      .then(() => null)
      .catch((e: unknown) => e as ConnectorError)
    expect(error?.httpStatus).toBe(409)
  })

  it('撤销成功但响应丢失：网络面错误（键已登记，恢复靠 lookup/重放）', async () => {
    const created = await connector.createPurchaseOrder(
      {
        idempotencyKey: 'wf:wf-6:step:create',
        supplier: 's', amount: 1, plant: 'F01', materialCode: 'M-1001', orderQty: 1,
      },
      't-huabei',
    )
    server.setFault({ revokeSuccessLostResponseNext: 1 })
    const error = await connector
      .revokePurchaseOrder(created.orderNo, { idempotencyKey: 'comp:wf-6:s:call-1' }, 't-huabei')
      .then(() => null)
      .catch((e: unknown) => e as ConnectorError)
    // 断连发生在 body 读取阶段 → network；单据已被撤销（服务端事实）
    expect(error).not.toBeNull()
    expect(['network', 'timeout']).toContain(error?.kind ?? '')
    // 服务端已变更：同键重放收敛为原凭据
    const settled = await connector.revokePurchaseOrder(created.orderNo, { idempotencyKey: 'comp:wf-6:s:call-1' }, 't-huabei')
    expect(settled.idempotent).toBe(true)
    expect(settled.receipt).toMatch(/^REV-/)
  })

  it('guard 校验：建单响应畸形 → bad-response', async () => {
    server.setFault({ badBodyNext: 1 })
    const error = await connector
      .createPurchaseOrder(
        { idempotencyKey: 'wf:wf-7:step:s1', supplier: 's', amount: 1, plant: 'F01', materialCode: 'M-1001', orderQty: 1 },
        't-huabei',
      )
      .then(() => null)
      .catch((e: unknown) => e as ConnectorError)
    expect(error?.kind).toBe('bad-response')
  })
})

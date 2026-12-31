/**
 * H3-2 提交 4（冻结设计 §8）：mock ERP 幂等写端点契约。
 *
 * 这是"测试替身自身的验收"——补偿矩阵与端到端脚本的所有幂等结论都建立在
 * 这里的服务端行为上，所以先单独证明替身是诚实的：
 *   - 建单按 Idempotency-Key 去重（同键只建一张，重复返回首单）；
 *   - 撤销首次生效（置 CANCELLED + 收据），同键重放不再变更状态；
 *   - 已 CANCELLED 换键请求同样幂等成功（不产生第二次状态变更）；
 *   - 单据不存在 → 404（not-found-safe，供"契约保证未生效"分支使用）；
 *   - 状态不允许撤销 → 409 且零状态变更（故障注入，默认契约不变）；
 *   - "撤销成功但响应丢失" → 连接切断，但状态**已经**变更（结果未知的前提）；
 *   - requests[] 记录幂等键，验收脚本据此断言服务端去重。
 *
 * 两个替身都测：`tools/mock-inventory-server`（独立进程脚本用）与
 * `tests/workflow/mock-erp.ts`（vitest 集成用）。二者契约必须一致。
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { startMockInventoryServer, type MockInventoryServer } from '@boss-agent/mock-inventory-server'
import { startMockErp, type MockHooks } from '../workflow/mock-erp.js'

const TENANT = 't-huabei'
const KEY = 'idem-key-1'

interface RevokeResult {
  status: number
  body: Record<string, unknown> | null
  /** 连接被切断（响应丢失）时 fetch 抛错，这里归一成 null。 */
  broken: boolean
}

async function post(
  url: string,
  path: string,
  init: { idempotencyKey?: string; tenant?: string | null; body?: unknown } = {},
): Promise<RevokeResult> {
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    authorization: 'Bearer dev-mock-key',
  }
  if (init.idempotencyKey) headers['idempotency-key'] = init.idempotencyKey
  if (init.tenant !== null) headers['x-bossagent-tenant'] = init.tenant ?? TENANT
  try {
    const res = await fetch(`${url}${path}`, {
      method: 'POST',
      headers,
      body: JSON.stringify(init.body ?? {}),
    })
    const text = await res.text()
    let body: Record<string, unknown> | null = null
    try {
      body = text ? (JSON.parse(text) as Record<string, unknown>) : null
    } catch {
      body = null
    }
    return { status: res.status, body, broken: false }
  } catch {
    return { status: 0, body: null, broken: true }
  }
}

describe('tools/mock-inventory-server：幂等写端点（§8）', () => {
  let server: MockInventoryServer

  beforeEach(async () => {
    server = await startMockInventoryServer(0)
  })
  afterEach(async () => {
    await server.close()
  })

  const create = (key: string, extra: Record<string, unknown> = {}) =>
    post(server.url, '/api/purchase-orders', { idempotencyKey: key, body: { plant: 'HB01', ...extra } })
  const revoke = (orderNo: string, key: string) =>
    post(server.url, `/api/purchase-orders/${orderNo}/revoke`, { idempotencyKey: key, body: { reason: '补偿' } })

  it('建单按 Idempotency-Key 去重：同键重复返回首单，不重建', async () => {
    const first = await create('create-1')
    expect(first.status).toBe(201)
    const orderNo = first.body!.orderNo as string
    expect(first.body!.duplicated).toBe(false)

    const again = await create('create-1')
    expect(again.status).toBe(200)
    expect(again.body!.orderNo).toBe(orderNo)
    expect(again.body!.duplicated).toBe(true)

    // 不同键 → 新单
    const other = await create('create-2')
    expect(other.body!.orderNo).not.toBe(orderNo)

    // 服务端只建了两张单（requests 记录幂等键，验收脚本据此断言）
    const creates = server.requests.filter((r) => r.path === '/api/purchase-orders')
    expect(creates.map((r) => r.idempotencyKey)).toEqual(['create-1', 'create-1', 'create-2'])
  })

  it('首次撤销：置 CANCELLED 并返回收据；GET 结果查询可见新状态', async () => {
    const orderNo = (await create('create-1')).body!.orderNo as string
    const r = await revoke(orderNo, KEY)
    expect(r.status).toBe(200)
    expect(r.body).toMatchObject({ status: 'cancelled', orderNo, idempotent: false })
    expect(typeof r.body!.receipt).toBe('string')

    const view = await fetch(`${server.url}/api/purchase-orders/${orderNo}`, {
      headers: { authorization: 'Bearer dev-mock-key', 'x-bossagent-tenant': TENANT },
    })
    expect(((await view.json()) as { status: string }).status).toBe('CANCELLED')
  })

  it('重复请求（同幂等键）不产生第二次状态变更，返回同一收据', async () => {
    const orderNo = (await create('create-1')).body!.orderNo as string
    const first = await revoke(orderNo, KEY)
    const second = await revoke(orderNo, KEY)
    expect(second.status).toBe(200)
    expect(second.body!.receipt).toBe(first.body!.receipt)
    expect(second.body!.idempotent).toBe(true)
    // 幂等键不同但单据已 CANCELLED：仍幂等成功，状态变更次数保持 1
    const third = await revoke(orderNo, 'idem-key-2')
    expect(third.status).toBe(200)
    expect(third.body!.idempotent).toBe(true)

    const revokeCalls = server.requests.filter((r) => r.path.endsWith('/revoke'))
    expect(revokeCalls.map((r) => r.idempotencyKey)).toEqual([KEY, KEY, 'idem-key-2'])
  })

  it('目标不存在 → 404（not-found-safe）；跨租户同样 404，不泄露存在性', async () => {
    const missing = await revoke('PO-2026-0000', KEY)
    expect(missing.status).toBe(404)
    expect(missing.body).toMatchObject({ error: 'not_found' })

    const orderNo = (await create('create-1')).body!.orderNo as string
    const crossTenant = await post(server.url, `/api/purchase-orders/${orderNo}/revoke`, {
      idempotencyKey: KEY,
      tenant: 't-huanan',
    })
    expect(crossTenant.status).toBe(404)
    // 跨租户请求没有把单据改成 CANCELLED
    const own = await fetch(`${server.url}/api/purchase-orders/${orderNo}`, {
      headers: { authorization: 'Bearer dev-mock-key', 'x-bossagent-tenant': TENANT },
    })
    expect(((await own.json()) as { status: string }).status).toBe('PENDING')
  })

  it('状态不允许撤销 → 409 且零状态变更（故障注入；默认契约仍为幂等成功）', async () => {
    const orderNo = (await create('create-1')).body!.orderNo as string
    server.setFault({ revokeRejectedNext: 1 })
    const rejected = await revoke(orderNo, KEY)
    expect(rejected.status).toBe(409)
    expect(rejected.body).toMatchObject({ error: 'not_revocable' })

    // 拒绝不产生状态变更：单据仍可被后续正常撤销
    const ok = await revoke(orderNo, KEY)
    expect(ok.status).toBe(200)
    expect(ok.body!.idempotent).toBe(false)
  })

  it('撤销成功但响应丢失：连接被切断，而状态**已经**变更（结果未知的唯一来源）', async () => {
    const orderNo = (await create('create-1')).body!.orderNo as string
    server.setFault({ revokeSuccessLostResponseNext: 1 })
    const lost = await revoke(orderNo, KEY)
    expect(lost.broken).toBe(true)

    // 关键：外部副作用已发生。调用方不得据此判定失败并重发新键
    const view = await fetch(`${server.url}/api/purchase-orders/${orderNo}`, {
      headers: { authorization: 'Bearer dev-mock-key', 'x-bossagent-tenant': TENANT },
    })
    expect(((await view.json()) as { status: string }).status).toBe('CANCELLED')

    // 同键重放：返回首次结果（不重复变更）
    const replay = await revoke(orderNo, KEY)
    expect(replay.status).toBe(200)
    expect(replay.body!.idempotent).toBe(true)
  })

  it('缺少 Idempotency-Key 一律 400（不允许无键写）', async () => {
    const orderNo = (await create('create-1')).body!.orderNo as string
    const noKey = await post(server.url, `/api/purchase-orders/${orderNo}/revoke`, { body: {} })
    expect(noKey.status).toBe(400)
    expect(noKey.body).toMatchObject({ error: 'missing_idempotency_key' })
    const noKeyCreate = await post(server.url, '/api/purchase-orders', { body: {} })
    expect(noKeyCreate.status).toBe(400)
  })

  it('reset() 把写端点状态恢复到初始快照（用例间不串味）', async () => {
    const orderNo = (await create('create-1')).body!.orderNo as string
    await revoke(orderNo, KEY)
    server.reset()
    expect(server.requests).toHaveLength(0)
    // 初始快照里不存在该新建单；预置单据回到未撤销状态
    const gone = await revoke(orderNo, KEY)
    expect(gone.status).toBe(404)
    const preset = await revoke('PO-2026-1001', KEY)
    expect(preset.status).toBe(200)
    expect(preset.body!.idempotent).toBe(false)
  })
})

describe('tests/workflow/mock-erp.ts：撤销替身契约与上面一致', () => {
  let erp: MockHooks

  beforeEach(async () => {
    erp = await startMockErp()
    erp.setRevokeMode({ kind: 'idempotent' })
  })
  afterEach(async () => {
    await erp.close()
  })

  const revoke = (orderNo: string, key: string) =>
    post(erp.baseUrl(), `/api/purchase-orders/${orderNo}/revoke`, { idempotencyKey: key })

  it('首次撤销生效、同键重放不变更、已 CANCELLED 幂等成功', async () => {
    erp.seedOrder('PO-X1', 'APPROVED')
    const first = await revoke('PO-X1', 'k1')
    expect(first.status).toBe(200)
    expect(first.body!.idempotent).toBe(false)
    expect(erp.orderStatus('PO-X1')).toBe('CANCELLED')
    expect(erp.revokeStateChanges()).toBe(1)

    const replay = await revoke('PO-X1', 'k1')
    expect(replay.body!.receipt).toBe(first.body!.receipt)
    expect(replay.body!.idempotent).toBe(true)
    const otherKey = await revoke('PO-X1', 'k2')
    expect(otherKey.body!.idempotent).toBe(true)
    expect(erp.revokeStateChanges()).toBe(1)
  })

  it('不存在 → 404 且零变更；uncertain 模式 → 5xx 且零变更', async () => {
    const missing = await revoke('PO-NOPE', 'k1')
    expect(missing.status).toBe(404)

    erp.seedOrder('PO-X2', 'APPROVED')
    erp.setRevokeMode({ kind: 'uncertain', status: 503 })
    const uncertain = await revoke('PO-X2', 'k2')
    expect(uncertain.status).toBe(503)
    expect(erp.orderStatus('PO-X2')).toBe('APPROVED')
    expect(erp.revokeStateChanges()).toBe(0)
  })

  it('lost-response：连接切断但状态已变更，重放返回同一收据', async () => {
    erp.seedOrder('PO-X3', 'APPROVED')
    erp.setRevokeMode({ kind: 'lost-response' })
    const lost = await revoke('PO-X3', 'k1')
    expect(lost.broken).toBe(true)
    expect(erp.orderStatus('PO-X3')).toBe('CANCELLED')
    expect(erp.revokeStateChanges()).toBe(1)

    // 模式仍是 lost-response，但同键重放走幂等分支：不再触发切断，也不再变更
    const replay = await revoke('PO-X3', 'k1')
    expect(replay.status).toBe(200)
    expect(replay.body!.idempotent).toBe(true)
    expect(erp.revokeStateChanges()).toBe(1)
  })

  it('建单幂等键同时登记单据状态，使撤销端点可查', async () => {
    erp.setMode({ kind: 'idempotent-create' })
    const created = await post(erp.baseUrl(), '/api/purchase-orders', { idempotencyKey: 'c1', body: {} })
    const ref = created.body!.ref as string
    expect(erp.orderStatus(ref)).toBe('APPROVED')
    const r = await revoke(ref, 'k1')
    expect(r.status).toBe(200)
    expect(erp.orderStatus(ref)).toBe('CANCELLED')
  })

  // ── H3-3 段 3：按幂等键的结果查询（GET /api/outcomes/:key）──────────────

  const outcomes = async (url: string, key: string): Promise<{ status: number; body: Record<string, unknown> | null }> => {
    const res = await fetch(`${url}/api/outcomes/${encodeURIComponent(key)}`, {
      headers: { authorization: 'Bearer dev-mock-key', 'x-bossagent-tenant': TENANT },
    })
    const text = await res.text()
    return { status: res.status, body: text ? (JSON.parse(text) as Record<string, unknown>) : null }
  }

  it('outcomes：撤销键 → succeeded/revoke/收据；未登记键 → found:false；查询零写入', async () => {
    erp.seedOrder('PO-O1', 'APPROVED')
    await revoke('PO-O1', 'comp:wf-o1:s:call1')
    const hit = await outcomes(erp.baseUrl(), 'comp:wf-o1:s:call1')
    expect(hit.status).toBe(200)
    expect(hit.body).toMatchObject({ found: true, kind: 'succeeded', operation: 'revoke' })
    const miss = await outcomes(erp.baseUrl(), 'comp:unknown:key')
    expect(miss.body).toEqual({ found: false })
    const before = erp.requests().length
    await outcomes(erp.baseUrl(), 'comp:wf-o1:s:call1')
    // 全部查询都是 GET，路径不含写端点
    for (const r of erp.requests().slice(before)) expect(r.path.startsWith('/api/outcomes/')).toBe(true)
  })

  it('outcomes：建单键 → succeeded/create/ref；建单后撤销 → 覆盖为 revoke 语义', async () => {
    erp.setMode({ kind: 'idempotent-create' })
    await post(erp.baseUrl(), '/api/purchase-orders', { idempotencyKey: 'wf:wf-o2:step:s1', body: {} })
    const created = await outcomes(erp.baseUrl(), 'wf:wf-o2:step:s1')
    expect(created.body).toMatchObject({ found: true, kind: 'succeeded', operation: 'create' })
    const ref = created.body!.orderNo as string
    await revoke(ref, 'comp:wf-o2:s:call1')
    const after = await outcomes(erp.baseUrl(), 'wf:wf-o2:step:s1')
    expect(after.body).toMatchObject({ found: true, kind: 'succeeded', operation: 'revoke' })
  })

  // ── H3-3 收尾（C-3 对齐）：内嵌 mock 建单去重与 outcomes 的租户隔离 ───────

  const outcomesAs = async (url: string, key: string, tenant: string | null): Promise<{ status: number; body: Record<string, unknown> | null }> => {
    const headers: Record<string, string> = { authorization: 'Bearer dev-mock-key' }
    if (tenant !== null) headers['x-bossagent-tenant'] = tenant
    const res = await fetch(`${url}/api/outcomes/${encodeURIComponent(key)}`, { headers })
    const text = await res.text()
    return { status: res.status, body: text ? (JSON.parse(text) as Record<string, unknown>) : null }
  }

  it('C-3 内嵌 mock：同键跨租户是两笔独立建单；缺租户头 400（与独立 mock 契约一致）', async () => {
    erp.setMode({ kind: 'idempotent-create' })
    const a = await post(erp.baseUrl(), '/api/purchase-orders', { idempotencyKey: 'wf:wf-o3:step:s1', body: {} })
    expect(a.status).toBe(201)
    expect(a.body!.duplicated).toBe(false)
    // 同租户同键重放：去重返回原单
    const replay = await post(erp.baseUrl(), '/api/purchase-orders', { idempotencyKey: 'wf:wf-o3:step:s1', body: {} })
    expect(replay.status).toBe(200)
    expect(replay.body!.ref).toBe(a.body!.ref)
    expect(replay.body!.duplicated).toBe(true)
    // 跨租户同键：独立建单（不共享受重表，不返回他租户单据）
    const b = await post(erp.baseUrl(), '/api/purchase-orders', { idempotencyKey: 'wf:wf-o3:step:s1', tenant: 't-huanan', body: {} })
    expect(b.status).toBe(201)
    expect(b.body!.duplicated).toBe(false)
    expect(b.body!.ref).not.toBe(a.body!.ref)
    // 缺租户头：一律 400，不建单
    const noTenant = await post(erp.baseUrl(), '/api/purchase-orders', { idempotencyKey: 'wf:wf-o4:step:s1', tenant: null, body: {} })
    expect(noTenant.status).toBe(400)
  })

  it('C-3 内嵌 mock outcomes：建单键按租户隔离；跨租户查询 found:false 不泄露存在性', async () => {
    erp.setMode({ kind: 'idempotent-create' })
    await post(erp.baseUrl(), '/api/purchase-orders', { idempotencyKey: 'wf:wf-o5:step:s1', body: {} })
    const own = await outcomesAs(erp.baseUrl(), 'wf:wf-o5:step:s1', TENANT)
    expect(own.body).toMatchObject({ found: true, kind: 'succeeded', operation: 'create' })
    // 跨租户查他租户建单 → found:false（不泄露存在性）
    const other = await outcomesAs(erp.baseUrl(), 'wf:wf-o5:step:s1', 't-huanan')
    expect(other.body).toEqual({ found: false })
    // 撤销键同理：撤销产生的凭据只对单据归属租户可见
    const ref = (own.body!.orderNo) as string
    await revoke(ref, 'comp:wf-o5:s:call1')
    const ownRevoke = await outcomesAs(erp.baseUrl(), 'comp:wf-o5:s:call1', TENANT)
    expect(ownRevoke.body).toMatchObject({ found: true, kind: 'succeeded', operation: 'revoke' })
    const otherRevoke = await outcomesAs(erp.baseUrl(), 'comp:wf-o5:s:call1', 't-huanan')
    expect(otherRevoke.body).toEqual({ found: false })
  })
})

describe('H3-3 段 3：独立 mock 的 outcomes 端点与 C-3 建单去重租户隔离', () => {
  let server: MockInventoryServer

  beforeEach(async () => {
    server = await startMockInventoryServer(0)
  })
  afterEach(async () => {
    await server.close()
  })

  const create = (key: string, init: { tenant?: string } = {}) =>
    post(server.url, '/api/purchase-orders', { idempotencyKey: key, tenant: init.tenant, body: { plant: 'HB01' } })

  async function getJson(path: string, tenant?: string | null): Promise<{ status: number; body: Record<string, unknown> | null }> {
    const headers: Record<string, string> = { authorization: 'Bearer dev-mock-key' }
    if (tenant !== null) headers['x-bossagent-tenant'] = tenant ?? TENANT
    const res = await fetch(`${server.url}${path}`, { headers })
    const text = await res.text()
    return { status: res.status, body: text ? (JSON.parse(text) as Record<string, unknown>) : null }
  }

  it('P39a outcomes：撤销键/建单键/未登记键 三态应答（与撤销替身契约一致）', async () => {
    // 撤销键
    const preset = await post(server.url, `/api/purchase-orders/PO-2026-1001/revoke`, { idempotencyKey: 'comp:wf-p1:s:call1' })
    expect(preset.status).toBe(200)
    const revokeHit = await getJson('/api/outcomes/comp:wf-p1:s:call1')
    expect(revokeHit.body).toMatchObject({
      found: true, kind: 'succeeded', operation: 'revoke', orderNo: 'PO-2026-1001',
    })
    // 建单键
    await create('wf:wf-p2:step:s1')
    const createHit = await getJson('/api/outcomes/wf:wf-p2:step:s1')
    expect(createHit.body).toMatchObject({ found: true, kind: 'succeeded', operation: 'create' })
    // 未登记键
    const miss = await getJson('/api/outcomes/wf:no-such-key')
    expect(miss.body).toEqual({ found: false })
    // 响应丢失后的键也查得到（撤销已生效、凭据已登记）
    server.setFault({ revokeSuccessLostResponseNext: 1 })
    const lost = await post(server.url, `/api/purchase-orders/PO-2026-1002/revoke`, { idempotencyKey: 'comp:wf-p3:s:call1' })
    expect(lost.broken).toBe(true)
    const afterLost = await getJson('/api/outcomes/comp:wf-p3:s:call1')
    expect(afterLost.body).toMatchObject({ found: true, kind: 'succeeded', operation: 'revoke' })
  })

  it('P39b outcomes 建单键按租户隔离：跨租户查询他租户建单 → found:false', async () => {
    await create('wf:wf-p4:step:s1', { tenant: 't-huabei' })
    const own = await getJson('/api/outcomes/wf:wf-p4:step:s1', 't-huabei')
    expect(own.body).toMatchObject({ found: true, operation: 'create' })
    const other = await getJson('/api/outcomes/wf:wf-p4:step:s1', 't-huanan')
    expect(other.body).toEqual({ found: false })
  })

  it('C-3 建单去重租户隔离：同键跨租户是两笔独立建单，不共享受重表', async () => {
    const a = await create('wf:wf-p5:step:s1', { tenant: 't-huabei' })
    const b = await create('wf:wf-p5:step:s1', { tenant: 't-huanan' })
    expect(a.status).toBe(201)
    expect(b.status).toBe(201)
    expect(a.body!.orderNo).not.toBe(b.body!.orderNo)
    // 同租户同键仍去重
    const replay = await create('wf:wf-p5:step:s1', { tenant: 't-huabei' })
    expect(replay.status).toBe(200)
    expect(replay.body!.orderNo).toBe(a.body!.orderNo)
  })

  it('outcomes 只读负向：查询路径零 POST、零状态变更', async () => {
    const preset = await post(server.url, `/api/purchase-orders/PO-2026-1003/revoke`, { idempotencyKey: 'comp:wf-p6:s:call1' })
    expect(preset.status).toBe(200)
    const writesBefore = server.requests.filter((r) => r.method === 'POST').length
    await getJson('/api/outcomes/comp:wf-p6:s:call1')
    await getJson('/api/outcomes/unknown')
    const writesAfter = server.requests.filter((r) => r.method === 'POST').length
    expect(writesAfter).toBe(writesBefore)
  })
})

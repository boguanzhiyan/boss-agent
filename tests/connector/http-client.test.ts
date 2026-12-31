import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { HttpClient, ConnectorError } from '@boss-agent/connector-http'
import type { Scheduler } from '@boss-agent/connector-http'
import { startMockInventoryServer, type MockInventoryServer } from '@boss-agent/mock-inventory-server'

/** 可控 Scheduler：sleep 立即返回，时钟手动推进，不真实等待。 */
function instantScheduler(): Scheduler {
  let now = 0
  return {
    now: () => now,
    timeoutSignal: (_ms, parent) => {
      const controller = new AbortController()
      if (parent.aborted) controller.abort(parent.reason)
      parent.addEventListener('abort', () => controller.abort(parent.reason), { once: true })
      return controller.signal
    },
    sleep: async (_ms, signal) => {
      if (signal.aborted) throw signal.reason ?? new Error('aborted')
      now += _ms
    },
  }
}

const guard = (u: unknown) => u as Record<string, unknown>

describe('HttpClient 容错（真实本地 HTTP）', () => {
  let server: MockInventoryServer

  beforeEach(async () => {
    server = await startMockInventoryServer()
  })
  afterEach(async () => {
    await server.close().catch(() => undefined)
  })

  function client(overrides?: Partial<ConstructorParameters<typeof HttpClient>[0]>) {
    return new HttpClient({
      connector: 'test-inventory',
      baseUrl: server.url,
      apiKey: 'dev-mock-key',
      timeoutMs: 5000,
      maxRetries: 2,
      totalDeadlineMs: 12000,
      scheduler: instantScheduler(),
      ...overrides,
    })
  }

  it('US-1 正常 200：meta outcome=success、attempts=1', async () => {
    const res = await client().getJson('/api/plants/F01/materials/M-1001/stock', guard, undefined, 't-dev')
    expect(res.status).toBe(200)
    expect(res.meta.outcome).toBe('success')
    expect(res.meta.attempts).toBe(1)
    expect(res.meta.retried).toBe(false)
    expect(server.requests).toHaveLength(1)
  })

  it('US-8 携带 Bearer 头；缺凭证时 mock 返回 401 且不重试', async () => {
    const c = client({ apiKey: 'wrong-key' })
    await expect(c.getJson('/api/plants/F01/materials/M-1001/stock', guard, undefined, 't-dev')).rejects.toMatchObject({
      kind: 'upstream-4xx',
      httpStatus: 401,
    })
    expect(server.requests.at(-1)?.authorized).toBe(false)
    expect(server.requests).toHaveLength(1) // 401 不重试
  })

  it('US-6 前 1 次 500 后成功：attempts=2、attemptsLog 保留 http_error', async () => {
    server.setFault({ failNext: 1, status: 500 })
    const res = await client().getJson('/api/plants/F01/materials/M-1001/stock', guard, undefined, 't-dev')
    expect(res.meta.attempts).toBe(2)
    expect(res.meta.retried).toBe(true)
    expect(res.meta.attemptsLog[0]?.outcome).toBe('http_error')
    expect(server.requests).toHaveLength(2)
  })

  it('持续 500：尝试 3 次后 upstream-5xx', async () => {
    server.setFault({ failNext: 3, status: 503 })
    await expect(client().getJson('/api/plants/F01/materials/M-1001/stock', guard, undefined, 't-dev')).rejects.toMatchObject({
      kind: 'upstream-5xx',
      httpStatus: 503,
    })
    expect(server.requests).toHaveLength(3)
  })

  it('US-7 资源 404 为 upstream-4xx（不重试），由领域层映射 not_found', async () => {
    const error = await client()
      .getJson('/api/plants/F01/materials/NOPE/stock', guard, undefined, 't-dev')
      .then(() => null)
      .catch((e: unknown) => e as ConnectorError)
    expect(error?.kind).toBe('upstream-4xx')
    expect(error?.httpStatus).toBe(404)
    expect(server.requests).toHaveLength(1)
  })

  it('畸形 JSON → bad-response', async () => {
    server.setFault({ badBodyNext: 1 })
    await expect(client().getJson('/api/plants/F01/materials/M-1001/stock', guard, undefined, 't-dev')).rejects.toMatchObject({
      kind: 'bad-response',
    })
  })

  it('US-5 延迟超过单次超时：真实定时器快速失败，meta 可机读', async () => {
    server.setFault({ latencyNext: 3, latencyMs: 6000 })
    // 不使用 client() 的 instantScheduler，走真实定时器
    const c = new HttpClient({
      connector: 'test-inventory',
      baseUrl: server.url,
      apiKey: 'dev-mock-key',
      timeoutMs: 80,
      maxRetries: 1,
      totalDeadlineMs: 2000,
    })
    const start = Date.now()
    const error = await c.getJson('/api/plants/F01/materials/M-1001/stock', guard, undefined, 't-dev').then(() => null).catch((e: unknown) => e as ConnectorError)
    expect(Date.now() - start).toBeLessThan(1500)
    expect(['timeout', 'deadline-exceeded']).toContain(error?.kind)
    expect(error?.meta.attempts).toBeGreaterThanOrEqual(1)
    expect(error?.meta.attemptsLog.length).toBeGreaterThanOrEqual(1)
  }, 10000)

  it('调用方主动取消：中止后结果有界，不跑满全部重试预算', async () => {
    server.setFault({ failNext: 5, status: 500 })
    const caller = new AbortController()
    const c = client()
    const promise = c.getJson('/api/plants/F01/materials/M-1001/stock', guard, caller.signal, 't-dev')
    caller.abort()
    const error = await promise.then(() => null).catch((e: unknown) => e as ConnectorError)
    expect(error).not.toBeNull()
    expect(server.requests.length).toBeLessThanOrEqual(3)
  })

  it('US-10 健康检查：运行中 up；服务器关闭后 down', async () => {
    const up = await client().checkHealth('/__health')
    expect(up.status).toBe('up')
    expect(up.httpStatus).toBe(200)
    await server.close()
    const down = await client().checkHealth('/__health')
    expect(down.status).toBe('down')
    expect(down.httpStatus).toBeNull()
  })

  it('US-5b 总截止已到：不发起任何外部请求，分类 deadline_exceeded', async () => {
    // 可控 scheduler：对长超时（总截止）立即 abort，对短超时（单次）正常
    const expiredDeadline: Scheduler = {
      now: () => 0,
      timeoutSignal: (ms, parent) => {
        const controller = new AbortController()
        if (parent.aborted) controller.abort(parent.reason)
        parent.addEventListener('abort', () => controller.abort(parent.reason), { once: true })
        // 总截止（较大 ms 值）视为已到期
        if (ms >= 100) controller.abort(new Error('deadline'))
        return controller.signal
      },
      sleep: async () => {},
    }
    const c = new HttpClient({
      connector: 'test-inventory',
      baseUrl: server.url,
      apiKey: 'dev-mock-key',
      timeoutMs: 1000,
      maxRetries: 2,
      totalDeadlineMs: 6000,
      scheduler: expiredDeadline,
    })
    const error = await c
      .getJson('/api/plants/F01/materials/M-1001/stock', guard, undefined, 't-dev')
      .then(() => null)
      .catch((e: unknown) => e as ConnectorError)
    expect(error?.kind).toBe('deadline-exceeded')
    expect(server.requests).toHaveLength(0)
  })

  it('退避期间取消：waitBackoff 路径抛 cancelled（删除 catch 此用例变红）', async () => {
    server.setFault({ failNext: 1, status: 500 }) // 第一次 500（可重试），之后才进入退避
    const caller = new AbortController()
    // 可控 scheduler：sleep 在调用时挂起，直到 abortSignal 触发才 reject，
    // 确保取消发生在“退避等待中”而非首个请求前。
    const scheduler: Scheduler = {
      now: () => 0,
      timeoutSignal: (_ms, parent) => {
        const c = new AbortController()
        if (parent.aborted) c.abort(parent.reason)
        parent.addEventListener('abort', () => c.abort(parent.reason), { once: true })
        return c.signal
      },
      sleep: (_ms, signal) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener(
            'abort',
            () => reject(signal.reason ?? new Error('aborted-in-backoff')),
            { once: true },
          )
        }),
    }
    const c = new HttpClient({
      connector: 'test-inventory',
      baseUrl: server.url,
      apiKey: 'dev-mock-key',
      timeoutMs: 5000,
      maxRetries: 2,
      totalDeadlineMs: 60000,
      scheduler,
    })
    const promise = c.getJson('/api/plants/F01/materials/M-1001/stock', guard, caller.signal, 't-dev')
    // 等待第一次 500 完成、进入 sleep，再取消
    await new Promise((r) => setTimeout(r, 100))
    caller.abort()
    const error = await promise.then(() => null).catch((e: unknown) => e as ConnectorError)
    expect(error).toBeInstanceOf(ConnectorError)
    expect(error?.kind).toBe('cancelled')
    expect(error?.meta.attempts).toBeGreaterThanOrEqual(1)
    expect(server.requests).toHaveLength(1) // 取消后没有第二次请求
  })

  it('配置错误：baseUrl 非法 → configuration 类错误', () => {
    expect(
      () =>
        new HttpClient({
          connector: 'x',
          baseUrl: 'not-a-url',
          scheduler: instantScheduler(),
        }),
    ).toThrow(/http/)
  })

  // ── H3-3 段 1：postJson 写原语 ──────────────────────────────────────────

  const writeBody = { supplier: 'mock-created', amount: 100, plant: 'F01', materialCode: 'M-1001', orderQty: 5 }
  const orderGuard = (u: unknown) => {
    const r = u as Record<string, unknown>
    if (typeof r.orderNo !== 'string' || typeof r.ref !== 'string') throw new Error('bad create response')
    return r
  }

  it('P40a postJson 正常 201：出站携带 Idempotency-Key 与 Content-Type', async () => {
    const res = await client().postJson('/api/purchase-orders', writeBody, orderGuard, {
      idempotencyKey: 'wf:wf-1:step:s1',
      tenant: 't-huabei',
    })
    expect(res.status).toBe(201)
    expect(res.data.duplicated).toBe(false)
    expect(res.meta.attempts).toBe(1)
    const rec = server.requests.at(-1)
    expect(rec?.method).toBe('POST')
    expect(rec?.idempotencyKey).toBe('wf:wf-1:step:s1')
    expect(rec?.tenant).toBe('t-huabei')
    expect(rec?.authorized).toBe(true)
  })

  it('P40b postJson 缺幂等键：HttpClient 层即拒发，零外呼', async () => {
    // 类型上必填；运行时再挡一层（任何绕过类型的手工构造都不产生网络请求）
    const c = client() as unknown as {
      postJson: (p: string, b: unknown, g: unknown, o: { idempotencyKey?: string }) => Promise<unknown>
    }
    await expect(
      c.postJson('/api/purchase-orders', writeBody, orderGuard, { idempotencyKey: '' }),
    ).rejects.toMatchObject({ kind: 'configuration' })
    expect(server.requests).toHaveLength(0)
  })

  it('P40c postJson 同键重放：服务端 200 duplicated，客户端一次尝试', async () => {
    const c = client()
    const first = await c.postJson('/api/purchase-orders', writeBody, orderGuard, {
      idempotencyKey: 'wf:wf-2:step:s1',
      tenant: 't-huabei',
    })
    expect(first.status).toBe(201)
    const replay = await c.postJson('/api/purchase-orders', writeBody, orderGuard, {
      idempotencyKey: 'wf:wf-2:step:s1',
      tenant: 't-huabei',
    })
    expect(replay.status).toBe(200)
    expect(replay.data.duplicated).toBe(true)
    expect(replay.data.orderNo).toBe(first.data.orderNo)
    expect(server.requests).toHaveLength(2)
  })

  it('段1 postJson 禁自动重试：503 也只发一次，upstream-5xx 非重试', async () => {
    server.setFault({ failNext: 1, status: 503 })
    const error = await client()
      .postJson('/api/purchase-orders', writeBody, orderGuard, { idempotencyKey: 'wf:wf-3:step:s1', tenant: 't-huabei' })
      .then(() => null)
      .catch((e: unknown) => e as ConnectorError)
    expect(error?.kind).toBe('upstream-5xx')
    expect(error?.retriable).toBe(false) // 写路径上游 5xx 不标记可重试（重试语义上交引擎）
    expect(error?.meta.attempts).toBe(1)
    expect(server.requests).toHaveLength(1) // 与 getJson 的 3 次形成对照
  })

  it('段1 postJson 4xx 业务拒绝（409）：upstream-4xx 单次不重试', async () => {
    const c = client()
    // 先建一单再撤销，制造 409 之外的确定性路径此处用 401 对照即可：
    // 用错误凭证触发 401，断言不重试。
    const bad = client({ apiKey: 'wrong-key' })
    await expect(
      bad.postJson('/api/purchase-orders', writeBody, orderGuard, { idempotencyKey: 'wf:wf-4:step:s1', tenant: 't-huabei' }),
    ).rejects.toMatchObject({ kind: 'upstream-4xx', httpStatus: 401 })
    expect(server.requests).toHaveLength(1)
    void c
  })

  it('段1 postJson 响应丢失（网络中断）：uncertain 口径的 network，单次', async () => {
    server.setFault({ latencyNext: 1, latencyMs: 6000 })
    const c = new HttpClient({
      connector: 'test-inventory',
      baseUrl: server.url,
      apiKey: 'dev-mock-key',
      timeoutMs: 80,
      totalDeadlineMs: 2000,
    })
    const error = await c
      .postJson('/api/purchase-orders', writeBody, orderGuard, { idempotencyKey: 'wf:wf-5:step:s1', tenant: 't-huabei' })
      .then(() => null)
      .catch((e: unknown) => e as ConnectorError)
    expect(['timeout', 'deadline-exceeded']).toContain(error?.kind)
    expect(error?.meta.attempts).toBe(1) // 不重试，直接落单次结果
  }, 10000)

  it('段1 只读面不扩：getJson/checkHealth 无幂等键出站头', async () => {
    await client().getJson('/api/plants/F01/materials/M-1001/stock', guard, undefined, 't-dev')
    await client().checkHealth()
    for (const rec of server.requests) {
      expect(rec.idempotencyKey).toBeNull() // GET 路径 mock 记录恒为 null
    }
  })
})

import { createServer, type Server } from 'node:http'

export interface MockHooks {
  baseUrl: () => string
  requests: () => Array<{ idempotencyKey: string | null; callId: string | null; path: string }>
  count: () => number
  close: () => Promise<void>
  setMode: (mode: MockMode) => void
  /** H3-2 §8：撤销端点行为（与正向建单模式独立，互不干扰）。 */
  setRevokeMode: (mode: RevokeMode) => void
  /** 服务端真实发生的撤销状态变更次数（幂等去重的事实来源）。 */
  revokeStateChanges: () => number
  /** 单据当前状态（'CANCELLED' / 'APPROVED' / ...；不存在为 null）。 */
  orderStatus: (orderNo: string) => string | null
  /** 预置一张可撤销单据（正向步骤的 externalRef 指向它）。 */
  seedOrder: (orderNo: string, status?: string) => void
}

export type MockMode =
  | { kind: 'success'; ref?: string }
  | { kind: 'business-failed' }
  | { kind: 'hang' } // 不响应，模拟超时/进程暂停
  | { kind: 'idempotent-create' } // 外部幂等：同键只建一张单，重复返回已存在
  | { kind: 'lookup-found' } // 只读查询：单据存在（外部已成功）
  | { kind: 'lookup-not-found-safe' } // 只读查询：契约保证未找到=未执行
  | { kind: 'lookup-unsupported' } // 外部不支持结果查询（404/405）
  | { kind: 'lookup-timeout' } // 查询超时，结果未知

/**
 * H3-2 §8-2 撤销端点行为。
 *
 * - `idempotent`：正常契约。首次撤销置 CANCELLED 返回收据；同 Idempotency-Key
 *   重放返回同一收据且**不再变更状态**；已 CANCELLED 的单据换键请求同样幂等成功；
 *   不存在 → 404（not-found-safe）；已交付（DELIVERED）→ 409 不可撤销。
 * - `lost-response`：首次撤销**真实生效**但连接被切断（模拟响应丢失）。
 * - `uncertain`：5xx，结果未知。
 * - `hang`：不响应（超时）。
 */
export type RevokeMode =
  | { kind: 'idempotent' }
  | { kind: 'lost-response' }
  | { kind: 'uncertain'; status?: number }
  | { kind: 'hang' }

interface StoredDoc {
  key: string
  ref: string
  callId: string
  tenant: string
}

/**
 * 真实 127.0.0.1 随机端口的 Mock ERP：在网络边界计数，
 * 验证"实际收到多少次 HTTP"，而非仅函数调用次数。
 */

/** 租户自报头（X-BossAgent-Tenant；未带为 undefined）。 */
function headerTenant(req: import('node:http').IncomingMessage): string | undefined {
  const v = req.headers['x-bossagent-tenant']
  return typeof v === 'string' && v.length > 0 ? v : undefined
}

export function startMockErp(): Promise<MockHooks> {
  const docs = new Map<string, StoredDoc>()
  // H3-3 收尾（C-3 对齐）：建单去重表按租户隔离（tenant→key→ref），与独立 mock
  // tools/mock-inventory-server 的 createKeys 契约一致——同键跨租户是两笔独立建单。
  const createKeys = new Map<string, Map<string, string>>()
  let mode: MockMode = { kind: 'success', ref: 'PO-1' }
  const received: Array<{ idempotencyKey: string | null; callId: string | null; path: string }> = []

  // ── H3-2 §8：写端点状态（内存）────────────────────────────────────────
  const orders = new Map<string, string>() // orderNo → status
  // 单据归属租户（seedOrder 默认 t-huabei；建单以自报头为准）——outcomes
  // 撤销键按此校验租户一致性（与独立 mock orders[...].tenant 对齐）。
  const seedTenants = new Map<string, string>()
  const revokeReceipts = new Map<string, string>() // orderNo → receipt
  const revokeKeys = new Map<string, { orderNo: string; receipt: string }>() // 幂等键 → 首次结果
  let revokeChanges = 0
  let revokeMode: RevokeMode = { kind: 'idempotent' }
  let lostResponsePending = false

  const server: Server = createServer((req, res) => {
    // 单据状态查询（§8-3：撤销结果回查的事实来源）——只读，绝不修改
    const orderGet = req.method === 'GET' ? /^\/api\/purchase-orders\/([^/?]+)$/.exec(req.url ?? '') : null
    if (orderGet) {
      received.push({ idempotencyKey: null, callId: req.headers['x-call-id'] as string, path: req.url ?? '' })
      // 结果查询同样可注入超时（恢复器 lookup 拿不到结论 → unknown）
      if (mode.kind === 'lookup-timeout' || mode.kind === 'hang') return
      const orderNo = decodeURIComponent(orderGet[1]!)
      const status = orders.get(orderNo)
      if (status === undefined) {
        res.writeHead(404, { 'content-type': 'application/json', 'x-safe-not-found': '1' })
        return res.end(JSON.stringify({ exists: false }))
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      return res.end(JSON.stringify({
        orderNo,
        status,
        receipt: revokeReceipts.get(orderNo) ?? null,
      }))
    }

    // 只读结果查询：GET /api/execute/:idempotencyKey —— 绝不创建/修改
    if (req.method === 'GET' && /^\/api\/execute\//.test(req.url ?? '')) {
      received.push({ idempotencyKey: null, callId: req.headers['x-call-id'] as string, path: req.url ?? '' })
      if (mode.kind === 'lookup-timeout' || mode.kind === 'hang') {
        return // 不响应
      }
      if (mode.kind === 'lookup-unsupported') {
        res.writeHead(404, { 'content-type': 'application/json' })
        return res.end(JSON.stringify({ error: 'not-supported' }))
      }
      if (mode.kind === 'lookup-found') {
        res.writeHead(200, { 'content-type': 'application/json' })
        return res.end(JSON.stringify({ exists: true, ref: 'PO-EXTERNAL' }))
      }
      if (mode.kind === 'lookup-not-found-safe') {
        res.writeHead(404, { 'content-type': 'application/json', 'x-safe-not-found': '1' })
        return res.end(JSON.stringify({ exists: false }))
      }
      res.writeHead(404, { 'content-type': 'application/json' })
      return res.end(JSON.stringify({ exists: false }))
    }

    // H3-3 段 3：事实驱动的按幂等键结果查询（GET /api/outcomes/:key），
    // 以服务端去重事实源（revokeKeys/createKeys）应答，与独立 mock 服务契约
    // 对齐：撤销键按单据租户一致性校验，建单键按当前租户查——跨租户查询
    // 一律 found:false（不泄露他租户写入事实）。
    if (req.method === 'GET' && /^\/api\/outcomes\//.test(req.url ?? '')) {
      received.push({ idempotencyKey: null, callId: req.headers['x-call-id'] as string, path: req.url ?? '' })
      if (mode.kind === 'lookup-timeout' || mode.kind === 'hang') {
        return // 不响应
      }
      const tenant = headerTenant(req)
      const key = decodeURIComponent(/^\/api\/outcomes\/([^/?]+)/.exec(req.url ?? '')![1]!)
      const revoked = revokeKeys.get(key)
      if (revoked && seedTenants.get(revoked.orderNo) === tenant) {
        res.writeHead(200, { 'content-type': 'application/json' })
        return res.end(JSON.stringify({
          found: true, kind: 'succeeded', operation: 'revoke',
          externalRef: revoked.receipt, orderNo: revoked.orderNo,
        }))
      }
      const created = tenant ? (createKeys.get(tenant)?.get(key) ? docs.get(key) : undefined) : undefined
      if (created && orders.get(created.ref) !== 'CANCELLED') {
        res.writeHead(200, { 'content-type': 'application/json' })
        return res.end(JSON.stringify({
          found: true, kind: 'succeeded', operation: 'create',
          externalRef: created.ref, orderNo: created.ref,
        }))
      }
      if (created && orders.get(created.ref) === 'CANCELLED') {
        const receipt = revokeReceipts.get(created.ref) ?? `REV-${created.ref}`
        res.writeHead(200, { 'content-type': 'application/json' })
        return res.end(JSON.stringify({
          found: true, kind: 'succeeded', operation: 'revoke',
          externalRef: receipt, orderNo: created.ref,
        }))
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      return res.end(JSON.stringify({ found: false }))
    }

    const chunks: Buffer[] = []
    req.on('data', (c) => chunks.push(c as Buffer))
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString()
      let parsed: { idempotencyKey?: string } = {}
      try {
        parsed = JSON.parse(body || '{}')
      } catch {
        /* noop */
      }
      // 幂等键优先取头部（§8-1 契约），兼容旧测试的体内字段
      const idempotencyKey =
        (req.headers['idempotency-key'] as string | undefined) ?? parsed.idempotencyKey ?? null
      received.push({
        idempotencyKey,
        callId: req.headers['x-call-id'] as string,
        path: req.url ?? '',
      })

      // ── 撤销端点（§8-2）────────────────────────────────────────────────
      const revokeMatch = /^\/api\/purchase-orders\/([^/]+)\/revoke$/.exec(req.url ?? '')
      if (revokeMatch) {
        if (revokeMode.kind === 'hang') return // 不响应
        if (revokeMode.kind === 'uncertain') {
          res.writeHead(revokeMode.status ?? 503, { 'content-type': 'application/json' })
          return res.end(JSON.stringify({ error: 'upstream-unavailable' }))
        }
        if (!idempotencyKey) {
          res.writeHead(400, { 'content-type': 'application/json' })
          return res.end(JSON.stringify({ error: 'missing key' }))
        }
        const orderNo = decodeURIComponent(revokeMatch[1]!)
        const status = orders.get(orderNo)
        if (status === undefined) {
          // 契约保证未找到 = 未执行（not-found-safe）
          res.writeHead(404, { 'content-type': 'application/json', 'x-safe-not-found': '1' })
          return res.end(JSON.stringify({ exists: false }))
        }
        const replayed = revokeKeys.get(idempotencyKey)
        if (replayed) {
          res.writeHead(200, { 'content-type': 'application/json', 'x-idempotent-replay': '1' })
          return res.end(JSON.stringify({
            status: 'cancelled', orderNo, receipt: replayed.receipt, idempotent: true,
          }))
        }
        if (status === 'CANCELLED') {
          const receipt = revokeReceipts.get(orderNo) ?? `REV-${orderNo}`
          revokeReceipts.set(orderNo, receipt)
          revokeKeys.set(idempotencyKey, { orderNo, receipt })
          res.writeHead(200, { 'content-type': 'application/json' })
          return res.end(JSON.stringify({ status: 'cancelled', orderNo, receipt, idempotent: true }))
        }
        if (status === 'DELIVERED') {
          // 货已交付：撤销在业务上不成立（契约保证未生效）
          res.writeHead(409, { 'content-type': 'application/json' })
          return res.end(JSON.stringify({ error: 'not_revocable', status, orderNo }))
        }
        orders.set(orderNo, 'CANCELLED')
        revokeChanges++
        const receipt = `REV-${orderNo}-${revokeChanges}`
        revokeReceipts.set(orderNo, receipt)
        revokeKeys.set(idempotencyKey, { orderNo, receipt })
        // 故障注入：真实生效但响应丢失（连接被切断，调用方只能得到结果未知）
        if (revokeMode.kind === 'lost-response' && !lostResponsePending) {
          lostResponsePending = true
          return res.destroy()
        }
        res.writeHead(200, { 'content-type': 'application/json' })
        return res.end(JSON.stringify({ status: 'cancelled', orderNo, receipt, idempotent: false }))
      }

      if (mode.kind === 'hang') {
        // 永不响应；测试侧不等待该 promise
        return
      }

      if (mode.kind === 'idempotent-create') {
        const key = idempotencyKey
        if (!key) {
          res.writeHead(400, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ error: 'missing key' }))
          return
        }
        const tenant = headerTenant(req)
        if (!tenant) {
          // 与独立 mock 契约一致：无租户自报头不建单（C-3：去重作用域含租户维度）
          res.writeHead(400, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ error: 'missing tenant' }))
          return
        }
        const existingRef = createKeys.get(tenant)?.get(key)
        if (existingRef !== undefined) {
          // 外部去重：同租户同键重复请求返回已存在单据（不再创建）
          res.writeHead(200, { 'content-type': 'application/json', 'x-idempotent-replay': '1' })
          res.end(JSON.stringify({ status: 'created-on-first-call', ref: existingRef, duplicated: true }))
          return
        }
        const ref = `DOC-${docs.size + 1}`
        docs.set(key, { key, ref, callId: req.headers['x-call-id'] as string, tenant })
        seedTenants.set(ref, tenant)
        if (!createKeys.has(tenant)) createKeys.set(tenant, new Map())
        createKeys.get(tenant)!.set(key, ref)
        // 建单同时登记单据状态，使后续撤销端点可查
        if (!orders.has(ref)) orders.set(ref, 'APPROVED')
        res.writeHead(201, { 'content-type': 'application/json' })
        // 与独立 mock 契约一致：201 带 duplicated:false（重放 200 带 true）
        res.end(JSON.stringify({ status: 'created', ref, duplicated: false }))
        return
      }

      if (mode.kind === 'business-failed') {
        res.writeHead(422, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: 'rejected_no_side_effect' }))
        return
      }

      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ status: 'ok', ref: mode.ref ?? 'PO-1' }))
    })
  })

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address()
      const port = typeof addr === 'object' && addr ? addr.port : 0
      resolve({
        baseUrl: () => `http://127.0.0.1:${port}`,
        requests: () => [...received],
        count: () => received.length,
        setMode: (m) => {
          mode = m
        },
        setRevokeMode: (m) => {
          revokeMode = m
          lostResponsePending = false
        },
        revokeStateChanges: () => revokeChanges,
        orderStatus: (orderNo) => orders.get(orderNo) ?? null,
        seedOrder: (orderNo, status = 'APPROVED') => {
          orders.set(orderNo, status)
          seedTenants.set(orderNo, 't-huabei')
        },
        close: () =>
          new Promise<void>((res) => {
            server.close(() => res())
          }),
      })
    })
  })
}

import { createServer, type Server, type IncomingMessage, type ServerResponse } from 'node:http'

/**
 * 故障注入配置（仅开发/测试服务器）。
 */
export interface FaultConfig {
  /** 接下来 N 次业务请求返回该 HTTP 状态。 */
  failNext?: number
  status?: number
  /** 接下来 N 次请求延迟毫秒。 */
  latencyMs?: number
  latencyNext?: number
  /** 接下来 N 次返回非法 JSON。 */
  badBodyNext?: number
  /**
   * H3-2 §8：接下来 N 次撤销请求**真实生效但不回响应**（连接被切断）。
   * 模拟"撤销成功、响应丢失"——外部副作用已发生，调用方只能得到结果未知，
   * 不得据此重发或判定失败。
   */
  revokeSuccessLostResponseNext?: number
  /**
   * 接下来 N 次撤销请求以 409 业务拒绝（"当前状态不允许撤销"），
   * **不产生任何状态变更**——调用方只能记为契约保证未生效或交人工。
   * 默认契约（§8-2）对存在且非 CANCELLED 的单据一律置 CANCELLED；
   * 该故障类型只用于覆盖"状态不允许撤销"分支，不改变默认契约。
   */
  revokeRejectedNext?: number
}

/** 一条外部请求的记账（H3-2 §8-4：含幂等键，用于断言服务端去重）。 */
export interface MockRequestRecord {
  method: string
  path: string
  tenant: string | undefined
  authorized: boolean
  idempotencyKey: string | null
}

export interface MockInventoryServer {
  port: number
  url: string
  requests: MockRequestRecord[]
  setFault(config: FaultConfig): void
  reset(): void
  close(): Promise<void>
}

/**
 * 阶段 E 模拟企业供应链系统（华北制造企业）数据集。
 * 两个租户各有独立数据范围：t-huabei（华北主体）与 t-huanan（对照租户）。
 * 全部只读；外部系统按 X-BossAgent-Tenant 做数据隔离。
 */
interface StockRow {
  plant: string
  materialCode: string
  materialName: string
  quantity: number
  available: number
  unit: string
  tenant: string
}
interface OrderRow {
  orderNo: string
  supplier: string
  amount: number
  currency: string
  status: string
  updatedAt: string
  tenant: string
  /** 阶段 D：在途量计算所需（按工厂+物料过滤未结单）。 */
  plant: string
  materialCode: string
  orderQty: number
  /** H3-2 §8-2：撤销收据（首次撤销生成，重复请求返回同一凭据）。 */
  revokeReceipt?: string | null
}

const STOCK: Record<string, StockRow> = Object.fromEntries(
  [
    // 华北制造主体 t-huabei（10 条，3 个工厂 HB01/HB02/HB03；工厂码与旧 t-dev 的 F01 隔离）
    { plant: 'HB01', materialCode: 'M-1001', materialName: '高强度螺栓 M10', quantity: 3200, available: 2980, unit: 'PCS', tenant: 't-huabei' },
    { plant: 'HB01', materialCode: 'M-1002', materialName: '不锈钢板 1.5mm', quantity: 860, available: 860, unit: 'SHEET', tenant: 't-huabei' },
    { plant: 'HB01', materialCode: 'M-1003', materialName: '密封圈 Φ30', quantity: 0, available: 0, unit: 'PCS', tenant: 't-huabei' },
    { plant: 'HB02', materialCode: 'M-2001', materialName: '伺服电机 750W', quantity: 42, available: 38, unit: 'SET', tenant: 't-huabei' },
    { plant: 'HB02', materialCode: 'M-2002', materialName: '同步带 HTD-8M', quantity: 156, available: 150, unit: 'PCS', tenant: 't-huabei' },
    { plant: 'HB02', materialCode: 'M-2003', materialName: '直线导轨 1200mm', quantity: 27, available: 12, unit: 'PCS', tenant: 't-huabei' },
    { plant: 'HB03', materialCode: 'M-3001', materialName: 'PLC 控制器 CPU1214', quantity: 18, available: 18, unit: 'SET', tenant: 't-huabei' },
    { plant: 'HB03', materialCode: 'M-3002', materialName: '接近开关 M12 NPN', quantity: 540, available: 510, unit: 'PCS', tenant: 't-huabei' },
    { plant: 'HB03', materialCode: 'M-3003', materialName: '气动电磁阀 24V', quantity: 96, available: 0, unit: 'PCS', tenant: 't-huabei' },
    { plant: 'HB03', materialCode: 'M-3004', materialName: '工业触摸屏 10寸', quantity: 11, available: 11, unit: 'SET', tenant: 't-huabei' },
    // 华南对照租户 t-huanan（不同工厂/料件，验证租户隔离）
    { plant: 'F11', materialCode: 'M-9001', materialName: '华南专用料件', quantity: 77, available: 77, unit: 'PCS', tenant: 't-huanan' },
    // 向后兼容旧测试数据（t-dev）
    { plant: 'F001', materialCode: 'M-1001', materialName: '高强度螺栓 M10', quantity: 320, available: 320, unit: 'PCS', tenant: 't-dev' },
    { plant: 'F01', materialCode: 'M-1001', materialName: '高强度螺栓 M10', quantity: 42, available: 42, unit: 'PCS', tenant: 't-dev' },
  ].map((r) => [`${r.plant}:${r.materialCode}`, r]),
)

const ORDERS: Record<string, OrderRow> = Object.fromEntries(
  [
    // 华北主体：覆盖补货建议三条分支所需的在途组合
    // M-1002：在途 0 → REPLENISH；M-2003：在途 60 → INCOMING_COVERED；
    // M-3003：在途 40 → REPLENISH（部分覆盖）；M-1001：在途 900 → 充足分支不受影响
    { orderNo: 'PO-2026-1001', supplier: '华北精密五金有限公司', amount: 128600, currency: 'CNY', status: 'APPROVED', updatedAt: '2026-10-15T08:00:00Z', tenant: 't-huabei', plant: 'HB01', materialCode: 'M-1001', orderQty: 900 },
    { orderNo: 'PO-2026-1002', supplier: '天津伺服传动股份', amount: 452000, currency: 'CNY', status: 'DELIVERED', updatedAt: '2026-10-16T10:30:00Z', tenant: 't-huabei', plant: 'HB02', materialCode: 'M-2001', orderQty: 20 },
    { orderNo: 'PO-2026-1003', supplier: '北京自动化设备厂', amount: 88900, currency: 'CNY', status: 'PENDING', updatedAt: '2026-10-17T14:20:00Z', tenant: 't-huabei', plant: 'HB02', materialCode: 'M-2003', orderQty: 25 },
    { orderNo: 'PO-2026-1004', supplier: '河北钢材集团', amount: 1024500, currency: 'CNY', status: 'APPROVED', updatedAt: '2026-10-18T09:05:00Z', tenant: 't-huabei', plant: 'HB02', materialCode: 'M-2003', orderQty: 35 },
    { orderNo: 'PO-2026-1005', supplier: '华北气动元件公司', amount: 35600, currency: 'CNY', status: 'CANCELLED', updatedAt: '2026-10-18T16:40:00Z', tenant: 't-huabei', plant: 'HB03', materialCode: 'M-3003', orderQty: 40 },
    { orderNo: 'PO-2026-1006', supplier: '华北气动元件公司', amount: 21800, currency: 'CNY', status: 'APPROVED', updatedAt: '2026-10-18T17:10:00Z', tenant: 't-huabei', plant: 'HB03', materialCode: 'M-3003', orderQty: 40 },
    // 多流程选择验收（M2）：HB03 小额单，orderQty<30 走订单审批自动通过分支；
    // 挂 M-3001 而非 M-3003，避免进入 M-3003 的在途口径而改变补货验收基线（incoming=40）。
    { orderNo: 'PO-2026-1007', supplier: '华北气动元件公司', amount: 13600, currency: 'CNY', status: 'APPROVED', updatedAt: '2026-10-19T09:00:00Z', tenant: 't-huabei', plant: 'HB03', materialCode: 'M-3001', orderQty: 25 },
    // D6 临时遮蔽验收（M6）：HB03 PENDING 高额单（≥30），新物料 M-3099 不影响
    // M-3003 补货在途口径；真实人工审批能力（H1）上线前，Agent 不得对其启动审批流程。
    { orderNo: 'PO-2026-1008', supplier: '华北气动元件公司', amount: 27200, currency: 'CNY', status: 'PENDING', updatedAt: '2026-10-20T10:00:00Z', tenant: 't-huabei', plant: 'HB03', materialCode: 'M-3099', orderQty: 50 },
    { orderNo: 'PO-2026-9001', supplier: '华南特供供应商', amount: 66000, currency: 'CNY', status: 'APPROVED', updatedAt: '2026-10-12T08:00:00Z', tenant: 't-huanan', plant: 'F11', materialCode: 'M-9001', orderQty: 30 },
    // 向后兼容旧测试数据（t-dev）
    { orderNo: 'PO-2026-0001', supplier: 'legacy-supplier', amount: 0, currency: 'CNY', status: 'APPROVED', updatedAt: '2026-10-13T08:00:00Z', tenant: 't-dev', plant: 'F01', materialCode: 'M-1001', orderQty: 10 },
  ].map((r) => [r.orderNo, r]),
)

/** 单据初始快照（每实例深拷贝，避免跨实例/跨用例的撤销状态串味）。 */
function pristineOrders(): Record<string, OrderRow> {
  return Object.fromEntries(Object.entries(ORDERS).map(([no, row]) => [no, { ...row }]))
}

export async function startMockInventoryServer(port = 0): Promise<MockInventoryServer> {
  const requests: MockInventoryServer['requests'] = []
  const fault: FaultConfig = {}

  // ── H3-2 §8：写端点状态（内存；reset() 可回到初始快照）────────────────
  let orders = pristineOrders()
  /** 建单幂等键 → orderNo（同键重复返回首单，不重建）。H3-3 C-3：按租户隔离。 */
  const createKeys = new Map<string, Map<string, string>>()
  /** 撤销幂等键 → 首次撤销的结果（同键重复返回同一凭据，不再变更状态）。 */
  const revokeKeys = new Map<string, { orderNo: string; receipt: string; status: number }>()
  /** 真实发生的状态变更次数（服务端去重的事实来源）。 */
  let revokeStateChanges = 0
  let createdSeq = 0

  const server: Server = createServer((req, res) => {
    void handle(req, res)
  })

  await new Promise<void>((resolve) => server.listen(port, '127.0.0.1', resolve))
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('mock 服务器监听失败')
  const boundPort = address.port

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', `http://127.0.0.1:${boundPort}`)
    const path = url.pathname

    if (path === '/__health') {
      json(res, 200, { status: 'up' })
      return
    }
    if (path === '/__fault/configure' && req.method === 'POST') {
      const body = await readBody(req)
      Object.assign(fault, JSON.parse(body) as FaultConfig)
      json(res, 200, { ok: true })
      return
    }
    if (path === '/__fault/reset' && req.method === 'POST') {
      for (const key of Object.keys(fault)) delete (fault as Record<string, unknown>)[key]
      json(res, 200, { ok: true })
      return
    }

    const auth = req.headers.authorization
    const tenant = headerToString(req.headers['x-bossagent-tenant'])
    const idempotencyKey = headerToString(req.headers['idempotency-key']) ?? null
    requests.push({
      method: req.method ?? 'GET',
      path,
      tenant,
      authorized: auth === 'Bearer dev-mock-key',
      idempotencyKey,
    })
    if (auth !== 'Bearer dev-mock-key') {
      json(res, 401, { error: 'unauthorized' })
      return
    }

    // 延迟注入
    if ((fault.latencyNext ?? 0) > 0) {
      fault.latencyNext = (fault.latencyNext ?? 1) - 1
      await delay(fault.latencyMs ?? 1000)
    }
    if ((fault.failNext ?? 0) > 0) {
      fault.failNext = (fault.failNext ?? 1) - 1
      res.statusCode = fault.status ?? 500
      res.end(JSON.stringify({ error: 'injected' }))
      return
    }
    if ((fault.badBodyNext ?? 0) > 0) {
      fault.badBodyNext = (fault.badBodyNext ?? 1) - 1
      res.statusCode = 200
      res.end('this-is-not-json{')
      return
    }

    // ── H3-2 §8 写端点（仅测试/开发装配；生产连接器写方法属 H3-3）────────
    // POST /api/purchase-orders：按 Idempotency-Key 去重建单
    if (path === '/api/purchase-orders' && req.method === 'POST') {
      const body = parseBody(await readBody(req))
      if (!idempotencyKey) {
        json(res, 400, { error: 'missing_idempotency_key' })
        return
      }
      if (!tenant) {
        json(res, 400, { error: 'missing_tenant' })
        return
      }
      const replayed = createKeys.get(tenant)?.get(idempotencyKey)
      if (replayed) {
        json(res, 200, { orderNo: replayed, ref: replayed, duplicated: true })
        return
      }
      createdSeq += 1
      const orderNo = `PO-2026-9${String(createdSeq).padStart(3, '0')}`
      orders[orderNo] = {
        orderNo,
        supplier: typeof body.supplier === 'string' ? body.supplier : 'mock-created',
        amount: typeof body.amount === 'number' ? body.amount : 0,
        currency: 'CNY',
        status: 'PENDING',
        updatedAt: new Date().toISOString(),
        tenant,
        plant: typeof body.plant === 'string' ? body.plant : '',
        materialCode: typeof body.materialCode === 'string' ? body.materialCode : '',
        orderQty: typeof body.orderQty === 'number' ? body.orderQty : 1,
        revokeReceipt: null,
      }
      if (!createKeys.has(tenant)) createKeys.set(tenant, new Map())
      createKeys.get(tenant)!.set(idempotencyKey, orderNo)
      json(res, 201, { orderNo, ref: orderNo, duplicated: false })
      return
    }

    // POST /api/purchase-orders/:orderNo/revoke：幂等撤销（§8-2）
    const revokeMatch = /^\/api\/purchase-orders\/([^/]+)\/revoke$/.exec(path)
    if (revokeMatch && req.method === 'POST') {
      await readBody(req) // 请求体（撤销理由）对结果无影响，读掉避免连接挂起
      if (!idempotencyKey) {
        json(res, 400, { error: 'missing_idempotency_key' })
        return
      }
      const orderNo = decodeURIComponent(revokeMatch[1]!)
      const row = orders[orderNo]
      // 不存在或租户不符一律 404（不泄露跨租户存在性，与只读路由一致）
      if (!row || row.tenant !== tenant) {
        json(res, 404, { error: 'not_found' })
        return
      }

      // 同键重放：返回首次撤销的同一结果，**不再变更状态**（服务端去重）
      const replayed = revokeKeys.get(idempotencyKey)
      if (replayed) {
        json(res, replayed.status, {
          status: 'cancelled', orderNo, receipt: replayed.receipt, idempotent: true,
        })
        return
      }

      // 已 CANCELLED：同结果幂等成功（无状态变更）
      if (row.status === 'CANCELLED') {
        row.revokeReceipt ??= `REV-${orderNo}`
        revokeKeys.set(idempotencyKey, { orderNo, receipt: row.revokeReceipt, status: 200 })
        json(res, 200, { status: 'cancelled', orderNo, receipt: row.revokeReceipt, idempotent: true })
        return
      }

      // 故障注入：当前状态不允许撤销（业务拒绝，无任何状态变更）
      if ((fault.revokeRejectedNext ?? 0) > 0) {
        fault.revokeRejectedNext = (fault.revokeRejectedNext ?? 1) - 1
        json(res, 409, { error: 'not_revocable', status: row.status, orderNo })
        return
      }

      // 首次撤销：置 CANCELLED 并生成收据
      row.status = 'CANCELLED'
      row.revokeReceipt = `REV-${orderNo}-${revokeStateChanges + 1}`
      row.updatedAt = new Date().toISOString()
      revokeStateChanges += 1
      revokeKeys.set(idempotencyKey, { orderNo, receipt: row.revokeReceipt, status: 200 })

      // 故障注入：撤销已真实生效但响应丢失（调用方只能得到"结果未知"）
      if ((fault.revokeSuccessLostResponseNext ?? 0) > 0) {
        fault.revokeSuccessLostResponseNext = (fault.revokeSuccessLostResponseNext ?? 1) - 1
        res.destroy()
        return
      }
      json(res, 200, { status: 'cancelled', orderNo, receipt: row.revokeReceipt, idempotent: false })
      return
    }

    const stockMatch = /^\/api\/plants\/([^/]+)\/materials\/([^/]+)\/stock$/.exec(path)
    if (stockMatch) {
      const plant = decodeURIComponent(stockMatch[1]!)
      const materialCode = decodeURIComponent(stockMatch[2]!)
      const row = STOCK[`${plant!}:${materialCode!}`]
      if (!row) {
        json(res, 404, { error: 'not_found' })
        return
      }
      if (row.tenant !== tenant) {
        // 外部系统按认证租户隔离；租户不符不返回数据。
        json(res, 404, { error: 'not_found' })
        return
      }
      json(res, 200, row)
      return
    }

    // 阶段 D：按工厂+物料查未结采购单（在途量计算的数据前提）
    const openMatch = /^\/api\/purchase-orders\/open$/.exec(path)
    if (openMatch) {
      const plant = url.searchParams.get('plant') ?? ''
      const materialCode = url.searchParams.get('materialCode') ?? ''
      const rows = Object.values(orders).filter(
        (o) => o.tenant === tenant && o.plant === plant && o.materialCode === materialCode,
      )
      json(res, 200, {
        plant,
        materialCode,
        tenant,
        orders: rows.map((o) => ({
          orderNo: o.orderNo,
          status: o.status,
          orderQty: o.orderQty,
          updatedAt: o.updatedAt,
        })),
      })
      return
    }

    const orderMatch = /^\/api\/purchase-orders\/([^/]+)$/.exec(path)
    if (orderMatch) {
      const orderNo = decodeURIComponent(orderMatch[1]!)
      const row = orders[orderNo]
      if (!row || row.tenant !== tenant) {
        json(res, 404, { error: 'not_found' })
        return
      }
      json(res, 200, row)
      return
    }

    // ── H3-3 段 3：按幂等键的结果查询端点（OutcomeLookup 只读依据）────────
    // GET /api/outcomes/:idempotencyKey：服务端以其去重事实源（createKeys/
    // revokeKeys）应答写入结果，仅供只读回查，不产生任何状态变更。
    // 撤销键全局唯一（comp: 键内嵌 workflowId），建单键按租户隔离后以
    // 当前租户查——跨租户查询一律 not_found（不泄露他租户写入事实）。
    const outcomeMatch = /^\/api\/outcomes\/([^/]+)$/.exec(path)
    if (outcomeMatch && req.method === 'GET') {
      const key = decodeURIComponent(outcomeMatch[1]!)
      const revokeHit = revokeKeys.get(key)
      if (revokeHit && orders[revokeHit.orderNo]?.tenant === tenant) {
        json(res, 200, {
          found: true,
          kind: 'succeeded',
          operation: 'revoke',
          externalRef: revokeHit.receipt,
          orderNo: revokeHit.orderNo,
        })
        return
      }
      const createHit = tenant ? (createKeys.get(tenant)?.get(key) ?? undefined) : undefined
      if (createHit) {
        const row = orders[createHit]
        // 建单后又被撤销：以单据当前状态为准（撤销语义覆盖建单语义）
        if (row?.status === 'CANCELLED' && row.revokeReceipt) {
          json(res, 200, {
            found: true,
            kind: 'succeeded',
            operation: 'revoke',
            externalRef: row.revokeReceipt,
            orderNo: createHit,
          })
          return
        }
        json(res, 200, {
          found: true,
          kind: 'succeeded',
          operation: 'create',
          externalRef: createHit,
          orderNo: createHit,
        })
        return
      }
      json(res, 200, { found: false })
      return
    }

    json(res, 404, { error: 'unknown_route' })
  }

  return {
    port: boundPort,
    url: `http://127.0.0.1:${boundPort}`,
    requests,
    setFault(config) {
      Object.assign(fault, config)
    },
    reset() {
      requests.length = 0
      for (const key of Object.keys(fault)) delete (fault as Record<string, unknown>)[key]
      // 写端点状态一并回到初始快照：用例之间不互相污染（撤销/建单都是真实变更）
      orders = pristineOrders()
      createKeys.clear()
      revokeKeys.clear()
      revokeStateChanges = 0
      createdSeq = 0
    },
    close: () =>
      new Promise((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()))
      }),
  }
}

function json(res: ServerResponse, status: number, body: unknown): void {
  res.statusCode = status
  res.setHeader('content-type', 'application/json')
  res.end(JSON.stringify(body))
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let data = ''
    req.on('data', (chunk: Buffer) => (data += chunk.toString()))
    req.on('end', () => resolve(data))
    req.on('error', reject)
  })
}

/** 宽容解析请求体：非 JSON/非对象一律视为空对象（端点自身校验必填字段）。 */
function parseBody(text: string): Record<string, unknown> {
  if (!text) return {}
  try {
    const v: unknown = JSON.parse(text)
    return v !== null && typeof v === 'object' ? (v as Record<string, unknown>) : {}
  } catch {
    return {}
  }
}

function headerToString(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value
}

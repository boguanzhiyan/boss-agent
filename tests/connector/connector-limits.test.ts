/**
 * R12 / R15 / R16 验收：连接级超时、行数上限与错误分类必须真正生效。
 *
 * 覆盖点（主用户 2026-11-24 第一批验收清单）：
 * - 100ms 超时是否真的在合理时间内中断（服务端取消，而非调用方提前返回）；
 * - connectTimeoutMs 是否约束实际连接建立过程；
 * - 连接级 maxRows 是否约束实际返回量；
 * - PG 57P01 是否归类为可恢复断连（retriable）；
 * - PG 42501 是否保留「权限不足」语义（R14 的基础）。
 *
 * 边界：PG 集成用例复用既有受控实例（127.0.0.1:55435，docker boss-agent-erp-long），
 * 需显式启用；连接超时用例自带静默 TCP 服务端，不依赖任何外部实例。
 */
import { createServer } from 'node:net'
import type { AddressInfo, Socket } from 'node:net'
import { afterAll, describe, expect, it } from 'vitest'
import type { ControlledQueryPlan } from '@boss-agent/connector-core'
import {
  classifyPostgresError,
  createPostgresAdapter,
  effectiveMaxRows as pgEffectiveMaxRows,
  effectiveQueryTimeout as pgEffectiveQueryTimeout,
} from '@boss-agent/connector-postgres'
import {
  createMysqlAdapter,
  effectiveMaxRows as mysqlEffectiveMaxRows,
  effectiveQueryTimeout as mysqlEffectiveQueryTimeout,
} from '@boss-agent/connector-mysql'

const PG_HOST = '127.0.0.1'
const PG_PORT = Number(process.env.BOSS_AGENT_TEST_PG_PORT ?? 55435)
const PG_CREDENTIAL = process.env.BOSS_AGENT_TEST_PG_PASSWORD ?? 'postgres'
const PG_CONFIG = { host: PG_HOST, port: PG_PORT, database: 'boss_agent_erp', user: 'postgres', schema: 'erp' }

const caller = { tenant: 't1', subject: 'owner-1' }

function plan(statement: string, maxRows = 100, timeoutMs = 10_000): ControlledQueryPlan {
  return { statement, params: [], maxRows, timeoutMs, ontologyVersion: 1 }
}

const pgAdapter = createPostgresAdapter({ allowedHosts: [PG_HOST], allowPrivateHosts: true })
afterAll(async () => {
  await pgAdapter.closePool()
})

describe('R12：生效超时/行数上限（纯函数口径）', () => {
  it('超时取 min(plan.timeoutMs, connection.queryTimeoutMs)', () => {
    expect(pgEffectiveQueryTimeout(100, 10_000)).toBe(100)
    expect(pgEffectiveQueryTimeout(10_000, 150)).toBe(150)
    expect(mysqlEffectiveQueryTimeout(100, 10_000)).toBe(100)
    expect(mysqlEffectiveQueryTimeout(10_000, 150)).toBe(150)
  })

  it('计划缺省/非法超时回落到连接级上限', () => {
    expect(pgEffectiveQueryTimeout(undefined, 800)).toBe(800)
    expect(pgEffectiveQueryTimeout(0, 800)).toBe(800)
    expect(mysqlEffectiveQueryTimeout(Number.NaN, 800)).toBe(800)
  })

  it('行数上限取 min(plan.maxRows, connection.maxRows, 10000)', () => {
    expect(pgEffectiveMaxRows(100, 2)).toBe(2)
    expect(pgEffectiveMaxRows(2, 1000)).toBe(2)
    expect(pgEffectiveMaxRows(50_000, 50_000)).toBe(10_000)
    expect(mysqlEffectiveMaxRows(100, 2)).toBe(2)
    expect(mysqlEffectiveMaxRows(2, 1000)).toBe(2)
  })

  it('非法计划行数直接失败（不静默回落）', () => {
    expect(() => pgEffectiveMaxRows(0, 100)).toThrow(/postgres-max-rows-invalid/u)
    expect(() => mysqlEffectiveMaxRows(-1, 100)).toThrow(/mysql-max-rows-invalid/u)
  })
})

describe('R15 / R14：PostgreSQL 错误分类', () => {
  it('57P01（admin_shutdown）归为 network 且可重试', () => {
    const classified = classifyPostgresError(Object.assign(new Error('terminating connection due to administrator command'), { code: '57P01' }))
    expect(classified.kind).toBe('network')
    expect(classified.retriable).toBe(true)
    expect(classified.code).toBe('postgres-network:57P01')
  })

  it('57P02 / 57P03 仍是 upstream-5xx（不因 R15 顺带放宽）', () => {
    for (const code of ['57P02', '57P03']) {
      const classified = classifyPostgresError(Object.assign(new Error('server shutting down'), { code }))
      expect(classified.kind).toBe('upstream-5xx')
      expect(classified.retriable).toBe(false)
    }
  })

  it('42501 保留权限不足语义（独立错误码，不并入泛化客户端错误）', () => {
    const classified = classifyPostgresError(Object.assign(new Error('permission denied for table orders'), { code: '42501' }))
    expect(classified.code).toBe('postgres-permission-denied:42501')
    expect(classified.kind).toBe('upstream-4xx')
    expect(classified.retriable).toBe(false)
  })
})

describe('R12：connectTimeoutMs 约束实际连接建立（静默 TCP 服务端，不依赖外部实例）', () => {
  it('服务端只收连接不回包时，300ms 连接超时生效（远小于默认 5s）', async () => {
    let accepted: Socket | null = null
    const server = createServer((socket) => {
      // 接受 TCP 连接但永远不回 PostgreSQL 启动握手响应
      accepted = socket
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
    const port = (server.address() as AddressInfo).port
    const adapter = createPostgresAdapter({ allowedHosts: ['127.0.0.1'], allowPrivateHosts: true })
    try {
      const started = Date.now()
      const health = await adapter.testConnection(
        { host: '127.0.0.1', port, database: 'x', user: 'ro', connectTimeoutMs: 300 },
        'pw',
      )
      const elapsed = Date.now() - started
      expect(health.status).toBe('down')
      expect(health.reason).toBe('timeout')
      // 300ms 配置（而不是 adapter 缺省 5000ms）确实决定了建立连接的等待上限
      expect(elapsed).toBeLessThan(3_000)
    } finally {
      await adapter.closePool()
      // 被客户端 destroy 的半开连接仍挂在服务端；不关掉它 server.close() 永回调
      //（net.Server 没有 http 那套 closeAllConnections）。
      accepted?.destroy()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })
})

describe.runIf(process.env.BOSS_AGENT_TEST_POSTGRES === '1')('R12：真实数据面（127.0.0.1:55435）超时与行数上限', () => {
  /** 不可用 pg_sleep（FORBIDDEN_TOKEN）时用大笛卡尔积构造慢查询；statement_timeout 会取消它。 */
  const slowStatement =
    'SELECT COUNT(*) AS "n" FROM generate_series(1, 100000) AS "a", generate_series(1, 100000) AS "b"'

  it('计划 100ms 超时：查询在合理时间内被服务端中断（57014 → timeout）', async () => {
    await pgAdapter.testConnection(PG_CONFIG, PG_CREDENTIAL)
    const started = Date.now()
    try {
      await pgAdapter.executeQuery(plan(slowStatement, 1, 100), caller)
      expect.unreachable('应当被 statement_timeout 取消')
    } catch (error) {
      const classified = classifyPostgresError(error)
      expect(classified.kind).toBe('timeout')
      expect(classified.code).toBe('postgres-query-timeout')
    }
    expect(Date.now() - started).toBeLessThan(2_000)
    // 中断后连接可继续使用（不是留下一个后台仍在跑的查询）
    const quick = Date.now()
    const result = await pgAdapter.executeQuery(plan('SELECT 1 AS "v"', 10, 2_000), caller)
    expect(result.rows[0]).toMatchObject({ v: 1 })
    expect(Date.now() - quick).toBeLessThan(1_000)
  })

  it('连接级 queryTimeoutMs 是上限：计划 10s 也被压到 150ms', async () => {
    const strict = createPostgresAdapter({
      allowedHosts: [PG_HOST],
      allowPrivateHosts: true,
      queryTimeoutMs: 150,
    })
    try {
      await strict.testConnection(PG_CONFIG, PG_CREDENTIAL)
      const started = Date.now()
      await expect(strict.executeQuery(plan(slowStatement, 1, 10_000), caller)).rejects.toThrow()
      expect(Date.now() - started).toBeLessThan(2_000)
    } finally {
      await strict.closePool()
    }
  })

  it('连接级 maxRows 是上限：计划 100 行、连接 2 行 → 实际返回 2 行并标记截断', async () => {
    const narrow = createPostgresAdapter({ allowedHosts: [PG_HOST], allowPrivateHosts: true, maxRows: 2 })
    try {
      await narrow.testConnection(PG_CONFIG, PG_CREDENTIAL)
      const result = await narrow.executeQuery(
        plan('SELECT "n" FROM generate_series(1, 50) AS "t"("n")', 100, 5_000),
        caller,
      )
      expect(result.rows).toHaveLength(2)
      expect(result.truncated).toBe(true)
    } finally {
      await narrow.closePool()
    }
  })
})

const MYSQL_PASSWORD = process.env['BOSS_AGENT_W3_MYSQL_PASSWORD']
const mysqlAdapter = createMysqlAdapter({ serverPublicKey: process.env.BOSS_AGENT_TEST_MYSQL_PUBLIC_KEY, allowedHosts: ['127.0.0.1'], allowPrivateHosts: true })
const MYSQL_CONFIG = { host: '127.0.0.1', port: Number(process.env.BOSS_AGENT_W3_MYSQL_PORT ?? 33066), database: 'retail', user: 'root' }
afterAll(async () => {
  await mysqlAdapter.closePool()
})

describe.runIf(!!MYSQL_PASSWORD)('R12：MySQL 真实数据面（retail）超时与行数上限', () => {
  it('计划 150ms 超时：SLEEP 被中断且连接被销毁（不归还池）', async () => {
    if (!MYSQL_PASSWORD) return
    await mysqlAdapter.testConnection(MYSQL_CONFIG, MYSQL_PASSWORD)
    const started = Date.now()
    await expect(mysqlAdapter.executeQuery(plan('SELECT SLEEP(3) AS "s"', 1, 150), caller))
      .rejects.toThrow(/mysql-query-timeout/u)
    expect(Date.now() - started).toBeLessThan(2_000)
    // 超时后仍能继续查询（新连接）
    const result = await mysqlAdapter.executeQuery(plan('SELECT 1 AS "v"', 10, 2_000), caller)
    expect(result.rows[0]).toMatchObject({ v: 1 })
  })

  it('连接级 maxRows 是上限：计划 100 行、连接 1 行 → 实际返回 1 行', async () => {
    if (!MYSQL_PASSWORD) return
    const narrow = createMysqlAdapter({ serverPublicKey: process.env.BOSS_AGENT_TEST_MYSQL_PUBLIC_KEY, allowedHosts: ['127.0.0.1'], allowPrivateHosts: true, maxRows: 1 })
    try {
      await narrow.testConnection(MYSQL_CONFIG, MYSQL_PASSWORD)
      const result = await narrow.executeQuery(
        plan('SELECT 1 AS "v" UNION ALL SELECT 2 UNION ALL SELECT 3', 100, 5_000),
        caller,
      )
      expect(result.rows).toHaveLength(1)
      expect(result.truncated).toBe(true)
    } finally {
      await narrow.closePool()
    }
  })
})
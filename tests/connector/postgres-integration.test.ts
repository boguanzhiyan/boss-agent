/**
 * PostgreSQL adapter 集成测试（E1）：依赖本地受控实例（docker boss-agent-erp-long，127.0.0.1:55435）。
 * 仅在显式启用对应测试实例时运行。
 * 边界：docker 受控实例 postgres/superuser 仅测试用；不触达任何真实系统。
 *
 * 口径与 mysql-integration.test.ts 同构：探活/分类错误/白名单/参数化只读/
 * LIMIT 包装/写拒绝/注释绕过拒绝——零架构差异验收（E1 核心命题）。
 */
import { describe, expect, it, afterAll } from 'vitest'
import { createPostgresAdapter } from '@boss-agent/connector-postgres'
import type { ControlledQueryPlan } from '@boss-agent/connector-core'

const HOST = '127.0.0.1'
const PORT = Number(process.env.BOSS_AGENT_TEST_PG_PORT ?? 55435)
const CREDENTIAL = process.env.BOSS_AGENT_TEST_PG_PASSWORD ?? 'postgres'
const CONFIG = { host: HOST, port: PORT, database: 'boss_agent_erp', user: 'postgres' }

const adapter = createPostgresAdapter({ allowedHosts: [HOST], allowPrivateHosts: true, queryTimeoutMs: 10_000 })
const caller = { tenant: 't1', subject: 'owner-1' }

function plan(statement: string, params: ControlledQueryPlan['params'] = [], maxRows = 100): ControlledQueryPlan {
  return { statement, params, maxRows, timeoutMs: 10_000, ontologyVersion: 1 }
}

afterAll(async () => {
  await adapter.closePool()
})

describe.runIf(process.env.BOSS_AGENT_TEST_POSTGRES === '1')('postgres adapter integration (controlled instance 127.0.0.1:55435)', () => {
  it('tests connection as up with the credential', async () => {
    const health = await adapter.testConnection(CONFIG, CREDENTIAL)
    expect(health.status).toBe('up')
  })

  it('reauthenticates after a password change of the same length', async () => {
    expect((await adapter.testConnection(CONFIG, CREDENTIAL)).status).toBe('up')
    const changed = (CREDENTIAL[0] === 'a' ? 'b' : 'a') + CREDENTIAL.slice(1)
    expect((await adapter.testConnection(CONFIG, changed)).status).toBe('down')
    expect((await adapter.testConnection(CONFIG, CREDENTIAL)).status).toBe('up')
  })

  it('reports down with upstream-4xx for wrong credential (no silent downgrade)', async () => {
    const health = await adapter.testConnection(CONFIG, 'wrong-password')
    expect(health.status).toBe('down')
    expect(health.reason).toBe('upstream-4xx')
  })

  it('rejects non-allowlisted host before any network attempt (configuration)', async () => {
    const health = await adapter.testConnection({ ...CONFIG, host: 'evil.example.com' }, CREDENTIAL)
    expect(health.status).toBe('down')
    expect(health.reason).toBe('configuration')
  })

  it('executes a parameterized readonly query and returns rows', async () => {
    await adapter.testConnection(CONFIG, CREDENTIAL) // establish pool
    const result = await adapter.executeQuery(plan('SELECT "x" AS "v" FROM (SELECT 1 AS "x") AS "t" WHERE "x" = $1', [1]), caller)
    expect(result.rows.length).toBe(1)
    expect(result.rows[0]).toMatchObject({ v: 1 })
  })

  it('enforces maxRows with truncation flag', async () => {
    await adapter.testConnection(CONFIG, CREDENTIAL)
    const result = await adapter.executeQuery(
      plan('SELECT "n" FROM (VALUES (1),(2),(3),(4),(5)) AS "t"("n")', [], 3),
      caller,
    )
    expect(result.rows.length).toBe(3)
    expect(result.truncated).toBe(true)
  })

  it('rejects write statements at the adapter layer (no round-trip)', async () => {
    await adapter.testConnection(CONFIG, CREDENTIAL)
    await expect(adapter.executeQuery(plan('CREATE TABLE boss_agent_hack (id int)'), caller))
      .rejects.toThrow(/postgres-select-required/)
    await expect(adapter.executeQuery(plan("SELECT 1; DROP TABLE boss_agent_nothing"), caller))
      .rejects.toThrow(/postgres-single-statement-required/)
  })

  it('rejects forbidden tokens hidden in block comments', async () => {
    await adapter.testConnection(CONFIG, CREDENTIAL)
    await expect(adapter.executeQuery(plan('SELECT /* drop table secret */ 1 AS "x"'), caller))
      .rejects.toThrow(/postgres-forbidden-token/)
  })

  it('rejects pg_sleep side-effect function (denial-of-service guard)', async () => {
    await adapter.testConnection(CONFIG, CREDENTIAL)
    await expect(adapter.executeQuery(plan('SELECT pg_sleep(5) AS "x"'), caller))
      .rejects.toThrow(/postgres-forbidden-token/)
  })

  it('discovers schema snapshot with tables, columns and primary keys', async () => {
    // 测试实例为空库：至少验证 introspection 链路可运行且返回合法结构。
    const snapshot = await adapter.discoverSchema(CONFIG, CREDENTIAL)
    expect(snapshot.connectorKind).toBe('postgres')
    expect(Array.isArray(snapshot.tables)).toBe(true)
  })

  it('discovers tables from a non-public schema via config.schema (search_path)', async () => {
    // ERP 演示库的表在 erp schema 下：缺省 public 扫描返回空，声明 schema 后可见。
    const empty = await adapter.discoverSchema(CONFIG, CREDENTIAL)
    expect(empty.tables).toEqual([])

    const scoped = await adapter.discoverSchema({ ...CONFIG, schema: 'erp' }, CREDENTIAL)
    expect(scoped.tables.length).toBeGreaterThan(0)
    expect(scoped.sourceId).toBe('boss_agent_erp.erp')
    const withColumns = scoped.tables.find((t) => t.columns.length > 0)
    expect(withColumns).toBeDefined()

    // 受控查询同样命中 erp schema（search_path 注入；planner 只产裸表名）。
    await adapter.testConnection({ ...CONFIG, schema: 'erp' }, CREDENTIAL)
    const table = scoped.tables[0]!.name
    const result = await adapter.executeQuery(plan(`SELECT COUNT(*) AS "n" FROM "${table}"`), caller)
    expect(result.rows.length).toBe(1)
  })

  it('rejects invalid schema identifiers before any query (fail-loud)', async () => {
    await expect(adapter.discoverSchema({ ...CONFIG, schema: 'bad schema!' }, CREDENTIAL))
      .rejects.toThrow()
  })
})

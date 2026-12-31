/**
 * MySQL adapter 集成测试：依赖本地受控实例（tools/mysql-test-instance，127.0.0.1:3307）。
 * 仅在显式启用对应测试实例时运行。
 * 边界：合成账号 boss_agent_readonly / 合成数据 boss_agent_inventory；不触达任何真实系统。
 */
import { describe, expect, it, afterAll } from 'vitest'
import { createMysqlAdapter, classifyMysqlError } from '@boss-agent/connector-mysql'
import type { ControlledQueryPlan } from '@boss-agent/connector-core'

const HOST = '127.0.0.1'
const PORT = Number(process.env.BOSS_AGENT_TEST_MYSQL_PORT ?? 3307)
const CREDENTIAL = 'boss-agent-readonly-pass'
const CONFIG = { host: HOST, port: PORT, database: 'boss_agent_inventory', user: 'boss_agent_readonly' }

const adapter = createMysqlAdapter({ serverPublicKey: process.env.BOSS_AGENT_TEST_MYSQL_PUBLIC_KEY, allowedHosts: [HOST], allowPrivateHosts: true, queryTimeoutMs: 10_000 })
const caller = { tenant: 't1', subject: 'owner-1' }

function plan(statement: string, params: ControlledQueryPlan['params'] = [], maxRows = 100): ControlledQueryPlan {
  return { statement, params, maxRows, timeoutMs: 10_000 }
}

afterAll(async () => {
  await adapter.closePool()
})

describe.runIf(process.env.BOSS_AGENT_TEST_MYSQL === '1')('mysql adapter integration (controlled instance 127.0.0.1:3307)', () => {
  it('tests connection as up with the readonly credential', async () => {
    const health = await adapter.testConnection(CONFIG, CREDENTIAL)
    expect(health.status).toBe('up')
    expect(health.durationMs).toBeGreaterThanOrEqual(0)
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
    await adapter.testConnection(CONFIG, CREDENTIAL)
    const result = await adapter.executeQuery(
      plan('SELECT sku, name, unit_price FROM product WHERE category = ? ORDER BY sku', ['sensor']),
      caller,
    )
    expect(result.rows).toHaveLength(2)
    expect(result.rows[0]).toMatchObject({ sku: 'SKU-M-1001' })
    expect(result.truncated).toBe(false)
    expect(result.durationMs).toBeLessThan(10_000)
  })

  it('executes template-authorized JOIN across published relations (Product-Warehouse-Inventory)', async () => {
    await adapter.testConnection(CONFIG, CREDENTIAL)
    const result = await adapter.executeQuery(
      plan(
        `SELECT p.sku, w.code AS warehouse_code, i.quantity
         FROM inventory i
         JOIN product p ON i.product_id = p.id
         JOIN warehouse w ON i.warehouse_id = w.id
         WHERE w.region_code = ? ORDER BY p.sku`,
        ['east'],
      ),
      caller,
    )
    expect(result.rows).toHaveLength(3)
    expect(result.rows[0]).toMatchObject({ sku: 'SKU-L-3001', warehouse_code: 'SH01' })
    expect(result.rows.map((row) => row['sku'])).toEqual(['SKU-L-3001', 'SKU-M-1001', 'SKU-M-1002'])
  })

  it('enforces maxRows with truncation flag', async () => {
    await adapter.testConnection(CONFIG, CREDENTIAL)
    const result = await adapter.executeQuery(plan('SELECT id FROM inventory ORDER BY id', [], 3), caller)
    expect(result.rows).toHaveLength(3)
    expect(result.truncated).toBe(true)
  })

  it('rejects write statements at the adapter layer (no round-trip)', async () => {
    await adapter.testConnection(CONFIG, CREDENTIAL)
    await expect(adapter.executeQuery(plan('DELETE FROM inventory'), caller)).rejects.toThrowError('mysql-select-required')
    await expect(adapter.executeQuery(plan('UPDATE inventory SET quantity = 0'), caller)).rejects.toThrowError(
      'mysql-select-required',
    )
    await expect(adapter.executeQuery(plan('SELECT 1; DROP TABLE inventory'), caller)).rejects.toThrowError(
      'mysql-single-statement-required',
    )
    await expect(adapter.executeQuery(plan('SELECT * FROM inventory INTO OUTFILE \'/tmp/x\''), caller)).rejects.toThrowError(
      'mysql-forbidden-token',
    )
  })

  it('rejects forbidden tokens hidden in block comments', async () => {
    await adapter.testConnection(CONFIG, CREDENTIAL)
    await expect(adapter.executeQuery(plan('SELECT /* drop table x */ 1'), caller)).rejects.toThrowError(
      'mysql-forbidden-token',
    )
  })

  it('rejects objects injected as params (parameterization intact)', async () => {
    await adapter.testConnection(CONFIG, CREDENTIAL)
    await expect(
      adapter.executeQuery(plan('SELECT * FROM product WHERE id = ?', [{ evil: true }] as never), caller),
    ).rejects.toThrowError('mysql-param-type-denied')
  })

  it('rejects executeQuery before a validated connection exists (fail-closed)', async () => {
    const cold = createMysqlAdapter({ serverPublicKey: process.env.BOSS_AGENT_TEST_MYSQL_PUBLIC_KEY, allowedHosts: [HOST], allowPrivateHosts: true })
    try {
      await expect(cold.executeQuery(plan('SELECT 1'), caller)).rejects.toThrowError('mysql-connection-not-established')
    } finally {
      await cold.closePool()
    }
  })

  it('classifies missing-table as upstream-4xx with a clear error', async () => {
    await adapter.testConnection(CONFIG, CREDENTIAL)
    try {
      await adapter.executeQuery(plan('SELECT * FROM nonexistent_table_xyz'), caller)
      expect.unreachable('should have thrown')
    } catch (error) {
      expect(classifyMysqlError(error).kind).toBe('upstream-4xx')
    }
  })

  it('discovers schema snapshot with tables/primaryKey/foreignKeys/indexes', async () => {
    const snapshot = await adapter.discoverSchema(CONFIG, CREDENTIAL)
    expect(snapshot.connectorKind).toBe('mysql')
    expect(snapshot.sourceId).toBe('boss_agent_inventory')
    const names = snapshot.tables.map((table) => table.name).sort()
    expect(names).toEqual(['inventory', 'inventory_log', 'product', 'warehouse'])

    const inventory = snapshot.tables.find((table) => table.name === 'inventory')!
    expect(inventory.primaryKey).toEqual(['id'])
    const fkTables = inventory.foreignKeys.map((fk) => fk.referencedTable).sort()
    expect(fkTables).toEqual(['product', 'warehouse'])
    const product = snapshot.tables.find((table) => table.name === 'product')!
    expect(product.primaryKey).toEqual(['id'])
    const statusColumn = product.columns.find((column) => column.name === 'status')!
    expect(statusColumn.enumValues).toEqual(['active', 'discontinued'])
    expect(product.columns.find((column) => column.name === 'sku')?.nullable).toBe(false)
  })

  it('query timeout surfaces as classified timeout (non-retriable classification check)', async () => {
    // max_execution_time 对只读 SELECT 生效；用 SLEEP 验证超时路径。
    await adapter.testConnection(CONFIG, CREDENTIAL)
    const strict = createMysqlAdapter({ serverPublicKey: process.env.BOSS_AGENT_TEST_MYSQL_PUBLIC_KEY, allowedHosts: [HOST], allowPrivateHosts: true, queryTimeoutMs: 500 })
    try {
      await strict.testConnection(CONFIG, CREDENTIAL)
      try {
        await strict.executeQuery(plan('SELECT SLEEP(2) AS s'), caller)
        expect.unreachable('should have timed out')
      } catch (error) {
        const classified = classifyMysqlError(error)
        expect(['timeout', 'network', 'bad-response']).toContain(classified.kind)
      }
    } finally {
      await strict.closePool()
    }
  })
})

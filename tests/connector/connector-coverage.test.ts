/**
 * R14 验收：结构发现覆盖度不得静默截断。
 *
 * 主用户口径（2026-11-24 第二批）：
 * - `discoverSchema` 不得静默截断；
 * - PostgreSQL 42501 必须保留权限不足的错误语义（分类见 connector-limits）；
 * - 部分授权可以继续支持，但必须**明确披露**覆盖范围。
 *
 * 判定口径：
 * - PG：information_schema 只列「有权限看到」的表，pg_class 列全量基础表，
 *   两者之差即不可见部分；
 * - MySQL：没有 pg_class 等价物，改由 SHOW GRANTS 判定账号是否持有库级
 *   SELECT/ALL；只有表级/列级授权或角色授权 → 覆盖未知（total=null）。
 */
import { randomBytes } from 'node:crypto'
import { afterAll, describe, expect, it } from 'vitest'
import type { Pool as PgPool } from 'pg'
import type { Pool as MysqlPool } from 'mysql2/promise'
import { createPostgresAdapter, discoverSchema as discoverPostgresSchema } from '@boss-agent/connector-postgres'
import { createMysqlAdapter, discoverSchema as discoverMysqlSchema } from '@boss-agent/connector-mysql'

const PG_CONFIG = { host: '127.0.0.1', port: Number(process.env.BOSS_AGENT_TEST_PG_PORT ?? 55435), database: 'boss_agent_erp', user: 'postgres', schema: 'erp' }
const MYSQL_PASSWORD = process.env['BOSS_AGENT_W3_MYSQL_PASSWORD']
const MYSQL_CONFIG = { host: '127.0.0.1', port: Number(process.env.BOSS_AGENT_W3_MYSQL_PORT ?? 33066), database: 'retail', user: 'root' }

describe('R14：PostgreSQL 覆盖度判定（pg_class 对照，假 pool）', () => {
  const fakePg = (options: { total?: string | null; failCount?: boolean }): PgPool => ({
    query: async (sql: string) => {
      if (/FROM pg_class/u.test(sql)) {
        if (options.failCount) throw new Error('pg_class unavailable')
        return { rows: options.total === null ? [] : [{ total: options.total ?? '0' }] }
      }
      // 表清单查询返回空（本组只验覆盖度判定）
      return { rows: [] }
    },
  } as unknown as PgPool)

  it('发现数小于 pg_class 统计 → 覆盖不完整，并说明缺了多少', async () => {
    const snapshot = await discoverPostgresSchema(fakePg({ total: '18' }), PG_CONFIG)
    expect(snapshot.tables).toHaveLength(0)
    expect(snapshot.coverage).toMatchObject({ complete: false, discovered: 0, total: 18, source: 'postgres-pg-class' })
    expect(snapshot.coverage?.detail).toContain('18 张表中的 0 张')
  })

  it('发现数等于 pg_class 统计 → 覆盖完整', async () => {
    const snapshot = await discoverPostgresSchema(fakePg({ total: '0' }), PG_CONFIG)
    expect(snapshot.coverage).toMatchObject({ complete: true, discovered: 0, total: 0 })
  })

  it('读不到 pg_class → total=null、complete=false（不知道 ≠ 完整）', async () => {
    const snapshot = await discoverPostgresSchema(fakePg({ failCount: true }), PG_CONFIG)
    expect(snapshot.coverage).toMatchObject({ complete: false, total: null })
    expect(snapshot.coverage?.detail).toContain('无法读取 pg_class')
  })
})

describe('R14：MySQL 覆盖度判定（SHOW GRANTS，假 pool）', () => {
  const fakeMysql = (grants: readonly string[] | null): MysqlPool => ({
    query: async (sql: string) => {
      if (/SHOW GRANTS/u.test(sql)) {
        if (grants === null) throw new Error('SHOW GRANTS denied')
        return [grants.map((line) => ({ 'Grants for u@%': line })), []]
      }
      return [[], []]
    },
  } as unknown as MysqlPool)

  const schemaOf = (grants: readonly string[] | null) =>
    discoverMysqlSchema(fakeMysql(grants), { host: '127.0.0.1', port: 3306, database: 'retail', user: 'u' })

  it('全局授权（*.*）→ 覆盖完整', async () => {
    const snapshot = await schemaOf(['GRANT ALL PRIVILEGES ON *.* TO `u`@`%`'])
    expect(snapshot.coverage).toMatchObject({ complete: true, source: 'mysql-show-grants' })
  })

  it('库级 SELECT → 覆盖完整', async () => {
    const snapshot = await schemaOf(['GRANT USAGE ON *.* TO `u`@`%`', 'GRANT SELECT ON `retail`.* TO `u`@`%`'])
    expect(snapshot.coverage).toMatchObject({ complete: true })
  })

  it('池连接开启 ANSI_QUOTES 时（真实输出 "retail".*）库级 SELECT 仍判为覆盖完整', async () => {
    // adapter 的连接池统一 SET SESSION sql_mode=...ANSI_QUOTES（P7），真实
    // SHOW GRANTS 输出改用双引号标识符——这是 boss_agent_ro 实测逐字复制的行。
    const snapshot = await schemaOf([
      'GRANT USAGE ON *.* TO "u"@"%"',
      'GRANT SELECT ON "retail".* TO "u"@"%"',
    ])
    expect(snapshot.coverage).toMatchObject({ complete: true, total: null, source: 'mysql-show-grants' })
    expect(snapshot.coverage?.detail).toContain('库级 SELECT/ALL')
  })

  it('ANSI_QUOTES 下的表级授权仍判为覆盖不完整', async () => {
    const snapshot = await schemaOf(['GRANT SELECT ON "retail"."orders" TO "u"@"%"'])
    expect(snapshot.coverage).toMatchObject({ complete: false, total: null })
    expect(snapshot.coverage?.detail).toContain('表级/列级授权')
  })

  it('只有表级授权 → 覆盖不完整且 total 未知', async () => {
    const snapshot = await schemaOf(['GRANT SELECT ON `retail`.`orders` TO `u`@`%`'])
    expect(snapshot.coverage).toMatchObject({ complete: false, total: null })
    expect(snapshot.coverage?.detail).toContain('表级/列级授权')
  })

  it('角色授权（无 ON 子句）→ 无法判定，披露原因为无法解析', async () => {
    const snapshot = await schemaOf(['GRANT `analyst`@`%` TO `u`@`%`'])
    expect(snapshot.coverage).toMatchObject({ complete: false, total: null })
    expect(snapshot.coverage?.detail).toContain('角色授权')
  })

  it('SHOW GRANTS 本身失败 → 覆盖未知（不吞异常、不假设完整）', async () => {
    const snapshot = await schemaOf(null)
    expect(snapshot.coverage).toMatchObject({ complete: false, total: null })
    expect(snapshot.coverage?.detail).toContain('无法读取 SHOW GRANTS')
  })
})

const pgAdapter = createPostgresAdapter({ allowedHosts: ['127.0.0.1'], allowPrivateHosts: true })
afterAll(async () => {
  await pgAdapter.closePool()
})

describe.runIf(process.env.BOSS_AGENT_TEST_POSTGRES === '1')('R14：真实数据面（boss_agent_erp.erp）覆盖度', () => {
  it('超级用户：覆盖完整（发现数与 pg_class 一致）', async () => {
    const snapshot = await pgAdapter.discoverSchema(PG_CONFIG, process.env.BOSS_AGENT_TEST_PG_PASSWORD ?? 'postgres')
    expect(snapshot.coverage?.complete).toBe(true)
    expect(snapshot.coverage?.discovered).toBe(snapshot.tables.length)
  })

  it('受限只读角色（只授一张表）：覆盖不完整并如实报缺表数', async () => {
    const role = `boss_agent_cov_${randomBytes(4).toString('hex')}`
    const password = `pw_${randomBytes(8).toString('hex')}`
    // 受控查询通道是只读的，建角色必须走管理连接（本地测试实例 55435）。
    // pg 不在仓库根依赖里（pnpm 只装在 connector-postgres 下），按包路径解析。
    const { createRequire } = await import('node:module')
    const requireFromConnector = createRequire(new URL('../../packages/boss-agent-connector-postgres/package.json', import.meta.url))
    const { Client } = requireFromConnector('pg') as typeof import('pg')
    const admin = new Client({
      host: PG_CONFIG.host,
      port: PG_CONFIG.port,
      database: PG_CONFIG.database,
      user: PG_CONFIG.user,
      password: process.env.BOSS_AGENT_TEST_PG_PASSWORD ?? 'postgres',
    })
    const roleAdapter = createPostgresAdapter({ allowedHosts: ['127.0.0.1'], allowPrivateHosts: true })
    try {
      await admin.connect()
      const targetTable = (await admin.query<{ table_name: string }>(
        `SELECT table_name FROM information_schema.tables
         WHERE table_schema='erp' AND table_type='BASE TABLE' ORDER BY table_name LIMIT 1`,
      )).rows[0]?.table_name
      expect(targetTable).toBeTruthy()
      await admin.query(`CREATE ROLE "${role}" LOGIN PASSWORD '${password}'`)
      await admin.query(`GRANT CONNECT ON DATABASE boss_agent_erp TO "${role}"`)
      await admin.query(`GRANT USAGE ON SCHEMA erp TO "${role}"`)
      await admin.query(`GRANT SELECT ON erp."${targetTable}" TO "${role}"`)

      const snapshot = await roleAdapter.discoverSchema({ ...PG_CONFIG, user: role }, password)
      // 受限角色只看得见被授权的那一张表
      expect(snapshot.tables.map((table) => table.name)).toEqual([targetTable])
      // 覆盖判定如实报缺：不是「库里有 1 张表」
      expect(snapshot.coverage?.complete).toBe(false)
      expect(snapshot.coverage?.discovered).toBe(1)
      expect(snapshot.coverage?.total).toBeGreaterThan(1)
      expect(snapshot.coverage?.detail).toContain('账号缺少部分表的权限')
    } finally {
      await roleAdapter.closePool()
      await admin.query(`DROP OWNED BY "${role}"`).catch(() => undefined)
      await admin.query(`DROP ROLE IF EXISTS "${role}"`).catch(() => undefined)
      await admin.end().catch(() => undefined)
    }
  })
})

if (MYSQL_PASSWORD) {
  const mysqlAdapter = createMysqlAdapter({ serverPublicKey: process.env.BOSS_AGENT_TEST_MYSQL_PUBLIC_KEY, allowedHosts: ['127.0.0.1'], allowPrivateHosts: true })
  afterAll(async () => {
    await mysqlAdapter.closePool()
  })
  describe('R14：MySQL 真实数据面（retail）覆盖度', () => {
    it('root（全局授权）：覆盖完整', async () => {
      const snapshot = await mysqlAdapter.discoverSchema(MYSQL_CONFIG, MYSQL_PASSWORD)
      expect(snapshot.coverage).toMatchObject({ complete: true, source: 'mysql-show-grants' })
      expect(snapshot.coverage?.discovered).toBe(snapshot.tables.length)
    })
  })
} else {
  describe.skip('R14：MySQL 真实数据面（需 BOSS_AGENT_W3_MYSQL_PASSWORD）', () => {
    it('skipped', () => undefined)
  })
}
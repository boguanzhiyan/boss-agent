/**
 * MySQL Schema Introspection → SchemaSnapshot（EIP P2）。
 *
 * 使用 information_schema 读取库/表/字段/主键/外键/索引；所有查询只读。
 * 表名/库名以标识符形式内插时经标识符白名单校验（防注入），其余全部参数化。
 */
import type { Pool, RowDataPacket } from 'mysql2/promise'
import type { SchemaColumn, SchemaCoverage, SchemaForeignKey, SchemaSnapshot, SchemaTable } from '@boss-agent/connector-core'
import { classifyMysqlError, kindError, type MysqlConnectionConfig } from './config.js'

const IDENTIFIER_PATTERN = /^[a-z0-9_$]{1,64}$/i

interface ColumnRow extends RowDataPacket {
  COLUMN_NAME: string
  DATA_TYPE: string
  COLUMN_TYPE: string
  IS_NULLABLE: 'YES' | 'NO'
  COLUMN_KEY: 'PRI' | 'UNI' | 'MUL' | ''
  EXTRA: string
  COLUMN_DEFAULT: string | null
}

interface ForeignKeyRow extends RowDataPacket {
  CONSTRAINT_NAME: string
  COLUMN_NAME: string
  REFERENCED_TABLE_NAME: string
  REFERENCED_COLUMN_NAME: string
}

interface IndexRow extends RowDataPacket {
  TABLE_NAME: string
  INDEX_NAME: string
}

interface TableNameRow extends RowDataPacket {
  TABLE_NAME: string
}

/** 标识符校验：information_schema 内插前必须命中白名单。 */
export function assertIdentifier(value: string): string {
  if (typeof value !== 'string' || !IDENTIFIER_PATTERN.test(value)) {
    throw kindError('bad-response', 'mysql-identifier-invalid')
  }
  return value
}

export async function discoverSchema(pool: Pool, config: MysqlConnectionConfig): Promise<SchemaSnapshot> {
  const database = assertIdentifier(config.database)
  const started = Date.now()
  try {
    const tables = await listTables(pool, database)
    const snapshots: SchemaTable[] = []
    for (const tableName of tables) {
      const safeTable = assertIdentifier(tableName)
      const [columns, foreignKeys, indexes, uniqueKeys] = await Promise.all([
        listColumns(pool, database, safeTable),
        listForeignKeys(pool, database, safeTable),
        listIndexes(pool, database, safeTable),
        listUniqueKeys(pool, database, safeTable),
      ])
      snapshots.push({
        name: safeTable,
        columns,
        primaryKey: columns.filter((column) => column.autoIncrement || false).length >= 0
          ? await primaryKeyOf(pool, database, safeTable)
          : [],
        foreignKeys,
        indexes,
        uniqueKeys,
      })
    }
    return {
      connectorKind: 'mysql',
      sourceId: database,
      capturedAt: new Date().toISOString(),
      tables: snapshots,
      coverage: await detectCoverage(pool, database, snapshots.length),
    }
  } catch (error) {
    throw classifyMysqlError(error)
  }
}

interface GrantTarget {
  /** `*.*` / `db`.* / `db`.`table` —— 用于判断是否覆盖整个库。 */
  readonly scope: 'global' | 'database' | 'other'
  readonly privileges: readonly string[]
}

const GRANT_PATTERN = /^GRANT\s+(.+?)\s+ON\s+(.+?)\s+TO\s/iu
/**
 * 库级授权目标：`db`.* 或 "db".*。
 *
 * SHOW GRANTS 的标识符引号跟随会话 sql_mode：adapter 的连接池统一开启
 * ANSI_QUOTES（受控查询计划用双引号标识符），此时输出为 "retail".*；
 * 未开 ANSI_QUOTES 的会话（或旧版本输出）仍是 `retail`.*。两种都必须认，
 * 否则真实连接上的库级 SELECT 会被误判为表级授权，覆盖度永远「未知」。
 */
const DATABASE_TARGET = /^(?:"([^"]+)"|`([^`]+)`)\.\*$/u
const PRIVILEGED = new Set(['SELECT', 'ALL PRIVILEGES', 'ALL'])

function parseGrant(line: string, database: string): GrantTarget | null {
  const matched = GRANT_PATTERN.exec(line)
  if (!matched) return null
  const privileges = (matched[1] ?? '')
    .split(',')
    .map((privilege) => privilege.trim().toUpperCase())
    .filter(Boolean)
  const target = (matched[2] ?? '').trim()
  if (target === '*.*') return { scope: 'global', privileges }
  // database 已通过 assertIdentifier（字母数字下划线），直接比较字符串即可。
  const databaseTarget = DATABASE_TARGET.exec(target)
  if (databaseTarget !== null && (databaseTarget[1] ?? databaseTarget[2]) === database) {
    return { scope: 'database', privileges }
  }
  return { scope: 'other', privileges }
}

/**
 * 结构发现覆盖度（R14）。
 *
 * MySQL 的 information_schema.TABLES 同样按账号权限过滤，但它**不提供**「该库共有多
 * 少张表」的对照视图（没有 pg_class 那样的等价物）。可判定的口径是授权本身：
 * 账号在该库上有库级（或全局）SELECT / ALL 时，看到的表就是全库的表；
 * 只有表级/列级授权、或存在无法解析的授权行（角色授权）时，覆盖未知——
 * 此时 total=null 且 complete=false，由上层如实披露而不是假设完整。
 */
async function detectCoverage(pool: Pool, database: string, discovered: number): Promise<SchemaCoverage> {
  const source = 'mysql-show-grants'
  try {
    const [rows] = await pool.query<RowDataPacket[]>('SHOW GRANTS FOR CURRENT_USER()')
    const lines = rows
      .map((row) => Object.values(row)[0])
      .filter((value): value is string => typeof value === 'string')
    if (lines.length === 0) {
      return {
        complete: false,
        discovered,
        total: null,
        detail: 'SHOW GRANTS 未返回任何授权记录：数据覆盖无法判定',
        source,
      }
    }
    const parsed = lines.map((line) => parseGrant(line, database))
    const privileged = parsed.filter(
      (grant): grant is GrantTarget =>
        grant !== null && grant.scope !== 'other' && grant.privileges.some((privilege) => PRIVILEGED.has(privilege)),
    )
    if (privileged.length > 0) {
      const scopeLabel = privileged.some((grant) => grant.scope === 'global') ? '全局库级' : '库级'
      return {
        complete: true,
        discovered,
        total: null,
        detail: `账号持有${scopeLabel} SELECT/ALL 授权：information_schema 返回的 ${discovered} 张表即该库对账号可见的全部表`,
        source,
      }
    }
    const unparsed = lines.filter((line, index) => parsed[index] === null)
    const partial = parsed.filter((grant): grant is GrantTarget => grant !== null && grant.scope === 'other').length
    return {
      complete: false,
      discovered,
      total: null,
      detail:
        unparsed.length > 0
          ? `存在 ${unparsed.length} 条无法解析的授权记录（可能是角色授权），无法判定 ${database} 是否还有不可见表`
          : `账号在 ${database} 上只有 ${partial} 条表级/列级授权，没有库级 SELECT/ALL：该库可能还有本账号看不到的表`,
      source,
    }
  } catch (error) {
    return {
      complete: false,
      discovered,
      total: null,
      detail: `无法读取 SHOW GRANTS 判定覆盖度：${error instanceof Error ? error.message : String(error)}`,
      source,
    }
  }
}

async function listTables(pool: Pool, database: string): Promise<string[]> {
  const [rows] = await pool
    .query<TableNameRow[]>(
      `SELECT TABLE_NAME AS TABLE_NAME FROM information_schema.TABLES
       WHERE TABLE_SCHEMA = ? AND TABLE_TYPE = 'BASE TABLE' ORDER BY TABLE_NAME`,
      [database],
    )
    .catch((error) => {
      throw classifyMysqlError(error)
    })
  return rows.map((row) => row.TABLE_NAME)
}

async function listColumns(pool: Pool, database: string, table: string): Promise<SchemaColumn[]> {
  const [rows] = await pool
    .query<ColumnRow[]>(
      `SELECT COLUMN_NAME, DATA_TYPE, COLUMN_TYPE, IS_NULLABLE, COLUMN_KEY, EXTRA, COLUMN_DEFAULT
       FROM information_schema.COLUMNS
       WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? ORDER BY ORDINAL_POSITION`,
      [database, table],
    )
    .catch((error) => {
      throw classifyMysqlError(error)
    })
  return rows.map((row) => {
    const enumValues = row.COLUMN_TYPE.startsWith('enum(')
      ? row.COLUMN_TYPE
          .slice(5, -1)
          .split(',')
          .map((value) => value.replace(/^'|'$/gu, ''))
      : undefined
    return {
      name: row.COLUMN_NAME,
      dataType: row.DATA_TYPE,
      nullable: row.IS_NULLABLE === 'YES',
      autoIncrement: row.EXTRA.includes('auto_increment'),
      ...(enumValues ? { enumValues } : {}),
      defaultValue: row.COLUMN_DEFAULT,
    }
  })
}

async function primaryKeyOf(pool: Pool, database: string, table: string): Promise<string[]> {
  const safeTable = assertIdentifier(table)
  // 内省语句是本 adapter 拥有的常量（非计划输入），不经过 validateReadonlyStatement；
  // 动态值仅 database（已 assertIdentifier）参数化、table（已 assertIdentifier）参数化。
  const [rows] = await pool
    .query<RowDataPacket[]>(PK_SQL, [database, safeTable])
    .catch((error) => {
      throw classifyMysqlError(error)
    })
  return rows.map((row) => String(row['COLUMN_NAME']))
}

const PK_SQL = `SELECT COLUMN_NAME FROM information_schema.KEY_COLUMN_USAGE
    WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? AND CONSTRAINT_NAME = 'PRIMARY' ORDER BY ORDINAL_POSITION`

async function listForeignKeys(pool: Pool, database: string, table: string): Promise<SchemaForeignKey[]> {
  const [rows] = await pool
    .query<ForeignKeyRow[]>(
      `SELECT CONSTRAINT_NAME, COLUMN_NAME, REFERENCED_TABLE_NAME, REFERENCED_COLUMN_NAME
       FROM information_schema.KEY_COLUMN_USAGE
       WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? AND REFERENCED_TABLE_NAME IS NOT NULL
       ORDER BY CONSTRAINT_NAME, ORDINAL_POSITION`,
      [database, table],
    )
    .catch((error) => {
      throw classifyMysqlError(error)
    })
  const byName = new Map<string, SchemaForeignKey>()
  for (const row of rows) {
    const existing = byName.get(row.CONSTRAINT_NAME)
    if (existing) {
      ;(existing.columns as string[]).push(row.COLUMN_NAME)
      ;(existing.referencedColumns as string[]).push(row.REFERENCED_COLUMN_NAME)
    } else {
      byName.set(row.CONSTRAINT_NAME, {
        name: row.CONSTRAINT_NAME,
        columns: [row.COLUMN_NAME],
        referencedTable: row.REFERENCED_TABLE_NAME,
        referencedColumns: [row.REFERENCED_COLUMN_NAME],
      })
    }
  }
  return [...byName.values()]
}

async function listIndexes(pool: Pool, database: string, table: string): Promise<string[]> {
  const safeTable = assertIdentifier(table)
  const [rows] = await pool
    .query<IndexRow[]>(INDEX_SQL, [database, safeTable])
    .catch((error) => {
      throw classifyMysqlError(error)
    })
  return rows.map((row) => row.INDEX_NAME)
}

const INDEX_SQL = `SELECT DISTINCT INDEX_NAME FROM information_schema.STATISTICS
    WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? ORDER BY INDEX_NAME`

interface UniqueKeyRow extends RowDataPacket {
  INDEX_NAME: string
  COLUMN_NAME: string
}

/**
 * 声明 UNIQUE 约束的列组（不含 PRIMARY）：真实业务库把业务键（orderNo / memberNo）
 * 声明成 UNIQUE 而不是主键，关系发现需要这份结构证据才能把它们当作合法目标键。
 */
async function listUniqueKeys(pool: Pool, database: string, table: string): Promise<string[][]> {
  const safeTable = assertIdentifier(table)
  const [rows] = await pool
    .query<UniqueKeyRow[]>(UNIQUE_KEY_SQL, [database, safeTable])
    .catch((error) => {
      throw classifyMysqlError(error)
    })
  const byIndex = new Map<string, string[]>()
  for (const row of rows) {
    const group = byIndex.get(row.INDEX_NAME) ?? []
    group.push(row.COLUMN_NAME)
    byIndex.set(row.INDEX_NAME, group)
  }
  return [...byIndex.values()]
}

const UNIQUE_KEY_SQL = `SELECT INDEX_NAME, COLUMN_NAME FROM information_schema.STATISTICS
    WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? AND NON_UNIQUE = 0 AND INDEX_NAME <> 'PRIMARY'
    ORDER BY INDEX_NAME, SEQ_IN_INDEX`

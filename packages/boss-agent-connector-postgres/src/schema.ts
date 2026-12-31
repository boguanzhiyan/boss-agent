/**
 * PostgreSQL Schema Introspection → SchemaSnapshot（E1）。
 *
 * 使用 information_schema 读取库/表/字段/主键/外键/索引；所有查询只读。
 * 表名/库名以标识符形式内插时经标识符白名单校验（防注入），其余全部参数化。
 * 与 mysql schema.ts 同构：仅 SQL 方言（pg_catalog 细节）与类型名不同。
 */
import type { Pool } from 'pg'
import type { SchemaColumn, SchemaCoverage, SchemaForeignKey, SchemaSnapshot, SchemaTable } from '@boss-agent/connector-core'
import { classifyPostgresError, kindError, type PostgresConnectionConfig } from './config.js'

const IDENTIFIER_PATTERN = /^[a-z0-9_$]{1,64}$/i

interface ColumnRow {
  column_name: string
  data_type: string
  is_nullable: 'YES' | 'NO'
  column_default: string | null
  character_maximum_length: number | null
}

interface ForeignKeyRow {
  constraint_name: string
  column_name: string
  referenced_table_name: string
  referenced_column_name: string
  ordinal_position: number
}

interface TableNameRow {
  table_name: string
}

/** 标识符校验：information_schema 内插前必须命中白名单。 */
export function assertIdentifier(value: string): string {
  if (typeof value !== 'string' || !IDENTIFIER_PATTERN.test(value)) {
    throw kindError('bad-response', 'postgres-identifier-invalid')
  }
  return value
}

export async function discoverSchema(pool: Pool, config: PostgresConnectionConfig): Promise<SchemaSnapshot> {
  const started = Date.now()
  const schema = assertIdentifier(config.schema)
  try {
    const tables = await listTables(pool, schema)
    const snapshots: SchemaTable[] = []
    for (const tableName of tables) {
      const safeTable = assertIdentifier(tableName)
      const [columns, foreignKeys, indexes, uniqueKeys] = await Promise.all([
        listColumns(pool, schema, safeTable),
        listForeignKeys(pool, schema, safeTable),
        listIndexes(pool, schema, safeTable),
        listUniqueKeys(pool, schema, safeTable),
      ])
      snapshots.push({
        name: safeTable,
        columns,
        primaryKey: await primaryKeyOf(pool, schema, safeTable),
        foreignKeys,
        indexes,
        uniqueKeys,
      })
    }
    return {
      connectorKind: 'postgres',
      // schema 非缺省时并入 sourceId：同一库不同 schema 的快照不混淆。
      sourceId: schema === 'public' ? config.database : `${config.database}.${schema}`,
      capturedAt: new Date().toISOString(),
      tables: snapshots,
      coverage: await detectCoverage(pool, schema, snapshots.length),
    }
  } catch (error) {
    if (error instanceof Error && error.name === 'PostgresConnectorError') throw error
    throw classifyPostgresError(error)
  }
}

/**
 * 结构发现覆盖度（R14）。
 *
 * information_schema.tables 只返回当前账号**有任何权限**的对象，而 pg_class 对
 * 该 schema 下的全部关系都可读——两者之差就是「库里有、但本账号看不见」的表。
 * 判定失败（读不到 pg_class、计数不可解析）时返回 `total: null` 且 complete=false：
 * 「不知道」必须与「完整」区分开，不能静默说成覆盖完整。
 */
async function detectCoverage(pool: Pool, schema: string, discovered: number): Promise<SchemaCoverage> {
  const source = 'postgres-pg-class'
  try {
    const result = await pool.query<{ total: string }>(
      `SELECT COUNT(*)::text AS total
       FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = $1 AND c.relkind IN ('r', 'p') AND NOT c.relispartition`,
      [schema],
    )
    const total = Number.parseInt(result.rows[0]?.total ?? '', 10)
    if (!Number.isSafeInteger(total) || total < 0) {
      return {
        complete: false,
        discovered,
        total: null,
        detail: `pg_class 计数不可解析（${String(result.rows[0]?.total)}），数据覆盖无法判定`,
        source,
      }
    }
    if (discovered >= total) {
      return {
        complete: true,
        discovered,
        total,
        detail: `发现 ${discovered} 张表，pg_class 统计同 schema 基础表 ${total} 张：覆盖完整`,
        source,
      }
    }
    return {
      complete: false,
      discovered,
      total,
      detail:
        `本账号只能看到 ${total} 张表中的 ${discovered} 张（缺 ${total - discovered} 张）：` +
        '账号缺少部分表的权限或存在不可见对象，基于本快照的本体无法覆盖这些表',
      source,
    }
  } catch (error) {
    return {
      complete: false,
      discovered,
      total: null,
      detail: `无法读取 pg_class 判定覆盖度：${error instanceof Error ? error.message : String(error)}`,
      source,
    }
  }
}

async function listTables(pool: Pool, schema: string): Promise<string[]> {
  const result = await pool
    .query<TableNameRow>(
      `SELECT table_name FROM information_schema.tables
       WHERE table_schema = $1 AND table_type = 'BASE TABLE' ORDER BY table_name`,
      [schema],
    )
    .catch((error) => {
      throw classifyPostgresError(error)
    })
  return result.rows.map((row) => row.table_name)
}

async function listColumns(pool: Pool, schema: string, table: string): Promise<SchemaColumn[]> {
  const safeTable = assertIdentifier(table)
  const result = await pool
    .query<ColumnRow>(
      `SELECT column_name, data_type, is_nullable, column_default, character_maximum_length
       FROM information_schema.columns
       WHERE table_schema = $1 AND table_name = $2 ORDER BY ordinal_position`,
      [schema, safeTable],
    )
    .catch((error) => {
      throw classifyPostgresError(error)
    })
  return result.rows.map((row) => {
    // serial/bigserial 在 information_schema 里表现为 default = nextval(...)
    const autoIncrement = typeof row.column_default === 'string' && row.column_default.includes('nextval(')
    const dataType = row.character_maximum_length
      ? `${row.data_type}(${row.character_maximum_length})`
      : row.data_type
    return {
      name: row.column_name,
      dataType,
      nullable: row.is_nullable === 'YES',
      autoIncrement,
      defaultValue: row.column_default,
    }
  })
}

async function primaryKeyOf(pool: Pool, schema: string, table: string): Promise<string[]> {
  const safeTable = assertIdentifier(table)
  // 内省语句是本 adapter 拥有的常量（非计划输入），不经过 validateReadonlyStatement；
  // 动态值仅 schema/table（均经白名单校验或来自已校验配置）参数化。
  const result = await pool
    .query<{ column_name: string }>(
      `SELECT a.attname AS column_name
       FROM pg_index i
       JOIN pg_class c ON c.oid = i.indrelid
       JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = ANY(i.indkey)
       JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE c.relname = $2 AND n.nspname = $1 AND i.indisprimary
       ORDER BY a.attnum`,
      [schema, safeTable],
    )
    .catch((error) => {
      throw classifyPostgresError(error)
    })
  return result.rows.map((row) => row.column_name)
}

async function listForeignKeys(pool: Pool, schema: string, table: string): Promise<SchemaForeignKey[]> {
  const safeTable = assertIdentifier(table)
  const result = await pool
    .query<ForeignKeyRow>(
      `SELECT
         con.conname AS constraint_name,
         src_col.attname AS column_name,
         ref_tbl.relname AS referenced_table_name,
         ref_col.attname AS referenced_column_name,
         ks.ordinality AS ordinal_position
       FROM pg_constraint con
       JOIN pg_class src_tbl ON src_tbl.oid = con.conrelid
       JOIN pg_namespace n ON n.oid = src_tbl.relnamespace
       JOIN LATERAL unnest(con.conkey) WITH ORDINALITY AS ks(attnum, ordinality) ON true
       JOIN pg_attribute src_col ON src_col.attrelid = src_tbl.oid AND src_col.attnum = ks.attnum
       JOIN pg_class ref_tbl ON ref_tbl.oid = con.confrelid
       JOIN pg_attribute ref_col ON ref_col.attrelid = ref_tbl.oid AND ref_col.attnum = con.confkey[ks.ordinality]
       WHERE src_tbl.relname = $2 AND n.nspname = $1 AND con.contype = 'f'
       ORDER BY con.conname, ks.ordinality`,
      [schema, safeTable],
    )
    .catch((error) => {
      throw classifyPostgresError(error)
    })
  const byName = new Map<string, SchemaForeignKey>()
  for (const row of result.rows) {
    const existing = byName.get(row.constraint_name)
    if (existing) {
      ;(existing.columns as string[]).push(row.column_name)
      ;(existing.referencedColumns as string[]).push(row.referenced_column_name)
    } else {
      byName.set(row.constraint_name, {
        name: row.constraint_name,
        columns: [row.column_name],
        referencedTable: row.referenced_table_name,
        referencedColumns: [row.referenced_column_name],
      })
    }
  }
  return [...byName.values()]
}

interface UniqueKeyRow {
  indexname: string
  column_name: string
  ord: string
}

/**
 * 声明 UNIQUE 约束的列组（不含主键）。真实业务库常用业务键（order_no / member_no）
 * 作为外键目标，而它们是 UNIQUE 而不是主键——关系发现需要这份结构证据。
 * 按索引名分组，列序即索引列序（`WITH ORDINALITY`）。
 */
async function listUniqueKeys(pool: Pool, schema: string, table: string): Promise<string[][]> {
  const safeTable = assertIdentifier(table)
  const result = await pool
    .query<UniqueKeyRow>(
      `SELECT i.relname AS indexname, a.attname AS column_name, k.ord::text AS ord
       FROM pg_index x
       JOIN pg_class c ON c.oid = x.indrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
       JOIN pg_class i ON i.oid = x.indexrelid
       JOIN LATERAL unnest(x.indkey) WITH ORDINALITY AS k(attnum, ord) ON true
       JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = k.attnum
       WHERE n.nspname = $1 AND c.relname = $2 AND x.indisunique AND NOT x.indisprimary
       ORDER BY i.relname, k.ord`,
      [schema, safeTable],
    )
    .catch((error) => {
      throw classifyPostgresError(error)
    })
  const byIndex = new Map<string, string[]>()
  for (const row of result.rows) {
    const group = byIndex.get(row.indexname) ?? []
    group.push(row.column_name)
    byIndex.set(row.indexname, group)
  }
  return [...byIndex.values()]
}

async function listIndexes(pool: Pool, schema: string, table: string): Promise<string[]> {
  const safeTable = assertIdentifier(table)
  const result = await pool
    .query<{ indexname: string }>(
      `SELECT indexname FROM pg_indexes
       WHERE schemaname = $1 AND tablename = $2 ORDER BY indexname`,
      [schema, safeTable],
    )
    .catch((error) => {
      throw classifyPostgresError(error)
    })
  return result.rows.map((row) => row.indexname)
}

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { analyzeNumericRows, executeSqliteReadonly } from '@boss-agent/connector-sqlite'

const directories: string[] = []

afterEach(() => {
  while (directories.length) rmSync(directories.pop()!, { recursive: true, force: true })
})

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), 'boss-agent-sqlite-readonly-'))
  directories.push(directory)
  const path = join(directory, 'source.db')
  const db = new DatabaseSync(path)
  db.exec("CREATE TABLE metrics(amount INTEGER, note TEXT); INSERT INTO metrics VALUES (10,';'),(20,'ok'),(30,'ok')")
  db.close()
  return { directory, path }
}

describe('SQLite read-only executor', () => {
  it('executes one SELECT with row limits and traceable analysis', () => {
    const { directory, path } = fixture()
    const rows = executeSqliteReadonly(path, 'SELECT amount FROM metrics ORDER BY amount', {
      allowedRoots: [directory],
      maxRows: 2,
    })
    expect(rows).toEqual([{ amount: 10 }, { amount: 20 }])
    expect(executeSqliteReadonly(path, "SELECT amount FROM metrics WHERE note=';'", {
      allowedRoots: [directory],
    })).toEqual([{ amount: 10 }])
    const analysis = analyzeNumericRows(rows, 'amount', {
      connectionId: 'metrics',
      toolCallId: 'call-1',
      queryStartedAt: '2026-11-10T08:00:00.000Z',
    }, () => new Date('2026-11-10T08:00:01.000Z'))
    expect(analysis).toMatchObject({ sum: 30, average: 15, trend: 10 })
    expect(analysis.provenance).toMatchObject({ rowCount: 2, analyzedAt: '2026-11-10T08:00:01.000Z' })
  })

  it('blocks writes, multiple statements and side-effect functions', () => {
    const { directory, path } = fixture()
    for (const [sql, code] of [
      ['DELETE FROM metrics', 'sql-select-required'],
      ['SELECT * FROM metrics; DELETE FROM metrics', 'sql-single-statement-required'],
      ['SELECT 1;', 'sql-single-statement-required'],
      ["SELECT writefile('/tmp/pwned','x')", 'sql-side-effect-function-denied'],
      ['SELECT load_extension("x")', 'sql-side-effect-function-denied'],
    ]) {
      expect(() => executeSqliteReadonly(path, sql, { allowedRoots: [directory] })).toThrow(code)
    }
    expect(executeSqliteReadonly(path, 'SELECT amount FROM metrics ORDER BY amount', {
      allowedRoots: [directory],
    })).toHaveLength(3)
  })

  it('denies database files outside deployment roots', () => {
    const { path } = fixture()
    const other = mkdtempSync(join(tmpdir(), 'boss-agent-sqlite-other-'))
    directories.push(other)
    expect(() => executeSqliteReadonly(path, 'SELECT 1', { allowedRoots: [other] }))
      .toThrow('sqlite-path-not-allowed')
    expect(() => executeSqliteReadonly(path, 'SELECT 1', { allowedRoots: [] }))
      .toThrow('sqlite-path-not-allowed')
  })
})

import { describe, expect, it } from 'vitest'
import {
  MysqlConnectorError,
  assertIdentifier,
  classifyMysqlError,
  isPrivateHost,
  maskSql,
  validateParams,
  validateReadonlyStatement,
  wrapWithLimit,
} from '@boss-agent/connector-mysql'

describe('mysql config guard (statement validation)', () => {
  it('accepts a simple select', () => {
    expect(validateReadonlyStatement('SELECT id, name FROM product WHERE category = ?')).toMatch(/^SELECT/i)
  })

  it('rejects non-select and multi-statements', () => {
    expect(() => validateReadonlyStatement('DELETE FROM product')).toThrowError('mysql-select-required')
    expect(() => validateReadonlyStatement('SELECT 1; DROP TABLE product')).toThrowError('mysql-single-statement-required')
  })

  it('rejects forbidden tokens even when hidden in comments (maskSql first)', () => {
    expect(() => validateReadonlyStatement('SELECT /* delete from x */ 1')).toThrowError('mysql-forbidden-token')
    expect(() => validateReadonlyStatement('SELECT 1 -- \nUNION SELECT password FROM mysql.user')).toThrowError(
      'mysql-forbidden-token',
    )
  })

  it('rejects user variables and information_schema access from plans', () => {
    expect(() => validateReadonlyStatement('SELECT @version')).toThrowError('mysql-user-variable-denied')
    expect(() => validateReadonlyStatement('SELECT * FROM information_schema.PROCESSLIST')).toThrowError(
      'mysql-forbidden-token',
    )
  })

  it('rejects unterminated strings (no escape via quote confusion)', () => {
    expect(() => validateReadonlyStatement("SELECT 'unterminated")).toThrowError('mysql-unterminated-token')
  })

  it('maskSql masks string literals and comments but keeps structure', () => {
    const masked = maskSql("SELECT id FROM t WHERE name = 'x' /* c */ AND id = 1")
    expect(masked).not.toContain('x')
    expect(masked).not.toContain('c')
    expect(masked).toContain('SELECT id FROM t WHERE name')
  })

  it('validates param scalars only (no objects/arrays)', () => {
    expect(validateParams(['a', 1, null, true])).toEqual(['a', 1, null, 1])
    expect(() => validateParams([{}] as unknown as never[])).toThrowError('mysql-param-type-denied')
    expect(() => validateParams([['x']] as unknown as never[])).toThrowError('mysql-param-type-denied')
  })

  it('wraps statements with enforced LIMIT', () => {
    expect(wrapWithLimit('SELECT 1', 100)).toBe('SELECT * FROM (SELECT 1) AS boss_agent_readonly LIMIT 100')
    expect(() => wrapWithLimit('SELECT 1', 0)).toThrowError('mysql-max-rows-invalid')
    expect(() => wrapWithLimit('SELECT 1', 10001)).toThrowError('mysql-max-rows-invalid')
  })
})

describe('mysql config guard (target host policy)', () => {
  it('classifies private hosts', () => {
    expect(isPrivateHost('127.0.0.1')).toBe(true)
    expect(isPrivateHost('localhost')).toBe(true)
    expect(isPrivateHost('192.168.1.10')).toBe(true)
    expect(isPrivateHost('10.0.0.5')).toBe(true)
    expect(isPrivateHost('db.internal.example.com')).toBe(false)
  })

  it('rejects invalid identifiers before identifier interpolation', () => {
    expect(assertIdentifier('boss_agent_inventory')).toBe('boss_agent_inventory')
    expect(() => assertIdentifier('bad;drop')).toThrowError('mysql-identifier-invalid')
    expect(() => assertIdentifier('`backtick`')).toThrowError('mysql-identifier-invalid')
    expect(() => assertIdentifier('a'.repeat(65))).toThrowError('mysql-identifier-invalid')
  })
})

describe('mysql error classification', () => {
  it('maps access-denied server errors to upstream-4xx (non-retriable)', () => {
    const classified = classifyMysqlError({ errno: 1142, message: 'INSERT command denied' })
    expect(classified.kind).toBe('upstream-4xx')
    expect(classified.retriable).toBe(false)
  })

  it('maps connection-refused to network (retriable)', () => {
    const classified = classifyMysqlError(Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:3307'), { code: 'ECONNREFUSED' }))
    expect(classified.kind).toBe('network')
    expect(classified.retriable).toBe(true)
  })

  it.each([
    new Error('Query execution was interrupted, maximum statement execution time exceeded'),
    { code: 'ER_QUERY_TIMEOUT', message: 'private diagnostic' },
    { errno: 3024, message: 'private diagnostic' },
  ])('normalizes server deadlines to the client timeout contract', error => {
    expect(classifyMysqlError(error)).toMatchObject({
      kind: 'timeout', retriable: true, code: 'mysql-query-timeout', message: 'mysql-query-timeout',
    })
  })

  it('passes through MysqlConnectorError unchanged', () => {
    const original = new MysqlConnectorError('configuration', 'mysql-host-not-allowlisted')
    expect(classifyMysqlError(original)).toBe(original)
  })

  it('falls back to bad-response for unknown shapes', () => {
    expect(classifyMysqlError('weird').kind).toBe('bad-response')
  })
})

describe('MySQL deadline cleanup', () => {
  it.each(['server', 'client'])('discards the connection once for a %s deadline, then reuses the pool', async source => {
    const { executeReadonlyQuery } = await import('../../packages/boss-agent-connector-mysql/src/query.js')
    const config = {
      host: 'localhost', port: 3306, user: 'demo', database: 'retail',
      connectTimeoutMs: 1000, queryTimeoutMs: 100, maxRows: 10,
    }
    const plan = { statement: 'SELECT 1 AS v', params: [], timeoutMs: 100, maxRows: 10, ontologyVersion: 1 }
    const events: string[] = []
    let count = 0
    const pool = {
      async getConnection() {
        const id = ++count
        return {
          async query(sql: string) {
            if (sql.startsWith('SET ')) return []
            if (id === 2) return [[{ v: 1 }]]
            if (source === 'server') throw Object.assign(new Error('driver text'), { code: 'ER_QUERY_TIMEOUT' })
            return new Promise(() => {})
          },
          release() { events.push('released-' + id) },
          destroy() { events.push('destroyed-' + id) },
        }
      },
    } as unknown as Parameters<typeof executeReadonlyQuery>[0]
    await expect(executeReadonlyQuery(pool, config, plan)).rejects.toThrow('mysql-query-timeout')
    await expect(executeReadonlyQuery(pool, config, plan)).resolves.toMatchObject({ rows: [{ v: 1 }] })
    expect(events).toEqual(['destroyed-1', 'released-2'])
  })
})

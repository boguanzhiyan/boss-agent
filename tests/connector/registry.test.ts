import { describe, expect, it } from 'vitest'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import {
  ConnectorQueryError,
  ConnectorRegistry,
  createHttpAdapter,
  createSqliteAdapter,
  type ConnectorAdapter,
  type ControlledQueryPlan,
} from '@boss-agent/connector-core'

function makeAdapterStub(kind: ConnectorAdapter['kind'], queryResult: Record<string, unknown>[] = []): ConnectorAdapter {
  return {
    kind,
    async testConnection() {
      return { status: 'up', durationMs: 1 }
    },
    async executeQuery() {
      return { rows: queryResult, durationMs: 1, truncated: false }
    },
  }
}

describe('ConnectorRegistry', () => {
  it('registers adapters and exposes a read-only view', () => {
    const registry = new ConnectorRegistry()
    registry.register(makeAdapterStub('sqlite'))
    registry.register(makeAdapterStub('http'))
    expect(registry.kinds).toEqual(['sqlite', 'http'])
    expect(registry.adapter('sqlite')?.kind).toBe('sqlite')
    expect(registry.adapter('mysql')).toBeUndefined()
  })

  it('fails loud on duplicate kind registration instead of silent override', () => {
    const registry = new ConnectorRegistry()
    registry.register(makeAdapterStub('sqlite'))
    expect(() => registry.register(makeAdapterStub('sqlite'))).toThrowError(
      'connector-kind-already-registered:sqlite',
    )
  })

  it('freeze blocks further registration', () => {
    const registry = new ConnectorRegistry()
    registry.register(makeAdapterStub('sqlite'))
    registry.freeze()
    expect(() => registry.register(makeAdapterStub('http'))).toThrowError('connector-registry-frozen:http')
  })
})

describe('sqlite adapter (thin wrapper over @boss-agent/connector-sqlite)', () => {
  function makeDb(): { dbPath: string; root: string } {
    const root = mkdtempSync(join(tmpdir(), 'boss-agent-connector-core-'))
    const dbPath = join(root, 'test.db')
    const db = new DatabaseSync(dbPath)
    db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, name TEXT)')
    db.prepare('INSERT INTO t (name) VALUES (?)').run('alpha')
    db.prepare('INSERT INTO t (name) VALUES (?)').run('beta')
    db.close()
    return { dbPath, root }
  }

  const caller = { tenant: 't1', subject: 's1' }

  function plan(statement: string, params: ControlledQueryPlan['params'] = [], maxRows = 100): ControlledQueryPlan {
    return { statement, params, maxRows, timeoutMs: 5000 }
  }

  it('executes a bound readonly query and reports truncation', async () => {
    const { dbPath, root } = makeDb()
    const adapter = createSqliteAdapter({ allowedRoots: [root], dbPath })
    const result = await adapter.executeQuery(plan('SELECT * FROM t'), caller)
    expect(result.rows).toHaveLength(2)
    expect(result.truncated).toBe(false)
  })

  it('passes maxRows through and flags truncation', async () => {
    const { dbPath, root } = makeDb()
    const adapter = createSqliteAdapter({ allowedRoots: [root], dbPath })
    const result = await adapter.executeQuery(plan('SELECT * FROM t', [], 1), caller)
    expect(result.rows).toHaveLength(1)
    expect(result.truncated).toBe(true)
  })

  it('rejects missing caller (configuration, fail-closed)', async () => {
    const { dbPath, root } = makeDb()
    const adapter = createSqliteAdapter({ allowedRoots: [root], dbPath })
    await expect(adapter.executeQuery(plan('SELECT 1'), { tenant: '', subject: '' })).rejects.toThrowError(
      'connector-caller-required',
    )
  })

  it('rejects credential on file-backed source (fail-loud)', async () => {
    const { dbPath, root } = makeDb()
    const adapter = createSqliteAdapter({ allowedRoots: [root], dbPath })
    const health = await adapter.testConnection({}, 'leaked-secret')
    expect(health.status).toBe('down')
    expect(health.reason).toBe('configuration')
  })

  it('reports down with classified reason when dbPath is outside allowlist', async () => {
    const { dbPath, root } = makeDb()
    const adapter = createSqliteAdapter({ allowedRoots: [root], dbPath })
    const rogue = createSqliteAdapter({ allowedRoots: ['/nonexistent-root-xyz'], dbPath: '/etc/hosts' })
    const health = await rogue.testConnection({}, null)
    expect(health.status).toBe('down')
    expect(health.reason).toBe('configuration')
    void dbPath
  })

  it('rejects write statements via the underlying readonly guard', async () => {
    const { dbPath, root } = makeDb()
    const adapter = createSqliteAdapter({ allowedRoots: [root], dbPath })
    await expect(adapter.executeQuery(plan('DELETE FROM t'), caller)).rejects.toThrowError()
    await expect(adapter.executeQuery(plan('SELECT 1; DROP TABLE t'), caller)).rejects.toThrowError()
    // 表未被破坏（只读防线有效）
    const after = await adapter.executeQuery(plan('SELECT COUNT(*) AS n FROM t'), caller)
    expect(after.rows[0]).toMatchObject({ n: 2 })
  })

  it('testConnection reports up on a healthy database', async () => {
    const { dbPath, root } = makeDb()
    const adapter = createSqliteAdapter({ allowedRoots: [root], dbPath })
    const health = await adapter.testConnection({}, null)
    expect(health.status).toBe('up')
  })

  it('maps non-ConnectorQueryError to classified ConnectorQueryError on executeQuery', async () => {
    const { root } = makeDb()
    const adapter = createSqliteAdapter({ allowedRoots: [root], dbPath: '/nonexistent-file.db' })
    try {
      await adapter.executeQuery(plan('SELECT 1'), caller)
      expect.unreachable('should have thrown')
    } catch (error) {
      // 文件不存在 → ENOENT → configuration（连接配置错误，非瞬时网络故障，不可重试）
      expect(error).toBeInstanceOf(ConnectorQueryError)
      expect((error as ConnectorQueryError).kind).toBe('configuration')
      expect((error as ConnectorQueryError).retriable).toBe(false)
    }
  })
})

describe('http adapter (thin wrapper over ReadOnlyHttpClient)', () => {
  const caller = { tenant: 't1', subject: 's1' }

  it('rejects credential on the read-only HTTP adapter (fail-loud)', async () => {
    const adapter = createHttpAdapter({ allowlist: ['example.test'] })
    const health = await adapter.testConnection({ url: 'http://example.test/x' }, 'secret')
    expect(health.status).toBe('down')
    expect(health.reason).toBe('configuration')
  })

  it('reports down for non-allowlisted target instead of attempting connection', async () => {
    const adapter = createHttpAdapter({ allowlist: ['allowed.test'] })
    const health = await adapter.testConnection({ url: 'http://evil.test/x' }, null)
    expect(health.status).toBe('down')
    expect(health.reason).toBe('configuration')
  })

  it('executeQuery is explicitly unsupported for http (document-fetch semantics differ)', async () => {
    const adapter = createHttpAdapter({ allowlist: ['example.test'] })
    await expect(
      adapter.executeQuery({ statement: 'SELECT 1', params: [], maxRows: 10, timeoutMs: 1000 }, caller),
    ).rejects.toThrowError('http-adapter-query-not-supported')
  })
})

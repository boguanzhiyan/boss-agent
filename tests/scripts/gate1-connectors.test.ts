import { createServer, type Server } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { analyzeRows, executeSqliteReadonly, readOnlyJson, resolveHttpTarget } from '../../scripts/lib/gate1-connectors.mjs'

const cleanup: Array<() => Promise<void>> = []

afterEach(async () => {
  await Promise.all(cleanup.splice(0).map(fn => fn()))
})

async function httpFixture() {
  let privateTargetAttempts = 0
  const server: Server = createServer((request, response) => {
    if (request.url === '/redirect') {
      response.writeHead(302, { location: '/data' })
      response.end()
    } else if (request.url === '/evil-redirect') {
      response.writeHead(302, { location: 'http://169.254.169.254/latest' })
      response.end()
    } else if (request.url === '/data') {
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ rows: [{ amount: 10 }, { amount: 20 }, { amount: 30 }] }))
    } else {
      privateTargetAttempts += 1
      response.writeHead(404)
      response.end()
    }
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as { port: number }).port
  cleanup.push(async () => new Promise<void>(resolve => server.close(() => resolve())))
  return { url: `http://127.0.0.1:${port}`, attempts: () => privateTargetAttempts }
}

describe('Gate 1 read-only HTTP and database connectors', () => {
  it('rechecks every redirect, pins DNS and returns traceable analysis', async () => {
    const server = await httpFixture()
    const result = await readOnlyJson(`${server.url}/redirect`, { allowlist: ['127.0.0.1'], allowPrivate: true })
    expect(result.data.rows).toHaveLength(3)
    expect(result.redirects).toBe(1)
    expect(result.pinnedAddress).toBe('127.0.0.1')
    const analysis = analyzeRows(result.data.rows, 'amount', { connectionId: 'erp-test', toolCallId: 'call-1' })
    expect(analysis).toMatchObject({ sum: 60, average: 20, trend: 20, provenance: { connectionId: 'erp-test', rowCount: 3 } })
    await expect(readOnlyJson(`${server.url}/evil-redirect`, { allowlist: ['127.0.0.1'], allowPrivate: true }))
      .rejects.toThrow('http-target-not-allowlisted')
    expect(server.attempts()).toBe(0)
  })

  it('rejects non-allowlisted hosts and rebinding to private addresses before connecting', async () => {
    await expect(resolveHttpTarget('http://example.test/data', { allowlist: ['other.test'] }))
      .rejects.toThrow('http-target-not-allowlisted')
    await expect(resolveHttpTarget('http://example.test/data', {
      allowlist: ['example.test'],
      lookup: async () => [{ address: '127.0.0.1', family: 4 }],
    })).rejects.toThrow('http-private-address-denied')
    for (const address of ['::ffff:127.0.0.1', '::', '::1', 'fe80::1', 'ff02::1', '2001:db8::1', '2002::1']) {
      await expect(resolveHttpTarget('http://example.test/data', {
        allowlist: ['example.test'],
        lookup: async () => [{ address, family: 6 }],
      })).rejects.toThrow('http-private-address-denied')
    }
    for (const address of ['8.8.8.8', '::ffff:8.8.8.8', '2606:4700:4700::1111']) {
      await expect(resolveHttpTarget('http://example.test/data', {
        allowlist: ['example.test'],
        lookup: async () => [{ address, family: address.includes(':') ? 6 : 4 }],
      })).resolves.toMatchObject({ address })
    }
  })

  it('executes only one read-only SELECT and blocks writes and side-effect functions', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'boss-agent-gate1-sql-'))
    cleanup.push(async () => rm(directory, { recursive: true, force: true }))
    const path = join(directory, 'source.db')
    const db = new DatabaseSync(path)
    db.exec('CREATE TABLE metrics(amount INTEGER); INSERT INTO metrics VALUES (10),(20)')
    db.close()
    expect(executeSqliteReadonly(path, 'SELECT amount FROM metrics ORDER BY amount')).toEqual([{ amount: 10 }, { amount: 20 }])
    expect(() => executeSqliteReadonly(path, 'DELETE FROM metrics')).toThrow('sql-select-required')
    expect(() => executeSqliteReadonly(path, 'SELECT * FROM metrics; DELETE FROM metrics')).toThrow('sql-single-statement-required')
    expect(() => executeSqliteReadonly(path, "SELECT writefile('/tmp/pwned', 'x')")).toThrow('sql-side-effect-function-denied')
    expect(() => executeSqliteReadonly(path, 'SELECT load_extension("x")')).toThrow('sql-side-effect-function-denied')
  })
})

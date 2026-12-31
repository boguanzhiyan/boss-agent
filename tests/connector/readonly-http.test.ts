import { createServer, type Server } from 'node:http'
import { afterEach, describe, expect, it } from 'vitest'
import { ReadOnlyHttpClient, resolveReadOnlyTarget } from '@boss-agent/connector-http'

const servers: Server[] = []

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))))
})

async function fixture() {
  let authorization = ''
  let privateAttempts = 0
  const server = createServer((request, response) => {
    authorization = request.headers.authorization ?? ''
    if (request.url === '/redirect') {
      response.writeHead(302, { location: '/data' }).end()
    } else if (request.url === '/evil-redirect') {
      response.writeHead(302, { location: 'http://169.254.169.254/latest' }).end()
    } else if (request.url === '/slow') {
      setTimeout(() => response.writeHead(200, { 'content-type': 'application/json' }).end('{"rows":[]}'), 100)
    } else if (request.url === '/data') {
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ rows: [{ amount: 10 }, { amount: 20 }] }))
    } else {
      privateAttempts += 1
      response.writeHead(404).end()
    }
  })
  servers.push(server)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as { port: number }).port
  return {
    url: `http://127.0.0.1:${port}`,
    authorization: () => authorization,
    privateAttempts: () => privateAttempts,
  }
}

describe('ReadOnlyHttpClient', () => {
  it('pins DNS, rechecks redirects and preserves same-origin authentication only', async () => {
    const server = await fixture()
    const client = new ReadOnlyHttpClient({ allowlist: ['127.0.0.1'], allowPrivate: true })
    const result = await client.getJson<{ rows: unknown[] }>(`${server.url}/redirect`, {
      headers: { authorization: 'Bearer synthetic-secret' },
    })
    expect(result.data.rows).toHaveLength(2)
    expect(result.redirects).toBe(1)
    expect(result.pinnedAddress).toBe('127.0.0.1')
    expect(server.authorization()).toBe('Bearer synthetic-secret')
    await expect(client.getJson(`${server.url}/evil-redirect`, {
      headers: { authorization: 'Bearer synthetic-secret' },
    })).rejects.toThrow('http-target-not-allowlisted')
    expect(server.privateAttempts()).toBe(0)
  })

  it('rejects private DNS rebinding, userinfo and secret query parameters before connecting', async () => {
    await expect(resolveReadOnlyTarget('http://example.test/data', { allowlist: ['other.test'] }))
      .rejects.toThrow('http-target-not-allowlisted')
    for (const address of ['127.0.0.1', '::ffff:127.0.0.1', '::', '::1', 'fe80::1', 'ff02::1', '2001:db8::1', '2002::1']) {
      await expect(resolveReadOnlyTarget('http://example.test/data', {
        allowlist: ['example.test'],
        lookup: async () => [{ address, family: address.includes(':') ? 6 : 4 }],
      })).rejects.toThrow('http-private-address-denied')
    }
    for (const address of ['8.8.8.8', '::ffff:8.8.8.8', '2606:4700:4700::1111']) {
      await expect(resolveReadOnlyTarget('http://example.test/data', {
        allowlist: ['example.test'],
        lookup: async () => [{ address, family: address.includes(':') ? 6 : 4 }],
      })).resolves.toMatchObject({ address })
    }
    await expect(resolveReadOnlyTarget('http://user:pass@example.test/data', { allowlist: ['example.test'] }))
      .rejects.toThrow('http-url-secret-or-fragment-denied')
    await expect(resolveReadOnlyTarget('https://example.test/data?token=secret', { allowlist: ['example.test'] }))
      .rejects.toThrow('http-query-secret-denied')
  })

  it('times out without silently retrying', async () => {
    const server = await fixture()
    const client = new ReadOnlyHttpClient({ allowlist: ['127.0.0.1'], allowPrivate: true, timeoutMs: 10 })
    await expect(client.getJson(`${server.url}/slow`)).rejects.toThrow('http-read-timeout')
  })
})

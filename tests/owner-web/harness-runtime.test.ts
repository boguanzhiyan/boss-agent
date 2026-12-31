import { createServer, type Server } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { CredentialVault } from '@boss-agent/credential-vault'
import { VaultedHarnessRuntime } from '@boss-agent/owner-web'
import { FakeKms } from '../helpers/fake-kms.js'

const servers: Server[] = []
const directories: string[] = []
const vaults: CredentialVault[] = []

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))))
  while (vaults.length) vaults.pop()!.close()
  while (directories.length) rmSync(directories.pop()!, { recursive: true, force: true })
})

describe('VaultedHarnessRuntime', () => {
  it('uses the vaulted cookie only on loopback and preserves native RPC method paths', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'boss-agent-harness-runtime-'))
    directories.push(directory)
    let cookie = ''
    let host = ''
    const server = createServer((request, response) => {
      cookie = String(request.headers.cookie ?? '')
      host = String(request.headers.host ?? '')
      if (request.url === '/api/settings/describe' && request.method === 'POST') {
        const chunks: Buffer[] = []
        request.on('data', (chunk: Buffer) => chunks.push(chunk))
        request.on('end', () => {
          const rpcId = (JSON.parse(Buffer.concat(chunks).toString('utf8')) as { rpcId?: string }).rpcId
          response.writeHead(200, { 'content-type': 'application/json' })
          response.end(JSON.stringify({
            type: 'server-response',
            rpcId,
            result: { ok: true, value: { settings: { profile: 'owner-v1' } } },
          }))
        })
        return
      }
      if (request.url === '/' && request.method === 'GET') {
        response.writeHead(200, {
          'content-type': 'text/html',
          'set-cookie': 'dsh-auth=must-not-reach-browser; HttpOnly',
        })
        response.end('<html>native</html>')
        return
      }
      response.writeHead(404).end()
    })
    servers.push(server)
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const port = (server.address() as { port: number }).port
    const authority = `127.0.0.1:${port}`
    const binding = {
      domain: 'harness-bridge' as const,
      tenantId: 'system', runtimeId: 'shared-runtime', credentialRef: 'runtime:bridge',
      runtimeGeneration: 'generation-1', authority,
      profileVersion: 'owner-v1', harnessCommit: '46a7f68',
    }
    const vault = CredentialVault.open(join(directory, 'harness-credentials.db'), new FakeKms(), 'harness-bridge')
    vaults.push(vault)
    await vault.put(binding, 'dsh-auth=synthetic-harness-cookie')
    const runtime = new VaultedHarnessRuntime(directory, vault, {
      runtimeGeneration: binding.runtimeGeneration, authority,
      profileVersion: binding.profileVersion, harnessCommit: binding.harnessCommit,
    }, { tenantId: 'system', runtimeId: 'shared-runtime', credentialRef: 'runtime:bridge' })
    const result = await runtime.rpc<{ settings: { profile: string } }>('settings/describe', {})
    expect(result).toEqual({ httpStatus: 200, value: { settings: { profile: 'owner-v1' } } })
    expect(cookie).toBe('dsh-auth=synthetic-harness-cookie')
    expect(host).toBe(authority)
    const raw = await runtime.rawRpc('/api/settings/describe', {
      type: 'client-request', rpcId: 'browser-call-1', method: 'settings/describe',
      payload: { args: {} },
    })
    expect(JSON.parse(raw.body.toString('utf8'))).toMatchObject({
      type: 'server-response', rpcId: 'browser-call-1',
    })
    const native = await runtime.native('/')
    expect(native.body.toString()).toBe('<html>native</html>')
    expect(native).not.toHaveProperty('setCookie')
    await expect(runtime.native('/?token=one-time-secret')).rejects.toThrow('harness-native-path-denied')
    await expect(runtime.rpc('../settings/describe', {})).rejects.toThrow('harness-rpc-method-denied')
  })

  it.each([
    {
      id: 'TEST-OMU-107', label: 'rpc',
      call: (runtime: VaultedHarnessRuntime, guard: () => void) => runtime.rpc('settings/describe', {}, guard),
    },
    {
      id: 'TEST-OMU-107', label: 'rawRpc',
      call: (runtime: VaultedHarnessRuntime, guard: () => void) => runtime.rawRpc('/api/settings/describe', {
        type: 'client-request', rpcId: 'race-rpc', method: 'settings/describe', payload: { args: {} },
      }, guard),
    },
    {
      id: 'TEST-OMU-107', label: 'native',
      call: (runtime: VaultedHarnessRuntime, guard: () => void) => runtime.native('/', guard),
    },
    {
      id: 'TEST-OMU-110', label: 'bridgeCookie',
      call: (runtime: VaultedHarnessRuntime, guard: () => void) => runtime.bridgeCookie(guard),
    },
    {
      id: 'TEST-OMU-110', label: 'openNativeEventStream',
      call: (runtime: VaultedHarnessRuntime, guard: () => void) =>
        runtime.openNativeEventStream('/plugins/events', guard),
    },
  ])('$id: $label 在凭据 await 后、upstream 创建前执行 Principal guard', async ({ label, call }) => {
    const directory = mkdtempSync(join(tmpdir(), `boss-agent-harness-${label}-`))
    directories.push(directory)
    let upstreamRequests = 0
    const server = createServer((_request, response) => {
      upstreamRequests += 1
      response.writeHead(200, { 'content-type': 'application/json' }).end('{}')
    })
    servers.push(server)
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const port = (server.address() as { port: number }).port
    const authority = `127.0.0.1:${port}`
    let releaseCredential!: (cookie: string) => void
    const credentialRead = new Promise<string>((resolve) => { releaseCredential = resolve })
    const events: string[] = []
    const get = vi.fn(async () => {
      events.push('vault-start')
      const cookie = await credentialRead
      events.push('vault-resolved')
      return cookie
    })
    const vault = { get } as unknown as CredentialVault
    const runtime = new VaultedHarnessRuntime(directory, vault, {
      runtimeGeneration: 'generation-race', authority,
      profileVersion: 'owner-v1', harnessCommit: '46a7f68',
    }, { tenantId: 'tenant-a', runtimeId: 'runtime-a', credentialRef: 'runtime:bridge' })
    const beforeForward = () => {
      events.push('guard')
      throw new Error('owner-current-principal-required')
    }
    const rejection = expect(call(runtime, beforeForward)).rejects.toThrow('owner-current-principal-required')
    await vi.waitFor(() => expect(get).toHaveBeenCalledTimes(1))
    releaseCredential('dsh-auth=synthetic')
    await rejection
    expect(events).toEqual(['vault-start', 'vault-resolved', 'guard'])
    expect(upstreamRequests).toBe(0)
  })
})

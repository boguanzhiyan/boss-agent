import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { HARNESS_COMMIT } from './gate0-spike-lib.mjs'
import { freePort, httpRequest, remote, startWeb, stopWeb } from './gate0-web.mjs'

export class Gate1HarnessRuntime {
  constructor(root, home, vault, options = {}) {
    this.root = root
    this.home = home
    this.vault = vault
    this.runtimeId = options.runtimeId ?? 'shared-web-runtime'
    this.credentialTenant = options.credentialTenant ?? 'system'
    this.profileVersion = options.profileVersion ?? 'gate1-shared-web-v1'
    this.exchangeCount = 0
  }

  binding(generation = this.generation) {
    return {
      domain: 'harness-bridge',
      tenantId: this.credentialTenant,
      runtimeId: this.runtimeId,
      credentialRef: `runtime:${this.runtimeId}:bridge`,
      runtimeGeneration: generation,
      authority: this.authority,
      profileVersion: this.profileVersion,
      harnessCommit: HARNESS_COMMIT,
    }
  }

  async start() {
    if (this.running) throw new Error('runtime-already-running')
    this.port = await freePort()
    this.running = await startWeb(this.root, this.home, this.port)
    const launchUrl = new URL(this.running.launchUrl)
    const token = launchUrl.searchParams.get('token')
    if (!token) throw new Error('runtime-token-missing')
    const exchange = await httpRequest(this.port, launchUrl.host, `${launchUrl.pathname}${launchUrl.search}`)
    const header = exchange.headers['set-cookie']
    const setCookie = Array.isArray(header) ? header[0] : header
    if (exchange.status !== 303 || !setCookie) throw new Error('runtime-token-exchange-failed')
    this.exchangeCount += 1
    this.generation = randomUUID()
    this.authority = launchUrl.host
    this.vault.put(this.binding(), setCookie.split(';', 1)[0])
    return this.metadata()
  }

  metadata() {
    return {
      pid: this.running?.child.pid ?? null,
      port: this.port,
      authority: this.authority,
      runtimeGeneration: this.generation,
      exchangeCount: this.exchangeCount,
      home: this.home,
    }
  }

  cookie() {
    return this.vault.get(this.binding(), {
      service: 'boss-agent-gateway',
      tenantId: this.credentialTenant,
      runtimeId: this.runtimeId,
    })
  }

  async rpc(method, args, options = {}) {
    return remote(this.port, this.authority, this.cookie(), method, args, options)
  }

  async stop() {
    await stopWeb(this.running)
    this.running = undefined
  }

  async restart() {
    const previous = this.metadata()
    const oldCookie = this.cookie()
    await this.stop()
    await this.start()
    return { previous, current: this.metadata(), oldCookie }
  }

  sessionPath(...parts) {
    return join(this.home, ...parts)
  }
}

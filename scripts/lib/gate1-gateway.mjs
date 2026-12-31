import { createHash, randomBytes } from 'node:crypto'
import { createServer } from 'node:http'
import { BossAgentStorage } from '@boss-agent/storage'
import { httpRequest } from './gate0-web.mjs'
import { Gate1SessionAdapter } from './gate1-session-adapter.mjs'

const allowlist = new Set([
  'settings/describe',
  'agentPresets/list',
  'session/create',
  'session/list',
  'session/reconcile',
  'session/replace-recovered',
  'session/resume',
  'skills/list',
])

function hash(value) {
  return createHash('sha256').update(value).digest('hex')
}

function parseCookies(header = '') {
  return Object.fromEntries(header.split(';').map(part => part.trim().split('=', 2)).filter(([key, value]) => key && value))
}

async function bodyJson(request) {
  const chunks = []
  let size = 0
  for await (const chunk of request) {
    size += chunk.length
    if (size > 1024 * 1024) throw new Error('request-too-large')
    chunks.push(chunk)
  }
  if (chunks.length === 0) return {}
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

function send(response, status, body, headers = {}) {
  const payload = body === undefined ? '' : JSON.stringify(body)
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    ...payload ? { 'content-length': Buffer.byteLength(payload) } : {},
    ...headers,
  })
  response.end(payload)
}

export class Gate1Gateway {
  constructor(storage, runtime, options = {}) {
    this.storage = storage
    this.runtime = runtime
    this.host = options.host ?? '127.0.0.1'
    this.mount = options.mount ? `/${String(options.mount).replace(/^\/+|\/+$/gu, '')}` : ''
    this.ui = options.ui
    this.authenticator = options.authenticator
    this.storage.exec(`
      CREATE TABLE IF NOT EXISTS gate1_login_sessions (
        token_hash TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        role TEXT NOT NULL,
        csrf_hash TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS gate1_employee_sessions (
        harness_session_id TEXT PRIMARY KEY,
        employee_session_id TEXT NOT NULL UNIQUE,
        tenant_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        employee_definition_id TEXT NOT NULL,
        employee_definition_version INTEGER NOT NULL,
        runtime_generation TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS gate1_rpc_audit (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        tenant_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        method TEXT NOT NULL,
        session_id TEXT,
        outcome TEXT NOT NULL,
        reason TEXT,
        created_at TEXT NOT NULL
      );
    `)
    this.sessions = options.sessionAdapter ?? new Gate1SessionAdapter(storage, runtime, options.session)
  }

  static open(dbPath, runtime, options) {
    return new Gate1Gateway(BossAgentStorage.open(dbPath), runtime, options)
  }

  async listen() {
    this.server = createServer((request, response) => {
      this.handle(request, response).catch(error => {
        const code = error instanceof Error ? error.message : String(error)
        const denied = [
          'session-ownership-denied',
          'runtime-generation-fenced',
          'capability-ticket-binding-denied',
          'capability-ticket-replayed',
          'capability-ticket-expired',
        ].includes(code)
        send(response, code === 'harness-session-recovery-required' ? 409 : denied ? 403 : 400,
          { error: { code } })
      })
    })
    await new Promise((resolve, reject) => {
      this.server.once('error', reject)
      this.server.listen(0, this.host, resolve)
    })
    this.port = this.server.address().port
    this.origin = `http://${this.host}:${this.port}`
    return this.origin
  }

  principal(request) {
    const token = parseCookies(request.headers.cookie)['boss-agent-session']
    if (!token) return undefined
    return this.storage.prepare('SELECT * FROM gate1_login_sessions WHERE token_hash=?').get(hash(token))
  }

  audit(principal, method, sessionId, outcome, reason = null) {
    this.storage.prepare(`
      INSERT INTO gate1_rpc_audit (tenant_id,user_id,method,session_id,outcome,reason,created_at)
      VALUES (?,?,?,?,?,?,?)
    `).run(principal?.tenant_id ?? 'unknown', principal?.user_id ?? 'unknown', method,
      sessionId, outcome, reason, new Date().toISOString())
  }

  async handle(request, response) {
    const url = new URL(request.url, this.origin)
    if (this.mount && url.pathname !== this.mount && !url.pathname.startsWith(`${this.mount}/`)) {
      send(response, 404, { error: { code: 'mount-not-found' } })
      return
    }
    const pathname = this.mount ? url.pathname.slice(this.mount.length) || '/' : url.pathname
    if (request.headers.host !== `${this.host}:${this.port}`) {
      send(response, 403, { error: { code: 'host-denied' } })
      return
    }
    if (request.headers.origin && request.headers.origin !== this.origin) {
      send(response, 403, { error: { code: 'origin-denied' } })
      return
    }
    if (pathname === '/login' && request.method === 'POST') {
      const input = await bodyJson(request)
      if (!input.tenantId || !input.userId || typeof input.password !== 'string') {
        send(response, 400, { error: { code: 'login-input-invalid' } })
        return
      }
      if (!this.authenticator?.login) {
        send(response, 503, { error: { code: 'boss-agent-authenticator-not-configured' } })
        return
      }
      let authenticated
      try {
        authenticated = await this.authenticator.login(input.tenantId, input.userId, input.password)
      } catch (error) {
        send(response, 401, { error: { code: error instanceof Error ? error.message : String(error) } })
        return
      }
      const authenticatedPrincipal = authenticated.principal
      const token = randomBytes(32).toString('base64url')
      const csrf = randomBytes(32).toString('base64url')
      this.storage.prepare(`
        INSERT INTO gate1_login_sessions (token_hash,tenant_id,user_id,role,csrf_hash,created_at)
        VALUES (?,?,?,?,?,?)
      `).run(hash(token), authenticatedPrincipal.tenantId, authenticatedPrincipal.userId, authenticatedPrincipal.role, hash(csrf), new Date().toISOString())
      send(response, 200, { ...authenticatedPrincipal, csrf, passwordChangeRequired: authenticated.passwordChangeRequired }, {
        'set-cookie': `boss-agent-session=${token}; HttpOnly; SameSite=Strict; Path=/`,
      })
      return
    }
    const principal = this.principal(request)
    if (!principal) {
      send(response, 401, { error: { code: 'boss-agent-login-required' } })
      return
    }
    if (pathname === '/logout' && request.method === 'POST') {
      const token = parseCookies(request.headers.cookie)['boss-agent-session']
      this.storage.prepare('DELETE FROM gate1_login_sessions WHERE token_hash=?').run(hash(token))
      send(response, 200, { loggedOut: true }, { 'set-cookie': 'boss-agent-session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0' })
      return
    }
    if (pathname === '/__gate1/owner-slot.js' && request.method === 'GET') {
      if (!this.ui?.script) {
        send(response, 404, { error: { code: 'owner-slot-not-configured' } })
        return
      }
      this.sendNative(response, 200, this.ui.script, 'text/javascript; charset=utf-8')
      return
    }
    if (request.method === 'GET') {
      if (url.searchParams.has('token')) {
        send(response, 403, { error: { code: 'harness-token-exchange-denied' } })
        return
      }
      await this.proxyNative(response, `${pathname}${url.search}`, pathname === '/')
      return
    }
    if (!pathname.startsWith('/api/') || request.method !== 'POST') {
      send(response, 404, { error: { code: 'not-found' } })
      return
    }
    if (this.authenticator?.assertPrincipal) {
      await this.authenticator.assertPrincipal({
        tenantId: principal.tenant_id, userId: principal.user_id, role: principal.role,
      })
    }
    if (request.headers['sec-fetch-site'] === 'cross-site') {
      this.audit(principal, 'cross-site', null, 'denied', 'cross-site-denied')
      send(response, 403, { error: { code: 'cross-site-denied' } })
      return
    }
    const method = decodeURIComponent(pathname.slice('/api/'.length))
    const input = await bodyJson(request)
    const csrf = input.csrf ?? request.headers['x-boss-agent-csrf']
    if (principal.csrf_hash !== hash(String(csrf ?? ''))) {
      this.audit(principal, method, null, 'denied', 'csrf-invalid')
      send(response, 403, { error: { code: 'csrf-invalid' } })
      return
    }
    if (principal.role !== 'owner') {
      this.audit(principal, method, null, 'denied', 'rpc-not-allowed')
      send(response, 403, { error: { code: 'rpc-not-allowed' } })
      return
    }
    const args = input.payload?.args ?? input.args ?? {}
    const sessionId = args.request?.sessionId ?? args.sessionId ?? null
    if (method === 'boss-agent/context/issue') {
      const issued = this.sessions.issueCapabilityTicket(principal, args)
      this.audit(principal, method, args.employeeSessionId, 'allowed')
      send(response, 200, { result: { ok: true, value: issued } })
      return
    }
    if (method === 'boss-agent/context/authorize') {
      const authorized = this.sessions.authorizeCapabilityTicket(principal, args)
      this.audit(principal, method, args.employeeSessionId, 'allowed')
      send(response, 200, { result: { ok: true, value: authorized } })
      return
    }
    if (method === 'boss-agent/business-recovery') {
      const tasks = this.sessions.recoverBusinessTasks(principal, args.employeeSessionId)
      this.audit(principal, method, args.employeeSessionId, 'allowed')
      send(response, 200, { result: { ok: true, value: { tasks } } })
      return
    }
    if (!allowlist.has(method)) {
      this.audit(principal, method, null, 'denied', 'rpc-not-allowed')
      send(response, 403, { error: { code: 'rpc-not-allowed' } })
      return
    }
    if (method === 'session/create') {
      const created = await this.sessions.createSession(principal, args)
      this.audit(principal, method, created.sessionId, 'allowed')
      send(response, 200, { result: { ok: true, value: created } })
      return
    }
    if (method === 'session/list') {
      const sessions = this.sessions.listSessions(principal)
      this.audit(principal, method, null, 'allowed')
      send(response, 200, { result: { ok: true, value: { sessions } } })
      return
    }
    if (method === 'session/reconcile') {
      const reconciled = await this.sessions.reconcileSession(principal, args.employeeSessionId ?? sessionId)
      this.audit(principal, method, reconciled.mapping.sessionId, 'allowed')
      send(response, 200, { result: { ok: true, value: reconciled } })
      return
    }
    if (method === 'session/replace-recovered') {
      const replaced = await this.sessions.replaceRecoveredSession(principal, args.employeeSessionId)
      this.audit(principal, method, replaced.sessionId, 'allowed', 'explicit-recovery-replacement')
      send(response, 200, { result: { ok: true, value: replaced } })
      return
    }
    if (method === 'session/resume') {
      const resumed = await this.sessions.resumeSession(principal, sessionId)
      this.audit(principal, method, resumed.mapping.sessionId, 'allowed')
      send(response, 200, { result: { ok: true, value: resumed } })
      return
    }
    if (['session/resume', 'skills/list'].includes(method)) {
      this.sessions.assertCurrentSession(principal, sessionId)
    }
    const result = await this.runtime.rpc(method, args)
    const succeeded = result.httpStatus === 200 && !result.errorCode
    this.audit(principal, method, sessionId, succeeded ? 'allowed' : 'denied', result.errorCode)
    send(response, succeeded ? 200 : 403, succeeded
      ? { result: { ok: true, value: result.value } }
      : { result: { ok: false, error: { code: result.errorCode ?? 'harness-rpc-denied' } } })
  }

  sendNative(response, status, body, contentType) {
    const payload = Buffer.from(body)
    response.writeHead(status, {
      'content-type': contentType,
      'cache-control': 'no-store',
      'content-length': payload.length,
    })
    response.end(payload)
  }

  async proxyNative(response, pathname, injectOwnerSlot) {
    const upstream = await httpRequest(this.runtime.port, this.runtime.authority, pathname, {
      cookie: this.runtime.cookie(),
    })
    const contentType = String(upstream.headers['content-type'] ?? 'application/octet-stream')
    if (injectOwnerSlot && upstream.status === 200 && contentType.includes('text/html') && this.ui?.slotHtml) {
      const injection = `${this.ui.slotHtml}<script type="module" src="${this.mount}/__gate1/owner-slot.js"></script>`
      const mountedHtml = this.mount
        ? upstream.body.replace(/(src|href)="\/(?!\/)/gu, `$1="${this.mount}/`)
        : upstream.body
      const html = mountedHtml.includes('</body>')
        ? mountedHtml.replace('</body>', `${injection}</body>`)
        : `${mountedHtml}${injection}`
      this.sendNative(response, 200, html, contentType)
      return
    }
    this.sendNative(response, upstream.status, upstream.body, contentType)
  }

  async restart() {
    const generation = this.runtime.generation
    const pid = this.runtime.running?.child.pid
    await this.closeServer()
    await this.listen()
    return { generationUnchanged: generation === this.runtime.generation, pidUnchanged: pid === this.runtime.running?.child.pid }
  }

  async closeServer() {
    if (!this.server) return
    await new Promise(resolve => this.server.close(resolve))
    this.server = undefined
  }

  async close() {
    await this.closeServer()
    this.storage.close()
  }
}

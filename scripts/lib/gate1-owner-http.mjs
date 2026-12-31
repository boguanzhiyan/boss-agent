import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { Gate1Gateway } from './gate1-gateway.mjs'

function hash(value) {
  return createHash('sha256').update(value).digest('hex')
}

async function bodyJson(request) {
  const chunks = []
  let size = 0
  for await (const chunk of request) {
    size += chunk.length
    if (size > 1024 * 1024) throw new Error('request-too-large')
    chunks.push(chunk)
  }
  return chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}
}

function send(response, status, body, headers = {}) {
  const payload = JSON.stringify(body)
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(payload),
    ...headers,
  })
  response.end(payload)
}

export class Gate1OwnerGateway extends Gate1Gateway {
  constructor(domain, runtime, options = {}) {
    super(domain.storage, runtime, {
      ...options,
      authenticator: options.authenticator ?? {
        login: (tenantId, userId, password) => domain.login(tenantId, userId, password),
        assertPrincipal: principal => domain.assertCurrentPrincipal(principal),
      },
    })
    this.domain = domain
  }

  principalValue(principal) {
    return { tenantId: principal.tenant_id, userId: principal.user_id, role: principal.role }
  }

  async login(request, response) {
    const input = await bodyJson(request)
    const authenticated = this.domain.login(input.tenantId, input.userId, input.password)
    const token = randomBytes(32).toString('base64url')
    const csrf = randomBytes(32).toString('base64url')
    const principal = authenticated.principal
    this.storage.prepare(`
      INSERT INTO gate1_login_sessions (token_hash,tenant_id,user_id,role,csrf_hash,created_at)
      VALUES (?,?,?,?,?,?)
    `).run(hash(token), principal.tenantId, principal.userId, principal.role, hash(csrf), new Date().toISOString())
    send(response, 200, { ...principal, csrf, passwordChangeRequired: authenticated.passwordChangeRequired }, {
      'set-cookie': `boss-agent-session=${token}; HttpOnly; SameSite=Strict; Path=/`,
    })
  }

  async dispatch(principal, method, args) {
    const owner = this.principalValue(principal)
    if (method === 'password/change') {
      return this.domain.changePassword(owner.tenantId, owner.userId, args.currentPassword, args.nextPassword)
    }
    this.domain.assertOwner(owner)
    switch (method) {
      case 'connection/create': return this.domain.createConnection(owner, args)
      case 'connection/test': return this.domain.testConnection(owner, args.connectionId)
      case 'connection/enable': return this.domain.enableConnection(owner, args)
      case 'employee/create': return this.domain.createEmployee(owner, args)
      case 'employee/publish': return this.domain.publishEmployee(owner, args)
      case 'employee/bind': return this.domain.bindConnection(owner, args)
      case 'employee/project': return this.sessions.projectDefaultEmployee(owner, args)
      case 'authorization/grant': return this.domain.grantAuthorization(owner, args)
      case 'confirmation/request': return this.domain.requestConfirmation(owner, args)
      case 'confirmation/approve': return this.domain.approveConfirmation(owner, args.confirmationId, args.nonce)
      case 'analysis/execute': {
        const session = this.sessions.assertCurrentSession(owner, args.employeeSessionId)
        return this.domain.executeAnalysis({
          principal: owner,
          employeeId: session.employee_definition_id,
          employeeVersion: session.employee_definition_version,
          employeeSessionId: session.employee_session_id,
          turnRequestId: randomUUID(),
          runtimeCallId: randomUUID(),
          runtimeGeneration: this.runtime.generation,
          connectionId: args.connectionId,
          scope: args.scope,
        })
      }
      default: throw new Error('owner-rpc-not-allowed')
    }
  }

  async handle(request, response) {
    const url = new URL(request.url, this.origin)
    const pathname = this.mount ? url.pathname.slice(this.mount.length) || '/' : url.pathname
    const ownerPath = pathname.startsWith('/api/boss-agent/owner/')
    if (pathname !== '/login' && !ownerPath) return super.handle(request, response)
    if (this.mount && url.pathname !== this.mount && !url.pathname.startsWith(`${this.mount}/`)) {
      send(response, 404, { error: { code: 'mount-not-found' } })
      return
    }
    if (request.headers.host !== `${this.host}:${this.port}`) {
      send(response, 403, { error: { code: 'host-denied' } })
      return
    }
    if (request.headers.origin && request.headers.origin !== this.origin) {
      send(response, 403, { error: { code: 'origin-denied' } })
      return
    }
    if (pathname === '/login' && request.method === 'POST') {
      try {
        await this.login(request, response)
      } catch (error) {
        send(response, 401, { error: { code: error instanceof Error ? error.message : String(error) } })
      }
      return
    }
    const principal = this.principal(request)
    if (!principal) {
      send(response, 401, { error: { code: 'boss-agent-login-required' } })
      return
    }
    const method = decodeURIComponent(pathname.slice('/api/boss-agent/owner/'.length))
    try {
      if (request.method !== 'POST' || request.headers['sec-fetch-site'] === 'cross-site' || principal.role !== 'owner') {
        throw new Error('owner-rpc-not-allowed')
      }
      const input = await bodyJson(request)
      const csrf = input.csrf ?? request.headers['x-boss-agent-csrf']
      if (principal.csrf_hash !== hash(String(csrf ?? ''))) throw new Error('csrf-invalid')
      const args = input.payload?.args ?? input.args ?? {}
      const value = await this.dispatch(principal, method, args)
      this.audit(principal, `boss-agent/owner/${method}`, args.employeeSessionId ?? null, 'allowed')
      send(response, 200, { result: { ok: true, value } })
    } catch (error) {
      const code = error instanceof Error ? error.message : String(error)
      this.audit(principal, `boss-agent/owner/${method}`, null, 'denied', code)
      send(response, ['owner-rpc-not-allowed', 'csrf-invalid', 'current-authorization-denied'].includes(code) ? 403 : 400,
        { error: { code } })
    }
  }
}

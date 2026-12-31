import { describe, expect, it } from 'vitest'
import { AuthenticationError } from '@boss-agent/authn'
import { ConnectorError } from '@boss-agent/connector-http'
import { ConnectorContextError } from '@boss-agent/domain-supply-chain'
import {
  AuditUnavailableError,
  denyToHttp,
  errorToHttp,
  InvalidArgumentsError,
} from '@boss-agent/capability-api/lib/error-map.js'
import type { HttpCallMeta } from '@boss-agent/connector-http'

const meta: HttpCallMeta = {
  connector: 'c',
  outcome: 'http_error',
  httpStatus: 503,
  durationMs: 1,
  attempts: 3,
  retried: true,
  attemptsLog: [],
}

describe('error-map', () => {
  it('AuthenticationError → 401 + WWW-Authenticate', () => {
    const mapped = errorToHttp(new AuthenticationError('bad-signature', 'x'))
    expect(mapped.status).toBe(401)
    expect(mapped.code).toBe('bad-signature')
    expect(mapped.headers?.['WWW-Authenticate']).toContain('bad-signature')
  })

  it('deny：missing-identity → 401，其余 → 403', () => {
    expect(denyToHttp('missing-identity').status).toBe(401)
    expect(denyToHttp('unauthorized-tool').status).toBe(403)
    expect(denyToHttp('out-of-scope').status).toBe(403)
    expect(denyToHttp('untrusted-source').status).toBe(403)
  })

  it('参数畸形 → 400；上下文伪造 → 403；审计故障 → 503', () => {
    expect(errorToHttp(new InvalidArgumentsError('x')).status).toBe(400)
    expect(errorToHttp(new ConnectorContextError('x')).status).toBe(403)
    expect(errorToHttp(new AuditUnavailableError('x')).status).toBe(503)
  })

  it('ConnectorError：超时/截止 → 504，其余 → 502', () => {
    const timeout = new ConnectorError('timeout', null, true, 't', meta)
    const deadline = new ConnectorError('deadline-exceeded', null, false, 'd', meta)
    const upstream = new ConnectorError('upstream-5xx', 503, false, 'u', meta)
    expect(errorToHttp(timeout).status).toBe(504)
    expect(errorToHttp(deadline).status).toBe(504)
    expect(errorToHttp(upstream).status).toBe(502)
  })

  it('未知错误 → 500', () => {
    expect(errorToHttp(new Error('boom')).status).toBe(500)
  })
})

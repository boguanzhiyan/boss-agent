/**
 * 开发/联调/自动化测试用 JWT 签发逻辑（WorkbenchJwt 适配器的对端）。
 * 生产环境由工作台后端持密钥签发，本工具不参与真实部署。CLI 入口见 cli.ts。
 */
import { readFileSync } from 'node:fs'
import { createHmac, createSign } from 'node:crypto'

export const DEV_JWT_SECRET = 'dev-workbench-jwt-secret-0123456789abcdef'

interface SignOptions {
  alg: 'HS256' | 'RS256'
  kid: string
  issuer: string
  audience: string
  subject: string
  tenant: string
  clientId: string
  scopes?: string[]
  permissions?: string[]
  roles?: string[]
  subjectType?: string
  ttlSeconds: number
  secret: string
  privateKeyFile?: string
}

export function signWorkbenchToken(options: SignOptions): string {
  const now = Math.floor(Date.now() / 1000)
  const header = { alg: options.alg, kid: options.kid, typ: 'JWT' }
  const payload: Record<string, unknown> = {
    iss: options.issuer,
    aud: options.audience,
    iat: now,
    exp: now + options.ttlSeconds,
    sub: options.subject,
    tenant: options.tenant,
    clientId: options.clientId,
    scopes: options.scopes ?? [],
    permissions: options.permissions ?? [],
  }
  if ((options.roles?.length ?? 0) > 0) payload.roles = options.roles
  if (options.subjectType) payload.subjectType = options.subjectType

  const signingInput = `${encode(header)}.${encode(payload)}`
  const signature =
    options.alg === 'HS256'
      ? createHmac('sha256', Buffer.from(options.secret, 'utf8')).update(signingInput).digest('base64url')
      : createSign('RSA-SHA256')
          .update(signingInput)
          .sign(readFileSync(options.privateKeyFile!, 'utf8'), 'base64url')
  return `${signingInput}.${signature}`
}

function encode(value: unknown): string {
  return Buffer.from(JSON.stringify(value)).toString('base64url')
}

export function csv(value: string | undefined): string[] {
  if (value === undefined || value === '') return []
  return value.split(',').map((s) => s.trim()).filter(Boolean)
}

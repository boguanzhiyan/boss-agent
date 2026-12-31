#!/usr/bin/env node
/**
 * 签发工具 CLI 入口：node lib/cli.js --issuer …（参数见 README）。
 * 独立可执行文件，库逻辑在 index.ts。
 */
import { parseArgs } from 'node:util'
import { DEV_JWT_SECRET, csv, signWorkbenchToken } from './index.js'

function requireString(value: string | undefined, name: string): string {
  if (value === undefined || value.trim() === '') {
    console.error(`缺少必填参数 --${name}`)
    process.exit(2)
  }
  return value
}

function main(): void {
  const { values } = parseArgs({
    options: {
      issuer: { type: 'string' },
      audience: { type: 'string' },
      subject: { type: 'string' },
      tenant: { type: 'string' },
      clientId: { type: 'string' },
      scopes: { type: 'string' },
      permissions: { type: 'string' },
      roles: { type: 'string' },
      'subject-type': { type: 'string' },
      'ttl-seconds': { type: 'string' },
      kid: { type: 'string', default: 'k1' },
      alg: { type: 'string', default: 'HS256' },
      'private-key-file': { type: 'string' },
    },
  })

  const alg = values.alg
  if (alg !== 'HS256' && alg !== 'RS256') {
    console.error('--alg 仅支持 HS256 / RS256')
    process.exit(2)
  }
  const privateKeyFile = values['private-key-file']
  if (alg === 'RS256' && !privateKeyFile) {
    console.error('RS256 必须提供 --private-key-file')
    process.exit(2)
  }

  let secret = (process.env.BOSS_AGENT_WORKBENCH_JWT_SECRET ?? '').trim()
  if (alg === 'HS256' && secret.length === 0) {
    if (process.env.NODE_ENV === 'production') {
      console.error('production 禁止使用内置开发密钥；请设置 BOSS_AGENT_WORKBENCH_JWT_SECRET')
      process.exit(1)
    }
    secret = DEV_JWT_SECRET
    console.warn('[warn] 使用内置开发密钥签发，仅限 development/test（NODE_ENV!=production）')
  }

  const ttl = values['ttl-seconds'] ? Number(values['ttl-seconds']) : 300
  if (!Number.isFinite(ttl) || ttl <= 0) {
    console.error('--ttl-seconds 必须是正整数')
    process.exit(2)
  }

  const token = signWorkbenchToken({
    alg,
    kid: values.kid!,
    issuer: requireString(values.issuer, 'issuer'),
    audience: requireString(values.audience, 'audience'),
    subject: requireString(values.subject, 'subject'),
    tenant: requireString(values.tenant, 'tenant'),
    clientId: requireString(values.clientId, 'clientId'),
    scopes: csv(values.scopes),
    permissions: csv(values.permissions),
    roles: csv(values.roles),
    subjectType: values['subject-type'],
    ttlSeconds: ttl,
    secret,
    privateKeyFile,
  })
  process.stdout.write(token)
}

main()

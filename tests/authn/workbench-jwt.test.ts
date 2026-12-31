import { createHmac, createSign, generateKeyPairSync, sign as cryptoSign } from 'node:crypto'
import { afterEach, describe, expect, it } from 'vitest'
import {
  AuthenticationError,
  WorkbenchJwtIdentityProvider,
  type JwtKeySpec,
  type WorkbenchJwtClaims,
} from '@boss-agent/authn'

const SECRET = 'dev-workbench-jwt-secret-0123456789abcdef'
const ISSUER = 'boss-agent-workbench'
const AUDIENCE = 'boss-agent-capability-api'

const baseClaims: WorkbenchJwtClaims = {
  iss: ISSUER,
  aud: AUDIENCE,
  exp: Math.floor(Date.now() / 1000) + 300,
  iat: Math.floor(Date.now() / 1000),
  sub: 'emp-001',
  tenant: 't-dev',
  subjectType: 'user',
  roles: ['buyer'],
  scopes: ['F01'],
  permissions: ['stock:read', 'purchase:read'],
  clientId: 'workbench-backend',
}

interface SignKey {
  spec: JwtKeySpec
  sign(header: string, signingInput: string): string
}

function hsKey(secret = SECRET): SignKey {
  const spec: JwtKeySpec = { alg: 'HS256', secret }
  return {
    spec,
    sign: (_header, input) => createHmac('sha256', Buffer.from(secret, 'utf8')).update(input).digest('base64url'),
  }
}

function rsKey(): SignKey & { privateKey: string } {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
  const priv = privateKey.export({ type: 'pkcs8', format: 'pem' }) as string
  const pub = publicKey.export({ type: 'spki', format: 'pem' }) as string
  return {
    spec: { alg: 'RS256', publicKey: pub },
    privateKey: priv,
    sign: (_h, input) => createSign('RSA-SHA256').update(input).sign(priv, 'base64url'),
  }
}

function edKey(): SignKey & { privateKey: string } {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  const priv = privateKey.export({ type: 'pkcs8', format: 'pem' }) as string
  const pub = publicKey.export({ type: 'spki', format: 'pem' }) as string
  return {
    spec: { alg: 'EdDSA', publicKey: pub },
    privateKey: priv,
    sign: (_h, input) => cryptoSign(null, Buffer.from(input), priv).toString('base64url'),
  }
}

function encodeJwt(
  header: Record<string, unknown>,
  claims: WorkbenchJwtClaims,
  key: SignKey,
  signatureOverride?: string,
): string {
  const h = Buffer.from(JSON.stringify(header)).toString('base64url')
  const p = Buffer.from(JSON.stringify(claims)).toString('base64url')
  const input = `${h}.${p}`
  const sig = signatureOverride ?? key.sign(JSON.stringify(header), input)
  return `${input}.${sig}`
}

let currentNow = Date.now()
afterEach(() => {
  currentNow = Date.now()
})

function provider(keys: Record<string, JwtKeySpec>, nowMs?: number) {
  return new WorkbenchJwtIdentityProvider({
    issuer: ISSUER,
    audience: AUDIENCE,
    keys,
    now: () => new Date(nowMs ?? currentNow),
  })
}

async function authenticate(token: string, keys: Record<string, JwtKeySpec>, nowMs?: number) {
  return provider(keys, nowMs).authenticate({ authorizationHeader: `Bearer ${token}` })
}

function expectCode(error: unknown, code: string) {
  expect(error).toBeInstanceOf(AuthenticationError)
  expect((error as AuthenticationError).code).toBe(code)
}

describe('WorkbenchJwtIdentityProvider HS256', () => {
  const key = hsKey()

  it('合法票通过并正确映射 principal', async () => {
    const token = encodeJwt({ alg: 'HS256', kid: 'k1', typ: 'JWT' }, baseClaims, key)
    const p = await authenticate(token, { k1: key.spec })
    expect(p.subject).toBe('emp-001')
    expect(p.tenant).toBe('t-dev')
    expect(p.dataScopes).toEqual(['F01'])
    expect(p.permissions).toEqual(['stock:read', 'purchase:read'])
    expect(p.roles).toEqual(['buyer'])
    expect(p.subjectType).toBe('user')
    expect(p.origin).toEqual({ type: 'workbench-jwt', clientId: 'workbench-backend' })
    expect(p.authContext.issuer).toBe(ISSUER)
    expect(p.authContext.authMethod).toBe('workbench-jwt')
    expect(p.authContext.authenticatedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/)
  })

  it('缺 scopes/permissions 视为空集（无范围无权限），subjectType 缺省 user', async () => {
    const claims = { ...baseClaims }
    delete (claims as Partial<WorkbenchJwtClaims>).scopes
    delete (claims as Partial<WorkbenchJwtClaims>).permissions
    delete (claims as Partial<WorkbenchJwtClaims>).subjectType
    const token = encodeJwt({ alg: 'HS256', kid: 'k1' }, claims, key)
    const p = await authenticate(token, { k1: key.spec })
    expect(p.dataScopes).toEqual([])
    expect(p.permissions).toEqual([])
    expect(p.subjectType).toBe('user')
  })

  it('无 Authorization 头 → missing-credentials', async () => {
    await expect(provider({ k1: key.spec }).authenticate({ authorizationHeader: undefined })).rejects.toSatisfy(
      (e) => (e as AuthenticationError).code === 'missing-credentials',
    )
  })

  it('非 Bearer 方案 → unsupported-scheme', async () => {
    await expect(
      provider({ k1: key.spec }).authenticate({ authorizationHeader: 'Basic abc' }),
    ).rejects.toSatisfy((e) => (e as AuthenticationError).code === 'unsupported-scheme')
  })

  it('两段式票据 → malformed-credentials', async () => {
    try {
      await authenticate('a.b', { k1: key.spec })
      throw new Error('必须拒绝')
    } catch (e) {
      expectCode(e, 'malformed-credentials')
    }
  })

  it('篡改签名首位有效位 → bad-signature', async () => {
    const [h, p, s] = encodeJwt({ alg: 'HS256', kid: 'k1' }, baseClaims, key).split('.')
    const flipped = s![0] === 'A' ? `C${s!.slice(1)}` : `A${s!.slice(1)}`
    const tampered = `${h}.${p}.${flipped}`
    try {
      await authenticate(tampered, { k1: key.spec })
      throw new Error('必须拒绝')
    } catch (e) {
      expectCode(e, 'bad-signature')
    }
  })

  it('用另一把密钥签发 → bad-signature', async () => {
    const attacker = hsKey('another-attacker-secret-aaaaaaaaaaaaaaaaaaaa')
    const token = encodeJwt({ alg: 'HS256', kid: 'k1' }, baseClaims, attacker)
    try {
      await authenticate(token, { k1: key.spec })
      throw new Error('必须拒绝')
    } catch (e) {
      expectCode(e, 'bad-signature')
    }
  })

  it('alg=none（即使携带有效 HS256 签名）→ bad-signature：算法只能按 kid 配置决定', async () => {
    // 攻击者把 alg 改成 none 但仍附上合法 HMAC：缺算法白名单时会被当成有效票
    const token = encodeJwt({ alg: 'none', kid: 'k1' }, baseClaims, key)
    try {
      await authenticate(token, { k1: key.spec })
      throw new Error('必须拒绝')
    } catch (e) {
      expectCode(e, 'bad-signature')
    }
  })

  it('alg=none 空签名 → bad-signature', async () => {
    const token = encodeJwt({ alg: 'none', kid: 'k1' }, baseClaims, key, '')
    try {
      await authenticate(token, { k1: key.spec })
      throw new Error('必须拒绝')
    } catch (e) {
      expectCode(e, 'bad-signature')
    }
  })

  it('RS→HS 算法混淆：kid 配置为 RS256，票却声明 HS256 → bad-signature', async () => {
    const rs = rsKey()
    const forged = encodeJwt({ alg: 'HS256', kid: 'k1' }, baseClaims, hsKey())
    try {
      await authenticate(forged, { k1: rs.spec })
      throw new Error('必须拒绝')
    } catch (e) {
      expectCode(e, 'bad-signature')
    }
  })

  it('未知 kid → bad-signature', async () => {
    const token = encodeJwt({ alg: 'HS256', kid: 'rotated-away' }, baseClaims, key)
    try {
      await authenticate(token, { k1: key.spec })
      throw new Error('必须拒绝')
    } catch (e) {
      expectCode(e, 'bad-signature')
    }
  })

  it('header 缺 kid → malformed-credentials', async () => {
    const token = encodeJwt({ alg: 'HS256' }, baseClaims, key)
    try {
      await authenticate(token, { k1: key.spec })
      throw new Error('必须拒绝')
    } catch (e) {
      expectCode(e, 'malformed-credentials')
    }
  })

  it('篡改 payload 中 tenant 但不重签 → bad-signature（租户受签名保护）', async () => {
    const token = encodeJwt({ alg: 'HS256', kid: 'k1' }, baseClaims, key)
    const [h, p, s] = token.split('.')
    const evil = Buffer.from(JSON.stringify({ ...baseClaims, tenant: 't-other' })).toString('base64url')
    try {
      await authenticate(`${h}.${evil}.${s}`, { k1: key.spec })
      throw new Error('必须拒绝')
    } catch (e) {
      expectCode(e, 'bad-signature')
    }
  })

  it('iss 不符 → invalid-issuer；aud 不含 → invalid-audience', async () => {
    const badIss = { ...baseClaims, iss: 'evil-issuer' }
    try {
      await authenticate(encodeJwt({ alg: 'HS256', kid: 'k1' }, badIss, key), { k1: key.spec })
      throw new Error('必须拒绝')
    } catch (e) {
      expectCode(e, 'invalid-issuer')
    }
    const badAud = { ...baseClaims, aud: 'someone-else' }
    try {
      await authenticate(encodeJwt({ alg: 'HS256', kid: 'k1' }, badAud, key), { k1: key.spec })
      throw new Error('必须拒绝')
    } catch (e) {
      expectCode(e, 'invalid-audience')
    }
  })

  it('aud 为数组且包含本服务 → 通过', async () => {
    const claims = { ...baseClaims, aud: ['svc-a', AUDIENCE] }
    const p = await authenticate(encodeJwt({ alg: 'HS256', kid: 'k1' }, claims, key), { k1: key.spec })
    expect(p.tenant).toBe('t-dev')
  })

  const skewSeconds = 60
  const expiredMatrix: Array<[string, number, string | null]> = [
    ['过期超过 skew → token-expired', -(skewSeconds + 61), 'token-expired'],
    ['恰在 skew 边界内 → 通过', -(skewSeconds - 1), null],
  ]
  for (const [label, deltaSec, code] of expiredMatrix) {
    it(label, async () => {
      const nowSec = Math.floor(Date.now() / 1000)
      const claims = { ...baseClaims, exp: nowSec + deltaSec }
      const token = encodeJwt({ alg: 'HS256', kid: 'k1' }, claims, key)
      const promise = authenticate(token, { k1: key.spec }, nowSec * 1000)
      if (code === null) {
        expect((await promise).subject).toBe('emp-001')
      } else {
        try {
          await promise
          throw new Error('必须拒绝')
        } catch (e) {
          expectCode(e, code)
        }
      }
    })
  }

  const malformedClaims: Array<[string, unknown]> = [
    ['scopes 是字符串', { scopes: 'F01' }],
    ['permissions 是数字', { permissions: 1 }],
    ['roles 元素非字符串', { roles: [1] }],
    ['tenant 为空', { tenant: '' }],
    ['sub 为空', { sub: '' }],
    ['clientId 为空', { clientId: '' }],
    ['subjectType 非法', { subjectType: 'robot' }],
  ]
  for (const [label, patch] of malformedClaims) {
    it(`claim 畸形（${label}）→ invalid-claims，绝不静默放行`, async () => {
      const claims = { ...baseClaims, ...(patch as object) } as WorkbenchJwtClaims
      try {
        await authenticate(encodeJwt({ alg: 'HS256', kid: 'k1' }, claims, key), { k1: key.spec })
        throw new Error('必须拒绝')
      } catch (e) {
        expectCode(e, 'invalid-claims')
      }
    })
  }

  it('HS256 密钥不足 32 字节：构造期即抛错', () => {
    expect(() => new WorkbenchJwtIdentityProvider({ issuer: ISSUER, audience: AUDIENCE, keys: { k1: { alg: 'HS256', secret: 'short' } } })).toThrow(/32 字节/)
  })
})

describe('WorkbenchJwtIdentityProvider RS256 / EdDSA 与 kid 轮换', () => {
  it('RS256 合法票通过；底座只持公钥', async () => {
    const rs = rsKey()
    const token = encodeJwt({ alg: 'RS256', kid: 'rk1' }, baseClaims, rs)
    const p = await authenticate(token, { rk1: rs.spec })
    expect(p.subject).toBe('emp-001')
  })

  it('EdDSA(Ed25519) 合法票通过', async () => {
    const ed = edKey()
    const token = encodeJwt({ alg: 'EdDSA', kid: 'ek1' }, baseClaims, ed)
    const p = await authenticate(token, { ek1: ed.spec })
    expect(p.tenant).toBe('t-dev')
  })

  it('kid 轮换：新旧 kid 并存时两票都通过；撤掉旧 kid 后旧票失效', async () => {
    const k1 = hsKey(SECRET)
    const k2 = hsKey('rotated-workbench-jwt-secret-abcdef0123456789')
    const t1 = encodeJwt({ alg: 'HS256', kid: 'k1' }, baseClaims, k1)
    const t2Claims = { ...baseClaims, sub: 'emp-002' }
    const t2 = encodeJwt({ alg: 'HS256', kid: 'k2' }, t2Claims, k2)

    const both = provider({ k1: k1.spec, k2: k2.spec })
    expect((await both.authenticate({ authorizationHeader: `Bearer ${t1}` })).subject).toBe('emp-001')
    expect((await both.authenticate({ authorizationHeader: `Bearer ${t2}` })).subject).toBe('emp-002')

    const rotated = provider({ k2: k2.spec })
    try {
      await rotated.authenticate({ authorizationHeader: `Bearer ${t1}` })
      throw new Error('必须拒绝')
    } catch (e) {
      expectCode(e, 'bad-signature')
    }
  })

  it('keys 为空：构造期抛错', () => {
    expect(() => new WorkbenchJwtIdentityProvider({ issuer: ISSUER, audience: AUDIENCE, keys: {} })).toThrow(/kid/)
  })
})

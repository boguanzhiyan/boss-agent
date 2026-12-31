import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

/**
 * 契约一致性：OpenAPI 文档必须覆盖运行时实际使用的错误码、追踪头与响应形状。
 * 不引 YAML 库——此处只需文档文本包含全部运行时枚举（文档权威，手写零依赖）。
 */
const spec = readFileSync(
  new URL('../../apps/capability-api/contract/openapi.yaml', import.meta.url),
  'utf8',
)

const RUNTIME_ERROR_CODES = [
  'invalid-arguments',
  // 认证（401，WWW-Authenticate error 参数）
  'missing-credentials',
  'unsupported-scheme',
  'malformed-credentials',
  'bad-signature',
  'token-expired',
  'invalid-issuer',
  'invalid-audience',
  'invalid-claims',
  // 治理/上下文（403）
  'unauthorized-tool',
  'out-of-scope',
  'untrusted-source',
  'unauthorized-context',
  // 资源
  'not_found',
  // 依赖故障
  'upstream-unavailable',
  'upstream-timeout',
  'governance-unavailable',
  'audit-unavailable',
] as const

describe('OpenAPI 契约一致性', () => {
  it('覆盖全部运行时错误码', () => {
    const missing = RUNTIME_ERROR_CODES.filter((code) => !spec.includes(code))
    expect(missing).toEqual([])
  })

  it('声明追踪响应头与入站请求头', () => {
    expect(spec).toContain('X-Request-Id')
    expect(spec).toContain('X-BossAgent-Call-Id')
    expect(spec).toContain('WWW-Authenticate')
  })

  it('正式成功契约为 {data, meta}，错误契约为 {error}', () => {
    expect(spec).toMatch(/required:\s*\[data,\s*meta\]/)
    expect(spec).toContain('Meta')
    expect(spec).toMatch(/required:\s*\[code,\s*message,\s*requestId\]/)
  })

  it('两个业务端点与健康探针均在文档中', () => {
    for (const path of [
      '/v1/supply-chain/plants/{plant}/materials/{materialCode}/stock',
      '/v1/supply-chain/purchase-orders/{orderNo}',
      '/__health',
    ]) {
      expect(spec).toContain(path)
    }
  })

  it('安全方案为 Bearer JWT，health 显式免鉴权', () => {
    expect(spec).toContain('scheme: bearer')
    expect(spec).toContain('bearerFormat: JWT')
    expect(spec).toContain('security: []')
  })

  it('不含"流式 map 内嵌块级 properties"非法 YAML 结构', () => {
    // 仓库不引入 YAML 解析依赖；该写法（key: { 后缩进 properties:）能通过文本检查但非法，
    // 曾导致 Meta.connector 在严格解析器下报错，这里用结构规则兜底。
    expect(spec).not.toMatch(/:\s*\{\s*\n\s+type:\s*object,\s*\n\s+properties:/)
  })

  it('声明 JWT claim 结构与权限枚举，供对接方按文档签票', () => {
    expect(spec).toContain('JwtClaims')
    for (const claim of ['iss', 'aud', 'exp', 'sub', 'tenant', 'clientId', 'scopes', 'permissions']) {
      expect(spec).toContain(claim)
    }
    for (const permission of ['stock:read', 'purchase:read', 'region:read']) {
      expect(spec).toContain(permission)
    }
  })
})

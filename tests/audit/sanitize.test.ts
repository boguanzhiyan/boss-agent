import { describe, expect, it } from 'vitest'
import { Buffer } from 'node:buffer'
import { sanitizeAuditText, truncateBytes, canonicalHash, canonicalize } from '@boss-agent/contracts'

describe('审计文本脱敏（US-8 全部文本列）', () => {
  it('遮蔽常见凭据形态', () => {
    const cases = [
      'auth token=abcdef1234567890 done',
      'key sk-ABCDEFGHIJKLMNOP1234 here',
      'Authorization: Bearer ZZZZZZZZZZZZZZZZ',
      '-----BEGIN PRIVATE KEY-----\nMIIB...\n-----END PRIVATE KEY-----',
    ]
    for (const text of cases) {
      const out = sanitizeAuditText(text)!
      expect(out).not.toMatch(/token=[A-Za-z0-9]{8}/)
      expect(out).not.toMatch(/sk-[A-Z]{5,}/)
      expect(out).not.toContain('MIIB')
      expect(out).toMatch(/redacted|Bearer <redacted>/)
    }
  })

  it('正常错误信息原样保留', () => {
    expect(sanitizeAuditText('主体 u1 无权访问区域 CN-SOUTH')).toBe('主体 u1 无权访问区域 CN-SOUTH')
  })

  it('null/undefined → null', () => {
    expect(sanitizeAuditText(null)).toBeNull()
    expect(sanitizeAuditText(undefined)).toBeNull()
  })

  it('字节截断不超长且不切断多字节字符', () => {
    const text = '中'.repeat(2000)
    const out = truncateBytes(text, 100)
    expect(Buffer.byteLength(out, 'utf8')).toBeLessThanOrEqual(100)
    expect(Buffer.from(out.replace('…<truncated>', ''), 'utf8').toString('utf8')).not.toContain('�')
    expect(out).toContain('…<truncated>')
  })
})

describe('参数规范化与 hash', () => {
  it('键顺序不同但内容等价 → 同 hash；完整参数（含未入快照字段）参与 hash', () => {
    const a = { code: 'CN-NORTH', secret: 'x' }
    const b = { secret: 'x', code: 'CN-NORTH' }
    expect(canonicalHash(a)).toBe(canonicalHash(b))
    expect(canonicalHash({ code: 'CN-NORTH', secret: 'different' })).not.toBe(canonicalHash(a))
  })

  it('canonicalize 稳定输出', () => {
    expect(canonicalize({ b: 1, a: 2 })).toBe('{"a":2,"b":1}')
    expect(canonicalize([1, 2])).toBe('[1,2]')
  })
})

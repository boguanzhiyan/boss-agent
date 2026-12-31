const SECRET_PATTERNS: readonly RegExp[] = [
  /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----[\s\S]*?-----END (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/gu,
  /\bBearer\s+[A-Za-z0-9._~+\/-]+/giu,
  /\bdsh-auth-[A-Za-z0-9_-]+=[^;\s]+/giu,
  /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/gu,
  /\b(?:password|passwd|secret|token|api[_-]?key)\s*[:=]\s*[^\s,;]+/giu,
  /\/\/[^\s/:@]+:[^\s/@]+@/gu,
]

export function sanitizeOwnerText(input: unknown): { text: string; warnings: number } {
  let warnings = 0
  let text = String(input)
  for (const pattern of SECRET_PATTERNS) {
    text = text.replace(pattern, () => {
      warnings += 1
      return '[REDACTED_SECRET]'
    })
  }
  return { text, warnings }
}

/**
 * K1 文档解析（P1-3 上传边界契约的实现）：
 * - 只支持 .txt/.md/.html；HTML 只提取规范化纯文本（剥标签、丢 script/style、实体解码、空白折叠）。
 * - 非法输入抛 KnowledgeParseError（code 供 HTTP 映射），解析失败不产生任何数据库行。
 */
import { createHash } from 'node:crypto'

export type KnowledgeParseErrorCode =
  | 'kb-encoding-invalid'
  | 'kb-content-empty'
  | 'kb-content-too-large'
  | 'kb-parse-failed'

export class KnowledgeParseError extends Error {
  constructor(readonly code: KnowledgeParseErrorCode, message: string) {
    super(message)
    this.name = 'KnowledgeParseError'
  }
}

/** 解码后字符数上限（防解码膨胀）。 */
const MAX_CHARS = 2_000_000

/** 规范化输入：UTF-8 fatal 解码 → 长度/非空校验 → 按扩展名提取 → 统一空白折叠。 */
export function parseDocument(bytes: Uint8Array, extension: string): { text: string; sha256: string } {
  let raw: string
  try {
    raw = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    throw new KnowledgeParseError('kb-encoding-invalid', '内容不是有效 UTF-8 文本')
  }
  if (raw.length > MAX_CHARS) {
    throw new KnowledgeParseError('kb-content-too-large', `解码后 ${raw.length} 字符超上限 ${MAX_CHARS}`)
  }
  const ext = extension.toLowerCase()
  let text: string
  if (ext === '.html' || ext === '.htm') text = extractHtmlText(raw)
  else if (ext === '.txt' || ext === '.md' || ext === '.markdown') text = raw
  else throw new KnowledgeParseError('kb-parse-failed', `不支持的扩展名 ${ext}`)
  text = text.replace(/\r\n?/g, '\n').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim()
  if (text.length === 0) {
    throw new KnowledgeParseError('kb-content-empty', '文档规范化后为空')
  }
  return { text, sha256: createHash('sha256').update(text, 'utf8').digest('hex') }
}

/**
 * HTML → 纯文本：script/style 整块丢弃（含内容），其余标签剥除，常见实体解码。
 * 容错：未闭合/畸形标签由正则剥除（HTML 容错语义），不抛错；提取器自身异常才抛 kb-parse-failed。
 */
export function extractHtmlText(html: string): string {
  try {
    return html
      .replace(/<!--[\s\S]*?-->/g, ' ')
      .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, ' ')
      .replace(/<(script|style)\b[^>]*>[\s\S]*/gi, ' ') // 未闭合的 script/style 丢到结尾
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<\/(p|div|li|tr|h[1-6]|section|article|blockquote)\s*>/gi, '\n')
      .replace(/<[^>]*>/g, ' ')
      .replace(/&nbsp;/gi, ' ')
      .replace(/&lt;/gi, '<')
      .replace(/&gt;/gi, '>')
      .replace(/&amp;/gi, '&')
      .replace(/&quot;/gi, '"')
      .replace(/&#(\d+);/g, (_, d: string) => safeFromCodePoint(Number(d)))
      .replace(/&#x([0-9a-f]+);/gi, (_, h: string) => safeFromCodePoint(Number.parseInt(h, 16)))
  } catch (error) {
    throw new KnowledgeParseError('kb-parse-failed', `HTML 提取失败：${String(error)}`)
  }
}

function safeFromCodePoint(cp: number): string {
  return Number.isInteger(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : ''
}

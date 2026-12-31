/**
 * K2 ParserProvider（v0.2 §五：按 mime/扩展名分发是唯一格式分发处）。
 *
 * 接口先行、实现最少：txt/md/html 走既有 parseDocument（P1-3 契约不变）；
 * pdf/docx/xlsx 依赖可选包（pdf-parse/mammoth/xlsx），未安装或解析失败返回
 * 明确失败码（v0.2 §五：OCR 首期不做，图片返回明确失败码）。
 *
 * 解析产物契约：{ text, sections, sha256 }——text 是喂给 chunker 的规范化
 * 纯文本；sections 是定位锚（section_path：标题层级路径 / page：PDF 页码），
 * chunker 按 sections 边界抽定位列（0039）。sha256 对规范化后 text 计算，
 * 与 K1 ingest 的版本推进判定同源。
 *
 * 实现要点（不经意写错的坑）：
 * - pdf-parse 默认导出在调试模式下会走 ./lib/pdf.js 的测试分支（打印版本后退出），
 *   必须取 `./pdf-parse/index.js` 的直接导出（pdfParse 函数本身）。
 * - 所有包动态 import（可选依赖语义）：未安装 → kb-parser-unavailable 而不是
 *   装配期崩溃；解析器异常 → kb-parse-failed。
 */
import { createHash } from 'node:crypto'
import {
  parseDocument,
  KnowledgeParseError,
  type KnowledgeParseErrorCode,
} from './parsers.js'
import { importPdfParse, importMammoth, importXlsx } from './parser-shims.js'

/** 单节定位锚：title 路径（如 "制度/考勤"）或 PDF 页码。 */
export interface ParsedSection {
  /** 标题层级路径（xlsx 为 sheet 名；文本类为 Markdown 标题路径）。 */
  sectionPath?: string
  /** PDF 页码（1 起）。 */
  page?: number
  /** 该节文本。 */
  text: string
}

export interface ParserResult {
  text: string
  sections: readonly ParsedSection[]
  sha256: string
}

export type ParserProviderErrorCode =
  | KnowledgeParseErrorCode
  | 'kb-parser-unavailable'
  | 'kb-unsupported-type'

export class ParserProviderError extends Error {
  constructor(readonly code: ParserProviderErrorCode, message: string) {
    super(message)
    this.name = 'ParserProviderError'
  }
}

export interface ParserProvider {
  /** 该 provider 能否处理此 mime/扩展名（分发点按序首个匹配者胜）。 */
  matches(extension: string, mime: string | null): boolean
  parse(bytes: Uint8Array, extension: string, mime: string | null): Promise<ParserResult>
}

// ── 文本类（txt/md/html）：K1 既有逻辑原样复用，sections 按顶级标题抽 ──

export class TextParserProvider implements ParserProvider {
  matches(extension: string, _mime: string | null): boolean {
    return ['.txt', '.md', '.markdown', '.html', '.htm'].includes(extension.toLowerCase())
  }

  parse(bytes: Uint8Array, extension: string, _mime: string | null): Promise<ParserResult> {
    const parsed = parseDocument(bytes, extension)
    return Promise.resolve({ text: parsed.text, sections: splitSections(parsed.text), sha256: parsed.sha256 })
  }
}

/** 按 Markdown 标题边界切节（与 chunker.ts 的拆分正则同源；无标题 → 单节无定位）。 */
function splitSections(text: string): ParsedSection[] {
  const blocks = text.split(/\n{2,}/)
  if (!blocks.some((b) => /^#{1,6} /.test(b))) return [{ text }]
  const sections: ParsedSection[] = []
  const stack: string[] = []
  let current: { path: string | undefined; buf: string[] } | null = null
  for (const block of blocks) {
    const heading = /^(#{1,6}) (.+)$/.exec(block)
    if (heading) {
      const level = heading[1]!.length
      const title = heading[2]!.trim()
      stack.length = level - 1
      stack.push(title)
      if (current) sections.push({ sectionPath: current.path, text: current.buf.join('\n\n') })
      current = { path: stack.join('/'), buf: [block] }
    } else {
      ;(current?.buf ?? (current = { path: undefined, buf: [] }).buf).push(block)
    }
  }
  if (current && current.buf.some((b) => b.trim().length > 0)) {
    sections.push({ sectionPath: current.path, text: current.buf.join('\n\n') })
  }
  return sections.filter((s) => s.text.trim().length > 0)
}

// ── PDF（pdf-parse 可选依赖）──

export class PdfParserProvider implements ParserProvider {
  matches(extension: string, mime: string | null): boolean {
    return extension.toLowerCase() === '.pdf'
      || (mime?.toLowerCase() === 'application/pdf')
  }

  async parse(bytes: Uint8Array, _extension: string, _mime: string | null): Promise<ParserResult> {
    const PDFParse = await loadPdfParse()
    let pages: { text?: string }[]
    try {
      // pdf-parse v2（实测）：new PDFParse({ data }).getText() → { pages:[{text}], text, total }；
      // 用完 destroy()（底层 pdf.js 资源）。
      const instance = new PDFParse({ data: bytes })
      try {
        const parsed = await instance.getText()
        pages = parsed.pages ?? [{ text: parsed.text }]
      } finally {
        await instance.destroy()
      }
    } catch (error) {
      if (error instanceof ParserProviderError) throw error
      throw new ParserProviderError('kb-parse-failed', `PDF 解析失败：${messageOf(error)}`)
    }
    const sections: ParsedSection[] = []
    const parts: string[] = []
    for (let i = 0; i < pages.length; i++) {
      const pageText = normalizeWhitespace(pages[i]?.text ?? '')
      if (pageText.length === 0) continue
      sections.push({ page: i + 1, text: pageText })
      parts.push(pageText)
    }
    return finish(parts.join('\n\n'), sections)
  }
}

async function loadPdfParse(): Promise<import('./parser-shims.js').PdfParseCtor> {
  try {
    return await importPdfParse()
  } catch (error) {
    if (isModuleNotFound(error)) {
      throw new ParserProviderError('kb-parser-unavailable', 'PDF 解析器未安装（可选依赖 pdf-parse）')
    }
    throw new ParserProviderError('kb-parser-unavailable', `PDF 解析器加载失败：${messageOf(error)}`)
  }
}

// ── DOCX（mammoth 可选依赖）──

export class DocxParserProvider implements ParserProvider {
  matches(extension: string, mime: string | null): boolean {
    return extension.toLowerCase() === '.docx'
      || (mime?.toLowerCase() === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document')
  }

  async parse(bytes: Uint8Array, _extension: string, _mime: string | null): Promise<ParserResult> {
    const mammoth = await loadMammoth()
    try {
      const result = (await mammoth.extractRawText({ buffer: Buffer.from(bytes) })) as { value: string }
      const text = normalizeWhitespace(result.value)
      return finish(text, splitSections(text))
    } catch (error) {
      if (error instanceof ParserProviderError) throw error
      throw new ParserProviderError('kb-parse-failed', `DOCX 解析失败：${messageOf(error)}`)
    }
  }
}

async function loadMammoth(): Promise<import('./parser-shims.js').MammothApi> {
  try {
    return await importMammoth()
  } catch (error) {
    if (isModuleNotFound(error)) {
      throw new ParserProviderError('kb-parser-unavailable', 'DOCX 解析器未安装（可选依赖 mammoth）')
    }
    throw new ParserProviderError('kb-parser-unavailable', `DOCX 解析器加载失败：${messageOf(error)}`)
  }
}

// ── XLSX（xlsx 可选依赖；每 sheet 一个二级标题节，v0.2 §五）──

export class XlsxParserProvider implements ParserProvider {
  matches(extension: string, mime: string | null): boolean {
    return ['.xlsx', '.xls', '.csv'].includes(extension.toLowerCase())
      || (mime?.toLowerCase() === 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
  }

  async parse(bytes: Uint8Array, _extension: string, _mime: string | null): Promise<ParserResult> {
    const xlsx = await loadXlsx()
    let workbook: { SheetNames: string[]; Sheets: Record<string, unknown> }
    try {
      workbook = xlsx.read(Buffer.from(bytes), { type: 'buffer' }) as { SheetNames: string[]; Sheets: Record<string, unknown> }
    } catch (error) {
      throw new ParserProviderError('kb-parse-failed', `XLSX 解析失败：${messageOf(error)}`)
    }
    const sections: ParsedSection[] = []
    const parts: string[] = []
    for (const sheetName of workbook.SheetNames) {
      const csv = xlsx.utils.sheet_to_csv(workbook.Sheets[sheetName] as never) as string
      const table = normalizeWhitespace(csv)
      if (table.length === 0) continue
      // v0.2 裁决：每个 sheet 一个二级标题节，保留 sheet 边界供 section_path 定位
      const sectionText = `## ${sheetName}\n\n${table}`
      sections.push({ sectionPath: sheetName, text: sectionText })
      parts.push(sectionText)
    }
    if (parts.length === 0) {
      throw new ParserProviderError('kb-content-empty', '工作簿所有 sheet 均为空')
    }
    return finish(parts.join('\n\n'), sections)
  }
}

async function loadXlsx(): Promise<import('./parser-shims.js').XlsxApi> {
  try {
    return await importXlsx()
  } catch (error) {
    if (isModuleNotFound(error)) {
      throw new ParserProviderError('kb-parser-unavailable', 'XLSX 解析器未安装（可选依赖 xlsx）')
    }
    throw new ParserProviderError('kb-parser-unavailable', `XLSX 解析器加载失败：${messageOf(error)}`)
  }
}

// ── 图片/扫描件：明确失败码，首期不 OCR（v0.2 §五）──

export class RejectImageParserProvider implements ParserProvider {
  private static readonly IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.bmp', '.webp', '.tiff'])
  private static readonly IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/bmp', 'image/webp', 'image/tiff'])

  matches(extension: string, mime: string | null): boolean {
    return RejectImageParserProvider.IMAGE_EXTENSIONS.has(extension.toLowerCase())
      || (mime !== null && RejectImageParserProvider.IMAGE_MIMES.has(mime.toLowerCase()))
  }

  parse(_bytes: Uint8Array, extension: string, _mime: string | null): Promise<ParserResult> {
    return Promise.reject(new ParserProviderError('kb-unsupported-type', `图片/扫描件不支持解析（${extension}）；OCR 是 P2+ 决策项`))
  }
}

// ── 分发点（唯一格式分发处；首个匹配者胜，图片拒绝优先于兜底文本）──

const PROVIDERS: readonly ParserProvider[] = [
  new RejectImageParserProvider(),
  new TextParserProvider(),
  new PdfParserProvider(),
  new DocxParserProvider(),
  new XlsxParserProvider(),
]

/** 按 mime/扩展名选 Provider 并解析（v0.2 §3.1 约束 3：这是唯一分发处）。 */
export async function parseWithProvider(bytes: Uint8Array, extension: string, mime: string | null): Promise<ParserResult> {
  const provider = PROVIDERS.find((p) => p.matches(extension.toLowerCase(), mime))
  if (!provider) {
    throw new ParserProviderError('kb-unsupported-type', `不支持的文件类型：${extension || mime || '未知'}`)
  }
  const result = await provider.parse(bytes, extension.toLowerCase(), mime)
  if (result.text.trim().length === 0) {
    throw new ParserProviderError('kb-content-empty', '文档规范化后为空')
  }
  return result
}

// ── 共用工具 ──

function finish(text: string, sections: readonly ParsedSection[]): ParserResult {
  return { text, sections, sha256: createHash('sha256').update(text, 'utf8').digest('hex') }
}

function normalizeWhitespace(raw: string): string {
  return raw.replace(/\r\n?/g, '\n').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim()
}

function isModuleNotFound(error: unknown): boolean {
  return (error as { code?: string })?.code === 'ERR_MODULE_NOT_FOUND'
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

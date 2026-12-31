/**
 * K2 可选解析器依赖的动态加载垫片。
 *
 * pdf-parse/mammoth/xlsx 是**可选依赖**（v0.2 §五：接口先行、实现最少；
 * 未安装返回 kb-parser-unavailable，装配期不崩溃）。TypeScript 对动态
 * import 的模块解析需要类型声明，这里集中声明三包的**最小使用面**，
 * 不引入 @types（避免给不用解析器的装配方强加类型依赖）。
 *
 * 隔离方式：本文件是唯一 import 这三个包的地方；tsc 用 moduleResolution
 * 解析不到实体包时靠下方 declare module 兜底（依赖已安装则优先真实类型）。
 */

export interface PdfParsePage {
  text?: string
}

export interface PdfParseResult {
  text?: string
  pages?: PdfParsePage[]
  total?: number
}

/**
 * pdf-parse v2 API（实测 2026-11-19）：`new PDFParse({ data }).getText()`，
 * 返回 { pages: [{text}], text, total }；用完必须 destroy()。
 */
export interface PdfParseInstance {
  getText(): Promise<PdfParseResult>
  destroy(): Promise<void>
}

export interface PdfParseCtor {
  new (options: { data: Uint8Array }): PdfParseInstance
}

export interface MammothExtractResult {
  value: string
}

export interface MammothApi {
  extractRawText(input: { buffer: Buffer }): Promise<MammothExtractResult>
}

export interface XlsxWorkbook {
  SheetNames: string[]
  Sheets: Record<string, unknown>
}

export interface XlsxApi {
  read(data: Buffer, opts: { type: string }): XlsxWorkbook
  utils: { sheet_to_csv(sheet: unknown): string }
}

/** 动态加载 pdf-parse v2 构造器（named export PDFParse；无 default 导出）。 */
export async function importPdfParse(): Promise<PdfParseCtor> {
  const mod = (await import('pdf-parse')) as { default?: unknown; PDFParse?: unknown }
  const ctor = typeof mod.PDFParse === 'function' ? mod.PDFParse : mod.default
  if (typeof ctor !== 'function') throw new TypeError('pdf-parse 无 PDFParse 导出')
  return ctor as PdfParseCtor
}

export async function importMammoth(): Promise<MammothApi> {
  const mod = (await import('mammoth')) as { default?: unknown }
  const impl = (typeof mod.default === 'object' && mod.default !== null ? mod.default : mod) as unknown
  const api = impl as Partial<MammothApi> | undefined
  if (!api || typeof api.extractRawText !== 'function') throw new TypeError('mammoth 无 extractRawText 导出')
  return api as MammothApi
}

export async function importXlsx(): Promise<XlsxApi> {
  const mod = (await import('xlsx')) as { default?: unknown }
  const impl = (typeof mod.default === 'object' && mod.default !== null ? mod.default : mod) as unknown
  const api = impl as Partial<XlsxApi> | undefined
  if (!api || typeof api.read !== 'function' || typeof api.utils?.sheet_to_csv !== 'function') {
    throw new TypeError('xlsx 无 read/sheet_to_csv 导出')
  }
  return api as XlsxApi
}

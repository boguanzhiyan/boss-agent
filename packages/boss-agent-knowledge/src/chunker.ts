/**
 * K1 分块：结构感知优先（空行段落/Markdown 标题边界），目标 500 字、50 字重叠、2000 字硬顶。
 * 语义：不切词、不产生空块；单块内容超硬顶时按句子/硬顶强制切分。
 */
import { createHash } from 'node:crypto'

export interface Chunk {
  readonly seq: number
  readonly content: string
}

const TARGET = 500
const OVERLAP = 50
const HARD_LIMIT = 2000

export function chunkText(text: string): Chunk[] {
  const paragraphs = text
    .split(/\n{2,}|(?<=\n)#{1,6} /)
    .map((p) => p.trim())
    .filter((p) => p.length > 0)
  if (paragraphs.length === 0) return []

  // 组段：短段合并到目标大小；超硬顶的段落先强制切
  const blocks: string[] = []
  let buf = ''
  for (const p of paragraphs) {
    if (p.length > HARD_LIMIT) {
      if (buf.length > 0) blocks.push(buf)
      buf = ''
      for (const piece of splitOversized(p)) blocks.push(piece)
      continue
    }
    if (buf.length === 0) buf = p
    else if (buf.length + p.length + 1 <= TARGET) buf += '\n' + p
    else {
      blocks.push(buf)
      buf = p
    }
  }
  if (buf.length > 0) blocks.push(buf)
  return blocks.map((content, seq) => ({ seq, content }))
}

/** 超硬顶段落：按句子边界尽量切，句子超硬顶再按硬顶硬切；相邻块保留重叠。 */
function splitOversized(p: string): string[] {
  const sentences = p.split(/(?<=[。！？.!?])/).filter((s) => s.trim().length > 0)
  const out: string[] = []
  let buf = ''
  const flush = () => {
    if (buf.trim().length > 0) out.push(buf.trim())
    buf = out.length > 0 ? out[out.length - 1]!.slice(-OVERLAP) : ''
  }
  for (const s of sentences) {
    if (s.length > HARD_LIMIT) {
      for (let i = 0; i < s.length; i += HARD_LIMIT - OVERLAP) out.push(s.slice(i, i + HARD_LIMIT).trim())
      buf = ''
      continue
    }
    if (buf.length + s.length > TARGET) flush()
    buf += s
  }
  if (buf.trim().length > 0) out.push(buf.trim())
  return out
}

/** 确定性 chunkId（契约：sha256(documentId:version:seq) 截 32B hex）。 */
export function chunkId(documentId: string, version: number, seq: number): string {
  return createHash('sha256').update(`${documentId}:${version}:${seq}`, 'utf8').digest('hex').slice(0, 32)
}

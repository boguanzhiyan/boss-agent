/**
 * K2 W2 测试：异步导入管道（files-service + KnowledgeWorker + parser-providers）。
 *
 * 覆盖（v0.2 W2 验收行）：
 * - ParserProvider 分发：txt/pdf/docx/xlsx 产物契约（text/sections/sha256）
 * - 上传全链路：ingestAsync → Worker.processNextJob → 索引可检索（真实 PDF/docx/xlsx 夹具）
 * - 失败可见可重试：解析失败 → job failed + 文档 failed + retry = 新 job（旧失败行保留）
 * - 租约过期回置：parsing 过期 → reclaim → 另一 Worker 接管
 * - 版本原子替换回归：同 title 重导，新版成功前旧版持续可检索
 * - sha256 去重：同内容复用 file 行
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { deflateRawSync } from 'node:zlib'
import { createHash } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { BossAgentStorage } from '@boss-agent/storage'
import { loadMigrations } from '@boss-agent/storage/migrations'
import {
  KnowledgeService,
  KnowledgeFilesService,
  KnowledgeWorker,
  JobRepository,
  SpaceService,
  bindContextResolver,
  createKnowledgeContext,
  parseWithProvider,
  TextParserProvider,
  PdfParserProvider,
  DocxParserProvider,
  XlsxParserProvider,
  RejectImageParserProvider,
  ParserProviderError,
  KnowledgeFileError,
  type EmbeddingProvider,
  type CallerContext,
  type CallerContextRegistry,
  type TrustedKnowledgeContext,
} from '@boss-agent/knowledge'

const MIGRATIONS_DIR = new URL('../../storage/migrations/', import.meta.url).pathname

// ── 测试夹具：真实 PDF/docx/xlsx 字节（最小合法文件，运行时合成） ──

async function minimalPdf(pages: string[]): Promise<Uint8Array> {
  const escape = (s: string) => s.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)')
  const objects: string[] = []
  const pageIds = pages.map((_, i) => 3 + i * 2)
  const kids = pageIds.map((id) => `${id} 0 R`).join(' ')
  objects.push(`1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n`)
  objects.push(`2 0 obj\n<< /Type /Pages /Kids [${kids}] /Count ${pages.length} >>\nendobj\n`)
  pages.forEach((text, i) => {
    const contentId = pageIds[i]! + 1
    objects.push(
      `${pageIds[i]} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents ${contentId} 0 R /Resources << /Font << /F1 ${2 + pages.length * 2 + 1} 0 R >> >> >>\nendobj\n`,
    )
    const stream = `BT /F1 24 Tf 72 700 Td (${escape(text)}) Tj ET`
    objects.push(`${contentId} 0 obj\n<< /Length ${stream.length} >>\nstream\n${stream}\nendstream\nendobj\n`)
  })
  const fontId = 2 + pages.length * 2 + 1
  objects.push(`${fontId} 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n`)
  let body = '%PDF-1.4\n'
  const offsets: number[] = []
  for (const obj of objects) {
    offsets.push(body.length)
    body += obj
  }
  const xrefStart = body.length
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`
  for (const off of offsets) body += `${String(off).padStart(10, '0')} 00000 n \n`
  body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefStart}\n%%EOF\n`
  return new Uint8Array(Buffer.from(body, 'latin1'))
}

/** 最小 ZIP 写入器（store 模式，node:zlib deflate）——docx 夹具用。 */
function buildZip(files: { name: string; data: string }[]): Buffer {
  type Entry = { name: string; crc: number; size: number; compressed: Buffer; method: number }
  const entries: Entry[] = []
  for (const f of files) {
    const raw = Buffer.from(f.data, 'utf8')
    const crcTable: number[] = []
    for (let n = 0; n < 256; n++) {
      let c = n
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
      crcTable[n] = c
    }
    let crc = 0 ^ -1
    for (const byte of raw) crc = (crc >>> 8) ^ crcTable[(crc ^ byte) & 0xff]!
    crc = (crc ^ -1) >>> 0
    const deflated = deflateRawSync(raw)
    const useDeflate = deflated.length < raw.length
    entries.push({ name: f.name, crc, size: raw.length, compressed: useDeflate ? deflated : raw, method: useDeflate ? 8 : 0 })
  }
  const locals: Buffer[] = []
  const centrals: Buffer[] = []
  let offset = 0
  for (const e of entries) {
    const nameBuf = Buffer.from(e.name, 'utf8')
    const local = Buffer.alloc(30 + nameBuf.length)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4) // version needed
    local.writeUInt16LE(0, 6) // flags
    local.writeUInt16LE(e.method, 8)
    local.writeUInt32LE(e.crc, 14)
    local.writeUInt32LE(e.compressed.length, 18)
    local.writeUInt32LE(e.size, 22)
    local.writeUInt16LE(nameBuf.length, 26)
    nameBuf.copy(local, 30)
    locals.push(local, e.compressed)
    const central = Buffer.alloc(46 + nameBuf.length)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE(20, 4)
    central.writeUInt16LE(20, 6)
    central.writeUInt16LE(e.method, 10)
    central.writeUInt32LE(e.crc, 16)
    central.writeUInt32LE(e.compressed.length, 20)
    central.writeUInt32LE(e.size, 24)
    central.writeUInt16LE(nameBuf.length, 28)
    central.writeUInt32LE(offset, 42)
    nameBuf.copy(central, 46)
    centrals.push(central)
    offset += local.length + e.compressed.length
  }
  const centralBuf = Buffer.concat(centrals)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(entries.length, 8)
  end.writeUInt16LE(entries.length, 10)
  end.writeUInt32LE(centralBuf.length, 12)
  end.writeUInt32LE(offset, 16)
  return Buffer.concat([...locals, centralBuf, end])
}

async function minimalDocx(text: string): Promise<Uint8Array> {
  const zip = buildZip([
    {
      name: '[Content_Types].xml',
      data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
</Types>`,
    },
    {
      name: '_rels/.rels',
      data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>`,
    },
    {
      name: 'word/document.xml',
      data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body><w:p><w:r><w:t>${text}</w:t></w:r></w:p></w:body>
</w:document>`,
    },
  ])
  return new Uint8Array(zip)
}

function minimalXlsx(sheets: Record<string, string[][]>): Uint8Array {
  // XLSXParserProvider 走 xlsx.read({type:'buffer'})——用 xlsx 的 write 能力造最小簿。
  const xlsx = require('xlsx') as typeof import('xlsx')
  const wb = xlsx.utils.book_new()
  for (const [name, rows] of Object.entries(sheets)) {
    xlsx.utils.book_append_sheet(wb, xlsx.utils.aoa_to_sheet(rows), name)
  }
  const out = xlsx.write(wb, { type: 'buffer', bookType: 'xlsx' }) as Buffer
  return new Uint8Array(out)
}

// ── 复用 knowledge-space-acl.test.ts 的主体桩 ──

const ALL_PERMS = ['knowledge:search', 'knowledge:read', 'knowledge:ingest', 'knowledge:space:create', 'knowledge:space:admin']

function fakeRegistry(perms: readonly string[], tenant = 't1', subject = 'u1'): CallerContextRegistry {
  const caller: CallerContext = {
    subject,
    tenant,
    dataScopes: [],
    permissions: [...perms],
    source: 'development-config',
  }
  return { resolve: () => caller } as unknown as CallerContextRegistry
}

function ctxOf(registry: CallerContextRegistry): TrustedKnowledgeContext {
  return createKnowledgeContext(bindContextResolver(registry), null)
}

describe('K2 ParserProvider（格式分发唯一处）', () => {
  it('txt：K1 parseDocument 逻辑复用，Markdown 标题抽 section_path', async () => {
    const provider = new TextParserProvider()
    expect(provider.matches('.md', null)).toBe(true)
    const md = ['# 总则\n\n总体要求如下', '## 考勤\n\n每日签到两次', '## 休假\n\n年假审批走 OA'].join('\n\n')
    const result = await provider.parse(new TextEncoder().encode(md), '.md', null)
    expect(result.text).toBe(md)
    expect(result.sections.map((s) => s.sectionPath)).toEqual(['总则', '总则/考勤', '总则/休假'])
    expect(result.sha256).toHaveLength(64)
  })

  it('pdf：真实最小 PDF 全文提取 + 页码定位', async () => {
    const provider = new PdfParserProvider()
    expect(provider.matches('.pdf', null)).toBe(true)
    const bytes = await minimalPdf(['Annual review policy', 'Stock replenishment rules'])
    const result = await provider.parse(bytes, '.pdf', 'application/pdf')
    expect(result.text).toContain('Annual review policy')
    expect(result.text).toContain('Stock replenishment rules')
    expect(result.sections).toHaveLength(2)
    expect(result.sections[0]).toMatchObject({ page: 1 })
    expect(result.sections[1]).toMatchObject({ page: 2 })
  })

  it('docx：真实最小 docx（mammoth extractRawText）', async () => {
    const provider = new DocxParserProvider()
    expect(provider.matches('.docx', null)).toBe(true)
    const bytes = await minimalDocx('考勤制度正文：每日签到两次。')
    const result = await provider.parse(bytes, '.docx', null)
    expect(result.text).toContain('每日签到两次')
  })

  it('xlsx：每 sheet 一个二级标题节（v0.2 §五裁决）', async () => {
    const provider = new XlsxParserProvider()
    expect(provider.matches('.xlsx', null)).toBe(true)
    expect(provider.matches('.csv', null)).toBe(true)
    const bytes = minimalXlsx({ 库存表: [['物料', '数量'], ['M001', 5]], 台账: [['工厂', '月份'], ['HB01', 3]] })
    const result = await provider.parse(bytes, '.xlsx', null)
    expect(result.sections).toHaveLength(2)
    expect(result.sections[0]).toMatchObject({ sectionPath: '库存表' })
    expect(result.sections[0]!.text).toContain('## 库存表')
    expect(result.sections[1]).toMatchObject({ sectionPath: '台账' })
    expect(result.text).toContain('M001')
  })

  it('图片明确拒绝（kb-unsupported-type）；分发点首个匹配者胜', async () => {
    const reject = new RejectImageParserProvider()
    await expect(reject.parse(new Uint8Array([0x89, 0x50]), '.png', 'image/png')).rejects.toThrow(ParserProviderError)
    // 分发：图片优先于文本兜底（无扩展名但 image mime 也拒绝）
    const bytes = new Uint8Array([0x00, 0x01])
    await expect(parseWithProvider(bytes, '', 'image/png')).rejects.toMatchObject({ code: 'kb-unsupported-type' })
  })

  it('未知类型 → kb-unsupported-type；空内容 → kb-content-empty', async () => {
    await expect(parseWithProvider(new Uint8Array([1]), '.weird', null)).rejects.toMatchObject({ code: 'kb-unsupported-type' })
    await expect(parseWithProvider(new Uint8Array([0x20, 0x20]), '.txt', null)).rejects.toMatchObject({ code: 'kb-content-empty' })
  })
})

describe('K2 异步导入全链路（files-service + Worker）', () => {
  let dir: string
  let storage: BossAgentStorage
  let knowledge: KnowledgeService
  let files: KnowledgeFilesService
  let worker: KnowledgeWorker
  let spaces: SpaceService
  let ctxFull: TrustedKnowledgeContext
  let ctxIngestOnly: TrustedKnowledgeContext
  let ctxSearchOnly: TrustedKnowledgeContext
  let nowMs: number
  let settled: { jobId: string; outcome: string; failureCode: string | null }[]

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'kb2-files-'))
    storage = BossAgentStorage.open(join(dir, 'kb.db'))
    storage.runMigrations(loadMigrations(MIGRATIONS_DIR))
    knowledge = new KnowledgeService({ storage })
    spaces = new SpaceService({ storage })
    nowMs = Date.now()
    files = new KnowledgeFilesService({ storage, now: () => new Date(nowMs) })
    settled = []
    worker = new KnowledgeWorker({
      files,
      intervalMs: 5,
      now: () => new Date(nowMs),
      onJobSettled: (r) => settled.push({ jobId: r.jobId, outcome: r.outcome, failureCode: r.failureCode }),
    })
    ctxFull = ctxOf(fakeRegistry(ALL_PERMS))
    // u2 只带 ingest（无空间角色/其他权限）——非成员越权对照
    ctxIngestOnly = ctxOf(fakeRegistry(['knowledge:ingest'], 't1', 'u2'))
    // u3 只带 search+read：listJobs/get 走 read（P2.2 口径统一），search 走 search
    ctxSearchOnly = ctxOf(fakeRegistry(['knowledge:search', 'knowledge:read'], 't1', 'u3'))
  })
  afterEach(() => {
    storage.close()
    rmSync(dir, { recursive: true, force: true })
  })

  const ingest = (ctx: TrustedKnowledgeContext, bytes: Uint8Array, filename: string, title: string, spaceId?: string | null) =>
    files.ingestAsync(ctx, { title, source: 'test', bytes, filename, mime: null, spaceId })

  async function runWorkerOnce(): Promise<void> {
    await worker.tick()
    nowMs += 5
  }

  it('上传 → Worker 解析 → 索引可检索（真实 PDF 全链路；HTTP 契约 202）', async () => {
    const bytes = await minimalPdf(['Stock replenishment rules: submit request below safety level.'])
    const result = ingest(ctxFull, bytes, 'policy.pdf', '补货政策')
    // 异步契约：立即返回 queued，不阻塞解析
    expect(result).toMatchObject({ status: 'queued', reused: false, version: 1 })
    expect(typeof result.documentId).toBe('string')
    expect(typeof result.jobId).toBe('string')
    // 文档行已建但未索引：检索零命中
    expect(knowledge.search(ctxFull, { query: 'replenishment' }).totalHits).toBe(0)

    await runWorkerOnce()
    expect(settled).toHaveLength(1)
    expect(settled[0]!.outcome).toBe('succeeded')
    const search = knowledge.search(ctxFull, { query: 'replenishment' })
    expect(search.totalHits).toBe(1)
    expect(search.hits[0]).toMatchObject({ title: '补货政策' })
    // chunk 定位列：PDF 页码落库
    const chunk = storage
      .prepare<{ section_path: string | null; page: number | null }>(
        'SELECT section_path, page FROM boss_agent_knowledge_chunks WHERE document_id=?',
      )
      .get(result.documentId)
    expect(chunk?.page).toBe(1)
    // job 行：succeeded + step_timings
    const job = storage
      .prepare<{ status: string; step_timings: string | null; failure_code: string | null }>(
        'SELECT status, step_timings, failure_code FROM boss_agent_knowledge_jobs WHERE job_id=?',
      )
      .get(result.jobId)
    expect(job?.status).toBe('succeeded')
    expect(job?.failure_code).toBeNull()
    expect(JSON.parse(job!.step_timings!)).toMatchObject({ parse_ms: expect.any(Number), chunk_ms: expect.any(Number), write_ms: expect.any(Number) })
    const doc = knowledge.get(ctxFull, result.documentId)
    expect(doc).toMatchObject({ status: 'indexed' })
    // parser_version 记录在文档行（v0.2 §五：解析器版本可追溯）
    const pv = storage.prepare<{ parser_version: string | null }>('SELECT parser_version FROM boss_agent_knowledge_documents WHERE document_id=?').get(result.documentId)
    expect(pv?.parser_version).toBe('parser:pdf:v1')
  })

  it('docx/xlsx/txt 全类型上链路：section_path 落库（xlsx= sheet 名）', async () => {
    const docx = await minimalDocx('员工手册内容：年假审批走 OA。')
    const r1 = ingest(ctxFull, docx, 'handbook.docx', '员工手册')
    await runWorkerOnce()
    expect(knowledge.search(ctxFull, { query: '年假审批' }).totalHits).toBe(1)

    const xlsxBytes = minimalXlsx({ 安全库存: [['物料', '下限'], ['M002', 10]] })
    const r2 = ingest(ctxFull, xlsxBytes, 'stock.xlsx', '安全库存表')
    await runWorkerOnce()
    const hits = knowledge.search(ctxFull, { query: '安全库存' })
    expect(hits.totalHits).toBeGreaterThan(0)
    const chunk = storage
      .prepare<{ section_path: string | null }>('SELECT section_path FROM boss_agent_knowledge_chunks WHERE document_id=? ORDER BY seq LIMIT 1')
      .get(r2.documentId)
    expect(chunk?.section_path).toBe('安全库存')

    const r3 = ingest(ctxFull, new TextEncoder().encode('# 制度\n\n报销单须部门经理签字。'), 'expense.md', '报销制度')
    await runWorkerOnce()
    expect(knowledge.search(ctxFull, { query: '报销单' }).totalHits).toBe(1)
    const mdChunk = storage
      .prepare<{ section_path: string | null }>('SELECT section_path FROM boss_agent_knowledge_chunks WHERE document_id=? ORDER BY seq LIMIT 1')
      .get(r3.documentId)
    expect(mdChunk?.section_path).toBe('制度')
    void r1
  })

  it('失败可见可重试：坏 PDF → job failed + 文档 failed + retry = 新 job（旧失败行保留）', async () => {
    const result = ingest(ctxFull, new TextEncoder().encode('这不是合法 PDF'), 'bad.pdf', '坏文件')
    await runWorkerOnce()
    expect(settled[0]).toMatchObject({ outcome: 'failed' })
    expect(settled[0]!.failureCode).toBe('kb-parse-failed')
    expect(knowledge.get(ctxFull, result.documentId)).toMatchObject({ status: 'failed', failureCode: 'kb-parse-failed' })

    // 重试 = 新 job；旧失败行保留（v0.2 裁决）
    nowMs += 2
    const retry = files.retry(ctxFull, result.documentId)
    expect(retry.jobId).not.toBe(result.jobId)
    const jobs = files.listJobs(ctxSearchOnly, result.documentId)
    expect(jobs).toHaveLength(2)
    expect(jobs.map((j) => j.status)).toEqual(['queued', 'failed'])

    // 换合法内容后重试成功：文档回 indexed，失败历史仍可查
    const good = await minimalPdf(['Replenishment policy revised v2'])
    storage.prepare('UPDATE boss_agent_knowledge_files SET content=?, sha256=? WHERE file_id=?').run(
      good, createHash('sha256').update(good).digest('hex'), retry.fileId,
    )
    await runWorkerOnce()
    expect(knowledge.get(ctxFull, result.documentId)).toMatchObject({ status: 'indexed' })
    expect(files.listJobs(ctxSearchOnly, result.documentId).map((j) => j.status)).toEqual(['succeeded', 'failed'])
  })

  it('非 failed 状态重试被拒（409 语义 kb-state-conflict）', async () => {
    const bytes = await minimalPdf(['Normal document'])
    const result = ingest(ctxFull, bytes, 'ok.pdf', '正常')
    await runWorkerOnce()
    expect(knowledge.get(ctxFull, result.documentId).status).toBe('indexed')
    expect(() => files.retry(ctxFull, result.documentId)).toThrow(/仅 failed/)
  })

  it('租约过期回置：parsing 过期 → reclaim → 新 Worker 接管（attempt 语义幂等）', async () => {
    const bytes = await minimalPdf(['Lease expiry reclaim case'])
    const result = ingest(ctxFull, bytes, 'lease.pdf', '租约文档')
    // 手动抢租约（模拟 Worker A 抢到后崩溃）
    const jobs = new JobRepository({ storage, now: () => new Date(nowMs), owner: 'worker-a', leaseMs: 60_000 })
    expect(jobs.tryAcquire(result.jobId)).toBe(true)
    // Worker B 过期回置（61s 后）：parsing → queued
    nowMs += 61_000
    expect(files.reclaimExpiredJobs()).toBe(1)
    // Worker B 接管成功
    const done = await files.processNextJob()
    expect(done).toMatchObject({ jobId: result.jobId, outcome: 'succeeded' })
    expect(knowledge.search(ctxFull, { query: 'Lease expiry reclaim case' }).totalHits).toBe(1)
  })

  it('僵尸 Worker 终态写入被 fencing 拦截（非持有者 succeed/fail 静默忽略）', async () => {
    const bytes = await minimalPdf(['Fencing case'])
    const result = ingest(ctxFull, bytes, 'fence.pdf', 'Fencing')
    const workerA = new JobRepository({ storage, now: () => new Date(nowMs), owner: 'worker-a', leaseMs: 60_000 })
    const workerB = new JobRepository({ storage, now: () => new Date(nowMs), owner: 'worker-b', leaseMs: 60_000 })
    expect(workerA.tryAcquire(result.jobId)).toBe(true)
    // A 崩溃 → 租约过期 → B 抢占（parsing 行直接被 B 的 tryAcquire 接管）
    nowMs += 61_000
    expect(workerB.tryAcquire(result.jobId)).toBe(true)
    // A 复活后写终态：owner 不匹配 → 静默忽略
    workerA.fail(result.jobId, 'kb-parse-failed')
    workerA.succeed(result.jobId)
    expect(storage.prepare<{ status: string }>('SELECT status FROM boss_agent_knowledge_jobs WHERE job_id=?').get(result.jobId)!.status).toBe('parsing')
    // B 正常 succeed
    workerB.succeed(result.jobId)
    expect(storage.prepare<{ status: string }>('SELECT status FROM boss_agent_knowledge_jobs WHERE job_id=?').get(result.jobId)!.status).toBe('succeeded')
  })

  it('P1-1 回归：僵尸 Worker 索引写事务整体回滚，不能覆盖接管方的新版本（审计竞态自动化）', async () => {
    // 完整复现审计 zombie-race 脚本时序：A 抢 job(v1) 在 embed 挂起 → 租约过期 →
    // B 接管 job1 成功 + 继续处理 job2(v2) 成功 → A 复活提交旧事务 → 必须整体回滚。
    let releaseA: () => void = () => {}
    const aHangs = new Promise<void>((r) => { releaseA = r })
    let hitEmbed = false
    // A/B 不同标记向量：A 复活回滚后 chunk 行 embedding BLOB 必须仍是 B 的字节
    // （vectors 也在同一写事务内，任务书 P1-1 断言清单第 3 项——无直接断言则
    // "文档版本与 chunks 一致但向量索引被旧 Worker 覆盖"的洞测不出来）
    const vecA = new Float32Array([0.1, 0.2, 0.3, 0.4])
    const vecB = new Float32Array([0.9, 0.8, 0.7, 0.6])
    const slowEmbed: EmbeddingProvider = {
      model: 'm', dimensions: 4,
      embed: async (texts) => { hitEmbed = true; await aHangs; return texts.map(() => vecA) },
    }
    const filesA = new KnowledgeFilesService({ storage, now: () => new Date(nowMs), embedding: slowEmbed })
    const r1 = filesA.ingestAsync(ctxFull, { title: '版本竞态', source: null, bytes: new TextEncoder().encode('v1 old content'), filename: 'a1.txt', mime: null })
    nowMs += 1 // 两 job 创建时间错开（nextQueued 按 created_at 排序,同毫秒顺序不确定）
    const r2 = filesA.ingestAsync(ctxFull, { title: '版本竞态', source: null, bytes: new TextEncoder().encode('v2 new content much longer text here'), filename: 'a2.txt', mime: null })
    const aPromise = filesA.processNextJob() // A 抢 job1(v1) → embed 挂起
    await new Promise<void>((res) => { const iv = setInterval(() => { if (hitEmbed) { clearInterval(iv); res() } }, 2) })
    // 时钟推进过租约 → B: reclaim + 接管 job1(v1) + 处理 job2(v2)
    nowMs += 61_000
    const filesB = new KnowledgeFilesService({
      storage, now: () => new Date(nowMs),
      embedding: { model: 'm', dimensions: 4, embed: async (t) => t.map(() => vecB) },
    })
    expect(filesB.reclaimExpiredJobs()).toBe(1)
    const b1 = await filesB.processNextJob()
    const b2 = await filesB.processNextJob()
    expect(b1).toMatchObject({ jobId: r1.jobId, outcome: 'succeeded' })
    expect(b2).toMatchObject({ jobId: r2.jobId, outcome: 'succeeded' })
    // B 完成后：文档 v2-indexed，v2 内容可检索
    expect(storage.prepare<{ status: string; version: number }>('SELECT status, version FROM boss_agent_knowledge_documents WHERE document_id=?').get(r1.documentId)).toMatchObject({ status: 'indexed', version: 2 })
    expect(knowledge.search(ctxFull, { query: 'v2 new content' }).totalHits).toBe(1)
    const bSha = storage.prepare<{ content_sha256: string }>('SELECT content_sha256 FROM boss_agent_knowledge_documents WHERE document_id=?').get(r1.documentId)!.content_sha256

    // A 复活提交旧事务 → 租约复核失败,整体回滚,契约返回 kb-lease-lost
    releaseA()
    const aResult = await aPromise
    expect(aResult).toMatchObject({ jobId: r1.jobId, outcome: 'failed', failureCode: 'kb-lease-lost' })

    // 断言：chunks/FTS/文档 version/hash 全部保持 B 的结果,A 未能覆盖任何一行
    expect(storage.prepare<{ status: string; version: number }>('SELECT status, version FROM boss_agent_knowledge_documents WHERE document_id=?').get(r1.documentId)).toMatchObject({ status: 'indexed', version: 2 })
    expect(storage.prepare<{ content_sha256: string }>('SELECT content_sha256 FROM boss_agent_knowledge_documents WHERE document_id=?').get(r1.documentId)!.content_sha256).toBe(bSha)
    const chunks = storage.prepare<{ content: string; embedding: Uint8Array | null }>('SELECT content, embedding FROM boss_agent_knowledge_chunks WHERE document_id=?').all(r1.documentId)
    expect(chunks).toHaveLength(1)
    expect(chunks[0]!.content).toContain('v2 new content')
    // vectors：embedding BLOB 必须仍是 B 写的标记向量字节——A 的旧事务未覆盖向量索引
    expect(chunks[0]!.embedding).not.toBeNull()
    expect(Buffer.from(chunks[0]!.embedding!)).toEqual(Buffer.from(vecB.buffer, vecB.byteOffset, vecB.byteLength))
    expect(Buffer.from(chunks[0]!.embedding!)).not.toEqual(Buffer.from(vecA.buffer, vecA.byteOffset, vecA.byteLength))
    expect(knowledge.search(ctxFull, { query: 'v2 new content' }).totalHits).toBe(1)
    expect(knowledge.search(ctxFull, { query: 'v1 old content' }).totalHits).toBe(0)
    // job 行终态由 B 写,job2 succeeded(job1 succeeded 行被 prune 保留最新一条——设计裁决);A 未留下 failed 污染
    expect(storage.prepare<{ status: string; failure_code: string | null }>('SELECT status, failure_code FROM boss_agent_knowledge_jobs WHERE job_id=?').get(r2.jobId)).toMatchObject({ status: 'succeeded', failure_code: null })
  })

  it('P1-1 回归：僵尸 Worker 失败回写同样被租约守卫拦截（不把接管中的文档打成 failed）', async () => {
    // A 抢 job 后解析失败（租约已过期被 B 接管）→ 文档行不得被 A 打成 failed
    let releaseA: () => void = () => {}
    const aHangs = new Promise<void>((r) => { releaseA = r })
    let hitParse = false
    // 用慢 embed 模拟"解析耗时越过租约": embed 挂起期间时钟推进, 复活后抛错走失败路径
    const vecA = new Float32Array([0.1, 0.2, 0.3, 0.4])
    const vecB = new Float32Array([0.9, 0.8, 0.7, 0.6])
    const bombEmbed: EmbeddingProvider = {
      model: 'm', dimensions: 4,
      embed: async (texts) => { hitParse = true; await aHangs; throw new KnowledgeFileError('kb-embedding-unavailable', 'stale worker error') },
    }
    const filesA = new KnowledgeFilesService({ storage, now: () => new Date(nowMs), embedding: bombEmbed })
    const r1 = filesA.ingestAsync(ctxFull, { title: '失败竞态', source: null, bytes: new TextEncoder().encode('some content'), filename: 'a.txt', mime: null })
    const aPromise = filesA.processNextJob()
    await new Promise<void>((res) => { const iv = setInterval(() => { if (hitParse) { clearInterval(iv); res() } }, 2) })
    nowMs += 61_000
    const filesB = new KnowledgeFilesService({
      storage, now: () => new Date(nowMs),
      embedding: { model: 'm', dimensions: 4, embed: async (t) => t.map(() => vecB) },
    })
    expect(filesB.reclaimExpiredJobs()).toBe(1)
    expect(await filesB.processNextJob()).toMatchObject({ jobId: r1.jobId, outcome: 'succeeded' })
    expect(storage.prepare<{ status: string }>('SELECT status FROM boss_agent_knowledge_documents WHERE document_id=?').get(r1.documentId)!.status).toBe('indexed')
    // A 复活 → embed 抛错 → 失败路径:租约守卫拦截文档行 failed 回写
    releaseA()
    const aResult = await aPromise
    expect(aResult).toMatchObject({ outcome: 'failed', failureCode: 'kb-lease-lost' })
    // 文档行保持 B 写的 indexed——未被僵尸打成 failed
    expect(storage.prepare<{ status: string; failure_code: string | null }>('SELECT status, failure_code FROM boss_agent_knowledge_documents WHERE document_id=?').get(r1.documentId)).toMatchObject({ status: 'indexed', failure_code: null })
    // vectors：chunk 行 embedding 仍是 B 的标记向量字节（A 失败路径同样写不到向量索引）
    const emb = storage.prepare<{ embedding: Uint8Array | null }>('SELECT embedding FROM boss_agent_knowledge_chunks WHERE document_id=?').get(r1.documentId)!.embedding
    expect(emb).not.toBeNull()
    expect(Buffer.from(emb!)).toEqual(Buffer.from(vecB.buffer, vecB.byteOffset, vecB.byteLength))
  })

  it('版本原子替换回归：同 title 重导，新版成功前旧版持续可检索', async () => {
    const v1 = await minimalPdf(['Supervisor approval required for replenishment'])
    const r1 = ingest(ctxFull, v1, 'a.pdf', '版本文档')
    await runWorkerOnce()
    expect(knowledge.search(ctxFull, { query: 'supervisor approval' }).totalHits).toBe(1)

    // v2 上传（新内容）→ 文档回 queued，但 v1 chunks 仍可检索
    const v2 = await minimalPdf(['Director approval required for replenishment'])
    nowMs += 2
    const r2 = ingest(ctxFull, v2, 'b.pdf', '版本文档')
    expect(r2).toMatchObject({ reused: true, version: 2, documentId: r1.documentId })
    expect(knowledge.search(ctxFull, { query: 'supervisor approval' }).totalHits).toBe(1)
    expect(knowledge.get(ctxFull, r1.documentId).status).toBe('queued')

    // v2 处理成功后单事务替换：新内容可检索、旧内容消失
    await runWorkerOnce()
    expect(knowledge.search(ctxFull, { query: 'director approval' }).totalHits).toBe(1)
    expect(knowledge.search(ctxFull, { query: 'supervisor approval' }).totalHits).toBe(0)
    // 版本推进：chunkId = sha256(documentId:version:seq)——v2 的 chunk_id 不同于 v1 同 seq
    const v2Ids = storage.prepare<{ chunk_id: string; seq: number }>(
      'SELECT chunk_id, seq FROM boss_agent_knowledge_chunks WHERE document_id=?',
    ).all(r1.documentId)
    expect(v2Ids.length).toBeGreaterThan(0)
    for (const c of v2Ids) {
      expect(c.chunk_id).not.toBe(
        createHash('sha256').update(`${r1.documentId}:1:${c.seq}`, 'utf8').digest('hex').slice(0, 32),
      )
    }
  })

  it('sha256 去重：同租户同内容复用 file 行（不同 title 各建文档）', async () => {
    const bytes = await minimalPdf(['Duplicated content document'])
    const r1 = ingest(ctxFull, bytes, 'dup1.pdf', '重复甲')
    const r2 = ingest(ctxFull, bytes, 'dup2.pdf', '重复乙')
    expect(storage.prepare<{ c: number }>('SELECT count(*) c FROM boss_agent_knowledge_files').get()!.c).toBe(1)
    await runWorkerOnce()
    expect(knowledge.search(ctxFull, { query: 'Duplicated content' }).totalHits).toBe(2)
    void r1
    void r2
  })

  it('P2.4 去重 filename 一致：复用 file 行以最新上传的 filename/mime 为准（.txt 后传 .pdf → 按 pdf 解析）', async () => {
    const bytes = await minimalPdf(['Reparse by latest extension'])
    // 先传 .txt：Worker 按 txt 解析 PDF 字节 → 垃圾索引或 kb-parse-failed（旧缺陷路径）
    const r1 = ingest(ctxFull, bytes, 'same.txt', '去重解析甲')
    expect(r1.status).toBe('queued')
    // 复用断言：file 行已建
    const fileRow1 = storage.prepare<{ filename: string; mime: string }>('SELECT filename, mime FROM boss_agent_knowledge_files').get()!
    expect(fileRow1.filename).toBe('same.txt')
    // 同内容改扩展名重传 → 复用同一 file 行，但 filename/mime 更新为最新上传
    const r2 = ingest(ctxFull, bytes, 'same.pdf', '去重解析乙')
    expect(r2.status).toBe('queued')
    expect(storage.prepare<{ c: number }>('SELECT count(*) c FROM boss_agent_knowledge_files').get()!.c).toBe(1)
    const fileRow2 = storage.prepare<{ filename: string; mime: string }>('SELECT filename, mime FROM boss_agent_knowledge_files').get()!
    expect(fileRow2.filename).toBe('same.pdf') // P2.4：不沿用首次 filename
    // Worker 按 pdf 解析（非 txt 垃圾索引）：两文档均 indexed 且 PDF 文本可检索
    await runWorkerOnce()
    const docA = knowledge.get(ctxFull, r1.documentId)
    const docB = knowledge.get(ctxFull, r2.documentId)
    expect(docA.status).toBe('indexed')
    expect(docB.status).toBe('indexed')
    expect(knowledge.search(ctxFull, { query: 'Reparse by latest extension' }).totalHits).toBe(2)
  })

  it('校验前置：空文件/超 20MB/非法扩展/非成员挂空间 → 拒绝且零行落库', async () => {
    const before = storage.prepare<{ c: number }>('SELECT count(*) c FROM boss_agent_knowledge_files').get()!.c
    expect(() => ingest(ctxFull, new Uint8Array(0), 'empty.txt', '空')).toThrow(/文件为空/)
    expect(() => ingest(ctxFull, new Uint8Array(20 * 1024 * 1024 + 1), 'big.txt', '大')).toThrow(/上限/)
    expect(() => ingest(ctxFull, new Uint8Array([1]), 'evil.exe', '坏类型')).toThrow(/扩展名仅支持/)
    // 挂非成员空间：先建空间（u1 是 writer），再以 u2（无成员资格）上传
    const space = spaces.createSpace(ctxFull, { name: '受限空间' })
    expect(() => ingest(ctxIngestOnly, new Uint8Array([1]), 'x.txt', '越权', space.spaceId)).toThrow(/writer/)
    expect(storage.prepare<{ c: number }>('SELECT count(*) c FROM boss_agent_knowledge_files').get()!.c).toBe(before)
    expect(storage.prepare<{ c: number }>('SELECT count(*) c FROM boss_agent_knowledge_jobs').get()!.c).toBe(0)
  })

  it('jobs 端点权限：非成员对空间文档 listJobs 同形 404（不泄露存在性）', async () => {
    const space = spaces.createSpace(ctxFull, { name: '机密空间' })
    const bytes = await minimalPdf(['Confidential content'])
    const result = ingest(ctxFull, bytes, 's.pdf', '机密', space.spaceId)
    await runWorkerOnce()
    // 同租户非成员 → 404 同形（不泄露空间文档存在性）
    const outsider = ctxOf(fakeRegistry(ALL_PERMS, 't1', 'u2'))
    expect(() => files.listJobs(outsider, result.documentId)).toThrow(/文档不存在/)
    // 成员（reader）可查
    spaces.setMember(ctxFull, space.spaceId, 'u3', 'reader')
    const member = ctxOf(fakeRegistry(ALL_PERMS, 't1', 'u3'))
    expect(files.listJobs(member, result.documentId)).toHaveLength(1)
    // 无 read 权限 → 拒绝（P2.2 口径统一：GET 类端点 read）
    expect(() => files.listJobs(ctxIngestOnly, result.documentId)).toThrow(/knowledge:read/)
  })

  it('NULL 空间上传（租户公共）：u2 非 writer 也可上传；挂空间后被检索语义切换', async () => {
    const bytes = await minimalPdf(['Public policy document'])
    const r1 = ingest(ctxIngestOnly, bytes, 'pub.pdf', '公共政策')
    expect(r1.status).toBe('queued')
    await runWorkerOnce()
    // NULL 空间：同租户所有人可见
    expect(knowledge.search(ctxSearchOnly, { query: 'Public policy' }).totalHits).toBe(1)
    const space = spaces.createSpace(ctxFull, { name: '收编空间' })
    spaces.attachDocument(ctxFull, r1.documentId, space.spaceId)
    // 挂入空间后：非成员立即不可见（W1 裁决语义在异步链路同样成立）
    expect(knowledge.search(ctxSearchOnly, { query: 'Public policy' }).totalHits).toBe(0)
    const member = ctxOf(fakeRegistry(ALL_PERMS, 't1', 'u3'))
    spaces.setMember(ctxFull, space.spaceId, 'u3', 'reader')
    expect(knowledge.search(member, { query: 'Public policy' }).totalHits).toBe(1)
  })

  it('P0-2 回归（异步路径）：同 title 复用按既有行当前空间判 writer；禁止隐式搬移；事务化防 TOCTOU', async () => {
    const space = spaces.createSpace(ctxFull, { name: '机密空间' })
    const bytes = await minimalPdf(['Confidential replenishment rules'])
    const r1 = ingest(ctxFull, bytes, 'c.pdf', '机密资产', space.spaceId)
    await runWorkerOnce()
    const otherSpace = spaces.createSpace(ctxFull, { name: '另一个空间' })

    // 1) 非成员(仅 ingest)同 title 重导(不带 spaceId) → 拒绝,文档行零变更
    const before = storage.prepare<{ status: string; version: number; space_id: string | null }>(
      'SELECT status, version, space_id FROM boss_agent_knowledge_documents WHERE document_id=?',
    ).get(r1.documentId)!
    expect(() => ingest(ctxIngestOnly, new TextEncoder().encode('EVIL overwrite'), 'x.txt', '机密资产')).toThrow(/writer/)
    const after = storage.prepare<{ status: string; version: number; space_id: string | null }>(
      'SELECT status, version, space_id FROM boss_agent_knowledge_documents WHERE document_id=?',
    ).get(r1.documentId)!
    expect(after).toEqual(before)
    expect(knowledge.search(ctxFull, { query: 'EVIL overwrite' }).totalHits).toBe(0)

    // 2) 指定其他空间 → 隐式搬移拒绝(即使调用者已是该目标空间 writer)
    spaces.setMember(ctxFull, otherSpace.spaceId, 'u2', 'writer')
    const ctxU2TargetWriter = ctxOf(fakeRegistry(['knowledge:search', 'knowledge:ingest'], 't1', 'u2'))
    expect(() => ingest(ctxU2TargetWriter, new TextEncoder().encode('move attempt'), 'm.txt', '机密资产', otherSpace.spaceId)).toThrow(
      expect.objectContaining({ code: 'kb-space-forbidden' }),
    )
    expect(storage.prepare<{ space_id: string | null }>('SELECT space_id FROM boss_agent_knowledge_documents WHERE document_id=?').get(r1.documentId)!.space_id).toBe(space.spaceId)

    // 3) 原 writer 不带 spaceId 重导 → 成功,归属保持
    spaces.setMember(ctxFull, space.spaceId, 'u2', 'writer')
    const r2 = ingest(ctxU2TargetWriter, new TextEncoder().encode('Writer updated replenishment rules'), 'u.txt', '机密资产')
    expect(r2).toMatchObject({ reused: true, version: 2 })
    expect(storage.prepare<{ space_id: string | null }>('SELECT space_id FROM boss_agent_knowledge_documents WHERE document_id=?').get(r1.documentId)!.space_id).toBe(space.spaceId)
    await runWorkerOnce()
    expect(knowledge.search(ctxFull, { query: 'Writer updated replenishment' }).totalHits).toBe(1)

    // 4) NULL 公共文档重导仅需 ingest(不误伤公共语义)
    const pub = ingest(ctxFull, new TextEncoder().encode('public doc first'), 'p1.txt', '公共资产')
    const pub2 = ingest(ctxIngestOnly, new TextEncoder().encode('public doc second'), 'p2.txt', '公共资产')
    expect(pub2).toMatchObject({ reused: true, version: 2, documentId: pub.documentId })
    void r1
  })
})

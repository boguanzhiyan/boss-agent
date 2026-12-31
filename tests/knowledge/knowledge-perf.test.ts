import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { BossAgentStorage } from '@boss-agent/storage'
import { loadMigrations } from '@boss-agent/storage/migrations'
import {
  KnowledgeService,
  bindContextResolver,
  createKnowledgeContext,
  parseDocument,
  type CallerContext,
  type CallerContextRegistry,
} from '@boss-agent/knowledge'

/**
 * 检索性能契约（k1-kickoff-review §六性能建议指标，实测校准 2026-10-20）。
 *
 * 回归价值：检索 SQL 的连接顺序是隐性性能契约——把 c.tenant=? 写进与 MATCH
 * 同一层 WHERE，SQLite 会先按租户索引取全量 rowid 再逐行走 FTS 虚表，
 * 同数据规模 p95 由 ~10ms 劣化到 7.5s+。此处以墙上时钟兜住该退化。
 */
function openDb() {
  const dir = mkdtempSync(join(tmpdir(), 'kb-perf-'))
  const storage = BossAgentStorage.open(join(dir, 'kb.db'))
  storage.runMigrations(loadMigrations(new URL('../../storage/migrations/', import.meta.url).pathname))
  return { dir, storage }
}

function registryFor(tenant: string, permissions: readonly string[]): CallerContextRegistry {
  const caller: CallerContext = {
    subject: 'u1',
    tenant,
    dataScopes: [],
    permissions: [...permissions],
    source: 'development-config',
  }
  return { resolve: () => caller } as unknown as CallerContextRegistry
}

describe('K1 知识库性能契约', () => {
  let dir: string
  let storage: BossAgentStorage
  let service: KnowledgeService
  let ctx: ReturnType<typeof createKnowledgeContext>

  beforeEach(() => {
    ;({ dir, storage } = openDb())
    service = new KnowledgeService({ storage })
    ctx = createKnowledgeContext(bindContextResolver(registryFor('t1', ['knowledge:search', 'knowledge:ingest'])), null)
  })

  afterEach(() => {
    storage.close()
    rmSync(dir, { recursive: true, force: true })
  })

  it('1 万 chunk 混合租户下检索 p95 ≤ 50ms；阶梯取回不因跨租户挤占少返回', () => {
    // 3 租户均分 3 万 chunk（跨租户挤占的最坏情形：命中全部文档）
    let n = 0
    while (storage.prepare('SELECT count(*) c FROM boss_agent_knowledge_chunks').get()!.c < 30000) {
      n += 1
      const tenant = ['t1', 't2', 't3'][n % 3]!
      const reg = registryFor(tenant, ['knowledge:search', 'knowledge:ingest'])
      const text = `性能验证文档 ${n} 补货申请流程说明 ${Math.random().toString(36).slice(2)}`
      const parsed = parseDocument(Buffer.from(text, 'utf8'), '.txt')
      service.ingest(createKnowledgeContext(bindContextResolver(reg), null), {
        title: `填充${n}`,
        source: null,
        text: parsed.text,
        sha256: parsed.sha256,
        byteSize: text.length,
      })
    }
    const totalChunks = storage.prepare('SELECT count(*) c FROM boss_agent_knowledge_chunks').get()!.c
    expect(totalChunks).toBeGreaterThanOrEqual(30000)
    // 全部命中的查询（每篇都含关键词）：租户挤占最严重
    const warm = () => service.search(ctx, { query: '补货申请流程' })
    for (let i = 0; i < 3; i += 1) expect(warm().hits).toHaveLength(5)

    const times: number[] = []
    for (let i = 0; i < 30; i += 1) {
      const started = performance.now()
      const result = warm()
      times.push(performance.now() - started)
      expect(result.hits).toHaveLength(5) // 阶梯取回必须补满 limit
    }
    times.sort((a, b) => a - b)
    const p95 = times[Math.floor(times.length * 0.95)]!
    // totalHits 为取回范围内计数（下界语义）：全命中查询下至少覆盖 limit，
    // 且严格不超过本租户真实命中数（1 万）。精确计数需无限流 join（实测 1.4s），
    // 与 p95≤50ms 契约冲突，K1 取展示用下界（SearchResult.totalHits 注释）。
    const totalHits = warm().totalHits
    expect(totalHits).toBeGreaterThanOrEqual(5)
    expect(totalHits).toBeLessThanOrEqual(10000)
    console.info(`知识库检索 p95 = ${p95.toFixed(2)} ms（30 次查询）`)
    expect(p95).toBeLessThan(50)
  }, 600_000)
})

/**
 * W4 阶段 1（L2 审计五件套）验收测试（docs/specs/knowledge-base/w3-leftovers-and-w4-scope.md L2 行）。
 *
 * 五个事件 kind（v0.2 §七）与发射点：
 *   knowledge.space.created        —— SpaceService 事务内（写失败→回滚→fail-closed）
 *   knowledge.space.member.changed —— SpaceService 事务内（授权/改角色/移除）
 *   knowledge.asset.ingested       —— HTTP 边界（授权事实侧；202/201 成功终态）
 *   knowledge.asset.process_failed —— Worker（既有交付，本文件补端到端断言；
 *                                     审计故障不拖垮 Worker 的取舍见 composition）
 *   knowledge.search.denied-space  —— get/listJobs 空间边界拒绝（越权测试专用）
 *
 * 审计纪律：所有事件只含 ID/枚举锚点——文档正文、查询原文、凭证不入审计。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { BossAgentStorage } from '@boss-agent/storage'
import { loadMigrations } from '@boss-agent/storage/migrations'
import {
  KnowledgeFilesService,
  KnowledgeService,
  KnowledgeWorker,
  SpaceService,
  bindContextResolver,
  createKnowledgeContext,
  type CallerContext,
  type CallerContextRegistry,
  type KnowledgeAuditHook,
  type TrustedKnowledgeContext,
} from '@boss-agent/knowledge'
import { CapabilityAuditSink } from '@boss-agent/capability-api/lib/audit-sink.js'

const migrationsDir = fileURLToPath(new URL('../../storage/migrations/', import.meta.url))

let subjectSeq = 0

/** 每次调用返回新绑定令牌（同一注册器内 subject/permissions 可指定）。 */
function ctx(tenant: string, subject: string, permissions: string[]): TrustedKnowledgeContext {
  const caller: CallerContext = {
    subject,
    tenant,
    dataScopes: [],
    permissions: [...permissions],
    source: 'development-config',
  }
  const registry = { resolve: () => caller } as unknown as CallerContextRegistry
  return createKnowledgeContext(bindContextResolver(registry), null)
}

const ADMIN_PERMS = ['knowledge:space:create', 'knowledge:space:admin', 'knowledge:ingest', 'knowledge:search', 'knowledge:read']

describe('W4 阶段 1（L2）：知识审计事件五件套', () => {
  let dir: string
  let storage: BossAgentStorage
  let sink: CapabilityAuditSink
  /** 审计故障开关：true 时钩子抛错（验证 fail-closed）。 */
  let failAudit: boolean
  let spaces: SpaceService
  let knowledge: KnowledgeService
  let files: KnowledgeFilesService

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'kb-l2-'))
    storage = BossAgentStorage.open(join(dir, 'kb.db'))
    storage.runMigrations(loadMigrations(migrationsDir))
    sink = new CapabilityAuditSink(storage)
    failAudit = false
    const hook: KnowledgeAuditHook = {
      spaceCreated: (input) => {
        if (failAudit) throw new Error('audit down')
        sink.knowledgeSpaceCreated(input)
      },
      spaceMemberChanged: (input) => {
        if (failAudit) throw new Error('audit down')
        sink.knowledgeSpaceMemberChanged(input)
      },
      searchDeniedSpace: (input) => {
        if (failAudit) throw new Error('audit down')
        sink.knowledgeSearchDeniedSpace(input)
      },
      assetIngested: (input) => {
        if (failAudit) throw new Error('audit down')
        sink.knowledgeAssetIngested(input)
      },
    }
    spaces = new SpaceService({ storage, audit: hook })
    knowledge = new KnowledgeService({ storage, audit: hook })
    files = new KnowledgeFilesService({ storage, audit: hook })
  })
  afterEach(() => {
    storage.close()
    rmSync(dir, { recursive: true, force: true })
  })

  const auditRows = () =>
    storage
      .prepare(
        "SELECT kind, subject, tenant, tool_name, message, arguments_snapshot, deny_code FROM boss_agent_audit_events WHERE tool_name LIKE 'knowledge.%' ORDER BY at, seq",
      )
      .all() as Array<{
      kind: string
      subject: string
      tenant: string
      tool_name: string
      message: string | null
      arguments_snapshot: string | null
      deny_code: string | null
    }>

  it('① space.created：建空间落审计；审计故障→事务回滚→建空间不生效（fail-closed）', () => {
    const admin = ctx('t1', 'boss-1', ADMIN_PERMS)
    const created = spaces.createSpace(admin, { name: '采购制度' })
    const rows = auditRows().filter((r) => r.tool_name === 'knowledge.space.created')
    expect(rows).toHaveLength(1)
    expect(rows[0]!.kind).toBe('TOOL_SUCCEEDED')
    expect(rows[0]!.subject).toBe('boss-1')
    expect(rows[0]!.tenant).toBe('t1')
    expect(rows[0]!.message).toBe(`space:${created.spaceId}`)
    // 快照只含 ID/名称锚点
    const snapshot = JSON.parse(rows[0]!.arguments_snapshot ?? '{}') as { spaceId?: string; name?: string }
    expect(snapshot.spaceId).toBe(created.spaceId)
    expect(snapshot.name).toBe('采购制度')

    // fail-closed：审计故障 → 回滚 → 空间不存在
    failAudit = true
    expect(() => spaces.createSpace(admin, { name: '第二空间' })).toThrow('audit down')
    const after = storage.prepare<{ c: number }>('SELECT count(*) AS c FROM boss_agent_knowledge_spaces WHERE tenant=?').get('t1')!
    expect(after.c).toBe(1) // 只有第一个空间；第二个未建
    failAudit = false
  })

  it('② space.member.changed：授权/改角色/移除逐笔落审计；审计故障→回滚（fail-closed）', () => {
    const admin = ctx('t1', 'boss-1', ADMIN_PERMS)
    const space = spaces.createSpace(admin, { name: '检索治理' })

    spaces.setMember(admin, space.spaceId, 'emp-a', 'reader')
    spaces.setMember(admin, space.spaceId, 'emp-a', 'writer')
    spaces.setMember(admin, space.spaceId, 'emp-a', null) // 移除
    const rows = auditRows().filter((r) => r.tool_name === 'knowledge.space.member.changed')
    expect(rows).toHaveLength(3)
    expect(rows.map((r) => (JSON.parse(r.arguments_snapshot ?? '{}') as { role: string }).role)).toEqual(['reader', 'writer', 'removed'])
    expect(rows.every((r) => r.subject === 'boss-1')).toBe(true)

    // fail-closed：改角色时审计故障 → 回滚 → 角色未变
    spaces.setMember(admin, space.spaceId, 'emp-b', 'reader')
    failAudit = true
    expect(() => spaces.setMember(admin, space.spaceId, 'emp-b', 'writer')).toThrow('audit down')
    const role = storage
      .prepare<{ role: string }>('SELECT role FROM boss_agent_knowledge_space_members WHERE space_id=? AND subject=?')
      .get(space.spaceId, 'emp-b')!
    expect(role.role).toBe('reader')
    // 同一事务证据：回滚的不只是审计——被回滚的那次变更也**没有**多出一条
    // 缺失审计的成员行（成员变更与审计写入同一事务，批复确认点 2）
    const memberRows = storage
      .prepare<{ c: number }>('SELECT count(*) AS c FROM boss_agent_knowledge_space_members WHERE space_id=? AND subject=?')
      .get(space.spaceId, 'emp-b')!
    expect(memberRows.c).toBe(1) // 只有成功那笔 reader；writer 未落
    failAudit = false
    // 移除路径同样：审计故障→回滚→成员仍在
    failAudit = true
    expect(() => spaces.setMember(admin, space.spaceId, 'emp-b', null)).toThrow('audit down')
    failAudit = false
    expect(
      storage
        .prepare<{ c: number }>('SELECT count(*) AS c FROM boss_agent_knowledge_space_members WHERE space_id=? AND subject=?')
        .get(space.spaceId, 'emp-b')!.c,
    ).toBe(1)
    spaces.setMember(admin, space.spaceId, 'emp-b', null) // 恢复后移除走通
    expect(
      storage
        .prepare<{ c: number }>('SELECT count(*) AS c FROM boss_agent_knowledge_space_members WHERE space_id=? AND subject=?')
        .get(space.spaceId, 'emp-b')!.c,
    ).toBe(0)
  })

  it('③ search.denied-space：非成员访问空间文档（get）落独立拒绝事件；成员访问不落', () => {
    const admin = ctx('t1', 'boss-1', ADMIN_PERMS)
    const space = spaces.createSpace(admin, { name: '机密制度' })
    const ingested = knowledge.ingest(
      ctx('t1', 'boss-1', ['knowledge:ingest']),
      { title: '机密文件', source: null, text: '只有空间成员可读的内容', sha256: 'a'.repeat(64), byteSize: 30 },
    )
    spaces.attachDocument(ctx('t1', 'boss-1', ['knowledge:ingest', 'knowledge:space:create']), ingested.documentId, space.spaceId)

    const outsider = ctx('t1', 'emp-x', ['knowledge:search', 'knowledge:read'])
    // get：非成员 → kb-not-found（同形 404），同时落 denied-space 事件
    expect(() => knowledge.get(outsider, ingested.documentId)).toThrow('文档不存在')
    const rows = auditRows().filter((r) => r.tool_name === 'knowledge.search.denied-space')
    expect(rows).toHaveLength(1)
    expect(rows[0]!.kind).toBe('TOOL_FAILED')
    expect(rows[0]!.deny_code).toBe('out-of-scope')
    expect(rows[0]!.subject).toBe('emp-x')
    const snapshot = JSON.parse(rows[0]!.arguments_snapshot ?? '{}') as { documentId?: string; spaceId?: string }
    expect(snapshot.documentId).toBe(ingested.documentId)
    expect(snapshot.spaceId).toBe(space.spaceId)

    // 成员访问不落拒绝事件
    spaces.setMember(admin, space.spaceId, 'emp-y', 'reader')
    const member = ctx('t1', 'emp-y', ['knowledge:search', 'knowledge:read'])
    expect(knowledge.get(member, ingested.documentId).documentId).toBe(ingested.documentId)
    expect(auditRows().filter((r) => r.tool_name === 'knowledge.search.denied-space')).toHaveLength(1)

    // 批复确认点 1 后半：审计故障不改变拒绝结论——钩子抛错时拒绝仍发生
    // （错误从"静默 404"变为上抛，绝不放行）；审计恢复后拒绝回走 404 语义
    failAudit = true
    expect(() => knowledge.get(ctx('t1', 'emp-z', ['knowledge:search', 'knowledge:read']), ingested.documentId)).toThrow('audit down')
    failAudit = false
    expect(() => knowledge.get(ctx('t1', 'emp-z', ['knowledge:search', 'knowledge:read']), ingested.documentId)).toThrow('文档不存在')
  })

  it('④ asset.ingested：ingestAsync 业务事务内发射（方案 A——业务与审计原子一致）', () => {
    const writer = ctx('t1', 'emp-1', ['knowledge:ingest'])
    const result = files.ingestAsync(writer, {
      title: '员工手册v2',
      source: null,
      bytes: new TextEncoder().encode('补货申请流程说明。共两段内容。'),
      filename: 'handbook.txt',
      mime: 'text/plain',
    })
    // 事件由领域服务在业务事务内发射（批复方案 A），不再由路由层/sink 手工调用
    const rows = auditRows().filter((r) => r.tool_name === 'knowledge.asset.ingested')
    expect(rows).toHaveLength(1)
    expect(rows[0]!.kind).toBe('TOOL_SUCCEEDED')
    expect(rows[0]!.subject).toBe('emp-1')
    expect(rows[0]!.message).toBe(`document:${result.documentId}#v${result.version} job:${result.jobId}`)
    // 快照不含文件内容/标题正文
    const snapshot = JSON.parse(rows[0]!.arguments_snapshot ?? '{}') as Record<string, unknown>
    expect(Object.keys(snapshot).sort()).toEqual(['documentId', 'reused', 'version'])
    expect(JSON.stringify(snapshot)).not.toContain('补货')
    // 同步文本入口（KnowledgeService.ingest）同样事务内发射（jobId=null 锚点）
    const syncDoc = knowledge.ingest(ctx('t1', 'emp-1', ['knowledge:ingest']), {
      title: '同步手册', source: null, text: '同步导入正文', sha256: 'c'.repeat(64), byteSize: 18,
    })
    const syncRows = auditRows().filter((r) => r.tool_name === 'knowledge.asset.ingested')
    expect(syncRows).toHaveLength(2)
    expect(syncRows[1]!.message).toBe(`document:${syncDoc.documentId}#v1`)
  })

  it('④b 方案 A 核心断言：审计写失败→ingestAsync 整体回滚——files/documents/jobs 三表零行（原子一致）', () => {
    const before = {
      files: storage.prepare<{ c: number }>('SELECT count(*) AS c FROM boss_agent_knowledge_files').get()!.c,
      docs: storage.prepare<{ c: number }>('SELECT count(*) AS c FROM boss_agent_knowledge_documents').get()!.c,
      jobs: storage.prepare<{ c: number }>('SELECT count(*) AS c FROM boss_agent_knowledge_jobs').get()!.c,
    }
    failAudit = true // 钩子抛错（模拟审计面故障）
    expect(() =>
      files.ingestAsync(ctx('t1', 'emp-1', ['knowledge:ingest']), {
        title: '审计故障文档',
        source: null,
        bytes: new TextEncoder().encode('审计故障时业务不得落库'),
        filename: 'fail.txt',
        mime: 'text/plain',
      }),
    ).toThrow('audit down')
    failAudit = false
    // 三表零行：业务与审计原子一致——不存在"业务已提交、审计缺失"的 503 窗口
    const after = {
      files: storage.prepare<{ c: number }>('SELECT count(*) AS c FROM boss_agent_knowledge_files').get()!.c,
      docs: storage.prepare<{ c: number }>('SELECT count(*) AS c FROM boss_agent_knowledge_documents').get()!.c,
      jobs: storage.prepare<{ c: number }>('SELECT count(*) AS c FROM boss_agent_knowledge_jobs').get()!.c,
    }
    expect(after).toEqual(before)
    // 同步入口复用分支同样原子：审计故障→版本推进不生效
    const doc = knowledge.ingest(ctx('t1', 'emp-1', ['knowledge:ingest']), {
      title: '原子同步', source: null, text: '第一版', sha256: 'd'.repeat(64), byteSize: 9,
    })
    failAudit = true
    expect(() =>
      knowledge.ingest(ctx('t1', 'emp-1', ['knowledge:ingest']), {
        title: '原子同步', source: null, text: '第二版不同内容', sha256: 'e'.repeat(64), byteSize: 18,
      }),
    ).toThrow('audit down')
    failAudit = false
    const row = storage
      .prepare<{ version: number; content_text: string }>('SELECT version, content_text FROM boss_agent_knowledge_documents WHERE document_id=?')
      .get(doc.documentId)!
    expect(row.version).toBe(1) // 重导被回滚
    expect(row.content_text).toBe('第一版')
    // 重试（审计恢复后）走通
    const retried = knowledge.ingest(ctx('t1', 'emp-1', ['knowledge:ingest']), {
      title: '原子同步', source: null, text: '第二版不同内容', sha256: 'e'.repeat(64), byteSize: 18,
    })
    expect(retried.version).toBe(2)
  })

  it('⑤ asset.process_failed：Worker 失败事实端到端落库（composition 同款接线）', async () => {
    const writer = ctx('t1', 'emp-1', ['knowledge:ingest'])
    const knowledgeWorker = new KnowledgeWorker({
      files,
      intervalMs: 0,
      onJobSettled: (r) => {
        if (r.outcome !== 'failed') return
        sink.knowledgeAssetProcessFailed({
          jobId: r.jobId,
          documentId: r.documentId,
          failureCode: r.failureCode ?? 'kb-parse-failed',
          durationMs: r.durationMs,
        })
      },
    })
    files.ingestAsync(writer, {
      title: '坏文件',
      source: null,
      bytes: new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x21]), // "%PDF!" 假 PDF → 解析失败
      filename: 'broken.pdf',
      mime: 'application/pdf',
    })
    await knowledgeWorker.tick()
    const rows = auditRows().filter((r) => r.tool_name === 'knowledge.asset.process_failed')
    expect(rows).toHaveLength(1)
    expect(rows[0]!.kind).toBe('TOOL_FAILED')
    expect(rows[0]!.subject).toBe('system-knowledge-worker')
    const snapshot = JSON.parse(rows[0]!.arguments_snapshot ?? '{}') as { failureCode?: string; documentId?: string }
    expect(snapshot.failureCode).toBeTruthy()
    expect(snapshot.documentId).toBeTruthy()
  })

  it('审计纪律：事件均不含文档正文、标题正文或凭证字样', () => {
    const admin = ctx('t1', 'boss-1', ADMIN_PERMS)
    const space = spaces.createSpace(admin, { name: '纪律空间' })
    const secret = '绝对不能出现在审计里的正文内容XYZ'
    const doc = knowledge.ingest(ctx('t1', 'boss-1', ['knowledge:ingest']), {
      title: '纪律文档',
      source: null,
      text: secret,
      sha256: 'b'.repeat(64),
      byteSize: secret.length,
    })
    spaces.attachDocument(ctx('t1', 'boss-1', ['knowledge:ingest']), doc.documentId, space.spaceId)
    // 非成员触发 denied-space
    expect(() => knowledge.get(ctx('t1', 'emp-x', ['knowledge:search', 'knowledge:read']), doc.documentId)).toThrow()

    const everything = auditRows()
      .map((r) => `${r.message ?? ''}|${r.arguments_snapshot ?? ''}`)
      .join('\n')
    expect(everything).not.toContain(secret)
    expect(everything).not.toContain('纪律文档')
    expect(everything).not.toMatch(/bearer |api[_-]?key/i)
  })
})

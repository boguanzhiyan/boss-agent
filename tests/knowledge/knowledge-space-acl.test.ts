import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { BossAgentStorage } from '@boss-agent/storage'
import { loadMigrations } from '@boss-agent/storage/migrations'
import {
  KnowledgeService,
  KnowledgeServiceError,
  KnowledgeContextError,
  SpaceService,
  JobRepository,
  bindContextResolver,
  createKnowledgeContext,
  parseDocument,
  type CallerContext,
  type CallerContextRegistry,
} from '@boss-agent/knowledge'

function openDb() {
  const dir = mkdtempSync(join(tmpdir(), 'kb2-'))
  const storage = BossAgentStorage.open(join(dir, 'kb.db'))
  storage.runMigrations(loadMigrations(new URL('../../storage/migrations/', import.meta.url).pathname))
  return { dir, storage }
}

const ALL_KNOWLEDGE_PERMS = [
  'knowledge:search',
  'knowledge:read',
  'knowledge:ingest',
  'knowledge:space:create',
  'knowledge:space:admin',
]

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

describe('K2 知识空间与 ACL（v0.2 裁决）', () => {
  let dir: string
  let storage: BossAgentStorage
  let knowledge: KnowledgeService
  let spaces: SpaceService
  let ctxFull: ReturnType<typeof createKnowledgeContext>
  let ctxSearchOnly: ReturnType<typeof createKnowledgeContext>
  let ctxOtherTenant: ReturnType<typeof createKnowledgeContext>
  let ctxUser2: ReturnType<typeof createKnowledgeContext>
  let ctxUser2Full: ReturnType<typeof createKnowledgeContext>

  beforeEach(() => {
    ;({ dir, storage } = openDb())
    knowledge = new KnowledgeService({ storage })
    spaces = new SpaceService({ storage })
    ctxFull = createKnowledgeContext(bindContextResolver(fakeRegistry(ALL_KNOWLEDGE_PERMS)), null)
    ctxSearchOnly = createKnowledgeContext(bindContextResolver(fakeRegistry(['knowledge:search'])), null)
    ctxOtherTenant = createKnowledgeContext(bindContextResolver(fakeRegistry(ALL_KNOWLEDGE_PERMS, 't-other')), null)
    // u2：只 reader 权限组合（无 space:create/admin）——用于角色边界测试
    ctxUser2 = createKnowledgeContext(bindContextResolver(fakeRegistry(['knowledge:search', 'knowledge:read'], 't1', 'u2')), null)
    ctxUser2Full = createKnowledgeContext(bindContextResolver(fakeRegistry(ALL_KNOWLEDGE_PERMS, 't1', 'u2')), null)
  })
  afterEach(() => {
    storage.close()
    rmSync(dir, { recursive: true, force: true })
  })

  const doc = (text: string, title = '测试文档') => {
    const parsed = parseDocument(Buffer.from(text, 'utf8'), '.txt')
    return { title, source: null, text: parsed.text, sha256: parsed.sha256, byteSize: text.length }
  }

  it('建空间：space:create gate；创建者自动 writer；同租户名冲突拒绝；跨租户同名允许', () => {
    expect(() => spaces.createSpace(ctxUser2, { name: '制度' })).toThrow(KnowledgeContextError)
    const space = spaces.createSpace(ctxFull, { name: '制度', description: '公司制度' })
    expect(space).toMatchObject({ tenant: 't1', name: '制度', myRole: 'writer' })
    // 成员表有创建者 writer 行
    const member = storage
      .prepare<{ role: string }>('SELECT role FROM boss_agent_knowledge_space_members WHERE space_id=? AND subject=?')
      .get(space.spaceId, 'u1')
    expect(member?.role).toBe('writer')
    // 同租户名冲突
    expect(() => spaces.createSpace(ctxFull, { name: '制度' })).toThrow(KnowledgeServiceError)
    // 跨租户同名允许
    const other = spaces.createSpace(ctxOtherTenant, { name: '制度' })
    expect(other.spaceId).not.toBe(space.spaceId)
  })

  it('成员管理 gate 在 space:admin，空间角色不参与（writer 无授权入口，v0.2 §七裁决）', () => {
    const space = spaces.createSpace(ctxFull, { name: '协作' })
    // u2 无 space:admin（有 ingest）→ 即使被授 writer 也不能管理成员
    spaces.setMember(ctxFull, space.spaceId, 'u2', 'writer')
    const ctxU2Ingest = createKnowledgeContext(
      bindContextResolver(fakeRegistry(['knowledge:search', 'knowledge:read', 'knowledge:ingest'], 't1', 'u2')),
      null,
    )
    expect(() => spaces.setMember(ctxU2Ingest, space.spaceId, 'u3', 'reader')).toThrow(KnowledgeContextError)
    // 有 space:admin 的 u1 正常授权/改角色/移除
    spaces.setMember(ctxFull, space.spaceId, 'u3', 'reader')
    spaces.setMember(ctxFull, space.spaceId, 'u3', 'writer')
    expect(spaces.listMembers(ctxFull, space.spaceId)).toEqual(
      expect.arrayContaining([
        { subject: 'u2', role: 'writer' },
        { subject: 'u3', role: 'writer' },
      ]),
    )
    spaces.setMember(ctxFull, space.spaceId, 'u3', null)
    expect(spaces.listMembers(ctxFull, space.spaceId).find((m) => m.subject === 'u3')).toBeUndefined()
    // owner_subject 只是记录字段：空间创建者被移除成员后不再出现在自己的成员过滤列表里
    spaces.setMember(ctxFull, space.spaceId, 'u1', null)
    expect(spaces.listSpaces(ctxFull).find((s) => s.spaceId === space.spaceId)).toBeUndefined()
  })

  it('NULL 空间 = 租户公共：同租户可检索；挂入空间后仅成员可见（检索/读取双路径）', () => {
    const ingest = knowledge.ingest(ctxFull, doc('机密制度内容 补货流程说明'))
    // 未挂空间：同租户 u2（非任何空间成员）可检索、可 get
    expect(knowledge.search(ctxUser2, { query: '补货流程' }).totalHits).toBe(1)
    expect(knowledge.get(ctxUser2, ingest.documentId).spaceId).toBeNull()
    // 跨租户仍零命中（既有租户隔离不受影响）
    expect(knowledge.search(ctxOtherTenant, { query: '补货流程' }).totalHits).toBe(0)

    // 挂入空间（需要 ingest + 目标空间 writer；u2 非 writer → 角色拒绝）
    const space = spaces.createSpace(ctxFull, { name: '封闭空间' })
    spaces.setMember(ctxFull, space.spaceId, 'u2', 'reader')
    expect(() => spaces.attachDocument(ctxUser2Full, ingest.documentId, space.spaceId)).toThrow(KnowledgeServiceError)
    spaces.attachDocument(ctxFull, ingest.documentId, space.spaceId)
    expect(knowledge.get(ctxFull, ingest.documentId).spaceId).toBe(space.spaceId)
    // 先移除 u2 成员资格再验证"非成员不可见"（上面为挂接拒绝引入的 reader 不应残留）
    spaces.setMember(ctxFull, space.spaceId, 'u2', null)

    // 非成员 u2：检索零命中、get 同形 404（不泄漏存在性）
    expect(knowledge.search(ctxUser2, { query: '补货流程' }).totalHits).toBe(0)
    expect(() => knowledge.get(ctxUser2, ingest.documentId)).toThrow(KnowledgeServiceError)
    // 成员 u2（reader）：可见
    spaces.setMember(ctxFull, space.spaceId, 'u2', 'reader')
    expect(knowledge.search(ctxUser2, { query: '补货流程' }).totalHits).toBe(1)
    expect(knowledge.get(ctxUser2, ingest.documentId).spaceId).toBe(space.spaceId)

    // 撤权即时生效：移除 u2 成员后立即不可见（内联 SQL，无缓存）
    spaces.setMember(ctxFull, space.spaceId, 'u2', null)
    expect(knowledge.search(ctxUser2, { query: '补货流程' }).totalHits).toBe(0)
    expect(() => knowledge.get(ctxUser2, ingest.documentId)).toThrow(KnowledgeServiceError)
  })

  it('空间文档写路径：remove/重导需目标空间 writer；租户公共文档沿用 K1 现状', () => {
    const space = spaces.createSpace(ctxFull, { name: '受控空间' })
    const ingest = knowledge.ingest(ctxFull, doc('受控文档内容'))
    spaces.attachDocument(ctxFull, ingest.documentId, space.spaceId)

    // u2 有 ingest 权限但非空间 writer → remove 拒绝（先授成员 reader 也一样）
    spaces.setMember(ctxFull, space.spaceId, 'u2', 'reader')
    const ctxU2Ingest = createKnowledgeContext(
      bindContextResolver(fakeRegistry(['knowledge:search', 'knowledge:ingest'], 't1', 'u2')),
      null,
    )
    expect(() => knowledge.remove(ctxU2Ingest, ingest.documentId)).toThrow(KnowledgeServiceError)
    // 升 writer 后可删
    spaces.setMember(ctxFull, space.spaceId, 'u2', 'writer')
    expect(() => knowledge.remove(ctxU2Ingest, ingest.documentId)).not.toThrow()

    // 租户公共文档：有 ingest 即可删（与 K1 现状一致，v0.2 NULL 裁决）
    const public2 = knowledge.ingest(ctxFull, doc('公共文档', '公共文档'))
    expect(() => knowledge.remove(ctxU2Ingest, public2.documentId)).not.toThrow()
  })

  it('P0-2 回归（K1 sync ingest）：同 title 覆盖空间文档需当前空间 writer；公共文档覆盖仅需 ingest', () => {
    const space = spaces.createSpace(ctxFull, { name: '机密空间' })
    const ingest = knowledge.ingest(ctxFull, doc('机密原文内容 补货', '机密资产'))
    spaces.attachDocument(ctxFull, ingest.documentId, space.spaceId)
    const ctxU2Ingest = createKnowledgeContext(
      bindContextResolver(fakeRegistry(['knowledge:search', 'knowledge:ingest'], 't1', 'u2')),
      null,
    )

    // 非成员(仅 ingest)同 title 覆盖空间文档 → 拒绝,内容不变
    expect(() => knowledge.ingest(ctxU2Ingest, doc('EVIL 篡改内容', '机密资产'))).toThrow(/writer/)
    expect(knowledge.get(ctxFull, ingest.documentId)).toMatchObject({ spaceId: space.spaceId, version: 1 })
    expect(knowledge.search(ctxU2Ingest, { query: 'EVIL' }).totalHits).toBe(0)
    expect(knowledge.search(ctxFull, { query: 'EVIL' }).totalHits).toBe(0)

    // 原 writer 可覆盖(不带 space 语义——sync ingest 本无 space 入参)
    spaces.setMember(ctxFull, space.spaceId, 'u2', 'writer')
    const r2 = knowledge.ingest(ctxU2Ingest, doc('writer 更新内容', '机密资产'))
    expect(r2).toMatchObject({ reused: true, version: 2 })
    expect(knowledge.search(ctxFull, { query: 'writer 更新' }).totalHits).toBe(1)

    // 公共(NULL 空间)文档覆盖仅需 ingest——不误伤既有公共语义
    const pub = knowledge.ingest(ctxFull, doc('公共原文', '公共资产'))
    const r3 = knowledge.ingest(ctxU2Ingest, doc('公共更新', '公共资产'))
    expect(r3).toMatchObject({ reused: true, version: 2 })
    void pub
  })

  it('挂接/卸接空间：attachDocument 权限口径；卸接需原空间 writer（K1-V2-AUDIT-FIX P0-1）', () => {
    const space = spaces.createSpace(ctxFull, { name: '挂接测试' })
    const ingest = knowledge.ingest(ctxFull, doc('挂接目标', '挂接目标'))
    // 无 ingest 权限不能挂接
    expect(() => spaces.attachDocument(ctxSearchOnly, ingest.documentId, space.spaceId)).toThrow(KnowledgeContextError)
    // 非成员 writer 不能挂接（有 ingest 无空间 writer）
    const ctxU2Ingest = createKnowledgeContext(
      bindContextResolver(fakeRegistry(['knowledge:search', 'knowledge:ingest'], 't1', 'u2')),
      null,
    )
    expect(() => spaces.attachDocument(ctxU2Ingest, ingest.documentId, space.spaceId)).toThrow(KnowledgeServiceError)
    spaces.attachDocument(ctxFull, ingest.documentId, space.spaceId)

    // P0-1 回归：卸接 = 从当前所属空间移出，需该空间 writer（无关主体/reader/仅 ingest 均拒绝）
    expect(() => spaces.attachDocument(ctxU2Ingest, ingest.documentId, null)).toThrow(/writer/)
    // 拒绝后归属与可见性均不变
    expect(knowledge.get(ctxFull, ingest.documentId).spaceId).toBe(space.spaceId)
    // 同租户 reader(有 ingest 无源空间 writer)也不能卸接
    const ctxU2Ingest2 = createKnowledgeContext(
      bindContextResolver(fakeRegistry(['knowledge:search', 'knowledge:ingest'], 't1', 'u3')),
      null,
    )
    expect(() => spaces.attachDocument(ctxU2Ingest2, ingest.documentId, null)).toThrow(/writer/)
    // 原 writer 卸接成功 → 回 NULL 公共
    spaces.attachDocument(ctxFull, ingest.documentId, null)
    expect(knowledge.get(ctxFull, ingest.documentId).spaceId).toBeNull()

    // 跨空间搬移：源+目标双 writer 校验（K1-V2-AUDIT-FIX P0-1 裁决）
    const spaceB = spaces.createSpace(ctxFull, { name: '目标空间' })
    spaces.attachDocument(ctxFull, ingest.documentId, space.spaceId)
    const ctxU2Admin = createKnowledgeContext(
      bindContextResolver(fakeRegistry([...ALL_KNOWLEDGE_PERMS], 't1', 'u2')),
      null,
    )
    // u2 仅目标空间 writer（无源空间 writer）→ 搬移拒绝
    spaces.setMember(ctxFull, spaceB.spaceId, 'u2', 'writer')
    expect(() => spaces.attachDocument(ctxU2Admin, ingest.documentId, spaceB.spaceId)).toThrow(/writer/)
    // u2 兼具源空间 writer → 搬移成功
    spaces.setMember(ctxFull, space.spaceId, 'u2', 'writer')
    spaces.attachDocument(ctxU2Admin, ingest.documentId, spaceB.spaceId)
    expect(knowledge.get(ctxFull, ingest.documentId).spaceId).toBe(spaceB.spaceId)

    // 文档不存在 → 404 同形（不因 spaceId=null 跳过判定）
    expect(() => spaces.attachDocument(ctxFull, 'nope', null)).toThrow(KnowledgeServiceError)
    // 不存在的空间
    expect(() => spaces.attachDocument(ctxFull, ingest.documentId, 'nope')).toThrow(KnowledgeServiceError)
  })

  it('空间列表按成员资格过滤；成员列表权限口径', () => {
    const s1 = spaces.createSpace(ctxFull, { name: '甲' })
    spaces.createSpace(ctxOtherTenant, { name: '跨租户' })
    // u2 未入任何空间 → 列表为空（不泄漏其他租户/其他空间存在性）
    expect(spaces.listSpaces(ctxUser2)).toEqual([])
    spaces.setMember(ctxFull, s1.spaceId, 'u2', 'reader')
    expect(spaces.listSpaces(ctxUser2).map((s) => s.name)).toEqual(['甲'])
    // 跨租户主体在自己租户创建过空间 → 只见自己租户的空间，不见 t1 的
    expect(spaces.listSpaces(ctxOtherTenant).map((s) => s.tenant)).toEqual(['t-other'])
    // 成员列表：u2 是 s1 成员（reader 也可看协作者）但非'封闭空间'成员
    const hidden = spaces.createSpace(ctxFull, { name: '封闭空间' })
    expect(spaces.listMembers(ctxUser2, s1.spaceId).map((m) => m.subject)).toContain('u2')
    expect(() => spaces.listMembers(ctxUser2, hidden.spaceId)).toThrow(KnowledgeServiceError)
  })

  it('删除空间（2026-11-22 卡片「删除空间」，同日改判级联）：admin gate；文档级联删除（documents/chunks/FTS/孤儿files）；成员清空；空间行删除；跨租户不可删', () => {
    const space = spaces.createSpace(ctxFull, { name: '待删空间' })
    const ingest = knowledge.ingest(ctxFull, doc('空间内文档'))
    spaces.attachDocument(ctxFull, ingest.documentId, space.spaceId)
    spaces.setMember(ctxFull, space.spaceId, 'u2', 'reader')
    // 空间外公共文档：不应被误删
    const publicDoc = knowledge.ingest(ctxFull, doc('公共文档不误删内容', '公共文档不误删'))

    // 无 space:admin → 拒绝（u2 reader-only 权限组）
    expect(() => spaces.deleteSpace(ctxUser2, space.spaceId)).toThrow(KnowledgeContextError)
    // 跨租户不可删（不泄露存在性：同样 kb-space-not-found）
    expect(() => spaces.deleteSpace(ctxOtherTenant, space.spaceId)).toThrow(KnowledgeServiceError)
    // 不存在的空间
    expect(() => spaces.deleteSpace(ctxFull, 'nope')).toThrow(KnowledgeServiceError)

    // admin 删除成功
    spaces.deleteSpace(ctxFull, space.spaceId)
    // 空间行删除；成员清空
    expect(spaces.listSpaces(ctxFull).map((s) => s.spaceId)).not.toContain(space.spaceId)
    expect(storage.prepare<{ c: number }>('SELECT count(*) AS c FROM boss_agent_knowledge_space_members WHERE space_id=?').get(space.spaceId)!.c).toBe(0)
    // 文档级联删除：documents/chunks/FTS 全清
    expect(storage.prepare<{ c: number }>('SELECT count(*) AS c FROM boss_agent_knowledge_documents WHERE document_id=?').get(ingest.documentId)!.c).toBe(0)
    expect(storage.prepare<{ c: number }>('SELECT count(*) AS c FROM boss_agent_knowledge_chunks WHERE document_id=?').get(ingest.documentId)!.c).toBe(0)
    // 空间外公共文档不受影响
    expect(knowledge.get(ctxFull, publicDoc.documentId).documentId).toBe(publicDoc.documentId)
    // 同名空间可重建（名称已释放）
    const rebuilt = spaces.createSpace(ctxFull, { name: '待删空间' })
    expect(rebuilt.spaceId).not.toBe(space.spaceId)
  })
})

describe('K2 处理任务（job 表 + 租约，v0.2 §四 0038 裁决）', () => {
  let dir: string
  let storage: BossAgentStorage
  let knowledge: KnowledgeService
  let ctxFull: ReturnType<typeof createKnowledgeContext>
  let nowMs: number
  let clock: () => Date

  beforeEach(() => {
    ;({ dir, storage } = openDb())
    nowMs = Date.now()
    clock = () => new Date(nowMs)
    knowledge = new KnowledgeService({ storage, now: clock })
    ctxFull = createKnowledgeContext(bindContextResolver(fakeRegistry(['knowledge:search', 'knowledge:ingest'])), null)
  })
  afterEach(() => {
    storage.close()
    rmSync(dir, { recursive: true, force: true })
  })

  const doc = (text: string, title = '任务文档') => {
    const parsed = parseDocument(Buffer.from(text, 'utf8'), '.txt')
    return { title, source: null, text: parsed.text, sha256: parsed.sha256, byteSize: text.length }
  }

  function makeJobs(owner: string, leaseMs = 60_000): JobRepository {
    return new JobRepository({ storage, now: clock, owner, leaseMs })
  }

  it('建任务 → 抢租约 → 成功终态：fencing（非持有者写不生效）', () => {
    const ingest = knowledge.ingest(ctxFull, doc('任务目标文档'))
    const fileId = 'f-1'
    storage
      .prepare('INSERT INTO boss_agent_knowledge_files (file_id,tenant,sha256,mime,byte_size,content,created_at) VALUES (?,?,?,?,?,?,?)')
      .run(fileId, 't1', 'deadbeef', 'text/plain', 8, Buffer.from('任务目标文档'), new Date(nowMs).toISOString())
    const jobs = makeJobs('worker-a')
    const job = jobs.create({ documentId: ingest.documentId, fileId })
    expect(job).toMatchObject({ status: 'queued', attempt: 1 })

    // worker-b 先抢到 → worker-a 抢不到（fencing）
    const jobsB = makeJobs('worker-b')
    expect(jobsB.tryAcquire(job.jobId)).toBe(true)
    expect(jobs.tryAcquire(job.jobId)).toBe(false)
    // worker-a 成功/失败写入均不生效（lease_owner 不匹配）
    jobs.succeed(job.jobId, { parse_ms: 5 })
    expect(jobs.get(job.jobId)?.status).toBe('parsing')
    jobs.fail(job.jobId, 'kb-parse-failed')
    expect(jobs.get(job.jobId)?.status).toBe('parsing')
    // 持有者 worker-b 成功终态
    jobsB.succeed(job.jobId, { parse_ms: 5, write_ms: 3 })
    const done = jobs.get(job.jobId)!
    expect(done.status).toBe('succeeded')
    expect(done.stepTimings).toContain('parse_ms')
    expect(done.durationMs).toBeGreaterThanOrEqual(0)
    expect(done.startedAt).not.toBeNull()
  })

  it('重试 = 新 job：旧失败行保留；新成功后旧 succeeded 被清理（v0.2 裁决）', () => {
    const ingest = knowledge.ingest(ctxFull, doc('重试目标'))
    storage
      .prepare('INSERT INTO boss_agent_knowledge_files (file_id,tenant,sha256,mime,byte_size,content,created_at) VALUES (?,?,?,?,?,?,?)')
      .run('f-2', 't1', 'aa', 'text/plain', 4, Buffer.from('x'), new Date(nowMs).toISOString())
    const jobs = makeJobs('worker-a')
    const first = jobs.create({ documentId: ingest.documentId, fileId: 'f-2' })
    jobs.tryAcquire(first.jobId)
    jobs.fail(first.jobId, 'kb-parse-failed')
    expect(jobs.get(first.jobId)).toMatchObject({ status: 'failed', failureCode: 'kb-parse-failed' })

    // 重试是新 job（attempt 从 1 计新 job）
    nowMs += 1
    const second = jobs.retry(ingest.documentId, 'f-2')
    expect(second.jobId).not.toBe(first.jobId)
    expect(second.status).toBe('queued')
    // 新 job 成功后 prune：旧 succeeded 行清掉，failed 保留至文档删除
    jobs.tryAcquire(second.jobId)
    jobs.succeed(second.jobId)
    jobs.pruneSucceededExcept(ingest.documentId, second.jobId)
    const history = jobs.listByDocument(ingest.documentId)
    expect(history.map((j) => j.status).sort()).toEqual(['failed', 'succeeded'])
    expect(history.find((j) => j.status === 'succeeded')!.jobId).toBe(second.jobId)
  })

  it('租约过期回置：parsing 且过期 → queued（幂等重跑）；未过期不动', () => {
    const ingest = knowledge.ingest(ctxFull, doc('过期回置'))
    storage
      .prepare('INSERT INTO boss_agent_knowledge_files (file_id,tenant,sha256,mime,byte_size,content,created_at) VALUES (?,?,?,?,?,?,?)')
      .run('f-3', 't1', 'bb', 'text/plain', 4, Buffer.from('y'), new Date(nowMs).toISOString())
    const jobs = makeJobs('worker-a', 60_000)
    const job = jobs.create({ documentId: ingest.documentId, fileId: 'f-3' })
    jobs.tryAcquire(job.jobId)
    // 未过期：不回置
    expect(jobs.reclaimExpired()).toBe(0)
    expect(jobs.get(job.jobId)?.status).toBe('parsing')
    // 时间推进过租约 → 回置 queued，租约字段清空
    nowMs += 61_000
    expect(jobs.reclaimExpired()).toBe(1)
    const reclaimed = jobs.get(job.jobId)!
    expect(reclaimed.status).toBe('queued')
    // 过期接管：另一 worker 直接 tryAcquire 成功（等价语义）
    const jobsB = makeJobs('worker-b')
    expect(jobsB.tryAcquire(job.jobId)).toBe(true)
    expect(jobsB.get(job.jobId)?.status).toBe('parsing')
    // nextQueued 只出 queued
    expect(jobs.nextQueued()?.jobId).toBeUndefined()
  })

  it('文档删除级联清 job 行；files sha256 去重索引生效', () => {
    const ingest = knowledge.ingest(ctxFull, doc('级联清理'))
    const ts = new Date(nowMs).toISOString()
    storage
      .prepare('INSERT INTO boss_agent_knowledge_files (file_id,tenant,sha256,mime,byte_size,content,created_at) VALUES (?,?,?,?,?,?,?)')
      .run('f-4', 't1', 'same-sha', 'text/plain', 4, Buffer.from('z'), ts)
    // 同租户同 sha256 第二行 → UNIQUE 冲突
    expect(() =>
      storage
        .prepare('INSERT INTO boss_agent_knowledge_files (file_id,tenant,sha256,mime,byte_size,content,created_at) VALUES (?,?,?,?,?,?,?)')
        .run('f-5', 't1', 'same-sha', 'text/plain', 4, Buffer.from('z'), ts),
    ).toThrow()
    const jobs = makeJobs('worker-a')
    jobs.create({ documentId: ingest.documentId, fileId: 'f-4' })
    expect(jobs.listByDocument(ingest.documentId)).toHaveLength(1)
    // 删除文档 → job 级联消失
    knowledge.remove(ctxFull, ingest.documentId)
    expect(jobs.listByDocument(ingest.documentId)).toHaveLength(0)
  })
})

describe('K2 迁移（0037/0038/0039）', () => {
  it('status 四态 CHECK：queued 接受，非法值拒绝；space_id/file_id/embedding 列就位', () => {
    const { dir, storage } = openDb()
    try {
      const ts = new Date().toISOString()
      // 四态接受（queued 新值）
      storage
        .prepare(
          'INSERT INTO boss_agent_knowledge_documents (document_id,tenant,title,version,status,content_text,content_sha256,byte_size,created_by,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
        )
        .run('d-q', 't1', 'queued文档', 1, 'queued', 'x', 'h1', 1, 'u', ts, ts)
      expect(storage.prepare<{ c: number }>('SELECT count(*) c FROM boss_agent_knowledge_documents WHERE status=?').get('queued')!.c).toBe(1)
      // 非法值拒绝
      expect(() =>
        storage
          .prepare(
            'INSERT INTO boss_agent_knowledge_documents (document_id,tenant,title,version,status,content_text,content_sha256,byte_size,created_by,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
          )
          .run('d-x', 't1', '非法状态', 1, 'archived', 'x', 'h2', 1, 'u', ts, ts),
      ).toThrow()
      // 列存在性：space_id / file_id / parser_version / section_path / page / embedding
      const docCols = storage
        .prepare<{ name: string }>("SELECT name FROM pragma_table_info('boss_agent_knowledge_documents')")
        .all()
        .map((r) => r.name)
      for (const col of ['space_id', 'file_id', 'parser_version']) {
        expect(docCols).toContain(col)
      }
      const chunkCols = storage
        .prepare<{ name: string }>("SELECT name FROM pragma_table_info('boss_agent_knowledge_chunks')")
        .all()
        .map((r) => r.name)
      for (const col of ['section_path', 'page', 'embedding']) {
        expect(chunkCols).toContain(col)
      }
      // 0009 存量约束保留：UNIQUE(tenant,title) 仍生效
      expect(() =>
        storage
          .prepare(
            'INSERT INTO boss_agent_knowledge_documents (document_id,tenant,title,version,status,content_text,content_sha256,byte_size,created_by,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
          )
          .run('d-y', 't1', 'queued文档', 1, 'queued', 'x', 'h3', 1, 'u', ts, ts),
      ).toThrow()
    } finally {
      storage.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

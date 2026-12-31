/**
 * K2 知识空间领域服务（v0.2 §四 Migration 0037 / §七 裁决）。
 *
 * 权限模型：
 * - 成员管理（增删成员/改角色）gate 在工具级 permission `knowledge:space:admin`，
 *   空间角色不参与该判定——writer 只表达"能写空间内知识"，不表达"能管人"；
 *   空间内角色自授权会绕过治理面，故独立于角色（v0.2 §七裁决）。
 * - 空间创建 gate 在 `knowledge:space:create`；创建者自动成为该空间 writer
 *   （owner_subject 仅作记录字段，不隐含权限）。
 * - 文档挂接/卸接空间需要 `knowledge:ingest` + 目标空间 writer（v0.2 §八 tools 口径）。
 *
 * NULL 空间语义（v0.2 裁决）：space_id IS NULL 的文档为**租户内公共知识**——
 * 同租户持相应工具级 permission 即可读，写入仍需 knowledge:ingest。
 * 检索侧谓词：space_id IS NULL OR space_id IN (成员子查询)——见 knowledge-service。
 *
 * 成员资格与租户一致性判定全部内联进检索 SQL（撤权即时生效），本服务提供的
 * canRead/canWrite 谓词只用于 HTTP 边界的显式判定（空间管理/挂接等写路径），
 * 检索热路径不走这里。
 */
import type { BossAgentStorage } from '@boss-agent/storage'
import { timeOrderedId } from '@boss-agent/contracts'
import { assertTrusted, KnowledgeContextError, type TrustedKnowledgeContext } from './context.js'
import { KnowledgeServiceError } from './knowledge-service.js'
import type { KnowledgeAuditHook } from './audit-hook.js'

export type SpaceRole = 'reader' | 'writer'

export interface KnowledgeSpaceView {
  spaceId: string
  tenant: string
  name: string
  description: string | null
  ownerSubject: string
  createdAt: string
  /** 调用主体在本空间的角色（非成员为 null）。 */
  myRole: SpaceRole | null
}

export interface SpaceMemberView {
  subject: string
  role: SpaceRole
}

export interface SpaceServiceDeps {
  storage: BossAgentStorage
  now?: () => Date
  /**
   * W4 阶段 1（L2）：审计钩子（可选；装配层桥接 CapabilityAuditSink）。
   * space.created / space.member.changed 在**事务内**发射——钩子抛错即整体
   * 回滚，审计缺失期间空间创建/成员变更不生效（fail-closed，入口开放硬门）。
   */
  audit?: KnowledgeAuditHook
}

export class SpaceService {
  private readonly now: () => Date

  constructor(private readonly deps: SpaceServiceDeps) {
    this.now = deps.now ?? (() => new Date())
  }

  /** 建空间：knowledge:space:create + 租户内名唯一；创建者自动成为 writer。 */
  createSpace(ctx: TrustedKnowledgeContext, input: { name: string; description?: string | null }): KnowledgeSpaceView {
    assertTrusted(ctx)
    if (!ctx.hasPermission('knowledge:space:create')) {
      throw new KnowledgeContextError('缺少 knowledge:space:create 权限')
    }
    const name = input.name?.trim()
    if (!name || name.length > 100) {
      throw new KnowledgeServiceError('kb-query-invalid', '空间名必填且 ≤100 字')
    }
    const spaceId = timeOrderedId(this.now().getTime())
    const now = this.now().toISOString()
    try {
      this.deps.storage.transaction(() => {
        this.deps.storage
          .prepare('INSERT INTO boss_agent_knowledge_spaces (space_id,tenant,name,description,owner_subject,created_at) VALUES (?,?,?,?,?,?)')
          .run(spaceId, ctx.tenant, name, input.description ?? null, ctx.subject, now)
        this.deps.storage
          .prepare("INSERT INTO boss_agent_knowledge_space_members (space_id,subject,role) VALUES (?,?, 'writer')")
          .run(spaceId, ctx.subject)
        // L2：审计在事务内发射——写失败上抛→回滚→建空间不生效（fail-closed）
        this.deps.audit?.spaceCreated({ spaceId, tenant: ctx.tenant, name, subject: ctx.subject })
      })
    } catch (error) {
      if (isUniqueSpaceNameConflict(error)) {
        throw new KnowledgeServiceError('kb-space-name-conflict', '同租户下空间名已存在')
      }
      throw error
    }
    return {
      spaceId,
      tenant: ctx.tenant,
      name,
      description: input.description ?? null,
      ownerSubject: ctx.subject,
      createdAt: now,
      myRole: 'writer',
    }
  }

  /** 空间列表：只列调用主体是成员的空间（v0.2 §八：空间列表按成员资格过滤）。 */
  listSpaces(ctx: TrustedKnowledgeContext): KnowledgeSpaceView[] {
    assertTrusted(ctx)
    const rows = this.deps.storage
      .prepare<DbSpaceRow>(
        `SELECT s.*, m.role AS my_role
           FROM boss_agent_knowledge_spaces s
           JOIN boss_agent_knowledge_space_members m ON m.space_id = s.space_id AND m.subject = ?
          WHERE s.tenant = ?
          ORDER BY s.created_at, s.space_id`,
      )
      .all(ctx.subject, ctx.tenant)
    return rows.map(mapSpace)
  }

  /** 成员列表：space:admin 或本空间成员可看（读成员名单无越权放大）。 */
  listMembers(ctx: TrustedKnowledgeContext, spaceId: string): SpaceMemberView[] {
    assertTrusted(ctx)
    this.requireSpaceExists(ctx, spaceId)
    const isAdmin = ctx.hasPermission('knowledge:space:admin')
    const member = this.deps.storage
      .prepare<{ c: number }>('SELECT count(*) AS c FROM boss_agent_knowledge_space_members WHERE space_id=? AND subject=?')
      .get(spaceId, ctx.subject)!
    if (!isAdmin && member.c === 0) {
      throw new KnowledgeServiceError('kb-space-forbidden', '查看成员名单需 space:admin 或本空间成员资格')
    }
    return this.deps.storage
      .prepare<{ subject: string; role: SpaceRole }>(
        'SELECT subject, role FROM boss_agent_knowledge_space_members WHERE space_id=? ORDER BY subject',
      )
      .all(spaceId)
  }

  /**
   * 授权/改角色/移除（role=null 即移除）：gate 在 knowledge:space:admin，
   * 空间角色不参与判定（v0.2 §七裁决）。
   */
  setMember(
    ctx: TrustedKnowledgeContext,
    spaceId: string,
    subject: string,
    role: SpaceRole | null,
    transactionGuard?: () => void,
  ): void {
    assertTrusted(ctx)
    if (!ctx.hasPermission('knowledge:space:admin')) {
      throw new KnowledgeContextError('缺少 knowledge:space:admin 权限')
    }
    this.requireSpaceExists(ctx, spaceId)
    if (!subject || subject.length > 200) {
      throw new KnowledgeServiceError('kb-query-invalid', 'subject 必填且 ≤200 字')
    }
    if (role === null) {
      // L2：成员移除同样事务内审计（写失败→回滚→移除不生效）
      this.deps.storage.transaction(() => {
        transactionGuard?.()
        this.deps.storage
          .prepare('DELETE FROM boss_agent_knowledge_space_members WHERE space_id=? AND subject=?')
          .run(spaceId, subject)
        this.deps.audit?.spaceMemberChanged({ spaceId, tenant: ctx.tenant, subject: ctx.subject, targetSubject: subject, role: null })
      })
      return
    }
    this.deps.storage.transaction(() => {
      // Owner self-join 的 Principal 实时复核必须与成员 UPSERT/审计处于同一写事务。
      transactionGuard?.()
      this.deps.storage
        .prepare(
          `INSERT INTO boss_agent_knowledge_space_members (space_id,subject,role) VALUES (?,?,?)
           ON CONFLICT(space_id, subject) DO UPDATE SET role=excluded.role`,
        )
        .run(spaceId, subject, role)
      // L2：审计在事务内发射——授权/改角色不落审计即不生效（fail-closed）
      this.deps.audit?.spaceMemberChanged({ spaceId, tenant: ctx.tenant, subject: ctx.subject, targetSubject: subject, role })
    })
  }

  /**
   * 删除空间（2026-11-22 人类裁决：企业知识卡片「删除空间」按钮的后端）：
   * gate 在 knowledge:space:admin（与成员管理同 gate——空间角色不参与判定，
   * v0.2 §七裁决口径一致）。事务内三步：
   * 1. 文档**级联删除**（2026-11-22 人类改判：随空间全删，不归入公共文档库）——
   *    逐文档复用 removeDocument 同款清理：chunks（FTS rowid 同步删）→
   *    documents → 孤儿 files（同租户再无文档引用才删）；jobs/files 引用随
   *    FK ON DELETE CASCADE；
   * 2. 成员行清空（授权关系随空间消失）；
   * 3. 空间行删除。
   * 审计在事务内发射（space.deleted）——写失败→回滚→删除不生效（fail-closed，
   * 与 createSpace/setMember 同机制）。
   */
  deleteSpace(ctx: TrustedKnowledgeContext, spaceId: string): void {
    assertTrusted(ctx)
    if (!ctx.hasPermission('knowledge:space:admin')) {
      throw new KnowledgeContextError('缺少 knowledge:space:admin 权限')
    }
    this.requireSpaceExists(ctx, spaceId)
    const space = this.deps.storage
      .prepare<{ name: string }>('SELECT name FROM boss_agent_knowledge_spaces WHERE space_id=? AND tenant=?')
      .get(spaceId, ctx.tenant)!
    const docs = this.deps.storage
      .prepare<{ document_id: string; file_id: string | null }>(
        'SELECT document_id, file_id FROM boss_agent_knowledge_documents WHERE space_id=? AND tenant=?',
      )
      .all(spaceId, ctx.tenant)
    this.deps.storage.transaction(() => {
      // 1. 空间内文档级联删除（与 removeDocument 同清理口径，逐文档同事务执行）
      for (const doc of docs) {
        for (const r of this.deps.storage
          .prepare<{ rowid: number }>('SELECT rowid FROM boss_agent_knowledge_chunks WHERE document_id=?')
          .all(doc.document_id)) {
          this.deps.storage.prepare('DELETE FROM boss_agent_knowledge_fts WHERE rowid=?').run(r.rowid)
        }
        this.deps.storage.prepare('DELETE FROM boss_agent_knowledge_documents WHERE document_id=? AND tenant=?').run(doc.document_id, ctx.tenant)
        if (doc.file_id !== null && doc.file_id !== undefined) {
          const refs = this.deps.storage
            .prepare<{ c: number }>('SELECT count(*) AS c FROM boss_agent_knowledge_documents WHERE file_id=?')
            .get(doc.file_id)!.c
          if (refs === 0) {
            this.deps.storage.prepare('DELETE FROM boss_agent_knowledge_files WHERE file_id=? AND tenant=?').run(doc.file_id, ctx.tenant)
          }
        }
      }
      // 2. 成员行清空（授权关系随空间消失）
      this.deps.storage.prepare('DELETE FROM boss_agent_knowledge_space_members WHERE space_id=?').run(spaceId)
      // 3. 空间行删除
      this.deps.storage.prepare('DELETE FROM boss_agent_knowledge_spaces WHERE space_id=? AND tenant=?').run(spaceId, ctx.tenant)
      this.deps.audit?.spaceDeleted({ spaceId, tenant: ctx.tenant, name: space.name, subject: ctx.subject, deletedDocuments: docs.length })
    })
  }

  /**
   * 文档挂接/卸接/跨空间搬移（K1-V2-AUDIT-FIX P0-1）:
   * - 卸接（spaceId=null）= 从文档**当前所属空间**移出，需该空间 writer
   *   （与挂接同口径——卸接同样改变可见性边界，不能只查工具级 ingest）。
   * - 挂接/搬移（spaceId 非空）：目标空间需 ingest + writer；若文档已在
   *   另一空间（搬移），还需**源空间** writer 双重校验。
   * - 文档不存在 → kb-not-found（fail-closed，不因 spaceId=null 跳过判定）。
   */
  attachDocument(ctx: TrustedKnowledgeContext, documentId: string, spaceId: string | null): void {
    assertTrusted(ctx)
    if (!ctx.hasPermission('knowledge:ingest')) {
      throw new KnowledgeContextError('缺少 knowledge:ingest 权限')
    }
    const doc = this.deps.storage
      .prepare<{ space_id: string | null }>(
        'SELECT space_id FROM boss_agent_knowledge_documents WHERE document_id=? AND tenant=?',
      )
      .get(documentId, ctx.tenant)
    if (!doc) throw new KnowledgeServiceError('kb-not-found', '文档不存在')
    // 源空间判定（P0-1 核心）：文档当前挂在某空间 → 任何归属变更都需该空间 writer
    if (doc.space_id !== null && doc.space_id !== undefined) {
      const sourceWriter = this.deps.storage
        .prepare<{ c: number }>(
          "SELECT count(*) AS c FROM boss_agent_knowledge_space_members WHERE space_id=? AND subject=? AND role='writer'",
        )
        .get(doc.space_id, ctx.subject)!
      if (sourceWriter.c === 0) throw new KnowledgeServiceError('kb-space-forbidden', '变更空间归属需要文档当前所属空间的 writer 角色')
    }
    // 目标空间判定（挂接/搬移）
    if (spaceId !== null) {
      this.requireSpace(ctx, spaceId, ['knowledge:ingest'], 'writer')
      // 跨空间搬移时 requireSpace 已查目标；源空间 writer 已在上面判定——双校验齐备
    }
    this.deps.storage
      .prepare('UPDATE boss_agent_knowledge_documents SET space_id=?, updated_at=? WHERE document_id=? AND tenant=?')
      .run(spaceId, this.now().toISOString(), documentId, ctx.tenant)
  }

  // ── 内联 SQL 用的判定谓词（HTTP 边界显式判定；检索热路径不走这里）──

  /**
   * K1-V2-AUDIT-FIX P0-2:同 title 复用既有文档行时的当前空间写权限判定
   * （K1 sync ingest 与异步 ingestAsync 共用,避免两路语义漂移）。
   * 覆盖既有空间文档需该空间 writer;公共文档只需工具级 ingest（调用方现判）。
   * 无权限抛 kb-space-forbidden。
   */
  requireExistingDocumentWriter(ctx: TrustedKnowledgeContext, spaceId: string | null | undefined): void {
    if (spaceId !== null && spaceId !== undefined) {
      const writer = this.deps.storage
        .prepare<{ c: number }>(
          "SELECT count(*) AS c FROM boss_agent_knowledge_space_members WHERE space_id=? AND subject=? AND role='writer'",
        )
        .get(spaceId, ctx.subject)!
      if (writer.c === 0) throw new KnowledgeServiceError('kb-space-forbidden', '覆盖/变更空间文档需要该空间 writer 角色')
    }
  }

  /**
   * 读判定（reader 语义）：租户内公共文档（space_id IS NULL）对持工具级
   * permission 的主体天然可读——本方法只管"挂在空间里的文档"，空间文档需成员资格。
   */
  canReadSpaceDocument(ctx: TrustedKnowledgeContext, spaceId: string | null): boolean {
    assertTrusted(ctx)
    if (spaceId === null) return true // 租户公共（v0.2 裁决），工具级 permission 由调用方现判
    const row = this.deps.storage
      .prepare<{ c: number }>('SELECT count(*) AS c FROM boss_agent_knowledge_space_members WHERE space_id=? AND subject=?')
      .get(spaceId, ctx.subject)!
    return row.c > 0
  }

  /**
   * 写判定（writer 语义）：NULL 空间文档写入只需工具级 knowledge:ingest
   * （与 K1 现状一致）；空间文档还需该空间 writer。
   */
  canWriteDocument(ctx: TrustedKnowledgeContext, spaceId: string | null): boolean {
    assertTrusted(ctx)
    if (!ctx.hasPermission('knowledge:ingest')) return false
    if (spaceId === null) return true
    const row = this.deps.storage
      .prepare<{ c: number }>(
        "SELECT count(*) AS c FROM boss_agent_knowledge_space_members WHERE space_id=? AND subject=? AND role='writer'",
      )
      .get(spaceId, ctx.subject)!
    return row.c > 0
  }

  // ── 内部 ──

  private requireSpaceExists(ctx: TrustedKnowledgeContext, spaceId: string): void {
    const row = this.deps.storage
      .prepare<{ c: number }>('SELECT count(*) AS c FROM boss_agent_knowledge_spaces WHERE space_id=? AND tenant=?')
      .get(spaceId, ctx.tenant)!
    if (row.c === 0) throw new KnowledgeServiceError('kb-space-not-found', '空间不存在')
  }

  /** 空间存在性 + 工具级 permission + （memberRole 给定时）成员角色三重判定。 */
  private requireSpace(ctx: TrustedKnowledgeContext, spaceId: string, permissions: readonly string[], memberRole: SpaceRole): void {
    this.requireSpaceExists(ctx, spaceId)
    for (const permission of permissions) {
      if (!ctx.hasPermission(permission)) {
        throw new KnowledgeContextError(`缺少 ${permission} 权限`)
      }
    }
    const row = this.deps.storage
      .prepare<{ role: SpaceRole }>('SELECT role FROM boss_agent_knowledge_space_members WHERE space_id=? AND subject=?')
      .get(spaceId, ctx.subject)
    if (!row || (memberRole === 'writer' && row.role !== 'writer')) {
      throw new KnowledgeServiceError('kb-space-forbidden', '无该空间所需成员角色')
    }
  }
}

interface DbSpaceRow {
  space_id: string
  tenant: string
  name: string
  description: string | null
  owner_subject: string
  created_at: string
  my_role: SpaceRole | null
}

function mapSpace(r: DbSpaceRow): KnowledgeSpaceView {
  return {
    spaceId: r.space_id,
    tenant: r.tenant,
    name: r.name,
    description: r.description,
    ownerSubject: r.owner_subject,
    createdAt: r.created_at,
    myRole: r.my_role,
  }
}

function isUniqueSpaceNameConflict(error: unknown): boolean {
  const msg = String((error as { message?: string })?.message ?? '')
  return msg.includes('UNIQUE') && msg.includes('boss_agent_knowledge_spaces')
}

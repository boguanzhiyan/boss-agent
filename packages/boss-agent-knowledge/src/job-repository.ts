/**
 * K2 知识处理任务仓储（v0.2 §四 Migration 0038 / §五 生命周期裁决）。
 *
 * job status（queued/parsing/succeeded/failed）与文档行 status（queued/parsing/
 * indexed/failed）是两个状态机：job 表达"单次处理任务"，文档 status 表达"最新索引态"。
 *
 * 生命周期裁决（v0.2）：
 * - 租约抢占：BEGIN IMMEDIATE 内单条 UPDATE（与 workflow fencing 同构，但无补偿）。
 * - 重试 = 新 job：失败行终态保留，重试新建 job（attempt 从 1 计新 job）。
 * - 租约过期：tick 前置回置——parsing 且过期即视为持有者已死，回置 queued
 *   （解析是纯函数，重跑幂等）。
 * - 清理：succeeded 保留最近一条 + failed 保留至文档删除或新 job 成功，job 表不无限增长。
 */
import type { BossAgentStorage } from '@boss-agent/storage'
import { timeOrderedId } from '@boss-agent/contracts'

export type KnowledgeJobStatus = 'queued' | 'parsing' | 'succeeded' | 'failed'

export interface KnowledgeJobView {
  jobId: string
  documentId: string
  /** W4 阶段 0（L1）：NULL = chunk_reembed job（历史 sync 文档重嵌，0042 放宽约束）。 */
  fileId: string | null
  status: KnowledgeJobStatus
  attempt: number
  failureCode: string | null
  startedAt: string | null
  finishedAt: string | null
  durationMs: number | null
  stepTimings: string | null
  createdAt: string
  updatedAt: string
}

export interface CreateJobInput {
  documentId: string
  /** NULL = chunk_reembed job（L1：历史 sync 文档重嵌，无原始文件）。 */
  fileId: string | null
  leaseMs?: number
}

export interface JobRepositoryDeps {
  storage: BossAgentStorage
  now?: () => Date
  /** Worker 实例标识（租约 owner），缺省由进程派生。 */
  owner?: string
  leaseMs?: number
}

const DEFAULT_LEASE_MS = 60_000

export class JobRepository {
  private readonly now: () => Date
  private readonly leaseMs: number
  private readonly owner: string

  constructor(private readonly deps: JobRepositoryDeps) {
    this.now = deps.now ?? (() => new Date())
    this.leaseMs = deps.leaseMs ?? DEFAULT_LEASE_MS
    this.owner = deps.owner ?? `knowledge-worker:${process.pid}`
  }

  /** 建任务（授权通过后由入口侧调用；入口只建 job，不做租约）。 */
  create(input: CreateJobInput): KnowledgeJobView {
    const now = this.now().toISOString()
    const jobId = timeOrderedId(this.now().getTime())
    this.deps.storage
      .prepare(
        `INSERT INTO boss_agent_knowledge_jobs (job_id,tenant,document_id,file_id,status,attempt,created_at,updated_at)
         VALUES (?,?,?,?, 'queued', 1, ?, ?)`,
      )
      .run(jobId, this.tenantOf(input.documentId), input.documentId, input.fileId, now, now)
    return this.get(jobId)!
  }

  /**
   * 抢租约：BEGIN IMMEDIATE 内单条 UPDATE，`changes()=1` 即抢到。
   * 过期的 parsing 行视同可抢（持有者已死；回置语义等价于先过期回置再抢占）。
   */
  tryAcquire(jobId: string): boolean {
    const nowMs = this.now().getTime()
    return this.deps.storage.transaction(() => {
      const result = this.deps.storage
        .prepare(
          `UPDATE boss_agent_knowledge_jobs
             SET status='parsing', lease_owner=?, lease_expires_at=?, started_at=COALESCE(started_at, ?), updated_at=?
           WHERE job_id=?
             AND (status='queued'
                  OR (status='parsing' AND lease_expires_at IS NOT NULL AND lease_expires_at <= ?))`,
        )
        .run(this.owner, isoOf(nowMs + this.leaseMs), isoOf(nowMs), isoOf(nowMs), jobId, isoOf(nowMs))
      return result.changes === 1
    })
  }

  /** 过期回置（Worker tick 前置）：parsing 且租约已过 → queued。返回回置条数。 */
  reclaimExpired(): number {
    const now = this.now().toISOString()
    const result = this.deps.storage
      .prepare(
        `UPDATE boss_agent_knowledge_jobs
           SET status='queued', lease_owner=NULL, lease_expires_at=NULL, updated_at=?
         WHERE status='parsing' AND lease_expires_at IS NOT NULL AND lease_expires_at <= ?`,
      )
      .run(now, now)
    return result.changes
  }

  /** 成功终态（Worker 单事务写索引后调用——job 状态与索引写入同事务由调用方编排）。 */
  succeed(jobId: string, stepTimings?: Record<string, number>): void {
    const now = this.now().toISOString()
    this.deps.storage
      .prepare(
        `UPDATE boss_agent_knowledge_jobs
           SET status='succeeded', failure_code=NULL, lease_owner=NULL, lease_expires_at=NULL,
               finished_at=?, duration_ms=?, step_timings=?, updated_at=?
         WHERE job_id=? AND status='parsing' AND lease_owner=?`,
      )
      .run(
        now,
        this.elapsedMs(jobId),
        stepTimings ? JSON.stringify(stepTimings) : null,
        now,
        jobId,
        this.owner,
      )
  }

  /**
   * K1-V2-AUDIT-FIX P1-1:事务内租约复核原语——必须在**索引写事务内部**调用
   * （BEGIN IMMEDIATE 首部），四项全过返回 true,任一不满足返回 false:
   *   ① job 存在 ② status='parsing' ③ lease_owner=本 Worker ④ 租约未过期。
   * 过期接管方在同一写锁下已推进索引,本 Worker 的整个写事务随之回滚——
   * 消除"僵尸 Worker 旧事务提交覆盖新版本"竞态（此前只有 job 终态写有
   * fencing,chunks/FTS/vector/文档行写无守卫）。
   */
  stillHoldsLease(jobId: string): boolean {
    const now = this.now().toISOString()
    const row = this.deps.storage
      .prepare<{ c: number }>(
        `SELECT count(*) AS c FROM boss_agent_knowledge_jobs
          WHERE job_id=? AND status='parsing' AND lease_owner=?
            AND lease_expires_at IS NOT NULL AND lease_expires_at > ?`,
      )
      .get(jobId, this.owner, now)!
    return row.c === 1
  }

  /** 失败终态（fencing：仅持有者可写；非持有者静默忽略，避免僵尸回写覆盖接管方）。 */
  fail(jobId: string, failureCode: string): void {
    const now = this.now().toISOString()
    this.deps.storage
      .prepare(
        `UPDATE boss_agent_knowledge_jobs
           SET status='failed', failure_code=?, lease_owner=NULL, lease_expires_at=NULL,
               finished_at=?, duration_ms=?, updated_at=?
         WHERE job_id=? AND status='parsing' AND lease_owner=?`,
      )
      .run(failureCode, now, this.elapsedMs(jobId), now, jobId, this.owner)
  }

  /** 重试 = 新 job（旧失败行保留）。文档行不累计 attempt。fileId 可空（L1 reembed）。 */
  retry(documentId: string, fileId: string | null): KnowledgeJobView {
    return this.create({ documentId, fileId })
  }

  /** 按文档列出任务历史（前端轮询/详情页走这里，不轮询文档行）。 */
  listByDocument(documentId: string): KnowledgeJobView[] {
    return this.deps.storage
      .prepare<DbJobRow>(
        'SELECT * FROM boss_agent_knowledge_jobs WHERE document_id=? ORDER BY created_at DESC, job_id DESC',
      )
      .all(documentId)
      .map(mapJob)
  }

  /** 下一个可处理任务（queued 优先；过期 parsing 已由 reclaimExpired 兜底）。 */
  nextQueued(): KnowledgeJobView | null {
    const row = this.deps.storage
      .prepare<DbJobRow>(
        `SELECT * FROM boss_agent_knowledge_jobs WHERE status='queued' ORDER BY created_at, job_id LIMIT 1`,
      )
      .get()
    return row ? mapJob(row) : null
  }

  /** 清理（v0.2 裁决）：文档删除时随级联清理；新 job 成功时清同文档旧 succeeded 行。 */
  pruneSucceededExcept(documentId: string, keepJobId: string): void {
    this.deps.storage
      .prepare(
        `DELETE FROM boss_agent_knowledge_jobs
          WHERE document_id=? AND status='succeeded' AND job_id<>?`,
      )
      .run(documentId, keepJobId)
  }

  get(jobId: string): KnowledgeJobView | null {
    const row = this.deps.storage
      .prepare<DbJobRow>('SELECT * FROM boss_agent_knowledge_jobs WHERE job_id=?')
      .get(jobId)
    return row ? mapJob(row) : null
  }

  private elapsedMs(jobId: string): number | null {
    const row = this.deps.storage
      .prepare<{ started_at: string | null }>('SELECT started_at FROM boss_agent_knowledge_jobs WHERE job_id=?')
      .get(jobId)
    if (!row?.started_at) return null
    const start = Date.parse(row.started_at)
    return Number.isNaN(start) ? null : this.now().getTime() - start
  }

  /** job 行 tenant 冗余自文档行（单表过滤与 0009 chunks 同模式）。 */
  private tenantOf(documentId: string): string {
    const row = this.deps.storage
      .prepare<{ tenant: string }>('SELECT tenant FROM boss_agent_knowledge_documents WHERE document_id=?')
      .get(documentId)
    if (!row) throw new Error(`kb-job-doc-not-found: ${documentId}`)
    return row.tenant
  }
}

interface DbJobRow {
  job_id: string
  document_id: string
  file_id: string
  status: KnowledgeJobStatus
  attempt: number
  failure_code: string | null
  started_at: string | null
  finished_at: string | null
  duration_ms: number | null
  step_timings: string | null
  created_at: string
  updated_at: string
}

function mapJob(r: DbJobRow): KnowledgeJobView {
  return {
    jobId: r.job_id,
    documentId: r.document_id,
    fileId: r.file_id,
    status: r.status,
    attempt: r.attempt,
    failureCode: r.failure_code,
    startedAt: r.started_at,
    finishedAt: r.finished_at,
    durationMs: r.duration_ms,
    stepTimings: r.step_timings,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  }
}

function isoOf(ms: number): string {
  return new Date(ms).toISOString()
}

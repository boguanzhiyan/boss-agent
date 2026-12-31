import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Context } from '@deepseek-ai/cordis'
import { defineTool, type ToolRunContext } from '@deepseek-ai/dsh-tools'
import { BOSS_AGENT_SERVICE_KEY, BOSS_AGENT_TOOL } from '@boss-agent/contracts'
import type { CallerContextRegistry } from '@boss-agent/identity'
import {
  KnowledgeService,
  KnowledgeServiceError,
  KnowledgeContextError,
  KnowledgeFilesService,
  KnowledgeFileError,
  bindContextResolver,
  createKnowledgeContext,
} from '@boss-agent/knowledge'
import { BossAgentStorage } from '@boss-agent/storage'
import { loadMigrations } from '@boss-agent/storage/migrations'

export const name = 'boss-agent-knowledge-tools'
export const inject = ['tools']

export interface Config {
  /** 知识库 SQLite 路径；与 audit 插件同一 BOSS_AGENT_DB_PATH 缺省（单库单文件）。 */
  dbPath?: string
  migrationsDir?: string
  /** 检索默认/最大返回条数（透传领域服务）。 */
  defaultLimit?: number
  maxLimit?: number
}

/** 统一成功信封：人读摘要，模型和后续工具读 facts/next。 */
function envelope(summary: string, facts: Record<string, unknown>, next: string[]): string {
  return JSON.stringify({ ok: true, summary, facts, next })
}

/** 把 Harness 只保留的 error.message 变成可操作的稳定错误信封。 */
function toolError(code: string, summary: string, next: string): Error {
  return new Error(JSON.stringify({
    __bossAgentError: true,
    ok: false,
    error: { code, summary, reason: summary, next, retry: false },
  }))
}

export function mount(ctx: Context, config: Config = {}): KnowledgeService {
  const dbPath = config.dbPath ?? process.env.BOSS_AGENT_DB_PATH
  if (dbPath === undefined) {
    throw new Error(`${name}: 未配置数据库路径，请设置 config.dbPath 或 BOSS_AGENT_DB_PATH`)
  }
  const migrationsDir = config.migrationsDir ?? defaultMigrationsDir()
  const storage = BossAgentStorage.open(dbPath)
  storage.runMigrations(loadMigrations(migrationsDir))
  const knowledge = new KnowledgeService({ storage, defaultLimit: config.defaultLimit, maxLimit: config.maxLimit })
  // W4 阶段 2 提交 5：异步导入/重试经 KnowledgeFilesService（与 HTTP multipart 同一领域入口）
  const files = new KnowledgeFilesService({ storage })

  /** 从 Harness 运行时 sessionId 经可信注册表构造上下文；拒绝自造上下文。 */
  function trustedContext(exec: ToolRunContext) {
    const registry = ctx.get(BOSS_AGENT_SERVICE_KEY.callerContext) as CallerContextRegistry | undefined
    if (!registry) throw new KnowledgeContextError('身份注册表不可用，拒绝执行')
    const sessionId = exec.agent?.session?.id ?? null
    const token = bindContextResolver(registry)
    return createKnowledgeContext(token, sessionId)
  }

  ctx.effect(() =>
    ctx.tools.register(
      defineTool({
        name: BOSS_AGENT_TOOL.searchKnowledge,
        description: '按关键词检索本租户知识库（只读，返回标题、来源引用、定位锚与命中分块原文）',
        parameters: {
          query: { type: 'string', description: '检索关键词（1..200 字，支持中英文与编号如 PO-2026-1001）' },
          limit: { type: 'number', description: '返回条数上限（1..20，缺省 5）' },
          spaceId: { type: 'string', description: '可选空间过滤：传空间 ID 只搜该空间（需成员资格，非成员返回空）；传 "null" 只搜租户公共知识；不传搜全部可见范围' },
        },
        output: {
          schema: { type: 'string' },
          render: (_args, value: string) => [{ type: 'text', text: value }],
        },
        async execute(args, exec) {
          const tc = trustedContext(exec)
          const limit = typeof args.limit === 'number' ? args.limit : undefined
          const spaceId = typeof args.spaceId === 'string' && args.spaceId.length > 0 ? args.spaceId : undefined
          let result
          try {
            result = knowledge.search(tc, { query: String(args.query ?? ''), limit, ...(spaceId !== undefined ? { spaceId } : {}) })
          } catch (error) {
            const code = error instanceof KnowledgeServiceError ? error.code : 'kb-search-failed'
            throw toolError(code, '知识库检索未完成。', '检查检索参数或空间成员资格；修正后再试。')
          }
          return envelope(
            result.hits.length === 0 ? '知识库没有相关命中。' : `知识库检索完成，命中 ${result.totalHits} 条。`,
            {
              hits: result.hits,
              totalHits: result.totalHits,
              totalHitsTruncated: result.totalHitsTruncated,
            },
            result.hits.length === 0
              ? ['如实说明知识库没有相关记录，再转向已授权的数据工具；不要反复换关键词探测。']
              : ['只引用与问题直接相关且带 citationRef 的命中；无关命中不要列入检查过的文档。'],
          )
        },
      }),
    ),
  )

  ctx.effect(() =>
    ctx.tools.register(
      defineTool({
        name: BOSS_AGENT_TOOL.getKnowledgeDocument,
        description: '查询知识库文档元数据（状态/标题/来源/版本/所属空间/失败原因，不回吐全文）',
        parameters: {
          documentId: { type: 'string', description: '文档 ID' },
        },
        output: {
          schema: { type: 'string' },
          render: (_args, value: string) => [{ type: 'text', text: value }],
        },
        async execute(args, exec) {
          const tc = trustedContext(exec)
          let view
          try {
            view = knowledge.get(tc, String(args.documentId ?? ''))
          } catch (error) {
            const code = error instanceof KnowledgeServiceError ? error.code : 'kb-document-read-failed'
            throw toolError(code, '文档状态读取失败。', '确认文档 ID 和读取权限后重试。')
          }
          return envelope(
            `已读取文档「${view.title}」的状态：${view.status}。`,
            { document: view },
            view.status === 'indexed'
              ? ['内容就绪后可以引用；引用时带 citationRef 或文档版本。']
              : view.status === 'failed'
                ? ['用 boss_agent_retry_knowledge_job 重新提交处理。']
                : ['等待后台解析完成后再引用。'],
          )
        },
      }),
    ),
  )

  // W4 阶段 2 提交 5：异步导入（v0.2 §八裁决：立即返回 queued 不阻塞；
  // 解析失败无自动重试，Agent 用 boss_agent_retry_knowledge_job 重提）。
  ctx.effect(() =>
    ctx.tools.register(
      defineTool({
        name: BOSS_AGENT_TOOL.ingestKnowledgeDocument,
        description: '导入文本知识到本租户知识库（异步：立即返回排队状态，解析由后台完成；挂空间需该空间 writer）',
        parameters: {
          title: { type: 'string', description: '文档标题（必填，≤200 字；同标题文档自动推进版本）' },
          text: { type: 'string', description: '文档正文（纯文本/Markdown；空文本拒绝）' },
          source: { type: 'string', description: '可选来源说明（如「会议纪要」「供应商手册」）' },
          spaceId: { type: 'string', description: '可选目标空间 ID；不传 = 租户公共知识（NULL 空间语义）' },
        },
        output: {
          schema: { type: 'string' },
          render: (_args, value: string) => [{ type: 'text', text: value }],
        },
        async execute(args, exec) {
          const tc = trustedContext(exec)
          const text = typeof args.text === 'string' ? args.text : ''
          if (text.length === 0) {
            throw toolError('kb-file-missing', '导入正文不能为空。', '补充正文后重新提交导入。')
          }
          const spaceId = typeof args.spaceId === 'string' && args.spaceId.length > 0 ? args.spaceId : null
          // filename/mime 用固定值：Agent 导入的是纯文本（.txt 白名单内），
          // sha256 按正文内容计算——P2.4 去重语义与 HTTP 上传一致。
          const bytes = new TextEncoder().encode(text)
          let result
          try {
            result = files.ingestAsync(tc, {
              title: typeof args.title === 'string' ? args.title : '',
              source: typeof args.source === 'string' && args.source.length > 0 ? args.source : null,
              bytes,
              filename: 'agent-import.txt',
              mime: 'text/plain',
              ...(spaceId !== null ? { spaceId } : {}),
            })
          } catch (error) {
            const code = error instanceof KnowledgeFileError ? error.code : 'kb-ingest-failed'
            throw toolError(code, '知识文档导入未受理。', '检查标题、正文和目标空间权限后重新提交。')
          }
          return envelope(
            `已提交文档「${typeof args.title === 'string' ? args.title : '未命名文档'}」导入，后台解析已排队。`,
            { documentId: result.documentId, version: result.version, jobId: result.jobId, status: result.status, reused: result.reused },
            ['先用 boss_agent_get_document 确认状态为 indexed 再引用正文；失败时用 boss_agent_retry_knowledge_job 重提。'],
          )
        },
      }),
    ),
  )

  // W4 阶段 2 提交 5：失败任务重提（= 新 job，旧失败记录保留；v0.2 裁决）。
  ctx.effect(() =>
    ctx.tools.register(
      defineTool({
        name: BOSS_AGENT_TOOL.retryKnowledgeJob,
        description: '对导入/解析失败的文档重新提交处理（= 新任务，旧失败记录保留可查；仅 failed 状态可重试）',
        parameters: {
          documentId: { type: 'string', description: '文档 ID' },
        },
        output: {
          schema: { type: 'string' },
          render: (_args, value: string) => [{ type: 'text', text: value }],
        },
        async execute(args, exec) {
          const tc = trustedContext(exec)
          let job
          try {
            job = files.retry(tc, String(args.documentId ?? ''))
          } catch (error) {
            const code = error instanceof KnowledgeFileError ? error.code : 'kb-retry-failed'
            throw toolError(code, '文档处理任务未能重新提交。', '确认文档存在、状态为失败，并且有该空间写权限后再试。')
          }
          return envelope(
            '已重新提交文档处理，原失败记录保留。',
            { documentId: job.documentId, jobId: job.jobId, status: job.status },
            ['用 boss_agent_get_document 查询新任务状态，确认 indexed 后再引用正文。'],
          )
        },
      }),
    ),
  )

  ctx.effect(() => () => storage.close())
  return knowledge
}

export function apply(ctx: Context, config: Config = {}): KnowledgeService {
  return mount(ctx, config)
}

function defaultMigrationsDir(): string {
  // 插件 lib 目录 → storage/migrations（仓库布局）；安装布局由 config.migrationsDir 覆盖
  return resolve(dirname(fileURLToPath(import.meta.url)), '../../../storage/migrations')
}

// 未使用导出防 Tree-shake（保持与 supply-chain 插件同构的领域错误再导出）
export { KnowledgeServiceError }

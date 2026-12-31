/**
 * K1/K2 知识库路由（契约 docs/specs/knowledge-base/k1-kickoff-review.md §四；
 * K2 异步化按 docs/plans/enterprise-knowledge-system-design-v0.2.md §八）。
 *
 * 分发模式照抄 workflow-routes（matcher + handler）；认证与治理复用既有链：
 * 验票 → 强制点①（GovernanceService.authorize，deny 写审计 fail-closed）→
 * 领域服务二次授权 → 审计终态。multipart 上传走流式大小限制（20MB：不等
 * 全量读入内存才检查——超限立即 413 中止读取）。
 *
 * 端点：
 *   POST   /v1/knowledge/documents        multipart（file/title/source/spaceId）→ knowledge:ingest
 *   POST   /v1/knowledge/search           JSON {query, limit?, spaceId?}        → knowledge:search
 *   GET    /v1/knowledge/documents/:id                                           → knowledge:read
 *   DELETE /v1/knowledge/documents/:id                                           → knowledge:ingest
 *   GET    /v1/knowledge/documents/:id/jobs                                      → knowledge:read（P2.2 口径统一）
 *   POST   /v1/knowledge/documents/:id/retry                                     → knowledge:ingest
 *   GET    /v1/knowledge/documents         列表（status/space 筛选）             → knowledge:search
 *   GET    /v1/knowledge/documents/:id/chunks  分块与定位                        → knowledge:read（P2.2 口径统一）
 *   POST   /v1/knowledge/spaces          JSON {name, description?}             → knowledge:space:create
 *   GET    /v1/knowledge/spaces          列表（按成员资格过滤）                 → knowledge:search
 *   GET    /v1/knowledge/spaces/:id/members 成员名单                            → knowledge:search
 *   POST   /v1/knowledge/spaces/:id/members {subject, role|null}                → knowledge:space:admin
 *
 * K2 异步契约：上传只做「校验 + 存文件 + 建 job」，返回 202 {documentId, jobId,
 * status:'queued'}——解析在 KnowledgeWorker 进程内异步进行，前端轮询 jobs 端点。
 */
import type { CapabilityHttpResponse, CapabilityHttpRequest } from './pipeline.js'
import { principalToCallerContext, type IdentityProvider } from '@boss-agent/authn'
import {
  BOSS_AGENT_TOOL,
  type CallerContext,
  type AuthorizationDenyCode,
} from '@boss-agent/contracts'
import { GovernanceService } from '@boss-agent/governance'
import {
  KnowledgeService,
  KnowledgeServiceError,
  KnowledgeContextError,
  KnowledgeFileError,
  KnowledgeParseError,
  SpaceService,
  ALLOWED_UPLOAD_EXTENSIONS,
  bindContextResolver,
  createKnowledgeContext,
  parseDocument,
  type ContextResolverToken,
  type TrustedKnowledgeContext,
  type KnowledgeFilesService,
  type SpaceRole,
} from '@boss-agent/knowledge'
import { randomUUID } from 'node:crypto'
import { verifyLsidRevocation } from './knowledge-session-bridge.js'

/** 知识路由审计口（与 capability 管道同一 CapabilityAuditSink 形状，fail-closed 由调用方执行）。 */
export interface KnowledgeAuditSink {
  denied(input: { caller: CallerContext; toolName: string; arguments: Record<string, unknown>; callId: string; requestId: string; denyCode: AuthorizationDenyCode; reason: string }): unknown
  authorized(input: { caller: CallerContext; toolName: string; arguments: Record<string, unknown>; callId: string; requestId: string }): unknown
  succeededText(input: { caller: CallerContext; toolName: string; arguments: Record<string, unknown>; callId: string; requestId: string; message: string }): unknown
  failed(input: { caller: CallerContext; toolName: string; arguments: Record<string, unknown>; callId: string; requestId: string; reason: string }): unknown
}

export interface KnowledgeRouteDeps {
  provider: IdentityProvider
  /** v2.1 提交 1（方案 B）：桥票据 lsid 实时校验的存储（登录会话表；共享库前提 §0.1）。 */
  bridgeStorage?: Pick<import('@boss-agent/storage').BossAgentStorage, 'prepare'>
  knowledge: KnowledgeService
  /** K2 知识空间服务（spaces/members 端点；未装配时空间路由不注册）。 */
  spaces?: SpaceService
  /** K2 异步导入服务（存文件 + 建 job；未装配时上传走 K1 同步文本路径）。 */
  files?: KnowledgeFilesService
  /** ALS 主体通道（composition 的 CallerContextRegistry）。 */
  registry: { withCaller<T>(caller: CallerContext, fn: () => Promise<T>): Promise<T>; resolve(sessionId?: string): CallerContext | undefined }
  /** 强制点①：与 capability 管道同一个 GovernanceService 实例。 */
  governance: Pick<GovernanceService, 'authorize'>
  /** 审计（boss_agent_audit_events 三态；正文/查询原文不入审计）。 */
  audit: KnowledgeAuditSink
  /** callId 生成（与任务 ID 同源）。 */
  newCallId: () => string
  requestId?: string
}

/** 路由 → 治理工具名（§审计字段：toolName 与 Agent 路径一致）。 */
const ROUTE_TOOL: Record<MatchedKnowledgeRoute['kind'], string> = {
  ingest: 'boss_agent_ingest_document',
  search: BOSS_AGENT_TOOL.searchKnowledge,
  get: BOSS_AGENT_TOOL.getKnowledgeDocument,
  remove: 'boss_agent_remove_document',
  jobs: BOSS_AGENT_TOOL.getKnowledgeDocument,
  retry: 'boss_agent_retry_knowledge_job',
  list: BOSS_AGENT_TOOL.searchKnowledge,
  chunks: BOSS_AGENT_TOOL.getKnowledgeDocument,
  content: BOSS_AGENT_TOOL.getKnowledgeDocument,
  spaceCreate: BOSS_AGENT_TOOL.createKnowledgeSpace,
  spaceList: BOSS_AGENT_TOOL.listKnowledgeSpaces,
  spaceMembersList: BOSS_AGENT_TOOL.listKnowledgeSpaces,
  spaceMembersSet: BOSS_AGENT_TOOL.adminKnowledgeSpaceMembers,
  spaceDelete: BOSS_AGENT_TOOL.deleteKnowledgeSpace,
}

/** composition 持有的可信解析令牌（bindContextResolver 产物）。 */
let resolverToken: ContextResolverToken | null = null
export function initKnowledgeContextResolver(registry: KnowledgeRouteDeps['registry']): void {
  resolverToken = bindContextResolver({ resolve: (sessionId?: string | null) => registry.resolve(sessionId ?? undefined) } as never)
}

export interface MatchedKnowledgeRoute {
  kind: 'ingest' | 'search' | 'get' | 'remove' | 'jobs' | 'retry'
    | 'list' | 'chunks' | 'content'
    | 'spaceCreate' | 'spaceList' | 'spaceMembersList' | 'spaceMembersSet' | 'spaceDelete'
  documentId?: string
  spaceId?: string
}

const PREFIX_SEGMENTS = ['v1', 'knowledge']
/** K2 上传上限：20MB（v0.2 §四"上传限制"；server 层流式中止阈值同步放宽）。 */
export const MAX_UPLOAD_BYTES = 20 * 1024 * 1024
/** K1 同步文本路径保留的旧白名单（Agent/兼容客户端仍可同步传纯文本）。 */
const ALLOWED_EXTENSIONS = new Set(['.txt', '.md', '.markdown', '.html', '.htm'])

export function matchKnowledgeRoute(method: string, path: string): MatchedKnowledgeRoute | null {
  let url: URL
  try {
    url = new URL(path, 'http://capability-api.invalid')
  } catch {
    return null
  }
  const segments = url.pathname.split('/').filter(Boolean)
  if (segments.length < 3) return null
  if (segments[0] !== PREFIX_SEGMENTS[0] || segments[1] !== PREFIX_SEGMENTS[1]) return null

  if (segments.length === 3 && segments[2] === 'documents' && method === 'POST') return { kind: 'ingest' }
  if (segments.length === 3 && segments[2] === 'documents' && method === 'GET') return { kind: 'list' }
  if (segments.length === 3 && segments[2] === 'search' && method === 'POST') return { kind: 'search' }
  if (segments.length === 4 && segments[2] === 'documents') {
    const id = decodeSegment(segments[3]!)
    if (!id) return null
    if (method === 'GET') return { kind: 'get', documentId: id }
    if (method === 'DELETE') return { kind: 'remove', documentId: id }
  }
  if (segments.length === 5 && segments[2] === 'documents') {
    const id = decodeSegment(segments[3]!)
    if (!id) return null
    if (method === 'GET' && segments[4] === 'jobs') return { kind: 'jobs', documentId: id }
    if (method === 'GET' && segments[4] === 'chunks') return { kind: 'chunks', documentId: id }
    if (method === 'GET' && segments[4] === 'content') return { kind: 'content', documentId: id }
    if (method === 'POST' && segments[4] === 'retry') return { kind: 'retry', documentId: id }
  }
  // K2 空间路由（v0.2 §八）：
  //   POST /v1/knowledge/spaces            建空间
  //   GET  /v1/knowledge/spaces            空间列表（按成员资格过滤）
  //   GET  /v1/knowledge/spaces/:id/members 成员名单（space:admin 或本空间成员）
  //   POST /v1/knowledge/spaces/:id/members 授权/改角色/移除（space:admin）
  if (segments.length === 3 && segments[2] === 'spaces') {
    if (method === 'POST') return { kind: 'spaceCreate' }
    if (method === 'GET') return { kind: 'spaceList' }
  }
  if (segments.length === 5 && segments[2] === 'spaces' && segments[4] === 'members') {
    const spaceId = decodeSegment(segments[3]!)
    if (!spaceId) return null
    if (method === 'GET') return { kind: 'spaceMembersList', spaceId }
    if (method === 'POST') return { kind: 'spaceMembersSet', spaceId }
  }
  if (segments.length === 4 && segments[2] === 'spaces') {
    const spaceId = decodeSegment(segments[3]!)
    if (!spaceId) return null
    if (method === 'DELETE') return { kind: 'spaceDelete', spaceId }
  }
  return null
}

export async function handleKnowledgeRoute(
  deps: KnowledgeRouteDeps,
  req: CapabilityHttpRequest,
  matched: MatchedKnowledgeRoute,
): Promise<CapabilityHttpResponse> {
  const requestId = deps.requestId ?? req.requestIdHeader ?? randomUUID()
  const headers = { 'X-Request-Id': requestId, 'Cache-Control': 'no-store', 'content-type': 'application/json; charset=utf-8' }
  const fail = (status: number, code: string, message: string): CapabilityHttpResponse => ({
    status,
    headers,
    body: { error: { code, message, requestId } },
    requestId,
  })
  const ok = (status: number, data: unknown, callId?: string): CapabilityHttpResponse => ({
    status,
    headers: callId ? { ...headers, 'X-BossAgent-Call-Id': callId } : headers,
    body: { data, meta: { requestId } },
    requestId,
    callId,
  })

  const toolName = ROUTE_TOOL[matched.kind]
  // 审计参数快照不含正文：get/remove 只传 documentId；search/ingest 由 allowlist 决定
  const auditArguments = auditArgsOf(matched, req)

  // 1. 认证：身份只来自 JWT（失败不写审计——主体尚不可信）
  let caller: CallerContext
  try {
    const principal = await deps.provider.authenticate({ authorizationHeader: req.authorizationHeader })
    caller = principalToCallerContext(principal)
    // v2.1 提交 1（方案 B）：桥票据 lsid 实时校验（六步谓词 2–5 步；步骤 1 验签
    // 已由 provider 完成，步骤 6 治理链在下方）。无 lsid 的既有签发方票据不受
    // 影响（verifyLsidRevocation 对无 lsid 放行）；撤权失败即整体拒绝，撤权
    // 校验与后续治理链同请求内串行，不存在"跳过撤权检查继续执行"的路径。
    if (deps.bridgeStorage) {
      const claims = decodeJwtClaims(req.authorizationHeader)
      const verdict = verifyLsidRevocation(deps.bridgeStorage, claims ?? {}, new Date())
      if (!verdict.pass) return fail(403, verdict.code, '登录会话已失效，请重新登录获取票据')
    }
  } catch {
    return fail(401, 'authentication-failed', '认证失败')
  }
  if (!resolverToken) throw new Error('knowledge context resolver 未初始化（composition 缺 initKnowledgeContextResolver）')

  const callId = deps.newCallId()
  const traceHeaders = { 'X-BossAgent-Call-Id': callId }

  // 2. 强制点①：与 capability 管道同一 GovernanceService（deny → audit.denied → fail-closed）
  let decision: { permitted: boolean; code?: AuthorizationDenyCode; reason?: string }
  try {
    decision = deps.governance.authorize({ caller, toolName, arguments: auditArguments })
  } catch {
    return { status: 503, headers: { ...headers, ...traceHeaders }, body: { error: { code: 'governance-unavailable', message: '治理服务不可用，拒绝执行', requestId } }, requestId, callId }
  }
  if (!decision.permitted) {
    try {
      deps.audit.denied({ caller, toolName, arguments: auditArguments, callId, requestId, denyCode: decision.code ?? 'unauthorized-tool', reason: decision.reason ?? 'denied' })
    } catch {
      return { status: 503, headers: { ...headers, ...traceHeaders }, body: { error: { code: 'audit-unavailable', message: '审计不可用，拒绝执行', requestId } }, requestId, callId }
    }
    return { status: 403, headers: { ...headers, ...traceHeaders }, body: { error: { code: 'permission-denied', message: decision.reason ?? '无权执行该操作', requestId } }, requestId, callId }
  }

  // 3. 触达领域前落 AUTHORIZED；写失败 → 503 零执行
  try {
    deps.audit.authorized({ caller, toolName, arguments: auditArguments, callId, requestId })
  } catch {
    return { status: 503, headers: { ...headers, ...traceHeaders }, body: { error: { code: 'audit-unavailable', message: '审计不可用，拒绝执行', requestId } }, requestId, callId }
  }

  // 4. ALS 请求级身份：可信上下文在 withCaller 回调内构造（与 executeDomain 同一机制）
  return deps.registry.withCaller(caller, async () => {
    const callerCtx = createKnowledgeContext(resolverToken!, null)
    try {
      switch (matched.kind) {
        case 'ingest': {
          const response = await handleIngest(deps, req, callerCtx, ok, fail, callId)
          deps.audit.succeededText({ caller, toolName, arguments: auditArguments, callId, requestId, message: auditMessageOf(response) })
          // L2 批复方案 A：knowledge.asset.ingested 由领域服务在业务事务内发射
          // （files-service.ingestAsync / knowledge-service.ingest 的 hook）——
          // 业务与审计原子一致，本路由层不再单独发射（避免"业务已提交、
          // 审计缺失"的 503 不一致窗口）。
          return response
        }
        case 'search': {
          const response = await handleSearch(deps, req, callerCtx, ok, fail, callId)
          deps.audit.succeededText({
            caller, toolName, arguments: auditArguments, callId, requestId,
            // §审计字段：succeeded 附加命中文档 ID + 降级标记（不含查询原文与内容）；
            // W3：embedding 不可用降级为纯关键词时记 vectorDegraded=true（fail-open 留痕）
            message: response.status === 200
              ? `hits:${((response.body as { data?: { hits?: { documentId: string }[] } }).data?.hits ?? []).map((h) => h.documentId).join(',') || '[]'}${(response.body as { data?: { vectorDegraded?: boolean } }).data?.vectorDegraded ? ' vectorDegraded' : ''}`
              : `error:${response.status}`,
          })
          return response
        }
        case 'get': {
          const response = ok(200, deps.knowledge.get(callerCtx, matched.documentId!), callId)
          deps.audit.succeededText({ caller, toolName, arguments: auditArguments, callId, requestId, message: `document:${matched.documentId}` })
          return response
        }
        case 'list': {
          // W4 阶段 2（提交 3）：文档列表（status/space 筛选经 URL query；
          // 可见性由 SQL 成员谓词强制——非成员空间筛选=空结果）
          const url = new URL(req.path, 'http://capability-api.invalid')
          const statusParam = url.searchParams.get('status')
          const spaceParam = url.searchParams.get('spaceId')
          const publicParam = url.searchParams.get('public')
          const limitParam = url.searchParams.get('limit')
          const docs = deps.knowledge.list(callerCtx, {
            ...(statusParam === 'queued' || statusParam === 'parsing' || statusParam === 'indexed' || statusParam === 'failed' ? { status: statusParam } : {}),
            ...(spaceParam ? { spaceId: spaceParam } : {}),
            ...(publicParam === '1' || publicParam === 'true' ? { spaceIdIsNull: true } : {}),
            ...(limitParam && /^\d+$/.test(limitParam) ? { limit: Number(limitParam) } : {}),
          })
          deps.audit.succeededText({ caller, toolName, arguments: auditArguments, callId, requestId, message: `documents:${docs.length}` })
          return ok(200, { documents: docs }, callId)
        }
        case 'chunks': {
          const chunks = deps.knowledge.listChunks(callerCtx, matched.documentId!)
          deps.audit.succeededText({ caller, toolName, arguments: auditArguments, callId, requestId, message: `chunks:${matched.documentId}:${chunks.length}` })
          return ok(200, { documentId: matched.documentId, chunks }, callId)
        }
        case 'content': {
          // 原文下载（查看原文信息）：权限与边界判定同 get()（knowledge:read +
          // 空间成员谓词），命中回吐解析文本；审计只记 documentId 不记正文。
          const content = deps.knowledge.getContentText(callerCtx, matched.documentId!)
          deps.audit.succeededText({ caller, toolName, arguments: auditArguments, callId, requestId, message: `content:${matched.documentId}:v${content.version}` })
          return ok(200, content, callId)
        }
        case 'jobs': {
          const jobs = deps.files
            ? deps.files.listJobs(callerCtx, matched.documentId!)
            : []
          deps.audit.succeededText({ caller, toolName, arguments: auditArguments, callId, requestId, message: `jobs:${matched.documentId}:${jobs.length}` })
          return ok(200, { documentId: matched.documentId, jobs }, callId)
        }
        case 'retry': {
          const job = deps.files
            ? deps.files.retry(callerCtx, matched.documentId!)
            : null
          deps.audit.succeededText({ caller, toolName, arguments: auditArguments, callId, requestId, message: `retry:${matched.documentId}:${job?.jobId ?? 'n/a'}` })
          return ok(202, job, callId)
        }
        case 'remove': {
          deps.knowledge.remove(callerCtx, matched.documentId!)
          deps.audit.succeededText({ caller, toolName, arguments: auditArguments, callId, requestId, message: `removed:${matched.documentId}` })
          return ok(204, null, callId)
        }
        case 'spaceCreate': {
          if (!deps.spaces) return fail(404, 'not_found', '知识空间服务未装配')
          const parsed = parseJsonBody(req, fail)
          if ('error' in parsed) return parsed.error
          const payload = parsed.payload
          const name = typeof payload.name === 'string' ? payload.name : ''
          const description = typeof payload.description === 'string' && payload.description.length > 0 ? payload.description : null
          const space = deps.spaces.createSpace(callerCtx, { name, description })
          deps.audit.succeededText({ caller, toolName, arguments: auditArguments, callId, requestId, message: `space:${space.spaceId}` })
          return ok(201, space, callId)
        }
        case 'spaceList': {
          if (!deps.spaces) return fail(404, 'not_found', '知识空间服务未装配')
          const spaces = deps.spaces.listSpaces(callerCtx)
          deps.audit.succeededText({ caller, toolName, arguments: auditArguments, callId, requestId, message: `spaces:${spaces.length}` })
          return ok(200, { spaces }, callId)
        }
        case 'spaceMembersList': {
          if (!deps.spaces) return fail(404, 'not_found', '知识空间服务未装配')
          const members = deps.spaces.listMembers(callerCtx, matched.spaceId!)
          deps.audit.succeededText({ caller, toolName, arguments: auditArguments, callId, requestId, message: `members:${matched.spaceId}:${members.length}` })
          return ok(200, { spaceId: matched.spaceId, members }, callId)
        }
        case 'spaceMembersSet': {
          if (!deps.spaces) return fail(404, 'not_found', '知识空间服务未装配')
          const parsed = parseJsonBody(req, fail)
          if ('error' in parsed) return parsed.error
          const payload = parsed.payload
          const subject = typeof payload.subject === 'string' ? payload.subject : ''
          // role 缺省/非 null 非法值：writer/reader 授权，显式 null 移除（领域服务判定枚举外报错）
          const role = payload.role === null
            ? null
            : payload.role === 'reader' || payload.role === 'writer'
              ? payload.role
              : undefined
          if (role === undefined) return fail(400, 'kb-query-invalid', "role 必须是 'reader' | 'writer' | null")
          deps.spaces.setMember(callerCtx, matched.spaceId!, subject, role)
          deps.audit.succeededText({
            caller, toolName, arguments: auditArguments, callId, requestId,
            message: `member:${matched.spaceId}:${role ?? 'removed'}`,
          })
          return ok(204, null, callId)
        }
        case 'spaceDelete': {
          if (!deps.spaces) return fail(404, 'not_found', '知识空间服务未装配')
          deps.spaces.deleteSpace(callerCtx, matched.spaceId!)
          deps.audit.succeededText({
            caller, toolName, arguments: auditArguments, callId, requestId,
            message: `space:${matched.spaceId}:deleted`,
          })
          return ok(204, null, callId)
        }
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      try {
        deps.audit.failed({ caller, toolName, arguments: auditArguments, callId, requestId, reason: message })
      } catch {
        return { status: 503, headers: { ...headers, ...traceHeaders }, body: { error: { code: 'audit-unavailable', message: '审计不可用，拒绝执行', requestId } }, requestId, callId }
      }
      if (error instanceof KnowledgeServiceError) {
        if (error.code === 'kb-not-found') return fail(404, 'kb-not-found', '文档不存在')
        if (error.code === 'kb-space-not-found') return fail(404, error.code, error.message)
        if (error.code === 'kb-state-conflict' || error.code === 'kb-space-name-conflict') return fail(409, error.code, error.message)
        if (error.code === 'kb-space-forbidden') return fail(403, error.code, error.message)
        return fail(400, error.code, error.message)
      }
      if (error instanceof KnowledgeFileError) {
        const status = error.code === 'kb-file-missing' || error.code === 'kb-title-invalid'
          ? 400
          : error.code === 'kb-type-rejected'
            ? 415
            : error.code === 'kb-payload-too-large'
              ? 413
              : error.code === 'kb-space-forbidden'
                ? 403
                : 400
        return fail(status, error.code, error.message)
      }
      if (error instanceof KnowledgeContextError) return fail(403, 'kb-permission-denied', error.message)
      if (error instanceof KnowledgeParseError) {
        return fail(422, error.code, error.message)
      }
      throw error
    }
  })
}

/**
 * 桥票据 claims 提取（只读 payload 的 sub/tenant/lsid 用于撤权校验）。
 * 验签已由 provider 完成——这里只做 base64url-JSON 解码；解码失败返回 null
 * （verifyLsidRevocation 对无 lsid 放行， malformed 但验签通过的票据不可能
 * 由桥签发，按既有路径处理）。
 */
function decodeJwtClaims(authorizationHeader: string | undefined): { sub?: unknown; tenant?: unknown; lsid?: unknown } | null {
  const token = /^Bearer[ \t]+(.+)$/i.exec((authorizationHeader ?? '').trim())?.[1]
  if (!token) return null
  const segments = token.split('.')
  if (segments.length !== 3) return null
  try {
    return JSON.parse(Buffer.from(segments[1]!, 'base64url').toString('utf8')) as { sub?: unknown; tenant?: unknown; lsid?: unknown }
  } catch {
    return null
  }
}

/** 审计参数：不含文件内容/查询正文（敏感数据纪律），只含路由形状字段。 */
function auditArgsOf(matched: MatchedKnowledgeRoute, req: CapabilityHttpRequest): Record<string, unknown> {
  const base: Record<string, unknown> = {}
  if (matched.documentId !== undefined) base.documentId = matched.documentId
  if (matched.spaceId !== undefined) base.spaceId = matched.spaceId
  if (matched.kind === 'search' && typeof req.body === 'string') {
    // 只记查询长度，不记原文
    base.queryLength = req.body.length
  }
  return base
}

/** 从响应体提取成功消息锚点（不含正文）。 */
function auditMessageOf(response: CapabilityHttpResponse): string {
  const data = (response.body as { data?: { documentId?: string; version?: number; jobId?: string } }).data
  if (!data?.documentId) return `status:${response.status}`
  const jobId = typeof data.jobId === 'string' ? ` job:${data.jobId}` : ''
  return `ingested:${data.documentId}#v${data.version ?? 1}${jobId}`
}

/**
 * JSON 请求体解析（空间端点共用；search 有自己的内联解析——空体放行语义不同）。
 * 空体 → {}（createSpace 由领域服务报 kb-query-invalid）；非法 JSON / 非对象 → 400。
 */
function parseJsonBody(
  req: CapabilityHttpRequest,
  fail: (status: number, code: string, message: string) => CapabilityHttpResponse,
): { payload: Record<string, unknown> } | { error: CapabilityHttpResponse } {
  const rawBody = req.body instanceof Buffer ? req.body.toString('utf8') : req.body
  if (typeof rawBody !== 'string' || rawBody.length === 0) return { payload: {} }
  try {
    const parsed: unknown = JSON.parse(rawBody)
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return { payload: parsed as Record<string, unknown> }
    }
    return { error: fail(400, 'kb-arguments-invalid', '请求体必须是 JSON 对象') }
  } catch {
    return { error: fail(400, 'kb-arguments-invalid', '请求体不是合法 JSON') }
  }
}

async function handleIngest(
  deps: KnowledgeRouteDeps,
  req: CapabilityHttpRequest,
  ctx: TrustedKnowledgeContext,
  ok: (status: number, data: unknown, callId?: string) => CapabilityHttpResponse,
  fail: (status: number, code: string, message: string) => CapabilityHttpResponse,
  callId?: string,
): Promise<CapabilityHttpResponse> {
  const contentType = headerValue(req.headers, 'content-type') ?? ''
  if (!contentType.toLowerCase().includes('multipart/form-data')) {
    return fail(415, 'kb-unsupported-media-type', '上传必须使用 multipart/form-data')
  }
  const boundary = /boundary=("?)([^";]+)\1/i.exec(contentType)?.[2]
  if (!boundary) return fail(400, 'kb-multipart-invalid', '缺少 multipart boundary')

  // 大小限制（P1-3）：server 层以 Buffer 传入 body；这里字节级检查。
  // 流式中止在 server.ts 的 readBodyForKnowledge（读满上限即断，不等全量）。
  const body = req.body instanceof Buffer ? req.body : null
  if (!body) return fail(400, 'kb-multipart-invalid', '缺少请求体')
  if (body.length > MAX_UPLOAD_BYTES) {
    return fail(413, 'kb-payload-too-large', `上传超过 ${MAX_UPLOAD_BYTES} 字节上限`)
  }

  const parts = parseMultipart(body, boundary)
  const file = parts.find((p) => p.name === 'file')
  const titlePart = parts.find((p) => p.name === 'title')
  const sourcePart = parts.find((p) => p.name === 'source')
  const spaceIdPart = parts.find((p) => p.name === 'spaceId')
  if (!file || file.data.length === 0) return fail(400, 'kb-file-missing', '缺少 file 字段')
  const title = (titlePart?.data.toString('utf8') ?? '').trim()
  if (!title || title.length > 200) return fail(400, 'kb-title-invalid', 'title 必填且 ≤200 字')
  const filename = file.filename ?? ''
  const ext = (filename.slice(filename.lastIndexOf('.')) || '').toLowerCase()
  const hasDotExt = filename.includes('.') && ext.length > 1
  const spaceId = spaceIdPart ? spaceIdPart.data.toString('utf8').trim() || null : null
  if (sourcePart && sourcePart.data.toString('utf8').length > 200) {
    return fail(400, 'kb-title-invalid', 'source ≤200 字')
  }

  // K2 异步路径（装配了 files 服务即启用）：校验前置 + 存文件 + 建 job，
  // 立即返回 202；解析在 KnowledgeWorker。文本类扩展名同时兼容 K1 同步路径。
  if (deps.files) {
    if (!hasDotExt || !ALLOWED_UPLOAD_EXTENSIONS.has(ext)) {
      return fail(415, 'kb-unsupported-media-type', `扩展名仅支持 ${[...ALLOWED_UPLOAD_EXTENSIONS].join('/')}`)
    }
    const result = deps.files.ingestAsync(ctx, {
      title,
      source: sourcePart ? sourcePart.data.toString('utf8').trim() || null : null,
      bytes: new Uint8Array(file.data),
      filename,
      mime: file.contentType,
      ...(spaceId !== null ? { spaceId } : {}),
    })
    return ok(202, result, callId)
  }

  // K1 同步路径（未装配 files 服务的兼容装配方；2MB 纯文本语义不变）
  if (body.length > 2 * 1024 * 1024) {
    return fail(413, 'kb-payload-too-large', '上传超过 2097152 字节上限')
  }
  if (!hasDotExt || !ALLOWED_EXTENSIONS.has(ext)) {
    return fail(415, 'kb-unsupported-media-type', `扩展名仅支持 ${[...ALLOWED_EXTENSIONS].join('/')}`)
  }
  if (!isTextContentType(file.contentType)) return fail(415, 'kb-unsupported-media-type', '仅接受 text/* 文件')
  const parsed = parseDocument(file.data, ext)
  const result = deps.knowledge.ingest(ctx, {
    title,
    source: sourcePart ? sourcePart.data.toString('utf8').trim() || null : null,
    text: parsed.text,
    sha256: parsed.sha256,
    byteSize: file.data.length,
  })
  return ok(201, result, callId)
}

async function handleSearch(
  deps: KnowledgeRouteDeps,
  req: CapabilityHttpRequest,
  ctx: TrustedKnowledgeContext,
  ok: (status: number, data: unknown, callId?: string) => CapabilityHttpResponse,
  fail: (status: number, code: string, message: string) => CapabilityHttpResponse,
  callId?: string,
): Promise<CapabilityHttpResponse> {
  let payload: Record<string, unknown> = {}
  const rawBody = req.body instanceof Buffer ? req.body.toString('utf8') : req.body
  if (typeof rawBody === 'string' && rawBody.length > 0) {
    try {
      const parsed: unknown = JSON.parse(rawBody)
      if (parsed !== null && typeof parsed === 'object') payload = parsed as Record<string, unknown>
      else return fail(400, 'kb-arguments-invalid', '请求体必须是 JSON 对象')
    } catch {
      return fail(400, 'kb-arguments-invalid', '请求体不是合法 JSON')
    }
  }
  const query = typeof payload.query === 'string' ? payload.query : ''
  const limit = typeof payload.limit === 'number' && Number.isInteger(payload.limit) ? payload.limit : undefined
  // W4 阶段 2 提交 4：spaceId 可选空间过滤（指定空间 AND 成员资格；'null'=只搜
  // 租户公共；非法类型/长度由服务层 kb-query-invalid 400 收口，不在此重复校验）。
  const spaceId = typeof payload.spaceId === 'string' && payload.spaceId.length > 0 ? payload.spaceId : undefined
  // W3：HTTP 检索走混合通道（RRF 融合）；embedding 未装配/不可用时服务内
  // 自动降级纯关键词（vectorDegraded=true 随响应返回并进审计）。
  const result = await deps.knowledge.searchHybrid(ctx, { query, limit, ...(spaceId !== undefined ? { spaceId } : {}) })
  return ok(200, result, callId)
}

// ── multipart 解析（最小实现：K1 只处理同构表单字段，无嵌套/大文件优化） ──

interface MultipartPart {
  name: string
  filename: string | null
  contentType: string | null
  data: Buffer
}

function parseMultipart(body: Buffer, boundary: string): MultipartPart[] {
  const delim = Buffer.from(`--${boundary}`)
  const parts: MultipartPart[] = []
  let pos = body.indexOf(delim)
  while (pos !== -1) {
    const next = body.indexOf(delim, pos + delim.length)
    if (next === -1) break
    const segment = body.subarray(pos + delim.length, next)
    const headerEnd = segment.indexOf('\r\n\r\n')
    if (headerEnd !== -1) {
      const headerText = segment.subarray(0, headerEnd).toString('utf8')
      const data = segment.subarray(headerEnd + 4, segment.length - 2) // 去掉尾部 \r\n
      const name = /name="([^"]*)"/.exec(headerText)?.[1] ?? ''
      const filename = /filename="([^"]*)"/.exec(headerText)?.[1] ?? null
      const contentType = /content-type:\s*([^\r\n]+)/i.exec(headerText)?.[1]?.trim() ?? null
      parts.push({ name, filename, contentType, data })
    }
    pos = next
  }
  return parts
}

function isTextContentType(ct: string | null): boolean {
  if (!ct) return true // 客户端未带 content-type 时以扩展名为准
  return ct.toLowerCase().startsWith('text/')
}

function headerValue(headers: Record<string, string | string[] | undefined> | undefined, key: string): string | undefined {
  const value = headers?.[key]
  if (value === undefined) return undefined
  return Array.isArray(value) ? value[0] : value
}

function decodeSegment(seg: string): string | null {
  try {
    const decoded = decodeURIComponent(seg)
    return decoded.length > 0 && decoded.length <= 128 ? decoded : null
  } catch {
    return null
  }
}

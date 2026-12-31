import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { invokeCapability, type CapabilityServerDeps } from './pipeline.js'
import { handleWorkflowRoute, matchWorkflowRoute } from './workflow-routes.js'
import type { WorkflowRuntime } from './workflow-runtime.js'
import { handleDebugRoute, matchDebugRoute } from './debug-workflow-routes.js'
import { handleKnowledgeRoute, matchKnowledgeRoute, MAX_UPLOAD_BYTES } from './knowledge-routes.js'
import { handleSemanticQueryRoute, matchSemanticQueryRoute, type SemanticQueryService } from './semantic-query-routes.js'
import { handleAdminRoute, type AdminHandlerDeps } from './admin-handler.js'
import { matchAdminRoute } from './admin-routes.js'
import type { DebugWorkflowRuntime } from './debug-workflow-runtime.js'
import { WORKBENCH_HTML } from './workbench-page.js'

export interface WorkflowServerDeps {
  /** 正式工作流运行时（create/start/get/list/cancel）；未装配时 /api/workflows 返回 404。 */
  workflow?: WorkflowRuntime
  /** 调试工作流运行时（tick/recover）；仅 development + BOSS_AGENT_DEBUG_WORKFLOWS=on 装配。 */
  debugWorkflow?: DebugWorkflowRuntime
}

/** K1/K2 知识库路由依赖（knowledge 未装配时 /v1/knowledge 返回 404，同工作流语义）。 */
export interface KnowledgeServerDeps {
  knowledge?: {
    /** v2.1 提交 1（方案 B）：桥票据 lsid 撤权校验存储（audit 库；共享库前提）。 */
    bridgeStorage?: import('./knowledge-routes.js').KnowledgeRouteDeps['bridgeStorage']
    service: import('./knowledge-routes.js').KnowledgeRouteDeps['knowledge']
    /** K2 知识空间服务（spaces/members 端点；缺省不注册空间路由）。 */
    spaces?: import('./knowledge-routes.js').KnowledgeRouteDeps['spaces']
    /** K2 异步导入服务（files 路径 + jobs/retry 端点；缺省走 K1 同步文本路径）。 */
    files?: import('./knowledge-routes.js').KnowledgeRouteDeps['files']
    registry: import('./knowledge-routes.js').KnowledgeRouteDeps['registry']
    governance: import('./knowledge-routes.js').KnowledgeRouteDeps['governance']
    audit: import('./knowledge-routes.js').KnowledgeRouteDeps['audit']
    newCallId: () => string
  }
}

/** EIP P4 语义查询路由依赖（semanticQuery 未装配时 /v1/integration/semantic-* 返回 404）。 */
export interface SemanticQueryServerDeps {
  semanticQuery?: {
    service: SemanticQueryService
    registry: import('./knowledge-routes.js').KnowledgeRouteDeps['registry']
    governance: import('./knowledge-routes.js').KnowledgeRouteDeps['governance']
    audit: import('./knowledge-routes.js').KnowledgeRouteDeps['audit']
    newCallId: () => string
  }
}

/**
 * 阶段六：管理面路由依赖。
 *
 * 仅在 `config.adminApiEnabled === true` 时由 composition 注入（此时
 * `admin-routes` 的模块级开关才被打开）。未注入时管理路径走 404 分支，
 * 与未知路径同形——不暴露管理面存在性（Spec 03 §8）。
 */
export interface AdminServerDeps {
  admin?: AdminHandlerDeps
}

/** 创建 HTTP 服务但不 listen（测试可直接注入请求，main 负责监听）。 */
export function createCapabilityServer(deps: CapabilityServerDeps, workflowDeps: WorkflowServerDeps = {}, knowledgeDeps: KnowledgeServerDeps = {}, adminDeps: AdminServerDeps = {}, semanticDeps: SemanticQueryServerDeps = {}): Server {
  return createServer((req, res) => {
    void handle(deps, workflowDeps, knowledgeDeps, adminDeps, semanticDeps, req, res)
  })
}

async function handle(
  deps: CapabilityServerDeps,
  workflowDeps: WorkflowServerDeps,
  knowledgeDeps: KnowledgeServerDeps,
  adminDeps: AdminServerDeps,
  semanticDeps: SemanticQueryServerDeps,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const abort = new AbortController()
  req.on('aborted', () => abort.abort())
  try {
    const url = req.url ?? '/'

    // 工作台页面：GET /workbench，仅调试装配提供（与调试路由同一隔离边界）
    if ((req.method ?? 'GET') === 'GET' && pathnameOnly(url) === '/workbench') {
      if (workflowDeps.debugWorkflow) {
        res.statusCode = 200
        res.setHeader('content-type', 'text/html; charset=utf-8')
        res.setHeader('cache-control', 'no-store')
        res.end(WORKBENCH_HTML)
      } else {
        res.statusCode = 404
        res.setHeader('content-type', 'application/json; charset=utf-8')
        res.end(JSON.stringify({ error: { code: 'not_found', message: '工作台未装配（需 development + BOSS_AGENT_DEBUG_WORKFLOWS=on）' } }))
      }
      return
    }

    // 公共存活探针：GET /api/health（无认证、零业务数据、no-store）——
    // 供对接方冒烟检查与负载均衡健康探测；语义只到"进程活着且能应答"，
    // 组件级健康在管理面 /api/admin/health（授权后可见），此处不下放。
    if ((req.method ?? 'GET') === 'GET' && pathnameOnly(url) === '/api/health') {
      res.statusCode = 200
      res.setHeader('content-type', 'application/json; charset=utf-8')
      res.setHeader('cache-control', 'no-store')
      res.end(JSON.stringify({ data: { status: 'ok', service: 'boss-agent-capability-api' } }))
      return
    }

    // K1 知识库路由：上传需要 Buffer body（流式大小限制）；其余 JSON/空
    const knowledgeMatch = knowledgeDeps.knowledge ? matchKnowledgeRoute(req.method ?? 'GET', url) : null
    if (knowledgeMatch) {
      if (!knowledgeDeps.knowledge) {
        res.statusCode = 404
        res.setHeader('content-type', 'application/json; charset=utf-8')
        res.end(JSON.stringify({ error: { code: 'not_found', message: '知识库服务未装配' } }))
        return
      }
      let binBody: Buffer | undefined
      if ((req.method ?? 'GET') === 'POST') {
        // 上传流式上限 20MB（K2 v0.2 §四）；其余知识 POST 无大 body
        binBody = await readBodyBuffer(req, knowledgeMatch.kind === 'ingest' ? MAX_UPLOAD_BYTES : undefined)
      }
      const response = await handleKnowledgeRoute(
        {
          provider: deps.provider,
          bridgeStorage: knowledgeDeps.knowledge.bridgeStorage,
          knowledge: knowledgeDeps.knowledge.service,
          spaces: knowledgeDeps.knowledge.spaces,
          files: knowledgeDeps.knowledge.files,
          registry: knowledgeDeps.knowledge.registry,
          governance: knowledgeDeps.knowledge.governance,
          audit: knowledgeDeps.knowledge.audit,
          newCallId: knowledgeDeps.knowledge.newCallId,
          requestId: headerToString(req.headers['x-request-id']),
        },
        {
          method: req.method ?? 'GET',
          path: url,
          authorizationHeader: headerToString(req.headers.authorization),
          requestIdHeader: headerToString(req.headers['x-request-id']),
          headers: req.headers,
          signal: abort.signal,
          body: binBody,
        },
        knowledgeMatch,
      )
      // 知识路由已含完整 headers；统一兜底 securityLog 未用（认证失败走 401 响应体）
      res.statusCode = response.status
      for (const [key, value] of Object.entries(response.headers ?? {})) res.setHeader(key, value)
      res.end(response.status === 204 ? undefined : JSON.stringify(response.body))
      return
    }

    // EIP P4 语义查询路由：POST JSON（64KB 上限在 handler 内检查）
    const semanticMatch = matchSemanticQueryRoute(req.method ?? 'GET', url)
    if (semanticMatch) {
      if (!semanticDeps.semanticQuery) {
        res.statusCode = 404
        res.setHeader('content-type', 'application/json; charset=utf-8')
        res.end(JSON.stringify({ error: { code: 'not_found', message: '语义查询服务未装配' } }))
        return
      }
      let semanticBody: string | undefined
      if (req.method === 'POST') {
        const buf = await readBodyBuffer(req, 64 * 1024)
        semanticBody = buf?.toString('utf8')
      }
      const response = await handleSemanticQueryRoute(
        {
          provider: deps.provider,
          service: semanticDeps.semanticQuery.service,
          registry: semanticDeps.semanticQuery.registry,
          governance: semanticDeps.semanticQuery.governance,
          audit: semanticDeps.semanticQuery.audit,
          newCallId: semanticDeps.semanticQuery.newCallId,
          requestId: headerToString(req.headers['x-request-id']),
        },
        {
          method: req.method ?? 'GET',
          path: url,
          authorizationHeader: headerToString(req.headers.authorization),
          requestIdHeader: headerToString(req.headers['x-request-id']),
          headers: req.headers,
          signal: abort.signal,
          body: semanticBody,
        },
        semanticMatch,
      )
      res.statusCode = response.status
      for (const [key, value] of Object.entries(response.headers ?? {})) res.setHeader(key, value)
      res.end(JSON.stringify(response.body))
      return
    }

    // 工作流路由需要 POST body；GET 管道不读 body
    const workflowMatch = matchWorkflowRoute(req.method ?? 'GET', url)
    const debugMatch = workflowMatch ? null : matchDebugRoute(req.method ?? 'GET', url)
    // 阶段六：管理面（仅 GET；开关关时 matchAdminRoute 恒 null → 落 404 分支）
    const adminMatch = workflowMatch || debugMatch ? null : matchAdminRoute(req.method ?? 'GET', url)
    const matchedDebug = debugMatch && workflowDeps.debugWorkflow ? debugMatch : null
    let body: string | undefined
    if ((workflowMatch || matchedDebug) && (req.method ?? 'GET') === 'POST') {
      body = await readBody(req)
    }

    let response
    if (adminMatch && adminDeps.admin) {
      response = await handleAdminRoute(
        adminDeps.admin,
        {
          method: req.method ?? 'GET',
          path: url,
          authorizationHeader: headerToString(req.headers.authorization),
          requestIdHeader: headerToString(req.headers['x-request-id']),
          headers: req.headers,
          signal: abort.signal,
        },
        adminMatch,
      )
    } else if (matchedDebug) {
      response = await handleDebugRoute(
        {
          provider: deps.provider,
          runtime: workflowDeps.debugWorkflow!,
          devSigning: workflowDeps.debugWorkflow!.devSigning,
          requestId: headerToString(req.headers['x-request-id']),
        },
        {
          method: req.method ?? 'GET',
          path: url,
          authorizationHeader: headerToString(req.headers.authorization),
          requestIdHeader: headerToString(req.headers['x-request-id']),
          headers: req.headers,
          signal: abort.signal,
          body,
        },
        matchedDebug,
      )
    } else if (workflowMatch) {
      if (workflowDeps.workflow) {
        response = await handleWorkflowRoute(
          {
            provider: deps.provider,
            workflowService: workflowDeps.workflow.workflowService,
            requestId: headerToString(req.headers['x-request-id']),
          },
          {
            method: req.method ?? 'GET',
            path: url,
            authorizationHeader: headerToString(req.headers.authorization),
            requestIdHeader: headerToString(req.headers['x-request-id']),
            headers: req.headers,
            signal: abort.signal,
            body,
          },
          workflowMatch,
        )
      } else {
        response = {
          status: 404,
          requestId: headerToString(req.headers['x-request-id']) ?? 'n/a',
          headers: {},
          body: { error: { code: 'not_found', message: '工作流服务未装配' } },
        }
      }
    } else if (debugMatch && !workflowDeps.debugWorkflow) {
      // 调试路由形态存在但未装配（生产/skeleton/未开开关）：与普通未知路径同为 404，
      // 不区分"调试端点存在但关闭"，避免泄露调试面
      response = await invokeCapability(deps, {
        method: req.method ?? 'GET',
        path: url,
        authorizationHeader: headerToString(req.headers.authorization),
        requestIdHeader: headerToString(req.headers['x-request-id']),
        signal: abort.signal,
      })
    } else {
      response = await invokeCapability(deps, {
        method: req.method ?? 'GET',
        path: url,
        authorizationHeader: headerToString(req.headers.authorization),
        requestIdHeader: headerToString(req.headers['x-request-id']),
        signal: abort.signal,
      })
    }

    if (response.securityLog) {
      // 认证/匿名失败的结构化安全日志：只记 code/path/时间，绝不记 token
      console.warn(JSON.stringify({ at: new Date().toISOString(), ...response.securityLog }))
    }

    res.statusCode = response.status
    res.setHeader('content-type', 'application/json; charset=utf-8')
    res.setHeader('cache-control', 'no-store')
    // 追踪头统一兜底：每个响应（含 health/401）都可凭 X-Request-Id 报障
    res.setHeader('X-Request-Id', response.requestId)
    if (response.callId) res.setHeader('X-BossAgent-Call-Id', response.callId)
    if (response.headers) {
      for (const [key, value] of Object.entries(response.headers ?? {})) res.setHeader(key, value)
    }
    res.end(JSON.stringify(response.body))
  } catch (error) {
    // pipeline/router 已归一所有预期错误；到此仅为兜底
    console.error(JSON.stringify({ at: new Date().toISOString(), event: 'unhandled-error', message: String(error) }))
    res.statusCode = 500
    res.setHeader('content-type', 'application/json; charset=utf-8')
    res.end(JSON.stringify({ error: { code: 'internal-error', message: '服务内部错误' } }))
  }
}

/** Buffer 版 body 读取；maxBytes 超限即销毁连接（P1-3 流式大小限制）。 */
async function readBodyBuffer(req: IncomingMessage, maxBytes?: number): Promise<Buffer | undefined> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    total += buf.length
    if (maxBytes !== undefined && total > maxBytes) {
      req.destroy()
      throw Object.assign(new Error('payload too large'), { code: 'kb-payload-too-large' })
    }
    chunks.push(buf)
  }
  return chunks.length === 0 ? undefined : Buffer.concat(chunks)
}

async function readBody(req: IncomingMessage): Promise<string | undefined> {
  const chunks: Buffer[] = []
  for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
  if (chunks.length === 0) return undefined
  return Buffer.concat(chunks).toString('utf8')
}

function headerToString(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value
}

function pathnameOnly(url: string): string {
  try {
    return new URL(url, 'http://capability-api.invalid').pathname
  } catch {
    return url.split('?')[0] ?? '/'
  }
}

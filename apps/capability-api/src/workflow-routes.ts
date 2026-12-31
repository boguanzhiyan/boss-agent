import { principalToCallerContext } from '@boss-agent/authn'
import type { CallerContext } from '@boss-agent/contracts'
import type { IdentityProvider } from '@boss-agent/authn'
import { WorkflowService, WorkflowServiceError, type WorkflowServiceErrorCode } from '@boss-agent/workflow-service'
import type { CapabilityHttpRequest, CapabilityHttpResponse } from './pipeline.js'

/**
 * 正式工作流路由（06 §3.1 + 阶段 2 人工处置）。与 capability 单端点管道并列、独立分发：
 *   POST   /api/workflows
 *   POST   /api/workflows/:id/start
 *   GET    /api/workflows/:id
 *   GET    /api/workflows
 *   POST   /api/workflows/:id/cancel
 *   POST   /api/workflows/:id/steps/:seq/retry            （阶段 2，需 workflow:retry）
 *   POST   /api/workflows/:id/steps/:seq/skip             （阶段 2，需 workflow:skip）
 *   POST   /api/workflows/:id/reconciliations/:rid/resolve（阶段 2，需 workflow:resolve）
 *   POST   /api/workflows/:id/audit-gaps/:gid/acknowledge （阶段 2，需 workflow:acknowledge）
 *   POST   /api/workflows/:id/compensation-plans/:pid/confirm  （H3-2，需 workflow:compensate）
 *   POST   /api/workflows/:id/compensation-plans/:pid/dismiss  （H3-2，需 workflow:compensate）
 *   POST   /api/workflows/:id/compensation-actions/:aid/retry  （H3-2，需 workflow:compensate）
 *
 * H3-2 补偿对账决议**不新增路由**：`/reconciliations/:rid/resolve` 由服务层按
 * attempt_call_id 判定正向/补偿（冻结设计 §6.4），避免同一事实两条入口。
 * 人工入口一律不直接外呼，只做 CAS 到 ready（派发仍走 Worker 的绑定门禁）。
 *
 * 认证复用现有 JWT provider；身份一律来自验票产物，不接受请求体/查询参数
 * 自报的 tenant/subject。人工处置在服务层现判 workflow:* 权限 + 租户隔离 +
 * 状态契约 CAS + 审计 fail-closed（契约 docs/specs/workflow-stage2-runtime-and-manual-ops.md）。
 */

const PREFIX = '/api/workflows'
const IDEMPOTENCY_HEADER = 'idempotency-key'

type RouteKind =
  | 'create' | 'start' | 'get' | 'list' | 'cancel' | 'list-definitions'
  | 'retry-step' | 'skip-step' | 'resolve-reconciliation' | 'acknowledge-gap'
  | 'list-approvals' | 'decide-approval' | 'cancel-approval' | 'reissue-approval' | 'reconfirm-approval'
  | 'confirm-compensation-plan' | 'dismiss-compensation-plan' | 'retry-compensation-action'

interface MatchedWorkflowRoute {
  kind: RouteKind
  intentId: string | null
  /** 阶段 2：步骤 seq（retry/skip）或对账/缺口 ID（resolve/acknowledge）。 */
  seq?: number
  resourceId?: string
}

export function matchWorkflowRoute(method: string, path: string): MatchedWorkflowRoute | null {
  let url: URL
  try {
    url = new URL(path, 'http://capability-api.invalid')
  } catch {
    return null
  }
  const segments = url.pathname.split('/').filter(Boolean)
  if (segments[0] !== 'api' || segments[1] !== 'workflows') return null

  if (segments.length === 2) {
    if (method === 'POST') return { kind: 'create', intentId: null }
    if (method === 'GET') return { kind: 'list', intentId: null }
    return null
  }
  if (segments.length === 3) {
    // 集成契约：GET /api/workflows/definitions（字面量必须先于 :id 通配判定——
    // 'definitions' 本身能通过 decodeSegment 字符集，后判会被当成 intentId）
    if (method === 'GET' && segments[2] === 'definitions') return { kind: 'list-definitions', intentId: null }
    const id = decodeSegment(segments[2]!)
    if (!id) return null
    if (method === 'GET') return { kind: 'get', intentId: id }
    return null
  }
  if (segments.length === 4) {
    const id = decodeSegment(segments[2]!)
    if (!id) return null
    if (method === 'POST' && segments[3] === 'start') return { kind: 'start', intentId: id }
    if (method === 'POST' && segments[3] === 'cancel') return { kind: 'cancel', intentId: id }
    // H1：GET /api/workflows/:id/approvals（4 段）
    if (method === 'GET' && segments[3] === 'approvals') return { kind: 'list-approvals', intentId: id }
    return null
  }
  // 阶段 2 人工处置：/steps/:seq/{retry,skip}、/reconciliations/:rid/resolve、
  // /audit-gaps/:gid/acknowledge。动作词不放 segments[3] 以免与 start/cancel 混淆。
  if (method === 'POST' && segments.length === 5) {
    const id = decodeSegment(segments[2]!)
    if (!id) return null
    if (segments[3] === 'steps') {
      const seq = Number(segments[4])
      // seq 在 handler 校验业务合法性；这里只拒绝明显非数字，避免占用路由形态
      if (!/^\d+$/.test(segments[4] ?? '')) return null
      void seq
      return null // 形态归 segments.length===6
    }
    return null
  }
  if (method === 'POST' && segments.length === 6) {
    const id = decodeSegment(segments[2]!)
    if (!id) return null
    if (segments[3] === 'steps' && /^\d+$/.test(segments[4] ?? '')) {
      const seq = Number(segments[4]!)
      if (segments[5] === 'retry') return { kind: 'retry-step', intentId: id, seq }
      if (segments[5] === 'skip') return { kind: 'skip-step', intentId: id, seq }
      // H1：POST /steps/:seq/decision（人工审批决议）
      if (segments[5] === 'decision') return { kind: 'decide-approval', intentId: id, seq }
      // ADR-0004：POST /steps/:seq/approval-requests（重新发起；workflow:retry）
      if (segments[5] === 'approval-requests') return { kind: 'reissue-approval', intentId: id, seq }
      // ADR-0004 v9/D-3：POST /steps/:seq/reconfirm（D7 拦截写步骤的原地重验；workflow:retry）
      if (segments[5] === 'reconfirm') return { kind: 'reconfirm-approval', intentId: id, seq }
    }
    // ADR-0004：POST /approvals/:approvalId/cancel（申请人撤销，服务层判定申请人身份）
    if (segments[3] === 'approvals' && segments[5] === 'cancel') {
      const approvalId = decodeSegment(segments[4]!)
      if (approvalId) return { kind: 'cancel-approval', intentId: id, resourceId: approvalId }
    }
    if (segments[3] === 'reconciliations' && segments[5] === 'resolve') {
      const rid = decodeSegment(segments[4]!)
      if (rid) return { kind: 'resolve-reconciliation', intentId: id, resourceId: rid }
    }
    if (segments[3] === 'audit-gaps' && segments[5] === 'acknowledge') {
      const gid = decodeSegment(segments[4]!)
      if (gid) return { kind: 'acknowledge-gap', intentId: id, resourceId: gid }
    }
    // H3-2 §6.4：补偿计划确认/决议、补偿动作人工重试（服务层现判 workflow:compensate）
    if (segments[3] === 'compensation-plans') {
      const pid = decodeSegment(segments[4]!)
      if (!pid) return null
      if (segments[5] === 'confirm') return { kind: 'confirm-compensation-plan', intentId: id, resourceId: pid }
      if (segments[5] === 'dismiss') return { kind: 'dismiss-compensation-plan', intentId: id, resourceId: pid }
    }
    if (segments[3] === 'compensation-actions' && segments[5] === 'retry') {
      const aid = decodeSegment(segments[4]!)
      if (aid) return { kind: 'retry-compensation-action', intentId: id, resourceId: aid }
    }
    return null
  }
  return null
}

function decodeSegment(value: string): string | null {
  // intent_id 是服务端生成的 timeOrderedId（base32+base64url）；approval/gap/
  // reconciliation 等复合 id 含冒号（如 appr:<wf>:<step>、gap:<intent>:<step>:...）。
  // 先 URL 解码再校验（与 admin-routes 的 decodeAdminSegment 同口径）——客户端
  // 按 encodeURIComponent 编码复合 id 是合法且推荐的做法，编码后的 % 不应拒绝。
  let decoded: string
  try {
    decoded = decodeURIComponent(value)
  } catch {
    return null
  }
  return /^[A-Za-z0-9_.:-]{1,128}$/.test(decoded) ? decoded : null
}

const HTTP_STATUS: Record<WorkflowServiceErrorCode, number> = {
  'wf-not-found': 404,
  'wf-definition-unknown': 404,
  'wf-definition-invalid': 422,
  'wf-arguments-invalid': 400,
  'wf-tool-not-referenceable': 422,
  'wf-phase-invalid': 409,
  'wf-start-in-progress': 409,
  'wf-start-failed-retry-required': 409,
  'wf-idempotency-conflict': 409,
  'wf-materialization-conflict': 409,
  'wf-busy': 409,
  'wf-recover-busy': 409,
  // H2：执行权已丢失（worker-loop 被接管）
  'wf-lease-lost': 409,
  'wf-evidence-superseded': 409,
  'wf-derivation-parked': 409,
  'wf-derivation-not-parked': 409,
  'wf-step-state-conflict': 409,
  'wf-permission-denied': 403,
  'wf-manual-operation-failed': 500,
  'wf-approval-not-found': 404,
  'wf-approval-not-ready': 409,
  'wf-approval-already-decided': 409,
  'wf-approval-cancelled': 409,
  'wf-approval-expired': 409,
  'wf-approval-snapshot-mismatch': 409,
  'wf-self-approval-forbidden': 409,
  'wf-approval-pending-expired': 409,
  'wf-workflow-cancelling': 409,
  // H3-2 §6.4：补偿计划/动作人工操作
  'wf-compensation-plan-not-found': 404,
  'wf-compensation-not-awaiting': 409,
  'wf-compensation-action-blocked': 409,
  'wf-compensation-unbound': 409,
}

export interface WorkflowRouteDeps {
  provider: Pick<IdentityProvider, 'authenticate'>
  workflowService: WorkflowService
  /** 注入请求 ID（测试/启动钩子复用）；缺省随机。 */
  requestId?: string
}

export async function handleWorkflowRoute(
  deps: WorkflowRouteDeps,
  req: CapabilityHttpRequest,
  matched: MatchedWorkflowRoute,
): Promise<CapabilityHttpResponse> {
  const requestId = deps.requestId ?? req.requestIdHeader ?? randomRequestId()
  const headers = { 'X-Request-Id': requestId, 'Cache-Control': 'no-store', 'content-type': 'application/json; charset=utf-8' }
  const fail = (status: number, code: string, message: string, detail?: unknown): CapabilityHttpResponse => ({
    status,
    headers,
    body: detail === undefined
      ? { error: { code, message, requestId } }
      : { error: { code, message, requestId, detail } },
    requestId,
  })

  // 1. 认证：身份只来自 JWT，客户端不能自报
  let caller: CallerContext
  try {
    const principal = await deps.provider.authenticate({ authorizationHeader: req.authorizationHeader })
    caller = principalToCallerContext(principal)
  } catch {
    return fail(401, 'authentication-failed', '认证失败')
  }

  // 2. 解析 JSON body（宽容 string/object 两种传入）
  let payload: Record<string, unknown> = {}
  if (req.body !== undefined && req.body !== null && req.body !== '') {
    if (typeof req.body === 'string') {
      try {
        const parsed: unknown = JSON.parse(req.body)
        if (parsed !== null && typeof parsed === 'object') payload = parsed as Record<string, unknown>
        else return fail(400, 'wf-arguments-invalid', '请求体必须是 JSON 对象')
      } catch {
        return fail(400, 'wf-arguments-invalid', '请求体不是合法 JSON')
      }
    } else if (typeof req.body === 'object') {
      payload = req.body as Record<string, unknown>
    } else {
      return fail(400, 'wf-arguments-invalid', '请求体必须是 JSON 对象')
    }
  }

  try {
    switch (matched.kind) {
      case 'create': {
        const idempotencyKey = req.headers ? headerValue(req.headers, IDEMPOTENCY_HEADER) ?? undefined : undefined
        const view = deps.workflowService.create(
          {
            defName: stringField(payload.defName),
            defVersion: optionalString(payload.defVersion),
            arguments: 'arguments' in payload ? payload.arguments : undefined,
            sessionId: optionalString(payload.sessionId),
          },
          caller,
          idempotencyKey,
        )
        return { status: view.idempotentReplay ? 200 : 201, headers, body: { data: view, meta: { requestId } }, requestId }
      }
      case 'start': {
        const view = deps.workflowService.start(matched.intentId!, caller, {
          retryStartFailed: payload.retryStartFailed === true,
        })
        return { status: 200, headers, body: { data: view, meta: { requestId } }, requestId }
      }
      case 'get': {
        const view = deps.workflowService.get(matched.intentId!, caller)
        return { status: 200, headers, body: { data: view, meta: { requestId } }, requestId }
      }
      case 'list': {
        // 阶段 3 C1：phase/defName 精确筛选 + limit/offset 分页（上限 200 不变）
        const q = new URL(req.path, 'http://x').searchParams
        const limit = Math.min(Number(q.get('limit') ?? 50) || 50, 200)
        const offset = Math.max(Number(q.get('offset') ?? 0) || 0, 0)
        const phase = q.get('phase') ?? undefined
        const defName = q.get('defName') ?? undefined
        const view = deps.workflowService.list(caller, { limit, offset, phase, defName })
        return { status: 200, headers, body: { data: view, meta: { requestId } }, requestId }
      }
      case 'list-definitions': {
        // 集成契约：已注册流程定义清单（workflow:read；最小暴露，不含步骤结构）
        const view = deps.workflowService.listDefinitions(caller)
        return { status: 200, headers, body: { data: view, meta: { requestId } }, requestId }
      }
      case 'cancel': {
        const view = deps.workflowService.cancel(matched.intentId!, caller)
        return { status: 200, headers, body: { data: view, meta: { requestId } }, requestId }
      }
      case 'retry-step': {
        // 契约 §2.2：合法状态/并发 CAS/审计 fail-closed 在服务层；HTTP 只做透传
        const view = deps.workflowService.manual.retryStep(
          matched.intentId!,
          matched.seq!,
          caller,
          optionalString(payload.reason),
        )
        return { status: 200, headers, body: { data: view, meta: { requestId } }, requestId }
      }
      case 'skip-step': {
        const view = deps.workflowService.manual.skipStep(
          matched.intentId!,
          matched.seq!,
          caller,
          optionalString(payload.reason),
        )
        return { status: 200, headers, body: { data: view, meta: { requestId } }, requestId }
      }
      case 'resolve-reconciliation': {
        const resolveInput = {
          resolution: stringField(payload.resolution),
          evidence: stringField(payload.evidence),
          externalRef: optionalString(payload.externalRef),
          note: optionalString(payload.note),
          // H3-1 §3.5：confirmed_failed 必填的显式无副作用判定；字段存在但非
          // 字面量 'no-side-effect' 直接 400（服务层对缺失再按 resolution 兜判）
          sideEffectAttestation: attestationField(payload.sideEffectAttestation),
        }
        // H3-2 §6.4：路由不区分正向/补偿，由服务层按 attempt_call_id 判定；
        // 补偿对账走补偿尝试的证据 CAS 与动作迁移（权限仍为 workflow:resolve）。
        const view = deps.workflowService.manual.resolveCompensationOrForward(
          matched.intentId!,
          matched.resourceId!,
          caller,
          resolveInput,
        )
        return { status: 200, headers, body: { data: view, meta: { requestId } }, requestId }
      }
      case 'confirm-compensation-plan': {
        const view = deps.workflowService.manual.confirmCompensationPlan(
          matched.intentId!,
          matched.resourceId!,
          caller,
          { evidence: stringField(payload.evidence), note: optionalString(payload.note) },
        )
        return { status: 200, headers, body: { data: view, meta: { requestId } }, requestId }
      }
      case 'dismiss-compensation-plan': {
        const view = deps.workflowService.manual.dismissCompensationPlan(
          matched.intentId!,
          matched.resourceId!,
          caller,
          {
            resolution: stringField(payload.resolution),
            evidence: stringField(payload.evidence),
            sideEffectAttestation: attestationField(payload.sideEffectAttestation),
            note: optionalString(payload.note),
          },
        )
        return { status: 200, headers, body: { data: view, meta: { requestId } }, requestId }
      }
      case 'retry-compensation-action': {
        const view = deps.workflowService.manual.retryCompensationAction(
          matched.intentId!,
          matched.resourceId!,
          caller,
          optionalString(payload.reason),
        )
        return { status: 200, headers, body: { data: view, meta: { requestId } }, requestId }
      }
      case 'acknowledge-gap': {
        const view = deps.workflowService.manual.acknowledgeGap(
          matched.intentId!,
          matched.resourceId!,
          caller,
          optionalString(payload.reason),
        )
        return { status: 200, headers, body: { data: view, meta: { requestId } }, requestId }
      }
      case 'list-approvals': {
        const rows = deps.workflowService.approvals.listApprovals(matched.intentId!, caller)
        return { status: 200, headers, body: { data: rows, meta: { requestId } }, requestId }
      }
      case 'cancel-approval': {
        // ADR-0004：申请人撤销（服务层判定"申请人本人"，403 拒绝非申请人）
        const view = deps.workflowService.approvals.cancel(
          matched.intentId!,
          matched.resourceId!,
          caller,
        )
        return { status: 200, headers, body: { data: serializeApproval(view), meta: { requestId } }, requestId }
      }
      case 'reissue-approval': {
        // ADR-0004：重新发起（workflow:retry 触点；幂等短路 → 前置 → 原子完成）
        const result = deps.workflowService.approvals.reissue(
          matched.intentId!,
          matched.seq!,
          caller,
          { note: payload.note },
        )
        return {
          status: result.replayed ? 200 : 201,
          headers,
          body: {
            data: {
              approval: serializeApproval(result.approval),
              replayed: result.replayed,
            },
            meta: { requestId },
          },
          requestId,
        }
      }
      case 'reconfirm-approval': {
        // ADR-0004 v9/D-3：D7 拦截写步骤的原地重验（对象=写步骤本身；快照=当前参数）
        const result = deps.workflowService.approvals.reconfirm(
          matched.intentId!,
          matched.seq!,
          caller,
          { note: payload.note },
        )
        return {
          status: result.replayed ? 200 : 201,
          headers,
          body: {
            data: {
              approval: serializeApproval(result.approval),
              replayed: result.replayed,
            },
            meta: { requestId },
          },
          requestId,
        }
      }
      case 'decide-approval': {
        const result = deps.workflowService.approvals.decide(
          matched.intentId!,
          matched.seq!,
          caller,
          {
            decision: payload.decision,
            reason: payload.reason,
            idempotencyKey: payload.idempotencyKey,
          },
        )
        return {
          status: 200,
          headers,
          body: {
            data: {
              approval: serializeApproval(result.approval),
              workflowStatus: result.approval.workflowStatus,
              replayed: result.replayed,
            },
            meta: { requestId },
          },
          requestId,
        }
      }
    }
  } catch (error) {
    if (error instanceof WorkflowServiceError) {
      return fail(HTTP_STATUS[error.code], error.code, error.message, error.detail)
    }
    return fail(500, 'internal-error', '服务内部错误')
  }
}

function stringField(value: unknown): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new WorkflowServiceError('wf-arguments-invalid', 'defName 必须是非空字符串')
  }
  return value
}

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value : undefined
}

/** H3-1 §3.5：sideEffectAttestation 缺省可空，出现则必须是字面量 'no-side-effect'。 */
function attestationField(value: unknown): 'no-side-effect' | undefined {
  if (value === undefined || value === null) return undefined
  if (value === 'no-side-effect') return 'no-side-effect'
  throw new WorkflowServiceError(
    'wf-arguments-invalid',
    'sideEffectAttestation 只接受字面量 "no-side-effect"',
  )
}

/** 审批实体序列化为对外 API 形态（snake_case，与工作流视图风格一致）。 */
function serializeApproval(a: import('@boss-agent/workflow-service').ApprovalView): Record<string, unknown> {
  return {
    approvalId: a.approvalId,
    intentId: a.intentId,
    workflowId: a.workflowId,
    stepId: a.stepId,
    stepSeq: a.stepSeq,
    // ADR-0004 v2 对象模型（加性暴露；summary/expiresAt/attemptNo 是卡片展示字段）
    objectType: a.objectType,
    objectId: a.objectId,
    summary: a.summary,
    snapshotHash: a.snapshotHash,
    expiresAt: a.expiresAt,
    requiredPermission: a.requiredPermission,
    selfApprovePolicy: a.selfApprovePolicy,
    attemptNo: a.attemptNo,
    authzVersion: a.authzVersion,
    tenant: a.tenant,
    applicantSubject: a.applicantSubject,
    status: a.status,
    decisionId: a.decisionId,
    approverSubject: a.approverSubject,
    reason: a.reason,
    selfApproved: a.selfApproved,
    decidedAt: a.decidedAt,
    requestedAt: a.requestedAt,
    updatedAt: a.updatedAt,
    workflowStatus: a.workflowStatus,
  }
}

function headerValue(headers: Record<string, string | string[] | undefined>, name: string): string | null {
  const v = headers[name] ?? headers[name.toLowerCase()]
  if (Array.isArray(v)) return v[0]?.trim() ?? null
  return typeof v === 'string' ? v.trim() : null
}

function randomRequestId(): string {
  return cryptoRandomId()
}

function cryptoRandomId(): string {
  // 不引依赖；与既有 X-Request-Id 一样只需唯一
  return `wf-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
}

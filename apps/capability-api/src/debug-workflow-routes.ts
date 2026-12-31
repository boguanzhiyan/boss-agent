import { principalToCallerContext } from '@boss-agent/authn'
import type { IdentityProvider } from '@boss-agent/authn'
import { signWorkbenchToken } from '@boss-agent/authn-sign-token'
import type { CapabilityHttpRequest, CapabilityHttpResponse } from './pipeline.js'
import type { DebugWorkflowRuntime } from './debug-workflow-runtime.js'
import { WorkflowServiceError, type WorkflowServiceErrorCode } from '@boss-agent/workflow-service'

/**
 * 调试工作流路由（06 §3.2）。仅在 BOSS_AGENT_DEBUG_WORKFLOWS=on 的 development
 * 装配注册；未注册时 server 不匹配本前缀，请求落到 404（见隔离测试）。
 *
 *   POST /api/debug/dev-token                 开发令牌签发（无认证，仅调试装配）
 *   GET  /api/debug/definitions                 流程定义（节点/依赖/条件/引用）只读展示
 *   POST /api/debug/workflows/:id/tick          单次显式 tick
 *   POST /api/debug/workflows/:id/recover       实例级恢复（onlyCallIds 限定）
 *   POST /api/debug/recovery/run                全局恢复（global-recovery 租约）
 *
 * H3-1 §3.3/§3.4 旧库修复链（仅调试/运维装配；权限仍为 workflow:resolve）：
 *   POST /api/debug/workflows/:id/reconciliations/:rid/dismiss
 *   POST /api/debug/workflows/:id/reconciliations/:rid/reopen-resolved
 *   POST /api/debug/workflows/:id/reconciliations/:rid/replay
 *   POST /api/debug/workflows/:id/steps/:seq/reopen-legacy
 *   POST /api/debug/workflows/:id/derivation/resume      （H3-2：实时推导熔断恢复，需 workflow:acknowledge）
 *
 * H3-2 §4.5-3 补偿调试入口（仅调试装配可达；权限在服务层现判）：
 *   POST /api/debug/workflows/:id/compensation-plans/generate  （手动生成计划，需 workflow:compensate）
 *   POST /api/debug/workflows/:id/compensation-plans/:pid/confirm  （同正式端点语义）
 *   POST /api/debug/workflows/:id/compensation-plans/:pid/dismiss
 *   POST /api/debug/workflows/:id/compensation-actions/:aid/retry
 *
 * tick/recover 复用 JWT 认证；dev-token 不验票（调用方尚无令牌），但其
 * 仅在调试装配可达，且只使用配置中的开发签发参数。
 */

type DebugRouteKind =
  | 'dev-token'
  | 'definitions'
  | 'tick'
  | 'recover-instance'
  | 'recover-global'
  | 'recon-dismiss'
  | 'recon-reopen-resolved'
  | 'recon-replay'
  | 'recon-reopen-legacy'
  | 'derivation-resume'
  | 'comp-generate'
  | 'comp-confirm'
  | 'comp-dismiss'
  | 'comp-retry'

interface MatchedDebugRoute {
  kind: DebugRouteKind
  intentId: string | null
  /** H3-1：对账行 id（dismiss/reopen-resolved/replay）。 */
  resourceId?: string
  /** H3-1：步骤 seq（reopen-legacy）。 */
  seq?: number
}

export interface DevTokenSigning {
  issuer: string
  audience: string
  /** HS256 开发密钥（来自配置 jwtKeys.k1.secret）。 */
  secret: string
  kid?: string
}

export function matchDebugRoute(method: string, path: string): MatchedDebugRoute | null {
  if (method !== 'POST' && method !== 'GET') return null
  let url: URL
  try {
    url = new URL(path, 'http://capability-api.invalid')
  } catch {
    return null
  }
  const s = url.pathname.split('/').filter(Boolean)
  if (s[0] !== 'api' || s[1] !== 'debug') return null
  if (method === 'GET' && s[2] === 'definitions' && s.length === 3) {
    return { kind: 'definitions', intentId: null }
  }
  if (method !== 'POST') return null
  if (s[2] === 'dev-token' && s.length === 3) {
    return { kind: 'dev-token', intentId: null }
  }
  if (s[2] === 'recovery' && s[3] === 'run' && s.length === 4) {
    return { kind: 'recover-global', intentId: null }
  }
  if (s[2] === 'workflows' && s.length === 5 && /^[A-Za-z0-9_-]{8,128}$/.test(s[3]!)) {
    if (s[4] === 'tick') return { kind: 'tick', intentId: s[3]! }
    if (s[4] === 'recover') return { kind: 'recover-instance', intentId: s[3]! }
  }
  // H3-2 §3：实时推导熔断恢复（仅调试装配可达；权限 workflow:acknowledge 在服务层现判）
  if (
    s[2] === 'workflows' && s.length === 6
    && /^[A-Za-z0-9_-]{8,128}$/.test(s[3]!)
    && s[4] === 'derivation' && s[5] === 'resume'
  ) {
    return { kind: 'derivation-resume', intentId: s[3]! }
  }
  // H3-1 §3.3/§3.4 旧库修复链（仅调试装配可达；权限 workflow:resolve 在服务层现判）
  if (s[2] === 'workflows' && s.length === 7 && /^[A-Za-z0-9_-]{8,128}$/.test(s[3]!)) {
    const intentId = s[3]!
    if (s[4] === 'reconciliations' && /^[A-Za-z0-9_-]{8,128}$/.test(s[5] ?? '')) {
      const resourceId = s[5]!
      if (s[6] === 'dismiss') return { kind: 'recon-dismiss', intentId, resourceId }
      if (s[6] === 'reopen-resolved') return { kind: 'recon-reopen-resolved', intentId, resourceId }
      if (s[6] === 'replay') return { kind: 'recon-replay', intentId, resourceId }
    }
    if (s[4] === 'steps' && /^\d+$/.test(s[5] ?? '') && s[6] === 'reopen-legacy') {
      return { kind: 'recon-reopen-legacy', intentId, seq: Number(s[5]) }
    }
  }
  // H3-2 补偿调试入口（仅调试装配可达；workflow:compensate 在服务层现判）
  if (s[2] === 'workflows' && /^[A-Za-z0-9_-]{8,128}$/.test(s[3] ?? '')) {
    const intentId = s[3]!
    if (s.length === 6 && s[4] === 'compensation-plans' && s[5] === 'generate') {
      return { kind: 'comp-generate', intentId }
    }
    if (s.length === 7 && s[4] === 'compensation-plans' && /^[A-Za-z0-9_-]{8,128}$/.test(s[5] ?? '')) {
      const resourceId = s[5]!
      if (s[6] === 'confirm') return { kind: 'comp-confirm', intentId, resourceId }
      if (s[6] === 'dismiss') return { kind: 'comp-dismiss', intentId, resourceId }
    }
    if (s.length === 7 && s[4] === 'compensation-actions'
      && /^[A-Za-z0-9_-]{8,128}$/.test(s[5] ?? '') && s[6] === 'retry') {
      return { kind: 'comp-retry', intentId, resourceId: s[5]! }
    }
  }
  return null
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
  // H2：执行权已丢失（worker-loop 被接管）——不是客户端的错，409 语义为状态冲突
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

export interface DebugRouteDeps {
  provider: Pick<IdentityProvider, 'authenticate'>
  runtime: DebugWorkflowRuntime
  /** dev-token 签发参数；缺省时 dev-token 端点返回 404。 */
  devSigning?: DevTokenSigning
  requestId?: string
}

export async function handleDebugRoute(
  deps: DebugRouteDeps,
  req: CapabilityHttpRequest,
  matched: MatchedDebugRoute,
): Promise<CapabilityHttpResponse> {
  const requestId = deps.requestId ?? req.requestIdHeader ?? `wfdbg-${Date.now().toString(36)}`
  const headers = { 'X-Request-Id': requestId, 'Cache-Control': 'no-store', 'content-type': 'application/json; charset=utf-8' }
  const ok = (data: unknown, status = 200): CapabilityHttpResponse => ({ status, headers, body: { data, meta: { requestId } }, requestId })
  const fail = (status: number, code: string, message: string, detail?: unknown): CapabilityHttpResponse => ({
    status,
    headers,
    body: detail === undefined ? { error: { code, message, requestId } } : { error: { code, message, requestId, detail } },
    requestId,
  })

  // dev-token：无认证（鸡生蛋），仅调试装配可达；只签发开发参数允许的短期令牌
  if (matched.kind === 'dev-token') {
    if (!deps.devSigning) return fail(404, 'not_found', '开发令牌签发未配置')
    let payload: { subject?: unknown; tenant?: unknown; ttlSeconds?: unknown; permissions?: unknown; dataScopes?: unknown } = {}
    try {
      payload = typeof req.body === 'string' && req.body ? (JSON.parse(req.body) as typeof payload) : ((req.body as typeof payload) ?? {})
    } catch {
      return fail(400, 'wf-arguments-invalid', '请求体不是合法 JSON')
    }
    const subject = typeof payload.subject === 'string' && /^[A-Za-z0-9_.:-]{1,64}$/.test(payload.subject) ? payload.subject : 'dev-user'
    const tenant = typeof payload.tenant === 'string' && /^[A-Za-z0-9_-]{1,32}$/.test(payload.tenant) ? payload.tenant : 'dev-tenant'
    const ttl = typeof payload.ttlSeconds === 'number' && payload.ttlSeconds > 0 && payload.ttlSeconds <= 3600 ? Math.floor(payload.ttlSeconds) : 300
    // 开发态可声明权限/数据范围（仅调试装配可达；生产由真实 OIDC/治理决定）。
    // 缺省给开发演示最小集：含工作流生命周期权限——否则 create/start 便被权限门
    // 拒绝（stage-A/08 §四缺口 1），工作台演示会自锁在 403。
    const DEV_DEFAULT_PERMISSIONS = [
      'stock:read',
      'purchase:read',
      'workflow:start',
      'workflow:read',
      'workflow:retry',
      'workflow:skip',
      'workflow:resolve',
      'workflow:acknowledge',
      // H3-2：补偿确认/重试/计划决议（D8 唯一执行授权；生产由真实治理授予）
      'workflow:compensate',
    ] as const
    const permissions = Array.isArray(payload.permissions)
      ? payload.permissions.filter((p): p is string =>
        // 阶段六安全门：dev-token 永不签发管理面/跨租户权限（即使 BOSS_AGENT_ADMIN_API=on）。
        // 白名单字符校验后再做命名空间剥离，防止 'Admin:x' 之类大小写变体。
        typeof p === 'string'
        && /^[a-z:_-]{1,48}$/.test(p)
        && !p.startsWith('admin:')
        && !p.includes('cross-tenant'))
        .slice(0, 32)
      : [...DEV_DEFAULT_PERMISSIONS]
    const dataScopes = Array.isArray(payload.dataScopes)
      ? payload.dataScopes.filter((p): p is string => typeof p === 'string' && /^[A-Za-z0-9_-]{1,16}$/.test(p)).slice(0, 32)
      : []
    const token = signWorkbenchToken({
      alg: 'HS256',
      kid: deps.devSigning.kid ?? 'k1',
      issuer: deps.devSigning.issuer,
      audience: deps.devSigning.audience,
      subject,
      tenant,
      clientId: 'workbench-dev',
      scopes: dataScopes,
      permissions,
      ttlSeconds: ttl,
      secret: deps.devSigning.secret,
    })
    return ok({ token, subject, tenant, ttlSeconds: ttl, permissions, dataScopes })
  }

  // definitions：只读展示内置预设的节点拓扑，供工作台在创建前讲清"这次测的是什么"。
  // 不依赖认证（预设是静态常量，不含租户数据），但同样只在调试装配可达。
  if (matched.kind === 'definitions') {
    return ok(
      deps.runtime.workflowService.repositories.presets.list().map((p) => ({
        defName: p.defName,
        defVersion: p.defVersion,
        description: p.description ?? null,
        outputStepSeq: p.outputStepSeq ?? null,
        steps: p.steps.map((s) => ({
          seq: s.seq,
          stepType: s.stepType,
          toolName: s.toolName,
          description: s.description ?? null,
          dependsOnSeq: s.dependsOnSeq ?? [],
          conditionExpr: s.conditionExpr ?? null,
          failurePolicy: s.failurePolicy,
          arguments: s.arguments ?? null,
          passInput: s.passInput === true,
        })),
      })),
    )
  }

  let caller
  try {
    const principal = await deps.provider.authenticate({ authorizationHeader: req.authorizationHeader })
    caller = principalToCallerContext(principal)
  } catch {
    return fail(401, 'authentication-failed', '认证失败')
  }

  try {
    if (matched.kind === 'tick') {
      const view = await deps.runtime.executionEntry.advance(matched.intentId!, caller)
      return ok(view)
    }
    if (matched.kind === 'recover-instance') {
      const report = await deps.runtime.recovery.recoverInstance(matched.intentId!, caller)
      return ok(report)
    }

    // H3-1 §3.3/§3.4 旧库修复链（workflow:resolve 在服务层现判）
    const manual = deps.runtime.workflowService.manual
    if (matched.kind === 'recon-dismiss') {
      const payload = parseJsonObject(req)
      if (!payload) return fail(400, 'wf-arguments-invalid', '请求体必须是 JSON 对象')
      if (
        payload.sideEffectAttestation !== undefined
        && payload.sideEffectAttestation !== null
        && payload.sideEffectAttestation !== 'no-side-effect'
      ) {
        return fail(400, 'wf-arguments-invalid', 'sideEffectAttestation 只接受字面量 "no-side-effect"')
      }
      const view = manual.dismissReconciliation(
        matched.intentId!,
        matched.resourceId!,
        caller,
        {
          resolution: typeof payload.resolution === 'string' ? payload.resolution : '',
          evidence: typeof payload.evidence === 'string' ? payload.evidence : '',
          sideEffectAttestation:
            payload.sideEffectAttestation === 'no-side-effect' ? 'no-side-effect' : undefined,
        },
      )
      return ok(view)
    }
    if (matched.kind === 'recon-reopen-resolved') {
      const payload = parseJsonObject(req)
      if (!payload) return fail(400, 'wf-arguments-invalid', '请求体必须是 JSON 对象')
      const view = manual.reopenResolvedReconciliation(
        matched.intentId!,
        matched.resourceId!,
        caller,
        { note: typeof payload.note === 'string' && payload.note.trim() ? payload.note : undefined },
      )
      return ok(view)
    }
    if (matched.kind === 'recon-replay') {
      return ok(manual.replayResolvedReconciliation(matched.intentId!, matched.resourceId!, caller))
    }
    if (matched.kind === 'recon-reopen-legacy') {
      return ok(manual.reopenLegacyReconciliation(matched.intentId!, matched.seq!, caller))
    }
    if (matched.kind === 'derivation-resume') {
      return ok(manual.resumeDerivation(matched.intentId!, caller))
    }
    // H3-2 §4.5-3 / §6.4：补偿调试入口（workflow:compensate 在服务层现判）
    if (matched.kind === 'comp-generate') {
      return ok(manual.generateCompensationPlan(matched.intentId!, caller))
    }
    if (matched.kind === 'comp-confirm') {
      const payload = parseJsonObject(req)
      if (!payload) return fail(400, 'wf-arguments-invalid', '请求体必须是 JSON 对象')
      return ok(manual.confirmCompensationPlan(matched.intentId!, matched.resourceId!, caller, {
        evidence: typeof payload.evidence === 'string' ? payload.evidence : '',
        note: typeof payload.note === 'string' && payload.note.trim() ? payload.note : undefined,
      }))
    }
    if (matched.kind === 'comp-dismiss') {
      const payload = parseJsonObject(req)
      if (!payload) return fail(400, 'wf-arguments-invalid', '请求体必须是 JSON 对象')
      if (
        payload.sideEffectAttestation !== undefined
        && payload.sideEffectAttestation !== null
        && payload.sideEffectAttestation !== 'no-side-effect'
      ) {
        return fail(400, 'wf-arguments-invalid', 'sideEffectAttestation 只接受字面量 "no-side-effect"')
      }
      return ok(manual.dismissCompensationPlan(matched.intentId!, matched.resourceId!, caller, {
        resolution: typeof payload.resolution === 'string' ? payload.resolution : '',
        evidence: typeof payload.evidence === 'string' ? payload.evidence : '',
        sideEffectAttestation:
          payload.sideEffectAttestation === 'no-side-effect' ? 'no-side-effect' : undefined,
        note: typeof payload.note === 'string' && payload.note.trim() ? payload.note : undefined,
      }))
    }
    if (matched.kind === 'comp-retry') {
      const payload = parseJsonObject(req)
      if (!payload) return fail(400, 'wf-arguments-invalid', '请求体必须是 JSON 对象')
      return ok(manual.retryCompensationAction(
        matched.intentId!,
        matched.resourceId!,
        caller,
        typeof payload.reason === 'string' && payload.reason.trim() ? payload.reason : undefined,
      ))
    }

    const report = await deps.runtime.recovery.recoverGlobal(caller)
    return ok(report)
  } catch (error) {
    if (error instanceof WorkflowServiceError) {
      return fail(HTTP_STATUS[error.code], error.code, error.message, error.detail)
    }
    return fail(500, 'internal-error', '服务内部错误')
  }
}

/** 宽容 string/object 请求体；非法 JSON 或非对象返回 null（调用方出 400）。 */
function parseJsonObject(req: CapabilityHttpRequest): Record<string, unknown> | null {
  const body = req.body
  if (body === undefined || body === null || body === '') return {}
  if (typeof body === 'object') return body as Record<string, unknown>
  if (typeof body !== 'string') return null
  try {
    const parsed: unknown = JSON.parse(body)
    return parsed !== null && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null
  } catch {
    return null
  }
}

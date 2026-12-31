import { createHash } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import { defineTool, type ToolRunContext } from '@deepseek-ai/dsh-tools'
import { BOSS_AGENT_SERVICE_KEY, BOSS_AGENT_TOOL, type CallerContext } from '@boss-agent/contracts'
import type { CallerContextRegistry } from '@boss-agent/identity'

export const name = 'boss-agent-workflow-tools'
export const inject = ['tools']

export interface WorkflowToolsConfig {
  /** capability-api 基地址；缺省读 BOSS_AGENT_WORKFLOW_API_BASE_URL，再缺省 http://127.0.0.1:8820。 */
  baseUrl?: string
  /**
   * 已签发的 Workbench JWT（用户票据，非密钥）。缺省读 BOSS_AGENT_WORKBENCH_TOKEN。
   * 插件只持票转发，不持签名密钥、不调任何签发端点。
   */
  token?: string
  /** 同一 session+intent 的查询次数硬上限（默认 30）。 */
  maxPollsPerInstance?: number
  /** 同一实例自首查起的最长轮询窗口 ms（默认 60000）。 */
  pollWindowMs?: number
  /** exp 宽限 ms：剩余有效期短于此值即视为过期（默认 30000）。 */
  expirySkewMs?: number
  /**
   * 本部署开放给 Agent 的工作流目录（部署方注入的选择依据，非授权机制）。
   * Agent 只能按目录中的业务说明匹配流程；defName 的合法性仍由服务端注册表
   * 最终校验（wf-definition-unknown），插件不维护第二份白名单。
   * 缺省时工具描述回退为补货单流程说明（保持既有部署行为不变）。
   */
  workflowCatalog?: readonly WorkflowCatalogEntry[]
}

/** 目录条目：只描述“何时使用 + 需要什么参数”，供模型按业务目标匹配。 */
export interface WorkflowCatalogEntry {
  /** 工作流定义名（须与服务端预置注册表一致）。 */
  defName: string
  /** 业务语义说明：什么目标/场景下应选择该流程。 */
  whenToUse: string
  /** 必需入参说明（参数名与含义），用于判断信息是否齐全。 */
  requiredArguments: string
}

/**
 * 由目录生成 boss_agent_start_workflow 的选择规则描述。
 * 纯函数，便于单测；目录为空时返回 undefined（调用方使用补货单流程缺省描述）。
 */
export function buildStartWorkflowDescription(catalog: readonly WorkflowCatalogEntry[] | undefined): string | undefined {
  if (!catalog || catalog.length === 0) return undefined
  const lines = catalog
    .map((e) => `- ${e.defName}：${e.whenToUse}。必需参数：${e.requiredArguments}`)
    .join('\n')
  return [
    '根据用户业务目标，从下面的工作流目录中选择唯一匹配的流程，创建并启动（幂等）：',
    lines,
    '规则：',
    '1. 只能选择目录中列出的 defName；目录没有匹配流程时不要启动任何工作流，直接告知用户当前不支持该事项。',
    '2. 必需参数不齐全时先向用户追问，不要猜测参数值。',
    '3. 同一事项不要重复启动；启动后用 boss_agent_get_workflow 轮询至终态。',
  ].join('\n')
}

/** 引擎终态（与 packages/boss-agent-workflow-service ENGINE_TERMINAL 同源口径）。 */
const ENGINE_TERMINAL = new Set(['succeeded', 'failed', 'cancelled'])

/**
 * 工具失败统一错误信封。Harness 只保留 error.message，故 message 必须是
 * 可自解析 JSON（与 boss-agent-supply-chain-tools 的 ConnectorEnvelopeError 同形态）。
 */
class WorkflowEnvelopeError extends Error {
  constructor(code: string, message: string, retryable = false) {
    const nextByCode: Record<string, string> = {
      'polling-limit-exceeded': '停止等待，向用户报告工作流仍在执行并给出 intentId；严禁重新启动流程或继续查询。',
      'identity-token-malformed': '重新签发工作流身份票据后再试。',
      'identity-unavailable': '让管理员恢复身份注册表后重试。',
      'identity-unresolved': '让管理员修复当前调用身份映射后重试。',
      'credentials-unconfigured': '让管理员配置 BOSS_AGENT_WORKBENCH_TOKEN 后再试。',
      'identity-mismatch': '让管理员对齐票据主体、租户、权限和数据范围后重试。',
      'identity-token-expired': '重新签发未过期的工作流身份票据后再试。',
      'workflow-unreachable': '检查工作流服务地址和网络；连通后重试。',
      'wf-arguments-invalid': '补齐 defName 和 arguments 后重新提交。',
      'workflow-bad-response': '让管理员检查工作流服务返回；不要重复启动流程。',
      'workflow-internal-error': '按上述原因修正后重试；问题持续时联系管理员。',
      'credentials-invalid': '让管理员更新工作流服务票据后重试。',
      'workflow-upstream-error': '等待工作流服务恢复后重试；不要重复启动流程。',
    }
    super(JSON.stringify({
      __bossAgentError: true,
      ok: false,
      error: {
        code,
        summary: message,
        reason: message,
        next: nextByCode[code] ?? '按错误原因修正后重试；问题持续时联系管理员。',
        retry: retryable,
      },
    }))
    this.name = 'BossAgentWorkflowError'
  }
}

interface JwtClaims {
  sub?: unknown
  tenant?: unknown
  permissions?: unknown
  scopes?: unknown
  exp?: unknown
}

interface Envelope {
  data?: unknown
  error?: { code?: string; message?: string }
}

/**
 * 解析票据 payload（仅 base64url 解中段，绝不验签）。
 * 验签是 capability-api 的职责；本地持密钥即违反"不持密钥"铁律。
 * 本地解析只用于与注册表身份做一致性比对，防的是配置漂移/错配，不提供任何真实性保证。
 */
function decodeClaims(token: string): JwtClaims {
  const parts = token.split('.')
  if (parts.length !== 3) throw new WorkflowEnvelopeError('identity-token-malformed', '票据不是三段式 JWT')
  try {
    return JSON.parse(Buffer.from(parts[1]!, 'base64url').toString('utf8')) as JwtClaims
  } catch {
    throw new WorkflowEnvelopeError('identity-token-malformed', '票据 payload 无法解析')
  }
}

function asStringSet(value: unknown): Set<string> | null {
  if (!Array.isArray(value)) return null
  if (!value.every((v) => typeof v === 'string')) return null
  return new Set(value as string[])
}

function sameSet(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a.size !== b.size) return false
  for (const v of a) if (!b.has(v)) return false
  return true
}

export function mount(ctx: Context, config: WorkflowToolsConfig = {}): void {
  const baseUrl = (config.baseUrl ?? process.env.BOSS_AGENT_WORKFLOW_API_BASE_URL ?? 'http://127.0.0.1:8820').replace(/\/+$/, '')
  const maxPolls = config.maxPollsPerInstance ?? 30
  const pollWindowMs = config.pollWindowMs ?? 60_000
  const expirySkewMs = config.expirySkewMs ?? 30_000
  const catalogDescription = buildStartWorkflowDescription(config.workflowCatalog)
  /** 轮询计数：key=`sessionId:intentId` → { count, firstAt }。 */
  const pollBudgets = new Map<string, { count: number; firstAt: number }>()

  /**
   * 双层治理身份一致性闸门（09 §2.2）：
   * 本地 pre-execute 使用的注册表身份与票据声称身份必须逐项一致，否则不发 HTTP。
   * 注册表/票据缺失、票据过期、任一字段不符一律 fail-closed。
   */
  function assertIdentity(exec: ToolRunContext): { caller: CallerContext; token: string } {
    const registry = ctx.get(BOSS_AGENT_SERVICE_KEY.callerContext) as CallerContextRegistry | undefined
    if (!registry) throw new WorkflowEnvelopeError('identity-unavailable', '身份注册表不可用，拒绝执行')
    const sessionId = exec.agent?.session?.id
    const caller = registry.resolve(sessionId)
    if (!caller) throw new WorkflowEnvelopeError('identity-unresolved', '调用方身份不可用，拒绝执行')

    const token = (config.token ?? process.env.BOSS_AGENT_WORKBENCH_TOKEN ?? '').trim()
    if (!token) throw new WorkflowEnvelopeError('credentials-unconfigured', '未配置工作流服务票据（BOSS_AGENT_WORKBENCH_TOKEN），拒绝执行')
    const claims = decodeClaims(token)

    if (typeof claims.sub !== 'string' || claims.sub !== caller.subject) {
      throw new WorkflowEnvelopeError('identity-mismatch', '票据主体与本地调用身份不一致，拒绝执行')
    }
    if (typeof claims.tenant !== 'string' || claims.tenant !== caller.tenant) {
      throw new WorkflowEnvelopeError('identity-mismatch', '票据租户与本地调用身份不一致，拒绝执行')
    }
    const tokenPerms = asStringSet(claims.permissions)
    if (!tokenPerms || !sameSet(tokenPerms, new Set(caller.permissions))) {
      throw new WorkflowEnvelopeError('identity-mismatch', '票据权限与本地调用身份不一致，拒绝执行')
    }
    const tokenScopes = asStringSet(claims.scopes)
    if (!tokenScopes || !sameSet(tokenScopes, new Set(caller.dataScopes))) {
      throw new WorkflowEnvelopeError('identity-mismatch', '票据数据范围与本地调用身份不一致，拒绝执行')
    }
    if (typeof claims.exp !== 'number' || claims.exp * 1000 <= Date.now() + expirySkewMs) {
      throw new WorkflowEnvelopeError('identity-token-expired', '票据已过期或临期，请重新备票后再试（禁止降级身份重试）')
    }
    return { caller, token }
  }

  /** 幂等键：同租户/主体/会话/定义/规范化参数 → 同实例，Agent 重试不产生多实例。 */
  function idempotencyKey(caller: CallerContext, sessionId: string | undefined, defName: string, args: unknown): string {
    const digest = createHash('sha256').update(JSON.stringify(args ?? {})).digest('hex').slice(0, 16)
    return `${caller.tenant}:${caller.subject}:${sessionId ?? 'nosession'}:${defName}:${digest}`.slice(0, 128)
  }

  async function send(
    token: string,
    method: 'GET' | 'POST',
    path: string,
    body?: unknown,
    extra?: Record<string, string>,
  ): Promise<unknown> {
    let res: Response
    try {
      res = await fetch(`${baseUrl}${path}`, {
        method,
        headers: {
          accept: 'application/json',
          authorization: `Bearer ${token}`,
          ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
          ...extra,
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      throw new WorkflowEnvelopeError('workflow-unreachable', `无法连接工作流服务：${message}`)
    }
    const text = await res.text()
    let parsed: Envelope | null = null
    try {
      parsed = text ? (JSON.parse(text) as Envelope) : null
    } catch {
      parsed = null
    }
    if (res.ok) return parsed?.data ?? null
    // 服务端拒绝：透传服务端错误码（wf-permission-denied/wf-not-found/...），
    // 401 统一归因 credentials-invalid；调用方（Agent）不得换身份重试。
    const code = parsed?.error?.code
      ?? (res.status === 401 ? 'credentials-invalid' : res.status >= 500 ? 'workflow-upstream-error' : 'workflow-bad-response')
    const message = parsed?.error?.message ?? `工作流服务返回 ${res.status}`
    const retryable = res.status === 409 || res.status >= 500
    throw new WorkflowEnvelopeError(code, message, retryable)
  }

  function ok(summary: string, facts: Record<string, unknown>, next: unknown, rest: Record<string, unknown> = {}): string {
    return JSON.stringify({
      ok: true,
      summary,
      facts,
      next: Array.isArray(next) ? next : [String(next)],
      ...rest,
    })
  }

  function statusHint(phase: string, engineStatus: string | null): string {
    if (phase === 'created') return '已创建未启动：实例不会自行推进'
    if (phase === 'materializing') return '正在物化：稍后重试查询'
    if (phase === 'start_failed') return '启动失败：不可自动重试，需人工处理'
    if (phase === 'cancel_requested') return '取消进行中：等待收敛'
    if (phase === 'cancelled') return '已取消：结果不可用'
    if (engineStatus === 'succeeded') return '已成功：读取 result'
    if (engineStatus === 'failed') return '已失败：result 为空，排查 steps 中的 failureCode'
    if (engineStatus === 'cancelled') return '引擎已取消：result 为空'
    if (engineStatus === 'blocked') return '受阻（待人工对账）：不要再查询，转人工处理'
    if (engineStatus === 'waiting') return '等待中（依赖未就绪）：可稍后再查一次'
    if (engineStatus === 'cancelling') return '引擎取消收敛中'
    if (engineStatus === 'running') return '执行中：可稍后再查一次'
    return `进行中（phase=${phase}）：可稍后再查一次`
  }

  ctx.effect(() =>
    ctx.tools.register(
      defineTool({
        name: BOSS_AGENT_TOOL.startWorkflow,
        description: catalogDescription ??
          '创建并启动库存补货跟进工作流（幂等）。仅当你已用 boss_agent_query_stock 确认当次库存不足、' +
          '且用户明确给出安全库存与目标库存时调用；库存充足不要启动，阈值缺失先向用户追问。' +
          'defName 仅可用 inventory-replenishment-advice。启动后用 boss_agent_get_workflow 查询，' +
          '本工具不等待执行完成，也不要重复启动同一事项。',
        parameters: {
          defName: { type: 'string', description: '工作流定义名，当前仅支持 inventory-replenishment-advice' },
          arguments: {
            type: 'object',
            description: '入参：plant（工厂）、materialCode（物料编码）、safetyStock（安全库存，数字）、targetStock（目标库存，数字）',
            additionalProperties: true,
          },
        },
        output: {
          schema: { type: 'string' },
          render: (_args, value: string) => [{ type: 'text', text: value }],
        },
        async execute(args, exec) {
          try {
            const { caller, token } = assertIdentity(exec)
            const defName = String(args.defName ?? '')
            if (defName.length === 0) throw new WorkflowEnvelopeError('wf-arguments-invalid', 'defName 必填')
            const workflowArgs = args.arguments
            if (typeof workflowArgs !== 'object' || workflowArgs === null || Array.isArray(workflowArgs)) {
              throw new WorkflowEnvelopeError('wf-arguments-invalid', 'arguments 必须是 JSON 对象')
            }
            const sessionId = exec.agent?.session?.id
            const key = idempotencyKey(caller, sessionId, defName, workflowArgs)

            const created = await send(token, 'POST', '/api/workflows', {
              defName,
              arguments: workflowArgs,
              sessionId: sessionId ?? null,
            }, { 'Idempotency-Key': key }) as { intentId: string; idempotentReplay?: boolean }
            const intentId = created.intentId
            if (typeof intentId !== 'string' || intentId.length === 0) {
              throw new WorkflowEnvelopeError('workflow-bad-response', '创建响应缺少 intentId')
            }
            const started = await send(token, 'POST', `/api/workflows/${encodeURIComponent(intentId)}/start`, {}) as {
              phase: string
            }
            const idempotentReplay = created.idempotentReplay === true
            return ok(
              `${idempotentReplay ? '工作流已在执行' : '工作流已启动'}，后续用状态查询工具跟进进度。`,
              { intentId, defName, phase: started.phase },
              '用 boss_agent_get_workflow 查询该 intentId，约每秒一次，至 engineStatus 终态即停；不要重启流程',
              {
                idempotentReplay,
                statusHint: statusHint(started.phase, null),
              },
            )
          } catch (error) {
            if (error instanceof WorkflowEnvelopeError) throw error
            throw new WorkflowEnvelopeError('workflow-internal-error', error instanceof Error ? error.message : String(error))
          }
        },
      }),
    ),
  )

  ctx.effect(() =>
    ctx.tools.register(
      defineTool({
        name: BOSS_AGENT_TOOL.getWorkflow,
        description:
          '查询工作流实例状态与结果。engineStatus 为 succeeded/failed/cancelled 即终态，必须停止查询；' +
          'blocked 转人工；running/waiting 可约每秒再查。查询次数有硬上限，' +
          '收到 pollingExhausted 后停止等待，向用户报告当前状态，严禁重新启动流程或继续轮询。',
        parameters: {
          intentId: { type: 'string', description: 'boss_agent_start_workflow 返回的 intentId' },
          includeSteps: { type: 'boolean', description: '是否附带逐步明细（默认 false，排查失败时再开）' },
        },
        output: {
          schema: { type: 'string' },
          render: (_args, value: string) => [{ type: 'text', text: value }],
        },
        async execute(args, exec) {
          try {
            const { token } = assertIdentity(exec)
            const intentId = String(args.intentId ?? '')
            if (intentId.length === 0) throw new WorkflowEnvelopeError('wf-arguments-invalid', 'intentId 必填')

            // 轮询硬上限（代码强制，不靠模型自觉）：计数/窗口超限直接拒绝，不再发请求。
            const sessionId = exec.agent?.session?.id ?? 'nosession'
            const budgetKey = `${sessionId}:${intentId}`
            const now = Date.now()
            const budget = pollBudgets.get(budgetKey) ?? { count: 0, firstAt: now }
            budget.count += 1
            pollBudgets.set(budgetKey, budget)
            if (budget.count > maxPolls || now - budget.firstAt > pollWindowMs) {
              throw new WorkflowEnvelopeError(
                'polling-limit-exceeded',
                `轮询已达上限（${budget.count} 次/${Math.round((now - budget.firstAt) / 1000)}s）：`
                + '停止等待，向用户报告工作流仍在执行并给出 intentId；严禁重新启动流程或继续查询。',
              )
            }

            const includeSteps = args.includeSteps === true
            const detail = await send(token, 'GET', `/api/workflows/${encodeURIComponent(intentId)}`) as {
              intentId: string
              defName: string
              phase: string
              engineStatus: string | null
              result: unknown
              steps?: Array<{
                seq: number
                stepType: string
                toolName: string | null
                status: string
                failureCode: string | null
                conditionResult: boolean | null
              }>
            }
            const terminal = detail.engineStatus !== null && ENGINE_TERMINAL.has(detail.engineStatus)
            const pollingExhausted = budget.count >= maxPolls || now - budget.firstAt >= pollWindowMs
            return ok(
              `工作流当前状态：${statusHint(detail.phase, detail.engineStatus)}。`,
              {
                intentId: detail.intentId,
                defName: detail.defName,
                phase: detail.phase,
                engineStatus: detail.engineStatus ?? null,
                terminal,
                result: detail.result ?? null,
                pollingExhausted,
                ...includeSteps
                  ? { steps: (detail.steps ?? []).map((s) => ({
                      seq: s.seq,
                      stepType: s.stepType,
                      toolName: s.toolName,
                      status: s.status,
                      failureCode: s.failureCode ?? null,
                      conditionResult: s.conditionResult,
                    })) }
                  : {},
              },
              terminal
                ? '已到终态，停止查询并向用户报告结果；失败时按步骤错误定位。'
                : pollingExhausted
                  ? '停止等待，向用户报告工作流仍在执行并给出 intentId；严禁重新启动流程或继续查询。'
                  : '约每秒查询一次，至终态即停；不要重启流程。',
              {
                statusHint: statusHint(detail.phase, detail.engineStatus),
              },
            )
          } catch (error) {
            if (error instanceof WorkflowEnvelopeError) throw error
            throw new WorkflowEnvelopeError('workflow-internal-error', error instanceof Error ? error.message : String(error))
          }
        },
      }),
    ),
  )
}

export function apply(ctx: Context, config: WorkflowToolsConfig = {}): void {
  mount(ctx, config)
}

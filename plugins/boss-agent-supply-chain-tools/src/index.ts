import type { Context } from '@deepseek-ai/cordis'
import { defineTool, type ToolRunContext } from '@deepseek-ai/dsh-tools'
import { HttpClient, type HttpCallMeta } from '@boss-agent/connector-http'
import { BOSS_AGENT_SERVICE_KEY, BOSS_AGENT_TOOL, type CallerContext } from '@boss-agent/contracts'
import type { CallerContextRegistry } from '@boss-agent/identity'
import {
  ErpInventoryConnector,
  InventoryService,
  bindContextResolver,
  createConnectorContext,
  ConnectorContextError,
  type ToolEnvelope,
} from '@boss-agent/domain-supply-chain'

export const name = 'boss-agent-supply-chain-tools'
export const inject = ['tools']

export interface SupplyChainToolsConfig {
  /** 连接器名称（写入审计元数据） */
  connectorName?: string
  baseUrl: string
  apiKey?: string
  timeoutMs?: number
  maxRetries?: number
  totalDeadlineMs?: number
  /** 仅开发/测试 Profile 显式置 true 时，缺 key 才允许使用公开占位 key */
  allowDevCredentials?: boolean
}

const DEV_MOCK_KEY = 'dev-mock-key'
const CREDENTIAL_ENV = 'BOSS_AGENT_CONNECTOR_INVENTORY_API_KEY'

/**
 * 凭证装配（唯一读取环境变量处）。
 * 不按 host 判断环境；只有显式 allowDevCredentials 且 NODE_ENV 为开发/测试才降级。
 */
export function resolveConfig(input: Omit<SupplyChainToolsConfig, 'apiKey'>): SupplyChainToolsConfig {
  const fromEnv = (process.env[CREDENTIAL_ENV] ?? '').trim()
  if (fromEnv.length > 0) {
    return { ...input, apiKey: fromEnv }
  }
  const nodeEnv = (process.env.NODE_ENV ?? '').trim()
  const devEnvironment = nodeEnv === 'development' || nodeEnv === 'test'
  if (input.allowDevCredentials === true && devEnvironment) {
    return { ...input, apiKey: DEV_MOCK_KEY }
  }
  throw new Error(
    `${name}: 缺少连接器凭证，请设置 ${CREDENTIAL_ENV}（生产）或在开发 Profile 显式允许占位凭证`,
  )
}

export function mount(ctx: Context, input: Omit<SupplyChainToolsConfig, 'apiKey'>): void {
  apply(ctx, resolveConfig(input))
}

/**
 * 连接器故障：message 必须是 ErrorEnvelope JSON，
 * Harness toolErrorResult 只保留 message，但 message 完整穿透到 tools/result。
 */
class ConnectorEnvelopeError extends Error {
  constructor(meta: HttpCallMeta, errorCode: string) {
    const retry = meta.outcome === 'timeout' || meta.outcome === 'network_error' || (meta.httpStatus ?? 0) >= 500
    super(JSON.stringify({
      __bossAgentError: true,
      ok: false,
      errorCode,
      connectorCall: meta,
      error: {
        code: errorCode,
        summary: `查询未成功，错误类型：${errorCode}。`,
        reason: `连接器结果：${meta.outcome}${meta.httpStatus === null ? '' : `，HTTP ${meta.httpStatus}`}。`,
        next: retry
          ? '网络或上游暂时异常，可稍后重试一次；仍失败时联系 Owner 检查连接器。'
          : '核对查询条件和授权范围后重试；权限问题请联系 Owner。',
        retry,
      },
    }))
    this.name = 'BossAgentConnectorError'
  }
}

export function apply(ctx: Context, config: Partial<SupplyChainToolsConfig> = {}): void {
  // cordis patch 传入的 config 只含非凭证字段；显式 apiKey 优先，
  // 否则经 resolveConfig 从环境变量或开发占位解析，缺失即 fail-loud。
  const resolved: SupplyChainToolsConfig =
    config.apiKey && config.baseUrl
      ? (config as SupplyChainToolsConfig)
      : resolveConfig(config as Omit<SupplyChainToolsConfig, 'apiKey'>)
  const connectorName = resolved.connectorName ?? 'inventory-erp'
  const http = new HttpClient({
    connector: connectorName,
    baseUrl: resolved.baseUrl,
    apiKey: resolved.apiKey,
    timeoutMs: resolved.timeoutMs,
    maxRetries: resolved.maxRetries,
    totalDeadlineMs: resolved.totalDeadlineMs,
  })
  const erp = new ErpInventoryConnector(http)
  const service = new InventoryService(erp)

  /** 从 Harness 运行时 sessionId 经可信注册表构造上下文；拒绝自造上下文。
   *  注册表惰性解析：插件 apply 顺序不受保证（web bundle 下本插件可能先于 context 插件启动）。 */
  function trustedContext(exec: ToolRunContext) {
    const registry = ctx.get(BOSS_AGENT_SERVICE_KEY.callerContext) as CallerContextRegistry | undefined
    if (!registry) throw new ConnectorContextError('身份注册表不可用，拒绝执行')
    const sessionId = exec.agent?.session?.id ?? null
    const token = bindContextResolver(registry)
    return createConnectorContext(token, sessionId)
  }

  /** 成功/未找到：统一信封（isError=false）。 */
  function successText(envelope: ToolEnvelope<unknown>): string {
    const notFound = envelope.kind === 'not_found'
    return JSON.stringify({
      ok: true,
      summary: notFound ? '未查到符合条件的数据。' : '数据查询已完成。',
      kind: envelope.kind,
      data: envelope.data,
      connectorCall: envelope.connectorCall,
      facts: {
        ...envelope,
        connector: connectorName,
      },
      next: notFound
        ? ['核对查询条件；确认无误后说明未查到，不要换参数反复探测。']
        : ['只按返回数据回答用户问题，不要推断未返回的字段。'],
    })
  }
  /** 连接器故障：throw 信封错误（Harness isError=true，Agent 可识别失败）。 */
  function throwConnectorError(error: unknown): never {
    const meta = extractMeta(error, connectorName)
    const code = errorCodeOf(error)
    throw new ConnectorEnvelopeError(meta, code)
  }

  ctx.effect(() =>
    ctx.tools.register(
      defineTool({
        name: BOSS_AGENT_TOOL.queryStock,
        description: '按工厂与物料编码查询库存（只读，受数据范围授权）',
        parameters: {
          materialCode: { type: 'string', description: '物料编码' },
          plant: { type: 'string', description: '工厂代码' },
        },
        output: {
          schema: { type: 'string' },
          render: (_args, value: string) => [{ type: 'text', text: value }],
        },
        async execute(args, exec) {
          const tc = trustedContext(exec)
          try {
            const envelope = await service.queryStock(
              tc,
              { materialCode: String(args.materialCode), plant: String(args.plant) },
              exec.signal,
            )
            return successText(envelope)
          } catch (error) {
            // 领域二次授权失败（缺权限/越工厂）与连接器故障都需 isError=true
            throwConnectorError(error)
          }
        },
      }),
    ),
  )

  ctx.effect(() =>
    ctx.tools.register(
      defineTool({
        name: BOSS_AGENT_TOOL.queryPurchaseOrder,
        description: '按采购单号查询状态（只读，按租户隔离）',
        parameters: {
          orderNo: { type: 'string', description: '采购单号' },
        },
        output: {
          schema: { type: 'string' },
          render: (_args, value: string) => [{ type: 'text', text: value }],
        },
        async execute(args, exec) {
          const tc = trustedContext(exec)
          try {
            const envelope = await service.queryPurchaseOrder(tc, String(args.orderNo), exec.signal)
            return successText(envelope)
          } catch (error) {
            throwConnectorError(error)
          }
        },
      }),
    ),
  )
}

function extractMeta(error: unknown, connectorName: string): HttpCallMeta {
  if (error && typeof error === 'object' && 'meta' in error) {
    const meta = (error as { meta?: unknown }).meta
    if (meta && typeof meta === 'object') return meta as HttpCallMeta
  }
  // 领域授权错误等非连接器错误：attempts=0
  return {
    connector: connectorName,
    outcome: 'configuration_error',
    httpStatus: null,
    durationMs: 0,
    attempts: 0,
    retried: false,
    attemptsLog: [],
  }
}

function errorCodeOf(error: unknown): string {
  if (error && typeof error === 'object' && 'kind' in error) {
    return String((error as { kind?: unknown }).kind ?? 'error')
  }
  return error instanceof ConnectorContextError ? 'unauthorized-context' : 'error'
}

export type { CallerContext }

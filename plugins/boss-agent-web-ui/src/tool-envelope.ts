import type { JsonValue } from '@deepseek-ai/dsh-util-values'

/**
 * Boss Agent 工具统一信封。模型读 summary/next，facts 只放结构化证据和后续 id。
 * 这是插件边界的形状；服务端业务值仍原样放在 facts.value，避免破坏既有调用方。
 */
export interface BossAgentToolEnvelope {
  ok: true
  summary: string
  facts: Record<string, JsonValue>
  next: string[]
}

/** Harness 只稳定保留 error.message；错误信息编码成可解析 JSON 文本。 */
export class BossAgentToolError extends Error {
  readonly code: string
  readonly retry: boolean

  constructor(code: string, summary: string, options: {
    reason?: string
    next?: string
    retry?: boolean
  } = {}) {
    const envelope = {
      __bossAgentError: true,
      ok: false as const,
      error: {
        code,
        summary,
        ...(options.reason === undefined ? {} : { reason: options.reason }),
        next: options.next ?? '请按业务页面提示修正后重试；如果问题持续，联系 Owner 检查配置。',
        retry: options.retry ?? false,
      },
    }
    super(JSON.stringify(envelope))
    this.name = 'BossAgentToolError'
    this.code = code
    this.retry = options.retry ?? false
  }
}

interface ToolSpec {
  readonly summary: string
  readonly facts: Record<string, JsonValue>
  readonly next?: readonly string[]
}

const TOOL_SPECS: Readonly<Record<string, ToolSpec>> = {
  'boss_agent_data_analyze': {
    summary: '已完成授权数据查询，结果已附审计证据。',
    facts: {},
    next: ['按「结论 → 已核实事实 → 缺失项 → 下一步动作」组织回答。'],
  },
  'boss_agent_data_query': {
    summary: '已完成授权范围内的数据查询，返回字段级计算结果。',
    facts: {},
    next: ['只按返回行说明查询结果；需要企业指标口径时，等待已发布指标。'],
  },
  'boss_agent_owner_data_query': {
    summary: '已完成授权范围内的数据查询，返回字段级计算结果。',
    facts: {},
    next: ['只按返回行说明查询结果；需要企业指标口径时，等待已发布指标。'],
  },
  'boss_agent_data_capabilities': {
    summary: '已读取当前专家的数据访问范围。',
    facts: {},
    next: ['用 query 搜索业务对象，再用 detail=entities 或 detail=fields 获取所需字段；日期时间字段可过滤，数值字段可求和，维度字段可分组。'],
  },
  'boss_agent_butler_connection_draft': {
    summary: '已创建连接草稿和启用确认请求，连接尚未启用。',
    facts: {},
    next: ['等 Owner 在审批中心确认后，再测试连接。'],
  },
  'boss_agent_butler_employee_draft': {
    summary: '已创建 AI 专家草稿和发布确认请求，专家尚未发布。',
    facts: {},
    next: ['等 Owner 在审批中心确认发布，再绑定连接。'],
  },
  'boss_agent_butler_binding_draft': {
    summary: '已生成专家与连接的绑定确认请求，授权尚未生效。',
    facts: {},
    next: ['等 Owner 在审批中心确认绑定。'],
  },
  'boss_agent_butler_data_scope_draft': {
    summary: '已生成行级查看范围草稿，配置尚未生效。',
    facts: {},
    next: ['等 Owner 在审批中心确认后发布。'],
  },
  'boss_agent_butler_data_scope_publish': {
    summary: '已发布行级查看范围，后续查询按确认的范围执行。',
    facts: {},
    next: ['让专家重新发起数据查询。'],
  },
  'boss_agent_butler_data_scope_revoke': {
    summary: '已撤销行级查看范围，后续查询不再使用该配置。',
    facts: {},
    next: ['如需恢复，让 Owner 重新配置并确认。'],
  },
  'boss_agent_butler_status': {
    summary: '已读取当前确认请求、委派和任务卡状态。',
    facts: {},
    next: ['按状态推进对应事项；没有待办时直接答复用户。'],
  },
  'boss_agent_butler_task_assign': {
    summary: '任务卡已处理。',
    facts: {},
    next: ['把任务状态告诉 Owner；需要专家执行时确认已派发到具体会话。'],
  },
  'boss_agent_task_report': {
    summary: '任务进展已上报。',
    facts: {},
    next: ['等待 Owner 验收；不要把上报当作已验收。'],
  },
  'boss_agent_integration_propose_connection': {
    summary: '已生成连接草稿，连接尚未启用。',
    facts: {},
    next: ['下一步测试连接；凭证只能通过 secret 字段提供。'],
  },
  'boss_agent_integration_test_connection': {
    summary: '连接测试已执行，结果已附分类诊断。',
    facts: {},
    next: ['测试失败时按错误建议修正配置；认证失败不要重复测试。'],
  },
  'boss_agent_integration_discover_schema': {
    summary: '已读取表结构并保存快照。',
    facts: {},
    next: ['下一步基于快照提出语义映射草稿。'],
  },
  'boss_agent_integration_propose_mapping': {
    summary: '语义映射草案已保存并通过可发布性检查，本体尚未发布。',
    facts: {},
    next: ['发布卡已出现。聊天只简述映射完成的事实，不要重复请 Owner 点卡、不要另发审批提问消息，也不要调用发布工具。'],
  },
  'boss_agent_integration_publish_ontology': {
    summary: '本体已发布，Boss 的连接级只读权限已按发布流程处理。',
    facts: {},
    next: ['如查询提示缺少行级查看范围，再由 Owner 确认该范围；其他专家仍需独立授权。'],
  },
  'boss_agent_integration_publish_capabilities': {
    summary: '能力草案已生成，专家授权尚未生效。',
    facts: {},
    next: ['到「AI 员工」为专家授权。'],
  },
  'boss_agent_search_knowledge': {
    summary: '知识库检索已完成。',
    facts: {},
    next: ['只引用与问题直接相关的命中；无相关命中时如实说明。'],
  },
  'boss_agent_get_document': {
    summary: '已读取知识文档状态。',
    facts: {},
    next: ['status=indexed 后才能引用正文；failed 时重新提交处理。'],
  },
  'boss_agent_ingest_document': {
    summary: '知识文档已提交导入，解析在后台进行。',
    facts: {},
    next: ['先用 boss_agent_get_document 确认 status=indexed，再引用正文。'],
  },
  'boss_agent_retry_knowledge_job': {
    summary: '已重新提交知识文档处理任务。',
    facts: {},
    next: ['用 boss_agent_get_document 轮询新任务状态。'],
  },
}

export function wrapToolResult(toolName: string, value: unknown): JsonValue {
  if (isEnvelope(value)) return value as JsonValue
  const spec = TOOL_SPECS[toolName]
  if (spec === undefined) return value as JsonValue
  const facts: Record<string, JsonValue> = {
    ...spec.facts,
    ...(typeof value === 'object' && value !== null && !Array.isArray(value)
      ? { value: value as JsonValue }
      : { value: (value === undefined ? null : value) as JsonValue }),
  }
  const summary = toolName === 'boss_agent_integration_publish_ontology'
    ? appendScopeHint(spec.summary, value)
    : spec.summary
  const envelope: BossAgentToolEnvelope = {
    ok: true,
    summary,
    facts,
    next: [...(spec.next ?? [])],
  }
  return envelope as unknown as JsonValue
}

/**
 * 批次 2（G3）：发布回执里的「scope 缺失实体」计数同步回写接入对话摘要，
 * 提示 Owner 下一步为这些实体配置 DataScope——否则问数会被直接拒绝。
 */
function appendScopeHint(summary: string, value: unknown): string {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return summary
  const integrity = (value as { integrity?: { scopeLayer?: { total?: unknown; missingScopeColumn?: unknown } } }).integrity
  const scopeLayer = integrity?.scopeLayer
  const missing = Array.isArray(scopeLayer?.missingScopeColumn) ? scopeLayer.missingScopeColumn : []
  const total = typeof scopeLayer?.total === 'number' ? scopeLayer.total : 0
  if (missing.length === 0) return summary
  return `${summary}完整性核对：${missing.length}/${total} 个实体未发现行级查看范围列（${missing.slice(0, 5).join('、')}），问数这些实体前需要 Owner 配置 DataScope。`
}

function isEnvelope(value: unknown): boolean {
  if (typeof value !== 'object' || value === null) return false
  const candidate = value as { ok?: unknown; summary?: unknown; facts?: unknown; next?: unknown }
  return candidate.ok === true && typeof candidate.summary === 'string'
    && typeof candidate.facts === 'object' && candidate.facts !== null
    && Array.isArray(candidate.next)
}

const ERROR_REMEDIES: Readonly<Record<string, string>> = {
  'capability-scope-denied': '让 Owner 在「AI 员工」检查授权和技能开关。',
  'ontology-version-conflict': '刷新能力目录后重新发起查询。',
  'row-limit-exceeded': '增加分组或过滤，减少返回行数。',
  'query-timeout': '缩小时间范围或过滤条件后重试。',
  'query-budget-exceeded': '缩小时间范围、减少返回行数或增加过滤条件后重试。',
  'query-plan-denied': '只用固定字段、固定操作符和下标排序；不要提交 SQL 或原始列名。',
  'field-operation-denied': '改用允许该操作的字段，或让 Owner 检查字段查询权限。',
  'ontology-field-denied': '先用 boss_agent_data_capabilities(detail=fields) 获取合法字段；不要猜物理列名。',
  'capability-skill-denied': '让 Owner 在「AI 员工」中启用对应技能，并重新对齐会话。',
  'session-generation-stale': '在「企业系统 → 服务更新状态」完成自动对齐，或重新打开专家会话。',
  'connection-not-found': '在「企业系统」确认连接名称和状态后重试。',
  'connection-unreachable': '检查连接配置、网络和 Allowlist；认证失败时不要重复测试。',
  'confirmation-required': '等 Owner 在审批中心确认后再执行。',
  'owner-confirmation-required': '等 Owner 在审批中心确认后再执行。',
  'scope-property-not-published': '在已发布本体中选择其他范围属性，或先完成属性发布。',
  'scope-values-invalid': '提供合法的业务值清单：非空、无空格和危险字符。',
  'scope-mode-not-supported': '改用指定业务值的查看范围；当前不支持查看全部数据。',
  'ontology-version-stale': '基于最新已发布版本重新配置查看范围。',
  'data-scope-not-configured': '用 boss_agent_butler_data_scope_draft 基于已发布实体准备明确业务值范围，并让 Owner 点确认卡；不要猜测全部数据范围或重复提交无效字段。',
  'mapping-draft-not-publishable': '按错误中列出的实体原因补全物理表、列映射和主键，再重新提交完整草案；不要请 Owner 发布空草案。',
  'connection-not-enabled': '停止本轮；授权卡已说明操作，不要重复发聊天授权询问，也不要重复 discover_schema。',
  'confirmation-expired': '让 Owner 重新打开确认卡，再提交原操作。',
  'version-conflict': '刷新页面读取最新状态，再重新提交。',
  'butler-secret-channel-denied': '把密码或令牌放到 secret 字段，不要放进 config 或对话文本。',
  'integration-flow-disabled': '让 Owner 确认接入服务已启用后再试。',
  'session-ownership-denied': '重新打开当前专家会话后再调用该工具。',
  'butler-session-required': '这个操作只能在 Boss Agent 会话中执行。',
  'native-tool-turn-required': '重新发起本轮请求；不要把工具调用脱离会话上下文执行。',
}

export function wrapToolError(error: unknown): BossAgentToolError {
  if (error instanceof BossAgentToolError) return error
  const raw = error instanceof Error ? error.message : String(error)
  const parsed = parseBossAgentError(raw)
  if (parsed !== undefined) return parsed
  const code = normalizeCode(raw)
  return new BossAgentToolError(code, humanReason(code, raw), {
    next: ERROR_REMEDIES[code] ?? '检查当前配置和权限，修正后重试；如果问题持续，联系 Owner。',
    retry: isRetryable(code),
  })
}

function parseBossAgentError(raw: string): BossAgentToolError | undefined {
  const start = raw.indexOf('{')
  if (start < 0) return undefined
  try {
    const parsed = JSON.parse(raw.slice(start)) as {
      __bossAgentError?: unknown
      error?: { code?: unknown; summary?: unknown; reason?: unknown; next?: unknown; retry?: unknown }
    }
    const detail = parsed.error
    if (parsed.__bossAgentError !== true || typeof detail?.code !== 'string') return undefined
    return new BossAgentToolError(detail.code, String(detail.summary ?? humanReason(detail.code, raw)), {
      reason: typeof detail.reason === 'string' ? detail.reason : undefined,
      next: typeof detail.next === 'string' ? detail.next : undefined,
      retry: detail.retry === true,
    })
  } catch {
    return undefined
  }
}

function normalizeCode(raw: string): string {
  const match = raw.match(/错误码\s+([a-z0-9_.:-]+)/i)
  if (match?.[1]) return match[1]
  if (/capability[-_]skill[-_]denied/i.test(raw)) return 'capability-skill-denied'
  if (/session[-_]generation[-_]stale|generation[-_]mismatch/i.test(raw)) return 'session-generation-stale'
  if (/owner[-_]confirmation[-_]required/i.test(raw)) return 'owner-confirmation-required'
  if (/连接还没启用/u.test(raw)) return 'connection-not-enabled'
  if (/mapping-draft-not-publishable/i.test(raw)) return 'mapping-draft-not-publishable'
  if (/confirmation|confirm[-_]hash/i.test(raw)) return 'confirmation-required'
  if (/secret|password|token|credential|api[-_]?key/i.test(raw)) return 'butler-secret-channel-denied'
  const stable = raw.match(/\b[a-z][a-z0-9]*(?:[-_][a-z0-9]+){1,5}\b/i)?.[0]
  return stable ?? 'tool-execution-failed'
}

function humanReason(code: string, raw: string): string {
  const reasons: Record<string, string> = {
    'capability-scope-denied': '当前专家没有对应连接的有效数据范围授权。',
    'ontology-version-conflict': '查询期间本体版本发生变化。',
    'row-limit-exceeded': '查询结果超过服务端行数上限。',
    'query-timeout': '数据查询执行超时。',
    'query-budget-exceeded': '查询范围、时间跨度或分页超过服务端预算。',
    'query-plan-denied': '结构化查询计划未通过服务端校验。',
    'field-operation-denied': '该字段缺少当前查询操作的能力位。',
    'ontology-field-denied': '实体或字段不在当前专家已发布的能力目录。',
    'capability-skill-denied': '当前专家缺少这项能力所需的技能绑定。',
    'session-generation-stale': '当前会话使用的是旧服务代际。',
    'connection-not-found': '找不到指定的数据连接。',
    'connection-unreachable': '数据连接当前不可达。',
    'confirmation-required': '这个操作需要 Owner 确认。',
    'owner-confirmation-required': '这个操作需要 Owner 本人在审批中心确认。',
    'scope-property-not-published': '选择的属性尚未发布，不能用于查看范围。',
    'scope-values-invalid': '查看范围的业务值不合法。',
    'ontology-version-stale': '配置引用的本体版本已经过期。',
    'data-scope-not-configured': '该实体还没有 Owner 确认的查看范围。',
    'mapping-draft-not-publishable': '语义映射草案缺少可发布实体。',
    'connection-not-enabled': '连接尚未获得 Owner 批准启用。',
    'confirmation-expired': '确认卡已经过期。',
    'version-conflict': '页面状态和提交时不一致。',
    'butler-secret-channel-denied': '凭证放进了错误字段。',
    'integration-flow-disabled': '接入服务没有启用。',
    'session-ownership-denied': '当前会话无权执行该操作。',
    'butler-session-required': '当前会话类型不支持该操作。',
    'native-tool-turn-required': '工具调用没有绑定有效会话轮次。',
    'tool-execution-failed': `工具执行失败：${raw.slice(0, 120)}`,
  }
  return reasons[code] ?? `工具执行失败：${raw.slice(0, 120)}`
}

function isRetryable(code: string): boolean {
  return ['version-conflict', 'integration-flow-disabled', 'native-tool-turn-required', 'query-timeout', 'ontology-version-conflict'].includes(code)
}

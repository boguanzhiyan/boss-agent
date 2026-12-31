/**
 * 连接业务说明生成器。
 *
 * 输入由 OwnerConnectionService 从白名单结构信息中组装：只有连接类型、用户命名、
 * 数据库名/HTTP 主机、专家名称与简介、表和列定义；绝不包含数据行、密码、完整
 * config、SQL 查询文本或 HTTP 响应。模型只能依据这些证据概括用途，证据不足时
 * 必须明确说“无法确认”，不能编造公司业务。
 */

/** 卡片内 AI 数据说明的字数上限：超过后整段文字会淹没卡片，也不再易读。 */
export const CONNECTION_SUMMARY_MAX_CHARS = 100

export interface ConnectionSummaryEvidence {
  readonly connectionId: string
  readonly type: 'http' | 'sqlite' | 'mysql' | 'postgres'
  readonly database?: string
  readonly endpointHost?: string
  readonly employees: readonly {
    readonly name: string
    readonly description: string
  }[]
  readonly tables: readonly {
    readonly name: string
    readonly columns?: readonly {
      readonly name: string
      readonly dataType: string
    }[]
    readonly primaryKey?: readonly string[]
    readonly foreignKeys?: readonly {
      readonly columns: readonly string[]
      readonly referencedTable: string
      readonly referencedColumns: readonly string[]
    }[]
  }[]
  readonly coverageComplete?: boolean
}

export interface ConnectionSummaryGenerator {
  readonly model: string
  generate(evidence: ConnectionSummaryEvidence): Promise<string>
}

export interface HttpConnectionSummaryGeneratorConfig {
  readonly baseUrl: string
  readonly apiKey: string
  readonly model?: string
  readonly timeoutMs?: number
  readonly fetchImpl?: typeof fetch
}

export function createHttpConnectionSummaryGenerator(
  config: HttpConnectionSummaryGeneratorConfig,
): ConnectionSummaryGenerator {
  const model = config.model ?? 'deepseek-chat'
  const doFetch = config.fetchImpl ?? fetch
  const timeoutMs = config.timeoutMs ?? 20_000
  return {
    model,
    async generate(evidence) {
      const response = await doFetch(`${config.baseUrl.replace(/\/$/, '')}/v1/messages`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-api-key': config.apiKey,
          'anthropic-version': '2023-06-01',
        },
        body: JSON.stringify({
          model,
          max_tokens: 240,
          temperature: 0.2,
          messages: [{ role: 'user', content: buildConnectionSummaryPrompt(evidence) }],
        }),
        signal: AbortSignal.timeout(timeoutMs),
        redirect: 'error',
        cache: 'no-store',
      })
      if (!response.ok) throw new Error(`connection-summary-http-${response.status}`)
      const body = await response.json() as {
        content?: readonly { type?: string; text?: unknown }[]
      }
      const text = body.content?.find(block => block.type === 'text')?.text
      if (typeof text !== 'string' || text.trim().length === 0) {
        throw new Error('connection-summary-invalid-response')
      }
      return normalizeSummaryText(text)
    },
  }
}

export function connectionSummaryConfigFromEnv(
  env: NodeJS.ProcessEnv,
): ConnectionSummaryGenerator | undefined {
  const apiKey = env['BOSS_AGENT_OWNER_CONNECTION_SUMMARY_KEY']
    ?? env['BOSS_AGENT_OWNER_ANSWER_REVIEW_KEY']
    ?? env['DEEPSEEK_API_KEY']
  if (!apiKey) return undefined
  const baseUrl = env['BOSS_AGENT_OWNER_CONNECTION_SUMMARY_URL']
    ?? env['BOSS_AGENT_OWNER_ANSWER_REVIEW_URL']
    ?? 'https://api.deepseek.com/anthropic'
  const timeoutMs = Number(env['BOSS_AGENT_OWNER_CONNECTION_SUMMARY_TIMEOUT_MS'] ?? 20_000)
  return createHttpConnectionSummaryGenerator({
    baseUrl,
    apiKey,
    model: env['BOSS_AGENT_OWNER_CONNECTION_SUMMARY_MODEL']
      ?? env['BOSS_AGENT_OWNER_ANSWER_REVIEW_MODEL']
      ?? 'deepseek-chat',
    ...(Number.isFinite(timeoutMs) && timeoutMs > 0 ? { timeoutMs } : {}),
  })
}

export function buildConnectionSummaryPrompt(evidence: ConnectionSummaryEvidence): string {
  const bounded = boundEvidence(evidence)
  return `你是企业数据接入助手。请根据给定的数据库结构和专家信息，用简体中文说明这个数据源可能用于什么业务、主要管理哪些信息，以及适合支持哪些工作。

要求：
1. 只依据证据推断；区分“结构显示”与“可能用于”，不要编造公司名、制度、流程、数字或具体业务规则。
2. 表名、字段名是英文时可以翻译成自然语言，但不要罗列大段物理字段，也不要输出 Markdown。
3. 输出 1 到 2 句、总计不超过 100 个汉字。先回答用途，再补充主要管理的信息和使用边界；不要逐表展开或展开背景。
4. 如果证据不足以判断具体业务，直接说明目前只能确认技术用途、缺少哪些业务上下文，不要硬猜。
5. 不输出连接凭据、SQL、技术错误或安全建议。

[连接证据]
${JSON.stringify(bounded)}`
}

function boundEvidence(evidence: ConnectionSummaryEvidence): ConnectionSummaryEvidence {
  return {
    connectionId: evidence.connectionId.slice(0, 100),
    type: evidence.type,
    ...(evidence.database ? { database: evidence.database.slice(0, 80) } : {}),
    ...(evidence.endpointHost ? { endpointHost: evidence.endpointHost.slice(0, 120) } : {}),
    ...(evidence.coverageComplete === undefined ? {} : { coverageComplete: evidence.coverageComplete }),
    employees: evidence.employees.slice(0, 8).map(employee => ({
      name: employee.name.slice(0, 80),
      description: employee.description.slice(0, 300),
    })),
    tables: evidence.tables.slice(0, 60).map(table => ({
      name: table.name.slice(0, 120),
      ...(table.columns ? {
        columns: table.columns.slice(0, 40).map(column => ({
          name: column.name.slice(0, 120),
          dataType: column.dataType.slice(0, 60),
        })),
      } : {}),
      ...(table.primaryKey && table.primaryKey.length > 0
        ? { primaryKey: table.primaryKey.slice(0, 12).map(name => name.slice(0, 120)) }
        : {}),
      ...(table.foreignKeys && table.foreignKeys.length > 0 ? {
        foreignKeys: table.foreignKeys.slice(0, 6).map(foreignKey => ({
          columns: foreignKey.columns.slice(0, 8).map(name => name.slice(0, 120)),
          referencedTable: foreignKey.referencedTable.slice(0, 120),
          referencedColumns: foreignKey.referencedColumns.slice(0, 8).map(name => name.slice(0, 120)),
        })),
      } : {}),
    })),
  }
}

function normalizeSummaryText(raw: string): string {
  const text = raw
    .replace(/^```(?:text|markdown)?\s*/iu, '')
    .replace(/\s*```$/u, '')
    .replace(/\s+/gu, ' ')
    .trim()
  return clampConnectionSummaryText(text)
}

/**
 * 把说明压到卡片可读的长度：优先在句号等句末标点处收口，避免把一句话拦腰截断；
 * 找不到合适句末时才在接近上限处补省略号。按码点计数，不会切坏 emoji。
 */
export function clampConnectionSummaryText(
  text: string,
  max = CONNECTION_SUMMARY_MAX_CHARS,
): string {
  const normalized = text.replace(/\s+/gu, ' ').trim()
  const chars = Array.from(normalized)
  if (chars.length <= max) return normalized
  const head = chars.slice(0, max).join('')
  const boundary = Math.max(
    ...['。', '！', '？', '；', '.', '!', '?', ';'].map(mark => head.lastIndexOf(mark)),
  )
  if (boundary >= Math.floor(max * 0.6)) return head.slice(0, boundary + 1)
  // 省略号本身也占一个字符，最终仍不超过上限。
  const fallback = chars.slice(0, Math.max(1, max - 1)).join('')
  return `${fallback.replace(/[，,、；;：:\s]+$/u, '')}…`
}

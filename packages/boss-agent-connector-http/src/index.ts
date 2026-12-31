import { realScheduler, type Scheduler } from './scheduler.js'
export {
  ReadOnlyHttpClient,
  resolveReadOnlyTarget,
  type ReadOnlyHttpOptions,
  type ReadOnlyHttpResult,
  type ResolvedReadOnlyTarget,
} from './readonly.js'

export type HttpOutcome =
  | 'success'
  | 'http_error'
  | 'bad_response'
  | 'timeout'
  | 'network_error'
  | 'cancelled'
  | 'deadline_exceeded'
  | 'configuration_error'

export type ConnectorErrorKind =
  | 'timeout'
  | 'upstream-4xx'
  | 'upstream-5xx'
  | 'bad-response'
  | 'network'
  | 'deadline-exceeded'
  | 'cancelled'
  | 'configuration'

export interface AttemptRecord {
  attempt: number
  outcome: HttpOutcome
  httpStatus: number | null
  durationMs: number
}

export interface HttpCallMeta {
  connector: string
  outcome: HttpOutcome
  httpStatus: number | null
  durationMs: number
  attempts: number
  retried: boolean
  attemptsLog: readonly AttemptRecord[]
}

/** postJson 专用选项：写调用必须携带的契约信息。 */
export interface PostJsonOptions {
  /** 外部幂等去重键，必填——写调用无键在 HttpClient 层即拒发（H3-3 §4.2）。 */
  idempotencyKey: string
  tenant?: string
}

export interface HttpClientConfig {
  connector: string
  baseUrl: string
  apiKey?: string
  /** 每次尝试超时，默认 5000ms，硬上限 30000ms。 */
  timeoutMs?: number
  /** 首次之外的重试次数，默认 2（共 3 次请求）。 */
  maxRetries?: number
  /** 整次调用总截止，默认 12000ms。 */
  totalDeadlineMs?: number
  scheduler?: Scheduler
}

export interface HttpResponse<T> {
  status: number
  data: T
  attempts: number
  meta: HttpCallMeta
}

const RETRIABLE_STATUS = new Set([408, 425, 429, 500, 502, 503, 504])

export class ConnectorError extends Error {
  constructor(
    readonly kind: ConnectorErrorKind,
    readonly httpStatus: number | null,
    readonly retriable: boolean,
    message: string,
    readonly meta: HttpCallMeta,
  ) {
    super(message)
    this.name = 'ConnectorError'
  }
}

interface FetchResult {
  ok: boolean
  status: number
  text: string
}

export class HttpClient {
  private readonly timeoutMs: number
  private readonly maxRetries: number
  private readonly totalDeadlineMs: number
  private readonly scheduler: Scheduler

  constructor(private readonly cfg: HttpClientConfig) {
    this.timeoutMs = Math.min(cfg.timeoutMs ?? 5000, 30000)
    this.maxRetries = cfg.maxRetries ?? 2
    this.totalDeadlineMs = cfg.totalDeadlineMs ?? 12000
    this.scheduler = cfg.scheduler ?? realScheduler
    if (!/^https?:\/\//.test(cfg.baseUrl)) {
      throw new ConnectorError('configuration', null, false, 'baseUrl 必须是 http(s) 地址', this.meta('configuration_error', null, 0, []))
    }
  }

  /**
   * 健康探活：单次 GET（不重试、不带业务数据）。
   * 仅报告 up/down 与耗时，不返回业务内容。
   */
  async checkHealth(
    healthPath = '/__health',
    callerSignal?: AbortSignal,
  ): Promise<{ status: 'up' | 'down'; httpStatus: number | null; durationMs: number }> {
    const start = this.scheduler.now()
    const owner = new AbortController()
    const signal = this.scheduler.timeoutSignal(
      Math.min(this.timeoutMs, this.totalDeadlineMs),
      combineSignals(callerSignal, owner.signal),
    )
    const outcome = await this.fetchOnce(healthPath, signal)
    const durationMs = this.scheduler.now() - start
    if (outcome.kind === 'response' && outcome.response.ok) {
      return { status: 'up', httpStatus: outcome.response.status, durationMs }
    }
    return {
      status: 'down',
      httpStatus: outcome.kind === 'response' ? outcome.response.status : null,
      durationMs,
    }
  }

  /**
   * GET JSON。仅幂等读取：5xx/408/429/网络/超时在预算内重试，
   * 其他 4xx 立即失败。guard 校验响应体，畸形 → bad-response。
   */
  async getJson<T>(
    path: string,
    guard: (u: unknown) => T,
    callerSignal?: AbortSignal,
    tenant?: string,
  ): Promise<HttpResponse<T>> {
    const start = this.scheduler.now()
    const deadlineController = new AbortController()
    const deadlineSignal = this.scheduler.timeoutSignal(this.totalDeadlineMs, deadlineController.signal)
    const combined = combineSignals(callerSignal, deadlineSignal)

    const log: AttemptRecord[] = []
    let lastStatus: number | null = null
    let lastOutcome: HttpOutcome = 'network_error'

    // 进入前调用方已取消：直接分类，不误判为网络错误。
    if (callerSignal?.aborted) {
      const meta = this.meta('cancelled', null, 0, log)
      throw new ConnectorError('cancelled', null, false, '调用在开始前已取消', meta)
    }

    /** 按当前 abort 来源分类（调用方取消 vs 总截止）。 */
    const abortOutcome = (): HttpOutcome => (callerSignal?.aborted ? 'cancelled' : 'deadline_exceeded')

    /** backoff 可能因取消/截止 reject，统一捕获并落到分类出口，不裸抛。 */
    const waitBackoff = async (attempt: number): Promise<'interrupted' | 'ready'> => {
      try {
        await this.backoff(attempt, combined)
        return 'ready'
      } catch {
        return 'interrupted'
      }
    }

    try {
      for (let attempt = 1; attempt <= this.maxRetries + 1; attempt++) {
        if (combined.aborted) {
          lastOutcome = abortOutcome()
          break
        }

        const attemptStart = this.scheduler.now()
        const elapsed = attemptStart - start
        const remaining = this.totalDeadlineMs - elapsed
        // 预算不足以再发起一次完整尝试 → 不再请求。
        if (attempt > 1 && remaining < this.timeoutMs) {
          lastOutcome = 'deadline_exceeded'
          break
        }

        const attemptSignal = this.scheduler.timeoutSignal(Math.min(this.timeoutMs, remaining), combined)
        const fetchOutcome = await this.fetchOnce(path, attemptSignal, tenant)
        const duration = this.scheduler.now() - attemptStart

        if (fetchOutcome.kind === 'abort') {
          // 按触发来源分类：调用方取消优先；总截止信号触发即 deadline；否则单次超时。
          if (callerSignal?.aborted) {
            lastOutcome = 'cancelled'
          } else if (deadlineSignal.aborted || this.totalDeadlineMs - (this.scheduler.now() - start) <= 0) {
            lastOutcome = 'deadline_exceeded'
          } else {
            lastOutcome = 'timeout'
          }
          log.push({ attempt, outcome: lastOutcome, httpStatus: null, durationMs: duration })
          if (lastOutcome !== 'timeout' || !this.shouldContinue(attempt, combined, start)) break
          if ((await waitBackoff(attempt)) === 'interrupted') {
            lastOutcome = abortOutcome()
            break
          }
          continue
        }

        if (fetchOutcome.kind === 'network') {
          lastOutcome = 'network_error'
          lastStatus = null
          log.push({ attempt, outcome: 'network_error', httpStatus: null, durationMs: duration })
          if (!this.shouldContinue(attempt, combined, start)) break
          if ((await waitBackoff(attempt)) === 'interrupted') {
            lastOutcome = abortOutcome()
            break
          }
          continue
      }

        const res = fetchOutcome.response
        lastStatus = res.status
        if (res.ok) {
          const parsed = safeJsonParse(res.text)
          if (parsed === invalidJson) {
            lastOutcome = 'bad_response'
            log.push({ attempt, outcome: 'bad_response', httpStatus: res.status, durationMs: duration })
            break
          }
          let validated: T
          try {
            validated = guard(parsed)
          } catch {
            lastOutcome = 'bad_response'
            log.push({ attempt, outcome: 'bad_response', httpStatus: res.status, durationMs: duration })
            break
          }
          // 成功那次也记入 attemptsLog，保证每次尝试都有记录。
          const successLog = [...log, { attempt, outcome: 'success' as const, httpStatus: res.status, durationMs: duration }]
          const meta = this.meta('success', res.status, attempt, successLog, this.scheduler.now() - start)
          return { status: res.status, data: validated, attempts: attempt, meta }
        }

        // 非 2xx
        const retriable = RETRIABLE_STATUS.has(res.status)
        log.push({
          attempt,
          outcome: 'http_error',
          httpStatus: res.status,
          durationMs: duration,
        })
        lastOutcome = 'http_error'
        if (!retriable || !this.shouldContinue(attempt, combined, start)) break
        if ((await waitBackoff(attempt)) === 'interrupted') {
          lastOutcome = abortOutcome()
          break
        }
      }
    } finally {
      deadlineController.abort()
    }

    const meta = this.meta(lastOutcome, lastStatus, log.length, log)
    if (lastOutcome === 'cancelled') {
      throw new ConnectorError('cancelled', lastStatus, false, '调用被取消', meta)
    }
    if (lastOutcome === 'deadline_exceeded') {
      throw new ConnectorError('deadline-exceeded', lastStatus, false, '超过总截止时间', meta)
    }
    if (lastOutcome === 'timeout') {
      throw new ConnectorError('timeout', null, true, '上游请求超时', meta)
    }
    if (lastOutcome === 'network_error') {
      throw new ConnectorError('network', null, true, '网络连接失败', meta)
    }
    if (lastOutcome === 'bad_response') {
      throw new ConnectorError('bad-response', lastStatus, false, '上游响应格式不合法', meta)
    }
    const kind: ConnectorErrorKind = (lastStatus ?? 0) >= 500 ? 'upstream-5xx' : 'upstream-4xx'
    throw new ConnectorError(kind, lastStatus, false, `上游返回 ${String(lastStatus)}`, meta)
  }

  /**
   * POST JSON 写调用。与 getJson 的关键差异（H3-3 §4.2-1）：
   * 1. `idempotencyKey` 必填，出站头 `Idempotency-Key` 原样转发；缺键在
   *    HttpClient 层即拒发（configuration_error），从原语层杜绝无键写请求。
   * 2. 禁用原语层自动重试——重试语义上交引擎（键不变、callId 换新），
   *    避免原语层与引擎双层重试叠加导致键语义失真与超时放大。
   * 3. 单次尝试 + 单次超时 + 总截止照常生效；结果分类与 getJson 同口径。
   */
  async postJson<T>(
    path: string,
    body: unknown,
    guard: (u: unknown) => T,
    options: PostJsonOptions,
    callerSignal?: AbortSignal,
  ): Promise<HttpResponse<T>> {
    if (typeof options?.idempotencyKey !== 'string' || options.idempotencyKey.length === 0) {
      throw new ConnectorError(
        'configuration',
        null,
        false,
        '写调用缺少幂等键：postJson 必须携带 idempotencyKey（服务端去重契约）',
        this.meta('configuration_error', null, 0, []),
      )
    }

    const start = this.scheduler.now()
    const deadlineController = new AbortController()
    const deadlineSignal = this.scheduler.timeoutSignal(this.totalDeadlineMs, deadlineController.signal)
    const combined = combineSignals(callerSignal, deadlineSignal)

    const log: AttemptRecord[] = []
    let lastStatus: number | null = null
    let lastOutcome: HttpOutcome = 'network_error'

    if (callerSignal?.aborted) {
      const meta = this.meta('cancelled', null, 0, log)
      throw new ConnectorError('cancelled', null, false, '调用在开始前已取消', meta)
    }

    const abortOutcome = (): HttpOutcome => (callerSignal?.aborted ? 'cancelled' : 'deadline_exceeded')

    try {
      const attemptStart = this.scheduler.now()
      const remaining = this.totalDeadlineMs - (attemptStart - start)
      const attemptSignal = this.scheduler.timeoutSignal(Math.min(this.timeoutMs, remaining), combined)
      const fetchOutcome = await this.fetchOnce(path, attemptSignal, options.tenant, {
        method: 'POST',
        jsonBody: body,
        idempotencyKey: options.idempotencyKey,
      })
      const duration = this.scheduler.now() - attemptStart

      if (fetchOutcome.kind === 'abort') {
        lastOutcome = callerSignal?.aborted
          ? 'cancelled'
          : deadlineSignal.aborted || this.totalDeadlineMs - (this.scheduler.now() - start) <= 0
            ? 'deadline_exceeded'
            : 'timeout'
        log.push({ attempt: 1, outcome: lastOutcome, httpStatus: null, durationMs: duration })
      } else if (fetchOutcome.kind === 'network') {
        lastOutcome = 'network_error'
        log.push({ attempt: 1, outcome: 'network_error', httpStatus: null, durationMs: duration })
      } else {
        const res = fetchOutcome.response
        lastStatus = res.status
        if (res.ok) {
          const parsed = safeJsonParse(res.text)
          if (parsed === invalidJson) {
            lastOutcome = 'bad_response'
          } else {
            try {
              const validated = guard(parsed)
              const successLog = [...log, { attempt: 1, outcome: 'success' as const, httpStatus: res.status, durationMs: duration }]
              const meta = this.meta('success', res.status, 1, successLog, this.scheduler.now() - start)
              return { status: res.status, data: validated, attempts: 1, meta }
            } catch {
              lastOutcome = 'bad_response'
            }
          }
          log.push({ attempt: 1, outcome: 'bad_response', httpStatus: res.status, durationMs: duration })
        } else {
          lastOutcome = 'http_error'
          log.push({ attempt: 1, outcome: 'http_error', httpStatus: res.status, durationMs: duration })
        }
      }
    } finally {
      deadlineController.abort()
    }

    const meta = this.meta(lastOutcome, lastStatus, log.length, log)
    if (lastOutcome === 'cancelled') {
      throw new ConnectorError('cancelled', lastStatus, false, '调用被取消', meta)
    }
    if (lastOutcome === 'deadline_exceeded') {
      throw new ConnectorError('deadline-exceeded', lastStatus, false, '超过总截止时间', meta)
    }
    if (lastOutcome === 'timeout') {
      throw new ConnectorError('timeout', null, false, '上游请求超时', meta)
    }
    if (lastOutcome === 'network_error') {
      throw new ConnectorError('network', null, false, '网络连接失败', meta)
    }
    if (lastOutcome === 'bad_response') {
      throw new ConnectorError('bad-response', lastStatus, false, '上游响应格式不合法', meta)
    }
    const kind: ConnectorErrorKind = (lastStatus ?? 0) >= 500 ? 'upstream-5xx' : 'upstream-4xx'
    throw new ConnectorError(kind, lastStatus, false, `上游返回 ${String(lastStatus)}`, meta)
  }

  private shouldContinue(attempt: number, signal: AbortSignal, start: number): boolean {
    if (attempt > this.maxRetries) return false
    if (signal.aborted) return false
    return this.totalDeadlineMs - (this.scheduler.now() - start) >= this.timeoutMs
  }

  private async backoff(attempt: number, signal: AbortSignal): Promise<void> {
    const base = 100 * 2 ** (attempt - 1)
    const jitter = Math.floor(base * 0.25 * deterministicJitter(attempt))
    await this.scheduler.sleep(base + jitter, signal)
  }

  private async fetchOnce(
    path: string,
    signal: AbortSignal,
    tenant?: string,
    write?: { method: 'POST'; jsonBody: unknown; idempotencyKey: string },
  ): Promise<{ kind: 'response'; response: FetchResult } | { kind: 'abort' } | { kind: 'network' }> {
    const headers: Record<string, string> = { Accept: 'application/json' }
    if (this.cfg.apiKey !== undefined) headers.Authorization = `Bearer ${this.cfg.apiKey}`
    if (tenant !== undefined) headers['X-BossAgent-Tenant'] = tenant
    // 写调用逐调用转发幂等键（H3-3 §4.2）：仅 write 路径出现该头，只读面不变。
    if (write) {
      headers['Content-Type'] = 'application/json'
      headers['Idempotency-Key'] = write.idempotencyKey
    }
    let res: Response
    try {
      res = await fetch(joinUrl(this.cfg.baseUrl, path), {
        method: write?.method ?? 'GET',
        headers,
        signal,
        ...(write ? { body: JSON.stringify(write.jsonBody) } : {}),
      })
    } catch (error) {
      if (signal.aborted || isAbortError(error)) return { kind: 'abort' }
      return { kind: 'network' }
    }
    let text: string
    try {
      text = await res.text()
    } catch {
      return { kind: 'network' }
    }
    return { kind: 'response', response: { ok: res.ok, status: res.status, text } }
  }

  private meta(
    outcome: HttpOutcome,
    httpStatus: number | null,
    attempts: number,
    attemptsLog: readonly AttemptRecord[],
    durationMs?: number,
  ): HttpCallMeta {
    return {
      connector: this.cfg.connector,
      outcome,
      httpStatus,
      durationMs: durationMs ?? attemptsLog.reduce((sum, a) => sum + a.durationMs, 0),
      attempts,
      retried: attempts > 1,
      attemptsLog,
    }
  }
}

function combineSignals(a?: AbortSignal, b?: AbortSignal): AbortSignal {
  if (a && b) return AbortSignal.any([a, b])
  return a ?? b ?? new AbortController().signal
}

/** baseUrl 与 path 都按原样保留斜杠拼接（new URL 会吞掉 base 末段路径）。 */
function joinUrl(baseUrl: string, path: string): string {
  const left = baseUrl.endsWith('/') ? baseUrl.slice(0, -1) : baseUrl
  const right = path.startsWith('/') ? path : `/${path}`
  return left + right
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError')
}

const invalidJson = Symbol('invalid-json')
function safeJsonParse(text: string): unknown {
  try {
    return JSON.parse(text) as unknown
  } catch {
    return invalidJson
  }
}

function deterministicJitter(seed: number): number {
  // 0..1 稳定伪随机，避免重试风暴同时可在测试中复现。
  const x = Math.sin(seed * 9973) * 10000
  return x - Math.floor(x)
}

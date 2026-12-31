/**
 * 外部结果只读查询端口（连接器层实现）。
 *
 * 恢复器据此判定一次已派发尝试在外部系统的真实业务结果。
 * 实现必须是只读的：不得通过调用创建/写接口来"试探"结果。
 * 不依赖任何具体 ERP；用 idempotencyKey（首选）/ callId / externalRef 查询。
 */
export interface OutcomeLookup {
  /**
   * @returns 外部契约能给出的最强结论；无法可靠判定时返回 unknown。
   */
  lookup(query: {
    externalSystem: string
    idempotencyKey: string | null
    callId: string
    externalRef: string | null
    /** H3-3：外部系统按租户隔离时的查询租户；实现可忽略，缺失不得臆断。 */
    tenant?: string
  }): Promise<LookupResult>
}

export type LookupResult =
  | { kind: 'found-success'; externalRef: string }
  | { kind: 'found-failed-no-side-effect' }
  /**
   * 仅当外部契约明确保证"未找到 = 未执行，且不会有延迟请求随后生效"时才可返回。
   * 不满足该保证（如最终一致、可能有在途写入）必须返回 unknown。
   */
  | { kind: 'not-found-safe' }
  | { kind: 'unknown'; reason: string }

/**
 * "允许进入重试评估"的事实，不等于可以直接重试。
 * 调度器重试前仍须：重新授权 + 检查业务前置 + 确认幂等契约。
 */
export type RetryEligibility =
  | 'retry-eligible' // 外部契约确认无副作用
  | 'not-eligible'

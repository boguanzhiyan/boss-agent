/**
 * D-4：执行前业务前提复核（BusinessPreconditionValidator）端口。
 *
 * D7 四点校验回答"审批这个行为还有效吗"，本端口回答"批准时的业务前提还成立吗"
 * （世界变了，不是参数变了）。只对 kind=write 的步骤生效；判定必须只读、零外部写。
 *
 * 装配形态：Map<toolName, validator> 由 composition 显式登记注入 ExecutionEntry
 * （与 H3-3 写绑定同型：启用=改代码+登记表+独立提交+评审，无环境变量开关）。
 *
 * 人类裁决（2026-10-24，fail-closed 修订）：一旦某写步骤进入可派发路径，必须明确
 * 登记对应业务校验器——**缺少登记、校验器不可用、结果不确定，都必须拒绝派发**
 * （缺省空表只在"当前没有任何获准的写派发能力"时合法）。
 */
export interface BusinessPreconditionValidator {
  /**
   * @param resolvedArguments 调度器刚解析出的物化参数（与 D7 快照同一份）
   * @param tenant 实例归属租户（连接器按租户分区读取）
   * @param now 单一时钟（与健康/告警同一注入源）
   * @returns ok=false 时写步骤不派发，进入 D7 拦截同语义
   *   （blocked_uncertain(await_human_input) + APPROVAL_EXECUTION_DENIED + 实例 blocked）
   */
  validate(input: {
    toolName: string
    resolvedArguments: Record<string, unknown>
    tenant: string
    now: Date
  }): Promise<{ ok: true } | { ok: false; code: string; detail: string }>
}

/**
 * 拦截判定码（进入 APPROVAL_EXECUTION_DENIED 审计 message；确定性措辞，测试锁定）：
 * - business-precondition-unregistered：写工具未登记校验器（缺登记拒派发）；
 * - business-precondition-unavailable：校验器自身异常/不可用（异常不放行）；
 * - business-precondition-uncertain：复核结果不确定（查不到/数据缺失不放行）；
 * - business-precondition-failed：业务前提明确已不成立（如缺口已补齐）。
 */
export const BUSINESS_PRECONDITION_CODES = [
  'business-precondition-unregistered',
  'business-precondition-unavailable',
  'business-precondition-uncertain',
  'business-precondition-failed',
] as const

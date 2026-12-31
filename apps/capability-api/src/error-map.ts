import { AuthenticationError } from '@boss-agent/authn'
import { ConnectorError } from '@boss-agent/connector-http'
import type { AuthorizationDenyCode } from '@boss-agent/contracts'
import { ConnectorContextError } from '@boss-agent/domain-supply-chain'

export interface CapabilityHttpError {
  readonly status: number
  readonly code: string
  readonly headers?: Record<string, string>
}

/** 审计存储写失败：不能出现"执行成功却无记录"，按 fail-closed 处理。 */
export class AuditUnavailableError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'AuditUnavailableError'
  }
}

/** 请求参数畸形（路由层格式校验）。 */
export class InvalidArgumentsError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'InvalidArgumentsError'
  }
}

/** 治理 deny 归一为 HTTP：missing-identity 归 401，其余拒绝归 403。 */
export function denyToHttp(code: AuthorizationDenyCode): CapabilityHttpError {
  if (code === 'missing-identity') {
    return { status: 401, code, headers: { 'WWW-Authenticate': `Bearer error="${code}"` } }
  }
  return { status: 403, code }
}

export function errorToHttp(error: unknown): CapabilityHttpError {
  if (error instanceof AuthenticationError) {
    return {
      status: 401,
      code: error.code,
      headers: { 'WWW-Authenticate': `Bearer error="${error.code}"` },
    }
  }
  if (error instanceof InvalidArgumentsError) return { status: 400, code: 'invalid-arguments' }
  if (error instanceof AuditUnavailableError) return { status: 503, code: 'audit-unavailable' }
  if (error instanceof ConnectorContextError) return { status: 403, code: 'unauthorized-context' }
  if (error instanceof ConnectorError) {
    if (error.kind === 'timeout' || error.kind === 'deadline-exceeded') {
      return { status: 504, code: 'upstream-timeout' }
    }
    return { status: 502, code: 'upstream-unavailable' }
  }
  return { status: 500, code: 'internal-error' }
}

/**
 * 响应构造工具（阶段六 T3 从 `pipeline.ts` 私有提升至此）。
 *
 * 两者都是无副作用的纯函数、与错误映射同属"HTTP 响应形状"关注点，管理面路由
 * （`admin-routes.ts`）与主管线（`pipeline.ts`）都需使用。放在这里避免
 * `admin-routes.ts` 反向依赖 `pipeline.ts` 的内部实现。
 *
 * 提升不改变函数行为与响应契约（键名、大小写、结构均原样）。
 */

/** 请求标识响应头：每个响应都带 `X-Request-Id`，便于客户端与服务端对账。 */
export function idHeaders(requestId: string): Record<string, string> {
  return { 'X-Request-Id': requestId }
}

/** 统一错误响应体：`{ error: { code, message, requestId } }`。 */
export function errorBody(
  code: string,
  message: string,
  requestId: string,
): { error: { code: string; message: string; requestId: string } } {
  return { error: { code, message, requestId } }
}

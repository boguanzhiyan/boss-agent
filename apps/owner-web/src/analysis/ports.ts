import type { OwnerPrincipal } from '@boss-agent/contracts'
import type { StructuredQuery } from '../connections/structured-query.js'

export interface OwnerAnalysisExecuteInput {
  readonly employeeSessionId: string
  readonly connectionId: string
  readonly scope: string
  readonly field: string
  readonly entity?: string
  readonly idempotencyKey: string
  readonly ticket?: string
  readonly turnRequestId?: string
  readonly runtimeCallId?: string
}

export interface OwnerStructuredQueryInput {
  readonly employeeSessionId: string
  readonly connectionId: string
  readonly query: StructuredQuery
  readonly idempotencyKey: string
  readonly turnRequestId?: string
  readonly runtimeCallId?: string
}

export interface OwnerAnalysisExecutor {
  execute(principal: OwnerPrincipal, input: OwnerAnalysisExecuteInput): Promise<unknown>
  executeNative(principal: OwnerPrincipal, input: OwnerAnalysisExecuteInput): Promise<unknown>
  executeQueryNative(principal: OwnerPrincipal, input: OwnerStructuredQueryInput): Promise<unknown>
}

export interface NativeMessageAuthorizationInput {
  readonly loginSessionId: string
  readonly loginTokenHash: string
  readonly employeeSessionId: string
  readonly harnessSessionId: string
  readonly runtimeGeneration: string
  /** The raw frame being authorized: `open`, `item`, `end`, `cancel`, or an SSE frame. */
  readonly frame: unknown
}

export interface OwnerCapabilityAdmin {
  dataGrants(
    principal: OwnerPrincipal,
    employeeId: string,
    connectionIds: readonly string[],
    scopes: readonly string[],
  ): readonly { connectionId: string; scope: string; capabilityActive: boolean; approvalActive: boolean; skillActive: boolean; analysisSkillBound: boolean }[]
  grant(
    principal: OwnerPrincipal,
    input: { employeeId: string; connectionId: string; scope: string },
  ): unknown
  revoke(
    principal: OwnerPrincipal,
    input: { employeeId: string; connectionId: string; scope: string; kind: 'capability' | 'approval' },
  ): unknown
  setSkill(
    principal: OwnerPrincipal,
    input: { employeeId: string; skill: string; active: boolean },
  ): unknown
  assertNativeMessageAuthorization?(
    principal: OwnerPrincipal,
    input: NativeMessageAuthorizationInput,
  ): void
}

import { canonicalHash, type OwnerOperation, type OwnerPrincipal } from '@boss-agent/contracts'
import type { BossAgentStorage } from '@boss-agent/storage'
import { assertSafeJson, parseJson, requiredIdentifier, requiredKey } from './validation.js'

export interface OwnerOperationInput {
  readonly principal: OwnerPrincipal
  readonly action: string
  readonly key: string
  readonly params: unknown
  /** 仅保护 succeeded response 的持久化；不参与幂等身份与参数哈希。 */
  readonly guardSuccess?: (storage: Pick<BossAgentStorage, 'prepare'>) => void
}

export type OwnerOperationResult<TResult> = OwnerOperation<TResult> & {
  readonly replayed: boolean
}

interface OperationRow {
  tenant_id: string
  user_id: string
  action: string
  key: string
  parameter_hash: string
  status: OwnerOperation['status']
  response_json: string | null
  reason: string | null
  created_at: string
  updated_at: string
}

interface Identity {
  tenantId: string
  userId: string
  action: string
  key: string
  parameterHash: string
}

interface InFlight {
  readonly parameterHash: string
  readonly promise: Promise<OwnerOperationResult<unknown>>
}

export class OwnerOperationJournal {
  private readonly inFlight = new Map<string, InFlight>()
  private readonly now: () => Date

  constructor(
    private readonly storage: BossAgentStorage,
    options: { now?: () => Date } = {},
  ) {
    this.now = options.now ?? (() => new Date())
  }

  get<TResult = unknown>(input: OwnerOperationInput): OwnerOperation<TResult> | null {
    const identity = this.identity(input)
    const row = this.select(identity)
    return row ? mapRow<TResult>(row) : null
  }

  async run<TResult>(
    input: OwnerOperationInput,
    sideEffect: () => Promise<TResult> | TResult,
  ): Promise<OwnerOperationResult<TResult>> {
    const identity = this.identity(input)
    const flightKey = this.flightKey(identity)
    const active = this.inFlight.get(flightKey)
    if (active) {
      if (active.parameterHash !== identity.parameterHash) throw new Error('idempotency-parameter-conflict')
      return active.promise as Promise<OwnerOperationResult<TResult>>
    }

    const started = this.begin(identity)
    if (started) return { ...mapRow<TResult>(started), replayed: true }

    const execution = (async (): Promise<OwnerOperationResult<TResult>> => {
      await Promise.resolve()
      try {
        const response = await sideEffect()
        assertSafeJson(response)
        const row = this.transition(identity, 'pending', 'succeeded', response, null, input.guardSuccess)
        return { ...mapRow<TResult>(row), replayed: false }
      } catch (error) {
        const row = this.transition(identity, 'pending', 'unknown', null, 'outcome-requires-reconciliation')
        if (error instanceof Error && error.message === 'owner-current-principal-required') throw error
        return { ...mapRow<TResult>(row), replayed: false }
      } finally {
        this.inFlight.delete(flightKey)
      }
    })()
    this.inFlight.set(flightKey, {
      parameterHash: identity.parameterHash,
      promise: execution as Promise<OwnerOperationResult<unknown>>,
    })
    return execution
  }

  reconcile<TResult>(
    input: OwnerOperationInput,
    outcome: { status: 'succeeded'; response: TResult } | { status: 'failed_no_side_effect' },
  ): OwnerOperation<TResult> {
    const identity = this.identity(input)
    const response = outcome.status === 'succeeded' ? outcome.response : null
    if (response !== null) assertSafeJson(response)
    const row = this.transition(
      identity,
      'unknown',
      outcome.status,
      response,
      outcome.status === 'succeeded' ? null : 'confirmed-no-side-effect',
    )
    return mapRow<TResult>(row)
  }

  recoverPending(): number {
    return this.storage.prepare(
      `UPDATE boss_agent_owner_operations
       SET status='unknown', reason='interrupted-on-restart', updated_at=?
       WHERE status='pending'`,
    ).run(this.now().toISOString()).changes
  }

  private identity(input: OwnerOperationInput): Identity {
    return {
      tenantId: requiredIdentifier(input.principal.tenantId, 'tenant-invalid'),
      userId: requiredIdentifier(input.principal.userId, 'user-invalid'),
      action: requiredIdentifier(input.action, 'operation-action-invalid'),
      key: requiredKey(input.key),
      parameterHash: canonicalHash(input.params ?? null),
    }
  }

  private flightKey(identity: Identity): string {
    return JSON.stringify([identity.tenantId, identity.userId, identity.action, identity.key])
  }

  private begin(identity: Identity): OperationRow | null {
    return this.storage.transaction((tx) => {
      const existing = this.select(identity, tx)
      if (existing) {
        if (existing.parameter_hash !== identity.parameterHash) {
          throw new Error('idempotency-parameter-conflict')
        }
        return existing
      }
      const timestamp = this.now().toISOString()
      tx.prepare(
        `INSERT INTO boss_agent_owner_operations
          (tenant_id,user_id,action,key,parameter_hash,status,response_json,reason,created_at,updated_at)
         VALUES (?,?,?,?,?,'pending',NULL,NULL,?,?)`,
      ).run(
        identity.tenantId,
        identity.userId,
        identity.action,
        identity.key,
        identity.parameterHash,
        timestamp,
        timestamp,
      )
      return null
    })
  }

  private transition(
    identity: Identity,
    from: OwnerOperation['status'],
    to: OwnerOperation['status'],
    response: unknown,
    reason: string | null,
    guardSuccess?: (storage: Pick<BossAgentStorage, 'prepare'>) => void,
  ): OperationRow {
    return this.storage.transaction((tx) => {
      if (to === 'succeeded') guardSuccess?.(tx)
      const changed = tx.prepare(
        `UPDATE boss_agent_owner_operations
         SET status=?, response_json=?, reason=?, updated_at=?
         WHERE tenant_id=? AND user_id=? AND action=? AND key=?
           AND parameter_hash=? AND status=?`,
      ).run(
        to,
        response === null ? null : JSON.stringify(response),
        reason,
        this.now().toISOString(),
        identity.tenantId,
        identity.userId,
        identity.action,
        identity.key,
        identity.parameterHash,
        from,
      )
      if (changed.changes !== 1) throw new Error('operation-state-conflict')
      const row = this.select(identity, tx)
      if (!row) throw new Error('operation-not-found')
      return row
    })
  }

  private select(identity: Identity, storage: Pick<BossAgentStorage, 'prepare'> = this.storage): OperationRow | undefined {
    return storage.prepare<OperationRow>(
      `SELECT * FROM boss_agent_owner_operations
       WHERE tenant_id=? AND user_id=? AND action=? AND key=?`,
    ).get(identity.tenantId, identity.userId, identity.action, identity.key)
  }
}

function mapRow<TResult>(row: OperationRow): OwnerOperation<TResult> {
  return {
    tenantId: row.tenant_id,
    userId: row.user_id,
    action: row.action,
    key: row.key,
    parameterHash: row.parameter_hash,
    status: row.status,
    response: row.response_json === null ? null : parseJson<TResult>(row.response_json),
    reason: row.reason,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

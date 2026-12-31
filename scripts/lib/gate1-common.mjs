import { createHash, randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { BossAgentStorage } from '@boss-agent/storage'
import { HARNESS_COMMIT, HARNESS_TAG } from './gate0-spike-lib.mjs'

function stable(value) {
  if (Array.isArray(value)) return value.map(stable)
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, stable(value[key])]))
  }
  return value
}

export function gate1ParameterHash(value) {
  return createHash('sha256').update(JSON.stringify(stable(value))).digest('hex')
}

export const GATE1_MANAGEMENT_CHECKS = Object.freeze([
  'auth', 'connectionRegistry', 'employeeRegistry', 'taskStore', 'approvalStore', 'auditStore', 'storage',
])

export const GATE1_SHARED_AI_CHECKS = Object.freeze([
  ...GATE1_MANAGEMENT_CHECKS,
  'capabilityApi', 'profile', 'plugins', 'runtimeProcess', 'runtimeGeneration', 'harnessSmoke',
  'credentialBridge', 'hostOriginCsrf', 'redaction',
])

export function evaluateGate1Readiness(checks) {
  const missingManagement = GATE1_MANAGEMENT_CHECKS.filter(name => checks[name] !== true)
  const missingAi = GATE1_SHARED_AI_CHECKS.filter(name => checks[name] !== true)
  return {
    managementReady: missingManagement.length === 0,
    aiReady: missingAi.length === 0,
    missingManagement,
    missingAi,
  }
}

export function assertGate1AiReady(checks) {
  const readiness = evaluateGate1Readiness(checks)
  if (!readiness.aiReady) throw new Error(`readiness-ai-blocked:${readiness.missingAi.join(',')}`)
  return readiness
}

export class Gate1OwnerBootstrap {
  constructor(domain) {
    this.domain = domain
  }

  initialize(tenantId, userId) {
    const result = this.domain.initializeOwner(tenantId, userId)
    this.domain.audit({ tenantId, userId }, 'owner-initialized', 'allowed')
    return result
  }

  login(tenantId, userId, password) {
    try {
      const result = this.domain.login(tenantId, userId, password)
      this.domain.audit({ tenantId, userId }, 'owner-login', 'allowed')
      return result
    } catch (error) {
      this.domain.audit({ tenantId, userId }, 'owner-login', 'denied', error instanceof Error ? error.message : String(error))
      throw error
    }
  }

  changePassword(tenantId, userId, currentPassword, nextPassword) {
    const result = this.domain.changePassword(tenantId, userId, currentPassword, nextPassword)
    this.domain.audit({ tenantId, userId }, 'owner-password-changed', 'allowed')
    return result
  }

  enterButler(principal) {
    this.domain.assertOwner(principal)
    this.domain.audit(principal, 'owner-butler-entered', 'allowed')
    return { surface: 'ai-butler', mode: 'draft-only', principal }
  }
}

export class Gate1OwnerGuard {
  constructor(domain) {
    this.domain = domain
  }

  assert(principal, action) {
    try {
      this.domain.assertOwner(principal)
      this.domain.audit(principal, action, 'allowed')
    } catch (error) {
      this.domain.audit(principal, action, 'denied', error instanceof Error ? error.message : String(error))
      throw error
    }
  }

  createEmployee(principal, input) {
    this.assert(principal, 'employee-create')
    return this.domain.createEmployee(principal, input)
  }

  writeSharedProfile(principal) {
    this.assert(principal, 'shared-profile-write')
    this.domain.audit(principal, 'shared-profile-write', 'denied', 'shared-profile-write-denied')
    throw new Error('shared-profile-write-denied')
  }
}

function assertHumanOwnerActor(domain, principal, actor, action) {
  try {
    if (actor?.kind !== 'human-owner' || actor?.channel !== 'owner-ui' || !actor?.sessionId) {
      throw new Error('human-owner-confirmation-required')
    }
    domain.assertOwner(principal)
    domain.audit(principal, action, 'allowed')
  } catch (error) {
    domain.audit(principal, action, 'denied', error instanceof Error ? error.message : String(error))
    throw error
  }
}

export class Gate1ModelConfirmationBoundary {
  constructor(domain) {
    this.domain = domain
  }

  submitDraft(principal, text) {
    const draft = this.domain.saveMessage(principal, text)
    this.domain.audit(principal, 'assistant-draft', 'allowed')
    return { ...draft, status: 'draft' }
  }

  requestConfirmation(principal, actor, input) {
    assertHumanOwnerActor(this.domain, principal, actor, 'confirmation-request')
    return this.domain.requestConfirmation(principal, input)
  }

  approveConfirmation(principal, actor, confirmationId, nonce) {
    assertHumanOwnerActor(this.domain, principal, actor, 'confirmation-approve')
    return this.domain.approveConfirmation(principal, confirmationId, nonce)
  }

  enableConnection(principal, actor, input) {
    assertHumanOwnerActor(this.domain, principal, actor, 'confirmation-execute')
    return this.domain.enableConnection(principal, input)
  }
}

export class Gate1AsyncDispatcher {
  constructor(domain, options = {}) {
    if ((options.authorizationCacheTtlMs ?? 0) !== 0) throw new Error('authorization-cache-must-be-zero')
    this.domain = domain
    this.validityReader = options.validityReader ?? ((principal) => domain.policyVersion(principal.tenantId, principal.userId))
  }

  async dispatch(input, executor = () => this.domain.executeAnalysis(input)) {
    let version
    try {
      version = await this.validityReader(input.principal)
      if (!Number.isInteger(version) || version < 0) throw new Error('authorization-version-invalid')
    } catch (error) {
      this.domain.audit(input.principal, 'async-validity-check', 'denied', error instanceof Error ? error.message : String(error))
      throw new Error('authorization-status-unavailable')
    }
    const authorized = this.domain.authorizeToolCall(input)
    return executor(authorized)
  }
}

export class Gate1OperationJournal {
  constructor(storage, options = {}) {
    this.storage = storage
    this.ownsStorage = options.ownsStorage === true
    this.now = options.now ?? (() => new Date())
    this.inFlight = new Map()
    this.storage.exec(`
      CREATE TABLE IF NOT EXISTS gate1_common_operations (
        tenant_id TEXT NOT NULL,user_id TEXT NOT NULL,action TEXT NOT NULL,key TEXT NOT NULL,
        parameter_hash TEXT NOT NULL,status TEXT NOT NULL,response_json TEXT,reason TEXT,
        created_at TEXT NOT NULL,updated_at TEXT NOT NULL,
        PRIMARY KEY(tenant_id,user_id,action,key)
      )
    `)
  }

  static open(path, options = {}) {
    return new Gate1OperationJournal(BossAgentStorage.open(path), { ...options, ownsStorage: true })
  }

  identity(input) {
    return {
      tenantId: input.principal.tenantId,
      userId: input.principal.userId,
      action: input.action,
      key: input.key,
      fingerprint: gate1ParameterHash(input.params),
    }
  }

  get(input) {
    const id = this.identity(input)
    return this.storage.prepare(`
      SELECT * FROM gate1_common_operations
      WHERE tenant_id=? AND user_id=? AND action=? AND key=?
    `).get(id.tenantId, id.userId, id.action, id.key)
  }

  begin(input) {
    const id = this.identity(input)
    return this.storage.transaction(tx => {
      const existing = this.get(input)
      if (existing) {
        if (existing.parameter_hash !== id.fingerprint) throw new Error('idempotency-parameter-conflict')
        if (existing.status === 'succeeded') {
          return { kind: 'replay', response: JSON.parse(existing.response_json) }
        }
        return { kind: existing.status, response: existing.response_json ? JSON.parse(existing.response_json) : null }
      }
      const now = this.now().toISOString()
      tx.prepare(`
        INSERT INTO gate1_common_operations (
          tenant_id,user_id,action,key,parameter_hash,status,created_at,updated_at
        ) VALUES (?,?,?,?,?,'pending',?,?)
      `).run(id.tenantId, id.userId, id.action, id.key, id.fingerprint, now, now)
      return { kind: 'execute' }
    })
  }

  transition(input, from, to, response, reason = null) {
    const id = this.identity(input)
    const result = this.storage.prepare(`
      UPDATE gate1_common_operations SET status=?,response_json=?,reason=?,updated_at=?
      WHERE tenant_id=? AND user_id=? AND action=? AND key=? AND parameter_hash=? AND status=?
    `).run(to, response === undefined ? null : JSON.stringify(response), reason, this.now().toISOString(),
      id.tenantId, id.userId, id.action, id.key, id.fingerprint, from)
    if (result.changes !== 1) throw new Error('operation-state-conflict')
  }

  reconcile(input, outcome) {
    if (!['succeeded', 'failed-no-side-effect'].includes(outcome.status)) throw new Error('reconciliation-outcome-invalid')
    this.transition(input, 'unknown', outcome.status === 'succeeded' ? 'succeeded' : 'failed-no-side-effect',
      outcome.response ?? { code: 'confirmed-no-side-effect' }, outcome.evidence ?? 'manual-reconciliation')
    return this.get(input)
  }

  async run(input, sideEffect) {
    const id = this.identity(input)
    const flightKey = JSON.stringify([id.tenantId, id.userId, id.action, id.key])
    const started = this.begin(input)
    if (started.kind === 'replay') return { status: 'succeeded', response: started.response, replayed: true }
    if (started.kind === 'pending') {
      const pending = this.inFlight.get(flightKey)
      if (pending) return pending
      return { status: 'pending', replayed: false }
    }
    if (started.kind !== 'execute') {
      return { status: started.kind, response: started.response, replayed: true }
    }
    const execution = (async () => {
      await Promise.resolve()
      try {
        const response = await sideEffect()
        this.transition(input, 'pending', 'succeeded', response)
        return { status: 'succeeded', response, replayed: false }
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error)
        this.transition(input, 'pending', 'unknown', undefined, reason)
        return { status: 'unknown', replayed: false }
      } finally {
        this.inFlight.delete(flightKey)
      }
    })()
    this.inFlight.set(flightKey, execution)
    return execution
  }

  close() {
    if (this.ownsStorage) this.storage.close()
  }
}

const secretPatterns = [
  ['launch-token', /[?&]token=(?!<redacted>)[^\s&)"']+/iu],
  ['harness-cookie', /\bdsh-auth-[A-Za-z0-9_-]+=(?!<redacted>)[^;\s]+/u],
  ['authorization', /\bBearer\s+(?!<redacted>)[A-Za-z0-9._~+\/-]+/iu],
  ['jwt', /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/u],
  ['secret-field', /\b(?:password|passwd|secret|api[_-]?key)\s*[:=]\s*(?!<redacted>|\[REDACTED_SECRET\])[^\s,;]+/giu],
  ['private-key', /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/u],
]

export function scanSecretLeaks(sources, canaries = {}) {
  const leaks = []
  for (const [source, value] of Object.entries(sources)) {
    const bytes = Buffer.isBuffer(value) || value instanceof Uint8Array ? Buffer.from(value) : Buffer.from(String(value), 'utf8')
    const text = bytes.toString('utf8')
    for (const [name, canary] of Object.entries(canaries)) {
      if (typeof canary === 'string' && canary.length > 0 && bytes.includes(Buffer.from(canary, 'utf8'))) {
        leaks.push({ source, kind: `canary:${name}` })
      }
    }
    for (const [kind, pattern] of secretPatterns) {
      pattern.lastIndex = 0
      if (pattern.test(text)) leaks.push({ source, kind })
    }
  }
  return [...new Map(leaks.map(leak => [`${leak.source}\0${leak.kind}`, leak])).values()]
}

export async function scanSecretFiles(files, canaries = {}) {
  const sources = {}
  for (const [name, path] of Object.entries(files)) sources[name] = await readFile(path)
  return scanSecretLeaks(sources, canaries)
}

export function assertNoSecretLeaks(sources, canaries = {}) {
  const leaks = scanSecretLeaks(sources, canaries)
  if (leaks.length) {
    throw new Error(`secret-leak-detected:${leaks.map(leak => `${leak.source}:${leak.kind}`).join(',')}`)
  }
  return { clean: true, scannedSources: Object.keys(sources).length }
}

const releaseContracts = Object.freeze([
  'webUi', 'profile', 'pluginBundle', 'ticket', 'credential', 'session', 'toolIdempotency', 'auditReplay',
])

async function releaseHashes(files) {
  for (const name of releaseContracts) {
    if (!files[name]) throw new Error(`release-contract-missing:${name}`)
  }
  const hashes = {}
  for (const name of releaseContracts) {
    hashes[name] = createHash('sha256').update(await readFile(files[name])).digest('hex')
  }
  return hashes
}

export class Gate1ReleaseLedger {
  constructor(storage) {
    this.storage = storage
    this.storage.exec(`
      CREATE TABLE IF NOT EXISTS gate1_common_releases (
        release_id TEXT PRIMARY KEY,harness_tag TEXT NOT NULL,harness_commit TEXT NOT NULL,
        home TEXT NOT NULL UNIQUE,contract_hash TEXT NOT NULL,contracts_json TEXT NOT NULL,
        runtime_generation TEXT NOT NULL UNIQUE,state TEXT NOT NULL,previous_release_id TEXT,
        created_at TEXT NOT NULL
      )
    `)
  }

  get(releaseId) {
    return this.storage.prepare('SELECT * FROM gate1_common_releases WHERE release_id=?').get(releaseId)
  }

  async register(input) {
    const home = resolve(input.home)
    if (this.storage.prepare('SELECT 1 AS present FROM gate1_common_releases WHERE home=?').get(home)) {
      throw new Error('release-home-reuse-denied')
    }
    const contracts = await releaseHashes(input.files)
    const contractHash = gate1ParameterHash(contracts)
    const previous = input.previousReleaseId ? this.get(input.previousReleaseId) : null
    if (input.previousReleaseId && !previous) throw new Error('release-previous-not-found')
    if (previous && previous.contract_hash !== contractHash && input.migrationApproved !== true) {
      throw new Error('release-migration-approval-required')
    }
    const release = {
      releaseId: input.releaseId,
      harnessTag: HARNESS_TAG,
      harnessCommit: HARNESS_COMMIT,
      home,
      contractHash,
      runtimeGeneration: randomUUID(),
      state: 'candidate',
    }
    this.storage.prepare(`
      INSERT INTO gate1_common_releases (
        release_id,harness_tag,harness_commit,home,contract_hash,contracts_json,
        runtime_generation,state,previous_release_id,created_at
      ) VALUES (?,?,?,?,?,?,?,'candidate',?,?)
    `).run(release.releaseId, HARNESS_TAG, HARNESS_COMMIT, home, contractHash, JSON.stringify(contracts),
      release.runtimeGeneration, input.previousReleaseId ?? null, new Date().toISOString())
    return release
  }

  activate(releaseId) {
    const release = this.get(releaseId)
    if (!release) throw new Error('release-not-found')
    if (release.state === 'active') return release
    if (release.state !== 'candidate') throw new Error('release-old-generation-activation-denied')
    this.storage.transaction(tx => {
      tx.prepare("UPDATE gate1_common_releases SET state='superseded' WHERE state='active'").run()
      tx.prepare("UPDATE gate1_common_releases SET state='active' WHERE release_id=? AND state='candidate'").run(releaseId)
    })
    return this.get(releaseId)
  }

  async rollback(releaseId, files) {
    const release = this.get(releaseId)
    if (!release || release.state !== 'superseded') throw new Error('release-rollback-source-invalid')
    const current = await releaseHashes(files)
    if (gate1ParameterHash(current) !== release.contract_hash) throw new Error('release-rollback-contract-mismatch')
    const runtimeGeneration = randomUUID()
    this.storage.transaction(tx => {
      tx.prepare("UPDATE gate1_common_releases SET state='rolled-back' WHERE state='active'").run()
      tx.prepare(`
        UPDATE gate1_common_releases SET state='active',runtime_generation=?
        WHERE release_id=? AND state='superseded'
      `).run(runtimeGeneration, releaseId)
    })
    return this.get(releaseId)
  }

  assertSessionGeneration(releaseId, generation) {
    const release = this.get(releaseId)
    if (!release || release.state !== 'active' || release.runtime_generation !== generation) {
      throw new Error('runtime-generation-mismatch')
    }
    return true
  }
}

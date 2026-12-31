import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { HARNESS_COMMIT } from './gate0-spike-lib.mjs'

function hash(value) {
  return createHash('sha256').update(value).digest('hex')
}

function principalKeys(principal) {
  return {
    tenantId: principal.tenantId ?? principal.tenant_id,
    userId: principal.userId ?? principal.user_id,
  }
}

function publicMapping(row, runtimeGeneration) {
  if (!row) return row
  return {
    sessionId: row.harness_session_id,
    employeeSessionId: row.employee_session_id,
    employeeDefinitionId: row.employee_definition_id,
    employeeDefinitionVersion: row.employee_definition_version,
    presetId: row.preset_id,
    runtimeGeneration: row.runtime_generation,
    profileVersion: row.profile_version,
    harnessCommit: row.harness_commit,
    previousSessionId: row.previous_harness_session_id || undefined,
    state: row.state === 'recovery_required'
      ? 'recovery_required'
      : row.runtime_generation === runtimeGeneration ? row.state : 'generation_fenced',
  }
}

export class Gate1SessionAdapter {
  constructor(storage, runtime, options = {}) {
    this.storage = storage
    this.runtime = runtime
    this.requirePublishedEmployee = options.requirePublishedEmployee ?? false
    this.stablePresetId = options.stablePresetId
    this.now = options.now ?? (() => new Date())
    this.ticketTtlMs = options.ticketTtlMs ?? 60_000
    this.storage.exec(`
      CREATE TABLE IF NOT EXISTS gate1_session_employee_projections (
        tenant_id TEXT NOT NULL,employee_definition_id TEXT NOT NULL,
        employee_definition_version INTEGER NOT NULL,preset_id TEXT NOT NULL,
        snapshot_json TEXT NOT NULL,projected_at TEXT NOT NULL,
        PRIMARY KEY(tenant_id,employee_definition_id,employee_definition_version)
      );
      CREATE TABLE IF NOT EXISTS gate1_session_employee_defaults (
        tenant_id TEXT NOT NULL,user_id TEXT NOT NULL,
        employee_definition_id TEXT NOT NULL,employee_definition_version INTEGER NOT NULL,
        updated_at TEXT NOT NULL,PRIMARY KEY(tenant_id,user_id)
      );
      CREATE TABLE IF NOT EXISTS gate1_session_capability_tickets (
        token_hash TEXT PRIMARY KEY,tenant_id TEXT NOT NULL,user_id TEXT NOT NULL,
        employee_session_id TEXT NOT NULL,turn_request_id TEXT NOT NULL,
        runtime_call_id TEXT NOT NULL,runtime_generation TEXT NOT NULL,
        expires_at TEXT NOT NULL,used_at TEXT
      );
    `)
    const columns = this.storage.prepare('PRAGMA table_info(gate1_employee_sessions)').all()
      .map(column => column.name)
    const additions = {
      preset_id: "TEXT NOT NULL DEFAULT ''",
      profile_version: "TEXT NOT NULL DEFAULT ''",
      harness_commit: "TEXT NOT NULL DEFAULT ''",
      previous_harness_session_id: "TEXT NOT NULL DEFAULT ''",
      state: "TEXT NOT NULL DEFAULT 'active'",
      updated_at: "TEXT NOT NULL DEFAULT ''",
    }
    for (const [name, definition] of Object.entries(additions)) {
      if (!columns.includes(name)) this.storage.exec(`ALTER TABLE gate1_employee_sessions ADD COLUMN ${name} ${definition}`)
    }
  }

  async stablePreset() {
    const result = await this.runtime.rpc('agentPresets/list', {})
    if (result.httpStatus !== 200 || result.errorCode || !Array.isArray(result.value?.presets)) {
      throw new Error('harness-preset-list-failed')
    }
    const candidates = result.value.presets.filter(preset => !preset.broken)
    const preset = this.stablePresetId
      ? candidates.find(candidate => candidate.id === this.stablePresetId)
      : candidates.find(candidate => candidate.isDefault) ?? candidates[0]
    if (!preset) throw new Error('stable-harness-preset-unavailable')
    this.stablePresetId = preset.id
    return preset.id
  }

  async projectDefaultEmployee(principal, input) {
    const { tenantId, userId } = principalKeys(principal)
    const employee = this.storage.prepare(`
      SELECT * FROM gate1_employees
      WHERE tenant_id=? AND employee_id=? AND version=? AND status='published'
    `).get(tenantId, input.employeeDefinitionId, input.employeeDefinitionVersion)
    if (!employee) throw new Error('published-employee-definition-required')
    const presetId = await this.stablePreset()
    const snapshot = {
      name: employee.name,
      persona: employee.persona,
      skills: JSON.parse(employee.skills_json),
      bindings: JSON.parse(employee.bindings_json),
      tools: JSON.parse(employee.tools_json),
      scopes: JSON.parse(employee.scopes_json),
    }
    const timestamp = this.now().toISOString()
    this.storage.transaction(tx => {
      tx.prepare(`
        INSERT INTO gate1_session_employee_projections (
          tenant_id,employee_definition_id,employee_definition_version,preset_id,snapshot_json,projected_at
        ) VALUES (?,?,?,?,?,?)
        ON CONFLICT(tenant_id,employee_definition_id,employee_definition_version)
        DO UPDATE SET preset_id=excluded.preset_id,snapshot_json=excluded.snapshot_json,projected_at=excluded.projected_at
      `).run(tenantId, input.employeeDefinitionId, input.employeeDefinitionVersion,
        presetId, JSON.stringify(snapshot), timestamp)
      tx.prepare(`
        INSERT INTO gate1_session_employee_defaults (
          tenant_id,user_id,employee_definition_id,employee_definition_version,updated_at
        ) VALUES (?,?,?,?,?)
        ON CONFLICT(tenant_id,user_id) DO UPDATE SET
          employee_definition_id=excluded.employee_definition_id,
          employee_definition_version=excluded.employee_definition_version,
          updated_at=excluded.updated_at
      `).run(tenantId, userId, input.employeeDefinitionId, input.employeeDefinitionVersion, timestamp)
    })
    return { ...input, presetId, snapshot }
  }

  projection(principal, input = {}) {
    const { tenantId, userId } = principalKeys(principal)
    let employeeDefinitionId = input.employeeDefinitionId
    let employeeDefinitionVersion = input.employeeDefinitionVersion
    if (!employeeDefinitionId) {
      const row = this.storage.prepare(`
        SELECT employee_definition_id,employee_definition_version FROM gate1_session_employee_defaults
        WHERE tenant_id=? AND user_id=?
      `).get(tenantId, userId)
      employeeDefinitionId = row?.employee_definition_id
      employeeDefinitionVersion = row?.employee_definition_version
    }
    if (!employeeDefinitionId || !Number.isInteger(Number(employeeDefinitionVersion))) {
      throw new Error('default-employee-projection-required')
    }
    const projected = this.storage.prepare(`
      SELECT * FROM gate1_session_employee_projections
      WHERE tenant_id=? AND employee_definition_id=? AND employee_definition_version=?
    `).get(tenantId, employeeDefinitionId, Number(employeeDefinitionVersion))
    if (projected) return projected
    if (this.requirePublishedEmployee) throw new Error('published-employee-projection-required')
    return undefined
  }

  async createNativeSession(presetId) {
    const harnessSessionId = randomUUID()
    const created = await this.runtime.rpc('session/create', {
      request: { sessionId: harnessSessionId, cwd: this.runtime.home, agentPreset: presetId },
    })
    if (created.httpStatus !== 200 || created.errorCode || !created.value?.sessionId) {
      throw new Error(created.errorCode ?? 'harness-session-create-failed')
    }
    const selected = await this.runtime.rpc('agentPresets/select', { agentId: harnessSessionId, agentPreset: presetId })
    if (selected.httpStatus !== 200 || selected.errorCode) throw new Error(selected.errorCode ?? 'harness-stable-preset-select-failed')
    if (selected.value !== presetId) throw new Error('harness-stable-preset-select-result-mismatch')
    return { created, harnessSessionId, presetId: selected.value }
  }

  async createSession(principal, input = {}) {
    const { tenantId, userId } = principalKeys(principal)
    const projected = this.projection(principal, input)
    const employeeDefinitionId = projected?.employee_definition_id ?? input.employeeDefinitionId
    const employeeDefinitionVersion = Number(projected?.employee_definition_version ?? input.employeeDefinitionVersion)
    if (!employeeDefinitionId || !Number.isInteger(employeeDefinitionVersion) || employeeDefinitionVersion < 1) {
      throw new Error('employee-definition-required')
    }
    const presetId = projected?.preset_id ?? await this.stablePreset()
    const native = await this.createNativeSession(presetId)
    const { created, harnessSessionId } = native
    const employeeSessionId = randomUUID()
    const timestamp = this.now().toISOString()
    this.storage.prepare(`
      INSERT INTO gate1_employee_sessions (
        harness_session_id,employee_session_id,tenant_id,user_id,
        employee_definition_id,employee_definition_version,runtime_generation,created_at,
        preset_id,profile_version,harness_commit,state,updated_at
      ) VALUES (?,?,?,?,?,?,?,?,?,?,?,'active',?)
    `).run(harnessSessionId, employeeSessionId, tenantId, userId,
      employeeDefinitionId, employeeDefinitionVersion, this.runtime.generation, timestamp,
      presetId, this.runtime.profileVersion, HARNESS_COMMIT, timestamp)
    return {
      ...created.value,
      sessionId: harnessSessionId,
      employeeSessionId,
      employeeDefinitionId,
      employeeDefinitionVersion,
      presetId: native.presetId,
      runtimeGeneration: this.runtime.generation,
    }
  }

  listSessions(principal) {
    const { tenantId, userId } = principalKeys(principal)
    return this.storage.prepare(`
      SELECT * FROM gate1_employee_sessions WHERE tenant_id=? AND user_id=? ORDER BY created_at,employee_session_id
    `).all(tenantId, userId).map(row => publicMapping(row, this.runtime.generation))
  }

  ownedSession(principal, sessionId) {
    const { tenantId, userId } = principalKeys(principal)
    if (!sessionId) return undefined
    return this.storage.prepare(`
      SELECT * FROM gate1_employee_sessions
      WHERE (harness_session_id=? OR employee_session_id=?) AND tenant_id=? AND user_id=?
    `).get(sessionId, sessionId, tenantId, userId)
  }

  assertCurrentSession(principal, sessionId) {
    const owned = this.ownedSession(principal, sessionId)
    if (!owned) throw new Error('session-ownership-denied')
    if (owned.runtime_generation !== this.runtime.generation) throw new Error('runtime-generation-fenced')
    return owned
  }

  async resumeSession(principal, sessionId) {
    const owned = this.assertCurrentSession(principal, sessionId)
    const result = await this.runtime.rpc('session/create', {
      request: { sessionId: owned.harness_session_id, cwd: this.runtime.home, agentPreset: owned.preset_id },
    })
    if (result.httpStatus !== 200 || result.errorCode) throw new Error(result.errorCode ?? 'harness-session-resume-failed')
    return { ...result, mapping: publicMapping(owned, this.runtime.generation) }
  }

  async reconcileSession(principal, employeeSessionId) {
    const { tenantId, userId } = principalKeys(principal)
    const owned = this.ownedSession(principal, employeeSessionId)
    if (!owned) throw new Error('session-ownership-denied')
    const listed = await this.runtime.rpc('session/list', {})
    const persisted = listed.httpStatus === 200 && !listed.errorCode
      && listed.value?.items?.some(item => item.sessionId === owned.harness_session_id)
    if (!persisted) {
      this.storage.prepare("UPDATE gate1_employee_sessions SET state='recovery_required',updated_at=? WHERE employee_session_id=?")
        .run(this.now().toISOString(), owned.employee_session_id)
      throw new Error('harness-session-recovery-required')
    }
    const result = await this.runtime.rpc('session/create', {
      request: { sessionId: owned.harness_session_id, cwd: this.runtime.home, agentPreset: owned.preset_id },
    })
    if (result.httpStatus !== 200 || result.errorCode) {
      this.storage.prepare("UPDATE gate1_employee_sessions SET state='recovery_required',updated_at=? WHERE employee_session_id=?")
        .run(this.now().toISOString(), owned.employee_session_id)
      throw new Error('harness-session-recovery-required')
    }
    this.storage.prepare(`
      UPDATE gate1_employee_sessions
      SET runtime_generation=?,state='reconciled',updated_at=?
      WHERE employee_session_id=? AND tenant_id=? AND user_id=?
    `).run(this.runtime.generation, this.now().toISOString(), owned.employee_session_id, tenantId, userId)
    return {
      native: result.value,
      mapping: publicMapping(this.ownedSession(principal, employeeSessionId), this.runtime.generation),
    }
  }

  async replaceRecoveredSession(principal, employeeSessionId) {
    const owned = this.ownedSession(principal, employeeSessionId)
    if (!owned) throw new Error('session-ownership-denied')
    if (owned.state !== 'recovery_required') throw new Error('session-recovery-not-required')
    const native = await this.createNativeSession(owned.preset_id)
    const timestamp = this.now().toISOString()
    this.storage.prepare(`
      UPDATE gate1_employee_sessions
      SET previous_harness_session_id=harness_session_id,harness_session_id=?,runtime_generation=?,
        profile_version=?,harness_commit=?,state='recovered_replacement',updated_at=?
      WHERE employee_session_id=?
    `).run(native.harnessSessionId, this.runtime.generation, this.runtime.profileVersion,
      HARNESS_COMMIT, timestamp, owned.employee_session_id)
    return {
      ...native.created.value,
      sessionId: native.harnessSessionId,
      previousSessionId: owned.harness_session_id,
      employeeSessionId: owned.employee_session_id,
      employeeDefinitionId: owned.employee_definition_id,
      employeeDefinitionVersion: owned.employee_definition_version,
      presetId: native.presetId,
      runtimeGeneration: this.runtime.generation,
      state: 'recovered_replacement',
    }
  }

  recoverBusinessTasks(principal, employeeSessionId) {
    const { tenantId, userId } = principalKeys(principal)
    const owned = this.ownedSession(principal, employeeSessionId)
    if (!owned) throw new Error('session-ownership-denied')
    return this.storage.prepare(`
      SELECT task.task_id AS taskId,task.status,task.result_json AS resultJson,
        call.turn_request_id AS turnRequestId,call.runtime_call_id AS runtimeCallId,
        call.runtime_generation AS observedRuntimeGeneration
      FROM gate1_tool_calls call
      JOIN gate1_tasks task ON task.task_id=call.runtime_call_id
      WHERE call.employee_session_id=? AND call.tenant_id=? AND call.user_id=?
      ORDER BY call.created_at,runtimeCallId
    `).all(owned.employee_session_id, tenantId, userId)
  }

  issueCapabilityTicket(principal, input) {
    const owned = this.assertCurrentSession(principal, input.employeeSessionId)
    if (!input.turnRequestId || !input.runtimeCallId) throw new Error('capability-call-binding-required')
    const token = randomBytes(32).toString('base64url')
    const { tenantId, userId } = principalKeys(principal)
    const expiresAt = new Date(this.now().getTime() + this.ticketTtlMs).toISOString()
    this.storage.prepare(`
      INSERT INTO gate1_session_capability_tickets (
        token_hash,tenant_id,user_id,employee_session_id,turn_request_id,runtime_call_id,runtime_generation,expires_at
      ) VALUES (?,?,?,?,?,?,?,?)
    `).run(hash(token), tenantId, userId, owned.employee_session_id,
      input.turnRequestId, input.runtimeCallId, this.runtime.generation, expiresAt)
    return { ticket: token, expiresAt }
  }

  authorizeCapabilityTicket(principal, input) {
    const { tenantId, userId } = principalKeys(principal)
    const row = this.storage.prepare('SELECT * FROM gate1_session_capability_tickets WHERE token_hash=?')
      .get(hash(String(input.ticket ?? '')))
    if (!row || row.tenant_id !== tenantId || row.user_id !== userId
      || row.employee_session_id !== input.employeeSessionId
      || row.turn_request_id !== input.turnRequestId
      || row.runtime_call_id !== input.runtimeCallId) {
      throw new Error('capability-ticket-binding-denied')
    }
    if (row.runtime_generation !== this.runtime.generation) throw new Error('runtime-generation-fenced')
    if (row.used_at) throw new Error('capability-ticket-replayed')
    if (Date.parse(row.expires_at) <= this.now().getTime()) throw new Error('capability-ticket-expired')
    this.assertCurrentSession(principal, row.employee_session_id)
    const usedAt = this.now().toISOString()
    const consumed = this.storage.prepare(`
      UPDATE gate1_session_capability_tickets SET used_at=? WHERE token_hash=? AND used_at IS NULL
    `).run(usedAt, row.token_hash)
    if (consumed.changes !== 1) throw new Error('capability-ticket-replayed')
    return {
      tenantId,
      userId,
      employeeSessionId: row.employee_session_id,
      turnRequestId: row.turn_request_id,
      runtimeCallId: row.runtime_call_id,
      runtimeGeneration: row.runtime_generation,
      authorizedAt: usedAt,
    }
  }
}

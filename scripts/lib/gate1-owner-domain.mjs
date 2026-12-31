import { createHash, randomBytes, randomUUID, scryptSync, timingSafeEqual } from 'node:crypto'
import { BossAgentStorage } from '@boss-agent/storage'
import { analyzeRows, executeSqliteReadonly, readOnlyJson } from './gate1-connectors.mjs'
import { Gate1CapabilityPolicy } from './gate1-capability-policy.mjs'

function hash(value) {
  return createHash('sha256').update(value).digest('hex')
}

function stable(value) {
  if (Array.isArray(value)) return value.map(stable)
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, stable(value[key])]))
  }
  return value
}

function parameterHash(value) {
  return hash(JSON.stringify(stable(value)))
}

function passwordHash(password, salt) {
  return scryptSync(password, salt, 32)
}

function required(value, code) {
  if (typeof value !== 'string' || value.length === 0) throw new Error(code)
  return value
}

export function sanitizeOwnerMessage(input) {
  let warnings = 0
  const text = String(input)
    .replace(/-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----[\s\S]*?-----END (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/gu, () => {
      warnings += 1
      return '[REDACTED_SECRET]'
    })
    .replace(/\bBearer\s+[A-Za-z0-9._~+\/-]+/giu, () => {
      warnings += 1
      return '[REDACTED_SECRET]'
    })
    .replace(/\bdsh-auth-[A-Za-z0-9_-]+=[^;\s]+/giu, () => {
      warnings += 1
      return '[REDACTED_SECRET]'
    })
    .replace(/\b(?:password|passwd|secret|token|api[_-]?key)\s*[:=]\s*[^\s,;]+/giu, () => {
      warnings += 1
      return '[REDACTED_SECRET]'
    })
    .replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/gu, () => {
      warnings += 1
      return '[REDACTED_SECRET]'
    })
  return { text, warnings }
}

export class Gate1OwnerDomain {
  constructor(storage, dataVault, options = {}) {
    this.storage = storage
    this.dataVault = dataVault
    this.now = options.now ?? (() => new Date())
    this.capabilityPolicy = options.capabilityPolicy ?? new Gate1CapabilityPolicy(this.storage)
    this.storage.exec(`
      CREATE TABLE IF NOT EXISTS gate1_users (
        tenant_id TEXT NOT NULL,user_id TEXT NOT NULL,role TEXT NOT NULL,
        password_salt BLOB NOT NULL,password_hash BLOB NOT NULL,must_change INTEGER NOT NULL,
        failed_attempts INTEGER NOT NULL,locked_until TEXT,disabled INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY(tenant_id,user_id)
      );
      CREATE TABLE IF NOT EXISTS gate1_connections (
        tenant_id TEXT NOT NULL,connection_id TEXT NOT NULL,type TEXT NOT NULL,
        config_json TEXT NOT NULL,credential_ref TEXT NOT NULL,status TEXT NOT NULL,
        version INTEGER NOT NULL,created_at TEXT NOT NULL,
        PRIMARY KEY(tenant_id,connection_id)
      );
      CREATE TABLE IF NOT EXISTS gate1_employees (
        tenant_id TEXT NOT NULL,employee_id TEXT NOT NULL,version INTEGER NOT NULL,
        name TEXT NOT NULL,persona TEXT NOT NULL,skills_json TEXT NOT NULL,
        bindings_json TEXT NOT NULL,tools_json TEXT NOT NULL,scopes_json TEXT NOT NULL,
        status TEXT NOT NULL,created_at TEXT NOT NULL,
        PRIMARY KEY(tenant_id,employee_id,version)
      );
      CREATE TABLE IF NOT EXISTS gate1_confirmations (
        confirmation_id TEXT PRIMARY KEY,tenant_id TEXT NOT NULL,user_id TEXT NOT NULL,
        action TEXT NOT NULL,resource TEXT NOT NULL,resource_version INTEGER NOT NULL,
        parameter_hash TEXT NOT NULL,nonce_hash TEXT NOT NULL,expires_at TEXT NOT NULL,
        status TEXT NOT NULL,created_at TEXT NOT NULL,used_at TEXT
      );
      CREATE TABLE IF NOT EXISTS gate1_idempotency (
        tenant_id TEXT NOT NULL,user_id TEXT NOT NULL,action TEXT NOT NULL,key TEXT NOT NULL,
        parameter_hash TEXT NOT NULL,response_json TEXT NOT NULL,created_at TEXT NOT NULL,
        PRIMARY KEY(tenant_id,user_id,action,key)
      );
      CREATE TABLE IF NOT EXISTS gate1_authorizations (
        tenant_id TEXT NOT NULL,user_id TEXT NOT NULL,employee_id TEXT NOT NULL,
        connection_id TEXT NOT NULL,scope TEXT NOT NULL,active INTEGER NOT NULL,
        PRIMARY KEY(tenant_id,user_id,employee_id,connection_id,scope)
      );
      CREATE TABLE IF NOT EXISTS gate1_policy_version (
        tenant_id TEXT NOT NULL,user_id TEXT NOT NULL,version INTEGER NOT NULL,
        PRIMARY KEY(tenant_id,user_id)
      );
      CREATE TABLE IF NOT EXISTS gate1_tasks (
        task_id TEXT PRIMARY KEY,tenant_id TEXT NOT NULL,user_id TEXT NOT NULL,
        status TEXT NOT NULL,result_json TEXT,created_at TEXT NOT NULL,updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS gate1_tool_calls (
        runtime_call_id TEXT PRIMARY KEY,tenant_id TEXT NOT NULL,user_id TEXT NOT NULL,
        employee_id TEXT NOT NULL,employee_version INTEGER NOT NULL,employee_session_id TEXT NOT NULL,
        turn_request_id TEXT NOT NULL,runtime_generation TEXT NOT NULL,connection_id TEXT NOT NULL,
        scope TEXT NOT NULL,policy_version INTEGER NOT NULL,parameter_hash TEXT NOT NULL,status TEXT NOT NULL,
        provenance_json TEXT,created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS gate1_owner_audit (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,tenant_id TEXT NOT NULL,user_id TEXT NOT NULL,
        event TEXT NOT NULL,outcome TEXT NOT NULL,reason TEXT,created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS gate1_messages (
        message_id TEXT PRIMARY KEY,tenant_id TEXT NOT NULL,user_id TEXT NOT NULL,
        sanitized_text TEXT NOT NULL,warnings INTEGER NOT NULL,created_at TEXT NOT NULL
      );
    `)
  }

  static open(dbPath, dataVault, options) {
    return new Gate1OwnerDomain(BossAgentStorage.open(dbPath), dataVault, options)
  }

  audit(principal, event, outcome, reason = null) {
    this.storage.prepare('INSERT INTO gate1_owner_audit (tenant_id,user_id,event,outcome,reason,created_at) VALUES (?,?,?,?,?,?)')
      .run(principal?.tenantId ?? 'unknown', principal?.userId ?? 'unknown', event, outcome, reason, this.now().toISOString())
  }

  initializeOwner(tenantId, userId) {
    return this.initializePrincipal(tenantId, userId, 'owner')
  }

  initializePrincipal(tenantId, userId, role) {
    if (!['owner', 'employee'].includes(role)) throw new Error('principal-role-invalid')
    const initialPassword = randomBytes(18).toString('base64url')
    const salt = randomBytes(16)
    this.storage.prepare(`
      INSERT INTO gate1_users (tenant_id,user_id,role,password_salt,password_hash,must_change,failed_attempts,disabled)
      VALUES (?,?,?,?,?,1,0,0)
    `).run(tenantId, userId, role, salt, passwordHash(initialPassword, salt))
    return { initialPassword, passwordChangeRequired: true }
  }

  login(tenantId, userId, password) {
    const user = this.storage.prepare('SELECT * FROM gate1_users WHERE tenant_id=? AND user_id=?').get(tenantId, userId)
    if (!user || user.disabled) throw new Error('login-denied')
    if (user.locked_until && new Date(user.locked_until) > this.now()) throw new Error('login-locked')
    const candidate = passwordHash(password, user.password_salt)
    if (!timingSafeEqual(candidate, user.password_hash)) {
      const attempts = user.failed_attempts + 1
      const lockedUntil = attempts >= 5 ? new Date(this.now().getTime() + 15 * 60_000).toISOString() : null
      this.storage.prepare('UPDATE gate1_users SET failed_attempts=?,locked_until=? WHERE tenant_id=? AND user_id=?')
        .run(attempts >= 5 ? 0 : attempts, lockedUntil, tenantId, userId)
      throw new Error(lockedUntil ? 'login-locked' : 'login-denied')
    }
    return {
      principal: { tenantId, userId, role: user.role },
      passwordChangeRequired: user.must_change === 1,
    }
  }

  changePassword(tenantId, userId, currentPassword, nextPassword) {
    if (nextPassword.length < 12) throw new Error('password-too-weak')
    this.login(tenantId, userId, currentPassword)
    const salt = randomBytes(16)
    this.storage.prepare('UPDATE gate1_users SET password_salt=?,password_hash=?,must_change=0,failed_attempts=0,locked_until=NULL WHERE tenant_id=? AND user_id=?')
      .run(salt, passwordHash(nextPassword, salt), tenantId, userId)
    return this.login(tenantId, userId, nextPassword)
  }

  assertOwner(principal) {
    this.assertCurrentPrincipal(principal)
    const user = this.storage.prepare('SELECT role FROM gate1_users WHERE tenant_id=? AND user_id=?').get(principal.tenantId, principal.userId)
    if (user.role !== 'owner') throw new Error('owner-current-principal-required')
  }

  assertCurrentPrincipal(principal) {
    const user = this.storage.prepare('SELECT * FROM gate1_users WHERE tenant_id=? AND user_id=?').get(principal.tenantId, principal.userId)
    if (!user || user.role !== principal.role || user.disabled || user.must_change) throw new Error('owner-current-principal-required')
  }

  runIdempotent(principal, action, key, params, fn) {
    required(key, 'idempotency-key-required')
    return this.storage.transaction(tx => {
      const existing = tx.prepare('SELECT * FROM gate1_idempotency WHERE tenant_id=? AND user_id=? AND action=? AND key=?')
        .get(principal.tenantId, principal.userId, action, key)
      const fingerprint = parameterHash(params)
      if (existing) {
        if (existing.parameter_hash !== fingerprint) throw new Error('idempotency-parameter-conflict')
        return JSON.parse(existing.response_json)
      }
      const result = fn(tx)
      tx.prepare('INSERT INTO gate1_idempotency (tenant_id,user_id,action,key,parameter_hash,response_json,created_at) VALUES (?,?,?,?,?,?,?)')
        .run(principal.tenantId, principal.userId, action, key, fingerprint, JSON.stringify(result), this.now().toISOString())
      return result
    })
  }

  createConnection(principal, input) {
    this.assertOwner(principal)
    return this.runIdempotent(principal, 'connection-create', input.idempotencyKey, input, tx => {
      const credentialRef = `connection:${input.connectionId}`
      const binding = {
        domain: 'data-source', tenantId: principal.tenantId, runtimeId: input.connectionId,
        credentialRef, runtimeGeneration: '1', authority: input.type,
        profileVersion: 'connection-v1', harnessCommit: 'not-applicable',
      }
      const config = { ...input.config }
      delete config.secret
      delete config.password
      delete config.token
      tx.prepare(`
        INSERT INTO gate1_connections (tenant_id,connection_id,type,config_json,credential_ref,status,version,created_at)
        VALUES (?,?,?,?,?,'draft',1,?)
      `).run(principal.tenantId, input.connectionId, input.type, JSON.stringify(config), credentialRef, this.now().toISOString())
      this.dataVault.put(binding, input.secret)
      this.audit(principal, 'connection-created', 'allowed')
      return { connectionId: input.connectionId, credentialRef, status: 'draft', version: 1 }
    })
  }

  requestConfirmation(principal, input) {
    this.assertOwner(principal)
    const confirmationId = randomUUID()
    const nonce = randomBytes(32).toString('base64url')
    const expiresAt = new Date(this.now().getTime() + (input.ttlMs ?? 60_000)).toISOString()
    this.storage.prepare(`
      INSERT INTO gate1_confirmations (
        confirmation_id,tenant_id,user_id,action,resource,resource_version,
        parameter_hash,nonce_hash,expires_at,status,created_at
      ) VALUES (?,?,?,?,?,?,?,?,?,'pending',?)
    `).run(confirmationId, principal.tenantId, principal.userId, input.action, input.resource,
      input.resourceVersion, parameterHash(input.params), hash(nonce), expiresAt, this.now().toISOString())
    return { confirmationId, nonce, expiresAt, parameterHash: parameterHash(input.params) }
  }

  confirmation(principal, confirmationId) {
    return this.storage.prepare('SELECT * FROM gate1_confirmations WHERE confirmation_id=? AND tenant_id=? AND user_id=?')
      .get(confirmationId, principal.tenantId, principal.userId)
  }

  approveConfirmation(principal, confirmationId, nonce) {
    this.assertOwner(principal)
    const row = this.confirmation(principal, confirmationId)
    if (!row || row.status !== 'pending' || row.nonce_hash !== hash(nonce)) throw new Error('confirmation-not-pending')
    if (new Date(row.expires_at) <= this.now()) throw new Error('confirmation-expired')
    this.storage.prepare("UPDATE gate1_confirmations SET status='approved' WHERE confirmation_id=? AND status='pending'").run(confirmationId)
    return { confirmationId, status: 'approved' }
  }

  consumeConfirmation(principal, input, transaction = null) {
    const consume = tx => {
      const row = this.confirmation(principal, input.confirmationId)
      if (!row || row.status !== 'approved') throw new Error('confirmation-not-approved')
      if (new Date(row.expires_at) <= this.now()) throw new Error('confirmation-expired')
      if (row.nonce_hash !== hash(input.nonce) || row.action !== input.action || row.resource !== input.resource
        || row.resource_version !== input.resourceVersion || row.parameter_hash !== parameterHash(input.params)) {
        throw new Error('confirmation-snapshot-mismatch')
      }
      const changed = tx.prepare("UPDATE gate1_confirmations SET status='used',used_at=? WHERE confirmation_id=? AND status='approved'")
        .run(this.now().toISOString(), input.confirmationId)
      if (changed.changes !== 1) throw new Error('confirmation-replay-denied')
      this.audit(principal, `confirmation:${input.action}`, 'allowed')
      return row
    }
    return transaction ? consume(transaction) : this.storage.transaction(consume)
  }

  enableConnection(principal, input) {
    this.assertOwner(principal)
    return this.runIdempotent(principal, 'connection-enable', input.idempotencyKey, input, tx => {
      const connection = tx.prepare('SELECT * FROM gate1_connections WHERE tenant_id=? AND connection_id=?')
        .get(principal.tenantId, input.connectionId)
      if (!connection || connection.version !== input.resourceVersion) throw new Error('connection-version-conflict')
      this.consumeConfirmation(principal, {
        ...input, action: 'connection-enable', resource: input.connectionId,
        params: { connectionId: input.connectionId, version: input.resourceVersion, enabled: true },
      }, tx)
      tx.prepare("UPDATE gate1_connections SET status='enabled' WHERE tenant_id=? AND connection_id=?")
        .run(principal.tenantId, input.connectionId)
      return { connectionId: input.connectionId, status: 'enabled' }
    })
  }

  disableConnection(principal, connectionId) {
    this.assertOwner(principal)
    this.storage.prepare("UPDATE gate1_connections SET status='disabled' WHERE tenant_id=? AND connection_id=?")
      .run(principal.tenantId, connectionId)
    this.audit(principal, 'connection-disabled', 'allowed')
  }

  createEmployee(principal, input) {
    this.assertOwner(principal)
    this.storage.transaction(tx => {
      tx.prepare(`
        INSERT INTO gate1_employees (
          tenant_id,employee_id,version,name,persona,skills_json,bindings_json,tools_json,scopes_json,status,created_at
        ) VALUES (?,?,?,?,?,?,?,?,?,'draft',?)
      `).run(principal.tenantId, input.employeeId, input.version ?? 1, input.name, input.persona ?? '',
        JSON.stringify(input.skills ?? []), JSON.stringify(input.bindings ?? []), JSON.stringify(input.tools ?? []),
        JSON.stringify(input.scopes ?? []), this.now().toISOString())
      for (const skill of input.skills ?? []) {
        this.capabilityPolicy.setSkill({ tenantId: principal.tenantId, employeeId: input.employeeId, skill }, true, tx)
      }
    })
    return { employeeId: input.employeeId, version: input.version ?? 1, status: 'draft' }
  }

  publishEmployee(principal, input) {
    this.assertOwner(principal)
    return this.runIdempotent(principal, 'employee-publish', input.idempotencyKey ?? input.confirmationId, input, tx => {
      const employee = tx.prepare("SELECT * FROM gate1_employees WHERE tenant_id=? AND employee_id=? AND version=? AND status='draft'")
        .get(principal.tenantId, input.employeeId, input.resourceVersion)
      if (!employee) throw new Error('employee-draft-not-found')
      this.consumeConfirmation(principal, {
        ...input, action: 'employee-publish', resource: input.employeeId,
        params: { employeeId: input.employeeId, version: input.resourceVersion, publish: true },
      }, tx)
      tx.prepare("UPDATE gate1_employees SET status='published' WHERE tenant_id=? AND employee_id=? AND version=?")
        .run(principal.tenantId, input.employeeId, input.resourceVersion)
      return { employeeId: input.employeeId, version: input.resourceVersion, status: 'published' }
    })
  }

  bindConnection(principal, input) {
    this.assertOwner(principal)
    return this.runIdempotent(principal, 'employee-bind', input.idempotencyKey ?? input.confirmationId, input, tx => {
      const connection = tx.prepare("SELECT * FROM gate1_connections WHERE tenant_id=? AND connection_id=? AND status='enabled'")
        .get(principal.tenantId, input.connectionId)
      if (!connection) throw new Error('enabled-connection-required')
      const current = tx.prepare('SELECT * FROM gate1_employees WHERE tenant_id=? AND employee_id=? AND version=?')
        .get(principal.tenantId, input.employeeId, input.resourceVersion)
      if (!current) throw new Error('employee-version-not-found')
      this.consumeConfirmation(principal, {
        ...input, action: 'employee-bind', resource: input.employeeId,
        params: { employeeId: input.employeeId, fromVersion: input.resourceVersion, connectionId: input.connectionId },
      }, tx)
      const bindings = [...new Set([...JSON.parse(current.bindings_json), input.connectionId])]
      const version = input.resourceVersion + 1
      tx.prepare(`
        INSERT INTO gate1_employees (
          tenant_id,employee_id,version,name,persona,skills_json,bindings_json,tools_json,scopes_json,status,created_at
        ) VALUES (?,?,?,?,?,?,?,?,?,'published',?)
      `).run(principal.tenantId, input.employeeId, version, current.name, current.persona,
        current.skills_json, JSON.stringify(bindings), current.tools_json, current.scopes_json, this.now().toISOString())
      return { employeeId: input.employeeId, version, status: 'published', bindings }
    })
  }

  grantAuthorization(principal, input) {
    this.assertOwner(principal)
    const policyInput = { ...input, tenantId: principal.tenantId, userId: input.userId ?? principal.userId }
    this.storage.transaction(tx => {
      tx.prepare('INSERT OR REPLACE INTO gate1_authorizations (tenant_id,user_id,employee_id,connection_id,scope,active) VALUES (?,?,?,?,?,1)')
        .run(principal.tenantId, policyInput.userId, input.employeeId, input.connectionId, input.scope)
      this.capabilityPolicy.grant(policyInput, tx)
    })
    this.bumpPolicy(principal.tenantId, input.userId ?? principal.userId)
  }

  revokeAuthorization(principal, input) {
    this.assertOwner(principal)
    const policyInput = { ...input, tenantId: principal.tenantId, userId: input.userId ?? principal.userId }
    this.storage.transaction(tx => {
      tx.prepare('UPDATE gate1_authorizations SET active=0 WHERE tenant_id=? AND user_id=? AND employee_id=? AND connection_id=? AND scope=?')
        .run(principal.tenantId, policyInput.userId, input.employeeId, input.connectionId, input.scope)
      this.capabilityPolicy.setCapability(policyInput, false, tx)
      this.capabilityPolicy.setApproval(policyInput, false, tx)
    })
    this.bumpPolicy(principal.tenantId, input.userId ?? principal.userId)
  }

  policyInput(principal, input) {
    return { tenantId: principal.tenantId, userId: principal.userId, employeeId: input.employeeId,
      connectionId: input.connectionId, scope: input.scope }
  }

  setSkillEnabled(principal, input) {
    this.assertOwner(principal)
    this.capabilityPolicy.setSkill({ tenantId: principal.tenantId, employeeId: input.employeeId, skill: input.skill }, input.active)
    this.bumpPolicy(principal.tenantId, principal.userId)
  }

  setCapabilityAllowed(principal, input, active) {
    this.assertOwner(principal)
    this.capabilityPolicy.setCapability(this.policyInput(principal, input), active)
    this.bumpPolicy(principal.tenantId, principal.userId)
  }

  setQueryApproval(principal, input, approved) {
    this.assertOwner(principal)
    this.capabilityPolicy.setApproval(this.policyInput(principal, input), approved)
    this.bumpPolicy(principal.tenantId, principal.userId)
  }

  bumpPolicy(tenantId, userId) {
    this.storage.prepare(`
      INSERT INTO gate1_policy_version (tenant_id,user_id,version) VALUES (?,?,1)
      ON CONFLICT(tenant_id,user_id) DO UPDATE SET version=version+1
    `).run(tenantId, userId)
  }

  policyVersion(tenantId, userId) {
    return this.storage.prepare('SELECT version FROM gate1_policy_version WHERE tenant_id=? AND user_id=?').get(tenantId, userId)?.version ?? 0
  }

  authorizeToolCall(input) {
    const principal = input.principal
    try {
      this.assertOwner(principal)
      for (const [field, code] of [
        [input.employeeSessionId, 'employee-session-required'], [input.turnRequestId, 'turn-required'],
        [input.runtimeCallId, 'runtime-call-required'], [input.runtimeGeneration, 'runtime-generation-required'],
      ]) required(field, code)
      const employee = this.storage.prepare("SELECT * FROM gate1_employees WHERE tenant_id=? AND employee_id=? AND version=? AND status='published'")
        .get(principal.tenantId, input.employeeId, input.employeeVersion)
      const connection = this.storage.prepare("SELECT * FROM gate1_connections WHERE tenant_id=? AND connection_id=? AND status='enabled'")
        .get(principal.tenantId, input.connectionId)
      const authorized = this.storage.prepare('SELECT active FROM gate1_authorizations WHERE tenant_id=? AND user_id=? AND employee_id=? AND connection_id=? AND scope=?')
        .get(principal.tenantId, principal.userId, input.employeeId, input.connectionId, input.scope)
      if (!employee || !connection || !authorized?.active || !JSON.parse(employee.bindings_json).includes(input.connectionId)
        || !JSON.parse(employee.scopes_json).includes(input.scope)) {
        throw new Error('current-authorization-denied')
      }
      this.capabilityPolicy.authorize({
        tenantId: principal.tenantId, userId: principal.userId, employeeId: input.employeeId,
        connectionId: input.connectionId, scope: input.scope, skills: JSON.parse(employee.skills_json),
      })
      const version = this.policyVersion(principal.tenantId, principal.userId)
      this.audit(principal, 'tool-authorized', 'allowed')
      return { policyVersion: version, employee, connection }
    } catch (error) {
      this.audit(principal, 'tool-authorized', 'denied', error instanceof Error ? error.message : String(error))
      throw error
    }
  }

  async queryConnection(tenantId, connection) {
    const config = JSON.parse(connection.config_json)
    if (connection.type === 'sqlite') {
      return executeSqliteReadonly(config.dbPath, config.sql, { maxRows: config.maxRows })
    }
    if (connection.type === 'http') {
      const secret = this.dataVault.get({
        domain: 'data-source', tenantId, runtimeId: connection.connection_id,
        credentialRef: connection.credential_ref, runtimeGeneration: '1', authority: 'http',
        profileVersion: 'connection-v1', harnessCommit: 'not-applicable',
      }, { service: 'connector-executor', tenantId, runtimeId: connection.connection_id })
      const response = await readOnlyJson(config.url, {
        allowlist: config.allowlist,
        allowPrivate: config.allowPrivate === true,
        timeoutMs: config.timeoutMs,
        headers: config.authScheme === 'bearer' ? { authorization: `Bearer ${secret}` } : undefined,
      })
      return response.data.rows
    }
    throw new Error('connection-type-denied')
  }

  async testConnection(principal, connectionId) {
    this.assertOwner(principal)
    const connection = this.storage.prepare('SELECT * FROM gate1_connections WHERE tenant_id=? AND connection_id=?')
      .get(principal.tenantId, connectionId)
    if (!connection) throw new Error('connection-not-found')
    const rows = await this.queryConnection(principal.tenantId, connection)
    this.audit(principal, 'connection-tested', 'allowed')
    return { connectionId, status: 'ok', rowCount: rows.length }
  }

  async executeAnalysis(input) {
    const existing = this.storage.prepare('SELECT * FROM gate1_tool_calls WHERE runtime_call_id=?').get(input.runtimeCallId)
    if (existing) {
      const sameRequest = existing.tenant_id === input.principal.tenantId
        && existing.user_id === input.principal.userId
        && existing.employee_id === input.employeeId
        && existing.employee_version === input.employeeVersion
        && existing.employee_session_id === input.employeeSessionId
        && existing.turn_request_id === input.turnRequestId
        && existing.runtime_generation === input.runtimeGeneration
        && existing.connection_id === input.connectionId
        && existing.scope === input.scope
        && existing.parameter_hash === parameterHash(input)
      if (!sameRequest) throw new Error('tool-call-id-conflict')
      const task = this.storage.prepare('SELECT result_json FROM gate1_tasks WHERE task_id=?').get(input.runtimeCallId)
      if (!task || existing.status !== 'succeeded') throw new Error('tool-call-result-unknown')
      return JSON.parse(task.result_json)
    }
    const authorized = this.authorizeToolCall(input)
    const config = JSON.parse(authorized.connection.config_json)
    const startedAt = this.now().toISOString()
    this.storage.transaction(tx => {
      tx.prepare("INSERT INTO gate1_tasks (task_id,tenant_id,user_id,status,result_json,created_at,updated_at) VALUES (?,?,?,'running',NULL,?,?)")
        .run(input.runtimeCallId, input.principal.tenantId, input.principal.userId, startedAt, startedAt)
      tx.prepare(`
        INSERT INTO gate1_tool_calls (
          runtime_call_id,tenant_id,user_id,employee_id,employee_version,employee_session_id,
          turn_request_id,runtime_generation,connection_id,scope,policy_version,parameter_hash,status,provenance_json,created_at
        ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,'running',NULL,?)
      `).run(input.runtimeCallId, input.principal.tenantId, input.principal.userId, input.employeeId,
        input.employeeVersion, input.employeeSessionId, input.turnRequestId, input.runtimeGeneration,
        input.connectionId, input.scope, authorized.policyVersion, parameterHash(input), startedAt)
    })
    try {
      const rows = await this.queryConnection(input.principal.tenantId, authorized.connection)
      const analysis = analyzeRows(rows, config.field, {
        connectionId: input.connectionId,
        toolCallId: input.runtimeCallId,
        employeeDefinitionVersion: input.employeeVersion,
        queryStartedAt: startedAt,
      })
      this.storage.transaction(tx => {
        tx.prepare("UPDATE gate1_tasks SET status='succeeded',result_json=?,updated_at=? WHERE task_id=?")
          .run(JSON.stringify(analysis), this.now().toISOString(), input.runtimeCallId)
        tx.prepare("UPDATE gate1_tool_calls SET status='succeeded',provenance_json=? WHERE runtime_call_id=?")
          .run(JSON.stringify(analysis.provenance), input.runtimeCallId)
      })
      return analysis
    } catch (error) {
      this.storage.transaction(tx => {
        tx.prepare("UPDATE gate1_tasks SET status='unknown',updated_at=? WHERE task_id=? AND status='running'")
          .run(this.now().toISOString(), input.runtimeCallId)
        tx.prepare("UPDATE gate1_tool_calls SET status='unknown' WHERE runtime_call_id=? AND status='running'")
          .run(input.runtimeCallId)
      })
      this.audit(input.principal, 'tool-executed', 'denied', error instanceof Error ? error.message : String(error))
      throw new Error(`tool-call-result-unknown:${input.runtimeCallId}`)
    }
  }

  saveMessage(principal, text, modelEntry) {
    const sanitized = sanitizeOwnerMessage(text)
    this.storage.prepare('INSERT INTO gate1_messages (message_id,tenant_id,user_id,sanitized_text,warnings,created_at) VALUES (?,?,?,?,?,?)')
      .run(randomUUID(), principal.tenantId, principal.userId, sanitized.text, sanitized.warnings, this.now().toISOString())
    if (modelEntry) modelEntry(sanitized.text)
    return sanitized
  }

  task(taskId) {
    return this.storage.prepare('SELECT * FROM gate1_tasks WHERE task_id=?').get(taskId)
  }

  auditEvents(principal) {
    return this.storage.prepare('SELECT * FROM gate1_owner_audit WHERE tenant_id=? AND user_id=? ORDER BY seq')
      .all(principal.tenantId, principal.userId)
  }

  close() {
    this.storage.close()
  }
}

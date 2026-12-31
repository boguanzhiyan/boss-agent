import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { chmod, mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { BossAgentStorage } from '@boss-agent/storage'

const domains = new Set(['harness-bridge', 'data-source'])
const serviceDomains = {
  'boss-agent-gateway': 'harness-bridge',
  'connector-executor': 'data-source',
}

function aadFor(record) {
  return JSON.stringify({
    domain: record.domain,
    tenantId: record.tenantId,
    runtimeId: record.runtimeId,
    credentialRef: record.credentialRef,
    runtimeGeneration: record.runtimeGeneration,
    authority: record.authority,
    profileVersion: record.profileVersion,
    harnessCommit: record.harnessCommit,
  })
}

function encrypt(secret, masterKey, record, keyVersion) {
  const dek = randomBytes(32)
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', dek, iv)
  cipher.setAAD(Buffer.from(aadFor(record)))
  const ciphertext = Buffer.concat([cipher.update(Buffer.from(secret, 'utf8')), cipher.final()])
  const authTag = cipher.getAuthTag()
  const wrapIv = randomBytes(12)
  const wrapCipher = createCipheriv('aes-256-gcm', masterKey, wrapIv)
  wrapCipher.setAAD(Buffer.from(`gate1-wrap:${record.domain}:${record.tenantId}:${record.runtimeId}:${keyVersion}`))
  const wrappedDek = Buffer.concat([wrapCipher.update(dek), wrapCipher.final()])
  const wrapTag = wrapCipher.getAuthTag()
  dek.fill(0)
  return { ciphertext, iv, authTag, wrappedDek, wrapIv, wrapTag }
}

function unwrapDek(row, masterKey) {
  const decipher = createDecipheriv('aes-256-gcm', masterKey, row.wrap_iv)
  decipher.setAAD(Buffer.from(`gate1-wrap:${row.domain}:${row.tenant_id}:${row.runtime_id}:${row.key_version}`))
  decipher.setAuthTag(row.wrap_tag)
  return Buffer.concat([decipher.update(row.wrapped_dek), decipher.final()])
}

function decrypt(row, masterKey) {
  const record = {
    domain: row.domain,
    tenantId: row.tenant_id,
    runtimeId: row.runtime_id,
    credentialRef: row.credential_ref,
    runtimeGeneration: row.runtime_generation,
    authority: row.authority,
    profileVersion: row.profile_version,
    harnessCommit: row.harness_commit,
  }
  const dek = unwrapDek(row, masterKey)
  try {
    const decipher = createDecipheriv('aes-256-gcm', dek, row.iv)
    decipher.setAAD(Buffer.from(aadFor(record)))
    decipher.setAuthTag(row.auth_tag)
    return Buffer.concat([decipher.update(row.ciphertext), decipher.final()]).toString('utf8')
  } finally {
    dek.fill(0)
  }
}

export class FileMasterKeyProvider {
  constructor(path, state) {
    this.path = path
    this.state = state
  }

  static async create(path) {
    await mkdir(dirname(path), { recursive: true, mode: 0o700 })
    let state
    try {
      state = JSON.parse(await readFile(path, 'utf8'))
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error
      state = { activeVersion: 1, keys: { 1: randomBytes(32).toString('base64url') } }
      await writeFile(path, JSON.stringify(state), { mode: 0o600, flag: 'wx' })
    }
    await chmod(path, 0o600)
    return new FileMasterKeyProvider(path, state)
  }

  current() {
    return { version: this.state.activeVersion, key: this.key(this.state.activeVersion) }
  }

  key(version) {
    const encoded = this.state.keys[String(version)]
    if (!encoded) throw new Error('master-key-unavailable')
    const key = Buffer.from(encoded, 'base64url')
    if (key.length !== 32) throw new Error('master-key-invalid')
    return key
  }

  async rotate() {
    const version = this.state.activeVersion + 1
    const next = {
      activeVersion: version,
      keys: { ...this.state.keys, [version]: randomBytes(32).toString('base64url') },
    }
    const temporary = join(dirname(this.path), `.${randomBytes(8).toString('hex')}.tmp`)
    await writeFile(temporary, JSON.stringify(next), { mode: 0o600, flag: 'wx' })
    await rename(temporary, this.path)
    this.state = next
    return this.current()
  }

  snapshot() {
    return structuredClone(this.state)
  }

  async restore(state) {
    const temporary = join(dirname(this.path), `.${randomBytes(8).toString('hex')}.tmp`)
    await writeFile(temporary, JSON.stringify(state), { mode: 0o600, flag: 'wx' })
    await rename(temporary, this.path)
    this.state = structuredClone(state)
  }
}

export class Gate1CredentialVault {
  constructor(storage, keyProvider, expectedDomain = null) {
    this.storage = storage
    this.keyProvider = keyProvider
    this.expectedDomain = expectedDomain
    this.storage.exec(`
      CREATE TABLE IF NOT EXISTS gate1_credentials (
        domain TEXT NOT NULL,
        tenant_id TEXT NOT NULL,
        runtime_id TEXT NOT NULL,
        credential_ref TEXT NOT NULL,
        runtime_generation TEXT NOT NULL,
        authority TEXT NOT NULL,
        profile_version TEXT NOT NULL,
        harness_commit TEXT NOT NULL,
        ciphertext BLOB NOT NULL,
        iv BLOB NOT NULL,
        auth_tag BLOB NOT NULL,
        wrapped_dek BLOB NOT NULL,
        wrap_iv BLOB NOT NULL,
        wrap_tag BLOB NOT NULL,
        key_version INTEGER NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('active','revoked')),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY(domain, tenant_id, runtime_id, credential_ref)
      );
      CREATE TABLE IF NOT EXISTS gate1_credential_audit (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        event TEXT NOT NULL,
        outcome TEXT NOT NULL,
        domain TEXT NOT NULL,
        tenant_id TEXT NOT NULL,
        runtime_id TEXT NOT NULL,
        credential_ref TEXT NOT NULL,
        caller_service TEXT NOT NULL,
        reason TEXT,
        created_at TEXT NOT NULL
      );
    `)
  }

  static open(dbPath, keyProvider, expectedDomain = null) {
    return new Gate1CredentialVault(BossAgentStorage.open(dbPath), keyProvider, expectedDomain)
  }

  assertDomain(domain) {
    if (this.expectedDomain && domain !== this.expectedDomain) throw new Error('credential-vault-domain-denied')
  }

  audit(event, outcome, binding, callerService, reason = null) {
    this.storage.prepare(`
      INSERT INTO gate1_credential_audit
      (event,outcome,domain,tenant_id,runtime_id,credential_ref,caller_service,reason,created_at)
      VALUES (?,?,?,?,?,?,?,?,?)
    `).run(event, outcome, binding.domain, binding.tenantId, binding.runtimeId,
      binding.credentialRef, callerService, reason, new Date().toISOString())
  }

  put(binding, secret) {
    this.assertDomain(binding.domain)
    if (!domains.has(binding.domain)) throw new Error('credential-domain-invalid')
    if (typeof secret !== 'string' || secret.length === 0) throw new Error('credential-secret-invalid')
    const current = this.keyProvider.current()
    const encrypted = encrypt(secret, current.key, binding, current.version)
    const now = new Date().toISOString()
    this.storage.transaction(tx => {
      tx.prepare('DELETE FROM gate1_credentials WHERE domain=? AND tenant_id=? AND runtime_id=? AND credential_ref=?')
        .run(binding.domain, binding.tenantId, binding.runtimeId, binding.credentialRef)
      tx.prepare(`
        INSERT INTO gate1_credentials (
          domain,tenant_id,runtime_id,credential_ref,runtime_generation,authority,
          profile_version,harness_commit,ciphertext,iv,auth_tag,wrapped_dek,wrap_iv,
          wrap_tag,key_version,status,created_at,updated_at
        ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'active',?,?)
      `).run(
        binding.domain, binding.tenantId, binding.runtimeId, binding.credentialRef,
        binding.runtimeGeneration, binding.authority, binding.profileVersion, binding.harnessCommit,
        encrypted.ciphertext, encrypted.iv, encrypted.authTag, encrypted.wrappedDek,
        encrypted.wrapIv, encrypted.wrapTag, current.version, now, now,
      )
      this.audit('put', 'allowed', binding, 'credential-admin')
    })
    return { credentialRef: binding.credentialRef, keyVersion: current.version }
  }

  row(binding) {
    this.assertDomain(binding.domain)
    return this.storage.prepare('SELECT * FROM gate1_credentials WHERE domain=? AND tenant_id=? AND runtime_id=? AND credential_ref=?')
      .get(binding.domain, binding.tenantId, binding.runtimeId, binding.credentialRef)
  }

  get(binding, caller) {
    try {
      this.assertDomain(binding.domain)
      if (serviceDomains[caller.service] !== binding.domain) throw new Error('credential-cross-domain-denied')
      if (caller.tenantId !== binding.tenantId || caller.runtimeId !== binding.runtimeId) {
        throw new Error('credential-caller-scope-denied')
      }
      const row = this.row(binding)
      if (!row || row.status !== 'active') throw new Error('credential-not-available')
      if (row.runtime_generation !== binding.runtimeGeneration
        || row.authority !== binding.authority
        || row.profile_version !== binding.profileVersion
        || row.harness_commit !== binding.harnessCommit) {
        throw new Error('credential-binding-mismatch')
      }
      const secret = decrypt(row, this.keyProvider.key(row.key_version))
      this.audit('get', 'allowed', binding, caller.service)
      return secret
    } catch (error) {
      this.audit('get', 'denied', binding, caller.service, error instanceof Error ? error.message : String(error))
      throw error
    }
  }

  revoke(binding, callerService = 'credential-admin') {
    const result = this.storage.prepare(`
      UPDATE gate1_credentials SET status='revoked',updated_at=?
      WHERE domain=? AND tenant_id=? AND runtime_id=? AND credential_ref=? AND status='active'
    `).run(new Date().toISOString(), binding.domain, binding.tenantId, binding.runtimeId, binding.credentialRef)
    this.audit('revoke', result.changes === 1 ? 'allowed' : 'denied', binding, callerService)
    return result.changes === 1
  }

  purgeRevoked(binding, callerService = 'credential-admin') {
    const result = this.storage.prepare(`
      DELETE FROM gate1_credentials WHERE domain=? AND tenant_id=? AND runtime_id=?
      AND credential_ref=? AND status='revoked'
    `).run(binding.domain, binding.tenantId, binding.runtimeId, binding.credentialRef)
    this.audit('purge', result.changes === 1 ? 'allowed' : 'denied', binding, callerService)
    return result.changes === 1
  }

  async rotateMasterKey() {
    const previousState = this.keyProvider.snapshot()
    const next = await this.keyProvider.rotate()
    const rows = this.storage.prepare("SELECT * FROM gate1_credentials WHERE status='active'").all()
    try {
      this.storage.transaction(tx => {
        for (const row of rows) {
          const dek = unwrapDek(row, this.keyProvider.key(row.key_version))
          const wrapIv = randomBytes(12)
          const cipher = createCipheriv('aes-256-gcm', next.key, wrapIv)
          cipher.setAAD(Buffer.from(`gate1-wrap:${row.domain}:${row.tenant_id}:${row.runtime_id}:${next.version}`))
          const wrappedDek = Buffer.concat([cipher.update(dek), cipher.final()])
          const wrapTag = cipher.getAuthTag()
          dek.fill(0)
          tx.prepare(`
            UPDATE gate1_credentials SET wrapped_dek=?,wrap_iv=?,wrap_tag=?,key_version=?,updated_at=?
            WHERE domain=? AND tenant_id=? AND runtime_id=? AND credential_ref=?
          `).run(wrappedDek, wrapIv, wrapTag, next.version, new Date().toISOString(),
            row.domain, row.tenant_id, row.runtime_id, row.credential_ref)
        }
      })
      return next.version
    } catch (error) {
      await this.keyProvider.restore(previousState)
      throw new Error(`credential-key-rotation-failed:${error instanceof Error ? error.message : String(error)}`)
    }
  }

  auditEvents() {
    return this.storage.prepare('SELECT * FROM gate1_credential_audit ORDER BY seq').all()
  }

  close() {
    this.storage.close()
  }
}

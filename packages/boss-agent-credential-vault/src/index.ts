import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { canonicalize } from '@boss-agent/contracts'
import { BossAgentStorage } from '@boss-agent/storage'

export type CredentialDomain = 'data-source' | 'harness-bridge'

export interface CredentialBinding {
  readonly domain: CredentialDomain
  readonly tenantId: string
  readonly runtimeId: string
  readonly credentialRef: string
  readonly runtimeGeneration: string
  readonly authority: string
  readonly profileVersion: string
  readonly harnessCommit: string
}

export interface WrappedDataKey {
  readonly keyId: string
  readonly wrappedKey: Uint8Array
}

export interface MasterKeyProvider {
  currentKeyId(): Promise<string>
  wrapKey(plaintextKey: Uint8Array, context: string): Promise<WrappedDataKey>
  unwrapKey(wrapped: WrappedDataKey, context: string): Promise<Uint8Array>
}

export interface CredentialCaller {
  readonly service: 'connector-executor' | 'runtime-gateway' | 'credential-admin'
  readonly tenantId: string
  readonly runtimeId: string
}

interface CredentialRow {
  domain: CredentialDomain
  tenant_id: string
  runtime_id: string
  credential_ref: string
  runtime_generation: string
  authority: string
  profile_version: string
  harness_commit: string
  ciphertext: Uint8Array
  iv: Uint8Array
  auth_tag: Uint8Array
  wrapped_dek: Uint8Array
  key_id: string
  status: 'active' | 'revoked'
  version: number
  created_at: string
  updated_at: string
}

const CALLER_DOMAINS: Record<CredentialCaller['service'], CredentialDomain | 'admin'> = {
  'connector-executor': 'data-source',
  'runtime-gateway': 'harness-bridge',
  'credential-admin': 'admin',
}

export class CredentialVault {
  private constructor(
    private readonly storage: BossAgentStorage,
    private readonly keys: MasterKeyProvider,
    private readonly expectedDomain: CredentialDomain,
    private readonly now: () => Date,
  ) {}

  static open(
    dbPath: string,
    keys: MasterKeyProvider,
    expectedDomain: CredentialDomain,
    options: { now?: () => Date } = {},
  ): CredentialVault {
    const storage = BossAgentStorage.open(dbPath)
    storage.exec(`
      CREATE TABLE IF NOT EXISTS boss_agent_credentials (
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
        key_id TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('active','revoked')),
        version INTEGER NOT NULL CHECK (version > 0),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (domain,tenant_id,runtime_id,credential_ref)
      );
      CREATE TABLE IF NOT EXISTS boss_agent_credential_audit (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        event TEXT NOT NULL,
        outcome TEXT NOT NULL CHECK (outcome IN ('allowed','denied')),
        domain TEXT NOT NULL,
        tenant_id TEXT NOT NULL,
        runtime_id TEXT NOT NULL,
        credential_ref TEXT NOT NULL,
        caller_service TEXT NOT NULL,
        reason TEXT,
        created_at TEXT NOT NULL
      );
    `)
    return new CredentialVault(storage, keys, expectedDomain, options.now ?? (() => new Date()))
  }

  async put(binding: CredentialBinding, secret: string): Promise<{ credentialRef: string; version: number }> {
    this.assertBinding(binding)
    assertSecret(secret)
    if (this.select(binding)) throw new Error('credential-already-exists')
    const encrypted = await this.encrypt(binding, secret)
    const timestamp = this.now().toISOString()
    this.storage.transaction((tx) => {
      tx.prepare(
        `INSERT INTO boss_agent_credentials
          (domain,tenant_id,runtime_id,credential_ref,runtime_generation,authority,profile_version,
           harness_commit,ciphertext,iv,auth_tag,wrapped_dek,key_id,status,version,created_at,updated_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,'active',1,?,?)`,
      ).run(
        binding.domain, binding.tenantId, binding.runtimeId, binding.credentialRef,
        binding.runtimeGeneration, binding.authority, binding.profileVersion, binding.harnessCommit,
        encrypted.ciphertext, encrypted.iv, encrypted.authTag, encrypted.wrappedKey,
        encrypted.keyId, timestamp, timestamp,
      )
      this.audit(tx, 'put', 'allowed', binding, 'credential-admin', null)
    })
    return { credentialRef: binding.credentialRef, version: 1 }
  }

  async rotateCredential(binding: CredentialBinding, secret: string): Promise<{ credentialRef: string; version: number }> {
    this.assertBinding(binding)
    assertSecret(secret)
    const existing = this.requireRow(binding)
    const encrypted = await this.encrypt(binding, secret)
    const version = existing.version + 1
    this.storage.transaction((tx) => {
      const changed = tx.prepare(
        `UPDATE boss_agent_credentials
         SET ciphertext=?,iv=?,auth_tag=?,wrapped_dek=?,key_id=?,runtime_generation=?,authority=?,
           profile_version=?,harness_commit=?,status='active',version=?,updated_at=?
         WHERE domain=? AND tenant_id=? AND runtime_id=? AND credential_ref=? AND version=?`,
      ).run(
        encrypted.ciphertext, encrypted.iv, encrypted.authTag, encrypted.wrappedKey, encrypted.keyId,
        binding.runtimeGeneration, binding.authority, binding.profileVersion, binding.harnessCommit,
        version, this.now().toISOString(), binding.domain, binding.tenantId, binding.runtimeId,
        binding.credentialRef, existing.version,
      )
      if (changed.changes !== 1) throw new Error('credential-rotation-conflict')
      this.audit(tx, 'rotate', 'allowed', binding, 'credential-admin', null)
    })
    return { credentialRef: binding.credentialRef, version }
  }

  async get(binding: CredentialBinding, caller: CredentialCaller): Promise<string> {
    try {
      this.assertBinding(binding)
      this.assertCaller(binding, caller)
      const row = this.requireRow(binding)
      if (row.status !== 'active') throw new Error('credential-not-available')
      this.assertBindingMatchesRow(binding, row)
      const secret = await this.decrypt(row)
      this.storage.transaction((tx) => this.audit(tx, 'get', 'allowed', binding, caller.service, null))
      return secret
    } catch (error) {
      const reason = error instanceof Error ? error.message : 'credential-read-denied'
      this.storage.transaction((tx) => this.audit(tx, 'get', 'denied', binding, caller.service, reason))
      throw error
    }
  }

  revoke(binding: CredentialBinding): boolean {
    this.assertBinding(binding)
    const result = this.storage.transaction((tx) => {
      const changed = tx.prepare(
        `UPDATE boss_agent_credentials SET status='revoked',updated_at=?
         WHERE domain=? AND tenant_id=? AND runtime_id=? AND credential_ref=? AND status='active'`,
      ).run(
        this.now().toISOString(), binding.domain, binding.tenantId, binding.runtimeId, binding.credentialRef,
      )
      this.audit(
        tx,
        'revoke',
        changed.changes === 1 ? 'allowed' : 'denied',
        binding,
        'credential-admin',
        changed.changes === 1 ? null : 'credential-not-available',
      )
      return changed.changes === 1
    })
    return result
  }

  purgeRevoked(binding: CredentialBinding): boolean {
    this.assertBinding(binding)
    return this.storage.transaction((tx) => {
      const changed = tx.prepare(
        `DELETE FROM boss_agent_credentials
         WHERE domain=? AND tenant_id=? AND runtime_id=? AND credential_ref=? AND status='revoked'`,
      ).run(binding.domain, binding.tenantId, binding.runtimeId, binding.credentialRef)
      this.audit(
        tx,
        'purge',
        changed.changes === 1 ? 'allowed' : 'denied',
        binding,
        'credential-admin',
        changed.changes === 1 ? null : 'credential-not-revoked',
      )
      return changed.changes === 1
    })
  }

  async rewrapActiveKeys(): Promise<string> {
    const currentKeyId = await this.keys.currentKeyId()
    const rows = this.storage.prepare<CredentialRow>(
      "SELECT * FROM boss_agent_credentials WHERE status='active'",
    ).all()
    const rewrapped: Array<{ row: CredentialRow; wrappedKey: Uint8Array; keyId: string }> = []
    for (const row of rows) {
      const binding = bindingFromRow(row)
      const plaintext = await this.keys.unwrapKey(
        { keyId: row.key_id, wrappedKey: row.wrapped_dek },
        wrapContext(binding),
      )
      try {
        const wrapped = await this.keys.wrapKey(plaintext, wrapContext(binding))
        rewrapped.push({ row, wrappedKey: wrapped.wrappedKey, keyId: wrapped.keyId })
      } finally {
        plaintext.fill(0)
      }
    }
    this.storage.transaction((tx) => {
      for (const item of rewrapped) {
        tx.prepare(
          `UPDATE boss_agent_credentials SET wrapped_dek=?,key_id=?,updated_at=?
           WHERE domain=? AND tenant_id=? AND runtime_id=? AND credential_ref=? AND version=?`,
        ).run(
          item.wrappedKey, item.keyId, this.now().toISOString(), item.row.domain,
          item.row.tenant_id, item.row.runtime_id, item.row.credential_ref, item.row.version,
        )
      }
    })
    return currentKeyId
  }

  auditEvents(): readonly Record<string, unknown>[] {
    return this.storage.prepare<Record<string, unknown>>(
      'SELECT * FROM boss_agent_credential_audit ORDER BY seq',
    ).all()
  }

  close(): void {
    this.storage.close()
  }

  private async encrypt(binding: CredentialBinding, secret: string): Promise<{
    ciphertext: Uint8Array
    iv: Uint8Array
    authTag: Uint8Array
    wrappedKey: Uint8Array
    keyId: string
  }> {
    const plaintextKey = randomBytes(32)
    const plaintextSecret = Buffer.from(secret, 'utf8')
    try {
      const iv = randomBytes(12)
      const cipher = createCipheriv('aes-256-gcm', plaintextKey, iv)
      cipher.setAAD(Buffer.from(bindingAad(binding)))
      const ciphertext = Buffer.concat([cipher.update(plaintextSecret), cipher.final()])
      const wrapped = await this.keys.wrapKey(plaintextKey, wrapContext(binding))
      return {
        ciphertext,
        iv,
        authTag: cipher.getAuthTag(),
        wrappedKey: wrapped.wrappedKey,
        keyId: wrapped.keyId,
      }
    } finally {
      plaintextKey.fill(0)
      plaintextSecret.fill(0)
    }
  }

  private async decrypt(row: CredentialRow): Promise<string> {
    const binding = bindingFromRow(row)
    const plaintextKey = await this.keys.unwrapKey(
      { keyId: row.key_id, wrappedKey: row.wrapped_dek },
      wrapContext(binding),
    )
    try {
      const decipher = createDecipheriv('aes-256-gcm', plaintextKey, row.iv)
      decipher.setAAD(Buffer.from(bindingAad(binding)))
      decipher.setAuthTag(row.auth_tag)
      return Buffer.concat([decipher.update(row.ciphertext), decipher.final()]).toString('utf8')
    } catch {
      throw new Error('credential-authentication-failed')
    } finally {
      plaintextKey.fill(0)
    }
  }

  private assertBinding(binding: CredentialBinding): void {
    if (binding.domain !== this.expectedDomain) throw new Error('credential-vault-domain-denied')
    for (const value of Object.values(binding)) {
      if (typeof value !== 'string' || value.length === 0 || value.length > 512) {
        throw new Error('credential-binding-invalid')
      }
    }
  }

  private assertCaller(binding: CredentialBinding, caller: CredentialCaller): void {
    if (CALLER_DOMAINS[caller.service] !== binding.domain) throw new Error('credential-cross-domain-denied')
    if (caller.tenantId !== binding.tenantId || caller.runtimeId !== binding.runtimeId) {
      throw new Error('credential-caller-scope-denied')
    }
  }

  private assertBindingMatchesRow(binding: CredentialBinding, row: CredentialRow): void {
    if (
      row.runtime_generation !== binding.runtimeGeneration
      || row.authority !== binding.authority
      || row.profile_version !== binding.profileVersion
      || row.harness_commit !== binding.harnessCommit
    ) {
      throw new Error('credential-binding-mismatch')
    }
  }

  private select(binding: CredentialBinding): CredentialRow | undefined {
    return this.storage.prepare<CredentialRow>(
      `SELECT * FROM boss_agent_credentials
       WHERE domain=? AND tenant_id=? AND runtime_id=? AND credential_ref=?`,
    ).get(binding.domain, binding.tenantId, binding.runtimeId, binding.credentialRef)
  }

  private requireRow(binding: CredentialBinding): CredentialRow {
    const row = this.select(binding)
    if (!row) throw new Error('credential-not-available')
    return row
  }

  private audit(
    tx: Pick<BossAgentStorage, 'prepare'>,
    event: string,
    outcome: 'allowed' | 'denied',
    binding: CredentialBinding,
    callerService: string,
    reason: string | null,
  ): void {
    tx.prepare(
      `INSERT INTO boss_agent_credential_audit
        (event,outcome,domain,tenant_id,runtime_id,credential_ref,caller_service,reason,created_at)
       VALUES (?,?,?,?,?,?,?,?,?)`,
    ).run(
      event, outcome, binding.domain, binding.tenantId, binding.runtimeId,
      binding.credentialRef, callerService, reason, this.now().toISOString(),
    )
  }
}

function bindingAad(binding: CredentialBinding): string {
  return canonicalize(binding)
}

function wrapContext(binding: CredentialBinding): string {
  return canonicalize({
    domain: binding.domain,
    tenantId: binding.tenantId,
    runtimeId: binding.runtimeId,
    credentialRef: binding.credentialRef,
  })
}

function bindingFromRow(row: CredentialRow): CredentialBinding {
  return {
    domain: row.domain,
    tenantId: row.tenant_id,
    runtimeId: row.runtime_id,
    credentialRef: row.credential_ref,
    runtimeGeneration: row.runtime_generation,
    authority: row.authority,
    profileVersion: row.profile_version,
    harnessCommit: row.harness_commit,
  }
}

function assertSecret(secret: string): void {
  if (typeof secret !== 'string' || secret.length === 0 || Buffer.byteLength(secret, 'utf8') > 65_536) {
    throw new Error('credential-secret-invalid')
  }
}

import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { CredentialVault, type CredentialBinding } from '@boss-agent/credential-vault'
import { FakeKms } from '../helpers/fake-kms.js'

const directories: string[] = []
const vaults: CredentialVault[] = []

afterEach(() => {
  while (vaults.length) vaults.pop()!.close()
  while (directories.length) rmSync(directories.pop()!, { recursive: true, force: true })
})

function fixture(domain: 'data-source' | 'harness-bridge' = 'harness-bridge') {
  const directory = mkdtempSync(join(tmpdir(), 'boss-agent-vault-'))
  directories.push(directory)
  const keys = new FakeKms()
  const path = join(directory, 'credentials.db')
  const vault = CredentialVault.open(path, keys, domain)
  vaults.push(vault)
  const binding: CredentialBinding = {
    domain,
    tenantId: 'tenant-a',
    runtimeId: 'runtime-a',
    credentialRef: 'credential-a',
    runtimeGeneration: 'generation-a',
    authority: '127.0.0.1:3000',
    profileVersion: 'profile-a',
    harnessCommit: '46a7f68',
  }
  return { directory, path, keys, vault, binding }
}

function caller(binding: CredentialBinding) {
  return {
    service: binding.domain === 'harness-bridge' ? 'runtime-gateway' as const : 'connector-executor' as const,
    tenantId: binding.tenantId,
    runtimeId: binding.runtimeId,
  }
}

describe('CredentialVault', () => {
  it('stores ciphertext only and enforces domain, tenant, runtime and generation ACLs', async () => {
    const { path, vault, binding } = fixture()
    const canary = 'synthetic-credential-canary'
    await vault.put(binding, canary)
    expect(await vault.get(binding, caller(binding))).toBe(canary)
    expect(readFileSync(path, 'utf8')).not.toContain(canary)
    await expect(vault.get(binding, {
      service: 'connector-executor',
      tenantId: binding.tenantId,
      runtimeId: binding.runtimeId,
    })).rejects.toThrow('credential-cross-domain-denied')
    await expect(vault.get(binding, { ...caller(binding), tenantId: 'tenant-b' }))
      .rejects.toThrow('credential-caller-scope-denied')
    await expect(vault.get({ ...binding, runtimeGeneration: 'old' }, caller(binding)))
      .rejects.toThrow('credential-binding-mismatch')
    expect(vault.auditEvents().filter((event) => event.outcome === 'denied')).toHaveLength(3)
    expect(JSON.stringify(vault.auditEvents())).not.toContain(canary)
  })

  it('fails closed on tampering, revocation and purge', async () => {
    const { path, vault, binding } = fixture()
    await vault.put(binding, 'secret')
    const db = new DatabaseSync(path)
    db.prepare('UPDATE boss_agent_credentials SET ciphertext=? WHERE credential_ref=?').run(Buffer.from('tampered'), binding.credentialRef)
    db.close()
    await expect(vault.get(binding, caller(binding))).rejects.toThrow('credential-authentication-failed')
    await vault.rotateCredential(binding, 'secret-2')
    expect(vault.revoke(binding)).toBe(true)
    await expect(vault.get(binding, caller(binding))).rejects.toThrow('credential-not-available')
    expect(vault.purgeRevoked(binding)).toBe(true)
    await expect(vault.get(binding, caller(binding))).rejects.toThrow('credential-not-available')
  })

  it('rewraps DEKs after KMS rotation and survives reopen', async () => {
    const { path, keys, vault, binding } = fixture()
    await vault.put(binding, 'secret')
    keys.rotate()
    expect(await vault.rewrapActiveKeys()).toBe('key-2')
    expect(await vault.get(binding, caller(binding))).toBe('secret')
    vault.close()
    vaults.pop()
    const reopened = CredentialVault.open(path, keys, binding.domain)
    vaults.push(reopened)
    expect(await reopened.get(binding, caller(binding))).toBe('secret')
  })

  it('rotates a Harness cookie onto a new generation and fences the old binding', async () => {
    const { vault, binding } = fixture()
    await vault.put(binding, 'cookie-generation-1')
    const next = { ...binding, runtimeGeneration: 'generation-2', authority: '127.0.0.1:3001' }
    await vault.rotateCredential(next, 'cookie-generation-2')
    expect(await vault.get(next, caller(next))).toBe('cookie-generation-2')
    await expect(vault.get(binding, caller(binding))).rejects.toThrow('credential-binding-mismatch')
  })

  it('keeps data-source and Harness vaults and keys independent', async () => {
    const harness = fixture('harness-bridge')
    const data = fixture('data-source')
    const dataBinding = { ...data.binding, credentialRef: 'shared-ref' }
    await expect(harness.vault.put(dataBinding, 'secret')).rejects.toThrow('credential-vault-domain-denied')
    await data.vault.put(dataBinding, 'data-secret')
    expect(await data.vault.get(dataBinding, caller(dataBinding))).toBe('data-secret')
    await expect(harness.vault.get(dataBinding, caller(dataBinding)))
      .rejects.toThrow('credential-vault-domain-denied')
  })

  it('does not partially rewrite credentials when rewrapping fails', async () => {
    const { path, keys, vault, binding } = fixture()
    await vault.put(binding, 'secret')
    const beforeDb = new DatabaseSync(path)
    const before = beforeDb.prepare('SELECT key_id,wrapped_dek FROM boss_agent_credentials').get()
    beforeDb.close()
    const db = new DatabaseSync(path)
    db.prepare('UPDATE boss_agent_credentials SET wrapped_dek=? WHERE credential_ref=?')
      .run(Buffer.from('tampered-wrapped-key'), binding.credentialRef)
    db.close()
    keys.rotate()
    await expect(vault.rewrapActiveKeys()).rejects.toThrow()
    const afterDb = new DatabaseSync(path)
    const after = afterDb.prepare('SELECT key_id,wrapped_dek FROM boss_agent_credentials').get()
    afterDb.close()
    expect(after).not.toEqual(before)
    expect((after as { key_id: string }).key_id).toBe('key-1')
  })
})

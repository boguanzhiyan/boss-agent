import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { FileMasterKeyProvider, Gate1CredentialVault } from '../../scripts/lib/gate1-credential-store.mjs'

const directories: string[] = []

afterEach(async () => {
  await Promise.all(directories.splice(0).map(path => rm(path, { recursive: true, force: true })))
})

async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), 'boss-agent-gate1-vault-'))
  directories.push(directory)
  const keys = await FileMasterKeyProvider.create(join(directory, 'kms', 'master.json'))
  const vault = Gate1CredentialVault.open(join(directory, 'gate1.db'), keys, 'harness-bridge')
  const binding = {
    domain: 'harness-bridge',
    tenantId: 'tenant-a',
    runtimeId: 'runtime-a',
    credentialRef: 'cred-a',
    runtimeGeneration: 'generation-a',
    authority: '127.0.0.1:3000',
    profileVersion: 'profile-a',
    harnessCommit: '46a7f68',
  }
  return { directory, keys, vault, binding }
}

describe('Gate 1 encrypted credential vault', () => {
  it('stores only ciphertext and enforces caller, tenant, runtime and domain ACLs', async () => {
    const { directory, vault, binding } = await fixture()
    const canary = 'gate1-cookie-secret-canary'
    vault.put(binding, canary)
    expect(vault.get(binding, { service: 'boss-agent-gateway', tenantId: 'tenant-a', runtimeId: 'runtime-a' })).toBe(canary)
    expect(await readFile(join(directory, 'gate1.db'), 'utf8')).not.toContain(canary)
    expect(() => vault.get(binding, { service: 'connector-executor', tenantId: 'tenant-a', runtimeId: 'runtime-a' }))
      .toThrow('credential-cross-domain-denied')
    expect(() => vault.get(binding, { service: 'boss-agent-gateway', tenantId: 'tenant-b', runtimeId: 'runtime-a' }))
      .toThrow('credential-caller-scope-denied')
    expect(() => vault.get({ ...binding, runtimeGeneration: 'old' }, { service: 'boss-agent-gateway', tenantId: 'tenant-a', runtimeId: 'runtime-a' }))
      .toThrow('credential-binding-mismatch')
    expect(vault.auditEvents().filter((event: { outcome: string }) => event.outcome === 'denied')).toHaveLength(3)
    expect(JSON.stringify(vault.auditEvents())).not.toContain(canary)
    vault.close()
  })

  it('fails closed on ciphertext tampering, revocation and purge', async () => {
    const { vault, binding } = await fixture()
    vault.put(binding, 'secret')
    vault.storage.prepare('UPDATE gate1_credentials SET ciphertext=? WHERE credential_ref=?').run(Buffer.from('tampered'), binding.credentialRef)
    expect(() => vault.get(binding, { service: 'boss-agent-gateway', tenantId: 'tenant-a', runtimeId: 'runtime-a' })).toThrow()
    vault.put(binding, 'secret-2')
    expect(vault.revoke(binding)).toBe(true)
    expect(() => vault.get(binding, { service: 'boss-agent-gateway', tenantId: 'tenant-a', runtimeId: 'runtime-a' }))
      .toThrow('credential-not-available')
    expect(vault.purgeRevoked(binding)).toBe(true)
    expect(vault.row(binding)).toBeUndefined()
    vault.close()
  })

  it('reunwraps DEKs on master rotation and survives gateway process reopen', async () => {
    const { directory, vault, binding } = await fixture()
    vault.put(binding, 'secret')
    await vault.rotateMasterKey()
    expect(vault.row(binding).key_version).toBe(2)
    expect(vault.get(binding, { service: 'boss-agent-gateway', tenantId: 'tenant-a', runtimeId: 'runtime-a' })).toBe('secret')
    vault.close()
    const reopenedKeys = await FileMasterKeyProvider.create(join(directory, 'kms', 'master.json'))
    const reopened = Gate1CredentialVault.open(join(directory, 'gate1.db'), reopenedKeys, 'harness-bridge')
    expect(reopened.get(binding, { service: 'boss-agent-gateway', tenantId: 'tenant-a', runtimeId: 'runtime-a' })).toBe('secret')
    reopened.close()
  })

  it('uses independent vaults and keys for data-source and Harness credentials', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'boss-agent-gate1-domains-'))
    directories.push(directory)
    const harnessKeys = await FileMasterKeyProvider.create(join(directory, 'harness-kms', 'master.json'))
    const dataKeys = await FileMasterKeyProvider.create(join(directory, 'data-kms', 'master.json'))
    expect(harnessKeys.current().key.equals(dataKeys.current().key)).toBe(false)
    const harness = Gate1CredentialVault.open(join(directory, 'harness.db'), harnessKeys, 'harness-bridge')
    const data = Gate1CredentialVault.open(join(directory, 'data.db'), dataKeys, 'data-source')
    const binding = {
      domain: 'harness-bridge', tenantId: 'tenant-a', runtimeId: 'runtime-a', credentialRef: 'shared-ref',
      runtimeGeneration: 'generation-a', authority: '127.0.0.1:3000', profileVersion: 'profile-a', harnessCommit: '46a7f68',
    }
    expect(() => data.put(binding, 'secret')).toThrow('credential-vault-domain-denied')
    const dataBinding = { ...binding, domain: 'data-source' }
    data.put(dataBinding, 'data-secret')
    expect(data.get(dataBinding, { service: 'connector-executor', tenantId: 'tenant-a', runtimeId: 'runtime-a' })).toBe('data-secret')
    expect(() => harness.get(dataBinding, { service: 'connector-executor', tenantId: 'tenant-a', runtimeId: 'runtime-a' }))
      .toThrow('credential-vault-domain-denied')
    harness.close()
    data.close()
  })

  it('restores the previous master key state when rewrapping fails', async () => {
    const { vault, binding } = await fixture()
    vault.put(binding, 'secret')
    const wrappedDek = vault.row(binding).wrapped_dek
    vault.storage.prepare('UPDATE gate1_credentials SET wrapped_dek=? WHERE credential_ref=?')
      .run(Buffer.from('tampered-wrapped-dek'), binding.credentialRef)
    await expect(vault.rotateMasterKey()).rejects.toThrow('credential-key-rotation-failed')
    expect(vault.keyProvider.current().version).toBe(1)
    vault.storage.prepare('UPDATE gate1_credentials SET wrapped_dek=? WHERE credential_ref=?')
      .run(wrappedDek, binding.credentialRef)
    expect(vault.get(binding, { service: 'boss-agent-gateway', tenantId: 'tenant-a', runtimeId: 'runtime-a' })).toBe('secret')
    vault.close()
  })
})

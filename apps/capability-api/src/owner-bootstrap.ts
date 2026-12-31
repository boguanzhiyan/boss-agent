import { randomUUID } from 'node:crypto'
import { request } from 'node:http'
import { mkdir, rename, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { CredentialVault, type MasterKeyProvider } from '@boss-agent/credential-vault'
import { OwnerService } from '@boss-agent/owner-web'
import { BossAgentStorage } from '@boss-agent/storage'
import { loadMigrations } from '@boss-agent/storage/migrations'
import {
  OWNER_HARNESS_COMMIT,
  ownerLoopbackAuthority,
  type OwnerRuntimeDescriptor,
  type OwnerWebConfig,
} from './owner-config.js'

export async function bootstrapHarnessRuntime(
  config: OwnerWebConfig,
  keys: MasterKeyProvider,
  launchUrlInput: string,
): Promise<OwnerRuntimeDescriptor> {
  const launchUrl = new URL(launchUrlInput)
  const authority = ownerLoopbackAuthority(launchUrl.host)
  if (launchUrl.protocol !== 'http:' || !launchUrl.searchParams.get('token')) {
    throw new Error('harness-launch-url-invalid')
  }
  const cookie = await exchangeToken(launchUrl, authority)
  const descriptor: OwnerRuntimeDescriptor = {
    home: config.harnessHome,
    authority,
    runtimeGeneration: randomUUID(),
    profileVersion: config.profileVersion,
    harnessCommit: OWNER_HARNESS_COMMIT,
    runtimeId: config.runtimeId,
    credentialTenantId: config.credentialTenantId,
    credentialRef: `runtime:${config.runtimeId}:bridge`,
  }
  const vault = CredentialVault.open(config.harnessCredentialDbPath, keys, 'harness-bridge')
  try {
    const binding = {
      domain: 'harness-bridge' as const,
      tenantId: descriptor.credentialTenantId,
      runtimeId: descriptor.runtimeId,
      credentialRef: descriptor.credentialRef,
      runtimeGeneration: descriptor.runtimeGeneration,
      authority: descriptor.authority,
      profileVersion: descriptor.profileVersion,
      harnessCommit: descriptor.harnessCommit,
    }
    try {
      await vault.put(binding, cookie)
    } catch (error) {
      if (!(error instanceof Error) || error.message !== 'credential-already-exists') throw error
      await vault.rotateCredential(binding, cookie)
    }
    await mkdir(dirname(config.runtimeFilePath), { recursive: true })
    const temporary = join(dirname(config.runtimeFilePath), `.${randomUUID()}.tmp`)
    await writeFile(temporary, `${JSON.stringify(descriptor, null, 2)}\n`, { mode: 0o600, flag: 'wx' })
    await rename(temporary, config.runtimeFilePath)
    return descriptor
  } finally {
    vault.close()
  }
}

export function initializeOwner(config: OwnerWebConfig, tenantId: string, userId: string): string {
  const storage = BossAgentStorage.open(config.businessDbPath)
  try {
    storage.runMigrations(loadMigrations(config.migrationsDir))
    return new OwnerService(storage).initializeOwner(tenantId, userId).initialPassword
  } finally {
    storage.close()
  }
}

async function exchangeToken(launchUrl: URL, authority: string): Promise<string> {
  try {
    const response = await new Promise<{ status: number; setCookie?: string }>((resolve, reject) => {
      const req = request({
        hostname: launchUrl.hostname,
        port: Number(launchUrl.port),
        method: 'GET',
        path: `${launchUrl.pathname}${launchUrl.search}`,
        headers: { host: authority },
      }, (incoming) => {
        incoming.resume()
        const header = incoming.headers['set-cookie']
        incoming.on('end', () => resolve({
          status: incoming.statusCode ?? 0,
          setCookie: Array.isArray(header) ? header[0] : header,
        }))
      })
      req.setTimeout(10_000, () => req.destroy(new Error('harness-token-exchange-timeout')))
      req.once('error', reject)
      req.end()
    })
    if (response.status !== 303 || !response.setCookie) throw new Error('harness-token-exchange-failed')
    return response.setCookie.split(';', 1)[0]!
  } catch {
    throw new Error('harness-token-exchange-failed')
  }
}

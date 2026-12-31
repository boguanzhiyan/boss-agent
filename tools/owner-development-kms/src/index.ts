import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute } from 'node:path'
import type { MasterKeyProvider, WrappedDataKey } from '@boss-agent/credential-vault'

interface KeyFile {
  active: string
  keys: Record<string, string>
}

export async function createMasterKeyProvider(): Promise<MasterKeyProvider> {
  if (process.env.BOSS_AGENT_OPERATION_MODE !== 'development') throw new Error('owner-development-kms-denied')
  const path = process.env.BOSS_AGENT_OWNER_DEVELOPMENT_KEY_PATH
  if (!path || !isAbsolute(path)) throw new Error('BOSS_AGENT_OWNER_DEVELOPMENT_KEY_PATH-required')
  return new DevelopmentMasterKeyProvider(load(path))
}

class DevelopmentMasterKeyProvider implements MasterKeyProvider {
  private readonly keys = new Map<string, Buffer>()

  constructor(private readonly file: KeyFile) {
    for (const [id, value] of Object.entries(file.keys)) this.keys.set(id, Buffer.from(value, 'base64'))
  }

  async currentKeyId(): Promise<string> {
    return this.file.active
  }

  async wrapKey(plaintextKey: Uint8Array, context: string): Promise<WrappedDataKey> {
    const iv = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', this.keys.get(this.file.active)!, iv)
    cipher.setAAD(Buffer.from(context))
    return {
      keyId: this.file.active,
      wrappedKey: Buffer.concat([cipher.update(plaintextKey), cipher.final(), cipher.getAuthTag(), iv]),
    }
  }

  async unwrapKey(wrapped: WrappedDataKey, context: string): Promise<Uint8Array> {
    const key = this.keys.get(wrapped.keyId)
    if (!key) throw new Error('kms-key-unavailable')
    const bytes = Buffer.from(wrapped.wrappedKey)
    const decipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(-12))
    decipher.setAAD(Buffer.from(context))
    decipher.setAuthTag(bytes.subarray(-28, -12))
    return Buffer.concat([decipher.update(bytes.subarray(0, -28)), decipher.final()])
  }
}

function load(path: string): KeyFile {
  try {
    const file = JSON.parse(readFileSync(path, 'utf8')) as KeyFile
    if (!file.active || !file.keys[file.active]) throw new Error('owner-development-key-invalid')
    return file
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    const file: KeyFile = { active: 'development-key-1', keys: { 'development-key-1': randomBytes(32).toString('base64') } }
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, `${JSON.stringify(file, null, 2)}\n`, { mode: 0o600, flag: 'wx' })
    return file
  }
}

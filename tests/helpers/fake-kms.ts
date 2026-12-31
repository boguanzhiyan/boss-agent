import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import type { MasterKeyProvider, WrappedDataKey } from '@boss-agent/credential-vault'

export class FakeKms implements MasterKeyProvider {
  private readonly keys = new Map<string, Buffer>()
  private active = 'key-1'

  constructor() {
    this.keys.set(this.active, randomBytes(32))
  }

  async currentKeyId(): Promise<string> {
    return this.active
  }

  rotate(): void {
    this.active = `key-${this.keys.size + 1}`
    this.keys.set(this.active, randomBytes(32))
  }

  async wrapKey(plaintextKey: Uint8Array, context: string): Promise<WrappedDataKey> {
    const iv = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', this.keys.get(this.active)!, iv)
    cipher.setAAD(Buffer.from(context))
    const encrypted = Buffer.concat([cipher.update(plaintextKey), cipher.final(), cipher.getAuthTag(), iv])
    return { keyId: this.active, wrappedKey: encrypted }
  }

  async unwrapKey(wrapped: WrappedDataKey, context: string): Promise<Uint8Array> {
    const key = this.keys.get(wrapped.keyId)
    if (!key) throw new Error('kms-key-unavailable')
    const bytes = Buffer.from(wrapped.wrappedKey)
    const ciphertext = bytes.subarray(0, -28)
    const tag = bytes.subarray(-28, -12)
    const iv = bytes.subarray(-12)
    const decipher = createDecipheriv('aes-256-gcm', key, iv)
    decipher.setAAD(Buffer.from(context))
    decipher.setAuthTag(tag)
    return Buffer.concat([decipher.update(ciphertext), decipher.final()])
  }
}

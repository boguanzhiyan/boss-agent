import { createServer, type Server } from 'node:http'
import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import {
  kmsGovernance,
  loadOwnerWebConfig,
  readOwnerRuntimeDescriptor,
  type OwnerWebConfig,
} from '@boss-agent/capability-api/lib/owner-config.js'
import { assertKmsGovernance, composeOwnerWeb } from '@boss-agent/capability-api/lib/owner-composition.js'
import { bootstrapHarnessRuntime, initializeOwner } from '@boss-agent/capability-api/lib/owner-bootstrap.js'
import { createMasterKeyProvider } from '../../tools/owner-development-kms/lib/index.js'

const migrationsDir = fileURLToPath(new URL('../../storage/migrations/', import.meta.url))
const directories: string[] = []
const servers: Server[] = []

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))))
  while (directories.length) rmSync(directories.pop()!, { recursive: true, force: true })
  delete process.env.BOSS_AGENT_OWNER_DEVELOPMENT_KEY_PATH
  delete process.env.BOSS_AGENT_OPERATION_MODE
})

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), 'boss-agent-owner-composition-'))
  directories.push(directory)
  const env = {
    BOSS_AGENT_OPERATION_MODE: 'development',
    BOSS_AGENT_OWNER_PORT: '0',
    BOSS_AGENT_OWNER_BUSINESS_DB: join(directory, 'owner.db'),
    BOSS_AGENT_OWNER_DATA_CREDENTIAL_DB: join(directory, 'data-credentials.db'),
    BOSS_AGENT_OWNER_HARNESS_CREDENTIAL_DB: join(directory, 'harness-credentials.db'),
    BOSS_AGENT_OWNER_KMS_MODULE: join(directory, 'kms-adapter.js'),
    BOSS_AGENT_OWNER_RUNTIME_FILE: join(directory, 'runtime.json'),
    BOSS_AGENT_OWNER_HARNESS_HOME: join(directory, 'SharedRuntimeHome'),
    BOSS_AGENT_OWNER_SQLITE_ROOTS: JSON.stringify([directory]),
    BOSS_AGENT_OWNER_DEVELOPMENT_KEY_PATH: join(directory, 'development-kms.json'),
  }
  const config = loadOwnerWebConfig(env, { defaultMigrationsDir: migrationsDir })
  process.env.BOSS_AGENT_OPERATION_MODE = 'development'
  process.env.BOSS_AGENT_OWNER_DEVELOPMENT_KEY_PATH = env.BOSS_AGENT_OWNER_DEVELOPMENT_KEY_PATH
  return { directory, env, config }
}

async function harnessServer() {
  const cookie = 'dsh-auth-test=synthetic-runtime-cookie'
  const server = createServer((request, response) => {
    if (request.url?.startsWith('/?token=')) {
      response.writeHead(303, { 'set-cookie': `${cookie}; HttpOnly; SameSite=Strict; Path=/`, location: '/' })
      response.end()
      return
    }
    if (request.url === '/api/agentPresets/list' && request.headers.cookie === cookie) {
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({
        result: { ok: true, value: { presets: [{ id: 'owner-stable', isDefault: true }] } },
      }))
      return
    }
    response.writeHead(401, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ error: { code: 'denied' } }))
  })
  servers.push(server)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as { port: number }).port
  return { launchUrl: `http://127.0.0.1:${port}/?token=synthetic-one-time-token`, cookie }
}

describe('Owner Web production composition', () => {
  it('rejects production launch and unsafe acceptance configuration', () => {
    const { env } = fixture()
    expect(() => loadOwnerWebConfig({ ...env, BOSS_AGENT_OPERATION_MODE: 'production' }, { defaultMigrationsDir: migrationsDir }))
      .toThrow('owner-production-launch-not-approved')
    expect(() => loadOwnerWebConfig({
      ...env, BOSS_AGENT_OPERATION_MODE: 'skeleton-acceptance', BOSS_AGENT_OWNER_SECURE_COOKIE: 'false',
    }, { defaultMigrationsDir: migrationsDir })).toThrow('owner-secure-cookie-required')
    expect(() => loadOwnerWebConfig({
      ...env, BOSS_AGENT_OPERATION_MODE: 'skeleton-acceptance', BOSS_AGENT_OWNER_SECURE_COOKIE: 'true',
      BOSS_AGENT_OWNER_ALLOW_PRIVATE_HTTP: 'true',
    }, { defaultMigrationsDir: migrationsDir })).toThrow('owner-private-http-not-allowed')
  })

  it('exchanges one-time tokens without persistence and restores credentials across process-style reopen', async () => {
    const harness = await harnessServer()
    const { config } = fixture()
    const keys = await createMasterKeyProvider()
    const descriptor = await bootstrapHarnessRuntime(config, keys, harness.launchUrl)
    const persistedDescriptor = await readOwnerRuntimeDescriptor(config.runtimeFilePath)
    expect(persistedDescriptor).toEqual(descriptor)
    const runtimeText = readFileSync(config.runtimeFilePath, 'utf8')
    expect(runtimeText).not.toContain('synthetic-one-time-token')
    expect(runtimeText).not.toContain(harness.cookie)
    expect(readFileSync(config.harnessCredentialDbPath, 'utf8')).not.toContain(harness.cookie)
    const first = await composeOwnerWeb(config, descriptor, keys)
    expect(first.origin).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/u)
    expect((await fetch(`${first.origin}/login`)).status).toBe(200)
    await first.close()
    const reopenedKeys = await createMasterKeyProvider()
    const reopened = await composeOwnerWeb(config, persistedDescriptor, reopenedKeys)
    expect((await fetch(`${reopened.origin}/login`)).status).toBe(200)
    await reopened.close()
    const next = await bootstrapHarnessRuntime(config, reopenedKeys, harness.launchUrl)
    expect(next.runtimeGeneration).not.toBe(descriptor.runtimeGeneration)
    await expect(composeOwnerWeb(config, descriptor, reopenedKeys)).rejects.toThrow()
    const current = await composeOwnerWeb(config, next, reopenedKeys)
    await current.close()
  })

  it('v2.1 补强：会话桥已配置且审计库≠业务库 → 装配拒绝启动（同库门禁）', async () => {
    const harness = await harnessServer()
    const { config } = fixture()
    const keys = await createMasterKeyProvider()
    const descriptor = await bootstrapHarnessRuntime(config, keys, harness.launchUrl)
    const bridged = {
      ...config,
      knowledgeBridge: { issuer: 'boss-agent-workbench', audience: 'boss-agent-capability-api', kid: 'k1', secret: 'x'.repeat(43), ttlSeconds: 300 },
    }
    // 审计库（BOSS_AGENT_AUDIT_DB_PATH）指向独立文件（已存在，内容不同库）：realpath 不同 → 拒绝启动
    const separateDb = join(config.businessDbPath, '..', 'capability-audit.db')
    writeFileSync(separateDb, 'x')
    process.env.BOSS_AGENT_AUDIT_DB_PATH = separateDb
    await expect(composeOwnerWeb(bridged, descriptor, keys)).rejects.toThrow('knowledge-bridge-shared-db-mismatch')
    // 同库（审计库 = 业务库）→ 启动放行
    process.env.BOSS_AGENT_AUDIT_DB_PATH = config.businessDbPath
    const app = await composeOwnerWeb(bridged, descriptor, keys)
    expect((await fetch(`${app.origin}/login`)).status).toBe(200)
    await app.close()
    delete process.env.BOSS_AGENT_AUDIT_DB_PATH
  })

  it('v2.1 补强：审计库落盘位置身份与业务库不同（文件名漂移）→ 拒绝启动', async () => {
    const harness = await harnessServer()
    const { config } = fixture()
    const keys = await createMasterKeyProvider()
    const descriptor = await bootstrapHarnessRuntime(config, keys, harness.launchUrl)
    const bridged = {
      ...config,
      knowledgeBridge: { issuer: 'boss-agent-workbench', audience: 'boss-agent-capability-api', kid: 'k1', secret: 'x'.repeat(43), ttlSeconds: 300 },
    }
    // 审计库文件尚未创建（首次部署形态）：按落盘位置真实身份解析——目录相同
    // 但文件名不同 = 不同实际文件 → 拒绝
    process.env.BOSS_AGENT_AUDIT_DB_PATH = join(config.businessDbPath, '..', 'capability-audit.db')
    await expect(composeOwnerWeb(bridged, descriptor, keys)).rejects.toThrow('knowledge-bridge-shared-db-mismatch')
    // 同文件名（首次部署两 env 指向同一未来文件）→ 放行
    process.env.BOSS_AGENT_AUDIT_DB_PATH = config.businessDbPath
    const app = await composeOwnerWeb(bridged, descriptor, keys)
    expect((await fetch(`${app.origin}/login`)).status).toBe(200)
    await app.close()
    delete process.env.BOSS_AGENT_AUDIT_DB_PATH
  })

  it('v2.1 补强：会话桥未配置 → 门禁跳过（分离库不影响显式关闭桥的部署）', async () => {
    const harness = await harnessServer()
    const { config } = fixture()
    const keys = await createMasterKeyProvider()
    const descriptor = await bootstrapHarnessRuntime(config, keys, harness.launchUrl)
    // 无 knowledgeBridge + 审计库指向独立文件：桥已显式关闭，门禁不拦
    process.env.BOSS_AGENT_AUDIT_DB_PATH = join(config.businessDbPath, '..', 'other.db')
    const app = await composeOwnerWeb(config, descriptor, keys)
    expect((await fetch(`${app.origin}/login`)).status).toBe(200)
    await app.close()
    delete process.env.BOSS_AGENT_AUDIT_DB_PATH
  })

  it('initializes one Owner with a random password and closes repeated initialization', async () => {
    const firstFixture = fixture()
    const first = initializeOwner(firstFixture.config, 'tenant-a', 'owner-a')
    expect(first.length).toBeGreaterThan(20)
    expect(() => initializeOwner(firstFixture.config, 'tenant-a', 'owner-other')).toThrow('owner-initialization-closed')
    const secondFixture = fixture()
    const second = initializeOwner(secondFixture.config, 'tenant-a', 'owner-a')
    expect(second).not.toBe(first)
  })

  it('refuses the development KMS outside development mode', async () => {
    fixture()
    process.env.BOSS_AGENT_OPERATION_MODE = 'skeleton-acceptance'
    await expect(createMasterKeyProvider()).rejects.toThrow('owner-development-kms-denied')
  })

  it('validates non-development KMS module hash, signature, ACL and human approval', async () => {
    const { directory, env } = fixture()
    const modulePath = join(directory, 'controlled-kms.mjs')
    const publicKeyPath = join(directory, 'kms-signer.pem')
    const aclPath = join(directory, 'kms-acl.json')
    const approvalPath = join(directory, 'kms-approval.txt')
    const moduleSource = 'export const createMasterKeyProvider = () => ({})\n'
    writeFileSync(modulePath, moduleSource, { mode: 0o500 })
    writeFileSync(approvalPath, 'decision-log#PR-R1-0-kms\n', { mode: 0o400 })
    const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
    writeFileSync(publicKeyPath, publicKey.export({ type: 'spki', format: 'pem' }) as string, { mode: 0o400 })
    const hash = createHash('sha256').update(moduleSource).digest('hex')
    const signature = sign('sha256', Buffer.from(hash, 'hex'), privateKey).toString('base64')
    writeFileSync(aclPath, `${JSON.stringify({
      service: 'runtime-gateway', modulePath, allowedModes: ['skeleton-acceptance'],
      humanApproval: approvalPath,
    }, null, 2)}\n`, { mode: 0o600 })
    const controlledEnv = {
      ...env,
      BOSS_AGENT_OPERATION_MODE: 'skeleton-acceptance',
      BOSS_AGENT_OWNER_SECURE_COOKIE: 'true',
      BOSS_AGENT_OWNER_KMS_MODULE: modulePath,
      BOSS_AGENT_OWNER_KMS_MODULE_SHA256: hash,
      BOSS_AGENT_OWNER_KMS_MODULE_SIGNATURE: signature,
      BOSS_AGENT_OWNER_KMS_MODULE_SIGNER_PUBLIC_KEY: publicKeyPath,
      BOSS_AGENT_OWNER_KMS_ACL_FILE: aclPath,
      BOSS_AGENT_OWNER_KMS_HUMAN_APPROVAL: approvalPath,
    }
    const config = loadOwnerWebConfig(controlledEnv, { defaultMigrationsDir: migrationsDir })
    expect(kmsGovernance(config).required).toBe(true)
    await expect(assertKmsGovernance(config)).resolves.toBeUndefined()
    expect(() => loadOwnerWebConfig({ ...controlledEnv, BOSS_AGENT_OWNER_KMS_MODULE: join(directory, 'owner-development-kms', 'lib', 'index.js') }, { defaultMigrationsDir: migrationsDir }))
      .toThrow('owner-development-kms-denied')
    expect(() => loadOwnerWebConfig({ ...controlledEnv, BOSS_AGENT_OWNER_KMS_MODULE_SHA256: 'not-a-hash' }, { defaultMigrationsDir: migrationsDir }))
      .not.toThrow()
    await expect(assertKmsGovernance(loadOwnerWebConfig({ ...controlledEnv, BOSS_AGENT_OWNER_KMS_MODULE_SHA256: '0'.repeat(64) }, { defaultMigrationsDir: migrationsDir })))
      .rejects.toThrow('owner-kms-module-hash-mismatch')
    await expect(assertKmsGovernance(loadOwnerWebConfig({ ...controlledEnv, BOSS_AGENT_OWNER_KMS_MODULE_SIGNATURE: Buffer.from('bad').toString('base64') }, { defaultMigrationsDir: migrationsDir })))
      .rejects.toThrow('owner-kms-module-signature-invalid')
    writeFileSync(aclPath, `${JSON.stringify({ service: 'wrong-service', modulePath, allowedModes: ['skeleton-acceptance'], humanApproval: approvalPath })}\n`, { mode: 0o600 })
    await expect(assertKmsGovernance(loadOwnerWebConfig(controlledEnv, { defaultMigrationsDir: migrationsDir })))
      .rejects.toThrow('owner-kms-acl-denied')
    writeFileSync(aclPath, `${JSON.stringify({ service: 'runtime-gateway', modulePath, allowedModes: ['skeleton-acceptance'], humanApproval: approvalPath }, null, 2)}\n`, { mode: 0o600 })
    chmodSync(modulePath, 0o666)
    await expect(assertKmsGovernance(loadOwnerWebConfig(controlledEnv, { defaultMigrationsDir: migrationsDir })))
      .rejects.toThrow('owner-kms-module-writable')
  })
})

import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'

const repoRoot = dirname(dirname(dirname(fileURLToPath(import.meta.url))))
const ownerMain = join(repoRoot, 'apps/capability-api/lib/owner-main.js')
const kmsModule = join(repoRoot, 'tools/owner-development-kms/lib/index.js')

const directories: string[] = []

afterEach(() => {
  while (directories.length) rmSync(directories.pop()!, { recursive: true, force: true })
})

function bootstrapEnv(directory: string, dbPrefix: string, passwordFile?: string): NodeJS.ProcessEnv {
  const dataDir = join(directory, 'data')
  return {
    ...process.env,
    BOSS_AGENT_OPERATION_MODE: 'development',
    BOSS_AGENT_OWNER_BOOTSTRAP_TENANT: 'tenant-local',
    BOSS_AGENT_OWNER_BOOTSTRAP_USER: 'owner',
    BOSS_AGENT_OWNER_SQLITE_ROOTS: JSON.stringify([dataDir]),
    BOSS_AGENT_OWNER_BUSINESS_DB: join(dataDir, `${dbPrefix}-owner.db`),
    BOSS_AGENT_OWNER_DATA_CREDENTIAL_DB: join(dataDir, `${dbPrefix}-data-credentials.db`),
    BOSS_AGENT_OWNER_HARNESS_CREDENTIAL_DB: join(dataDir, `${dbPrefix}-harness-credentials.db`),
    BOSS_AGENT_OWNER_KMS_MODULE: kmsModule,
    BOSS_AGENT_OWNER_DEVELOPMENT_KEY_PATH: join(dataDir, `${dbPrefix}-kms.json`),
    BOSS_AGENT_OWNER_RUNTIME_FILE: join(dataDir, `${dbPrefix}-runtime.json`),
    BOSS_AGENT_OWNER_HARNESS_HOME: join(directory, 'harness-home'),
    ...(passwordFile ? { BOSS_AGENT_OWNER_BOOTSTRAP_PASSWORD_FILE: passwordFile } : {}),
  }
}

describe('owner-main --initialize-owner (Docker 非 TTY 引导)', () => {
  it('密码文件变量存在时把初始密码写入 0600 文件，无需 TTY', () => {
    const directory = mkdtempSync(join(tmpdir(), 'boss-owner-main-password-file-'))
    directories.push(directory)
    mkdirSync(join(directory, 'data'), { recursive: true })
    const passwordFile = join(directory, 'data', 'initial-password.txt')
    const result = spawnSync(process.execPath, [ownerMain, '--initialize-owner'], {
      env: bootstrapEnv(directory, 'a', passwordFile),
      encoding: 'utf8',
    })
    expect(result.status, result.stderr).toBe(0)
    expect(result.stderr).toContain('Owner 初始密码已写入')
    const mode = statSync(passwordFile).mode & 0o777
    expect(mode).toBe(0o600)
    const password = readFileSync(passwordFile, 'utf8').trim()
    expect(password.length).toBeGreaterThan(0)
  })

  it('无 TTY 且未提供密码文件时 fail-closed', () => {
    const directory = mkdtempSync(join(tmpdir(), 'boss-owner-main-tty-required-'))
    directories.push(directory)
    const result = spawnSync(process.execPath, [ownerMain, '--initialize-owner'], {
      env: bootstrapEnv(directory, 'b'),
      encoding: 'utf8',
    })
    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain('owner-bootstrap-tty-required')
  })
})

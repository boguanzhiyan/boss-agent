#!/usr/bin/env node
import { writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import {
  loadOwnerWebConfig,
  readOwnerRuntimeDescriptor,
} from './owner-config.js'
import { composeOwnerWeb, loadOwnerMasterKeyProvider } from './owner-composition.js'
import { bootstrapHarnessRuntime, initializeOwner } from './owner-bootstrap.js'

async function main(): Promise<void> {
  const config = loadOwnerWebConfig(process.env, {
    defaultMigrationsDir: fileURLToPath(new URL('../../../storage/migrations', import.meta.url)),
  })
  const command = process.argv[2]
  if (command === '--initialize-owner') {
    const tenantId = required(process.env.BOSS_AGENT_OWNER_BOOTSTRAP_TENANT, 'BOSS_AGENT_OWNER_BOOTSTRAP_TENANT-required')
    const userId = required(process.env.BOSS_AGENT_OWNER_BOOTSTRAP_USER, 'BOSS_AGENT_OWNER_BOOTSTRAP_USER-required')
    // 容器等无 TTY 场景：通过 0600 密码文件投递，避免把交互引导做成硬门槛。
    const passwordFile = process.env.BOSS_AGENT_OWNER_BOOTSTRAP_PASSWORD_FILE?.trim()
    if (!passwordFile && !process.stderr.isTTY) throw new Error('owner-bootstrap-tty-required')
    const initialPassword = initializeOwner(config, tenantId, userId)
    if (passwordFile) {
      writeFileSync(passwordFile, `${initialPassword}\n`, { mode: 0o600, flag: 'wx' })
      process.stderr.write(`Owner 初始密码已写入 ${passwordFile}\n`)
    } else {
      process.stderr.write(`Owner 初始密码（仅本次显示，请立即登录修改）：${initialPassword}\n`)
    }
    return
  }
  const keys = await loadOwnerMasterKeyProvider(config.kmsModulePath)
  if (command === '--bootstrap-runtime') {
    // 环境变量优先（可脚本化）；未提供时回退到 TTY 隐藏输入。
    const launchUrl = process.env.BOSS_AGENT_OWNER_BOOTSTRAP_LAUNCH_URL
      ?? await readHiddenSecret('请粘贴 Harness 一次性启动 URL（输入不回显）：')
    const descriptor = await bootstrapHarnessRuntime(config, keys, launchUrl)
    process.stdout.write(`Harness runtime 已登记：${descriptor.authority} generation=${descriptor.runtimeGeneration}\n`)
    return
  }
  if (command) throw new Error('owner-command-invalid')
  const descriptor = await readOwnerRuntimeDescriptor(config.runtimeFilePath)
  const app = await composeOwnerWeb(config, descriptor, keys)
  process.stdout.write(
    `Owner Web (${config.mode}) listening on ${app.origin}; recovered operations=${app.recovered.operations} tasks=${app.recovered.tasks}\n`,
  )
  const shutdown = () => {
    void app.close().then(() => { process.exit(0) })
  }
  process.on('SIGTERM', shutdown)
  process.on('SIGINT', shutdown)
}

function required(value: string | undefined, code: string): string {
  if (!value) throw new Error(code)
  return value
}

async function readHiddenSecret(prompt: string): Promise<string> {
  if (!process.stdin.isTTY || !process.stderr.isTTY) throw new Error('owner-secret-input-tty-required')
  process.stderr.write(prompt)
  process.stdin.setRawMode(true)
  process.stdin.resume()
  try {
    return await new Promise<string>((resolve, reject) => {
      let value = ''
      const onData = (chunk: Buffer) => {
        for (const byte of chunk) {
          const char = String.fromCharCode(byte)
          if (char === '\r' || char === '\n') {
            cleanup()
            resolve(value)
            return
          }
          if (byte === 3) {
            cleanup()
            reject(new Error('owner-secret-input-cancelled'))
            return
          }
          if (byte === 127) value = value.slice(0, -1)
          else value += char
        }
      }
      const cleanup = () => {
        process.stdin.off('data', onData)
        process.stdin.setRawMode(false)
        process.stdin.pause()
        process.stderr.write('\n')
      }
      process.stdin.on('data', onData)
    })
  } finally {
    process.stdin.setRawMode(false)
  }
}

main().catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.message : 'owner-startup-failed'}\n`)
  process.exitCode = 1
})

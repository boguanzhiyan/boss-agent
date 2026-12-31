import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import type { OwnerPrincipal } from '@boss-agent/contracts'
import { CredentialVault } from '@boss-agent/credential-vault'
import {
  clampConnectionSummaryText,
  OwnerConnectionService,
  OwnerOperationJournal,
  OwnerService,
  ReadOnlyConnectionExecutor,
  type ConnectionSummaryEvidence,
} from '@boss-agent/owner-web'
import { BossAgentStorage } from '@boss-agent/storage'
import { loadMigrations } from '@boss-agent/storage/migrations'
import { FakeKms } from '../helpers/fake-kms.js'

const migrationsDir = fileURLToPath(new URL('../../storage/migrations/', import.meta.url))
const directories: string[] = []
const cleanups: Array<() => void> = []

afterEach(() => {
  while (cleanups.length) cleanups.pop()!()
  while (directories.length) rmSync(directories.pop()!, { recursive: true, force: true })
})

function fixture(generate?: (evidence: ConnectionSummaryEvidence) => Promise<string>) {
  const directory = mkdtempSync(join(tmpdir(), 'boss-agent-connection-summary-'))
  directories.push(directory)
  const storage = BossAgentStorage.open(join(directory, 'owner.db'))
  storage.runMigrations(loadMigrations(migrationsDir))
  const owners = new OwnerService(storage)
  const initialized = owners.initializeOwner('tenant-a', 'owner-a')
  owners.changePassword('tenant-a', 'owner-a', initialized.initialPassword, 'new-owner-password')
  const vault = CredentialVault.open(join(directory, 'credentials.db'), new FakeKms(), 'data-source')
  const service = new OwnerConnectionService(
    owners,
    vault,
    new ReadOnlyConnectionExecutor({ sqliteRoots: [directory] }),
    new OwnerOperationJournal(storage),
    {
      sqliteRoots: [directory],
      ...(generate ? {
        summaryGenerator: {
          model: 'test-summary-model',
          generate,
        },
      } : {}),
    },
  )
  const principal: OwnerPrincipal = { tenantId: 'tenant-a', userId: 'owner-a', role: 'admin' }
  cleanups.push(() => {
    vault.close()
    storage.close()
  })
  return { directory, storage, owners, service, principal }
}

function createSqliteConnection(
  owners: OwnerService,
  principal: OwnerPrincipal,
  directory: string,
  connectionId = 'commerce',
) {
  const dbPath = join(directory, 'commerce.db')
  const db = new DatabaseSync(dbPath)
  db.exec(`
    CREATE TABLE customers(id INTEGER PRIMARY KEY, name TEXT, phone TEXT);
    CREATE TABLE orders(id INTEGER PRIMARY KEY, customer_id INTEGER, amount DECIMAL, created_at TEXT);
    INSERT INTO customers VALUES (1, '张三', '13800000000');
  `)
  db.close()
  return owners.createConnection(principal, {
    connectionId,
    type: 'sqlite',
    config: {
      dbPath,
      // 配置里的业务 SQL 和数据行不能进入模型证据。
      sql: 'SELECT name, phone FROM customers',
    },
    idempotencyKey: `create-${connectionId}`,
  })
}

describe('连接 AI 数据说明字数上限', () => {
  it('超过 100 个字时在句末标点处收口，不拦腰截断句子', () => {
    const sentence = '这套数据主要记录采购、入库、出库和库存信息，可用于补货与经营分析。'
    const long = `${sentence}${sentence}${sentence}`
    const clamped = clampConnectionSummaryText(long)
    expect(Array.from(clamped).length).toBeLessThanOrEqual(100)
    expect(clamped.endsWith('。')).toBe(true)
    expect(clamped.startsWith('这套数据')).toBe(true)
  })

  it('没有句末标点时才补省略号，并按码点计数不切坏 emoji', () => {
    const clamped = clampConnectionSummaryText('数'.repeat(99) + '🙂🙂🙂')
    expect(Array.from(clamped).length).toBe(100)
    expect(clamped.endsWith('…')).toBe(true)
    expect(clamped).toBe('数'.repeat(99) + '…')
  })

  it('生成结果超过上限时保存前就压到 100 字以内', async () => {
    const { directory, owners, service, principal } = fixture(async () =>
      '这段说明故意写得很长，用来验证卡片不会出现大段文字。'.repeat(8))
    createSqliteConnection(owners, principal, directory)
    const result = await service.generateConnectionSummary(principal, { connectionId: 'commerce' })
    expect(Array.from(result.aiSummary?.text ?? '').length).toBeLessThanOrEqual(100)
    expect(result.aiSummary?.status).toBe('ready')
  })
})

describe('连接 AI 业务说明', () => {
  it('仅发送表白名单证据，保存中文说明并复用已生成结果', async () => {
    const seen: ConnectionSummaryEvidence[] = []
    let calls = 0
    const { directory, owners, service, principal } = fixture(async evidence => {
      calls += 1
      seen.push(evidence)
      return '这套数据主要记录客户与订单信息，可用于订单核对和经营分析。'
    })
    createSqliteConnection(owners, principal, directory)

    const generated = await service.generateConnectionSummary(principal, { connectionId: 'commerce' })
    expect(generated.aiSummary).toMatchObject({
      status: 'ready',
      text: '这套数据主要记录客户与订单信息，可用于订单核对和经营分析。',
      tableCount: 2,
      errorCode: null,
    })
    expect(generated.aiSummary?.generatedAt).toBeTruthy()
    expect(seen).toHaveLength(1)
    expect(seen[0]!.tables.map(table => table.name).sort()).toEqual(['customers', 'orders'])
    expect(JSON.stringify(seen[0])).not.toContain('13800000000')
    expect(JSON.stringify(seen[0])).not.toContain('SELECT name, phone')

    await service.generateConnectionSummary(principal, { connectionId: 'commerce' })
    expect(calls).toBe(1)
    expect(owners.listConnections(principal)[0]?.aiSummary?.status).toBe('ready')
  })

  it('重新生成失败时保留上一版说明，并记录可操作错误类别', async () => {
    let fail = false
    const { directory, owners, service, principal } = fixture(async () => {
      if (fail) throw new Error('model unavailable')
      return '已确认这是客户订单数据库。'
    })
    createSqliteConnection(owners, principal, directory)
    await service.generateConnectionSummary(principal, { connectionId: 'commerce' })
    fail = true

    const result = await service.generateConnectionSummary(principal, {
      connectionId: 'commerce', force: true,
    })
    expect(result.aiSummary).toMatchObject({
      status: 'failed',
      text: '已确认这是客户订单数据库。',
      errorCode: 'connection-summary-model-failed',
    })
  })

  it('未配置模型时明确失败，不伪装成 AI 已生成', async () => {
    const { directory, owners, service, principal } = fixture()
    createSqliteConnection(owners, principal, directory)
    const result = await service.generateConnectionSummary(principal, { connectionId: 'commerce' })
    expect(result.aiSummary).toMatchObject({
      status: 'failed',
      text: '',
      errorCode: 'connection-summary-not-configured',
    })
  })

  it('HTTP 证据只保留主机名，不发送账号、路径或查询参数', async () => {
    let evidence: ConnectionSummaryEvidence | undefined
    const { owners, service, principal } = fixture(async input => {
      evidence = input
      return '用于访问企业订单接口。'
    })
    owners.createConnection(principal, {
      connectionId: 'orders-api',
      type: 'http',
      config: {
        url: 'https://user:secret-token@orders.example.com/v1/private?token=query-secret',
        allowlist: ['orders.example.com'],
        authScheme: 'none',
      },
      idempotencyKey: 'create-http',
    })
    await service.generateConnectionSummary(principal, { connectionId: 'orders-api' })
    expect(evidence?.endpointHost).toBe('orders.example.com')
    const serialized = JSON.stringify(evidence)
    expect(serialized).not.toContain('secret-token')
    expect(serialized).not.toContain('query-secret')
    expect(serialized).not.toContain('/v1/private')
  })
})

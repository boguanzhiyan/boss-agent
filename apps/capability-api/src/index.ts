#!/usr/bin/env node
/**
 * capability-api 入口：配置门禁 → 装配 → 监听。
 * 三种运行模式见 config.ts；production 在一期代码上不可进入（fail-loud）。
 */
import { fileURLToPath } from 'node:url'
import { ConfigError, loadConfig, type ResolvedConfig } from './config.js'
import { composeCapability } from './composition.js'
import { createCapabilityServer } from './server.js'
import { newCallId } from './audit-sink.js'
import { assertKnowledgeBridgeSharedDb } from './knowledge-shared-db-gate.js'

const repoRoot = new URL('../../../', import.meta.url)
const defaultDevAuditDbPath = fileURLToPath(
  new URL('profiles/supply/storages/capability-api-dev.db', repoRoot),
)
const migrationsDir = fileURLToPath(new URL('storage/migrations', repoRoot))

function main(): void {
  let config: ResolvedConfig
  try {
    config = loadConfig(process.env, { defaultDevAuditDbPath })
  } catch (error) {
    if (error instanceof ConfigError) {
      console.error(error.message)
    } else {
      console.error('启动失败：', error)
    }
    process.exit(1)
  }

  // v2.1 提交 4 补强（批复 2026-11-19）：会话桥已配置（BOSS_AGENT_KNOWLEDGE_BRIDGE_*
  // 任一存在）时，本进程审计库（撤权查询面）与 Owner 业务库（登录会话写入面）
  // 必须是同一实际文件——不一致/缺失/未设 Owner 库 → 拒绝启动。桥未配置则跳过。
  if (
    process.env.BOSS_AGENT_KNOWLEDGE_BRIDGE_ISSUER || process.env.BOSS_AGENT_KNOWLEDGE_BRIDGE_AUDIENCE
    || process.env.BOSS_AGENT_KNOWLEDGE_BRIDGE_KID || process.env.BOSS_AGENT_KNOWLEDGE_BRIDGE_SECRET
  ) {
    assertKnowledgeBridgeSharedDb({
      auditDbPath: config.auditDbPath,
      businessDbPath: process.env.BOSS_AGENT_OWNER_BUSINESS_DB ?? '',
    })
  }

  const { deps, close, workflow, debugWorkflow, knowledge, knowledgeFiles, knowledgeSpaces, semanticQuery, admin } = composeCapability(config, migrationsDir)
  const server = createCapabilityServer(
    deps,
    { workflow, debugWorkflow: debugWorkflow ?? undefined },
    {
      knowledge: {
        bridgeStorage: deps.storage,
        service: knowledge,
        spaces: knowledgeSpaces,
        files: knowledgeFiles,
        registry: deps.registry,
        governance: deps.governance,
        audit: deps.audit,
        newCallId,
      },
    },
    // 阶段六：管理面（仅 development + BOSS_AGENT_ADMIN_API=on 时非空）
    admin ? { admin } : {},
    // EIP P4：语义查询（BOSS_AGENT_SEMANTIC_CONNECTIONS 声明受控连接时非空）
    semanticQuery
      ? {
          semanticQuery: {
            service: semanticQuery,
            registry: deps.registry,
            governance: deps.governance,
            audit: deps.audit,
            newCallId,
          },
        }
      : {},
  )

  server.listen(config.port, config.host, () => {
    if (config.mode === 'skeleton-acceptance') {
      console.warn('==========================================================')
      console.warn(' SKELETON ACCEPTANCE MODE — NOT FOR PRODUCTION')
      console.warn(' 骨架验收模式：真实验签链路已启用，但不等同生产安全验收')
      console.warn('==========================================================')
    }
    for (const warning of config.warnings) console.warn(`[warn] ${warning}`)
    console.log(`capability-api (${config.mode}) listening on http://${config.host}:${config.port}`)
    console.log(`audit db: ${config.auditDbPath}`)
  })

  const shutdown = () => {
    server.close(() => {
      close()
      process.exit(0)
    })
  }
  process.on('SIGTERM', shutdown)
  process.on('SIGINT', shutdown)
}

main()

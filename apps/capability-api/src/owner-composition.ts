import { pathToFileURL } from 'node:url'
import { createHash, createPublicKey } from 'node:crypto'
import { readFile, stat } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { extname, dirname, join, isAbsolute } from 'node:path'
import {
  CredentialVault,
  type MasterKeyProvider,
} from '@boss-agent/credential-vault'
import { CallerContextRegistry } from '@boss-agent/identity'
import { OntologyService } from '@boss-agent/ontology'
import {
  IntegrationFlowService,
  OwnerConnectionService,
  OwnerGateway,
  OwnerNativeToolService,
  OwnerOperationJournal,
  OwnerService,
  OwnerSessionAdapter,
  ReadOnlyConnectionExecutor,
  VaultedHarnessRuntime,
  BUILTIN_SKILL_PACKAGES,
  SkillSourceImporter,
  SkillSecurityScanner,
  PluginInstanceService,
  PluginManagementService,
  PluginDataGateway,
  appendOwnerAudit,
  createPluginDataQueryExecutor,
  connectionSummaryConfigFromEnv,
  type SkillImportCommandTemplate,
} from '@boss-agent/owner-web'
import { SkillService } from '@boss-agent/skills'
import { BossAgentStorage } from '@boss-agent/storage'
import { loadMigrations } from '@boss-agent/storage/migrations'
import {
  KnowledgeService,
  KnowledgeFilesService,
  SpaceService,
  bindContextResolver,
  DoubaoMultimodalEmbeddingProvider,
  OpenAiCompatibleEmbeddingProvider,
} from '@boss-agent/knowledge'
import { GovernanceService } from '@boss-agent/governance'
import { OwnerReadOnlyService } from './owner-readonly.js'
import { CapabilityAuditSink } from './audit-sink.js'
import { createKnowledgeSpaceSelfService } from './knowledge-self-join.js'
import { createKnowledgeRuntimeService } from './knowledge-runtime-bridge.js'
import { assertKnowledgeBridgeSharedDb } from './knowledge-shared-db-gate.js'
import {
  kmsGovernance,
  verifyKmsSignature,
  type OwnerWebConfig,
  type OwnerRuntimeDescriptor,
} from './owner-config.js'

export interface ComposedOwnerWeb {
  readonly origin: string
  readonly recovered: { operations: number; tasks: number }
  close(): Promise<void>
}

export async function composeOwnerWeb(
  config: OwnerWebConfig,
  descriptor: OwnerRuntimeDescriptor,
  keys: MasterKeyProvider,
): Promise<ComposedOwnerWeb> {
  await assertKmsGovernance(config)
  // v2.1 提交 4 补强（批复 2026-11-19）：会话桥已配置时，撤权查询面
  // （capability-api 审计库）与登录会话写入面（本进程业务库）必须是同一实际
  // 文件——realpath 文件身份比对，字符串相等不算（防符号链接/相对路径漂移）。
  // 不一致或缺失 → 拒绝启动（禁止 TTL 静默降级）。桥未配置则跳过（显式关闭
  // 不是部署漂移）。
  if (config.knowledgeBridge) {
    assertKnowledgeBridgeSharedDb({
      auditDbPath: process.env.BOSS_AGENT_AUDIT_DB_PATH ?? config.businessDbPath,
      businessDbPath: config.businessDbPath,
    })
  }
  const storage = BossAgentStorage.open(config.businessDbPath)
  storage.runMigrations(loadMigrations(config.migrationsDir))
  const dataVault = CredentialVault.open(config.dataCredentialDbPath, keys, 'data-source')
  const harnessVault = CredentialVault.open(config.harnessCredentialDbPath, keys, 'harness-bridge')
  let gateway: OwnerGateway | undefined
  try {
    const owners = new OwnerService(storage)
    const pluginInstances = new PluginInstanceService(storage)
    const runtime = new VaultedHarnessRuntime(descriptor.home, harnessVault, descriptor, {
      tenantId: descriptor.credentialTenantId,
      runtimeId: descriptor.runtimeId,
      credentialRef: descriptor.credentialRef,
    })
    const journal = new OwnerOperationJournal(storage)
    const sessions = new OwnerSessionAdapter(storage, owners, runtime, {
      stablePresetId: process.env.BOSS_AGENT_OWNER_STABLE_PRESET_ID,
    })
    const connections = new OwnerConnectionService(
      owners,
      dataVault,
      new ReadOnlyConnectionExecutor({
        sqliteRoots: config.sqliteRoots,
        allowPrivateHttp: config.allowPrivateHttp,
        mysqlAllowedHosts: (process.env['BOSS_AGENT_OWNER_MYSQL_ALLOWED_HOSTS'] ?? '')
          .split(',').map((h) => h.trim()).filter((h) => h.length > 0),
        mysqlAllowPrivateHosts: process.env['BOSS_AGENT_OWNER_MYSQL_ALLOW_PRIVATE'] === 'on',
        postgresAllowedHosts: (process.env['BOSS_AGENT_OWNER_POSTGRES_ALLOWED_HOSTS'] ?? '')
          .split(',').map((h) => h.trim()).filter((h) => h.length > 0),
        postgresAllowPrivateHosts: process.env['BOSS_AGENT_OWNER_POSTGRES_ALLOW_PRIVATE'] === 'on',
      }),
      journal,
      {
        sqliteRoots: config.sqliteRoots,
        mysqlAllowedHosts: (process.env['BOSS_AGENT_OWNER_MYSQL_ALLOWED_HOSTS'] ?? '')
          .split(',').map((host) => host.trim()).filter((host) => host.length > 0),
        mysqlAllowPrivateHosts: process.env['BOSS_AGENT_OWNER_MYSQL_ALLOW_PRIVATE'] === 'on',
        postgresAllowedHosts: (process.env['BOSS_AGENT_OWNER_POSTGRES_ALLOWED_HOSTS'] ?? '')
          .split(',').map((host) => host.trim()).filter((host) => host.length > 0),
        postgresAllowPrivateHosts: process.env['BOSS_AGENT_OWNER_POSTGRES_ALLOW_PRIVATE'] === 'on',
        summaryGenerator: connectionSummaryConfigFromEnv(process.env),
      },
    )
    const analysis = new OwnerReadOnlyService(storage, owners, sessions, connections, journal)
    // EIP P5：接入引导（Boss Agent 六工具）。mysql 白名单来自配置（缺省为空 =
    // mysql 接入不可用，fail-closed；Owner 经网络策略显式放行后才可接入）。
    const integration = new IntegrationFlowService({
      storage,
      owners,
      connections,
      ontology: new OntologyService({ storage }),
      // Ontology 可信上下文通道：Owner 路径专用 ALS（不经任何外部可伪造入口）
      registry: new CallerContextRegistry(),
      mysql: {
        allowedHosts: (process.env['BOSS_AGENT_OWNER_MYSQL_ALLOWED_HOSTS'] ?? '')
          .split(',').map((h) => h.trim()).filter((h) => h.length > 0),
        allowPrivateHosts: process.env['BOSS_AGENT_OWNER_MYSQL_ALLOW_PRIVATE'] === 'on',
      },
      postgres: {
        // E1：postgres 接入白名单（同 mysql 口径；缺省空 = postgres 接入不可用，fail-closed）。
        allowedHosts: (process.env['BOSS_AGENT_OWNER_POSTGRES_ALLOWED_HOSTS'] ?? '')
          .split(',').map((h) => h.trim()).filter((h) => h.length > 0),
        allowPrivateHosts: process.env['BOSS_AGENT_OWNER_POSTGRES_ALLOW_PRIVATE'] === 'on',
      },
      dataVault,
    })
    // REQ-PLG-016：投影桥按会话行派生身份读取启用插件实例（用户级加载过滤真相源）。
    const nativeTools = new OwnerNativeToolService(sessions, analysis, owners, connections, integration, pluginInstances)
    const recovered = analysis.recoverInterrupted()
    await sessions.stablePreset()
    // v2.1 提交 2：知识空间自助服务（knowledge/self-join）。Owner 进程与知识
    // 领域共用同一业务库（OwnerWebConfig.businessDbPath，§0.1 部署前提）——
    // SpaceService 在 Owner 进程内构造，self-join 经 Gateway 服务端派生 subject
    // 后转调（事务内 space.member.changed 审计同源）。
    const selfJoinRegistry = new CallerContextRegistry()
    // 审计同源：self-join 转 SpaceService 的 space.member.changed 经同一
    // CapabilityAuditSink 桥接（composition.ts 同构钩子），事务内发射 fail-closed。
    const auditSink = new CapabilityAuditSink(storage)
    const selfJoinSpaces = new SpaceService({
      storage,
      audit: {
        spaceCreated: (input) => auditSink.knowledgeSpaceCreated(input),
        spaceDeleted: (input) => auditSink.knowledgeSpaceDeleted(input),
        spaceMemberChanged: (input) => auditSink.knowledgeSpaceMemberChanged(input),
        searchDeniedSpace: (input) => auditSink.knowledgeSearchDeniedSpace(input),
        assetIngested: (input) => auditSink.knowledgeAssetIngested(input),
      },
    })
    const knowledgeSpaces = createKnowledgeSpaceSelfService({
      registry: selfJoinRegistry,
      resolverToken: bindContextResolver(selfJoinRegistry),
      spaces: selfJoinSpaces,
    })
    // W5.3 路线 A：知识四件运行时适配器（Boss Agent native bridge 链）。
    // 领域服务在 Owner 进程内构造（同一业务库 = 与 capability-api HTTP 面
    // 同库；治理与审计同构）——检索走同一成员谓词，导入/重试走同一 writer
    // 判定，Boss Agent 与 AI 员工/浏览器共用一条通道，不产生平行实现。
    const knowledgeRuntimeAudit = new CapabilityAuditSink(storage)
    // K2-EVAL-02 任务 1：Owner 进程查询向量通道（只装配 queryEmbedder——
    // Owner 无 KnowledgeWorker，异步 job/重建由 capability-api 数据面进程
    // 消化（同库），不重复装配）。embedding 外呼失败 → null → 服务内降级
    // 关键词（vectorDegraded=true，fail-open），权限过滤不受影响。
    const embeddingProvider = config.embedding
      ? config.embedding.provider === 'doubao-multimodal'
        ? new DoubaoMultimodalEmbeddingProvider({
            baseUrl: config.embedding.baseUrl,
            apiKey: config.embedding.apiKey,
            model: config.embedding.model,
            dimensions: config.embedding.dimensions,
            timeoutMs: config.embedding.timeoutMs,
          })
        : new OpenAiCompatibleEmbeddingProvider({
            baseUrl: config.embedding.baseUrl,
            apiKey: config.embedding.apiKey,
            model: config.embedding.model,
            dimensions: config.embedding.dimensions,
            timeoutMs: config.embedding.timeoutMs,
          })
      : undefined
    const knowledgeRuntimeKnowledge = new KnowledgeService({
      storage,
      queryEmbedder: embeddingProvider
        ? async (q) => {
            const [vec] = await embeddingProvider.embed([q])
            return vec ?? null
          }
        : undefined,
      audit: {
        spaceCreated: (input) => knowledgeRuntimeAudit.knowledgeSpaceCreated(input),
        spaceDeleted: (input) => knowledgeRuntimeAudit.knowledgeSpaceDeleted(input),
        spaceMemberChanged: (input) => knowledgeRuntimeAudit.knowledgeSpaceMemberChanged(input),
        searchDeniedSpace: (input) => knowledgeRuntimeAudit.knowledgeSearchDeniedSpace(input),
        assetIngested: (input) => knowledgeRuntimeAudit.knowledgeAssetIngested(input),
      },
    })
    const knowledgeRuntimeFiles = new KnowledgeFilesService({
      storage,
      audit: {
        spaceCreated: (input) => knowledgeRuntimeAudit.knowledgeSpaceCreated(input),
        spaceDeleted: (input) => knowledgeRuntimeAudit.knowledgeSpaceDeleted(input),
        spaceMemberChanged: (input) => knowledgeRuntimeAudit.knowledgeSpaceMemberChanged(input),
        searchDeniedSpace: (input) => knowledgeRuntimeAudit.knowledgeSearchDeniedSpace(input),
        assetIngested: (input) => knowledgeRuntimeAudit.knowledgeAssetIngested(input),
      },
    })
    const knowledgeRuntime = createKnowledgeRuntimeService({
      registry: selfJoinRegistry,
      resolverToken: bindContextResolver(selfJoinRegistry),
      knowledge: knowledgeRuntimeKnowledge,
      files: knowledgeRuntimeFiles,
      governance: new GovernanceService(),
      audit: knowledgeRuntimeAudit,
    })
    // ADR-0009：技能包基础设施。包内容与业务库同目录（<dbDir>/skills），
// 备份/迁移业务库目录时技能内容一起走；DB 是权威索引，内容以哈希绑定。
    // 内置包随 @boss-agent/owner-web 构建产物分发（见 skills/builtin-packages.ts 注释）。
    const skills = new SkillService({
      storage,
      storeRoot: process.env['BOSS_AGENT_SKILL_STORE'] ?? join(dirname(config.businessDbPath), 'skills'),
      builtin: BUILTIN_SKILL_PACKAGES,
    })
    const skillImportRoot = process.env['BOSS_AGENT_SKILL_IMPORT_DIR']
    const skillRepositories = (process.env['BOSS_AGENT_SKILL_GITHUB_REPOS'] ?? '')
      .split(',').map(item => item.trim()).filter(item => item !== '')
    const skillCommandTemplates = await loadSkillImportTemplates(
      process.env['BOSS_AGENT_SKILL_IMPORT_COMMAND_TEMPLATES_JSON'],
    )
    const skillSecurityScanner = new SkillSecurityScanner({
      executable: process.env['BOSS_AGENT_SKILL_SECURITY_SCANNER'],
      policy: process.env['BOSS_AGENT_SKILL_SECURITY_POLICY'],
      failOnSeverity: parseSecurityThreshold(process.env['BOSS_AGENT_SKILL_SECURITY_FAIL_ON']),
      timeoutMs: parsePositiveInt(process.env['BOSS_AGENT_SKILL_SECURITY_TIMEOUT_MS']),
      maxOutputBytes: parsePositiveInt(process.env['BOSS_AGENT_SKILL_SECURITY_MAX_OUTPUT_BYTES']),
    })
    const skillImporter = new SkillSourceImporter({
      ...skillImportRoot ? { localRoot: skillImportRoot } : {},
      repositories: skillRepositories,
      ...process.env['BOSS_AGENT_SKILL_GITHUB_MIRROR_ROOT']
        ? { githubMirrorRoot: process.env['BOSS_AGENT_SKILL_GITHUB_MIRROR_ROOT'] } : {},
      commandTemplates: skillCommandTemplates,
      securityScanner: skillSecurityScanner,
    })
    const pluginManagement = new PluginManagementService({
      storage, owners, runtime, instances: pluginInstances,
      now: () => new Date(),
      audit: (principal, action, allowed, denyCode, context) => {
        appendOwnerAudit(storage, principal, action, allowed, denyCode, context)
      },
    })
    const pluginDataGateway = new PluginDataGateway({
      owners, instances: pluginInstances,
      audit: (principal, action, allowed, denyCode, context) => {
        appendOwnerAudit(storage, principal, action, allowed, denyCode, context)
      },
      // ADR-0011 补正项 4：数据网关注入受控执行器——插件只给 capabilityId 与查询
      // 意图，身份/会话/连接/范围全部由服务端派生，走 executeQueryNative 既有
      // 受控链（能力授权 + 行级范围 + 幂等日志）。
      execute: createPluginDataQueryExecutor({ owners, sessions, analysis }),
    })
    const defaultTenantId = process.env.BOSS_AGENT_OWNER_BOOTSTRAP_TENANT ?? 'tenant-local'
    const setupFile = process.env.BOSS_AGENT_OWNER_LOCAL_SETUP_FILE
    const setupSecret = config.mode === 'development' && setupFile && existsSync(setupFile)
      ? (await readFile(setupFile, 'utf8')).trim()
      : undefined
    gateway = new OwnerGateway(storage, {
      owners, connections, sessions, runtime, analysis, capabilities: analysis, nativeTools, integrationFlow: integration,
      knowledgeSpaces,
      knowledgeRuntime,
      skills,
    }, {
      defaultTenantId,
      showInitialLogin: !!setupSecret && owners.hasInitialPassword(setupSecret),
      skillImporter,
      plugins: pluginManagement,
      pluginGateway: pluginDataGateway,
      host: config.host, secureCookie: config.secureCookie, toolBridgeToken: config.toolBridgeToken,
      capabilityApiAuthority: resolveCapabilityApiAuthority(process.env),
      // v2.1 提交 1：会话桥（未配置 = knowledge/ticket 拒签 fail-closed）
      ...config.knowledgeBridge ? { knowledgeBridge: config.knowledgeBridge } : {},
      // ADR-0009：只有显式配置导入根时 skill/install 才可用（默认关闭）。
      ...skillImportRoot ? { skillImportRoot } : {},
    })
    const origin = await gateway.listen(config.port)
    return {
      origin,
      recovered,
      close: async () => {
        await gateway?.close()
        dataVault.close()
        harnessVault.close()
        storage.close()
      },
    }
  } catch (error) {
    await gateway?.close()
    dataVault.close()
    harnessVault.close()
    storage.close()
    throw error
  }
}

/**
 * MULTI-SOURCE-PLAN：命令模板只从服务端文件读取。文件内容本身不是 secret；
 * 路径由部署方配置，缺失/非法时配置为空，相关来源在网关内失败关闭。
 */
function parsePositiveInt(value: string | undefined): number | undefined {
  if (value === undefined || value.trim() === '') return undefined
  const parsed = Number(value)
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined
}

function parseSecurityThreshold(value: string | undefined): 'critical' | 'high' | 'medium' | 'low' | 'info' | undefined {
  return value === 'critical' || value === 'high' || value === 'medium' || value === 'low' || value === 'info'
    ? value : undefined
}

export async function loadSkillImportTemplates(
  configPath: string | undefined,
): Promise<readonly SkillImportCommandTemplate[]> {
  if (!configPath) return []
  let parsed: unknown
  try {
    parsed = JSON.parse(await readFile(configPath, 'utf8'))
  } catch {
    throw new Error('skill-command-template-config-invalid')
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error('skill-command-template-config-invalid')
  }
  const templates: SkillImportCommandTemplate[] = []
  for (const [id, raw] of Object.entries(parsed)) {
    if (!/^[a-z][a-z0-9-]{1,63}$/u.test(id) || typeof raw !== 'object' || raw === null) {
      throw new Error('skill-command-template-config-invalid')
    }
    const value = raw as Record<string, unknown>
    if (
      typeof value['label'] !== 'string' || value['label'].length === 0 || value['label'].length > 128
      || !Array.isArray(value['argv']) || value['argv'].length === 0
      || !value['argv'].every(item => typeof item === 'string' && item.length > 0 && item.length <= 512)
      || !isAbsolute(value['argv'][0]) || !existsSync(value['argv'][0])
      || typeof value['args'] !== 'object' || value['args'] === null || Array.isArray(value['args'])
    ) {
      throw new Error('skill-command-template-config-invalid')
    }
    const args: Record<string, {
      type: 'string' | 'enum'
      pattern?: string
      values?: readonly string[]
    }> = {}
    for (const [key, spec] of Object.entries(value['args'])) {
      if (!/^[A-Za-z][A-Za-z0-9_-]{0,63}$/u.test(key) || typeof spec !== 'object' || spec === null) {
        throw new Error('skill-command-template-config-invalid')
      }
      const definition = spec as Record<string, unknown>
      if (definition['type'] !== 'string' && definition['type'] !== 'enum') {
        throw new Error('skill-command-template-config-invalid')
      }
      args[key] = {
        type: definition['type'],
        ...(typeof definition['pattern'] === 'string' ? { pattern: definition['pattern'] } : {}),
        ...(Array.isArray(definition['values']) && definition['values'].every(item => typeof item === 'string')
          ? { values: definition['values'] as string[] } : {}),
      }
    }
    templates.push({
      id,
      label: value['label'],
      argv: value['argv'] as string[],
      args,
      ...(typeof value['timeoutMs'] === 'number' ? { timeoutMs: value['timeoutMs'] } : {}),
      ...(typeof value['maxOutputBytes'] === 'number' ? { maxOutputBytes: value['maxOutputBytes'] } : {}),
    })
  }
  return templates
}

export async function loadOwnerMasterKeyProvider(modulePath: string): Promise<MasterKeyProvider> {
  if (!extname(modulePath)) throw new Error('owner-kms-module-path-invalid')
  const loaded = await import(pathToFileURL(modulePath).href) as {
    createMasterKeyProvider?: () => Promise<MasterKeyProvider> | MasterKeyProvider
  }
  if (typeof loaded.createMasterKeyProvider !== 'function') throw new Error('owner-kms-adapter-invalid')
  const provider = await loaded.createMasterKeyProvider()
  if (
    !provider || typeof provider.currentKeyId !== 'function'
    || typeof provider.wrapKey !== 'function' || typeof provider.unwrapKey !== 'function'
  ) throw new Error('owner-kms-adapter-invalid')
  return provider
}

/** 企业知识数据面同源代理的 loopback 目标；拒绝非本机地址防止认证面被外带。 */
function resolveCapabilityApiAuthority(env: NodeJS.ProcessEnv): { hostname: string; port: number } {
  const hostname = env.BOSS_AGENT_CAPABILITY_API_HOST?.trim() || '127.0.0.1'
  if (hostname !== '127.0.0.1' && hostname !== '::1') throw new Error('capability-api-loopback-required')
  const port = Number(env.BOSS_AGENT_CAPABILITY_API_PORT ?? '8788')
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) throw new Error('capability-api-port-invalid')
  return { hostname, port }
}

export async function assertKmsGovernance(config: OwnerWebConfig): Promise<void> {
  const governance = kmsGovernance(config)
  if (!governance.required && !governance.moduleHash) return
  const module = await readFile(governance.modulePath)
  const hash = createHash('sha256').update(module).digest('hex')
  if (governance.required) {
    if (hash !== governance.moduleHash) throw new Error('owner-kms-module-hash-mismatch')
    const publicKey = createPublicKey(await readFile(governance.signerPublicKeyPath!, 'utf8'))
    verifyKmsSignature(governance, publicKey)
    const acl = JSON.parse(await readFile(governance.aclPath!, 'utf8')) as {
      service?: string; modulePath?: string; allowedModes?: string[]; humanApproval?: string
    }
    if (acl.service !== 'runtime-gateway' || acl.modulePath !== governance.modulePath
      || !acl.allowedModes?.includes(config.mode) || acl.humanApproval !== governance.humanApproval) {
      throw new Error('owner-kms-acl-denied')
    }
    const info = await stat(governance.modulePath)
    if ((info.mode & 0o022) !== 0) throw new Error('owner-kms-module-writable')
  }
  if (governance.moduleHash && hash !== governance.moduleHash) {
    throw new Error('owner-kms-module-hash-mismatch')
  }
}

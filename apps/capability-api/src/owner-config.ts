import { readFile } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import { verify } from 'node:crypto'
import { resolveEmbeddingProviderKind } from '@boss-agent/knowledge'

export const OWNER_HARNESS_COMMIT = '46a7f68b0922371ce7144b668b90e377d8e799f4'

export interface OwnerWebConfig {
  readonly mode: 'development' | 'skeleton-acceptance'
  readonly host: '127.0.0.1' | '::1'
  readonly port: number
  readonly businessDbPath: string
  readonly dataCredentialDbPath: string
  readonly harnessCredentialDbPath: string
  readonly migrationsDir: string
  readonly kmsModulePath: string
  readonly kmsModuleHash?: string
  readonly kmsModuleSignature?: string
  readonly kmsModuleSignerPublicKey?: string
  readonly kmsModuleAclPath?: string
  readonly kmsHumanApproval?: string
  readonly runtimeFilePath: string
  readonly harnessHome: string
  readonly runtimeId: string
  readonly credentialTenantId: string
  readonly profileVersion: string
  readonly sqliteRoots: readonly string[]
  readonly allowPrivateHttp: boolean
  readonly secureCookie: boolean
  readonly toolBridgeToken?: string
  /**
   * K2-EVAL-02 任务 1：Owner 进程内知识检索的查询向量通道（可选）。仅注入
   * queryEmbedder——Owner 无 KnowledgeWorker，异步 job（向量写入/重建）由
   * capability-api 数据面进程消化（同库），Owner 侧不重复装配 Worker/重建。
   * apiKey 只进 Authorization 头，不进日志/快照。
   */
  readonly embedding?: {
    readonly provider: 'openai-compatible' | 'doubao-multimodal'
    readonly baseUrl: string
    readonly apiKey: string
    readonly model: string
    readonly dimensions: number
    readonly timeoutMs?: number
  }
  /**
   * v2.1 提交 1：会话桥配置（未配置 = knowledge/ticket 拒签 fail-closed）。
   * issuer/audience/kid/secret 必须与 capability-api 验票配置同源（签发与验证
   * 同一份配置，防漂移）。
   */
  readonly knowledgeBridge?: {
    readonly issuer: string
    readonly audience: string
    readonly kid: string
    readonly secret: string
    readonly ttlSeconds: number
  }
}

export interface OwnerRuntimeDescriptor {
  readonly home: string
  readonly authority: string
  readonly runtimeGeneration: string
  readonly profileVersion: string
  readonly harnessCommit: string
  readonly runtimeId: string
  readonly credentialTenantId: string
  readonly credentialRef: string
}

export function loadOwnerWebConfig(
  env: NodeJS.ProcessEnv,
  extras: { defaultMigrationsDir: string },
): OwnerWebConfig {
  const mode = required(env.BOSS_AGENT_OPERATION_MODE, 'BOSS_AGENT_OPERATION_MODE')
  if (mode === 'production') throw new Error('owner-production-launch-not-approved')
  if (mode !== 'development' && mode !== 'skeleton-acceptance') throw new Error('owner-operation-mode-invalid')
  if (mode !== 'development' && env.BOSS_AGENT_OWNER_KMS_MODULE?.includes('owner-development-kms')) {
    throw new Error('owner-development-kms-denied')
  }
  const host = env.BOSS_AGENT_OWNER_HOST ?? '127.0.0.1'
  if (host !== '127.0.0.1' && host !== '::1') throw new Error('owner-gateway-loopback-required')
  const port = Number(env.BOSS_AGENT_OWNER_PORT ?? '0')
  if (!Number.isSafeInteger(port) || port < 0 || port > 65_535) throw new Error('owner-port-invalid')
  const sqliteRoots = parseRoots(required(env.BOSS_AGENT_OWNER_SQLITE_ROOTS, 'BOSS_AGENT_OWNER_SQLITE_ROOTS'))
  const allowPrivateHttp = env.BOSS_AGENT_OWNER_ALLOW_PRIVATE_HTTP === 'true'
  if (allowPrivateHttp && mode !== 'development') throw new Error('owner-private-http-not-allowed')
  const secureCookie = env.BOSS_AGENT_OWNER_SECURE_COOKIE === 'true'
  if (mode === 'skeleton-acceptance' && !secureCookie) throw new Error('owner-secure-cookie-required')
  return {
    mode,
    host,
    port,
    businessDbPath: absolute(required(env.BOSS_AGENT_OWNER_BUSINESS_DB, 'BOSS_AGENT_OWNER_BUSINESS_DB'), 'BOSS_AGENT_OWNER_BUSINESS_DB'),
    dataCredentialDbPath: absolute(required(env.BOSS_AGENT_OWNER_DATA_CREDENTIAL_DB, 'BOSS_AGENT_OWNER_DATA_CREDENTIAL_DB'), 'BOSS_AGENT_OWNER_DATA_CREDENTIAL_DB'),
    harnessCredentialDbPath: absolute(required(env.BOSS_AGENT_OWNER_HARNESS_CREDENTIAL_DB, 'BOSS_AGENT_OWNER_HARNESS_CREDENTIAL_DB'), 'BOSS_AGENT_OWNER_HARNESS_CREDENTIAL_DB'),
    migrationsDir: absolute(env.BOSS_AGENT_OWNER_MIGRATIONS_DIR ?? extras.defaultMigrationsDir, 'BOSS_AGENT_OWNER_MIGRATIONS_DIR'),
    kmsModulePath: absolute(required(env.BOSS_AGENT_OWNER_KMS_MODULE, 'BOSS_AGENT_OWNER_KMS_MODULE'), 'BOSS_AGENT_OWNER_KMS_MODULE'),
    ...env.BOSS_AGENT_OWNER_KMS_MODULE_SHA256 ? { kmsModuleHash: env.BOSS_AGENT_OWNER_KMS_MODULE_SHA256 } : {},
    ...env.BOSS_AGENT_OWNER_KMS_MODULE_SIGNATURE ? { kmsModuleSignature: env.BOSS_AGENT_OWNER_KMS_MODULE_SIGNATURE } : {},
    ...env.BOSS_AGENT_OWNER_KMS_MODULE_SIGNER_PUBLIC_KEY ? {
      kmsModuleSignerPublicKey: absolute(env.BOSS_AGENT_OWNER_KMS_MODULE_SIGNER_PUBLIC_KEY, 'BOSS_AGENT_OWNER_KMS_MODULE_SIGNER_PUBLIC_KEY'),
    } : {},
    ...env.BOSS_AGENT_OWNER_KMS_ACL_FILE ? { kmsModuleAclPath: absolute(env.BOSS_AGENT_OWNER_KMS_ACL_FILE, 'BOSS_AGENT_OWNER_KMS_ACL_FILE') } : {},
    ...env.BOSS_AGENT_OWNER_KMS_HUMAN_APPROVAL ? { kmsHumanApproval: env.BOSS_AGENT_OWNER_KMS_HUMAN_APPROVAL } : {},
    runtimeFilePath: absolute(required(env.BOSS_AGENT_OWNER_RUNTIME_FILE, 'BOSS_AGENT_OWNER_RUNTIME_FILE'), 'BOSS_AGENT_OWNER_RUNTIME_FILE'),
    harnessHome: absolute(required(env.BOSS_AGENT_OWNER_HARNESS_HOME, 'BOSS_AGENT_OWNER_HARNESS_HOME'), 'BOSS_AGENT_OWNER_HARNESS_HOME'),
    runtimeId: identifier(env.BOSS_AGENT_OWNER_RUNTIME_ID ?? 'owner-shared-runtime', 'BOSS_AGENT_OWNER_RUNTIME_ID'),
    credentialTenantId: identifier(env.BOSS_AGENT_OWNER_CREDENTIAL_TENANT ?? 'system', 'BOSS_AGENT_OWNER_CREDENTIAL_TENANT'),
    profileVersion: identifier(env.BOSS_AGENT_OWNER_PROFILE_VERSION ?? 'owner-web-v1', 'BOSS_AGENT_OWNER_PROFILE_VERSION'),
    sqliteRoots,
    allowPrivateHttp,
    secureCookie,
    ...env.BOSS_AGENT_OWNER_TOOL_BRIDGE_TOKEN ? {
      toolBridgeToken: secret(env.BOSS_AGENT_OWNER_TOOL_BRIDGE_TOKEN, 'BOSS_AGENT_OWNER_TOOL_BRIDGE_TOKEN'),
    } : {},
    ...resolveKnowledgeBridge(env),
    ...resolveEmbedding(env),
  }
}

/**
 * K2-EVAL-02 任务 1：Owner 进程 embedding 配置解析（可选——四项全配才启用；
 * 部分配置 = 拒绝启动，不静默降级，与 resolveKnowledgeBridge 同口径）。
 * BOSS_AGENT_EMBEDDING_PROVIDER 选择实现（缺省 openai-compatible）；值非法 fail-fast。
 */
function resolveEmbedding(env: NodeJS.ProcessEnv): { embedding?: OwnerWebConfig['embedding'] } {
  const baseUrl = env.BOSS_AGENT_EMBEDDING_BASE_URL?.trim() || undefined
  const apiKey = env.BOSS_AGENT_EMBEDDING_API_KEY?.trim() || undefined
  const model = env.BOSS_AGENT_EMBEDDING_MODEL?.trim() || undefined
  const dimRaw = env.BOSS_AGENT_EMBEDDING_DIM?.trim() || undefined
  const configured = [baseUrl, apiKey, model, dimRaw].filter((v) => v !== undefined).length
  if (configured === 0) return {}
  if (configured < 4) throw new Error('embedding-config-partial')
  if (!/^\d+$/.test(dimRaw!) || Number(dimRaw) <= 0 || Number(dimRaw) > 4096) {
    throw new Error(`embedding-dim-invalid: BOSS_AGENT_EMBEDDING_DIM 必须是 1..4096 整数，实际 ${dimRaw}`)
  }
  let kind: 'openai-compatible' | 'doubao-multimodal'
  try {
    kind = resolveEmbeddingProviderKind(env.BOSS_AGENT_EMBEDDING_PROVIDER)
  } catch {
    throw new Error('embedding-provider-invalid: BOSS_AGENT_EMBEDDING_PROVIDER 支持 openai-compatible | doubao-multimodal')
  }
  const timeoutRaw = env.BOSS_AGENT_EMBEDDING_TIMEOUT_MS?.trim() || undefined
  if (timeoutRaw !== undefined && (!/^\d+$/.test(timeoutRaw) || Number(timeoutRaw) <= 0)) {
    throw new Error(`embedding-timeout-invalid: BOSS_AGENT_EMBEDDING_TIMEOUT_MS 必须是正整数，实际 ${timeoutRaw}`)
  }
  return {
    embedding: { provider: kind, baseUrl: baseUrl!, apiKey: apiKey!, model: model!, dimensions: Number(dimRaw), timeoutMs: timeoutRaw !== undefined ? Number(timeoutRaw) : undefined },
  }
}

/**
 * v2.1 提交 1：会话桥配置解析（三项 env 全配才启用；部分配置 = 拒绝启动，
 * 不静默降级）。TTL 可选（缺省 300s，60..900）。issuer/audience/kid/secret
 * 必须与 capability-api 侧同源——同一份 env 约定（BOSS_AGENT_WORKBENCH_JWT_*）。
 */
function resolveKnowledgeBridge(env: NodeJS.ProcessEnv): { knowledgeBridge?: OwnerWebConfig['knowledgeBridge'] } {
  const issuer = env.BOSS_AGENT_KNOWLEDGE_BRIDGE_ISSUER?.trim()
  const audience = env.BOSS_AGENT_KNOWLEDGE_BRIDGE_AUDIENCE?.trim()
  const kid = env.BOSS_AGENT_KNOWLEDGE_BRIDGE_KID?.trim()
  const bridgeSecret = env.BOSS_AGENT_KNOWLEDGE_BRIDGE_SECRET
  const configured = [issuer, audience, kid, bridgeSecret].filter((v) => v !== undefined && v !== '').length
  if (configured === 0) return {}
  if (configured < 4) throw new Error('knowledge-bridge-config-partial')
  if (bridgeSecret!.trim().length < 32) throw new Error('knowledge-bridge-secret-too-short')
  const ttlRaw = env.BOSS_AGENT_KNOWLEDGE_BRIDGE_TTL_SECONDS?.trim()
  const ttlSeconds = ttlRaw === undefined || ttlRaw === '' ? 300 : Number(ttlRaw)
  if (!Number.isSafeInteger(ttlSeconds) || ttlSeconds < 60 || ttlSeconds > 900) {
    throw new Error('knowledge-bridge-ttl-invalid')
  }
  return {
    knowledgeBridge: {
      issuer: issuer!,
      audience: audience!,
      kid: kid!,
      secret: bridgeSecret!.trim(),
      ttlSeconds,
    },
  }
}

export async function readOwnerRuntimeDescriptor(path: string): Promise<OwnerRuntimeDescriptor> {
  const value = JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown>
  const descriptor = {
    home: absoluteText(value.home, 'runtime-home-invalid'),
    authority: loopbackAuthority(value.authority),
    runtimeGeneration: identifier(value.runtimeGeneration, 'runtime-generation-invalid'),
    profileVersion: identifier(value.profileVersion, 'runtime-profile-invalid'),
    harnessCommit: value.harnessCommit,
    runtimeId: identifier(value.runtimeId, 'runtime-id-invalid'),
    credentialTenantId: identifier(value.credentialTenantId, 'runtime-credential-tenant-invalid'),
    credentialRef: identifier(value.credentialRef, 'runtime-credential-ref-invalid'),
  }
  if (descriptor.harnessCommit !== OWNER_HARNESS_COMMIT) throw new Error('harness-commit-fenced')
  return descriptor as OwnerRuntimeDescriptor
}

export function ownerLoopbackAuthority(value: unknown): string {
  return loopbackAuthority(value)
}

export function kmsGovernance(config: OwnerWebConfig): OwnerKmsGovernance {
  if (config.mode === 'development') {
    return {
      required: false,
      modulePath: config.kmsModulePath,
      ...config.kmsModuleHash ? { moduleHash: config.kmsModuleHash } : {},
    }
  }
  if (!config.kmsModuleHash || !/^[a-f0-9]{64}$/iu.test(config.kmsModuleHash)) {
    throw new Error('owner-kms-module-hash-required')
  }
  if (!config.kmsModuleSignature || !config.kmsModuleSignerPublicKey || !config.kmsModuleAclPath) {
    throw new Error('owner-kms-governance-required')
  }
  if (!config.kmsHumanApproval) throw new Error('owner-kms-human-approval-required')
  return {
    required: true,
    modulePath: config.kmsModulePath,
    moduleHash: config.kmsModuleHash,
    signature: config.kmsModuleSignature,
    signerPublicKeyPath: config.kmsModuleSignerPublicKey,
    aclPath: config.kmsModuleAclPath,
    humanApproval: config.kmsHumanApproval,
  }
}

export interface OwnerKmsGovernance {
  readonly required: boolean
  readonly modulePath: string
  readonly moduleHash?: string
  readonly signature?: string
  readonly signerPublicKeyPath?: string
  readonly aclPath?: string
  readonly humanApproval?: string
}

export function verifyKmsSignature(governance: OwnerKmsGovernance, publicKey: Parameters<typeof verify>[2]): void {
  if (!governance.required) return
  if (!governance.signature || !governance.moduleHash) throw new Error('owner-kms-governance-required')
  const signature = Buffer.from(governance.signature, 'base64')
  if (!verify('sha256', Buffer.from(governance.moduleHash, 'hex'), publicKey, signature)) {
    throw new Error('owner-kms-module-signature-invalid')
  }
}

function required(value: string | undefined, name: string): string {
  if (!value) throw new Error(`${name}-required`)
  return value
}

function secret(value: string, name: string): string {
  if (!/^[A-Za-z0-9_-]{43,128}$/u.test(value)) throw new Error(`${name}-invalid`)
  return value
}

function absolute(value: string, name: string): string {
  if (!isAbsolute(value)) throw new Error(`${name}-absolute-path-required`)
  return value
}

function absoluteText(value: unknown, code: string): string {
  if (typeof value !== 'string' || !isAbsolute(value)) throw new Error(code)
  return value
}

function identifier(value: unknown, code: string): string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9:_-]{1,128}$/u.test(value)) throw new Error(code)
  return value
}

function parseRoots(value: string): readonly string[] {
  const parsed = JSON.parse(value) as unknown
  if (!Array.isArray(parsed) || parsed.length === 0) throw new Error('BOSS_AGENT_OWNER_SQLITE_ROOTS-invalid')
  return parsed.map((root) => {
    if (typeof root !== 'string' || !isAbsolute(root)) throw new Error('BOSS_AGENT_OWNER_SQLITE_ROOTS-invalid')
    return root
  })
}

function loopbackAuthority(value: unknown): string {
  if (typeof value !== 'string') throw new Error('harness-authority-invalid')
  const url = new URL(`http://${value}`)
  if (
    url.username || url.password || url.pathname !== '/' || url.search || url.hash
    || (url.hostname !== '127.0.0.1' && url.hostname !== '[::1]')
  ) throw new Error('harness-loopback-required')
  const port = Number(url.port)
  if (!Number.isSafeInteger(port) || port < 1 || port > 65_535) throw new Error('harness-authority-invalid')
  return value
}

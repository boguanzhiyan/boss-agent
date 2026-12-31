/**
 * Owner Web 企业知识视图 v2.1 提交 4 补强：同库部署启动门禁。
 *
 * 批复（2026-11-19 最终交付核验后）：分离库虽然运行期 fail-closed（bridgeStorage
 * 查不到登录会话行 → 桥票据全 403），但系统可能启动后才发现知识库不可用——
 * 运行时安全保证应前置为启动时保证。
 *
 * 语义：
 * - 会话桥**未配置**：门禁不做任何检查（桥不可用是显式配置决定，不是部署漂移）。
 * - 会话桥**已配置**：capability-api 进程的审计库（BOSS_AGENT_AUDIT_DB_PATH，撤权查询面）
 *   与 Owner 进程的业务库（BOSS_AGENT_OWNER_BUSINESS_DB，登录会话写入面）必须指向
 *   **同一实际文件**——不允许"字符串相等但符号链接/相对路径各奔东西"的假同库。
 *   不一致或路径非法 → 拒绝启动（fail-closed），绝不静默降级为 TTL（批复原文：
 *   禁止 TTL 静默降级）。
 *
 * 文件身份解析（realpath 语义）：取路径上**最深的已存在祖先**做 realpath 归一
 * （目录符号链接/相对路径/`..` 全部展开），再拼回文件名比较。两个库文件本身
 * 允许尚未创建（Owner 业务库在本进程 BossAgentStorage.open 时才落盘、审计库可能
 * 同批新建），落盘位置的真实身份仍可比——但任何已存在的祖先解析失败（父目录
 * 缺失且无法存在）即拒绝。
 *
 * 硬链接边界（部署约束，核验附录二 ①）：本门禁是**路径身份**不是 inode 身份
 * ——同 inode 的两条硬链接路径会被判 mismatch 拒启动（fail-closed 安全侧）。
 * 产品不支持硬链接作为数据库别名（SQLite 单文件多路径硬链接绕过 WAL 共享
 * 语义，本就不是受支持部署形态）；同库部署必须经路径/符号链接指向同一文件。
 *
 * 门禁在**装配前**调用（owner-composition / index.ts 启动序列），启动即失败，
 * 不存在"带病监听"的路径。
 */
import { existsSync, realpathSync } from 'node:fs'
import { basename, dirname, isAbsolute, resolve } from 'node:path'

/** 取路径最深的已存在祖先做 realpath 归一，拼回文件名（realpath 语义的文件身份）。 */
function realFileIdentity(value: string, code: string): string {
  const absolute = resolve(value)
  if (!isAbsolute(absolute) || basename(absolute) === '') throw new Error(code)
  // 自下而上找最深已存在祖先（文件或目录）
  let tail: string[] = []
  let cursor = absolute
  for (;;) {
    if (existsSync(cursor)) {
      const real = realpathSync(cursor)
      return tail.length === 0 ? real : `${real}/${tail.reverse().join('/')}`
    }
    const base = basename(cursor)
    if (base === '' || cursor === dirname(cursor)) throw new Error(code)
    tail.push(base)
    cursor = dirname(cursor)
  }
}

export function assertKnowledgeBridgeSharedDb(paths: {
  /** capability-api 进程审计库路径（BOSS_AGENT_AUDIT_DB_PATH；撤权校验的查询面）。 */
  auditDbPath: string
  /** Owner 进程业务库路径（BOSS_AGENT_OWNER_BUSINESS_DB；登录会话写入面）。 */
  businessDbPath: string
}): void {
  const auditReal = realFileIdentity(paths.auditDbPath, 'knowledge-bridge-shared-db-missing')
  const ownerReal = realFileIdentity(paths.businessDbPath, 'knowledge-bridge-shared-db-missing')
  if (auditReal !== ownerReal) throw new Error('knowledge-bridge-shared-db-mismatch')
}

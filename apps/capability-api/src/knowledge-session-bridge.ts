/**
 * Owner 会话桥——撤权校验端（Owner Web 企业知识视图 v2.1 提交 1）。
 *
 * 设计（docs/plans/owner-web-knowledge-view-design-2026-11-19.md §0.2）：
 * 方案 B——桥签发 JWT 携带 lsid（登录会话 ID），capability-api 凭 lsid 对
 * boss_agent_owner_login_sessions 实时校验。六步谓词（验签→lsid 存在→会话行存在→
 * tenant/user 绑定→未过期→治理链），前五步在本模块，第六步沿用知识路由
 * 既有 GovernanceService.authorize 流程。
 *
 * 部署前提（§0.1 共享库边界）：本模块查询的登录会话表必须与 Owner 进程写
 * 的表是同一 SQLite 文件（BOSS_AGENT_AUDIT_DB_PATH == BOSS_AGENT_OWNER_BUSINESS_DB）。
 * 该前提由启动门禁强制（knowledge-shared-db-gate.ts，realpath 文件身份）：
 * 会话桥已配置而两库分离 → 拒绝启动——本模块"无行即拒"的谓词在分离库下
 * 全量 403（fail-closed），v2.1 补强后不可能带病启动，无 TTL 静默降级形态。
 *
 * 无 lsid 的其他签发方 JWT（工作台后端既有票据）不受影响——桥票据是增量，
 * 不改既有消费者契约。
 */
import type { BossAgentStorage } from '@boss-agent/storage'

/** 登录会话行（与 owner-gateway 的 LoginSessionRow 同表同列；只读消费面）。 */
interface BridgeLoginSessionRow {
  session_id: string
  tenant_id: string
  user_id: string
  expires_at: string
}

/** 撤权校验结果：pass=进入治理链；其余 code 对应六步谓词各拒绝点。 */
export type LsidRevocationVerdict =
  | { pass: true }
  | { pass: false; code: 'knowledge-bridge-lsid-missing' | 'knowledge-bridge-session-revoked' | 'knowledge-bridge-session-mismatch' | 'knowledge-bridge-session-expired' }

/**
 * 桥票据 lsid 实时校验（§0.2 六步谓词的 2–5 步；步骤 1 验签由 IdentityProvider
 * 完成，步骤 6 治理链在 knowledge-routes 后续流程）。
 *
 * - `claims.lsid` 缺失 → pass（非桥票据，按既有路径工作，不受影响）。
 * - lsid 存在但会话行已删（注销/改密撤会话）→ 拒绝（立即失效，不等 TTL）。
 * - 会话行 tenant/user 与 JWT 绑定不一致 → 拒绝（身份绑定，同形 403 不区分
 *   泄漏给攻击面）。
 * - 会话行已过期 → 拒绝（会话 8h TTL 独立于票据 TTL）。
 * - 会话行查询异常 → 拒绝（fail-closed：撤权校验不可用不得放行）。
 */
export function verifyLsidRevocation(
  storage: Pick<BossAgentStorage, 'prepare'>,
  claims: { sub?: unknown; tenant?: unknown; lsid?: unknown },
  now: Date,
): LsidRevocationVerdict {
  if (typeof claims.lsid !== 'string' || claims.lsid.length === 0) {
    // 步骤 2：无 lsid = 非桥票据。桥只签给登录会话，签发器恒写 lsid；
    // 这里放行既有签发方票据（增量契约）。
    return { pass: true }
  }
  let row: BridgeLoginSessionRow | undefined
  try {
    // 步骤 3：会话行存在性（注销删除行 → 旧票据立即失效）
    row = storage.prepare<BridgeLoginSessionRow>(
      'SELECT session_id,tenant_id,user_id,expires_at FROM boss_agent_owner_login_sessions WHERE session_id=?',
    ).get(claims.lsid)
  } catch {
    return { pass: false, code: 'knowledge-bridge-session-revoked' }
  }
  if (!row) return { pass: false, code: 'knowledge-bridge-session-revoked' }
  // 步骤 4：身份绑定（tenant/user 必须与 JWT 一致）
  if (row.tenant_id !== claims.tenant || row.user_id !== claims.sub) {
    return { pass: false, code: 'knowledge-bridge-session-mismatch' }
  }
  // 步骤 5：会话未过期（会话 TTL 独立于票据 TTL）
  if (Date.parse(row.expires_at) <= now.getTime()) {
    return { pass: false, code: 'knowledge-bridge-session-expired' }
  }
  return { pass: true }
}

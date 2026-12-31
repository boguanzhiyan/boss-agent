/**
 * 阶段六批次 A（I-21③）：只读面 keyset 游标分页。
 *
 * 契约（Spec 03 §2.4）：分页参数 `limit` + `cursor`，响应带 `nextCursor`。
 *
 * **为什么是 keyset 而不是 offset**：offset 分页在数据持续写入时会漏行/重行
 * （第一页读完后有新行插入，第二页的 OFFSET 就指错了位置）。keyset 以
 * "上一页最后一行的排序键"为界，与写入并发安全。本文件的游标因此必须
 * 配合各端点的**全序排序**使用（审计 `seq DESC, event_id DESC`；任务与工作流
 * `created_at DESC, id DESC`——同毫秒靠 id 兜底）。
 *
 * **游标携带时间窗**：缺省窗是"近 24h"（按请求时刻计算），如果翻页时重新
 * 解析缺省窗，第二页的窗口会随真实时钟滑动，导致翻页结果漂移。所以游标
 * 把第一页解析后的窗口一并编码，后续页以游标为准（显式 from/to 被忽略）。
 *
 * **严格校验**：游标是不透明令牌，但客户端可以任意构造。任何解析失败、
 * 形状不符、长度超限一律返回 null（调用方转成 400 invalid-query）——
 * 绝不静默忽略（I-20 的教训：静默丢弃会让调用方无法区分"过滤生效"与
 * "参数被忽略"）。
 */

/** 解码后的游标。 */
export interface AdminCursor {
  /** 第一页解析出的时间窗 [from, to]（ISO 8601）。 */
  from: string
  to: string
  /**
   * keyset 位置（上一页最后一行的排序键）：
   * - 审计事件：`[seq(number), eventId]`
   * - 任务 / 工作流意图：`[createdAt, id]`
   */
  key: [number | string, string]
}

const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/
/** 游标原文长度上限（base64url）。正常游标约 120 字符，512 已极宽松。 */
const MAX_CURSOR_LENGTH = 512

/** 编码游标（base64url(JSON)）。只在服务端产出 nextCursor 时调用。 */
export function encodeCursor(cursor: AdminCursor): string {
  return Buffer.from(
    JSON.stringify({ f: cursor.from, t: cursor.to, k: cursor.key }),
    'utf8',
  ).toString('base64url')
}

/**
 * 解码并校验游标。任何不合法返回 null（→ 400），不做部分接受。
 */
export function decodeCursor(raw: string): AdminCursor | null {
  if (raw.length === 0 || raw.length > MAX_CURSOR_LENGTH) return null
  if (!/^[A-Za-z0-9_-]+$/.test(raw)) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'))
  } catch {
    return null
  }
  if (typeof parsed !== 'object' || parsed === null) return null
  const c = parsed as Record<string, unknown>
  if (typeof c.f !== 'string' || typeof c.t !== 'string') return null
  if (!ISO_RE.test(c.f) || !ISO_RE.test(c.t)) return null
  if (!Array.isArray(c.k) || c.k.length !== 2) return null
  const [k0, k1] = c.k as [unknown, unknown]
  if (typeof k0 !== 'number' && typeof k0 !== 'string') return null
  if (typeof k1 !== 'string' || k1.length === 0 || k1.length > 128) return null
  if (typeof k0 === 'string' && (k0.length === 0 || k0.length > 64)) return null
  return { from: c.f, to: c.t, key: [k0, k1] }
}

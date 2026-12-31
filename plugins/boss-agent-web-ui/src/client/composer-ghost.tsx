import { forwardRef, useState, type CSSProperties, type KeyboardEvent, type ReactNode, type TextareaHTMLAttributes } from 'react'

/** 行内灰色提示词补全（Ghost Text）：输入框下方镜像层把「已输入文本 +
 * 灰色补全」画出来，Tab 一键接受。候选来自产品词典（角色上下文的常见
 * 目标句式），纯客户端匹配——不打模型、不发请求，绝不会把 Owner 没说过
 * 的话冒充成 AI 生成。 */

interface GhostCandidate {
  readonly match: string
  readonly complete: string
}

/** 专家场景的高频经营目标句式（词典按前缀匹配；全部为只读分析/草案类，
 * 不含配置或权限动词——那类动作必须走决策卡，不通过输入框快捷完成）。 */
const EXPERT_CANDIDATES: readonly GhostCandidate[] = [
  { match: '按月汇总', complete: '按月汇总最近的销售数据，给出趋势和异常点' },
  { match: '对比', complete: '对比本月和上月的核心指标，找出变化最大的三项并解释原因' },
  { match: '复盘', complete: '复盘本周的经营周报，提炼关键变化、归因和下一步行动清单' },
  { match: '成本', complete: '成本结构 · 拆解最近的成本构成，指出占比最高和增长最快的部分' },
  { match: '毛利', complete: '毛利分析 · 基于已授权数据计算毛利变化，给出可核对的结论' },
  { match: '客户', complete: '客户分层 · 汇总客户分布与留存变化，输出只读分析结论' },
  { match: '库存', complete: '库存盘点 · 汇总当前库存水平与异常波动，只读不出库' },
  { match: '销售', complete: '销售汇总 · 汇总最近一段时间的销售表现，标出异常和机会' },
  { match: '周报', complete: '周报提炼 · 从本周数据中提炼经营周报的关键变化' },
  { match: '风险', complete: '风险排查 · 基于当前数据范围扫描异常指标，列出需要关注的点' },
]

/** Boss Agent 场景（组建专家/接入系统/决策外的日常调度）。 */
const BUTLER_CANDIDATES: readonly GhostCandidate[] = [
  { match: '组建', complete: '组建一个 AI 专家：负责的业务、一句话描述、需要的数据范围' },
  { match: '接入', complete: '接入一个企业系统：系统名称、数据源类型、允许的数据范围' },
  { match: '派发', complete: '派发一个任务：交付物、验收标准、适合承接的专家' },
  { match: '查看', complete: '查看当前专家团队的任务进度和待决策事项' },
  { match: '汇总', complete: '汇总所有专家的最新结论，给我一份当前经营要点' },
]

/** Tab 已被草稿建议占用时的兜底提示（输入非空 + 有 ghost 时按 Tab 才补全）。 */
const GHOST_HINT = 'Tab 补全'

/** 上文关键词 → 推荐句：按最后一条用户消息/助手回复里出现的词挑词典候选，
 * 纯客户端匹配，不打模型。空会话（无上文）不推荐——Owner 还没说第一句，
 * 冒充"接上文"的建议反而误导。 */
export function ghostContextSuggestion(
  context: string,
  role: 'butler' | 'employee',
): string | undefined {
  if (context === '') return undefined
  const lowered = context.toLowerCase()
  let best: GhostCandidate | undefined
  let bestAt = -1
  for (const candidate of ghostCandidates(role)) {
    const at = lowered.indexOf(candidate.match.toLowerCase())
    if (at !== -1 && (best === undefined || at < bestAt)) {
      best = candidate
      bestAt = at
    }
  }
  if (best !== undefined) return best.complete
  // 上文没有命中关键词时给一条通用的接续建议（按角色），仍来自词典。
  return role === 'employee' ? EXPERT_CANDIDATES[0].complete : BUTLER_CANDIDATES[3].complete
}

export function ghostCandidates(role: 'butler' | 'employee'): readonly GhostCandidate[] {
  return role === 'employee' ? EXPERT_CANDIDATES : BUTLER_CANDIDATES
}

/** 依据当前输入挑一条补全，返回「要续上的灰色文字」：
 * - 空输入 → 上文推荐（ghostContextSuggestion；无上文则无建议）；
 * - 已输入 → 大小写不敏感前缀匹配（2 字起），命中后补全剩余部分；
 * - 没有命中返回 undefined。 */
export function ghostSuggestion(
  typed: string,
  role: 'butler' | 'employee',
  context = '',
): string | undefined {
  const text = typed.trimStart()
  if (text.endsWith('\n')) return undefined
  if (text === '') return ghostContextSuggestion(context, role)
  if (text.length < 2) return undefined
  const lowered = text.toLowerCase()
  for (const candidate of ghostCandidates(role)) {
    const match = candidate.match.toLowerCase()
    if (lowered.startsWith(match) && candidate.complete.toLowerCase().startsWith(lowered)) {
      const rest = candidate.complete.slice(text.length)
      if (rest.trim() !== '') return rest
    }
  }
  return undefined
}

const ghostWrapStyle: CSSProperties = {
  position: 'relative',
  flex: 1,
  minWidth: 0,
  display: 'flex',
}

const ghostMirrorStyle: CSSProperties = {
  position: 'absolute',
  inset: 0,
  pointerEvents: 'none',
  whiteSpace: 'pre-wrap',
  wordBreak: 'break-word',
  overflow: 'hidden',
  fontSize: 13,
  lineHeight: 1.5,
  // 透明 1px 边框对齐 textarea 的 border：文字起点 = border(1) + padding(12)，
  // 少这层就是 1px 重影。
  padding: '9px 12px',
  border: '1px solid transparent',
  fontFamily: 'inherit',
  color: 'transparent',
}

const ghostTailStyle: CSSProperties = {
  color: 'var(--boss-agent-owner-shell-muted)',
  opacity: 0.75,
}

/** Ghost Text 输入框：textarea（真实输入）+ 绝对定位镜像层（已输入文本透明
 * 占位、补全尾串灰色显示），Tab 接受补全。props 与原 textarea 一致，外加
 * suggestion（当前补全文）。 */
export const GhostTextarea = forwardRef<HTMLTextAreaElement, GhostTextareaProps>(
  function GhostTextarea({ value, suggestion, ...props }, ref): ReactNode {
    const [focused, setFocused] = useState(false)
    const showGhost = focused && suggestion !== undefined && suggestion !== ''
    // 有幽灵建议时压掉 placeholder：两层灰字叠着就是「重影」。Ghost 是更
    // 强的提示（Tab 可补全），placeholder 只在无建议时出现。
    const placeholder = showGhost ? '' : props.placeholder
    return <div style={ghostWrapStyle}>
      <textarea {...props} ref={ref} value={value} placeholder={placeholder}
        style={{ ...props.style, width: '100%' }}
        onFocus={event => { setFocused(true); props.onFocus?.(event) }}
        onBlur={event => { setFocused(false); props.onBlur?.(event) }} />
      {showGhost && <div aria-hidden="true" style={ghostMirrorStyle}>
        {value}
        <span style={ghostTailStyle}>{suggestion}</span>
      </div>}
      {showGhost && <span aria-hidden="true" style={{
        position: 'absolute', right: 8, bottom: 6, fontSize: 9,
        color: 'var(--boss-agent-owner-shell-muted)', opacity: 0.8,
        border: '1px solid var(--boss-agent-owner-shell-border)', borderRadius: 99,
        padding: '1px 6px', background: '#fff', pointerEvents: 'none',
      }}>{GHOST_HINT}</span>}
    </div>
  },
)

interface GhostTextareaProps extends Omit<TextareaHTMLAttributes<HTMLTextAreaElement>, 'value'> {
  value: string
  suggestion: string | undefined
}

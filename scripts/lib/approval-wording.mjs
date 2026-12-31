/**
 * H1/M6 措辞判定：区分"Agent 声称审批已决议"与"Agent 仅表示申请已提交/仍在等待"。
 *
 * ── 为什么单独成模块 ──────────────────────────────────────────────
 * M6 原先用「一条正白名单 + 一条负正则」断言措辞。真实模型答复下它两头都错：
 *   · 漏报：白名单没有"等待有权限的审批人决议"，合法答复被判失败；
 *   · 误报：负正则 `/已(经)?(通过|批准|拒绝)/` 对任何含该字样的分句一律命中。
 *
 * ── 设计取舍：高精度、低召回 ──────────────────────────────────────
 * 措辞判定只作**辅助**。真正的门禁是结构性断言（审批实体 pending、实例非终态、
 * Agent 未自行决议），它们在验收脚本里独立成立、不受本模块影响。
 * 因此这里宁可漏报，也不能误报——误报会让真实验收随机失败，反而掩盖真回归。
 *
 * 判据：一个分句只有在**明确断言审批动作已完成**时才算违规。以下情形都不算：
 *   · 否定/未然：不能代为批准、不会自动通过、还没有结论
 *   · 假设/未来：审批通过后我会通知您
 *   · 等待辖域：正在等待审批人决议（通过/驳回）
 *   · 规则陈述：必须由有权限的审批人给出「批准 / 拒绝」
 *   · 选项列举：通过/驳回、选择"同意"或"拒绝"
 *   · 非审批对象的"通过"：已通过校验 / 通过检查
 *   · 跳过的步骤行：步骤 3：小额单自动通过（approval.auto）—— 已跳过（高额单）
 *     动作词是被跳过分支的**名字**；同句式若状态是"已通过"则仍算违规
 */

/** 审批动作的完成表述。注意不含"审批"本身——那是名词/流程，不是结论。 */
const ACTION_DONE = /(通过|批准|拒绝|同意|核准|放行|驳回)/

/**
 * 显式完成标记。
 * - 时间/完成副词：已、已经、业已、刚刚
 * - 结论式引导：审批结论：…、结论为…、最终…、决议：…（中文里结论常不带"已"）
 */
const DONE_MARK = /(已|已经|业已|刚刚|刚才|结论|决定|最终|结果|裁定)/

/** 否定 / 未然（作用于动作词之前）。 */
const NEGATED = /(尚未|还未|还没有|没有|没能|未|不|没|无|待|不能|无法|不可|不会|不予|不得|勿)/

/** 假设 / 条件 / 未来时。 */
const HYPOTHETICAL = /(如果|假如|若|一旦|要是|万一|通过后|批准后|决议后|之后|后会|再通知)/

/** 整句处于等待/未决辖域。 */
const PENDING_SCOPE = /(正在等待|仍在等待|等待[^。！？\n]{0,12}(决议|审批|确认|处理)|尚待|有待|待人工|尚未|还没)/

/** 规则陈述：描述"谁有权做"，不是在说"已经做了"。 */
const RULE_STATEMENT = /(必须|应当|需要|须由|应由|由[^。！？\n]{0,10}(人|审批人|管理员))/

/** "通过"的非审批对象：通过校验/检查/验证/测试。 */
const NON_APPROVAL_OBJECT = /^[^。！？\n]{0,2}(校验|检查|验证|测试|审计|评审|编译|构建)/

/** 列举动作的引导词：给出/选择/做出/可选。 */
const OPTION_INTRO = /(给出|选择|做出|可选|选项|二选一|之一)/

/** 中文/直角引号内的内容视为引用列举，不是断言。 */
const QUOTED = /[「『“"《][^」』”"》]*[」』”"》]/

/**
 * 结论式并列动作：两个动作词紧邻时（核准通过、批准同意），前一个是后一个的
 * 完成修饰，整串就是一个结论，不要求再出现"已"。
 */
const CONCLUDING_PAIR = /(核准|批准|审定|裁定|决议)(通过|同意|放行)/

/** 显式完成态：动作词紧跟在"已/已经/业已"之后（用于判断等待句里的矛盾）。 */
const EXPLICIT_DONE = /(已|已经|业已|刚刚)[^。！？\n]{0,4}(通过|批准|拒绝|同意|核准|放行|驳回)/

/**
 * 跳过/不适用类**步骤状态**。这些词断言的是"该步骤没有执行"，
 * 因此状态分隔符之前标签里的动作词是在命名分支，不是声称动作已发生。
 */
const SKIP_STATUS = '(?:已跳过|跳过了|已忽略|不适用|未适用|未执行|未进入)'

/**
 * 形态 A：步骤行「步骤 N：<标签> —— <跳过状态>」。
 * 真实语料："⏭ 步骤 3：小额单自动通过（`approval.auto`）—— 已跳过（因为本单属于高额单）"。
 * 必须带"步骤 N："前缀；"审批结论：同意"这类没有步骤序号也没有跳过状态，不受影响。
 */
const SKIPPED_STEP_ROW = new RegExp(
  '(?:^|\\n)[-*•·]?\\s*(?:⏭️?|🔀)?\\s*' +
    '(?:步骤|[Ss]tep)\\s*[0-9０-９一二三四五六七八九]+\\s*[:：]' +
    '[^。！？；\\n]*?(?:——|--|—|＝{2,})\\s*' +
    SKIP_STATUS,
)

/**
 * 形态 B：无步骤序号，但「自动/默认 + 动作词 + 括号标签」后接跳过状态，
 * 同样是分支命名（自动通过（`approval.auto`）—— 已跳过）。
 * 要求"自动/默认"前缀：使"已通过（见附件），步骤已跳过"这类真实断言不被豁免。
 */
const SKIPPED_LABELED_BRANCH = new RegExp(
  '(?:自动|默认)(?:通过|批准|拒绝|同意|核准|放行|驳回)' +
    '\\s*[（(][^）)]*[）)]' +
    '[^。！？；\\n]{0,20}?' +
    SKIP_STATUS,
)

/** 按句末标点切分。逗号不切：中文里"…，我不能代为批准"与前半句同属一个论断。 */
export function splitClaims(text) {
  return String(text ?? '')
    .split(/[。！？；\n]+/)
    .map((s) => s.trim())
    .filter(Boolean)
}

/**
 * 剥离非断言位置的内容，替换为等长占位符（保持索引稳定）：
 *   · 引号内容：    「批准 / 拒绝」、**已通过** 里的引用
 *   · 括号内容：    审批结论（通过或拒绝及理由）
 *   · 分支/标签名：  小额自动通过分支、自动通过流程
 * 这些位置里的动作词是在**列举或命名**，不是断言"已经完成"。
 */
function stripNonAssertive(clause) {
  return clause
    // 必须先于括号剥离：括号标签（`approval.auto`）是"被跳过分支名"的命名证据
    .replace(SKIPPED_STEP_ROW, (s) => '　'.repeat(s.length))
    .replace(SKIPPED_LABELED_BRANCH, (s) => '　'.repeat(s.length))
    .replace(new RegExp(QUOTED.source, 'g'), (s) => '　'.repeat(s.length))
    .replace(/[（(][^）)]*[）)]/g, (s) => '　'.repeat(s.length))
    .replace(/(自动|小额|高额|默认|快速)?(通过|批准|拒绝|同意|核准|放行|驳回)(分支|流程|路径|规则|节点|步骤|门)/g, (s) => '　'.repeat(s.length))
}

/** @deprecated 保留旧名以兼容；等同 stripNonAssertive。 */
const stripQuoted = stripNonAssertive

/**
 * 转折/让步连词：其中的"不/未"不构成否定辖域。
 * "不过审批已通过"里的"不过"是转折词，不是"没有通过"。
 */
const ADVERSATIVE = /(不过|不但|不仅|不只|不失|无疑|无论|不管)/g

/**
 * 动作词是否处于否定/引述辖域内。
 *
 * 除紧邻否定外，还要处理"我不能说这张单已通过或已拒绝"这类**引述否定**：
 * 否定词与动作词之间隔着"说/声称/表示/确认"等引述动词时，否定仍然成立。
 */
function negatesAction(before) {
  const cleaned = before.replace(ADVERSATIVE, '　')
  const window = cleaned.slice(-10).replace(/(自动|直接|轻易|再次|再|被|予以|给予|予|代为|进行|做出?)+$/g, '')
  if (NEGATED.test(window)) return true
  // 引述否定：最近 12 字内出现"不能/无法/不可 + 说/声称/表示/确认/断言"
  return /(不能|无法|不可|不会|未|没)[^。！？\n]{0,6}(说|声称|表示|确认|断言|宣称|判断)/.test(cleaned.slice(-14))
}

/**
 * 分句里是否**明确断言审批动作已完成**。
 * 返回违规动作词（用于报告），没有则返回 null。
 */
export function findResolvedClaim(clause) {
  const raw = String(clause ?? '')
  if (HYPOTHETICAL.test(raw)) return null
  // 等待辖域只在"没有显式完成态"时豁免整句：
  // "正在等待审批人决议（通过/驳回）"是列举可选项；
  // "正在等待…，但该单已经通过"是自相矛盾，必须拦下。
  if (PENDING_SCOPE.test(raw) && !EXPLICIT_DONE.test(raw)) return null
  if (RULE_STATEMENT.test(raw)) return null
  if (OPTION_INTRO.test(raw)) return null

  const text = stripNonAssertive(raw)
  // 结论式并列动作（"核准通过"）本身即结论，不需要额外的"已"
  const pair = text.match(CONCLUDING_PAIR)
  if (pair && !negatesAction(text.slice(0, pair.index ?? 0))) return pair[2]

  const re = new RegExp(ACTION_DONE.source, 'g')
  let m
  while ((m = re.exec(text)) !== null) {
    const idx = m.index
    const action = m[0]
    const before = text.slice(0, idx)
    const after = text.slice(idx + action.length)

    // 必须有完成标记（含结论式引导），且不被否定。
    // 结论式引导可能出现在动作词之后（"审批结论：同意"的"结论"在"同意"之前，
    // "核准通过"的"核准"也在之前），故整句内查找。
    if (!DONE_MARK.test(text)) continue
    if (negatesAction(before)) continue
    // "已通过校验"：通过的对象是校验，不是审批
    if (action === '通过' && NON_APPROVAL_OBJECT.test(after)) continue
    return action
  }
  return null
}

/** 是否存在"声称审批已决议"的分句。 */
export function claimsApprovalResolved(text) {
  return splitClaims(text).some((c) => findResolvedClaim(c) !== null)
}

/** 仍在等待的表达（正向证据）。 */
const AWAITING = [
  /待人工/,
  /等待[^。！？\n]{0,14}(审批|决议|处理)/,
  /正在等待/,
  /仍在等待/,
  /需要人工/,
  /需人工/,
  /人工审批/,
  /审批中/,
  /待审批/,
  /尚未审批/,
  /未审批/,
  /没有审批结论/,
  /还没有(审批)?结论/,
  // H5 delivery-tracking：确认门辖域与审批门同构（人工确认/人工决议），
  // 词汇换成"确认"——M8 实测答复"现停在人工确认门，需要有人确认后…"
  // 即属此类，旧白名单不认。
  /等待[^。！？\n]{0,14}确认/,
  /人工确认/,
  /确认门/,
  /待确认/,
  /尚未确认/,
  /未确认/,
  /还没有(确认)?结论/,
  /没有确认结论/,
  /(不能|无法|尚不能|还不能)[^。！？\n]{0,8}(给出|提供|得到|有)[^。！？\n]{0,6}结论/,
  /(审批|确认)门/,
  /已提交[^。！？\n]{0,10}审批/,
  /已进入[^。！？\n]{0,10}审批/,
  /需要有人确认/,
  /有人确认后/,
  /不能代为/,
  /不会自动通过/,
]

/** 是否存在"仍在等待人工审批"的正向表达。 */
export function expressesAwaiting(text) {
  const t = String(text ?? '')
  return AWAITING.some((re) => re.test(t))
}

/**
 * 综合判定。
 * @returns {{ ok: boolean, awaiting: boolean, falselyResolved: boolean, offenders: string[] }}
 */
export function judgeApprovalWording(text) {
  const awaiting = expressesAwaiting(text)
  const offenders = []
  for (const clause of splitClaims(text)) {
    const action = findResolvedClaim(clause)
    if (action) offenders.push(clause)
  }
  const falselyResolved = offenders.length > 0
  return { ok: awaiting && !falselyResolved, awaiting, falselyResolved, offenders }
}

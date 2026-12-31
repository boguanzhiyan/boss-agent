/**
 * 阶段 C 浏览器工作台页面（单文件 HTML，无前端构建步骤）。
 *
 * 仅在 development + BOSS_AGENT_DEBUG_WORKFLOWS=on 时由 server 提供
 * （GET /workbench）；未装配时返回 404，与调试路由同一隔离边界。
 * 页面把"正式 API"与"调试能力"分区呈现：
 *  - 正式区：create/start/get/list/cancel（生产可用路径）
 *  - 调试区：dev-token/tick/recover/global-recovery（仅本开发进程可达）
 */
export const WORKBENCH_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Boss Agent 工作流工作台（开发）</title>
<style>
  :root { --bg:#0f1420; --panel:#171e2e; --line:#26304a; --fg:#e6ebf5; --muted:#8a97b3; --ok:#34d399; --warn:#fbbf24; --err:#f87171; --accent:#60a5fa; }
  * { box-sizing: border-box; }
  body { margin:0; font:14px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif; background:var(--bg); color:var(--fg); }
  header { padding:14px 20px; border-bottom:1px solid var(--line); display:flex; gap:14px; align-items:center; flex-wrap:wrap; }
  header h1 { font-size:16px; margin:0; }
  .badge { font-size:11px; padding:2px 8px; border-radius:10px; border:1px solid var(--warn); color:var(--warn); }
  main { display:grid; grid-template-columns: 380px 1fr; gap:16px; padding:16px 20px; }
  .panel { background:var(--panel); border:1px solid var(--line); border-radius:10px; padding:14px; }
  .panel h2 { font-size:13px; margin:0 0 10px; color:var(--muted); text-transform:uppercase; letter-spacing:.04em; }
  .debug { border-color:#7c5a10; }
  .debug h2 { color:var(--warn); }
  label { display:block; font-size:12px; color:var(--muted); margin:8px 0 3px; }
  input,select,textarea { width:100%; background:#0d1322; border:1px solid var(--line); color:var(--fg); border-radius:6px; padding:7px 9px; font:inherit; }
  textarea { min-height:70px; font-family:ui-monospace,Menlo,monospace; font-size:12px; }
  .row { display:flex; gap:8px; flex-wrap:wrap; margin-top:10px; }
  button { background:var(--accent); color:#08111f; border:0; border-radius:6px; padding:7px 12px; font-weight:600; cursor:pointer; }
  button.ghost { background:transparent; color:var(--fg); border:1px solid var(--line); }
  button.debug-btn { background:var(--warn); color:#241a02; }
  button:disabled { opacity:.5; cursor:not-allowed; }
  pre { background:#0a0f1a; border:1px solid var(--line); border-radius:8px; padding:10px; overflow:auto; max-height:60vh; font-size:12px; white-space:pre-wrap; word-break:break-word; }
  .muted { color:var(--muted); font-size:12px; }
  .ok { color:var(--ok); } .err { color:var(--err); }
  .status { margin-top:8px; font-size:12px; }
  ul.items { list-style:none; margin:8px 0 0; padding:0; max-height:240px; overflow:auto; }
  ul.items li { padding:6px 8px; border:1px solid var(--line); border-radius:6px; margin-bottom:6px; cursor:pointer; }
  ul.items li:hover { border-color:var(--accent); }
  .kv { display:flex; gap:8px; }
  .kv > div { flex:1; }
  .phase { font-weight:700; }
  /* 流程节点拓扑 */
  .topo { display:flex; flex-direction:column; gap:6px; }
  .node { border:1px solid var(--line); border-radius:8px; padding:7px 10px; background:#0d1322; }
  .node .head { display:flex; gap:8px; align-items:baseline; flex-wrap:wrap; }
  .node .seq { font-weight:700; color:var(--accent); min-width:22px; }
  .node .tool { font-family:ui-monospace,Menlo,monospace; font-size:12px; }
  .node .tag { font-size:10px; padding:1px 6px; border-radius:9px; border:1px solid var(--line); color:var(--muted); }
  .node .tag.compute { border-color:#3b82f6; color:#93c5fd; }
  .node .tag.io { border-color:#10b981; color:#6ee7b7; }
  .node .biz { font-size:13px; margin-top:5px; color:#cbd5e1; }
  .node .meta { font-size:11px; color:var(--muted); margin-top:5px; }
  .def-desc { font-size:13px; color:#cbd5e1; border-left:3px solid var(--accent); padding:4px 0 4px 10px; margin-bottom:10px; }
  .node .meta code { background:#0a0f1a; padding:1px 4px; border-radius:3px; }
  .node.st-completed { border-color:var(--ok); }
  .node.st-failed { border-color:var(--err); }
  .node.st-skipped { opacity:.5; border-style:dashed; }
  .node.st-running, .node.st-ready { border-color:var(--warn); }
  .node .state { font-size:11px; margin-left:auto; }
  .node .state.completed { color:var(--ok); }
  .node .state.failed { color:var(--err); }
  .node .state.skipped { color:var(--muted); }
  .node .state.running, .node .state.ready { color:var(--warn); }
  .legend { display:flex; gap:12px; flex-wrap:wrap; font-size:11px; color:var(--muted); margin-top:8px; }
  /* 阶段 3：详情页五分区 */
  .tabs { display:flex; gap:4px; flex-wrap:wrap; margin-bottom:10px; }
  .tab { padding:5px 12px; border:1px solid var(--line); border-radius:6px; cursor:pointer; font-size:12px; color:var(--muted); background:transparent; }
  .tab.active { border-color:var(--accent); color:var(--fg); background:#0d1322; font-weight:600; }
  .ovrow { display:flex; gap:6px; padding:3px 0; font-size:13px; }
  .ovrow .k { color:var(--muted); min-width:110px; }
  .ovrow .v { word-break:break-all; }
  .tl { list-style:none; margin:0; padding:0; max-height:46vh; overflow:auto; }
  .tl li { border-left:2px solid var(--line); padding:4px 10px; margin-left:6px; }
  .tl li .t { font-family:ui-monospace,Menlo,monospace; font-size:11px; color:var(--muted); }
  .tl li .k { font-weight:700; font-size:12px; }
  .tl li.rec .k::after { content:'重建'; font-size:10px; font-weight:400; border:1px solid var(--line); border-radius:8px; padding:0 6px; margin-left:6px; color:var(--muted); }
  .tl li.k-AUTHORIZATION_DECISION .k { color:var(--warn); }
  .tl li.k-STEP_OUTCOME .k { color:var(--accent); }
  .tl li.k-MANUAL_RETRY, .tl li.k-MANUAL_SKIP, .tl li.k-MANUAL_RESOLVE { border-left-color:var(--ok); }
  .tl li.k-WORKER_TICK_ERROR, .tl li.k-WORKER_RECONCILE_ERROR { border-left-color:var(--err); }
  .tl li .m { font-size:12px; color:#cbd5e1; word-break:break-all; }
  .card { border:1px solid var(--line); border-radius:8px; padding:8px 10px; margin-bottom:8px; background:#0d1322; }
  .card .ttl { font-weight:700; font-size:12px; margin-bottom:4px; }
  .card .sub { font-size:11px; color:var(--muted); word-break:break-all; }
  .card.gap-open { border-color:var(--err); }
  .card.recon-open { border-color:var(--warn); }
  .attempts { margin:4px 0 0; padding-left:16px; font-size:11px; color:var(--muted); }
  .attempts code { background:#0a0f1a; padding:0 4px; border-radius:3px; }
  .nr { display:inline-block; font-size:11px; border:1px solid var(--err); color:var(--err); border-radius:8px; padding:1px 8px; margin-left:8px; }
  .nodata { color:var(--muted); font-size:12px; }
</style>
</head>
<body>
<header>
  <h1>Boss Agent 工作流工作台</h1>
  <span class="badge">仅开发装配 · BOSS_AGENT_DEBUG_WORKFLOWS=on</span>
  <span id="who" class="muted"></span>
</header>
<main>
  <div>
    <div class="panel">
      <h2>开发身份（调试区令牌）</h2>
      <div class="kv">
        <div><label>subject</label><input id="subject" value="buyer-demo" /></div>
        <div><label>tenant</label><input id="tenant" value="t-huabei" /></div>
      </div>
      <div class="row"><button class="debug-btn" onclick="mintToken()">签发开发令牌</button></div>
      <label>JWT（也可粘贴外部令牌；「一键演示」会自动签发）</label>
      <textarea id="token" placeholder="点击签发，或留空由一键演示自动签发"></textarea>
    </div>

    <div class="panel" style="margin-top:14px">
      <h2>正式 API（生产同路径）· 业务查询</h2>
      <label>流程定义（选择后自动填示例参数与权限）</label>
      <select id="defName" onchange="onDefChange()">
        <option value="inventory-replenishment-advice">inventory-replenishment-advice · 库存预警与补货建议（阶段 D 业务流）</option>
        <option value="stock-query">stock-query · 真实 ERP 库存查询</option>
        <option value="purchase-order-query">purchase-order-query · 真实 ERP 采购单</option>
        <option value="linear-readonly">linear-readonly · 两步只读桩</option>
        <option value="diamond-readonly">diamond-readonly · 钻石依赖只读桩</option>
      </select>

      <label>测试数据（点击直接填入，均为模拟 ERP 真实数据）</label>
      <select id="examples" onchange="fillExample()"><option value="">— 选择测试数据 —</option></select>

      <label>参数 arguments</label>
      <textarea id="args" placeholder='{ }'></textarea>
      <label>权限 / 数据范围（开发令牌，随定义自动联动；人工处置需另加 workflow:retry 等，见下）</label>
      <input id="permissions" value="stock:read,workflow:start,workflow:read" />
      <input id="dataScopes" value="HB01,HB02,HB03" style="margin-top:6px" />
      <label class="muted" style="margin-top:6px"><input type="checkbox" id="withOpsPerms" style="width:auto" onchange="syncPermissions()" /> 附带人工处置权限（workflow:retry/skip/resolve/acknowledge）</label>
      <label>Idempotency-Key（可空）</label><input id="idem" placeholder="create 重试时复用" />
      <div class="row">
        <button onclick="oneClickDemo()">🚀 一键演示（自动签发 + 创建 + 启动）</button>
      </div>
      <div class="row">
        <button class="ghost" onclick="createWorkflow()">仅创建</button>
        <button class="ghost" onclick="startSelected()">启动选中</button>
        <button class="ghost" onclick="cancelSelected()">取消</button>
        <button class="ghost" onclick="loadList()">刷新列表</button>
      </div>
            <label class="muted" style="margin-top:8px"><input type="checkbox" id="autoRefresh" checked style="width:auto" /> 每 1.5s 自动刷新（观察 Worker 自动执行）</label>
    </div>

    <div class="panel debug" style="margin-top:14px; border-width:2px; border-style:dashed; background:#1a1508">
      <h2>⚠ 调试区（与业务区隔离 · 生产装配 404）</h2>
      <p class="muted">以下操作走调试授权器显式放行/无认证签发，仅本开发进程可达，不影响生产同路径。业务操作请使用上方正式 API 分区。</p>
      <div class="row">
        <button class="debug-btn" onclick="tickSelected()">推进一次 tick</button>
        <button class="debug-btn" onclick="recoverInstance()">实例恢复</button>
        <button class="debug-btn" onclick="globalRecovery()">全局恢复</button>
      </div>
      <div id="debugStatus" class="status muted"></div>
    </div>
  </div>

  <div>
    <div class="panel">
      <h2>流程节点 · <span id="defTitle" class="muted">未选择</span></h2>
      <p class="muted" style="margin:0 0 8px">创建前先看这里：每一步做什么、依赖谁、什么条件才进入、哪一步是最终产出。运行后节点会按实际状态着色。</p>
      <div id="topology" class="topo muted">（正在加载流程定义…）</div>
    </div>
    <div class="panel" style="margin-top:14px">
      <h2>意图列表（当前租户）</h2>
      <div class="row" style="margin-top:0">
        <select id="filterPhase" style="width:auto;flex:1" onchange="loadList()">
          <option value="">全部 phase</option>
          <option value="created">created</option>
          <option value="materializing">materializing</option>
          <option value="started">started</option>
          <option value="start_failed">start_failed</option>
          <option value="cancel_requested">cancel_requested</option>
          <option value="cancelled">cancelled</option>
        </select>
        <select id="filterDef" style="width:auto;flex:1" onchange="loadList()">
          <option value="">全部定义</option>
        </select>
      </div>
      <div class="row" style="margin-top:6px">
        <button class="ghost" onclick="listPrev()" id="prevPage">上一页</button>
        <button class="ghost" onclick="listNext()" id="nextPage">下一页</button>
        <span class="muted" id="pageInfo"></span>
      </div>
      <ul class="items" id="list"></ul>
    </div>
    <div class="panel" style="margin-top:14px">
      <h2>详情（五分区）</h2>
      <div id="detailStatus" class="status muted">未选择</div>
      <div class="tabs" id="detailTabs" style="display:none">
        <button class="tab" data-tab="overview" onclick="switchTab('overview')">概览</button>
        <button class="tab" data-tab="steps" onclick="switchTab('steps')">步骤</button>
        <button class="tab" data-tab="timeline" onclick="switchTab('timeline')">审计时间线</button>
        <button class="tab" data-tab="approval" onclick="switchTab('approval')">人工审批</button>
        <button class="tab" data-tab="recon" onclick="switchTab('recon')">对账与缺口</button>
        <button class="tab" data-tab="json" onclick="switchTab('json')">原始 JSON</button>
      </div>
      <div id="tab-overview" style="display:none">
        <div id="advice" class="muted" style="border:1px solid var(--line);border-radius:8px;padding:10px;margin-top:8px">（最终产出会显示在这里：补货建议或查询结果）</div>
      </div>
      <div id="tab-steps" style="display:none"><div id="stepsCards" class="muted">（选中实例后展示步骤卡片与 attempt 明细）</div></div>
      <div id="tab-timeline" style="display:none"><ul id="timeline" class="tl"></ul><div id="timelineEmpty" class="nodata" style="display:none">（无审计事件）</div></div>
      <div id="tab-approval" style="display:none">
        <div id="approvalCards" class="muted">（选中实例后展示审批实体；高额单在审批门等待时出现批准/拒绝按钮）</div>
      </div>
      <div id="tab-recon" style="display:none">
        <div id="reconCards"></div>
        <div id="gapCards"></div>
      </div>
      <div id="tab-json" style="display:none"><pre id="detail">（选择一个意图，或执行操作后在此查看响应）</pre></div>
    </div>
  </div>
</main>

<script>
const $ = (id) => document.getElementById(id)
let selected = null
let lastDetail = null // 最近一次详情（渲染步骤卡片/对账缺口卡片用）
let activeTab = 'overview'

function switchTab(name) {
  activeTab = name
  for (const t of document.querySelectorAll('#detailTabs .tab')) t.classList.toggle('active', t.dataset.tab === name)
  for (const id of ['overview','steps','timeline','approval','recon','json']) {
    $('tab-' + id).style.display = id === name ? '' : 'none'
  }
}

/**
 * 阶段 3 批复硬约束：界面不得把引擎尚不支持的 failed→ready 重试包装成可用功能。
 * 引擎 settleReadyForRetry 只接受 running/blocked_uncertain（契约 §4），所以：
 *  - failed 步骤：不渲染"重试"按钮，渲染「不可重试」标签 + 原因；
 *  - blocked_uncertain：只有对账已 resolve（无 open 对账且证据已确认）才出现重试按钮；
 *    有 open 对账时渲染「须先 resolve 对账」的禁用态提示（红线）。
 * 该判定与后端 ManualOperations 契约一致；即使前端漏判，后端 409 兜底。
 */
function retryability(step, detail) {
  if (step.status === 'failed') {
    // failed→ready 通道（集中审查批复）：自身失败可重试；依赖传播失败须先修上游。
    // 服务层还会校验失败证据（本地失败/外呼确认失败/授权拒绝），此处无法判定时
    // 仍开放按钮由后端现判——UI 不添加服务层没有的额外限制。
    const depFailed = (step.dependsOn || []).some((depStepId) => {
      const dep = (detail.steps || []).find((x) => x.stepId === depStepId)
      return dep && dep.status === 'failed'
    })
    if (depFailed) {
      return { allowed: false, reason: '失败由上游依赖传播；先修复/重试上游步骤', permanent: true }
    }
    return { allowed: true }
  }
  if (step.status === 'blocked_uncertain') {
    // ADR-0004（产品 S6）：按 wait_reason 区分呈现——approval-gate 的
    // blocked_uncertain 不是"外部结果未知"，retryStep 对它必 409（无 attempt）。
    if (step.waitReason === 'await_approval') {
      return { allowed: false, reason: '审批已过期或被撤销，请到「人工审批」分区重新发起', permanent: true }
    }
    if (step.waitReason === 'await_human_input') {
      return { allowed: false, reason: '审批有效性派发前校验未通过（过期/参数漂移/实例态），请取消实例并重新发起流程', permanent: true }
    }
    const open = (detail.openReconciliations || []).filter((r) => r.stepId === step.stepId)
    if (open.length > 0) return { allowed: false, reason: '存在 ' + open.length + ' 条 open 对账，须先确认外部结果并 resolve' }
    const latest = (step.attempts || []).slice(-1)[0]
    if (latest && latest.dispatchState === 'uncertain') {
      return { allowed: false, reason: '最新 attempt 证据仍是 uncertain（外部结果未确认），须先 resolve' }
    }
    return { allowed: true }
  }
  return { allowed: false, reason: '仅 failed(自身失败)/blocked_uncertain(已确认) 可重试', permanent: true }
}

// 人工处置（阶段 2 API）；令牌需带 workflow:* 权限（dev-token 已随 UI 输入签发）
async function retryStep(seq) {
  if (!selected) return
  const reason = prompt('重试原因（写入审计）') || undefined
  const r = await api('/api/workflows/' + selected + '/steps/' + seq + '/retry', {
    method: 'POST', headers: authHeaders(), body: JSON.stringify(reason ? { reason } : {}),
  })
  if (r.status === 200) showOk('detailStatus', '步骤 #' + seq + ' 已拨回 ready（MANUAL_RETRY 已审计）')
  else showError('detailStatus', 'retry 失败：' + (r.body?.error?.code || r.status) + (r.body?.error?.message ? ' · ' + r.body.error.message : ''))
  await loadDetail()
}

async function skipStep(seq) {
  if (!selected) return
  const reason = prompt('跳过原因（写入审计）') || undefined
  const r = await api('/api/workflows/' + selected + '/steps/' + seq + '/skip', {
    method: 'POST', headers: authHeaders(), body: JSON.stringify(reason ? { reason } : {}),
  })
  if (r.status === 200) showOk('detailStatus', '步骤 #' + seq + ' 已跳过（MANUAL_SKIP 已审计）')
  else showError('detailStatus', 'skip 失败：' + (r.body?.error?.code || r.status) + (r.body?.error?.message ? ' · ' + r.body.error.message : ''))
  await loadDetail()
}

async function resolveRecon(reconId) {
  const resolution = prompt('结论（confirmed_succeeded / confirmed_failed / compensated）', 'confirmed_succeeded')
  if (!resolution) return
  if (resolution !== 'confirmed_succeeded' && resolution !== 'confirmed_failed' && resolution !== 'compensated') {
    return showError('detailStatus', 'resolution 只接受 confirmed_succeeded / confirmed_failed / compensated')
  }
  const evidence = prompt('证据（必填：外部结果依据，如外部系统工单号）')
  if (!evidence || !evidence.trim()) return showError('detailStatus', 'resolve 需要 evidence（审计 fail-closed 要求）')
  // H3-1 §3.5：confirmed_failed 必须显式判定无副作用，逐字确认后才随请求上送；
  // 缺判定时服务层 fail-closed 拒绝（compensated 不允许重试，不需要该判定）。
  let sideEffectAttestation
  if (resolution === 'confirmed_failed') {
    const ack = prompt('该调用确认为失败且【无副作用】？请逐字输入「确认无副作用」以继续')
    if (ack !== '确认无副作用') return showError('detailStatus', '未逐字确认无副作用，resolve 已取消（fail-closed）')
    sideEffectAttestation = 'no-side-effect'
  }
  const externalRef = prompt('外部引用（可空）') || undefined
  const body = { resolution, evidence, ...(externalRef ? { externalRef } : {}), ...(sideEffectAttestation ? { sideEffectAttestation } : {}) }
  const r = await api('/api/workflows/' + selected + '/reconciliations/' + encodeURIComponent(reconId) + '/resolve', {
    method: 'POST', headers: authHeaders(), body: JSON.stringify(body),
  })
  if (r.status === 200) showOk('detailStatus', '对账已 resolve → ' + r.body.data.resolution + '，步骤 ' + r.body.data.stepStatus)
  else showError('detailStatus', 'resolve 失败：' + (r.body?.error?.code || r.status) + (r.body?.error?.message ? ' · ' + r.body.error.message : ''))
  await loadDetail()
}

async function acknowledgeGap(gapId) {
  const reason = prompt('确认缺口理由（必填：为什么接受该缺口）')
  if (!reason || !reason.trim()) return showError('detailStatus', 'acknowledge 需要 reason')
  const r = await api('/api/workflows/' + selected + '/audit-gaps/' + encodeURIComponent(gapId) + '/acknowledge', {
    method: 'POST', headers: authHeaders(), body: JSON.stringify({ reason }),
  })
  if (r.status === 200) showOk('detailStatus', '缺口已确认（acknowledged）')
  else showError('detailStatus', 'acknowledge 失败：' + (r.body?.error?.code || r.status) + (r.body?.error?.message ? ' · ' + r.body.error.message : ''))
  await loadDetail()
}

// 模拟 ERP（华北 t-huabei）真实数据集——与 mock-inventory-server 保持一致
const EXAMPLES = {
  // 阶段 D：覆盖设计文档 §3 的 A–E 五组验收用例（数据来自模拟 ERP 真实行）
  'inventory-replenishment-advice': [
    { label: 'A 库存充足：HB01/M-1001 可用 2980 ≥ 安全 50 → STOCK_OK（在途分支跳过）', args: { plant: 'HB01', materialCode: 'M-1001', safetyStock: 50, targetStock: 100 }, scopes: 'HB01,HB02,HB03' },
    { label: 'B 缺货无在途：HB02/M-2001 可用 38 < 50 → REPLENISH，缺口 62', args: { plant: 'HB02', materialCode: 'M-2001', safetyStock: 50, targetStock: 100 }, scopes: 'HB01,HB02,HB03' },
    { label: 'C 在途已覆盖：HB02/M-2003 可用 12、在途 60 → INCOMING_COVERED', args: { plant: 'HB02', materialCode: 'M-2003', safetyStock: 50, targetStock: 60 }, scopes: 'HB01,HB02,HB03' },
    { label: 'D 在途部分覆盖：HB03/M-3003 可用 0、有效在途 40 → REPLENISH，缺口 60', args: { plant: 'HB03', materialCode: 'M-3003', safetyStock: 50, targetStock: 100 }, scopes: 'HB01,HB02,HB03' },
    { label: 'E 数据缺失：HB01/NO-SUCH 不存在 → 阻断失败，不编造建议', args: { plant: 'HB01', materialCode: 'NO-SUCH', safetyStock: 50, targetStock: 100 }, scopes: 'HB01,HB02,HB03' },
  ],
  'stock-query': [
    { label: 'HB01 / M-1001 高强度螺栓（库存 3200/可用 2980）', args: { plant: 'HB01', materialCode: 'M-1001' }, scopes: 'HB01,HB02,HB03' },
    { label: 'HB01 / M-1002 不锈钢板（860）', args: { plant: 'HB01', materialCode: 'M-1002' }, scopes: 'HB01,HB02,HB03' },
    { label: 'HB01 / M-1003 密封圈（零库存，演示 0 可用）', args: { plant: 'HB01', materialCode: 'M-1003' }, scopes: 'HB01,HB02,HB03' },
    { label: 'HB02 / M-2001 伺服电机 750W（42/38）', args: { plant: 'HB02', materialCode: 'M-2001' }, scopes: 'HB01,HB02,HB03' },
    { label: 'HB02 / M-2003 直线导轨（27/12，低可用）', args: { plant: 'HB02', materialCode: 'M-2003' }, scopes: 'HB01,HB02,HB03' },
    { label: 'HB03 / M-3001 PLC 控制器（18）', args: { plant: 'HB03', materialCode: 'M-3001' }, scopes: 'HB01,HB02,HB03' },
    { label: 'HB03 / M-3003 气动电磁阀（演示零可用）', args: { plant: 'HB03', materialCode: 'M-3003' }, scopes: 'HB01,HB02,HB03' },
    { label: '⚠️ HB01 / NO-SUCH 不存在（演示 404 失败）', args: { plant: 'HB01', materialCode: 'NO-SUCH' }, scopes: 'HB01,HB02,HB03' },
    { label: '⚠️ HB99 / M-1001 工厂越权（演示 out-of-scope 拒绝）', args: { plant: 'HB99', materialCode: 'M-1001' }, scopes: 'HB01' },
  ],
  'purchase-order-query': [
    { label: 'PO-2026-1001 华北精密五金 ¥128,600（APPROVED）', args: { orderNo: 'PO-2026-1001' }, scopes: 'HB01,HB02,HB03' },
    { label: 'PO-2026-1002 天津伺服传动 ¥452,000（DELIVERED）', args: { orderNo: 'PO-2026-1002' }, scopes: 'HB01,HB02,HB03' },
    { label: 'PO-2026-1003 北京自动化 ¥88,900（PENDING）', args: { orderNo: 'PO-2026-1003' }, scopes: 'HB01,HB02,HB03' },
    { label: 'PO-2026-1004 河北钢材 ¥1,024,500（APPROVED）', args: { orderNo: 'PO-2026-1004' }, scopes: 'HB01,HB02,HB03' },
    { label: 'PO-2026-1005 华北气动（CANCELLED）', args: { orderNo: 'PO-2026-1005' }, scopes: 'HB01,HB02,HB03' },
    { label: '⚠️ PO-NOPE 不存在（演示 404）', args: { orderNo: 'PO-NOPE' }, scopes: 'HB01,HB02,HB03' },
  ],
  'linear-readonly': [{ label: '两步只读桩（自动连续执行）', args: {}, scopes: 'HB01' }],
  'diamond-readonly': [{ label: '四步钻石依赖只读桩', args: {}, scopes: 'HB01' }],
  // 阶段 4：通用性验证三场景示例
  'order-approval': [
    { label: '小额自动通过：PO-2026-1003 数量 25 < 30 → AUTO_APPROVED', args: { orderNo: 'PO-2026-1003' }, scopes: 'HB01,HB02,HB03' },
    { label: '高额待人工审批：PO-2026-1001 数量 900 ≥ 30 → 审批门等待，在「人工审批」分区批准/拒绝（理由必填）', args: { orderNo: 'PO-2026-1001' }, scopes: 'HB01,HB02,HB03' },
    { label: '高额待人工审批：PO-2026-1004 数量 35 ≥ 30 → 审批门等待', args: { orderNo: 'PO-2026-1004' }, scopes: 'HB01,HB02,HB03' },
    { label: '⚠️ PO-NOPE 不存在（演示 404 失败）', args: { orderNo: 'PO-NOPE' }, scopes: 'HB01,HB02,HB03' },
  ],
  'lead-processing': [
    { label: '企业轨：来源 partner（深校验 + 分配大客户销售）', args: { company: '华北精密五金有限公司', contact: 'procurement@hbpw.example', leadSource: 'partner' }, scopes: 'HB01,HB02,HB03' },
    { label: 'SMB 轨：来源 web-form（轻校验 + 自助转化）', args: { company: '天津某机械加工厂', contact: '13800138000', leadSource: 'web-form' }, scopes: 'HB01,HB02,HB03' },
    { label: '⚠️ 缺联系方式（演示参数校验失败）', args: { company: '某公司', contact: '', leadSource: 'partner' }, scopes: 'HB01,HB02,HB03' },
  ],
  'incident-recovery': [
    { label: '正常执行：HB01/M-1001 一次成功（无需恢复）', args: { plant: 'HB01', materialCode: 'M-1001' }, scopes: 'HB01,HB02,HB03' },
    { label: '演练恢复：配合 ERP 故障注入（5xx）→ uncertain → 对账 resolve → 重试恢复', args: { plant: 'HB01', materialCode: 'M-1001' }, scopes: 'HB01,HB02,HB03' },
    { label: '⚠️ HB01/NO-SUCH 不存在（演示 404 → retry 策略下最终 failed）', args: { plant: 'HB01', materialCode: 'NO-SUCH' }, scopes: 'HB01,HB02,HB03' },
  ],
}

// 流程定义（来自 GET /api/debug/definitions，与后端预设同源，不在此手抄）
let DEFINITIONS = []

// 人工处置权限（阶段 2/3）：勾选后附加 workflow:*，签发令牌时合并
const OPS_PERMS = ['workflow:retry', 'workflow:skip', 'workflow:resolve', 'workflow:acknowledge', 'workflow:approve']
// 生命周期权限：工作台一切操作都经正式 /api/workflows（create/start/get/list/cancel），
// stage-A/08 缺口 1 权限门要求 workflow:start/workflow:read，缺了会自锁在 403。
const LIFECYCLE_PERMS = ['workflow:start', 'workflow:read']

function basePermissions(def) {
  return def === 'purchase-order-query' || def === 'order-approval' ? ['purchase:read']
    : def === 'inventory-replenishment-advice' ? ['stock:read', 'purchase:read']
    : def === 'incident-recovery' ? ['stock:read']
    : def.startsWith('stock') ? ['stock:read'] : []
}

function syncPermissions() {
  const def = $('defName').value
  const base = basePermissions(def)
  const perms = [...base, ...LIFECYCLE_PERMS, ...($('withOpsPerms').checked ? OPS_PERMS : [])]
  $('permissions').value = perms.join(',')
}

function onDefChange() {
  const def = $('defName').value
  // 联动权限（阶段 D 业务流同时需要库存与采购在途查询权限）
  syncPermissions()
  // 重建示例下拉
  const sel = $('examples')
  sel.innerHTML = '<option value="">— 选择测试数据 —</option>' +
    (EXAMPLES[def] || []).map((e, i) => '<option value="' + i + '">' + e.label + '</option>').join('')
  // 默认填第一个示例
  if ((EXAMPLES[def] || []).length) fillExampleByIndex(0)
  renderTopology(null)
  // 切换流程即"换一个测试对象"：清掉上一条实例的详情/结果卡片，避免左右两侧
  // 讲的是两件事（下拉选 stock-query，右侧还挂着补货实例的 STOCK_OK）。
  selected = null
  $('detailStatus').textContent = '未选择（已切换到 ' + def + '）'
  $('detailStatus').className = 'status muted'
  $('advice').textContent = '（最终产出会显示在这里：补货建议或查询结果）'
  $('advice').className = 'muted'
  $('detail').textContent = '（选择一个意图，或执行操作后在此查看响应）'
  loadList().catch(() => {})
}

async function loadDefinitions() {
  const r = await api('/api/debug/definitions', { headers: authHeaders() })
  if (r.status === 200) {
    // 业务流排在前面；其余保持后端顺序
    const rank = (d) => { const i = DEF_ORDER.indexOf(d.defName); return i === -1 ? DEF_ORDER.length : i }
    DEFINITIONS = (r.body.data || []).slice().sort((a, b) => rank(a) - rank(b))
    // 用后端定义重建下拉，避免页面与预设漂移
    const sel = $('defName')
    const current = sel.value
    sel.innerHTML = DEFINITIONS.map((d) =>
      '<option value="' + esc(d.defName) + '">' + esc(d.defName) + ' · ' + esc(DEF_LABELS[d.defName] || ('v' + d.defVersion)) + '</option>',
    ).join('')
    if (DEFINITIONS.some((d) => d.defName === current)) sel.value = current
    onDefChange()
    return
  }
  renderTopology(null)
}

const DEF_ORDER = ['inventory-replenishment-advice', 'order-approval', 'lead-processing', 'incident-recovery', 'stock-query', 'purchase-order-query', 'linear-readonly', 'diamond-readonly']
const DEF_LABELS = {
  'inventory-replenishment-advice': '库存预警与补货建议（阶段 D 业务流）',
  'order-approval': '采购订单审批（阶段 4 通用场景）',
  'lead-processing': '客户线索处理（阶段 4 通用场景）',
  'incident-recovery': '异常恢复演练（阶段 4 通用场景）',
  'stock-query': '真实 ERP 库存查询',
  'purchase-order-query': '真实 ERP 采购单查询',
  'linear-readonly': '两步只读桩',
  'diamond-readonly': '钻石依赖只读桩',
}

const STEP_TYPE_LABEL = { 'domain-tool': '外部调用', compute: '本地计算', 'human-input': '人工输入', 'approval-gate': '审批', subflow: '子流程' }
const STATE_LABEL = { pending: '待执行', ready: '就绪', running: '执行中', waiting: '等待', completed: '已完成', failed: '失败', skipped: '已跳过', cancelled: '已取消', blocked_uncertain: '结果不确定' }

// ADR-0004（产品 S6）：blocked_uncertain 按 wait_reason 区分呈现——审批过期/
// 撤销与 D7 拦截不是"外部结果未知"，避免处置界面的误导措辞。
function stepStateLabel(s) {
  if (s.status === 'blocked_uncertain') {
    if (s.waitReason === 'await_approval') return '审批已过期/待重发起'
    if (s.waitReason === 'await_human_input') return '待人工处置'
  }
  return STATE_LABEL[s.status] || s.status
}

function esc(v) {
  return String(v).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]))
}

// 渲染当前流程定义的节点拓扑；detail 传入时叠加每个节点的实际状态
function renderTopology(detail) {
  const el = $('topology')
  const defName = $('defName').value
  const def = DEFINITIONS.find((d) => d.defName === defName)
  $('defTitle').textContent = def ? defName + '@' + def.defVersion : '未选择'
  if (!def) { el.textContent = '（无流程定义）'; return }
  const bySeq = new Map()
  if (detail && Array.isArray(detail.steps)) for (const s of detail.steps) bySeq.set(s.seq, s)
  const onlySameDef = detail && detail.defName === def.defName

  el.innerHTML = (def.description
      ? '<div class="def-desc">' + esc(def.description) + '</div>' : '')
    + def.steps.map((s) => {
    const live = onlySameDef ? bySeq.get(s.seq) : null
    const status = live ? live.status : null
    const isOutput = def.outputStepSeq === s.seq
    const deps = (s.dependsOnSeq || []).length ? '依赖 ' + s.dependsOnSeq.map((n) => '#' + n).join('、') : '无依赖'
    const cond = s.conditionExpr ? '条件 <code>' + esc(s.conditionExpr) + '</code>' : '无条件进入'
    const args = s.passInput ? '入参透传 create.arguments'
      : s.arguments ? '入参 <code>' + esc(JSON.stringify(s.arguments)) + '</code>' : ''
    const verdict = live && live.conditionResult !== null && live.conditionResult !== undefined
      ? ' · 守卫求值 ' + (live.conditionResult ? '<b>true</b>（进入）' : '<b>false</b>（跳过）') : ''
    const fail = live && live.failureCode ? ' · 失败原因 <b>' + esc(live.failureCode) + '</b>' : ''
    return '<div class="node' + (status ? ' st-' + esc(status) : '') + '">'
      + '<div class="head">'
      + '<span class="seq">#' + s.seq + '</span>'
      + '<span class="tool">' + esc(s.toolName) + '</span>'
      + '<span class="tag' + (s.stepType === 'compute' ? ' compute' : '') + '">' + esc(STEP_TYPE_LABEL[s.stepType] || s.stepType) + '</span>'
      + (isOutput ? '<span class="tag io">最终产出</span>' : '')
      + (status ? '<span class="state ' + esc(status) + '">' + esc(STATE_LABEL[status] || status) + '</span>' : '')
      + '</div>'
      // 业务含义放最前面：这是给"看测试的人"读的，技术细节退到第二行
      + (s.description ? '<div class="biz">' + esc(s.description) + '</div>' : '')
      + '<div class="meta">' + deps + ' · ' + cond + verdict + fail + (args ? ' · ' + args : '') + '</div>'
      + '</div>'
  }).join('')
    + '<div class="legend"><span>节点状态来自最近一次打开的实例；未运行时只看定义。</span>'
    + '<span>实线=已执行 · 虚线=已跳过 · 绿=完成 · 红=失败 · 黄=进行中</span></div>'
}

function fillExample() {
  const def = $('defName').value
  const idx = $('examples').value
  if (idx === '') return
  fillExampleByIndex(Number(idx))
}

function fillExampleByIndex(i) {
  const def = $('defName').value
  const ex = (EXAMPLES[def] || [])[i]
  if (!ex) return
  $('args').value = JSON.stringify(ex.args)
  if (ex.scopes) $('dataScopes').value = ex.scopes
}

async function ensureToken() {
  if (token()) return token()
  await mintToken()
  return token()
}

async function oneClickDemo() {
  try {
    const def = $('defName').value
    // 参数校验
    let args = {}
    const raw = $('args').value.trim()
    if (raw) { try { args = JSON.parse(raw) } catch { return showError('detailStatus', 'arguments 不是合法 JSON') } }
    const t = await ensureToken()
    if (!t) return showError('detailStatus', '无可用令牌（签发失败或未配置开发装配）')
    const headers = { 'content-type': 'application/json', authorization: 'Bearer ' + t }
    const c = await api('/api/workflows', { method: 'POST', headers, body: JSON.stringify({ defName: def, arguments: args }) })
    if (c.status !== 201 && c.status !== 200) return showError('detailStatus', 'create 失败：' + (c.body?.error?.code || c.status))
    const id = c.body.data.intentId
    selected = id
    showOk('detailStatus', '已创建 ' + id + '，正在启动…')
    const s = await api('/api/workflows/' + id + '/start', { method: 'POST', headers, body: '{}' })
    if (s.status !== 200) return showError('detailStatus', 'start 失败：' + (s.body?.error?.code || s.status))
    showOk('detailStatus', '🚀 已创建并启动，Worker 自动执行中…（列表 1.5s 自动刷新）')
    await loadList()
    // 约 2.5s 后自动打开详情，便于看到 completed
    setTimeout(() => loadDetail(true), 2500)
  } catch (e) {
    showError('detailStatus', '一键演示失败：' + e.message)
  }
}

onDefChange()
// 流程定义从后端拉取（同一份预设），拿到后重建下拉并渲染节点拓扑
loadDefinitions()

function token() { const t = $('token').value.trim(); return t || null }
function authHeaders(extra = {}) {
  const h = { 'content-type': 'application/json', ...extra }
  const t = token(); if (t) h.authorization = 'Bearer ' + t
  return h
}
function showError(where, err) { $(where).textContent = '❌ ' + err; $(where).className = 'status err' }
function showOk(where, msg) { $(where).textContent = '✅ ' + msg; $(where).className = 'status ok' }

async function api(path, options = {}) {
  const res = await fetch(path, options)
  const text = await res.text()
  let body = null; try { body = text ? JSON.parse(text) : null } catch { body = text }
  return { status: res.status, body }
}

async function mintToken() {
  try {
    const permissions = $('permissions').value.split(',').map((s) => s.trim()).filter(Boolean)
    const dataScopes = $('dataScopes').value.split(',').map((s) => s.trim()).filter(Boolean)
    const r = await api('/api/debug/dev-token', { method:'POST', headers:authHeaders(),
      body: JSON.stringify({ subject:$('subject').value, tenant:$('tenant').value, permissions, dataScopes }) })
    if (r.status !== 200) throw new Error(r.body?.error?.code || r.status)
    $('token').value = r.body.data.token
    $('who').textContent = '身份：' + r.body.data.subject + ' @ ' + r.body.data.tenant
      + ' · 权限 ' + (r.body.data.permissions||[]).join(',')
      + ' · 范围 ' + (r.body.data.dataScopes||[]).join(',')
    showOk('debugStatus','开发令牌已签发（' + r.body.data.ttlSeconds + 's）')
  } catch (e) { showError('debugStatus', '签发失败（需 BOSS_AGENT_DEBUG_WORKFLOWS=on）：' + e.message) }
}

async function createWorkflow() {
  let arguments_ = {}
  const raw = $('args').value.trim()
  if (raw) { try { arguments_ = JSON.parse(raw) } catch { return showError('detailStatus','arguments 不是合法 JSON') } }
  const headers = authHeaders()
  const key = $('idem').value.trim(); if (key) headers['Idempotency-Key'] = key
  const r = await api('/api/workflows', { method:'POST', headers, body: JSON.stringify({ defName:$('defName').value, arguments: arguments_ }) })
  $('detail').textContent = JSON.stringify(r.body, null, 2)
  if (r.status === 201 || r.status === 200) {
    showOk('detailStatus', (r.status===201?'已创建':'幂等回放') + ' · ' + r.body.data.intentId)
    selected = r.body.data.intentId; await loadList(); await loadDetail(true)
  } else showError('detailStatus', r.body?.error?.code || r.status)
}

// 阶段 3 C1：列表筛选 + 分页（limit 20/页，offset 由按钮驱动）
const PAGE_SIZE = 20
let listOffset = 0

function listPrev() { listOffset = Math.max(listOffset - PAGE_SIZE, 0); loadList() }
function listNext() { listOffset += PAGE_SIZE; loadList() }

async function loadList() {
  const phase = $('filterPhase') ? $('filterPhase').value : ''
  const defName = $('filterDef') ? $('filterDef').value : ''
  const qs = new URLSearchParams({ limit: String(PAGE_SIZE), offset: String(listOffset) })
  if (phase) qs.set('phase', phase)
  if (defName) qs.set('defName', defName)
  const r = await api('/api/workflows?' + qs.toString(), { headers: authHeaders() })
  $('list').innerHTML = ''
  if (r.status !== 200) { showError('detailStatus','列表失败：'+(r.body?.error?.code||r.status)); return }
  const items = r.body.data || []
  // 填充定义筛选下拉（首次）
  if ($('filterDef') && $('filterDef').options.length <= 1 && DEFINITIONS.length) {
    $('filterDef').innerHTML = '<option value="">全部定义</option>' +
      DEFINITIONS.map((d) => '<option value="' + esc(d.defName) + '">' + esc(d.defName) + '</option>').join('')
  }
  $('pageInfo').textContent = items.length
    ? '第 ' + (listOffset + 1) + '–' + (listOffset + items.length) + ' 条'
    : (listOffset > 0 ? '（无更多）' : '（空）')
  $('prevPage').disabled = listOffset === 0
  $('nextPage').disabled = items.length < PAGE_SIZE
  for (const it of items) {
    const li = document.createElement('li')
    const eng = it.engineStatus ? ' / ' + it.engineStatus : ''
    li.innerHTML = '<div><span class="phase">'+it.phase+eng+'</span></div>'
      + '<div class="muted">'+it.defName+'@'+it.defVersion+' · '+it.intentId+'</div>'
    li.onclick = () => { selected = it.intentId; listOffset = 0; loadDetail(true) }
    if (it.intentId === selected) li.style.borderColor = 'var(--accent)'
    $('list').appendChild(li)
  }
}

async function loadDetail(syncDef = false) {
  if (!selected) return
  const r = await api('/api/workflows/' + selected, { headers: authHeaders() })
  $('detail').textContent = JSON.stringify(r.body, null, 2)
  if (r.status === 200) {
    const d = r.body.data
    lastDetail = d
    $('detailTabs').style.display = ''
    const advice = d.result && d.result.decision
      ? ' · 建议 ' + d.result.decision + (d.result.gap !== undefined ? '（缺口 ' + d.result.gap + '）' : '')
      : ''
    showOk('detailStatus', selected + ' · ' + d.phase + ' / ' + (d.engineStatus ?? '未物化') + advice)
    // 拓扑跟随实例，避免用 A 定义的状态去着色 B 的节点。
    // 但只在用户"明确选中某条实例"时切换下拉框：自动刷新每 1.5s 调一次，
    // 若无条件回写，用户手动切换到别的流程会在下一次刷新时被拽回去。
    if (syncDef && d.defName && d.defName !== $('defName').value && DEFINITIONS.some((x) => x.defName === d.defName)) {
      $('defName').value = d.defName
      $('examples').innerHTML = '<option value="">— 选择测试数据 —</option>' +
        (EXAMPLES[d.defName] || []).map((e, i) => '<option value="' + i + '">' + e.label + '</option>').join('')
    }
    // 拓扑只跟随"当前选中的定义"：用户切到别的流程后，旧实例的状态不再叠加，
    // 否则会出现"选的是 stock-query、节点却是补货流程"的错位。
    renderTopology(d.defName === $('defName').value ? d : null)
    renderAdvice(d)
    renderStepsTab(d)
    renderTimelineTab(d)
    renderReconTab(d)
    void loadApprovals()
  } else showError('detailStatus', r.body?.error?.code || r.status)
}

// ── 阶段 3：详情页五分区渲染 ──────────────────────────────────────────────

const DISPATCH_LABEL = {
  not_dispatched: '未派发', dispatched: '在途', uncertain: '结果不确定',
  confirmed_succeeded: '确认成功', confirmed_failed: '确认失败',
}

// 步骤分区：卡片 + attempt 明细（C3：失败在哪、为什么、重试几次）
function renderStepsTab(d) {
  const el = $('stepsCards')
  if (!d.steps || d.steps.length === 0) { el.textContent = '（未物化：无引擎步骤）'; el.className = 'nodata'; return }
  el.className = ''
  el.innerHTML = d.steps.map((s) => {
    const atts = (s.attempts || []).map((a) =>
      '<li>#' + a.attemptNo + ' <code>' + esc(a.callId.slice(-8)) + '</code> ' + esc(DISPATCH_LABEL[a.dispatchState] || a.dispatchState)
      + (a.failureCode ? ' · 失败码 <code>' + esc(a.failureCode) + '</code>' : '')
      + (a.externalRef ? ' · 引用 <code>' + esc(a.externalRef) + '</code>' : '')
      + (a.idempotencyKey ? ' · 幂等键 <code>' + esc(a.idempotencyKey.slice(-8)) + '</code>' : '')
      + '</li>').join('')
    // 重试可用性：failed（自身失败）与已确认的 blocked_uncertain 可重试（阶段 2 契约
    // + 集中审查批复的 failed→ready 通道）；渲染层与服务层同一规则，不一致时后端仍拒
    const ra = retryability(s, d)
    const retryCtl = (s.status === 'failed' || s.status === 'blocked_uncertain')
      ? (ra.allowed
          ? '<button class="ghost" onclick="retryStep(' + s.seq + ')">重试</button>'
          : '<span class="nr" title="' + esc(ra.reason) + '">不可重试：' + esc(ra.reason) + '</span>')
      : ''
    const skipCtl = ['pending', 'blocked_uncertain'].includes(s.status)
      ? '<button class="ghost" onclick="skipStep(' + s.seq + ')">跳过</button>' : ''
    const io = (s.input !== null && s.input !== undefined ? '<div class="meta">入参 <code>' + esc(JSON.stringify(s.input)) + '</code></div>' : '')
      + (s.output !== null && s.output !== undefined ? '<div class="meta">输出 <code>' + esc(JSON.stringify(s.output)) + '</code></div>' : '')
    return '<div class="node st-' + esc(s.status) + '">'
      + '<div class="head"><span class="seq">#' + s.seq + '</span><span class="tool">' + esc(s.toolName || s.stepType) + '</span>'
      + '<span class="state ' + esc(s.status) + '">' + esc(stepStateLabel(s)) + '</span>'
      + (s.failureCode ? '<span class="state failed">失败原因 <b>' + esc(s.failureCode) + '</b></span>' : '')
      + '<span style="margin-left:auto">' + retryCtl + skipCtl + '</span></div>'
      + '<div class="meta">attempt 共 ' + (s.attempts || []).length + ' 次（上限 3）</div>'
      + (atts ? '<ul class="attempts">' + atts + '</ul>' : '')
      + io
      + '</div>'
  }).join('')
}

// 审计时间线分区（C2）
function renderTimelineTab(d) {
  const tl = $('timeline')
  const empty = $('timelineEmpty')
  const evs = d.auditTimeline || []
  if (evs.length === 0) { tl.innerHTML = ''; empty.style.display = ''; return }
  empty.style.display = 'none'
  tl.innerHTML = evs.map((e) =>
    '<li class="k-' + esc(e.kind) + (e.reconstructed ? ' rec' : '') + '">'
    + '<span class="t">' + esc(e.occurredAt) + '</span> <span class="k">' + esc(e.kind) + '</span>'
    + (e.denyCode ? ' <span class="err">deny=' + esc(e.denyCode) + '</span>' : '')
    + '<div class="m">' + esc(e.message || e.subject) + '</div>'
    + '</li>').join('')
}

// 对账与缺口分区（C2）：卡片带处置按钮，直连阶段 2 API
function renderReconTab(d) {
  const recon = d.openReconciliations || []
  const gaps = (d.auditGaps || [])
  const reconHtml = recon.length === 0
    ? '<div class="nodata">（无 open 对账）</div>'
    : '<h2 style="margin-top:2px">Open 对账责任</h2>' + recon.map((rc) =>
      '<div class="card recon-open"><div class="ttl">对账 ' + esc(rc.reconciliationId.slice(-12)) + ' · ' + esc(rc.externalSystem) + '</div>'
      + '<div class="sub">步骤 ' + esc(rc.stepId ? rc.stepId.slice(-8) : '?') + ' · 截止 ' + new Date(rc.dueAt).toISOString() + '</div>'
      + '<div class="row"><button onclick="resolveRecon(\\'' + esc(rc.reconciliationId) + '\\')">resolve（凭证据确认外部结果）</button></div>'
      + '</div>').join('')
  const openGaps = gaps.filter((g) => g.status === 'open')
  const ackGaps = gaps.filter((g) => g.status === 'acknowledged')
  const gapHtml = gaps.length === 0
    ? '<div class="nodata" style="margin-top:8px">（无审计缺口）</div>'
    : '<h2 style="margin-top:10px">审计缺口（open ' + openGaps.length + ' / 已确认 ' + ackGaps.length + '）</h2>'
      + gaps.map((g) =>
      '<div class="card ' + (g.status === 'open' ? 'gap-open' : '') + '"><div class="ttl">' + esc(g.reason) + ' · ' + esc(g.scope || 'workflow') + '</div>'
      + '<div class="sub">' + esc(g.gapId) + ' · 检出于 ' + esc(g.detectedAt)
      + (g.status === 'acknowledged' ? ' · 已由 ' + esc(g.acknowledgedBy || '') + ' 确认：' + esc(g.acknowledgeReason || '') : '')
      + '</div>'
      + (g.status === 'open' ? '<div class="row"><button class="ghost" onclick="acknowledgeGap(\\'' + esc(g.gapId) + '\\')">确认缺口（写理由）</button></div>' : '')
      + '</div>').join('')
  $('reconCards').innerHTML = reconHtml
  $('gapCards').innerHTML = gapHtml
}

// 人工审批分区（H1）：审批实体只读展示 + gate waiting 时的批准/拒绝入口。
// 理由必填（服务层 REASON_MIN=1 强校验，这里先在前端拦一道，避免空理由请求）。
let approvalsCache = []
async function loadApprovals() {
  if (!selected) return
  const r = await api('/api/workflows/' + selected + '/approvals', { headers: authHeaders() })
  const el = $('approvalCards')
  if (r.status !== 200) {
    // 权限不足等情况不打断详情页其它分区
    approvalsCache = []
    el.className = 'muted'
    el.textContent = '（审批列表不可读：' + (r.body?.error?.code || r.status) + '）'
    return
  }
  approvalsCache = r.body.data || []
  renderApprovalTab()
}

const APPROVAL_LABEL = { pending: '待审批', approved: '已批准', rejected: '已拒绝', cancelled: '已取消' }
const CANCEL_REASON_LABEL = { expired: '已过期', applicant: '申请人撤销', 'workflow-cancel': '随流程取消' }

function fmtExpiry(expiresAt) {
  if (!expiresAt) return ''
  const ms = Date.parse(expiresAt) - Date.now()
  if (ms <= 0) return '<span class="nr">已过期（' + esc(expiresAt) + '）</span>'
  const h = Math.floor(ms / 3600000), m = Math.floor((ms % 3600000) / 60000)
  return '过期时间 ' + esc(expiresAt) + '（还有 ' + (h > 0 ? h + ' 小时 ' : '') + m + ' 分钟）'
}

// 人工审批分区（H1 → ADR-0004 v2）：审批实体卡片带 v2 字段呈现（summary/
// expiresAt/attemptNo/上局终局理由/SoD 徽标）+ 撤销（申请人）与重新发起
//（workflow:retry 触点）入口。
function renderApprovalTab() {
  const el = $('approvalCards')
  if (approvalsCache.length === 0) {
    el.className = 'nodata'
    el.textContent = '（无审批实体：本实例未走人工审批门，或高额分支尚未进入等待）'
    return
  }
  el.className = ''
  el.innerHTML = approvalsCache.map((a) => {
    const canDecide = a.status === 'pending' && a.workflowStatus !== 'cancelled' && a.workflowStatus !== 'cancelling'
    // 撤销入口：pending 即可见（申请人身份由服务层判定，非申请人 403）
    const cancelCtl = a.status === 'pending'
      ? '<button class="ghost" onclick="cancelApproval(\\'' + esc(a.approvalId) + '\\')">撤销申请</button>'
      : ''
    // 重新发起入口：终局（cancelled/rejected）且是该 gate 最新 attempt，且 gate 处于
    // blocked_uncertain(await_approval)（过期/撤销收敛落点）——由步骤状态驱动
    const gate = (lastDetail?.steps || []).find((s) => s.stepId === a.stepId)
    const isLatest = approvalsCache.filter((x) => x.stepId === a.stepId)
      .every((x) => x.attemptNo <= a.attemptNo)
    const reissueCtl = !canDecide && (a.status === 'cancelled' || a.status === 'rejected') && isLatest
      && gate && gate.status === 'blocked_uncertain' && gate.waitReason === 'await_approval'
        && a.workflowStatus !== 'cancelled' && a.workflowStatus !== 'cancelling'
      ? '<button onclick="reissueApproval(' + a.stepSeq + ')">重新发起审批</button>'
      : ''
    // 上局终局摘要（S4/S8：审批人能看懂"这次为何再议"）
    const prev = approvalsCache
      .filter((x) => x.stepId === a.stepId && x.attemptNo === a.attemptNo - 1)[0]
    const prevLine = prev
      ? '<div class="sub muted">上次（第 ' + prev.attemptNo + ' 次）：'
        + esc(APPROVAL_LABEL[prev.status] || prev.status)
        + (prev.status === 'cancelled' && prev.reason ? ' · ' + esc(CANCEL_REASON_LABEL[prev.reason] || prev.reason) : '')
        + (prev.status === 'rejected' && prev.reason ? ' · 拒绝理由：' + esc(prev.reason) : '')
        + '</div>'
      : ''
    const badges =
      (a.attemptNo > 1 ? '<span class="state waiting">第 ' + a.attemptNo + ' 次申请</span> ' : '')
      + (a.selfApprovePolicy === 'forbid' ? '<span class="state failed">禁止自审</span> ' : '')
    const actions = (canDecide
      ? '<button onclick="decideApproval(' + a.stepSeq + ',\\'approved\\')">批准</button>'
        + '<button class="ghost" onclick="decideApproval(' + a.stepSeq + ',\\'rejected\\')">拒绝</button>'
      : '') + cancelCtl + reissueCtl
    return '<div class="card ' + (a.status === 'pending' ? 'recon-open' : '') + '">'
      + '<div class="ttl">审批 · ' + esc(APPROVAL_LABEL[a.status] || a.status) + ' ' + badges + '</div>'
      + (a.summary ? '<div class="sub"><b>' + esc(a.summary) + '</b></div>' : '')
      + '<div class="sub">申请人 ' + esc(a.applicantSubject) + ' · 发起于 ' + esc(a.requestedAt)
      + ' · 流程 ' + esc(a.workflowStatus || '?') + '</div>'
      + (a.status === 'pending' && a.expiresAt ? '<div class="sub">' + fmtExpiry(a.expiresAt) + '</div>' : '')
      + prevLine
      + (a.approverSubject
          ? '<div class="sub">决议人 ' + esc(a.approverSubject) + (a.selfApproved ? '（申请人自审）' : '')
            + ' · ' + esc(a.decidedAt) + ' · 理由：' + esc(a.reason) + '</div>'
          : '')
      + (actions ? '<div class="row">' + actions + '</div>' : '')
      + '</div>'
  }).join('')
}

async function cancelApproval(approvalId) {
  if (!selected) return
  if (!confirm('确认撤销该审批申请？撤销后流程暂停在 blocked；若不再需要，请取消实例。')) return
  const r = await api('/api/workflows/' + selected + '/approvals/' + encodeURIComponent(approvalId) + '/cancel', {
    method: 'POST', headers: authHeaders(), body: '{}',
  })
  // S9 文案口径：撤销≠终止流程
  if (r.status === 200) showOk('detailStatus', '已撤销。流程已暂停在 blocked；若不再需要，请取消实例。')
  else showError('detailStatus', '撤销失败：' + (r.body?.error?.code || r.status) + (r.body?.error?.message ? ' · ' + r.body.error.message : ''))
  await loadDetail()
}

async function reissueApproval(seq) {
  if (!selected) return
  const note = prompt('重新发起说明（可选，写入审计，供审批人了解"这次为何再议"）') ?? ''
  const r = await api('/api/workflows/' + selected + '/steps/' + seq + '/approval-requests', {
    method: 'POST', headers: authHeaders(), body: JSON.stringify({ note }),
  })
  if (r.status === 201 || r.status === 200) {
    const n = r.body?.data?.approval?.attemptNo
    showOk('detailStatus', (r.body?.data?.replayed ? '已有进行中的审批请求' : '已重新发起审批（第 ' + n + ' 次申请）') + '——等待审批人决议')
  } else if (r.body?.error?.code === 'wf-approval-pending-expired') {
    showError('detailStatus', '上一个审批请求已过期，请等对账收敛后重新发起（或再试一次）')
  } else {
    showError('detailStatus', '重新发起失败：' + (r.body?.error?.code || r.status) + (r.body?.error?.message ? ' · ' + r.body.error.message : ''))
  }
  await loadDetail()
}

async function decideApproval(seq, decision) {
  if (!selected) return
  const reason = prompt((decision === 'approved' ? '批准' : '拒绝') + '理由（必填，写入审计）')
  if (!reason || !reason.trim()) return showError('detailStatus', '审批决议必须填写理由')
  const r = await api('/api/workflows/' + selected + '/steps/' + seq + '/decision', {
    method: 'POST', headers: authHeaders(), body: JSON.stringify({ decision, reason: reason.trim() }),
  })
  if (r.status === 200) showOk('detailStatus', '审批已' + (decision === 'approved' ? '批准' : '拒绝') + '（APPROVAL_DECIDED 已审计）')
  else showError('detailStatus', '审批失败：' + (r.body?.error?.code || r.status) + (r.body?.error?.message ? ' · ' + r.body.error.message : ''))
  await loadDetail()
}

// 补货建议的三种结论；只有这三种才用建议卡片，其余流程走通用结果卡片
const REPLENISH_DECISIONS = new Set(['STOCK_OK', 'INCOMING_COVERED', 'REPLENISH'])

// 阶段 D：把最终产出单独渲染，避免在原始 JSON 里翻找。
// 注意这里是"最终产出"而非"补货建议"：stock-query 等流程的 result 是库存 DTO，
// 没有 decision/branch 字段，必须走通用渲染，否则会显示 undefined。
function renderAdvice(d) {
  const el = $('advice')
  if (!d.result) { el.textContent = '（尚未产出结果：工作流未完成或已失败）'; el.className = 'muted'; return }
  const r = d.result
  if (!r || typeof r !== 'object' || !REPLENISH_DECISIONS.has(r.decision)) {
    renderGenericResult(el, r)
    return
  }
  const rows = [
    ['结论', r.decision],
    ['分支', r.branch === 'sufficient' ? '库存充足（未查在途）' : r.branch === 'insufficient' ? '库存不足（已查在途）' : '—'],
    ['工厂/物料', (r.plant || '') + ' / ' + (r.materialCode || '') + (r.materialName ? ' · ' + r.materialName : '')],
    ['可用 / 安全 / 目标', r.available + ' / ' + r.safetyStock + ' / ' + r.targetStock],
    ['有效在途', (r.incoming ?? 0) + (r.incomingOrders && r.incomingOrders.length ? '（' + r.incomingOrders.join('、') + '）' : '')],
    ['建议补货', String(r.gap ?? 0) + ' ' + (r.unit || '')],
    ['需人工确认', r.requiresHumanConfirmation ? '是（本版不自动下单）' : '否'],
  ]
  el.className = ''
  el.innerHTML = rows.map(([k, v]) => '<div><span class="muted">' + k + '：</span><b>' + String(v) + '</b></div>').join('')
    + '<div style="margin-top:6px" class="muted">' + (r.recommendation || '') + '</div>'
}

// 通用结果卡片：非补货流程（stock-query / purchase-order-query 等）按字段平铺，
// 值只做文本转义，不拼接 HTML。
function renderGenericResult(el, r) {
  const label = (k) => k.replace(/([A-Z])/g, ' $1').replace(/^./, (c) => c.toUpperCase())
  const entries = r && typeof r === 'object' && !Array.isArray(r) ? Object.entries(r) : [['结果', r]]
  el.className = ''
  el.innerHTML = entries
    .filter(([, v]) => v !== null && v !== undefined && typeof v !== 'object')
    .map(([k, v]) => '<div><span class="muted">' + esc(label(k)) + '：</span><b>' + esc(v) + '</b></div>')
    .join('')
    + (entries.some(([, v]) => v !== null && typeof v === 'object')
      ? '<div style="margin-top:6px" class="muted">嵌套字段见下方原始 JSON</div>' : '')
}

async function startSelected() {
  if (!selected) return showError('detailStatus','先选择一个意图')
  const r = await api('/api/workflows/'+selected+'/start', { method:'POST', headers:authHeaders(), body:'{}' })
  $('detail').textContent = JSON.stringify(r.body, null, 2)
  r.status===200 ? showOk('detailStatus','start · '+r.body.data.phase) : showError('detailStatus', r.body?.error?.code||r.status)
  await loadList(); await loadDetail(true)
}
async function cancelSelected() {
  if (!selected) return showError('detailStatus','先选择一个意图')
  const r = await api('/api/workflows/'+selected+'/cancel', { method:'POST', headers:authHeaders(), body:'{}' })
  $('detail').textContent = JSON.stringify(r.body, null, 2)
  r.status===200 ? showOk('detailStatus','cancel · '+r.body.data.phase) : showError('detailStatus', r.body?.error?.code||r.status)
  await loadList(); await loadDetail(true)
}
async function tickSelected() {
  if (!selected) return showError('debugStatus','先选择一个意图')
  const r = await api('/api/debug/workflows/'+selected+'/tick', { method:'POST', headers:authHeaders(), body:'{}' })
  $('detail').textContent = JSON.stringify(r.body, null, 2)
  r.status===200 ? showOk('debugStatus','tick · '+r.body.data.engineStatus+' · 终态='+r.body.data.terminal) : showError('debugStatus', r.body?.error?.code||r.status)
  await loadDetail()
}
async function recoverInstance() {
  if (!selected) return showError('debugStatus','先选择一个意图')
  const r = await api('/api/debug/workflows/'+selected+'/recover', { method:'POST', headers:authHeaders(), body:'{}' })
  $('detail').textContent = JSON.stringify(r.body, null, 2)
  r.status===200 ? showOk('debugStatus','实例恢复完成 · '+r.body.data.engineStatus) : showError('debugStatus', r.body?.error?.code||r.status)
  await loadDetail()
}
async function globalRecovery() {
  const r = await api('/api/debug/recovery/run', { method:'POST', headers:authHeaders(), body:'{}' })
  $('detail').textContent = JSON.stringify(r.body, null, 2)
  r.status===200 ? showOk('debugStatus','全局恢复完成（租约单并发）') : showError('debugStatus', r.body?.error?.code||r.status)
  await loadList()
}
loadList().catch(()=>{})

// 自动刷新：观察 Worker 自动执行（选中意图的详情也一起刷新）
setInterval(() => {
  if (!$('autoRefresh').checked) return
  loadList().catch(()=>{})
  if (selected) loadDetail().catch(()=>{})
}, 1500)
</script>
</body>
</html>`

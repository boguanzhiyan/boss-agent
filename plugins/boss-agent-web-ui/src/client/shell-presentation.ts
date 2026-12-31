import { auroraStyles } from './aurora-styles.js'
/** Boss Agent Boss Agent shell tokens (Plan One): Aurora Intelligence rail and canvas,
 * expressed as Boss Agent-owned CSS custom properties on :root. Native Harness
 * components are never restyled through these; only Boss Agent-owned Slot subtrees
 * reference the `--boss-agent-owner-rail-*` / `--boss-agent-owner-shell-*` variables. */
const STYLE_ID = 'boss-agent-owner-shell-presentation'

const styleText = `
:root {
  --boss-agent-owner-pearl:
    radial-gradient(ellipse 42% 23% at 36% 13%, #fff 5%, #fff9 54%, transparent 100%),
    radial-gradient(ellipse 22% 34% at 87% 19%, #fffc 4%, #fff3 52%, transparent 80%),
    radial-gradient(ellipse 67% 33% at 54% 86%, #93f9df 0%, #b4ffea 40%, transparent 75%),
    linear-gradient(
      146deg,
      #f8ceff 12%,
      #fff3fa 23%,
      #e4baff 36%,
      #939bff 51%,
      #96c5ff 61%,
      #f7fdff 70%,
      #82f7f7 85%
    );
  --boss-agent-owner-rim:
    inset 0 1px 3px #fff, inset 7px 0 11px #fffc, inset -6px -4px 14px #fff9, inset 0 -18px 30px #fff8,
    inset -15px 6px 21px #94abff70, 0 12px 60px #c6baff44;
  --boss-agent-owner-shell-canvas: radial-gradient(ellipse at 85% 0%, #eeeaff99, transparent 48%), radial-gradient(ellipse at 22% 30%, #fff1fc88, transparent 50%), linear-gradient(145deg,#fff,#f6f8ff);
  --boss-agent-owner-shell-surface: #fff;
  --boss-agent-owner-shell-subtle: #f7f8fe;
  --boss-agent-owner-shell-border: #e9eaf5;
  --boss-agent-owner-shell-ink: #101426;
  --boss-agent-owner-shell-ink2: #3d4661;
  --boss-agent-owner-shell-muted: #626c86;
  --boss-agent-owner-shell-accent: #126c63;
  --boss-agent-owner-shell-accent-dark: #0e594f;
  --boss-agent-owner-shell-good: #00754c;
  --boss-agent-owner-shell-warn: #975208;
  --boss-agent-owner-shell-bad: #b92d51;
  --boss-agent-owner-shell-rail: linear-gradient(170deg,#fff 10%,#fbfaff 58%,#f1f6ff);
  --boss-agent-owner-shell-rail2: linear-gradient(110deg,#cef6eb,#e6f8f5);
  --boss-agent-owner-shell-rail-ink: #101426;
  --boss-agent-owner-shell-rail-muted: #626c86;
  --boss-agent-owner-shell-rail-text: #3d4661;
  --boss-agent-owner-shell-hero: linear-gradient(115deg,#fff 10%,#fbf9ff 53%,#f0f3ff);
  /* rail 专用激活绿（mockup --accent）：不受 data-boss-agent-owner-surface='employee'
   * 的 accent 重映射影响——深色 rail 上的导航竖条永远保持 Boss 绿。 */
  --boss-agent-owner-shell-rail-accent: #126c63;
  --boss-agent-owner-shell-radius-control: 12px;
  --boss-agent-owner-shell-radius: 22px;
  --boss-agent-owner-shell-radius-lg: 26px;
  --boss-agent-owner-shell-shadow: 0 9px 36px #5351ae0b, 0 2px 5px #595bae05;
  --boss-agent-owner-shell-font-sans: "Plus Jakarta Sans", "Inter", "Geist", "MiSans", "PingFang SC", "HarmonyOS Sans SC", "Noto Sans SC", -apple-system, BlinkMacSystemFont, sans-serif;
}

/* Boss Agent 自有子树统一现代无衬线字体；数字列使用等宽字形避免加载时跳动。 */
[data-boss-agent-owner-surface] {
  font-family: var(--boss-agent-owner-shell-font-sans);
  -webkit-font-smoothing: antialiased;
  -moz-osx-font-smoothing: grayscale;
}
[data-boss-agent-owner-surface] [data-boss-agent-owner-number],
[data-boss-agent-owner-surface] .boss-agent-owner-number {
  font-variant-numeric: tabular-nums lining-nums;
  font-feature-settings: "tnum" 1, "lnum" 1;
}
:root[data-boss-agent-owner-surface='employee'] {
  --boss-agent-owner-shell-accent: #5b45b5;
  --boss-agent-owner-shell-accent-dark: #46348b;
}

/* 归档入口：hover / 键盘聚焦会话行时浮现（Boss Agent 自己的 rail 行）。 */
.boss-agent-owner-session-row .boss-agent-owner-session-archive { opacity: 0; pointer-events: none; transition: opacity .12s ease; }
.boss-agent-owner-session-row:hover .boss-agent-owner-session-archive,
.boss-agent-owner-session-row:focus-within .boss-agent-owner-session-archive { opacity: 1; pointer-events: auto; }
.boss-agent-owner-session-row .boss-agent-owner-session-archive:hover { color: #126c63; background: #ddfaf0; }
/* 整体顶栏（mockup boss-agent-shell.html header.topbar，grid-column:1/-1 横跨
 * 全宽）：顶栏本体在 shell.overlay 浮层里吸住框顶；左右两列各自让出 68px——
 * 左列（Boss Agent rail，深色）与右列主面板从顶栏下缘开始。让位变量在 :root 定义，
 * Boss Agent 深色 rail 与各面板的 padding 各自消费。 */
:root {
  --boss-agent-owner-topbar-clearance: 68px;
}

/* 2026-11-21 主用户反馈：AI 回答正文与用户消息同黑度。MarkdownText compact
 * variant 自带 color: var(--dsw-alias-label-tertiary)（rgb(129,133,140) 灰），
 * 特异性高于外层行内继承。首版按字面类 .markdown 覆盖不生效——它是 CSS
 * Modules 组件，DOM 类名是哈希过的 _markdown_xxx（.markdown 字面量不存在）；
 * 组件挂有 data-markdown-variant 属性，用属性选择器匹配（Boss Agent-owned
 * .msg.agent 范围内，不触碰原生 Harness 其他界面的 Markdown 渲染）。 */
.msg.agent [data-markdown-variant],
.msg.agent [data-markdown-variant] :is(p, li, td, th, h1, h2, h3, h4, h5, h6) {
  color: var(--boss-agent-owner-shell-ink);
}

/* Owner 会话白框内的原生 composer 拉宽到与白框左右对齐。作用域限定在
 * Boss Agent 自有 section 的 conversation.content 子树，harness 原生宽度轴保持
 * 不变；外层白框有 1px 边框，输入框留 1px 贴合边框内侧。 */
section[aria-label$='对话'] [data-conversation-content] {
  --dsh-chat-content-width: calc(100% - 2px);
  --dsh-composer-card-max-width: calc(100% - 2px);
  --dsh-composer-side-clearance: 1px;
}

/* 新会话的 Boss Agent 卡片已经有完整标题与说明；原生 Hero 的鱼标、标题和预览
 * 徽标会在输入框上方再次露出。只在 Boss Agent 会话内容区隐藏这段原生装饰，
 * 输入框、工作区切换、模型和工具行全部保留。 */
section[aria-label$='对话'] [data-conversation-content][data-content-phase='hero'] [data-composer-seat] [class*='headline'] {
  display: none;
}
section[aria-label$='对话'] [data-conversation-content][data-content-phase='hero'] [data-composer-seat] [data-composer-card] {
  margin-top: 0;
}

/* 空白（hero）会话由原生渲染工作区/预设行；隐藏 Boss Agent 停靠条目避免双份。
   历史会话没有原生行，Boss Agent 条目是唯一一份。!important 压过条目行内的
   display: flex——行内样式优先级高于任何选择器。 */
section[aria-label$='对话'] [data-conversation-content][data-content-phase='hero'] [data-owner-composer-context] {
  display: none !important;
}

/* Owner 侧栏：原生布局负责折叠与列宽；这里只收敛 Boss Agent 自有导航的过渡。 */
nav[aria-label='Boss Agent 主导航'] button { transition: color .18s ease; }
@media (prefers-reduced-motion: reduce) {
  nav[aria-label='Boss Agent 主导航'] div { transition: none !important; }
}
/* Aurora · scoped to the owner slots, including embedded forms. */
[data-aurora-page] {
  min-width: 0;
  overflow-wrap: anywhere;
  padding-inline: clamp(14px, 3vw, 44px) !important;
}
[data-aurora-page] > div { min-width: 0 }
/* The active panel already has a visible title. Keep the panel name
   available to assistive technology without repeating it above the heading. */
[data-boss-agent-owner-topbar] strong {
  position: absolute;
  width: 1px;
  height: 1px;
  overflow: hidden;
  clip-path: inset(50%);
}
[data-aurora-rail] { border-right: 1px solid #e9eaf5 }
[data-aurora-rail] button:hover { background-color: #e9eaf566 !important }
[data-aurora-rail] .boss-agent-owner-session-row:hover { background: #f5f4ff; border-radius: 10px }
:is([data-aurora-page],[data-aurora-rail],[role=dialog][aria-label="设置"],[role=dialog][aria-label="用户管理"]) button {
  font-family: inherit;
  transition: box-shadow .18s, filter .18s, background-color .18s;
}
[data-aurora-page] button:enabled:hover { filter: brightness(.97); box-shadow: 0 4px 14px #5041aa14 }
[data-aurora-page] button:disabled { opacity: .66; cursor: not-allowed !important }
:is([data-aurora-page],[data-aurora-rail],[role=dialog][aria-label="设置"],[role=dialog][aria-label="用户管理"]) :focus-visible {
  outline: 2px solid #7150e7 !important;
  outline-offset: 2px;
}
:is([data-aurora-page],[aria-label="设置"],[aria-label="用户管理"]) :is(input,select,textarea) {
  box-sizing: border-box; max-width: 100%; min-width: 0; font-family: inherit;
}
[data-aurora-page] :is(h1,h2,h3) { text-wrap: balance; line-height: 1.38 }
[data-aurora-page] [role=alert] { overflow-wrap: anywhere; line-height: 1.65 }
[data-aurora-page] :is(pre,code) { max-width: 100%; overflow-x: auto }
[data-aurora-page] [role=dialog], [aria-label="设置"][role=dialog], [aria-label="用户管理"][role=dialog] {
  box-sizing: border-box; overflow-wrap: anywhere;
}
:is([aria-label="设置"],[aria-label="用户管理"])[role=dialog] {
  background: linear-gradient(150deg,#fff 30%,#f7f8fe) !important;
  box-shadow: 0 16px 50px #5041aa22 !important;
}
[data-aurora-page="workbench"] { color: #101426; background: var(--boss-agent-owner-shell-canvas); padding-block: 20px }
[data-aurora-page="workbench"] :is(form,fieldset) {
  min-width: 0; background: white; padding: 16px; border: 1px solid #e9eaf5; border-radius: 16px;
}
[data-aurora-page="workbench"] :is(input:not([type=checkbox]),textarea,select,button) {
  padding: 8px 12px; border: 1px solid #e3d9ff; border-radius: 10px; background: white; color: #101426;
}
[data-aurora-page="workbench"] button[type=submit] { background: #126c63; color: white }
[data-aurora-page="conversation"] [data-composer-card] { box-shadow: 0 10px 36px #7b64e21c; border-radius: 22px }

[data-aurora-page="workbench"] > :is(h2,p), [data-aurora-page="workbench"] h3 { margin: 0 }
[data-aurora-page="workbench"] :is(form,section) { grid-template-columns: minmax(0,1fr) }
[data-aurora-page="workbench"] > section:first-of-type {
  background: linear-gradient(120deg,#fff,#e9fbf5 68%,#eef3ff) !important;
}
[data-aurora-page="workbench"] button { cursor: pointer }
[data-aurora-page="workbench"] :is(input,textarea,select) { font-size: 14px }
[data-aurora-page="OwnerPluginsPanel"] > div > section:first-of-type {
  background: linear-gradient(130deg,#fff 30%,#f5f4ff 70%,#eaf9ff) !important;
}
[data-aurora-page="OwnerPluginsPanel"] [aria-label="插件包来源"] { min-height: 40px }
[data-aurora-page="OwnerProductPanels"] article { transition: box-shadow .2s }
[data-aurora-page="OwnerProductPanels"] article:focus-within { box-shadow: 0 0 0 3px #7560dd24 !important }
@media(max-width: 980px) {
  :root { --boss-agent-owner-user-columns: minmax(0,1fr) }

  [data-aurora-page="overview"] { --boss-agent-owner-metrics: 2; --boss-agent-owner-overview-columns: minmax(0,1fr) }
}

[data-aurora-page] [aria-label="已安装技能"] > div { min-width: 0 }
[data-aurora-page] [aria-label="技能卡片"] > button { min-width: 0 }
[data-aurora-page] [aria-label="按分类筛选技能"] { gap: 8px }
[data-aurora-page="overview"] button[aria-pressed=true] { box-shadow: 0 4px 18px #126c6318 }
[data-aurora-page="conversation"] .msg.user { border-radius: 18px }
[data-aurora-page="conversation"] .msg.agent { line-height: 1.75 }
[data-aurora-page="conversation"] [data-composer-card]:focus-within { box-shadow: 0 0 0 2px #b7f6e3,0 10px 36px #7b64e21c }
[data-aurora-page="OwnerSkillsPanels"] [aria-label="技能卡片"] button:hover {
  box-shadow: 0 10px 32px #5041aa18; border-color: #e3d9ff !important;
}
[data-aurora-page] [role="tab"][aria-selected="true"] { color: #126c63 }
[data-aurora-page] [role=dialog] > section { box-sizing: border-box; max-width: 100% }
[data-aurora-page] [role=dialog] h3 { min-width: 0; overflow-wrap: anywhere }
@media(max-width: 720px) {
  [data-boss-agent-owner-topbar] { gap: 14px !important; padding-inline: 14px !important }
  [data-boss-agent-owner-topbar] > div:first-child { min-width: 0 !important }
  [data-boss-agent-owner-topbar] > div:nth-child(2) { margin-left: auto }
  [data-aurora-doc] { grid-template-columns: 34px minmax(0,1fr) !important; padding-inline: 0 !important }
  [data-aurora-doc] > :last-child { flex-wrap: wrap; grid-column: 1 / -1; justify-content: flex-start !important }
  [data-aurora-page] [role=dialog] > div:first-child { min-width: 0; max-width: 100% }
  [data-aurora-page] [role=dialog] :is(h2,h3) + div { flex-wrap: wrap }
  [data-aurora-page][aria-label="企业知识"] header > div { max-width: 100%; min-width: 0 }
  [data-aurora-page][aria-label="企业知识"] header:has([aria-label="企业知识全文检索"]) > div { flex-basis: 100% !important }
  [data-aurora-page="OwnerSkillsPanels"] [aria-label="已安装技能"] > div { min-width: 0 }
  [data-aurora-page] [aria-label="技能卡片"] { grid-template-columns: minmax(0,1fr) !important }

  :root { --boss-agent-owner-user-columns: minmax(0,1fr); --boss-agent-owner-model-columns: repeat(2,minmax(0,1fr)) }
  [data-aurora-page="conversation"] .chat-card > div:first-child { flex-wrap: wrap; gap: 6px !important }
  [data-aurora-page] [role=dialog] { max-width: 100vw }
}
@media (hover:none) {
  [data-aurora-rail] .boss-agent-owner-session-archive { opacity: 1; pointer-events: auto }
}
@media (prefers-reduced-motion:reduce) {
  :is([data-aurora-page],[data-aurora-rail],[aria-label="设置"],[aria-label="用户管理"]) button { transition: none }
}

`

/** Install the shell presentation layer once. Presentation only: it defines
 * Boss Agent-owned variables and never hides or rewrites native Harness UI. */
export function applyOwnerShellPresentation(): void {
  if (document.getElementById(STYLE_ID)) return
  const style = document.createElement('style')
  style.id = STYLE_ID
  style.textContent = styleText + auroraStyles
  document.head.append(style)
}

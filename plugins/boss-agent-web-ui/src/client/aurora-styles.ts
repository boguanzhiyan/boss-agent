// Visual primitives from the approved 4186 surfaces. No demo state or data.
export const auroraStyles = `
:is([data-aurora-page],.ai-settings,[data-aurora-rail],[data-boss-agent-owner-topbar]) {
  --white: #fff;
  --soft: #f7f8fe;
  --warm: #fffdfb;
  --wash: #f5f4ff;
  --lavender: #e3d9ff;
  --blue: #c3d8ff;
  --mint: #b7f6e3;
  --pink: #ffe3f8;
  --cyan: #c7f6ff;
  --brand: #126c63;
  --green: #00b861;
  --leaf: #00cf76;
  --action: #008455;
  --ink: #101426;
  --secondary: #3d4661;
  --muted: #626c86;
  --disabled: #929bb0;
  --success: #00754c;
  --warn: #975208;
  --error: #b92d51;
  --info: #365dc1;
  --violet: #7150e7;
  --positive: #ddfaf0;
  --attention: #fff3dc;
  --danger: #fff0f4;
  --notice: #eef3ff;
  --edge: #e9eaf5;
  --glass: #ffffffce;
  --scrim: #20284538;
  --shadow: 0 9px 36px #5351ae0b, 0 2px 5px #595bae05;
  --float: 0 16px 50px #5041aa22;
  --focus: 0 0 0 3px #7560dd40;
  --ambient:
    radial-gradient(ellipse at 85% 0%, #eeeaff99, transparent 48%),
    radial-gradient(ellipse at 22% 30%, #fff1fc88, transparent 51%),
    linear-gradient(145deg, var(--white), var(--soft));
  --aurora: linear-gradient(
    122deg,
    var(--pink),
    var(--lavender) 30%,
    var(--blue) 55%,
    var(--cyan) 74%,
    var(--mint)
  );
  --cta: linear-gradient(130deg, #007e4a, #008654 58%, #007c52);
  --selected: linear-gradient(114deg, #cff7ed, #e7f8f5);
  --amethyst: linear-gradient(140deg, #d79bff, #8855fb 55%, #b1b8ff);
  --azure: linear-gradient(140deg, #93eaff, #4487f9 54%, #c7ddff);
  --jade: linear-gradient(135deg, #a5efd6, #00c48d 50%, #80ebe1);
  --rose: linear-gradient(130deg, #ffd1f7, #e45ab6 53%, #ffc5de);
  --pearl:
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
  --rim:
    inset 0 1px 3px #fff, inset 7px 0 11px #fffc, inset -6px -4px 14px #fff9, inset 0 -18px 30px #fff8,
    inset -15px 6px 21px #94abff70, 0 12px 60px #c6baff44;
  --font: Inter, -apple-system, BlinkMacSystemFont, 'Segoe UI', 'PingFang SC', 'Microsoft YaHei', sans-serif;
  --display: 700 clamp(32px, 3vw, 46px)/1.31 var(--font);
  --h1: 700 32px/1.35 var(--font);
  --h2: 650 19px/1.45 var(--font);
  --h3: 600 16px/1.5 var(--font);
  --large: 400 16px/1.75 var(--font);
  --body: 400 14px/1.6 var(--font);
  --small: 400 13px/1.6 var(--font);
  --caption: 400 12px/1.5 var(--font);
  --label: 550 14px/1.5 var(--font);
  --s1: 4px;
  --s2: 8px;
  --s3: 12px;
  --s4: 16px;
  --s5: 20px;
  --s6: 24px;
  --s8: 32px;
  --s10: 40px;
  --s12: 48px;
  --rail: 240px;
  --max: 1280px;
  --pad: clamp(24px, 3.1vw, 56px);
  --gap: 20px;
  --radius: 22px;
  --speed: 165ms ease;
  --head: 72px;
}
@media (max-width: 1100px) {
  :is([data-aurora-page],.ai-settings,[data-aurora-rail],[data-boss-agent-owner-topbar]) {
    --pad: 24px;
    --head: 64px;
    --gap: 16px;
    --display: 700 33px/1.35 var(--font);
  }
}
@media (max-width: 660px) {
  :is([data-aurora-page],.ai-settings,[data-aurora-rail],[data-boss-agent-owner-topbar]) {
    --pad: 16px;
    --gap: 14px;
    --head: 58px;
    --display: 700 clamp(21px, 6.1vw, 29px)/1.45 var(--font);
    --h1: 700 25px/1.35 var(--font);
    --h2: 650 17px/1.5 var(--font);
    --radius: 18px;
  }
}
:is([data-aurora-page],.ai-settings,[data-aurora-rail],[data-boss-agent-owner-topbar]) {
  --fx-cta-hover: #00945a40;
  --fx-cta-shadow: #00b57422;
  --fx-tile-shadow: #7071c322;
  --fx-editor-shadow: #7b64e21c;
  --fx-editor-edge: #a39afa22;
  --fx-glow-cyan: #ddf9ff99;
  --fx-message-end: #e8ecff;
  --fx-rail-end: #f1f6ff;
  --fx-ice: #f2ffffdb;
  --fx-glow-lilac: #f3e6ffb8;
  --fx-canvas-end: #f6f8ff;
  --fx-cloud: #f8faff;
  --fx-glow-blush: #faf4ff66;
  --fx-canvas: #faf9ff;
  --fx-rail: #fbfaffdd;
  --fx-blush: #ffc4f288;
  --fx-light40: #fff6;
  --fx-light53: #fff8;
  --fx-light60: #fff9;
  --fx-light67: #fffa;
  --fx-light73: #fffb;
}

:is([data-aurora-page],.ai-settings) {
.hero {
  position: relative;
  isolation: isolate;
  padding: 20px 3% 25px;
}
.hero p {
  font: var(--large);
  color: var(--secondary);
  font-weight: 500;
  margin: 0 0 9px;
}
.hero h1 {
  display: block;
  font: var(--display);
  letter-spacing: -0.025em;
}
.hero em {
  color: var(--green);
  font-style: normal;
  letter-spacing: -0.04em;
}
.art {
  position: absolute;
  z-index: -1;
  inset: -72px calc(-1 * var(--pad)) 0 0;
  overflow: hidden;
  pointer-events: none;
  background:
    radial-gradient(ellipse 49% 63% at 68% 60%, var(--fx-glow-lilac), transparent),
    radial-gradient(ellipse at 81% 74%, var(--fx-glow-cyan), transparent 41%);
  mask-image: linear-gradient(black 82%, transparent);
}
.orb {
  position: relative;
  aspect-ratio: 1;
  border-radius: 50%;
  background: var(--pearl);
  box-shadow: var(--rim);
  border: 1px solid var(--fx-light60);
  animation: boss-agent-orb 10s ease-in-out infinite;
  pointer-events: none;
}
.orb:after,
.orb:before,
.orb i {
  position: absolute;
  content: '';
  inset: 1% 3% 5%;
  border-radius: 50%;
  box-shadow:
    inset 1px 3px 8px var(--fx-light73),
    inset 0 -1px 4px var(--fx-light53);
  transform: rotate(24deg);
}
.orb:before {
  inset: 3% 15% 43% 13%;
  background: radial-gradient(ellipse at 28% 30%, var(--fx-light67), transparent 56%);
  transform: rotate(-24deg);
  filter: blur(5px);
}
.orb i {
  inset: 6% 3% 11% 4%;
  transform: rotate(-41deg);
  filter: blur(3px);
  box-shadow:
    inset 7px 11px 13px var(--fx-blush),
    inset -7px -11px 15px var(--fx-ice);
}
.art .orb {
  position: absolute;
  box-sizing:border-box; width:min(30%, 335px);
  right: 10%;
  top: 16%;
}
.waves {
  position: absolute;
  right: 0;
  bottom: -3%;
  width: 75%;
  height: 57%;
  pointer-events: none;
  mask-image: linear-gradient(90deg, transparent, black 54%);
  filter: blur(4px);
}
@keyframes boss-agent-orb {
  50% {
    transform: translateY(-5px) rotate(3deg);
  }
}
.benefits,
.benefits span {
  display: flex;
  align-items: center;
  gap: 8px;
}
.benefits {
  gap: 26px;
  margin: 18px 0 27px;
  font: var(--label);
  color: var(--secondary);
}
.benefits svg {
  fill: var(--lavender);
  color: var(--violet);
}
.command,
.ai-editor {
  border: 1px solid var(--white);
  background: var(--glass);
  box-shadow:
    0 9px 34px var(--fx-editor-shadow),
    0 0 0 1px var(--fx-editor-edge);
  backdrop-filter: blur(19px);
}
.command {
  width: 88%;
  padding: 11px 13px 11px 24px;
  gap: 16px;
  border-radius: 99px;
  color: var(--violet);
}
.command input {
  flex: 1;
  font: var(--large);
  color: var(--ink);
}
.commands {
  gap: 20px;
  margin-top: 15px;
  flex-wrap: wrap;
}
.commands button {
  font: var(--small);
  color: var(--secondary);
  padding: 4px 0;
  gap: 4px;
}
.commands svg {
  color: var(--muted);
}
.logo,
.tile {
  display: inline-grid;
  place-items: center;
  border-radius: 10px;
  width: 34px;
  height: 34px;
  color: var(--white);
  flex: none;
  background: linear-gradient(136deg, var(--green), var(--leaf), var(--action));
  box-shadow: inset 1px 2px 6px var(--fx-light40);
}
.logo svg {
  width: 75%;
  height: 75%;
}
.tile {
  width: 43px;
  height: 43px;
  border-radius: 13px;
  box-shadow:
    inset 0 1px 8px var(--fx-light73),
    0 5px 12px var(--fx-tile-shadow);
}
.azure {
  background: var(--azure);
}
.jade {
  background: var(--jade);
}
.amethyst {
  background: var(--amethyst);
}
.rose {
  background: var(--rose);
}
.p-network,
.p-boxes {
  position: absolute;
  inset: 0 4% 0 auto;
  width: 32%;
  pointer-events: none;
}
.p-network > *,
.p-boxes > * {
  position: absolute;
  top: calc(50% - 21px);
  left: 12%;
}
.p-network .logo {
  width: 56px;
  height: 56px;
  top: calc(50% - 28px);
  border-radius: 15px;
  box-shadow:
    0 0 0 10px #ffffff97,
    0 0 0 22px #ffffff60,
    var(--float);
}
.p-network span:empty {
  height: 1px;
  background: linear-gradient(to right, var(--leaf), var(--violet));
  width: 55%;
  left: 22%;
  top: 50%;
  transform-origin: left;
}
.p-network span:empty:first-child {
  transform: rotate(-21deg);
}
.p-network span:empty:nth-child(3) {
  transform: rotate(21deg);
}
.p-network .tile {
  left: 75%;
}
.p-network .azure {
  top: 8%;
}
.p-network .jade {
  top: auto;
  bottom: 8%;
}

}

/* The host still owns the resize handles, right column and slot lifecycle. */
[data-boss-agent-owner-topbar] {
  height: 72px !important; border: 0 !important; background: transparent !important;
  backdrop-filter: none !important; padding-inline: 28px 3.1vw !important;
}
[data-boss-agent-owner-topbar] > div:nth-child(2) { font-size: 0; color: #626c86 }
[data-boss-agent-owner-topbar] > div:nth-child(2) span { position:absolute;clip-path:inset(50%);width:1px;overflow:hidden }
[data-boss-agent-owner-topbar] > div:first-child { gap: 9px !important }
[data-boss-agent-owner-topbar] > div:first-child > div:last-child > div:first-child { font-size: 19px !important; letter-spacing: -.04em }
.ai-account-link { position:fixed;right:3.1vw;top:19px;z-index:25;display:grid;box-sizing:border-box;place-items:center;width:34px;height:34px;border-radius:50%;border:2px solid white;background:linear-gradient(130deg,#ffe3f8,#c3d8ff,#b7f6e3);color:#3d4661;cursor:pointer;pointer-events:auto }
[data-aurora-rail] { padding-inline:18px !important; padding-top:88px !important }
[data-aurora-rail] nav button { font-size:14px !important }
[data-aurora-rail] .boss-agent-owner-session-row { min-height:35px;align-items:center }
[data-aurora-rail] .boss-agent-owner-session-row button { font-size:13px !important }
[data-aurora-rail] [aria-label^="账户："] { min-height:56px;box-shadow:var(--shadow) }
[data-aurora-page]:where(:not([aria-label="最近结果"],[data-aurora-page="workbench"])),.ai-settings {
  font:var(--body); color:var(--ink);
  background:radial-gradient(ellipse at 70% 8%,var(--fx-glow-blush),transparent 42%),linear-gradient(154deg,#fff 5%,var(--fx-canvas) 59%,var(--fx-canvas-end)) !important;
  padding:calc(var(--head) + 27px) var(--pad) 40px !important;
  scrollbar-width:thin;
}
[data-aurora-page] > div:first-child { max-width:calc(var(--max) - 2 * var(--pad)) !important }
:is([data-aurora-page],.ai-settings) {
  & h1 { font:var(--h1);margin:0;letter-spacing:-.025em }
  & .ai-line, & .ai-link, & .ai-filters, & .command, & .commands, & .commands button, & .ai-connection {
    display:flex;align-items:center;gap:12px;
  }
  & .ai-link, & .commands button, & .ai-tools .ai-line button {
    border:0; background:transparent; color:var(--secondary); cursor:pointer; font:var(--small)
  }
  & .ai-link { padding:6px 0;gap:6px;font-weight:550 }
  & .ai-link:hover, & .commands button:hover { color:var(--action) }
  & .ai-filters { flex-wrap:wrap; margin:22px 0 18px }
  & .ai-tools { justify-content:space-between }
  & .ai-tools .ai-line { gap:4px }
  & .ai-tools .ai-line button { padding:11px 15px; font:var(--label);border-radius:12px }
  & .ai-tools button[aria-pressed=true] { color:var(--brand);background:var(--selected) }
  & .ai-filters select, & .ai-search {
    display:flex; align-items:center;gap:10px;
    padding:0 14px;height:48px;background:var(--glass);border:1px solid #dfe3f5;border-radius:14px;color:var(--secondary);font:var(--body)
  }
  & .ai-search { width:min(462px,100%);box-sizing:border-box }
  & .ai-search input { background:transparent !important; border:none !important; flex:1; padding:0 !important; font:var(--body) !important }
  & .ai-search:focus-within { box-shadow:var(--focus) }
  & .ai-search input:focus-visible { outline:none !important }
  & .ai-grid { display:grid; grid-template-columns:repeat(3,minmax(0,1fr)) !important; gap:var(--gap) !important }
  & .ai-grid > :is(div,article,button),& .ai-banner,& .ai-connections,& .ai-leader,& .ai-hub > *,& .ai-metrics,& .ai-work > section {
    background:var(--glass) !important; border:1px solid white !important; border-radius:var(--radius); box-shadow:var(--shadow);min-width:0;
  }
  & .ai-grid > :is(div,article,button) { padding:var(--s6) !important;box-shadow:var(--shadow) !important }
  & .ai-grid > article > div:last-child button { flex:initial !important;border-radius:99px; min-height:36px }
  & .ai-grid > article > div:last-child { justify-content:flex-end }
  & .ai-grid > article > div:last-child button:first-child { background:#ddfaf0;color:#00754c;border:none }
  & .ai-leader,& .ai-banner { position:relative;overflow:hidden;isolation:isolate;padding:32px;background:linear-gradient(118deg,white 12%,#f5f4ff 66%,#eef3ff) !important }
  & .ai-banner > p { margin:8px 0 18px;color:var(--secondary);line-height:1.8;max-width:65% }
  & .ai-banner .waves { z-index:-1 }
  & .ai-banner .orb { position:absolute;right:11%;width:222px;top:-18px;z-index:-2 }
  & .ai-leader {padding:22px 28px;background:linear-gradient(130deg,#fff,#fff8fc50,#eff2ff99) !important}
  & .ai-leader .orb {position:absolute;z-index:-1;right:9%;top:10px}
  & .ai-leader summary {cursor:pointer;padding:5px 0}
  & .ai-leader h2 {font:var(--h2);margin:0}
  & .ai-leader p {color:var(--secondary);margin:6px 0;max-width:70%}
  & .ai-leader details { margin-top:0;font:var(--small);color:var(--secondary) }
  & summary { cursor:pointer }
  & .ai-pill {padding:4px 10px;background:var(--positive);color:var(--success);border-radius:99px;font:var(--caption)}
  & .ai-connections { padding:4px 24px }
  & .ai-connections article {border:0;border-bottom:1px solid var(--edge);padding:17px 0}
  & .ai-connections article:last-child {border-bottom:none}
  & .ai-connection { gap:20px;flex-wrap:wrap }
  & .ai-source {flex:1;min-width:130px}
  & .ai-source h2 {font:var(--h3);margin:0}
  & .ai-source small {color:var(--muted);font:var(--caption)}
  & .ai-connections details { margin-left:63px;font:var(--small);color:var(--secondary) }
  & .ai-connections summary {color:var(--muted);font:var(--caption);width:fit-content}
  & .ai-connections details[open] {display:grid;gap:12px}
  & .ai-connections details[open] > * {margin-top:12px}
  & .ai-connections details button[aria-label^="删除连接"] {max-width:150px}
  & .ai-library { box-sizing:border-box;min-height:230px; background:linear-gradient(125deg,#fff,#f5f4ff 55%,#ddfaf0) !important }
  & .ai-library > div:has(input) { margin:18px 0 !important }
  & .ai-library > div:has(input) > div { min-height:54px !important;border-radius:99px !important;padding-inline:18px !important }
  & .ai-library > button {background:none !important;color:var(--secondary) !important;padding:0 !important;box-shadow:none !important}
  & .ai-folders > div > div:first-child > div:first-child {flex-direction:column;align-items:flex-start !important;gap:18px !important}
  & .ai-folders .tile {width:64px;height:44px;border-radius:10px;position:relative;margin-top:6px}
  & .ai-folders .tile:before {content:'';position:absolute;top:-6px;left:0;width:32px;height:7px;border-radius:8px 12px 0 0;background:inherit}
  & .ai-folders dl {background:none !important;border:0 !important;border-top:1px solid var(--edge) !important;border-radius:0 !important;padding:12px 0 0 !important}
  & .ai-folders h2 {font:var(--h3) !important}
  & .ai-count {background:none !important;border:none !important;padding:0 !important}
  & .ai-skills > button {min-height:230px !important;transition:transform var(--speed),box-shadow var(--speed)}
  & .ai-skills > button:hover {transform:translateY(-3px)}
  & .ai-skills strong {font:var(--h3) !important;margin-top:10px}
  & .ai-skills p {font:var(--small) !important}
  & .ai-skills > button > div:last-child {border-top:1px solid var(--edge);padding-top:12px;font:var(--caption) !important}
  & [aria-label="按分类筛选技能"] button {border:0 !important;border-radius:12px !important;background:none !important;font:var(--label) !important}
  & [aria-label="按分类筛选技能"] button[aria-pressed=true] {background:var(--selected) !important;color:var(--brand) !important}
}
[data-aurora-page] > div > header:has(h1) {align-items:center !important;flex-wrap:wrap;gap:16px !important;margin-bottom:26px !important}
[data-aurora-page] > div > header:has(h1) > div:first-child > p:first-child {position:absolute;clip-path:inset(50%);width:1px;height:1px;overflow:hidden}
[data-aurora-page] > div > header:has(h1) p:last-child {font:var(--body) !important;color:var(--muted) !important}
[data-aurora-page] > div > header:has(h1) button,.ai-leader button,.ai-banner button {
  border-radius:99px !important; padding:0 18px !important; font-size:14px !important
}
[data-aurora-page] > div > header:has(h1) button:only-child:not([aria-label]),.ai-banner:not(.ai-library) > div:last-child button {
  background:var(--cta) !important;color:white !important;box-shadow:0 5px 16px #00b57422
}

[data-aurora-page="overview"],[data-aurora-page="conversation"] {padding-top:var(--head) !important}
[data-aurora-page="overview"] {
  & .hero h1 {font:var(--display);margin:0}
  & .hero em {color:var(--action)}
  & .command {gap:16px}
  & .command input {min-width:0; border:none; background:transparent;outline:none; font:var(--large)}
  & .command:focus-within {box-shadow:var(--focus)}
  & .command input:focus-visible {outline:none !important}
  & .send {border-radius:50%;height:44px;width:44px;flex:none;display:grid;place-items:center;color:white;background:var(--cta);border:none;cursor:pointer}
  & .commands {gap:20px}
  & .commands button {gap:4px;padding:4px 0}
  & h2 {font:var(--h2) !important;display:flex;gap:10px;align-items:center}
  & h2 svg {color:var(--violet)}
  & .ai-metrics {padding:6px;gap:0 !important;margin:12px 0 20px !important}
  & .ai-metrics > button {position:relative;padding:14px 22px !important;min-height:112px !important;background:none !important;border:0 !important;box-shadow:none !important;min-width:0;gap:5px}
  & .ai-metrics > button:hover,& .ai-metrics > [aria-pressed=true] {background:#f5f4ff !important}
  & .ai-metrics > button + button:before {content:'';position:absolute;left:0;top:18px;bottom:18px;border-left:1px solid var(--edge)}
  & .ai-metrics > button > span:first-child {justify-content:flex-start !important;gap:8px;font:var(--label) !important;color:var(--ink) !important}
  & .ai-metrics > button > span:first-child span {margin-left:auto;width:auto !important;height:auto !important;background:none !important;color:var(--muted) !important}
  & .ai-metrics svg {color:var(--success)}
  & .ai-metrics button:nth-child(2) svg {color:var(--violet)}
  & .ai-metrics button:nth-child(3) svg {color:var(--info)}
  & .ai-metrics button > span:nth-child(2) {font:700 32px/1.2 var(--font) !important}
  & .ai-work {gap:var(--gap) !important;grid-template-columns:minmax(0,1.2fr) minmax(0,1fr) !important;align-items:start}
  & .ai-work > section {padding:24px;position:relative;isolation:isolate;overflow:hidden}
  & .ai-work .waves {z-index:-1;opacity:.55}
  & .ai-work .ai-metrics {box-shadow:none !important;padding:0;background:none !important}
  & .ai-work .ai-metrics button {padding:10px 2px !important;align-items:center;min-height:80px !important;justify-content:center}
  & .ai-work .ai-metrics button:before {display:none}
  & .ai-work .ai-metrics button > span:first-child {font:var(--small) !important;gap:4px}
  & .ai-work .ai-metrics button > span:nth-child(2) {font-size:25px !important}
  & .ai-work .ai-metrics button > span:last-child {font:var(--caption);text-align:center}
  & .ai-recent {border-top:1px solid var(--edge)}
  & .ai-recent details {padding-inline:0 !important}
  & .ai-work [aria-label="待我决策"] > div {padding:10px 0 !important}
}
[data-aurora-page="conversation"] {
  & > div {position:relative}
  & .chat-card {height:calc(100dvh - var(--head) - 22px) !important;background:transparent !important;box-shadow:none !important;border:0 !important;border-radius:0 !important;position:relative}
  & .ai-chat-head {padding:14px 0 !important;display:flex;gap:12px;align-items:center;background:transparent !important;border-bottom:1px solid var(--edge)}
  & .ai-chat-head > h1 {flex:1}
  & .ai-welcome {position:absolute;inset:18% 0 auto;pointer-events:none;display:grid;justify-items:center;gap:20px}
  & .ai-welcome h2 {font:var(--h2)}
  & [data-conversation-content] {background:transparent}
  & [data-composer-card] {border-radius:26px !important;background:white !important;box-shadow:0 8px 40px #7b64e21c !important}
}
.ai-settings {
  position:fixed;inset:0 0 0 var(--ai-left,240px);z-index:9;
  overflow:auto;box-sizing:border-box;pointer-events:auto;
  padding-top:var(--head) !important;
}
.ai-hub small svg {margin-right:6px;vertical-align:middle}
.ai-pane .ai-save {justify-self:start;width:fit-content !important;padding:0 20px !important;height:40px;border-radius:99px !important;background:var(--cta) !important}
.ai-library-tools > button {border-radius:99px !important;background:var(--cta) !important;color:white !important}
.ai-library-tools > div {min-width:0 !important}
.ai-settings-inner {max-width:1112px;margin:auto}
.ai-settings h1 {margin:10px 0 26px}
.ai-hub {display:grid;grid-template-columns:226px minmax(0,1fr);gap:26px;align-items:start}
.ai-hub > nav {display:grid;gap:6px;padding:16px;min-height:543px;align-content:start}
.ai-hub > nav small {font:var(--caption);color:var(--muted);padding:16px 10px 2px}
.ai-hub > nav button {display:flex;align-items:center;gap:10px;background:none;border:none;border-radius:12px;padding:12px;cursor:pointer;color:var(--ink);font:var(--label)}
.ai-hub > nav button[aria-pressed=true],.ai-hub > nav button:hover {background:var(--selected);color:var(--brand)}
.ai-hub > nav button.ai-logout {color:var(--error)}
.ai-pane {padding:12px;overflow-wrap:anywhere}
.ai-pane > div {min-width:0;grid-template-columns:minmax(0,1fr)}
.ai-identity {display:flex;gap:14px;align-items:center;background:linear-gradient(110deg,#ddfaf0,#f5f4ff);padding:22px;border-radius:18px}
.ai-identity h2 {margin:0;font:var(--h2)}
.ai-identity > span {display:grid;place-items:center;width:44px;height:44px;background:linear-gradient(130deg,#ffe3f8,#c3d8ff,#b7f6e3);border-radius:50%}
.ai-pane input:not([type=checkbox]),.ai-pane select {background:var(--soft) !important;min-height:42px;border-radius:12px !important;max-width:100%;min-width:0}
.ai-users > section {width:100% !important;box-shadow:none !important;max-height:none !important;overflow:visible !important}
.ai-users > section > header {position:static !important}
.ai-users {--boss-agent-owner-user-columns:minmax(0,1fr)}
:root:has(.ai-settings) [data-aurora-page]:not([data-aurora-page="workbench"]) {visibility:hidden}
[data-sidebar-collapsed] .ai-settings {--ai-left:56px}
@media(min-width:1101px) {
  [data-aurora-rail]:has(.ai-mini-nav) {padding-inline:8px !important}
}
@media(max-width:1100px) {
  [data-rightbar-collapsed]:has([data-aurora-rail]):has([data-aurora-page]) {grid-template-columns:0 minmax(0,1fr) 0 !important}
  [data-aurora-rail] {position:fixed;inset:0 auto 0 0;z-index:13;max-width:88vw;box-shadow:var(--float)}
  [data-aurora-rail]:has(.ai-mini-nav) {width:0 !important;padding:0 !important;border:none;overflow:visible !important}
  .ai-mini-nav,[data-aurora-rail]:has(.ai-mini-nav) > div:last-child > div > button:not(.ai-account-link) {display:none !important}
  .ai-account-link {top:12px}
  .ai-menu-trigger {position:fixed;top:12px;left:12px;width:36px !important;height:36px !important;z-index:21;background:#fff !important}
  [data-boss-agent-owner-topbar] {height:58px !important;pointer-events:none !important;padding-left:56px !important}
  [data-boss-agent-owner-topbar] > div:first-child {min-width:0 !important}
  [data-boss-agent-owner-topbar] > div:first-child > div:last-child {display:none}
  [data-boss-agent-owner-topbar] > div:first-child > div:first-child {width:26px !important;height:26px !important}
  [data-aurora-rail] .ai-settings {inset:58px 0 0; padding-top:4px !important;z-index:24}
  [data-aurora-rail]:has(.ai-settings) {overflow:visible !important}
  .ai-hub {grid-template-columns:minmax(0,1fr);gap:16px}
  .ai-hub > nav {display:flex;flex-wrap:wrap;gap:6px;min-height:auto}
  .ai-hub > nav small {display:none}
  .ai-hub > nav button {font-size:13px;padding:9px}
  [data-aurora-page] .ai-grid {grid-template-columns:repeat(2,minmax(0,1fr)) !important}
  [data-aurora-page="overview"] .ai-work {grid-template-columns:1fr !important}
  [data-aurora-page="overview"] .ai-metrics > button {padding:14px 12px !important}
  [data-aurora-page] .ai-banner .orb {width:180px;right:4%}
}
@media(max-width:660px) {
  [data-aurora-page] .ai-grid {grid-template-columns:minmax(0,1fr) !important}
  [data-aurora-page] .ai-filters {gap:8px}
  [data-aurora-page] .ai-search {flex:1;min-width:140px}
  [data-aurora-page] .ai-tools .ai-search {flex-basis:100%}
  [data-aurora-page] .ai-filters select {padding:0 7px}
  [data-aurora-page] .ai-banner,[data-aurora-page] .ai-leader {padding:20px}
  [data-aurora-page] .ai-library {min-height:180px}
  [data-aurora-page] .ai-banner .orb,[data-aurora-page] .ai-leader .orb {width:110px !important;top:0;right:3%;opacity:.6}
  [data-aurora-page] .ai-leader p {max-width:100%}
  [data-aurora-page] .ai-line {gap:6px;flex-wrap:wrap}
  [data-aurora-page] .ai-connection {gap:12px}
  [data-aurora-page] .ai-source {flex-basis:60%}
  [data-aurora-page] .ai-connections {padding:0 16px}
  [data-aurora-page] .ai-connections details {margin:8px 0 0}
  [data-aurora-page] .p-network {transform:scale(.68);transform-origin:right center}
  [data-aurora-page] .ai-banner > p {max-width:72%}
  [data-aurora-page="overview"] .ai-metrics {grid-template-columns:repeat(2,minmax(0,1fr)) !important}
  [data-aurora-page="overview"] .hero {padding:27px 1% 18px}
  [data-aurora-page="overview"] .hero p {font-size:14px;margin-bottom:6px}
  [data-aurora-page="overview"] .benefits {font-size:11px;gap:0;justify-content:space-between;margin:13px 0 19px}
  [data-aurora-page="overview"] .benefits span {gap:3px}
  [data-aurora-page="overview"] .hero h1 {letter-spacing:-.045em}
  [data-aurora-page="overview"] .art {inset:-58px -8px 0 0}
  [data-aurora-page="overview"] .art .orb {width:35%;right:1%;top:14%;mask-image:linear-gradient(black 45%,transparent 94%)}
  [data-aurora-page="overview"] .command {width:100%;gap:8px;padding:8px 9px 8px 14px}
  [data-aurora-page="overview"] .send {width:36px;height:36px}
  [data-aurora-page="overview"] .commands {gap:10px}
  [data-aurora-page="overview"] .commands button {font-size:11px}
  [data-aurora-page="overview"] .ai-work > section {padding:16px}
  [data-aurora-page="conversation"] .ai-chat-head > span {font-size:11px}
  .ai-pane {padding:2px}
}
@media(prefers-reduced-motion:reduce) {
  [data-aurora-page] .orb {animation:none}
  [data-aurora-page] .ai-skills > button:hover {transform:none}
}

[data-aurora-rail] .ai-directory {padding:var(--head) var(--pad) 32px !important;overflow:auto;text-align:left}
.ai-directory-title input {width:min(420px,65%);padding:12px 16px;border-radius:14px;border:1px solid var(--edge);background:white;color:var(--ink);font:var(--body)}
.ai-directory-title {margin-bottom:20px}
.ai-directory .session-group,.ai-archive-list {border:1px solid white;background:var(--glass);border-radius:22px;box-shadow:var(--shadow);padding:22px;margin-top:16px}
.ai-directory .session-group:not(:has(.boss-agent-owner-session-row)) {display:none}
.ai-directory:not(:has(.boss-agent-owner-session-row,.boss-agent-owner-session-restore)):after {content:'没有匹配的会话';display:block;padding:24px;color:var(--muted)}
.ai-directory .boss-agent-owner-session-row,.ai-archive-list > div {padding:14px 0 !important;border-bottom:1px solid var(--edge);min-height:58px}
.ai-directory .boss-agent-owner-session-archive {opacity:1;pointer-events:auto}
.ai-directory .session-group button,.ai-archive-list button {font-size:14px !important}
.ai-directory .session-group span,.ai-archive-list span {white-space:normal !important;overflow-wrap:anywhere;color:var(--ink);font:var(--label)}
[data-aurora-page] .msg.user {background:linear-gradient(120deg,#f5f4ff,#e8ebff) !important; color:var(--ink) !important;border-radius:20px 20px 5px 20px !important;padding:16px 20px !important;font:var(--body) !important}
[data-aurora-page] .msg.agent {background:transparent !important;max-width:100% !important;border:none !important;box-shadow:none !important;padding:12px 0 !important}
[data-aurora-page] .msg.agent [data-markdown-variant] {font-size:15px !important;line-height:1.8 !important}
.ai-agent-label {margin-bottom:12px}
@media(min-width:1101px) {
  [data-rightbar-collapsed]:not([data-sidebar-collapsed]):has([data-aurora-rail][style*="width: 280px"]):has([data-aurora-page]) {grid-template-columns:240px minmax(0,1fr) 0 !important}
  [data-rightbar-collapsed]:not([data-sidebar-collapsed]):has([data-aurora-page]) [data-aurora-rail][style*="width: 280px"] {width:240px !important}
}
@media(max-width:650px) {
  [data-aurora-page] .ai-metrics > button {padding-inline:10px !important}
  [data-aurora-page] .ai-library-tools {flex-wrap:wrap !important}
  [data-aurora-page] .ai-library-tools input {min-width:0 !important}
  .ai-directory .session-group,.ai-archive-list {padding:12px}
}

[data-aurora-page] .command {box-sizing:border-box}
[data-aurora-page] .ai-folders > div > div:first-child > div:first-child > div {width:100%;max-width:100%;box-sizing:border-box}
[data-aurora-page] .ai-folders h2 + p {white-space:normal !important;overflow-wrap:anywhere}
[data-aurora-page] .ai-decisions {grid-template-columns:minmax(0,1fr) !important}
[data-aurora-page] .ai-decisions > *,[data-aurora-page] .ai-decided {
  padding:var(--s6) !important;background:var(--glass) !important;border:1px solid white !important;
  border-radius:var(--radius) !important;box-shadow:var(--shadow);opacity:1 !important;margin-bottom:14px;
}
[data-aurora-page="workbench"] > :is(form,section) {padding:20px !important;background:var(--glass);border:1px solid var(--edge);box-shadow:var(--shadow);border-radius:var(--radius)}
[data-aurora-page="workbench"] > h2 {font:var(--h2)}
[data-aurora-page="workbench"] > form > button[type=submit] {border-radius:99px;justify-self:start;padding:10px 20px;background:var(--cta)}
[data-aurora-page="OwnerSkillsPanels"] .ai-filters {margin:18px 0 9px}
[data-aurora-page="OwnerSkillsPanels"] .ai-count {margin:0 0 10px}
@media(max-width:1100px) {
  [data-aurora-rail] .ai-settings.ai-directory {padding-top:4px !important}
}
@media(max-width:650px) {
  [data-aurora-page] .ai-library > div:has(input) {min-width:0 !important}
}

[data-aurora-page] .ai-leader .ai-line {flex-wrap:wrap}
[data-aurora-page] .ai-leader details[open] {flex-basis:100%;overflow-wrap:anywhere}
[data-aurora-page] .ai-leader summary {color:var(--brand);font:var(--label);list-style:none;border-radius:99px;background:var(--positive);width:fit-content;padding:9px 16px}
@media(min-width:1101px) {
  [data-aurora-page] > div > .ai-banner:not(.ai-install) {margin-top:14px}
  [data-aurora-page] .ai-library {padding-block:27px}
  [data-aurora-page] .ai-library + div:has(h2) {margin-top:14px !important}
  [data-aurora-page] .ai-library-tools {margin-top:-40px;justify-content:flex-end}
  [data-aurora-page] .ai-library-tools > div {margin-left:auto;max-width:310px !important}
  [data-aurora-page] .ai-library-tools > button {margin-left:6px !important}
}

@media(min-width:761px) and (max-width:1100px) {
  [data-aurora-page="overview"] .art .orb {right:4%;top:22%}
  [data-aurora-page="overview"] .ai-metrics {grid-template-columns:repeat(4,minmax(0,1fr)) !important}
  [data-aurora-page="overview"] .ai-work {grid-template-columns:minmax(0,1.22fr) minmax(0,1fr) !important}
  [data-aurora-page="overview"] .ai-work > section {padding:18px !important;min-width:0}
  [data-aurora-page="overview"] .ai-work .ai-metrics > button {padding:8px 2px !important}
  [data-aurora-page="overview"] .ai-work .ai-metrics button > span:first-child {font-size:12px !important;white-space:normal}
  [data-aurora-rail] .ai-settings:not(.ai-directory) {padding-top:6px !important;inset-block-start:58px}
  .ai-hub:not(:has(.ai-users)) {grid-template-columns:190px minmax(0,1fr);gap:16px}
  .ai-hub:not(:has(.ai-users)) > nav {display:grid;min-height:545px}
  .ai-hub:not(:has(.ai-users)) > nav small {display:block}
  .ai-pane {min-width:0}
  [data-aurora-page="OwnerSkillsPanels"] header > div {flex:1;min-width:0}
}

/* Keep the host's rounded-corner treatment off spherical artwork. */
[data-aurora-page] .orb, [data-aurora-page] .orb::before,
[data-aurora-page] .orb::after, [data-aurora-page] .orb i {
  corner-shape:round !important;border-radius:50% !important;
}
[data-aurora-page] .orb {
  /* Match 4186's border box and let the outer light escape the sphere. */
  box-sizing:border-box;flex:none;overflow:visible;
}
[data-aurora-page] .ai-library .orb {top:10px;width: min(210px,30%);right:11%}
[data-aurora-page] .ai-library .ai-assets {display:inline-flex;align-items:center;gap:7px;font:var(--label) !important;min-height:32px;border:0;corner-shape:round}
[data-aurora-page] .ai-library .ai-assets:hover {color:var(--brand) !important}
[data-aurora-page] .ai-library > div:has(input) > div,[data-aurora-page] .command,[data-aurora-page] .send {corner-shape:round !important}
[data-aurora-page] .ai-chat-head h1 {margin:0;flex-wrap:wrap;gap:4px 14px}
[data-aurora-page] .ai-chat-head .chat-role + span {font:var(--small) !important;max-width:100%}
[data-aurora-page="OwnerPluginsPanel"] {
  & header p {color:var(--muted);margin:8px 0 0}
  & h2 {font:var(--h2);margin:0 0 14px}
  & .ai-install {padding:30px 32px;min-height:190px;box-sizing:border-box}
  & .ai-install h2 {font-size:22px}
  & .ai-install > div:has(input) {max-width:66%;grid-template-columns:minmax(0,1.25fr) minmax(0,1fr) auto !important;align-items:center}
  & .ai-install input {min-height:42px;border:1px solid var(--edge) !important;border-radius:13px !important;padding:0 13px !important;background:white !important;font:var(--small)}
  & .ai-install button {grid-column:3;grid-row:1;background:var(--cta) !important;color:white !important;min-height:40px;border:0 !important;corner-shape:round}
  & .p-boxes {position:absolute;right:4%;top:0;width:32%;height:190px;pointer-events:none;z-index:-1}
  & .p-boxes .tile {position:absolute;left:12%;top:39%;width:clamp(50px,6vw,80px);height:auto;aspect-ratio:1;border-radius:23px;transform:rotate(-15deg)}
  & .p-boxes .azure {left:55%;top:17%;transform:rotate(17deg)}
  & .p-boxes .amethyst {left:33%;top:44%;transform:rotate(6deg)}
  & .ai-instances {margin-top:24px}
  & .ai-instances article {display:grid;grid-template-columns:1fr auto;align-items:center;gap:12px;overflow-wrap:anywhere}
  & .ai-instances article > :not(.tile,.ai-pill) {grid-column:1/-1;margin:0}
  & .ai-instances .ai-pill {grid-row:1;grid-column:2}
  & .ai-pill:not([data-status=enabled]) {background:var(--attention);color:var(--warn)}
  & .ai-instances button, & [role=dialog] button {border-radius:99px !important;corner-shape:round;min-height:36px;padding-inline:16px !important}
  & .ai-bundles,& .ai-no-plugins {padding:24px;background:var(--glass);box-shadow:var(--shadow);border:1px solid white;border-radius:var(--radius)}
  & .ai-no-plugins {display:flex;gap:16px;align-items:center;color:var(--muted)}
  & .ai-bundles {margin-top:18px}
  & summary {cursor:pointer;font:var(--label)}
  & .ai-bundles p {padding-block:12px;border-top:1px solid var(--edge);overflow-wrap:anywhere}
  & [role=dialog] > div {box-sizing:border-box;border-radius:var(--radius) !important;box-shadow:var(--float) !important;max-height:88dvh;overflow:auto}
}
@media(max-width:900px) {
  [data-aurora-page="OwnerPluginsPanel"] .ai-install > div:has(input) {grid-template-columns:minmax(0,1fr) auto !important}
  [data-aurora-page="OwnerPluginsPanel"] .ai-install input:last-child {grid-column:1/-1}
  [data-aurora-page="OwnerPluginsPanel"] .ai-install button {grid-column:2}
  [data-aurora-page] .ai-library .orb {width:min(165px,28%);right:4%;top:12px}
}
@media(max-width:650px) {
  [data-aurora-page="OwnerPluginsPanel"] .ai-install {padding:22px 16px}
  [data-aurora-page="OwnerPluginsPanel"] .ai-install > div:has(input),[data-aurora-page="OwnerPluginsPanel"] .ai-install > p {max-width:100%}
  [data-aurora-page="OwnerPluginsPanel"] .p-boxes {transform:scale(.55);transform-origin:right top;top:-13px;width:175px}
  [data-aurora-page] .ai-chat-head {flex-wrap:wrap}
  [data-aurora-page] .ai-chat-head h1 {flex-basis:140px}
}
`

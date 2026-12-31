export function ownerLoginPage(firstRun: boolean): string {
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<title>Boss Agent Owner 登录</title><style>
*{box-sizing:border-box}
html{min-height:100%;background:radial-gradient(ellipse at 20% 0%,#ffe3f88c,transparent 45%),radial-gradient(ellipse at 82% 90%,#b7f6e37a,transparent 42%),linear-gradient(135deg,#fff,#f5f4ff);color:#101426;font:15px/1.6 system-ui,"PingFang SC",sans-serif}
body{position:relative;width:min(430px,92vw);margin:clamp(86px,16vh,180px) auto 48px;padding:clamp(22px,5vw,42px);background:#ffffffed;border:1px solid white;border-radius:28px;box-shadow:0 16px 50px #5041aa16}
body::before{content:"";position:absolute;right:26px;top:-54px;width:108px;height:108px;border-radius:50%;background:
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
    );box-shadow:inset 0 3px 14px white,0 10px 36px #c6baff44}
h1{font-size:28px;letter-spacing:-.03em;margin:0 0 20px}
label{display:block;margin:16px 0;color:#3d4661;font-size:14px;font-weight:600}
input,button{display:block;width:100%;font:inherit;padding:12px 14px;border-radius:14px;border:1px solid #e9eaf5}
input{margin-top:6px;background:#f7f8fe;color:#101426}
:focus-visible{outline:3px solid #7560dd55}
button{background:#126c63;color:white;cursor:pointer;margin-top:24px;font-weight:600;box-shadow:0 5px 16px #00b57422}
button:hover{background:#00754c}
#status{min-height:24px;color:#b92d51;overflow-wrap:anywhere}
html{display:grid;place-items:center;background:linear-gradient(135deg,#fff 20%,#f5f4ff 68%,#ecf6ff)}
html:before{content:"";position:fixed;inset:60% -10% -25%;background:radial-gradient(ellipse,#b1f7ea88,transparent 56%),linear-gradient(transparent 28%,#ccb3ff55,#a5dbff66,transparent 70%);transform:rotate(-12deg);pointer-events:none}
body{margin:40px auto;width:min(420px,92vw);background:#ffffffdd;box-shadow:0 16px 52px #5041aa0d}
body:before{position:fixed;right:8vw;top:8vh;width:min(40vw,560px);height:auto;aspect-ratio:1;z-index:-1}
.identity{display:flex;align-items:center;gap:10px;font-weight:700;margin-bottom:16px}
.identity svg{padding:4px;border-radius:8px;width:32px;height:32px;background:linear-gradient(125deg,#54dd85,#169158);color:white}
[hidden]{display:none!important}
input[readonly]{color:#53617a}
button:disabled{cursor:wait;opacity:.7}
.hint{overflow-wrap:anywhere;font-size:14px;color:#53617a;margin:0 0 16px}
button{background:#208354;border-radius:99px;padding:9px}
</style></head>
<body><div class="identity"><svg width="26" height="26" viewBox="0 0 36 36" fill="currentColor" aria-hidden="true">
      <path d="M4 6Q4 3 7 3H23C35 3 34 17 25 17H14L20 11H10L4 17Z" />
      <path d="M4 22L10 16V25H21L15 31H6Q4 31 4 29Z" />
      <path d="M23 19H28C35 19 33 32 24 32H17L23 26H27L28 24H18Z" />
    </svg>Boss Agent</div>
<form id="login">
  <h1>${firstRun ? '欢迎使用 Boss Agent' : '欢迎回来'}</h1>
  <label>用户<input name="userId" required autocomplete="username" ${firstRun ? 'value="owner" readonly' : 'placeholder="请输入用户名"'}></label>
  <label>${firstRun ? '初始密码' : '密码'}<input name="password" type="password" required autocomplete="current-password"></label>
  ${firstRun ? '<p class="hint">在项目目录运行以下命令获取初始密码，登录后请设置新密码。<br><code>docker compose exec app cat /app/.runtime/data/initial-password.txt</code></p>' : ''}
  <button type="submit">登录</button>
</form>
<form id="password" hidden>
  <h1>设置密码</h1>
  <p class="hint">设置后，下次登录请使用用户名和密码。</p>
  <label>新密码<input name="nextPassword" placeholder="至少 12 位" type="password" minlength="12" maxlength="1024" required autocomplete="new-password"></label>
  <button type="submit">保存并进入系统</button>
</form>
<p id="status" role="status"></p>
<script>
const login = document.getElementById('login')
const passwordForm = document.getElementById('password')
const message = document.getElementById('status')
let currentPassword = ''
const errors = {
  'login-denied': '用户名或密码不正确，请重试。',
  'login-locked': '尝试次数过多，请稍后再试。',
  'password-too-weak': '密码至少需要 12 位。',
  'password-reuse-denied': '新密码不能与原密码相同。',
}
async function post(path, data, headers = {}) {
  const response = await fetch(path, {
    method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(data),
  })
  const body = await response.json()
  if (!response.ok || body.result?.ok === false) {
    throw new Error(body.error?.code || body.result?.error?.code || 'owner-request-failed')
  }
  return body
}
function ownerRpc(method, args = {}) {
  const csrf = document.cookie.split(';').map(value => value.trim())
    .find(value => value.startsWith('boss-agent-csrf='))?.slice('boss-agent-csrf='.length) ?? ''
  return post('/api/boss-agent/owner/' + method, { payload: { args } }, { 'x-boss-agent-csrf': csrf })
}
function showPasswordSetup() {
  login.hidden = true
  passwordForm.hidden = false
  passwordForm.elements.nextPassword.focus()
}
async function enterSystem() {
  await ownerRpc('butler/enter')
  await ownerRpc('butler/session')
  location.replace('/')
}
function submit(form, action) {
  form.addEventListener('submit', async event => {
    event.preventDefault()
    const button = form.querySelector('button')
    if (button.disabled) return
    button.disabled = true
    message.textContent = ''
    try {
      await action(new FormData(form))
    } catch (error) {
      message.textContent = errors[error.message] || '操作未完成，请刷新页面后重试。'
    } finally {
      button.disabled = false
    }
  })
}
submit(login, async data => {
  const body = await post('/login', { userId: data.get('userId'), password: data.get('password') })
  login.reset()
  if (body.passwordChangeRequired) {
    currentPassword = data.get('password')
    return showPasswordSetup()
  }
  await enterSystem()
})
submit(passwordForm, async data => {
  const nextPassword = data.get('nextPassword')
  await ownerRpc('password/change', { currentPassword, nextPassword })
  currentPassword = ''
  passwordForm.reset()
  await enterSystem()
})
window.addEventListener('pageshow', event => { if (event.persisted) location.reload() })
</script></body></html>`
}

import { evidence, failedEvidence, readUpstream, sourceEvidence } from './gate0-spike-lib.mjs'

const desktopReadme = 'apps/desktop/README.md'
const desktopMain = 'apps/desktop/src/main.ts'
const desktopHost = 'apps/desktop/src/host-process.ts'
const desktopDocument = 'apps/desktop/src/web-document.ts'
const desktopPaths = 'apps/desktop/src/paths.ts'
const browserAuth = 'packages/client/connection/src/browser-auth.ts'

const probes = {
  'G0-WEB-004': {
    conclusion: '固定版同时提供结构化 index injection 与 client slot；只证明扩展点存在，不预判产品面 A/B/C。',
    sources: [
      ['packages/host/webserver/src/injections.ts', [/kind: 'script-src'/u, /kind: 'html'/u, /renderIndexInjections/u]],
      ['packages/host/webserver/README.md', [/webserver\/index-inject/u, /collectIndexInjections/u]],
      ['packages/client/ui-goal/src/client/index.ts', [/ctx\.slots\.inject/u, /ctx\.slots\.register/u]],
    ],
  },
  'G0-WEB-006': {
    conclusion: 'plugin_manager 具备安装、启停和 Profile 写入能力；本探针只读源码，未调用任何写型 API。',
    sources: [
      ['packages/boot/plugin-manager/README.md', [/installBundle/u, /cordis\.patch\.yml/u, /Changes affect every session/u]],
      ['apps/cli/src/plugin.ts', [/runPluginCommand/u, /pnpm/iu]],
    ],
  },
  'G0-DESK-001': {
    conclusion: '固定版包含 Electron shell、RunAsNode Host 和 dsh-app://app 入口，无需维护桌面分支即可核验组成。',
    sources: [
      [desktopReadme, [/RunAsNode/u, /Electron/u, /dsh-app:\/\/app/u]],
      [desktopHost, [/stdio: \['ignore', 'pipe', 'pipe', 'ipc'\]/u]],
    ],
  },
  'G0-DESK-002': {
    conclusion: 'Host 通过 Node IPC ready 事件交付 url 和 injections；stdout 仅作管道，不是桌面 Boss Agent 网关桥。',
    sources: [
      [desktopHost, [/child\.on\('message'/u, /message\.type === 'ready'/u, /url: message\.url, injections: message\.injections/u]],
    ],
  },
  'G0-DESK-003': {
    conclusion: 'Electron main 完成本地 303/Set-Cookie 交换，响应转发显式移除 set-cookie。',
    sources: [
      [desktopMain, [/hostCookie = await authenticateWebHost\(ready\.url\)/u]],
      [desktopDocument, [/response\.status !== 303/u, /WITHHELD_RESPONSE_HEADERS/u, /'set-cookie'/u]],
    ],
  },
  'G0-DESK-004': {
    conclusion: 'HTTP 与 WebSocket 均存在主窗口、目标 authority 和 dsh-app://app Origin 限制。',
    sources: [
      [desktopMain, [/details\.webContentsId !== mainWindow\?\.webContents\.id/u, /headers\.origin !== 'dsh-app:\/\/app'/u, /requested\.host !== target\.host/u]],
      [desktopDocument, [/origin !== 'dsh-app:\/\/app'/u, /status: 403/u]],
    ],
  },
  'G0-DESK-005': {
    conclusion: 'DesktopPaths 接受独立 DSH_HOME，Profile 与锁文件均位于该 Home；每用户运行隔离与资源成本仍属 Gate 1。',
    sources: [
      [desktopPaths, [/resolveDshHome\(\)/u, /join\(dshHome, 'profiles', 'desktop'\)/u, /lock:/u]],
      ['packages/util/home-paths/src/index.ts', [/DSH_HOME_ENV = 'DSH_HOME'/u, /export function resolveDshHome/u]],
    ],
  },
  'G0-DESK-006': {
    conclusion: '桌面壳复用 Web injections，并另有受控 preload API；员工目录等产品面的承载模式仍需 A/B/C 评审。',
    sources: [
      [desktopDocument, [/globalThis\.__DSH_BOOT_READY__/u, /forwardWebRequest/u]],
      [desktopMain, [/ready\.injections/u]],
      ['apps/desktop/src/preload-app.ts', [/contextBridge\.exposeInMainWorld/u, /dshDesktopBoot/u]],
    ],
  },
  'G0-DESK-007': {
    conclusion: 'renderer 沙箱、contextBridge 与主窗口/frame 校验提供窄 IPC 候选；固定版尚无 Boss Agent Capability Ticket。',
    sources: [
      [desktopMain, [/nodeIntegration: false/u, /contextIsolation: true/u, /sandbox: true/u, /event\.senderFrame !== owner\.webContents\.mainFrame/u]],
      ['apps/desktop/src/preload-app.ts', [/ipcRenderer\.invoke/u, /contextBridge\.exposeInMainWorld/u]],
    ],
  },
  'G0-DESK-008': {
    conclusion: 'Desktop 与 CLI 共享 DSH_HOME 数据根，凭据记录位于 Home；logout 清理不能仅销毁内存 cookie。',
    sources: [
      [desktopReadme, [/sessions/iu, /settings/iu, /credentials/iu, /workspaces/iu, /storage/iu]],
      [desktopPaths, [/shared Harness home/u]],
      ['packages/credentials/credentials-local/src/index.ts', [/\.credentials\.yaml/u]],
    ],
  },
  'G0-SEC-001': {
    conclusion: 'cookie payload 仅含 version/authority/issuedAt/expiresAt，没有 runtimeGeneration。',
    sources: [
      [browserAuth, [/interface BrowserCookiePayload/u, /readonly authority: string/u, /readonly issuedAt: number/u, /readonly expiresAt: number/u]],
      ['packages/client/connection/README.md', [/30 days/iu, /\.credentials\.yaml/u]],
    ],
  },
  'G0-SEC-002': {
    conclusion: '每个被接纳请求都映射到同一个 OperatorPeer；Harness cookie 不提供多租户业务隔离。',
    sources: [
      ['packages/client/connection/src/rpc-host.ts', [/readonly operator: PeerScope/u, /new OperatorPeer\(ctx\)/u, /peer: this\.operator/u]],
    ],
  },
}

export async function runStaticProbes(root) {
  const records = []
  for (const [id, probe] of Object.entries(probes)) {
    try {
      const source = []
      for (const [path, patterns] of probe.sources) {
        source.push(...await sourceEvidence(root, path, patterns))
      }
      if (id === 'G0-SEC-001') {
        const source = await readUpstream(root, browserAuth)
        const payload = /interface BrowserCookiePayload[\s\S]*?\n\}/u.exec(source)?.[0]
        if (!payload || /runtimeGeneration/u.test(payload)) throw new Error('unexpected runtimeGeneration in cookie payload')
      }
      records.push(evidence(id, { evidence: source, conclusion: probe.conclusion }))
    } catch (error) {
      records.push(failedEvidence(id, error, { conclusion: '固定版源码未满足该机制探针。' }))
    }
  }
  return records
}

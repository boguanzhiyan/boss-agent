import { ownerHandoff, setOwnerHandoff } from './handoff-store.js'

const MUX_PATH = '/api/remote.mux'
const HANDOFF_QUERY = 'bossAgentHandoff'
const HANDOFF_STREAM = 'boss-agent-handoff'

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * 浏览器原生 WebSocket 不能设置请求头：升级时把本标签页内存中的 nonce 放到
 * query 上；服务端轮换后的首帧仍由原生客户端忽略（无对应 stream），这里读取
 * 它并更新内存。每个标签页独立 realm，互不覆盖。
 */
export function installHandoffWebSocketBridge(): () => void {
  const NativeWebSocket = globalThis.WebSocket
  if (typeof NativeWebSocket !== 'function') return () => {}

  const BridgedWebSocket = class extends NativeWebSocket {
    constructor(url: string | URL, protocols?: string | string[]) {
      const target = new URL(String(url), globalThis.location.href)
      if (target.pathname === MUX_PATH) {
        const nonce = ownerHandoff()?.nonce
        if (nonce !== undefined) target.searchParams.set(HANDOFF_QUERY, nonce)
      }
      super(target.href, protocols)
      this.addEventListener('message', (event: MessageEvent<string>) => {
        if (typeof event.data !== 'string') return
        let frame: unknown
        try {
          frame = JSON.parse(event.data) as unknown
        } catch {
          return
        }
        if (!isRecord(frame) || frame.type !== 'item' || frame.streamId !== HANDOFF_STREAM) return
        if (isRecord(frame.value) && frame.value.type === 'boss-agent-handoff') setOwnerHandoff(frame.value)
      })
    }
  }

  globalThis.WebSocket = BridgedWebSocket as typeof WebSocket
  return () => {
    globalThis.WebSocket = NativeWebSocket
  }
}

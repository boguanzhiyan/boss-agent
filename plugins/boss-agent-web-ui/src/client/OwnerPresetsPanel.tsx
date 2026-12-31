/**
 * Owner 设置「Agent 预设」页签：原生 harness agent-preset 功能的 Boss Agent 皮。
 *
 * 数据与写入语义全部沿用原生（方案 v1）：名册读 agentPresets/list、组成只读
 * 视图 agentPresets/read、默认预设与选择器可见性写 settings/update（ns=
 * agent-preset-registry 的 selectedDefault / modeSelectionEnabled）。原生
 * Creator 模式起草入口不迁（Boss Agent 对应能力是 Boss Agent 对话，迁了是双头）。
 * 写操作经网关分级闸，member 拒绝（admin-only）；member 读名册放行。
 */
import { useEffect, useState, type CSSProperties, type ReactNode } from 'react'
import { createNativeRpc, type AgentPresetDocument, type AgentPresetRoster } from './owner-native-settings.js'

const AGENT_PRESET_SETTINGS_NS = 'agent-preset-registry'

const paneStyle: CSSProperties = { padding: '16px 20px 20px', display: 'grid', gap: 12 }

const rowStyle: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'space-between',
  gap: 10,
  border: '1px solid var(--boss-agent-owner-shell-border)',
  borderRadius: 10,
  padding: '10px 12px',
}

const nameStyle: CSSProperties = { fontSize: 12, fontWeight: 600, color: 'var(--boss-agent-owner-shell-ink)', margin: 0 }
const descStyle: CSSProperties = { display: 'block', marginTop: 2, color: 'var(--boss-agent-owner-shell-muted)', fontSize: 12 }

const tagStyle: CSSProperties = {
  fontSize: 9,
  fontWeight: 600,
  letterSpacing: '0.06em',
  borderRadius: 99,
  padding: '2px 8px',
  background: 'var(--boss-agent-owner-shell-accent)',
  color: '#fff',
  flex: 'none',
}

const btnStyle: CSSProperties = {
  border: '1px solid var(--boss-agent-owner-shell-border)',
  borderRadius: 8,
  background: '#fff',
  color: 'var(--boss-agent-owner-shell-ink2)',
  fontSize: 11,
  fontWeight: 600,
  padding: '6px 12px',
  cursor: 'pointer',
  fontFamily: 'inherit',
}

const noteStyle: CSSProperties = {
  margin: 0,
  fontSize: 11,
  borderRadius: 9,
  padding: '8px 10px',
  lineHeight: 1.5,
  background: '#f7f8fe',
  border: '1px solid var(--boss-agent-owner-shell-border)',
  color: 'var(--boss-agent-owner-shell-muted)',
}

const noteBadStyle: CSSProperties = { ...noteStyle, background: '#fff0f4', border: '1px solid var(--boss-agent-owner-shell-border)', color: 'var(--boss-agent-owner-shell-bad)' }

const viewerStyle: CSSProperties = {
  border: '1px solid var(--boss-agent-owner-shell-border)',
  borderRadius: 10,
  background: 'var(--boss-agent-owner-shell-subtle, #f7f8fe)',
  padding: 12,
  font: '12px/1.6 var(--boss-agent-mono, ui-monospace, SFMono-Regular, Menlo, monospace)',
  color: 'var(--boss-agent-owner-shell-ink)',
  whiteSpace: 'pre-wrap',
  wordBreak: 'break-word',
  maxHeight: 260,
  overflow: 'auto',
  margin: 0,
}

/** 预设行展示名（原生 presetDisplayText 口径：name 缺省回退 id）。 */
function presetTitle(row: AgentPresetRoster['presets'][number]): string {
  return row.name ?? row.id
}

/** Agent 预设页：名册 + 默认 + 选择器开关 + 组成只读视图。 */
export function OwnerPresetsPanel(): ReactNode {
  const [rpc] = useState(() => createNativeRpc())
  const [roster, setRoster] = useState<AgentPresetRoster | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [note, setNote] = useState<{ tone: 'bad'; text: string } | null>(null)
  const [document_, setDocument] = useState<AgentPresetDocument | null>(null)
  const [busy, setBusy] = useState(false)

  const reload = async (): Promise<void> => {
    try {
      setLoadError(null)
      setRoster(await rpc.call<AgentPresetRoster>('agentPresets/list', {}))
    } catch (error) {
      setLoadError(error instanceof Error ? error.message : String(error))
    }
  }
  useEffect(() => { void reload() }, []) // eslint-disable-line react-hooks/exhaustive-deps -- 一次性加载

  const writePolicy = async (patch: { selectedDefault?: string; modeSelectionEnabled?: boolean }): Promise<void> => {
    setNote(null)
    setBusy(true)
    try {
      await rpc.call('settings/update', { ns: AGENT_PRESET_SETTINGS_NS, patch })
      await reload()
    } catch (error) {
      const code = error instanceof Error && 'code' in error ? String((error as { code: unknown }).code) : ''
      if (code === 'native-rpc-admin-only' || code === 'owner-current-principal-required') {
        setNote({ tone: 'bad', text: '只有管理员账号才能修改 Agent 预设配置。' })
        return
      }
      setNote({ tone: 'bad', text: `保存失败：${error instanceof Error ? error.message : String(error)}` })
    } finally {
      setBusy(false)
    }
  }

  if (loadError !== null) {
    return <div style={paneStyle}>
      <p style={noteBadStyle}>预设名册加载失败：{loadError}</p>
      <button type="button" style={btnStyle} onClick={() => { void reload() }}>重试</button>
    </div>
  }
  if (roster === null) {
    return <div style={paneStyle}><p style={noteStyle}>正在读取 Agent 预设名册…</p></div>
  }
  return <div style={paneStyle}>
    {note !== null && <p style={noteBadStyle}>{note.text}</p>}
    {roster.presets.length === 0 && <p style={noteStyle}>当前部署没有声明任何 Agent 预设。</p>}
    {roster.presets.map(row => <div key={row.id} style={rowStyle}>
      <div style={{ minWidth: 0 }}>
        <p style={nameStyle}>
          {presetTitle(row)}
          {row.isDefault === true && <span style={{ ...tagStyle, marginLeft: 8 }}>默认</span>}
        </p>
        <small style={descStyle}>
          {row.description ?? row.id}
          {row.broken ? ` · 不可用：${row.broken}` : ''}
        </small>
      </div>
      <div style={{ display: 'flex', gap: 6, flex: 'none' }}>
        <button type="button" style={btnStyle} disabled={busy || row.broken !== undefined}
          onClick={() => { void (async () => {
            try {
              setDocument(await rpc.call<AgentPresetDocument>('agentPresets/read', { agentPreset: row.id }))
            } catch (error) {
              setNote({ tone: 'bad', text: `组成读取失败：${error instanceof Error ? error.message : String(error)}` })
            }
          })() }}>查看组成</button>
        {row.isDefault !== true && <button type="button" style={btnStyle} disabled={busy || row.broken !== undefined}
          onClick={() => { void writePolicy({ selectedDefault: row.id }) }}>设为默认</button>}
      </div>
    </div>)}
    <label style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, ...rowStyle }}>
      <span style={{ minWidth: 0 }}>
        <span style={{ fontSize: 12, fontWeight: 600, color: 'var(--boss-agent-owner-shell-ink)' }}>新会话展示预设选择器</span>
        <small style={descStyle}>开启后，新会话创建时可以选择本次使用的 Agent 预设。</small>
      </span>
      <input type="checkbox" checked={roster.modeSelectionEnabled} disabled={busy}
        onChange={event => { void writePolicy({ modeSelectionEnabled: event.target.checked }) }} />
    </label>
    {document_ !== null && <div style={{ display: 'grid', gap: 6 }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
        <span style={nameStyle}>组成（只读）{document_.name ? ` · ${document_.name}` : ''}</span>
        <button type="button" style={btnStyle} onClick={() => setDocument(null)}>关闭</button>
      </div>
      <pre style={viewerStyle}>{document_.content}</pre>
      <p style={noteStyle}>组成按部署声明展示（含条件表达式）；修改预设组成走部署配置，不在本页编辑。</p>
    </div>}
  </div>
}

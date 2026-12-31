/**
 * Owner 对话输入区的会话上下文双标签。
 *
 * 原生的两个标签只在 `hero` 阶段出现：工作区标签是新会话的工作区选择器，
 * 预设标签明确只允许在首轮开始前选择。本组件通过原生
 * `conversation.input.dock` 列表插槽补足历史会话的展示，保持同样的名称，但
 * 不改写已运行会话的工作区绑定或 Agent 预设语义。
 */
import { useEffect, useState, type CSSProperties, type ReactNode } from 'react'
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import { IconAgentPresetOutlineRegular, IconChevronDownOutlineRegular, IconFolderOpenRegular, Menu } from '@deepseek-ai/dsh-client-ui-primitives'
import type { AgentPresetRoster } from './owner-native-settings.js'

const contextStyle: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'flex-start',
  gap: 2,
  width: '100%',
  minWidth: 0,
  paddingLeft: 20,
  boxSizing: 'border-box',
}

const chipStyle: CSSProperties = {
  display: 'inline-flex',
  alignItems: 'center',
  gap: 4,
  minWidth: 0,
  maxWidth: 360,
  minHeight: 28,
  border: 0,
  borderRadius: 0,
  background: 'transparent',
  color: 'var(--boss-agent-owner-shell-ink2)',
  padding: '0 8px',
  fontFamily: 'inherit',
  fontSize: 13,
  lineHeight: '20px',
  fontWeight: 500,
  cursor: 'default',
  whiteSpace: 'nowrap',
}

const chipLabelStyle: CSSProperties = { overflow: 'hidden', textOverflow: 'ellipsis' }

const presetChipStyle: CSSProperties = { ...chipStyle, cursor: 'pointer' }

const titleStyle: CSSProperties = { margin: 0, fontSize: 11, color: 'var(--boss-agent-owner-shell-muted)' }

const noteStyle: CSSProperties = {
  maxWidth: 320,
  margin: '4px 0 0',
  fontSize: 10,
  lineHeight: 1.5,
  color: 'var(--boss-agent-owner-shell-muted)',
}

const BUILTIN_PRESET_NAMES: Readonly<Record<string, string>> = {
  standard: '标准模式',
  ptc: 'PTC 模式',
  minimal: '极简模式',
  cordis: '创造模式',
}

function presetName(row: AgentPresetRoster['presets'][number]): string {
  if (row.name !== undefined && row.name !== '') return row.name
  return BUILTIN_PRESET_NAMES[row.id] ?? row.id
}

function defaultPreset(roster: AgentPresetRoster | null): string {
  if (roster === null) return '标准模式'
  const rows = [...roster.presets].sort((a, b) => (a.order ?? 0) - (b.order ?? 0))
  const chosen = rows.find(row => row.isDefault === true && row.broken === undefined)
    ?? rows.find(row => row.broken === undefined)
  return chosen === undefined ? '标准模式' : presetName(chosen)
}

/** Read the deployment preset default through the existing Owner native RPC path. */
function useDefaultPresetName(): string {
  const [name, setName] = useState('标准模式')
  useEffect(() => {
    let active = true
    const rpc = createOwnerNativeRpc()
    void rpc.call<AgentPresetRoster>('agentPresets/list', {})
      .then(roster => { if (active) setName(defaultPreset(roster)) })
      .catch(() => { /* 名册不可用时保留默认标签，不暴露技术错误 */ })
    return () => { active = false }
  }, [])
  return name
}

let createOwnerNativeRpc: () => { call<T>(method: string, args: Record<string, unknown>): Promise<T> } =
  () => { throw new Error('owner composer context RPC is not installed') }

/** Install the RPC factory from the plugin entry, keeping the component free of fetch plumbing. */
export function installOwnerComposerContextRpc(
  factory: () => { call<T>(method: string, args: Record<string, unknown>): Promise<T> },
): void {
  createOwnerNativeRpc = factory
}

/** Structural props used by the `conversation.input.dock` list slot. */
interface ComposerContextProps {
  readonly sessionId: string | undefined
}

/**
 * Show the workspace and Agent-preset chips in active conversations. The preset
 * menu is informational: native preset swaps are refused after the first turn,
 * so this chip explains that choice belongs to the next new task.
 */
export function OwnerComposerContext(raw: PropsRuntime<'conversation.input.dock'> & ComposerContextProps): ReactNode {
  const props = raw as ComposerContextProps
  const presetNameText = useDefaultPresetName()
  const [presetOpen, setPresetOpen] = useState(false)
  const workspaceName = 'Boss Agent 默认工作区'

  return <div data-owner-composer-context="" style={contextStyle}>
    <span aria-label="选择工作区" aria-haspopup="menu" title="当前会话的工作区" style={chipStyle}>
      <IconFolderOpenRegular size={16} />
      <span style={chipLabelStyle}>{workspaceName}</span>
      <IconChevronDownOutlineRegular size={12} />
    </span>
    <Menu
      open={presetOpen}
      onClose={() => setPresetOpen(false)}
      side="top"
      portal
      anchor={<button type="button" title="选择新任务使用的 Agent 预设"
        aria-label="选择新任务使用的 Agent 预设" style={presetChipStyle}
        onClick={() => setPresetOpen(open => !open)}>
        <IconAgentPresetOutlineRegular size={16} />
        <span style={chipLabelStyle}>{presetNameText}</span>
        <IconChevronDownOutlineRegular size={12} />
      </button>}
    >
      <p style={titleStyle}>Agent 预设</p>
      <p style={noteStyle}>当前会话已经产生历史，预设不能中途切换。新建任务时可以选择其他预设。</p>
    </Menu>
  </div>
}

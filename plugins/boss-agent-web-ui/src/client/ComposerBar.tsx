import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react'

/* Composer side-bar (mockup boss-agent-shell.html §composer-bar): model picker
 * + session permission tier, both custom-styled popup menus — native <select>
 * styling was rejected by the Owner. Selection is local presentation state:
 * the permission tier is a product rule surface (设计文档 ⑦), the model picker
 * mirrors the runtime's model selection vocabulary. */

export const COMPOSER_MODELS = [
  { value: 'deepseek-v3.2', label: 'deepseek-v3.2' },
  { value: 'deepseek-r1', label: 'deepseek-r1' },
  { value: 'claude-sonnet', label: 'claude-sonnet' },
] as const

export const COMPOSER_TIERS = [
  { value: 'view', label: '仅可查看' },
  { value: 'workspace', label: '工作区内修改' },
  { value: 'full', label: '完全权限' },
] as const

export type ComposerTier = (typeof COMPOSER_TIERS)[number]['value']

const barStyle: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  gap: 8,
  padding: '10px 12px 12px',
  borderTop: '1px solid #eff0ec',
  flex: 'none',
}

const triggerStyle: CSSProperties = {
  position: 'relative',
  display: 'flex',
  alignItems: 'center',
  gap: 6,
  border: '1px solid var(--boss-agent-owner-shell-border)',
  borderRadius: 99,
  background: 'var(--boss-agent-owner-shell-subtle)',
  color: 'var(--boss-agent-owner-shell-ink2)',
  fontSize: 11,
  padding: '0 11px',
  minHeight: 32,
  cursor: 'pointer',
  userSelect: 'none',
  fontFamily: 'inherit',
  whiteSpace: 'nowrap',
}

const triggerHoverStyle: CSSProperties = {
  borderColor: 'var(--boss-agent-owner-shell-accent)',
  color: 'var(--boss-agent-owner-shell-accent)',
}

const labelStyle: CSSProperties = {
  color: 'var(--boss-agent-owner-shell-ink)',
  fontWeight: 600,
  whiteSpace: 'nowrap',
}

const tierTriggerTone: Record<ComposerTier, CSSProperties> = {
  view: { background: '#eaf5ef', borderColor: '#cfe7d9', color: 'var(--boss-agent-owner-shell-good)' },
  workspace: { background: '#e8f1ee', borderColor: '#c5dad2', color: 'var(--boss-agent-owner-shell-accent-dark)' },
  full: { background: '#fbf2e5', borderColor: '#ebd7b6', color: 'var(--boss-agent-owner-shell-warn)' },
}

const arrowStyle: CSSProperties = { width: 8, height: 5, flex: 'none', color: '#7c8884' }

const menuStyle: CSSProperties = {
  position: 'absolute',
  bottom: 'calc(100% + 6px)',
  left: 0,
  minWidth: 150,
  background: '#fff',
  border: '1px solid var(--boss-agent-owner-shell-border)',
  borderRadius: 12,
  boxShadow: '0 14px 40px rgba(18, 28, 26, .18)',
  padding: 5,
  zIndex: 40,
  display: 'grid',
  gap: 1,
}

const optionStyle: CSSProperties = {
  border: 0,
  background: 'transparent',
  borderRadius: 8,
  display: 'flex',
  alignItems: 'center',
  gap: 8,
  padding: '8px 10px',
  fontSize: 12,
  color: 'var(--boss-agent-owner-shell-ink2)',
  textAlign: 'left',
  width: '100%',
  cursor: 'pointer',
  whiteSpace: 'nowrap',
  fontFamily: 'inherit',
}

const optionSelectedStyle: CSSProperties = {
  color: 'var(--boss-agent-owner-shell-ink)',
  fontWeight: 600,
  background: '#f0f7f4',
}

const checkStyle: CSSProperties = {
  width: 14,
  flex: 'none',
  color: 'var(--boss-agent-owner-shell-accent)',
  fontSize: 11,
  fontWeight: 600,
}

const Arrow = ({ up }: { up: boolean }): ReactNode => (
  <svg style={{ ...arrowStyle, transform: up ? 'rotate(180deg)' : undefined }}
    viewBox="0 0 8 5" fill="none" aria-hidden="true">
    <path d="M1 1l3 3 3-3" stroke="currentColor" strokeWidth="1.4" />
  </svg>
)

/** One custom dropdown: pill trigger + bottom-opening popup list. */
function ComposerDropdown({ value, options, onSelect, tone, monoLabel }: {
  value: string
  options: readonly { value: string; label: string }[]
  onSelect: (value: string) => void
  tone?: CSSProperties
  monoLabel?: boolean
}): ReactNode {
  const [open, setOpen] = useState(false)
  const rootRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!open) return
    const close = (event: MouseEvent): void => {
      if (rootRef.current && !rootRef.current.contains(event.target as Node)) setOpen(false)
    }
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') setOpen(false)
    }
    document.addEventListener('click', close)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('click', close)
      document.removeEventListener('keydown', onKey)
    }
  }, [open])
  const selected = options.find(option => option.value === value)
  return <div ref={rootRef} style={{ position: 'relative', flex: 'none' }}>
    <button type="button" aria-haspopup="listbox" aria-expanded={open}
      onClick={() => setOpen(state => !state)}
      style={{ ...triggerStyle, ...(open ? { borderColor: 'var(--boss-agent-owner-shell-accent)' } : {}), ...tone }}>
      <span style={{ ...labelStyle, ...(monoLabel ? { fontFamily: 'var(--boss-agent-mono, ui-monospace, SFMono-Regular, Menlo, monospace)' } : {}) }}>
        {selected?.label ?? value}
      </span>
      <Arrow up={open} />
    </button>
    {open && <div role="listbox" style={menuStyle}>
      {options.map(option => <button key={option.value} type="button" role="option"
        aria-selected={option.value === value}
        style={option.value === value ? { ...optionStyle, ...optionSelectedStyle } : optionStyle}
        onClick={() => { setOpen(false); if (option.value !== value) onSelect(option.value) }}>
        <span style={{ ...checkStyle, visibility: option.value === value ? 'visible' : 'hidden' }}>✓</span>
        {option.label}
      </button>)}
    </div>}
  </div>
}

/** Model + permission composer side-bar. The full-permission toast mirrors the
 * mockup: 切到三档须在决策卡中确认. */
export function ComposerBar(): ReactNode {
  const [model, setModel] = useState<string>(COMPOSER_MODELS[0].value)
  const [tier, setTier] = useState<ComposerTier>('view')
  return <div className="composer-bar" style={barStyle} aria-label="模型与权限选择">
    <ComposerDropdown
      value={model}
      options={COMPOSER_MODELS}
      onSelect={setModel}
      monoLabel
    />
    <ComposerDropdown
      value={tier}
      options={COMPOSER_TIERS}
      onSelect={value => { setTier(value as ComposerTier) }}
      tone={tierTriggerTone[tier]}
    />
  </div>
}

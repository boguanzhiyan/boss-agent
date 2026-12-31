import { useEffect, useRef, type ReactNode } from 'react'
import type { InjectFace, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type { OwnerProductInjected, OwnerSurfaceState } from './product-types.js'
import { setOwnerSurfaceState } from './surface-state.js'

const BUTLER_TITLE = 'Boss Agent · 主用户助理'

export type OwnerBrandProps = PropsRuntime<'conversation.hero.brand.mark'>
  & { readonly useOwnerSurface: OwnerProductInjected['useOwnerSurface'] }
export type OwnerStatusProps = PropsRuntime<'shell.overlay'> & InjectFace<OwnerProductInjected>

/** Boss Agent-owned product copy inside the official hero brand-mark Slot. The native
 * HeroShell, message list and Composer remain mounted; A2 takeover is not used. */
export function OwnerBrand({ size, className, useOwnerSurface }: OwnerBrandProps): ReactNode {
  const surface = useOwnerSurface(state => state)
  const title = surface.role === 'employee-session' ? (surface.employeeName || 'AI 员工') : BUTLER_TITLE
  return <span className={className} data-boss-agent-owner-hero style={{
    display: 'grid', justifyItems: 'center', gap: 2, color: 'var(--boss-agent-owner-accent)',
  }}>
    <span style={{ fontSize: Math.max(12, Math.round(size / 2.5)), lineHeight: 1 }}>Boss Agent</span>
    <span style={{ fontSize: 12, fontWeight: 600, whiteSpace: 'nowrap' }}>{title}</span>
  </span>
}

/** Visible fail-closed status. It also synchronizes the non-secret surface
 * role with the official usePanelInfo selection; it never suppresses the native
 * `_openError` banner or claims a browser reload recovered server state.
 * 所有一级页面（owner-* 面板）与空白对话都是 Owner 的 Boss 绿指挥台；紫色
 * accent 只属于员工深层会话——OwnerStatus 曾把任何非 null 面板都标成
 * employee，把五个一级页面全部染紫（mockup 里没有这种着色）。 */
export function OwnerStatus({ useOwnerSurface, usePanelInfo }: OwnerStatusProps): ReactNode {
  const surface = useOwnerSurface(state => state)
  const activePanelId = usePanelInfo(info => info.activePanelId)
  // 只在真实切到某个一级面板时把 surface 归位 Boss 绿指挥台。activePanelId
  // 为 null 是对话面（员工深层会话也停在这里），绝不能在这一刻把专家会话
  // 重置回 butler——否则「AI 专家 → 对话」进入的员工会话会被标成 Boss Agent。
  const prevPanelRef = useRef<string | null>(null)
  useEffect(() => {
    const prev = prevPanelRef.current
    prevPanelRef.current = activePanelId
    if (activePanelId !== null && prev !== activePanelId) setOwnerSurfaceState('butler')
  }, [activePanelId])
  return <OwnerStatusContent surface={surface} />
}

export function OwnerStatusContent({ surface }: { surface: OwnerSurfaceState }): ReactNode {
  if (surface.status === '') return null
  const degraded = surface.status.startsWith('降级')
  return <div role={degraded ? 'alert' : 'status'} aria-live={degraded ? 'assertive' : 'polite'}
    data-boss-agent-owner-status data-degraded={degraded ? 'true' : undefined}
    style={{ maxWidth: 'min(620px, calc(100vw - 40px))' }}>
    {surface.status}
  </div>
}

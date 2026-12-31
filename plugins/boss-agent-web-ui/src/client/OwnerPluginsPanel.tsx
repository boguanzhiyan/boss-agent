import { Tile } from './Aurora.js'
import { useEffect, useMemo, useState, type CSSProperties } from 'react'
import type { InjectFace, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import { ownerErrorText } from './api.js'
import type { OwnerProductInjected } from './product-types.js'
import {
  badgeStyle, buttonStyle, cardStyle, emptyStyle, errorStyle,
  introStyle, primaryButtonStyle, productStyle, productViewStyle,
  sectionTitleStyle, statusStyle,
} from './product-styles.js'
import { setOwnerStatus } from './product-store.js'

export type OwnerPluginsPanelProps = PropsRuntime<'main'> & InjectFace<OwnerProductInjected>

interface PluginBundleView {
  readonly packageName: string
  readonly version?: string
  readonly description?: string
  readonly enabled: boolean
  readonly problem?: string
  readonly rows: readonly { id: string; title: string; enabled: boolean; phase: string; configurable: boolean }[]
}

interface PluginInstanceView {
  readonly instanceId: string
  readonly packageName: string
  readonly version: string
  readonly source: string
  readonly enabled: boolean
  readonly status: 'installed' | 'enabled' | 'disabled' | 'failed' | 'uncertain' | 'removed'
  readonly installedAt: string
}

interface PluginCapability {
  readonly id: string
  readonly kind: 'read' | 'write' | 'destructive'
  readonly resource: string
  readonly connectionRef?: string
  readonly explanation: string
}

interface PluginInspectView {
  readonly name: string
  readonly version: string
  readonly description: string
  readonly source: string
  readonly registry: string | null
  readonly capabilities: readonly PluginCapability[]
  readonly problems: readonly string[]
}

interface PluginEnvelope<T> {
  readonly ok: boolean
  readonly summary?: string
  readonly facts?: T
  readonly error?: { readonly code: string; readonly summary: string; readonly next: string }
}

interface PluginListView {
  readonly profileId: string
  readonly bundles: readonly PluginBundleView[]
  readonly instances: readonly PluginInstanceView[]
}

type PendingAction =
  | { readonly kind: 'install'; readonly spec: string; readonly registry: string }
  | { readonly kind: 'enable' | 'disable'; readonly instance: PluginInstanceView }
  | { readonly kind: 'remove'; readonly instance: PluginInstanceView }

interface PendingCard {
  readonly action: PendingAction
  readonly confirmationId: string
  readonly nonce: string
  readonly expiresAt: number
}

const installStyle: CSSProperties = { display: 'grid', gap: 8, gridTemplateColumns: 'minmax(0,1fr) auto' }
const inputStyle: CSSProperties = {
  minHeight: 40, borderRadius: 10, border: '1px solid var(--boss-agent-owner-line, #d8e0dc)',
  background: 'var(--boss-agent-owner-surface-2, #fff)', color: 'inherit', padding: '0 12px',
}
const abilityStyle: CSSProperties = { display: 'flex', gap: 8, alignItems: 'baseline', flexWrap: 'wrap' }
const rowActionsStyle: CSSProperties = { display: 'flex', gap: 8, marginTop: 8, flexWrap: 'wrap' }
const overlayStyle: CSSProperties = {
  position: 'fixed', inset: 0, background: 'rgba(15, 32, 28, 0.45)',
  display: 'grid', placeItems: 'center', zIndex: 40,
}
const dialogStyle: CSSProperties = { ...cardStyle, maxWidth: 520, width: 'min(520px, 92vw)' }

/** 确认卡标题与风险说明（与设计 §7 一致）。 */
function cardCopy(action: PendingAction): { title: string; risk: string; confirmLabel: string } {
  if (action.kind === 'install') return {
    title: '确认安装插件',
    risk: '安装后插件代码将在当前 Profile 运行；请核对其数据能力声明。',
    confirmLabel: '确认安装',
  }
  if (action.kind === 'enable') return {
    title: '确认启用插件',
    risk: '启用后插件能力将对当前会话可见。',
    confirmLabel: '确认启用',
  }
  if (action.kind === 'disable') return {
    title: '确认停用插件',
    risk: '停用后会话中该插件的能力将减少。',
    confirmLabel: '确认停用',
  }
  return {
    title: '确认卸载插件',
    risk: '将移除插件依赖与页面入口，操作不可自动回退。',
    confirmLabel: '确认卸载',
  }
}

/** canonical 参数（与服务端 canonicalPluginParams 同一组 key、同一排序）。 */
function canonicalParams(args: Record<string, unknown>): Record<string, unknown> {
  const keys = ['profileId', 'spec', 'registry', 'requestId', 'target', 'instanceId', 'expectedRevision', 'confirmed']
    .filter(key => key in args)
    .sort()
  return Object.fromEntries(keys.map(key => [key, args[key]]))
}

function envelopeError<T>(result: PluginEnvelope<T>, fallback: string): string {
  if (result.ok) return ''
  return result.error?.summary || result.error?.code || fallback
}

export function OwnerPluginsPanel({ api }: OwnerPluginsPanelProps): JSX.Element {
  const [bundles, setBundles] = useState<readonly PluginBundleView[]>([])
  const [instances, setInstances] = useState<readonly PluginInstanceView[]>([])
  const [loaded, setLoaded] = useState(false)
  const [loadError, setLoadError] = useState('')
  const [spec, setSpec] = useState('')
  const [registry, setRegistry] = useState('')
  const [preview, setPreview] = useState<PluginInspectView | null>(null)
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  const [card, setCard] = useState<PendingCard | null>(null)

  const refresh = async (): Promise<void> => {
    try {
      const result = await api.request<PluginEnvelope<PluginListView>>('plugin/list', {})
      if (!result.ok) throw new Error(envelopeError(result, '插件清单读取失败'))
      setBundles(result.facts?.bundles ?? [])
      setInstances(result.facts?.instances ?? [])
      setLoadError('')
    } catch (cause) {
      setLoadError(ownerErrorText(cause, '插件清单暂时无法读取'))
    } finally {
      setLoaded(true)
    }
  }

  useEffect(() => { void refresh() }, [])

  // 安装中/不确定的请求轮询服务端状态（SEC-PLG-005：先查证再行动，不盲重试）。
  const pendingStatus = useMemo(
    () => instances.find(instance => instance.status === 'uncertain' || instance.status === 'failed'),
    [instances],
  )

  const doPreview = async (): Promise<void> => {
    if (busy || spec.trim() === '') return
    setBusy(true); setMessage('')
    try {
      const result = await api.request<PluginEnvelope<PluginInspectView>>('plugin/inspect', {
        spec: spec.trim(), ...(registry.trim() === '' ? {} : { registry: registry.trim() }),
      })
      if (!result.ok) {
        setMessage(envelopeError(result, '插件预览失败'))
        setPreview(null)
        return
      }
      setPreview(result.facts ?? null)
    } catch (cause) {
      setMessage(ownerErrorText(cause, '插件预览失败'))
    } finally { setBusy(false) }
  }

  /** 发起确认卡：只创建 challenge，不自动批准——由用户在卡片上显式确认。 */
  const openCard = async (action: PendingAction): Promise<void> => {
    if (busy || card !== null) return
    setBusy(true); setMessage('')
    try {
      const params = action.kind === 'install'
        ? canonicalParams({
          spec: action.spec,
          ...(action.registry === '' ? {} : { registry: action.registry }),
          profileId: 'owner-web',
        })
        : canonicalParams({
          instanceId: action.instance.instanceId,
          profileId: 'owner-web',
          expectedRevision: '1',
          ...(action.kind === 'remove' ? { confirmed: true } : {}),
        })
      const resourceId = action.kind === 'install' ? action.spec : action.instance.instanceId
      const challenge = await api.request<{ confirmation: { confirmationId: string; expiresAt: string }; nonce: string }>(
        'confirmation/request', {
          action: action.kind === 'enable' ? 'plugin.enable'
            : action.kind === 'disable' ? 'plugin.disable' : `plugin.${action.kind}`,
          resourceId,
          resourceVersion: 1,
          params,
        },
      )
      setCard({
        action, confirmationId: challenge.confirmation.confirmationId,
        nonce: challenge.nonce, expiresAt: Date.parse(challenge.confirmation.expiresAt),
      })
    } catch (cause) {
      setMessage(ownerErrorText(cause, '确认卡发起失败'))
    } finally { setBusy(false) }
  }

  /** 用户在确认卡上显式点击确认后才批准并执行（去掉前端自动 approve）。 */
  const confirmCard = async (): Promise<void> => {
    if (busy || card === null) return
    setBusy(true); setMessage('')
    const { action, confirmationId, nonce } = card
    try {
      await api.request('confirmation/approve', { confirmationId, nonce })
      if (action.kind === 'install') {
        const requestId = `plugin-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
        const result = await api.request<PluginEnvelope<{ status: string; requestId: string }>>('plugin/install', {
          spec: action.spec, ...(action.registry === '' ? {} : { registry: action.registry }),
          profileId: 'owner-web', requestId,
          confirmationId, nonce, enableAfterInstall: false,
        })
        setMessage(result.ok ? (result.summary ?? '插件已安装，等待启用。') : envelopeError(result, '插件安装失败'))
        setPreview(null)
        setSpec(''); setRegistry('')
      } else if (action.kind === 'enable' || action.kind === 'disable') {
        const result = await api.request<PluginEnvelope<{ status: string }>>('plugin/set-enabled', {
          instanceId: action.instance.instanceId, profileId: 'owner-web',
          expectedRevision: '1', confirmationId, nonce,
          enabled: action.kind === 'enable',
        })
        setMessage(result.ok ? (result.summary ?? '插件状态已更新。') : envelopeError(result, '插件状态更新失败'))
      } else {
        const result = await api.request<PluginEnvelope<{ removed: boolean }>>('plugin/remove', {
          instanceId: action.instance.instanceId, profileId: 'owner-web',
          expectedRevision: '1', confirmed: true, confirmationId, nonce,
        })
        setMessage(result.ok ? (result.summary ?? '插件已卸载。') : envelopeError(result, '插件卸载失败'))
      }
      setCard(null)
      await refresh()
      setOwnerStatus('插件操作已完成。')
    } catch (cause) {
      setMessage(ownerErrorText(cause, '插件操作失败'))
    } finally { setBusy(false) }
  }

  const cardInfo = card === null ? null : cardCopy(card.action)
  const cardParamsText = useMemo(() => {
    if (card === null) return ''
    if (card.action.kind === 'install') {
      return `插件包：${card.action.spec}${card.action.registry === '' ? '' : `\nRegistry：${card.action.registry}`}`
    }
    return `插件实例：${card.action.instance.packageName}（${card.action.instance.instanceId.slice(0, 8)}…）`
  }, [card])

  return <div role="region" aria-label="插件中心 · 当前用户私有" data-aurora-page="OwnerPluginsPanel" style={productStyle}>
    <div style={productViewStyle}>
      <header><h1>插件</h1><p>检查插件的数据能力，管理你的个人实例。</p></header>
      {pendingStatus !== undefined && <p role="status" style={statusStyle}>
        有一个插件请求处于「{pendingStatus.status === 'uncertain' ? '待核对' : '失败'}」状态，
        请刷新核对结果；不确定状态不会自动重试。
      </p>}
      <section className="ai-banner ai-install">
        <div className="p-boxes" aria-hidden="true"><Tile n="box" tone="jade" /><Tile n="layers" /><Tile n="spark" tone="amethyst" /></div>
        <h2>安装插件</h2>
        <p>实例只对当前账户可见。先检查数据能力声明，再确认安装。</p>
        <div style={installStyle}>
          <input aria-label="插件包来源" style={inputStyle} value={spec}
            onChange={event => setSpec(event.target.value)} placeholder="受控来源插件包，例如 @boss-agent/sample-plugin" />
          <button type="button" style={buttonStyle} disabled={busy || spec.trim() === ''}
            onClick={() => void doPreview()}>{busy ? '读取中…' : '预览'}</button>
          <input aria-label="受控 Registry（可选）" style={inputStyle} value={registry}
            onChange={event => setRegistry(event.target.value)} placeholder="Registry（可选）" />
        </div>
        {preview !== null && <div style={{ ...cardStyle, marginTop: 12 }}>
          <p style={statusStyle}>{preview.name} {preview.version} · {preview.source}</p>
          <p style={introStyle}>{preview.description}</p>
          {preview.capabilities.length === 0
            ? <p style={emptyStyle}>该插件没有声明数据能力。</p>
            : preview.capabilities.map(capability => <p key={capability.id} style={abilityStyle}>
              <span style={badgeStyle}>{capability.kind}</span>
              <span>{capability.resource}</span>
              <span>{capability.explanation}</span>
            </p>)}
          <button type="button" style={primaryButtonStyle} disabled={busy || card !== null}
            onClick={() => void openCard({ kind: 'install', spec: preview.name, registry: registry.trim() })}>
            发起安装确认
          </button>
        </div>}
        {message !== '' && <p role="status" style={errorStyle}>{message}</p>}
      </section>
      <section className="ai-instances">
        <h2>我的插件实例</h2>
        {!loaded && <p style={emptyStyle}>正在读取插件清单…</p>}
        {loaded && loadError !== '' && <p role="alert" style={errorStyle}>{loadError}</p>}
        {loaded && loadError === '' && instances.length === 0
          && <div className="ai-no-plugins"><Tile n="box" tone="jade" /><p>当前用户还没有插件实例。</p></div>}
        <div className="ai-grid">{instances.map((instance, index) => <article key={instance.instanceId}>
          <Tile n="box" tone={['jade','amethyst','azure'][index % 3]} />
          <h3>{instance.packageName}</h3>
          <p style={introStyle}>{instance.version} · 来源：{instance.source}</p>
          <span className="ai-pill" data-status={instance.status}>{instance.status === 'enabled' ? '已启用' : instance.status === 'disabled' ? '已停用'
              : instance.status === 'uncertain' ? '待核对（不自动重试）'
              : instance.status === 'failed' ? '失败' : '已安装未启用'}
          </span>
          <div style={rowActionsStyle}>
            {!instance.enabled && instance.status !== 'uncertain'
              && <button type="button" style={primaryButtonStyle} disabled={busy || card !== null}
                onClick={() => void openCard({ kind: 'enable', instance })}>启用</button>}
            {instance.enabled
              && <button type="button" style={buttonStyle} disabled={busy || card !== null}
                onClick={() => void openCard({ kind: 'disable', instance })}>停用</button>}
            {instance.status !== 'uncertain'
              && <button type="button" style={buttonStyle} disabled={busy || card !== null}
                onClick={() => void openCard({ kind: 'remove', instance })}>卸载</button>}
          </div>
        </article>)}</div>
        {bundles.length > 0 && <details className="ai-bundles">
          <summary>环境内插件包</summary>
          {bundles.map(bundle => <p key={bundle.packageName} style={introStyle}>
            {bundle.packageName} {bundle.version ?? ''} · {bundle.enabled ? '已启用' : '未启用'}
            {bundle.problem !== undefined ? ` · ${bundle.problem}` : ''}
          </p>)}
        </details>}
      </section>
    </div>
    {card !== null && cardInfo !== null && <div style={overlayStyle} role="dialog" aria-modal="true" aria-label={cardInfo.title}>
      <div style={dialogStyle}>
        <h3 style={sectionTitleStyle}>{cardInfo.title}</h3>
        <p style={statusStyle}>{cardParamsText}</p>
        <p style={errorStyle}>{cardInfo.risk}</p>
        <p style={emptyStyle}>确认卡一次性有效，过期后需重新发起。</p>
        <div style={rowActionsStyle}>
          <button type="button" style={primaryButtonStyle} disabled={busy}
            onClick={() => void confirmCard()}>{busy ? '提交中…' : cardInfo.confirmLabel}</button>
          <button type="button" style={buttonStyle} disabled={busy}
            onClick={() => { setCard(null); setMessage('') }}>取消</button>
        </div>
      </div>
    </div>}
  </div>
}

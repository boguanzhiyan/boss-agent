import { Icon, Tile } from './Aurora.js'
import { useEffect, useState, type CSSProperties } from 'react'
import type { InjectFace, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import { OwnerApiError, ownerErrorText } from './api.js'
import type { OwnerProductInjected } from './product-types.js'
import {
  badgeStyle,
  badgeToneStyle,
  boxedDetailsStyle,
  buttonStyle,
  cardStyle,
  cardDescriptionStyle,
  detailLabelStyle,
  detailValueStyle,
  emptyStyle,
  errorStyle,
  introStyle,
  modalCardStyle,
  modalCloseStyle,
  modalFootStyle,
  modalHeadStyle,
  modalHeadTitleStyle,
  modalMaskStyle,
  primaryButtonStyle,
  productStyle,
  productViewStyle,
  sectionTitleStyle,
  statusStyle,
  titleStyle,
  toolbarStyle,
  warnNoteStyle,
} from './product-styles.js'
import { setOwnerStatus } from './product-store.js'
import {
  SKILL_CATEGORIES,
  catalogVersion,
  skillCategory,
  skillDisplayName,
  skillMatchesSearch,
  skillShortDescription,
  type SkillCategoryFilter,
  type SkillCategoryId,
} from './skill-catalog.js'

export type OwnerSkillsPanelProps = PropsRuntime<'main'> & InjectFace<OwnerProductInjected>

interface SkillVersionView {
  readonly skillId: string
  readonly version: string
  readonly name: string
  readonly publisher: string
  readonly source: string
  readonly status: 'installed' | 'revoked'
  readonly contentSha256: string
  readonly installedBy: string
  readonly installedAt: string
  readonly requires: readonly string[]
  readonly displayName: string
  readonly description: string
  readonly tags: readonly string[]
  readonly specVersion?: string
}

interface SkillActivationView {
  readonly name: string
  readonly skillId: string
  readonly version: string
  readonly enabled: boolean
  readonly updatedBy: string
  readonly updatedAt: string
}

interface SkillSummary {
  readonly name: string
  readonly active: SkillActivationView | null
  readonly versions: readonly SkillVersionView[]
}

interface SkillManifestView {
  readonly skillId: string
  readonly name: string
  readonly version: string
  readonly publisher: string
  readonly description: string
  readonly displayName: string
  readonly license?: string
  readonly requires?: { readonly capabilities: readonly string[] }
  readonly specVersion?: string
  readonly tags?: readonly string[]
}

interface SkillInspection {
  readonly manifest: SkillManifestView
  readonly contentSha256: string
  readonly files: readonly { readonly path: string; readonly bytes: number }[]
  readonly excerpt: string
}

interface ImportArgSpec {
  readonly type: 'string' | 'enum'
  readonly pattern?: string
  readonly values?: readonly string[]
}

interface ImportSources {
  readonly localConfigured: boolean
  readonly repositories: readonly string[]
  readonly commandTemplates: readonly {
    readonly id: string
    readonly label: string
    readonly args: Readonly<Record<string, ImportArgSpec>>
  }[]
}

interface ImportPreview {
  readonly sourceKind: SkillSourceKind
  readonly sourceLabel: string
  readonly requestFingerprint: string
  readonly name: string
  readonly version: string
  readonly publisher: string
  readonly description: string
  readonly requires: readonly string[]
  readonly files: readonly string[]
  readonly contentDigest: string
  readonly securityScan?: { readonly policy: string; readonly maxSeverity: string; readonly findingsCount: number }
}

type SkillSourceKind = 'local' | 'github' | 'command'
type Dialog = 'detail' | 'import' | 'revoke' | null

interface ImportRequest {
  readonly sourceKind: SkillSourceKind
  readonly directory?: string
  readonly repository?: string
  readonly subdir?: string
  readonly templateId?: string
  readonly args?: Readonly<Record<string, string>>
}

interface ImportReview {
  readonly request: ImportRequest
  readonly preview: ImportPreview
}

type InspectState =
  | { readonly kind: 'idle' }
  | { readonly kind: 'loading' }
  | { readonly kind: 'ready'; readonly value: SkillInspection }
  | { readonly kind: 'error'; readonly code: string }

/**
 * 租户级技能管理页。运行时技能目录仍由 Harness 原生 SkillProvider 提供
 * （host-runtime.ts 的 boss-agent-owner-employees）；本页只消费 skill/* RPC 做治理，
 * 不修改员工技能配置或员工开关，也不另造技能执行器。
 */
export function OwnerSkillsPanel({ api, selectPanel }: OwnerSkillsPanelProps): JSX.Element {
  const [skills, setSkills] = useState<readonly SkillSummary[]>([])
  const [loaded, setLoaded] = useState(false)
  const [listError, setListError] = useState('')
  const [selectedName, setSelectedName] = useState<string | null>(null)
  const [selectedVersion, setSelectedVersion] = useState<string | null>(null)
  const [inspect, setInspect] = useState<InspectState>({ kind: 'idle' })
  const [skillState, setSkillState] = useState('')
  const [filter, setFilter] = useState('')
  const [category, setCategory] = useState<SkillCategoryFilter>('all')
  const [dialog, setDialog] = useState<Dialog>(null)
  const [dialogError, setDialogError] = useState('')
  const [busy, setBusy] = useState(false)
  const [sources, setSources] = useState<ImportSources>({
    localConfigured: false, repositories: [], commandTemplates: [],
  })
  const [sourceKind, setSourceKind] = useState<SkillSourceKind>('local')
  const [directory, setDirectory] = useState('')
  const [repository, setRepository] = useState('')
  const [subdir, setSubdir] = useState('')
  const [templateId, setTemplateId] = useState('')
  const [templateArgs, setTemplateArgs] = useState<Record<string, string>>({})
  const [review, setReview] = useState<ImportReview | null>(null)

  const refresh = async (): Promise<void> => {
    try {
      const value = await api.request<SkillSummary[]>('skill/list')
      setSkills(value)
      setListError('')
    } catch (cause) {
      setListError(ownerErrorText(cause, '没有读取到技能列表'))
    } finally {
      setLoaded(true)
    }
  }

  useEffect(() => { void refresh() }, [])

  const selected = skills.find(skill => skill.name === selectedName) ?? null
  const categoryCounts = new Map<SkillCategoryId, number>()
  for (const skill of skills) {
    const id = skillCategory(skill)
    categoryCounts.set(id, (categoryCounts.get(id) ?? 0) + 1)
  }
  const visible = skills.filter(skill =>
    (category === 'all' || skillCategory(skill) === category)
    && (!skillState || (skill.active?.enabled === true ? 'on' : 'off') === skillState)
    && skillMatchesSearch(skill, filter),
  )
  const clearFilters = (): void => {
    setSkillState('')
    setFilter('')
    setCategory('all')
  }
  const hasFilters = skillState !== '' || filter !== '' || category !== 'all'
  const activeTemplate = sources.commandTemplates.find(template => template.id === templateId) ?? null

  const openDetail = async (name: string, version?: string): Promise<void> => {
    setSelectedName(name)
    setSelectedVersion(version ?? null)
    setInspect({ kind: 'loading' })
    setDialog('detail')
    try {
      const value = await api.request<SkillInspection>('skill/inspect',
        version === undefined ? { name } : { name, version })
      setInspect({ kind: 'ready', value })
    } catch (cause) {
      const code = cause instanceof OwnerApiError ? cause.code : 'skill-inspect-failed'
      setInspect({ kind: 'error', code })
    }
  }

  const operate = async (label: string, action: () => Promise<void>): Promise<void> => {
    if (busy) return
    setBusy(true)
    try {
      await action()
      await refresh()
      setOwnerStatus(`${label}已完成`)
      if (selectedName !== null) await openDetail(selectedName, selectedVersion ?? undefined)
    } catch (cause) {
      setOwnerStatus(`${label}没有完成：${skillError(cause)}`)
    } finally {
      setBusy(false)
    }
  }

  const openImport = async (): Promise<void> => {
    setDialogError('')
    setReview(null)
    setDialog('import')
    try {
      const value = await api.request<ImportSources>('skill/import-sources')
      setSources(value)
      if (!value.localConfigured && sourceKind === 'local') {
        setSourceKind(value.repositories.length > 0 ? 'github'
          : value.commandTemplates.length > 0 ? 'command' : 'local')
      }
      const nextTemplate = value.commandTemplates[0]?.id ?? ''
      setTemplateId(nextTemplate)
      setTemplateArgs(Object.fromEntries(Object.entries(
        value.commandTemplates.find(template => template.id === nextTemplate)?.args ?? {},
      ).map(([key]) => [key, ''])))
    } catch (cause) {
      setDialogError(skillError(cause))
    }
  }

  const importRequest = (): ImportRequest => {
    if (sourceKind === 'local') return { sourceKind, directory: directory.trim() }
    if (sourceKind === 'github') {
      return {
        sourceKind,
        repository: repository.trim(),
        ...subdir.trim() === '' ? {} : { subdir: subdir.trim() },
      }
    }
    return { sourceKind, templateId, args: { ...templateArgs } }
  }

  const previewImport = async (): Promise<void> => {
    if (busy) return
    const request = importRequest()
    if (request.sourceKind === 'local' && (request.directory === undefined || request.directory === '')) {
      setDialogError('请填写技能包所在的相对目录')
      return
    }
    if (request.sourceKind === 'github' && (request.repository === undefined || request.repository === '')) {
      setDialogError('请填写白名单内的 HTTPS 或 SSH 仓库地址')
      return
    }
    if (request.sourceKind === 'command' && (request.templateId === undefined || request.templateId === '')) {
      setDialogError('请选择管理员预配置的命令模板')
      return
    }
    setBusy(true)
    setDialogError('')
    try {
      const preview = await api.request<ImportPreview>('skill/import-preview', { ...request })
      setReview({ request, preview })
    } catch (cause) {
      setDialogError(skillError(cause))
    } finally {
      setBusy(false)
    }
  }

  const confirmImport = async (): Promise<void> => {
    if (busy || review === null) return
    setBusy(true)
    setDialogError('')
    try {
      const challenge = await api.request<{ confirmation: { confirmationId: string }; nonce: string }>(
        'confirmation/request', {
          action: 'skill.import',
          resourceId: review.preview.requestFingerprint,
          resourceVersion: 1,
          params: {
            previewDigest: review.preview.contentDigest,
            requestFingerprint: review.preview.requestFingerprint,
          },
        },
      )
      await api.request('confirmation/approve', {
        confirmationId: challenge.confirmation.confirmationId, nonce: challenge.nonce,
      })
      const installed = await api.request<{ name: string; version: string }>('skill/import', {
        ...review.request,
        previewDigest: review.preview.contentDigest,
        requestFingerprint: review.preview.requestFingerprint,
        confirmationId: challenge.confirmation.confirmationId,
        nonce: challenge.nonce,
      })
      setDialog(null)
      setReview(null)
      setDirectory('')
      setRepository('')
      setSubdir('')
      setTemplateArgs({})
      await refresh()
      await openDetail(installed.name, installed.version)
      setOwnerStatus(`已导入 ${installed.name} ${installed.version}，并设为租户当前版本。员工还需在 AI 专家页授权。`)
    } catch (cause) {
      setDialogError(skillError(cause))
    } finally {
      setBusy(false)
    }
  }

  const revokeSkill = async (): Promise<void> => {
    if (selected === null || selected.active === null) return
    setBusy(true)
    try {
      await api.request('skill/revoke', { skillId: selected.active.skillId })
      setDialog(null)
      setDialogError('')
      setSelectedName(null)
      setInspect({ kind: 'idle' })
      await refresh()
      setOwnerStatus(`已撤销 ${selected.name} 的全部版本；旧会话在下一步取技能时也会失效。`)
    } catch (cause) {
      setDialogError(skillError(cause))
    } finally {
      setBusy(false)
    }
  }

  const activeCount = skills.filter(skill => skill.active?.enabled === true).length
  const disabledCount = skills.filter(skill => skill.active?.enabled === false).length

  return (
    <div data-aurora-page="OwnerSkillsPanels" style={productStyle} data-boss-agent-owner-panel="skills">
      <div style={productViewStyle}>
        <header style={{ ...headerLayout, marginBottom: 18 }}>
          <div>
            <h1 style={titleStyle}>技能管理</h1>
            <p style={introStyle}>管理租户已安装的技能包、激活版本与启停状态。员工能否使用技能，还需在 AI 专家页单独授权。</p>
          </div>
          <button type="button" style={primaryButtonStyle} disabled={busy}
            onClick={() => { void openImport() }}><Icon n="plus" size={16} /> 导入技能</button>
        </header>
        <p className="ai-count" style={statusStyle}>
          已安装 {skills.length} · 启用中 {activeCount} · 已停用 {disabledCount}
          <span style={{ marginLeft: 12, color: 'var(--boss-agent-owner-shell-muted)' }}>
            技能正文仍由 Harness 原生技能注册表提供给获得授权的员工
          </span>
        </p>
        {listError !== '' && <p role="alert" style={errorStyle}>{listError}</p>}
        <section style={{ minWidth: 0, display: 'grid', gridTemplateColumns: 'minmax(0,1fr)', gap: 10, alignContent: 'start' }} aria-label="已安装技能">
          <div style={{ display: 'grid', gap: 10 }}>
            <div className="ai-filters" style={toolbarStyle}>
              <label className="ai-search"><Icon n="search" /><input aria-label="搜索技能" placeholder="搜索中文名称、用途、标签或发布者" value={filter}
                onChange={event => setFilter(event.target.value)}
                style={{ ...searchStyle, flex: 1, minWidth: 0 }} /></label>
              <select aria-label="技能状态" value={skillState} onChange={e => setSkillState(e.target.value)}>
                <option value="">全部状态</option><option value="on">已启用</option><option value="off">已停用</option>
              </select>
              {hasFilters && <button type="button" style={buttonStyle} onClick={clearFilters}>清除筛选</button>}
            </div>
            <div role="group" aria-label="按分类筛选技能" style={toolbarStyle}>
              <button type="button" aria-pressed={category === 'all'}
                onClick={() => setCategory('all')}
                style={categoryFilterStyle(category === 'all')}>
                全部 <span style={categoryCountStyle}>{skills.length}</span>
              </button>
              {SKILL_CATEGORIES.filter(item => (categoryCounts.get(item.id) ?? 0) > 0).map(item => (
                <button key={item.id} type="button" aria-pressed={category === item.id}
                  onClick={() => setCategory(item.id)}
                  style={categoryFilterStyle(category === item.id)}>
                  {item.label} <span style={categoryCountStyle}>{categoryCounts.get(item.id)}</span>
                </button>
              ))}
            </div>
          </div>
          {loaded && skills.length === 0 && <div style={emptyStyle}>
            <strong>还没有已安装的技能</strong>
            <span style={{ color: 'var(--boss-agent-owner-shell-muted)', fontSize: 12 }}>内置技能会在启动时自动播种；也可以从受控来源导入技能包。</span>
            <button type="button" style={primaryButtonStyle} onClick={() => { void openImport() }}>导入技能</button>
          </div>}
          {loaded && skills.length > 0 && visible.length === 0 && <div style={emptyStyle}>
            <strong>没有匹配的技能</strong>
            <span style={{ color: 'var(--boss-agent-owner-shell-muted)', fontSize: 12 }}>换个关键词，或清除分类与搜索条件。</span>
            <button type="button" style={buttonStyle} onClick={clearFilters}>清除筛选</button>
          </div>}
          {visible.length > 0 && <div className="ai-grid ai-skills" style={skillGridStyle} aria-label="技能卡片">
            {visible.map(skill => {
              const version = catalogVersion(skill)?.version ?? ''
              const categoryId = skillCategory(skill)
              const categoryLabel = SKILL_CATEGORIES.find(item => item.id === categoryId)?.label ?? '其他'
              const displayName = skillDisplayName(skill)
              const index = skills.indexOf(skill)
              return <button key={skill.name} type="button"
                onClick={() => { void openDetail(skill.name) }}
                aria-label={`查看技能 ${displayName}`}
                title={skill.name}
                style={{ ...cardStyle, ...skillCardStyle }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, alignItems: 'flex-start' }}>
                  <Tile n={['chat','book','box','folder','people','layers','doc'][index % 7] ?? 'doc'}
                    tone={['jade','amethyst','azure','rose'][index % 4] ?? 'jade'} />
                  <span style={{ ...badgeStyle, ...badgeTone(skill) }}>{skillBadge(skill)}</span>
                </div>
                <strong style={skillTitleStyle}>{displayName}</strong>
                <p style={{ ...cardDescriptionStyle, margin: 0 }}>{skillShortDescription(skill)}</p>
                <div style={skillCardFooterStyle}>
                  <span style={categoryChipStyle}>{categoryLabel}</span>
                  <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {version === '' ? '无版本' : `v${version}`} · {sourceLabel(skill)}
                  </span>
                </div>
              </button>
            })}
          </div>}
        </section>
      </div>
      {dialog === 'detail' && selected !== null && <div style={modalMaskStyle} role="presentation"
        onClick={() => setDialog(null)}>
        <div style={{ ...modalCardStyle, width: 'min(760px, 94vw)' }} role="dialog" aria-modal="true"
          aria-label={`技能详情 ${selected.name}`} onClick={event => event.stopPropagation()}>
          <div style={modalHeadStyle}>
            <h2 style={modalHeadTitleStyle}>{skillDisplayName(selected)}</h2>
            <button type="button" style={modalCloseStyle} aria-label="关闭技能详情"
              onClick={() => setDialog(null)}>×</button>
          </div>
          <div style={{ display: 'grid', gap: 12, paddingTop: 14 }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8 }}>
              <span style={{ fontSize: 12, color: 'var(--boss-agent-owner-shell-muted)' }}>技能详情</span>
              <span style={{ ...badgeStyle, ...badgeTone(selected) }}>{skillBadge(selected)}</span>
            </div>
            {inspect.kind === 'loading' && <p style={{ fontSize: 12, color: 'var(--boss-agent-owner-shell-muted)' }}>正在读取技能详情…</p>}
            {inspect.kind === 'error' && <div style={warnNoteStyle} role="alert">
              <strong>包不可用</strong>
              <p style={{ margin: '4px 0 0' }}>{skillError(new OwnerApiError(inspect.code))}</p>
              <p style={{ margin: '4px 0 0' }}>运行时不会加载这份技能；请联系发布方重新提供完整包。</p>
            </div>}
            {inspect.kind === 'ready' && <>
              <dl style={boxedDetailsStyle}>
                <dt style={detailLabelStyle}>名称</dt>
                <dd style={detailValueStyle}>{inspect.value.manifest.displayName || inspect.value.manifest.name}</dd>
                <dt style={detailLabelStyle}>技能标识</dt>
                <dd style={detailValueStyle}>{selected.name}</dd>
                <dt style={detailLabelStyle}>分类</dt>
                <dd style={detailValueStyle}>{SKILL_CATEGORIES.find(item => item.id === skillCategory(selected))?.label ?? '其他'}</dd>
                <dt style={detailLabelStyle}>发布者</dt>
                <dd style={detailValueStyle}>{inspect.value.manifest.publisher}</dd>
                <dt style={detailLabelStyle}>版本</dt>
                <dd style={detailValueStyle}>{inspect.value.manifest.version}</dd>
                <dt style={detailLabelStyle}>来源</dt>
                <dd style={detailValueStyle}>{sourceLabel(selected)}</dd>
                <dt style={detailLabelStyle}>能力依赖</dt>
                <dd style={detailValueStyle}>{inspect.value.manifest.requires?.capabilities.join('、') || '无'}</dd>
                <dt style={detailLabelStyle}>内容哈希</dt>
                <dd style={detailValueStyle} title={inspect.value.contentSha256}>{inspect.value.contentSha256.slice(0, 8)}…</dd>
              </dl>
              <p style={{ margin: 0, fontSize: 12, lineHeight: '18px', color: 'var(--boss-agent-owner-shell-ink2)' }}>
                {inspect.value.manifest.description}
              </p>
              <details>
                <summary style={{ cursor: 'pointer', fontSize: 12 }}>正文摘要与文件清单</summary>
                <pre style={excerptStyle}>{inspect.value.excerpt}</pre>
                <ul style={{ margin: '6px 0', paddingLeft: 18, fontSize: 11, color: 'var(--boss-agent-owner-shell-muted)' }}>
                  {inspect.value.files.map(file => <li key={file.path}>{file.path} · {file.bytes} 字节</li>)}
                </ul>
              </details>
            </>}
            <div style={{ borderTop: '1px solid var(--boss-agent-owner-shell-border)', paddingTop: 10, display: 'grid', gap: 8 }}>
              <strong style={{ fontSize: 12 }}>版本记录</strong>
              {selected.versions.filter(version => version.status === 'installed').map(version => (
                <div key={version.version} style={{ display: 'flex', justifyContent: 'space-between', gap: 8, alignItems: 'center', fontSize: 11 }}>
                  <button type="button" style={{ ...buttonStyle, border: 0, padding: 0, minHeight: 0 }}
                    disabled={busy}
                    onClick={() => { void openDetail(selected.name, version.version) }}>
                    v{version.version}{selected.active?.version === version.version ? ' · 当前激活' : ''}
                  </button>
                  {selected.active?.version !== version.version && <button type="button" style={buttonStyle}
                    disabled={busy || !selected.active}
                    onClick={() => { void operate('回滚', () => api.request('skill/rollback', {
                      name: selected.name, version: version.version,
                    })) }}>回滚到此版本</button>}
                </div>
              ))}
              <div style={{ ...toolbarStyle, marginTop: 4 }}>
                <button type="button" style={buttonStyle} disabled={busy || selected.active === null}
                  onClick={() => { void operate(selected.active?.enabled ? '停用' : '启用', () => api.request(
                    selected.active?.enabled ? 'skill/disable' : 'skill/enable', { name: selected.name },
                  )) }}>
                  {selected.active?.enabled ? '停用' : '启用'}
                </button>
                <button type="button" style={buttonStyle} disabled={busy || selected.active === null}
                  onClick={() => { setDialogError(''); setDialog('revoke') }}>撤销技能</button>
                <button type="button" style={buttonStyle}
                  onClick={() => selectPanel('owner-experts')}>去 AI 专家页授权</button>
              </div>
            </div>
          </div>
          <div style={modalFootStyle}>
            <button type="button" style={buttonStyle} onClick={() => setDialog(null)}>关闭</button>
          </div>
        </div>
      </div>}
      {dialog === 'import' && <div style={modalMaskStyle} role="presentation">
        <div style={modalCardStyle} role="dialog" aria-modal="true" aria-label="导入技能">
          <div style={modalHeadStyle}>
            <h2 style={modalHeadTitleStyle}>导入技能包</h2>
            <button type="button" style={modalCloseStyle} disabled={busy} aria-label="关闭"
              onClick={() => setDialog(null)}>×</button>
          </div>
          {review === null ? <div style={{ display: 'grid', gap: 10, paddingTop: 14 }}>
            <p style={{ margin: 0, fontSize: 12, lineHeight: '18px' }}>
              从服务端配置的受控来源导入。导入后默认激活租户级技能版本，但员工仍不可见，需到 AI 专家页单独授权。
            </p>
            <label style={{ display: 'grid', gap: 5, fontSize: 12 }}>
              导入来源
              <select aria-label="导入来源" value={sourceKind} disabled={busy}
                onChange={event => { setSourceKind(event.target.value as SkillSourceKind); setDialogError('') }}
                style={inputStyle}>
                <option value="local" disabled={!sources.localConfigured}>本地白名单目录</option>
                <option value="github" disabled={sources.repositories.length === 0}>GitHub 仓库</option>
                <option value="command" disabled={sources.commandTemplates.length === 0}>命令模板</option>
              </select>
            </label>
            {sourceKind === 'local' && <label style={{ display: 'grid', gap: 5, fontSize: 12 }}>
              技能包相对目录
              <input aria-label="技能包相对目录" value={directory} disabled={busy}
                onChange={event => setDirectory(event.target.value)}
                placeholder="例如 boss-agent-ontology-generation/1.0.0" style={inputStyle} />
            </label>}
            {sourceKind === 'github' && <>
              <label style={{ display: 'grid', gap: 5, fontSize: 12 }}>
                GitHub 仓库
                <input aria-label="GitHub 仓库" value={repository} disabled={busy}
                  onChange={event => setRepository(event.target.value)}
                  placeholder={`例如 ${sources.repositories[0] ?? 'owner/repo'}`} style={inputStyle} />
              </label>
              <p style={{ margin: 0, fontSize: 11, color: 'var(--boss-agent-owner-shell-muted)' }}>
                允许仓库：{sources.repositories.join('、') || '未配置'}
              </p>
              <label style={{ display: 'grid', gap: 5, fontSize: 12 }}>
                仓库内子目录（可选）
                <input aria-label="仓库内子目录" value={subdir} disabled={busy}
                  onChange={event => setSubdir(event.target.value)}
                  placeholder="例如 skills/general" style={inputStyle} />
              </label>
            </>}
            {sourceKind === 'command' && <>
              {sources.commandTemplates.length === 0
                ? <p style={{ margin: 0, fontSize: 12, color: 'var(--boss-agent-owner-shell-muted)' }}>
                    暂无可用命令模板，请联系管理员在服务端配置。
                  </p>
                : <label style={{ display: 'grid', gap: 5, fontSize: 12 }}>
                    命令模板
                    <select aria-label="命令模板" value={templateId} disabled={busy}
                      onChange={event => {
                        const next = event.target.value
                        setTemplateId(next)
                        setTemplateArgs(Object.fromEntries(Object.entries(
                          sources.commandTemplates.find(template => template.id === next)?.args ?? {},
                        ).map(([key]) => [key, ''])))
                      }} style={inputStyle}>
                      {sources.commandTemplates.map(template => (
                        <option key={template.id} value={template.id}>{template.label}</option>
                      ))}
                    </select>
                  </label>}
              {(activeTemplate === null ? [] : Object.entries(activeTemplate.args)).map(([key, spec]) => (
                <label key={key} style={{ display: 'grid', gap: 5, fontSize: 12 }}>
                  {key}{spec.type === 'enum' ? `（${spec.values?.join(' / ') ?? '可选值'}）` : ''}
                  {spec.type === 'enum'
                    ? <select aria-label={key} value={templateArgs[key] ?? ''} disabled={busy}
                        onChange={event => setTemplateArgs(current => ({ ...current, [key]: event.target.value }))}
                        style={inputStyle}>
                        <option value="">请选择</option>
                        {(spec.values ?? []).map(value => <option key={value} value={value}>{value}</option>)}
                      </select>
                    : <input aria-label={key} value={templateArgs[key] ?? ''} disabled={busy}
                        onChange={event => setTemplateArgs(current => ({ ...current, [key]: event.target.value }))}
                        style={inputStyle} />}
                </label>
              ))}
            </>}
            <p style={warnNoteStyle}>系统会在安装前完成安全检测，并校验清单、哈希与能力依赖；不执行仓库脚本，也不接受前端任意命令。</p>
            {dialogError !== '' && <p role="alert" style={errorStyle}>{dialogError}</p>}
            <div style={modalFootStyle}>
              <button type="button" style={buttonStyle} disabled={busy} onClick={() => setDialog(null)}>取消</button>
              <button type="button" style={primaryButtonStyle} disabled={busy || !sourceAvailable(sourceKind, sources)}
                onClick={() => { void previewImport() }}>预览并确认</button>
            </div>
          </div> : <div style={{ display: 'grid', gap: 10, paddingTop: 14 }}>
            <h3 style={{ margin: 0, fontSize: 14, lineHeight: '20px', fontWeight: 600 }}>导入前确认</h3>
            <dl style={boxedDetailsStyle}>
              <dt style={detailLabelStyle}>来源</dt>
              <dd style={detailValueStyle}>{review.preview.sourceLabel}</dd>
              <dt style={detailLabelStyle}>技能</dt>
              <dd style={detailValueStyle}>{review.preview.name} v{review.preview.version}</dd>
              <dt style={detailLabelStyle}>发布者</dt>
              <dd style={detailValueStyle}>{review.preview.publisher}</dd>
              <dt style={detailLabelStyle}>清单摘要</dt>
              <dd style={detailValueStyle}>{review.preview.description}</dd>
              <dt style={detailLabelStyle}>能力依赖</dt>
              <dd style={detailValueStyle}>{review.preview.requires.join('、') || '无'}</dd>
              <dt style={detailLabelStyle}>安全检测</dt>
              <dd style={detailValueStyle}>
                {review.preview.securityScan
                  ? `通过（策略 ${review.preview.securityScan.policy}，最高风险 ${review.preview.securityScan.maxSeverity}，发现 ${review.preview.securityScan.findingsCount} 项）`
                  : '未配置扫描器，已阻止导入'}
              </dd>
            </dl>
            <p style={{ margin: 0, fontSize: 11, color: 'var(--boss-agent-owner-shell-muted)' }}>
              文件内容：{review.preview.files.join('、') || '无'}
            </p>
            <p style={warnNoteStyle}>确认后会再次扫描并校验来源内容是否变化，然后复用同一套清单、哈希、能力检查与安装审计。租户级激活不等于员工可见，请到 AI 专家页授权。</p>
            {dialogError !== '' && <p role="alert" style={errorStyle}>{dialogError}</p>}
            <div style={modalFootStyle}>
              <button type="button" style={buttonStyle} disabled={busy}
                onClick={() => { setReview(null); setDialogError('') }}>返回修改</button>
              <button type="button" style={primaryButtonStyle} disabled={busy}
                onClick={() => { void confirmImport() }}>确认导入</button>
            </div>
          </div>}
        </div>
      </div>}
      {dialog === 'revoke' && selected !== null && <div style={modalMaskStyle} role="presentation">
        <div style={modalCardStyle} role="dialog" aria-modal="true" aria-label="撤销技能">
          <div style={modalHeadStyle}>
            <h2 style={modalHeadTitleStyle}>撤销技能</h2>
            <button type="button" style={modalCloseStyle} disabled={busy} aria-label="关闭"
              onClick={() => setDialog(null)}>×</button>
          </div>
          <div style={{ display: 'grid', gap: 10, paddingTop: 14 }}>
            <p style={{ margin: 0, fontSize: 12, lineHeight: '18px' }}>
              将撤销「{selected.name}」的全部版本：{selected.versions.filter(v => v.status === 'installed').map(v => `v${v.version}`).join('、')}。
            </p>
            <p style={warnNoteStyle}>此操作不可恢复；激活记录会删除，正在进行的会话在下一步取技能时也会失效。需要恢复只能重新导入。</p>
            {dialogError !== '' && <p role="alert" style={errorStyle}>{dialogError}</p>}
            <div style={modalFootStyle}>
              <button type="button" style={buttonStyle} disabled={busy} onClick={() => setDialog(null)}>取消</button>
              <button type="button" style={primaryButtonStyle} disabled={busy}
                onClick={() => { void revokeSkill() }}>撤销全部版本</button>
            </div>
          </div>
        </div>
      </div>}
    </div>
  )
}

const headerLayout: CSSProperties = { display: 'flex', flexWrap: 'wrap', justifyContent: 'space-between', alignItems: 'flex-start', gap: 20 }
const searchStyle: CSSProperties = {
  minHeight: 34, borderRadius: 8, border: '1px solid var(--boss-agent-owner-shell-border)',
  padding: '0 10px', fontSize: 12, color: 'var(--boss-agent-owner-shell-ink)',
  background: 'var(--boss-agent-owner-shell-surface)',
}
const skillGridStyle: CSSProperties = {
  display: 'grid',
  gridTemplateColumns: 'repeat(auto-fill, minmax(245px, 1fr))',
  gap: 12,
  maxWidth: 1180,
  alignContent: 'start',
}
const skillCardStyle: CSSProperties = {
  minHeight: 150,
  minWidth: 0,
  padding: 14,
  gap: 9,
  textAlign: 'left',
  cursor: 'pointer',
}
const skillTitleStyle: CSSProperties = {
  minWidth: 0,
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  whiteSpace: 'nowrap',
  fontSize: 14,
  lineHeight: '20px',
}
const skillCardFooterStyle: CSSProperties = {
  marginTop: 'auto',
  display: 'flex',
  justifyContent: 'space-between',
  alignItems: 'center',
  gap: 8,
  fontSize: 10,
  color: 'var(--boss-agent-owner-shell-muted)',
}
const categoryChipStyle: CSSProperties = {
  flex: 'none',
  borderRadius: 10,
  padding: '2px 7px',
  background: 'var(--boss-agent-owner-shell-subtle)',
  border: '1px solid var(--boss-agent-owner-shell-border)',
  color: 'var(--boss-agent-owner-shell-ink2)',
}
const categoryCountStyle: CSSProperties = {
  marginLeft: 3,
  fontVariantNumeric: 'tabular-nums',
  color: 'var(--boss-agent-owner-shell-muted)',
}

function categoryFilterStyle(active: boolean): CSSProperties {
  return {
    ...buttonStyle,
    minHeight: 30,
    padding: '0 10px',
    fontSize: 11,
    ...(active ? {
      color: 'var(--boss-agent-owner-shell-ink)',
      background: 'var(--boss-agent-owner-shell-surface)',
      borderColor: 'var(--boss-agent-owner-shell-ink2)',
      fontWeight: 600,
    } : {}),
  }
}
const excerptStyle: CSSProperties = {
  margin: '8px 0', maxHeight: 180, overflow: 'auto', padding: 10, borderRadius: 8,
  background: 'var(--boss-agent-owner-shell-subtle)', fontSize: 11, lineHeight: '17px', whiteSpace: 'pre-wrap',
  color: 'var(--boss-agent-owner-shell-ink2)',
}
const inputStyle: CSSProperties = {
  minHeight: 36, borderRadius: 8, border: '1px solid var(--boss-agent-owner-shell-border)',
  padding: '0 10px', fontSize: 12, color: 'var(--boss-agent-owner-shell-ink)',
  background: 'var(--boss-agent-owner-shell-surface)',
}

function sourceAvailable(kind: SkillSourceKind, sources: ImportSources): boolean {
  if (kind === 'local') return sources.localConfigured
  if (kind === 'github') return sources.repositories.length > 0
  return sources.commandTemplates.length > 0
}

function badgeTone(skill: SkillSummary): CSSProperties {
  if (skill.active === null) return badgeToneStyle.draft
  return skill.active.enabled ? badgeToneStyle.enabled : badgeToneStyle.disabled
}

function skillBadge(skill: SkillSummary): string {
  if (skill.active === null) return '未激活'
  return skill.active.enabled ? '启用中' : '已停用'
}

function sourceLabel(skill: SkillSummary): string {
  const source = skill.active
    ? skill.versions.find(version => version.version === skill.active?.version)?.source
    : skill.versions[0]?.source
  if (source === 'builtin') return '内置'
  if (source === 'imported') return '导入'
  if (source === 'market') return '市场'
  return source ?? '未知'
}

/** 错误码到人话；保留原始码作为排查线索，并给出下一步。 */
export function skillError(cause: unknown): string {
  const code = cause instanceof OwnerApiError ? cause.code : ownerErrorText(cause, 'owner-request-failed')
  if (code === 'skill-name-conflict') return '已有同名技能，不能覆盖。请先撤销旧技能再导入（skill-name-conflict）。'
  if (code.startsWith('skill-capability-required:')) {
    const capability = code.slice('skill-capability-required:'.length)
    return `当前租户缺少能力 ${capability}，无法安装。请先开通该能力。`
  }
  if (['skill-import-disabled', 'skill-directory-invalid', 'skill-path-invalid'].includes(code)) {
    return '导入目录未配置或路径不在白名单内。请管理员配置 BOSS_AGENT_SKILL_IMPORT_DIR，并使用其下的相对路径。'
  }
  if (code === 'skill-repository-denied') {
    return '这个 GitHub 仓库不在服务端白名单内。请联系管理员添加 owner/repo 后重试。'
  }
  if (code === 'skill-command-template-denied') {
    return '该命令模板未配置或已停用。请联系管理员在服务端配置模板后重试。'
  }
  if (code === 'skill-command-arg-invalid') {
    return '命令模板参数不符合白名单。请选择允许的参数值后重试。'
  }
  if (code === 'skill-command-failed' || code === 'skill-command-timeout') {
    return '受控命令没有成功生成技能包。请联系管理员检查模板与超时配置后重试。'
  }
  if (code === 'skill-output-limit-exceeded') {
    return '受控命令输出超过上限，已停止。请管理员提高输出上限或缩小生成内容。'
  }
  if (code === 'skill-security-scan-unavailable') {
    return '安全检测服务不可用，已阻止安装。请管理员检查 BOSS_AGENT_SKILL_SECURITY_SCANNER 指向的程序。'
  }
  if (code === 'skill-security-scan-invalid') {
    return '安全检测结果无法识别，已阻止安装。请管理员检查扫描器版本与输出格式后重新预览。'
  }
  if (code === 'skill-security-scan-timeout' || code === 'skill-security-scan-output-limit-exceeded') {
    return '安全检测超时或输出超限，已阻止安装。请管理员调整检测超时/输出上限后重新预览。'
  }
  if (code === 'skill-security-risk-detected') {
    return '安全检测未通过，已阻止安装。请更换来源版本或联系发布方处理后再重新预览。'
  }
  if (code === 'skill-preview-stale' || code === 'confirmation-snapshot-mismatch') {
    return '预览后来源或确认信息发生变化。请返回修改并重新预览，不要继续使用旧确认卡。'
  }
  if (code === 'confirmation-required') {
    return '导入需要先批准确认卡。请重新完成预览与确认步骤。'
  }
  if (['skill-integrity-invalid', 'skill-package-write-corrupt', 'skill-manifest-invalid'].includes(code)) {
    return '技能包校验未通过。请联系发布方重新提供完整包，不要手动改动包内容。'
  }
  if (['skill-not-installed', 'skill-activation-not-found', 'skill-version-not-installed'].includes(code)) {
    return '技能未安装或没有激活版本。请刷新列表或重新导入。'
  }
  const detail = cause instanceof OwnerApiError ? cause.detail : undefined
  return detail !== undefined && detail !== '' ? detail : `操作失败（${code}）。请稍后重试。`
}

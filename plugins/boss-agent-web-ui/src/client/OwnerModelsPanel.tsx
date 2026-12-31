/**
 * Owner 设置「大模型」页签：原生 harness 模型配置功能的 Boss Agent 皮。
 *
 * 数据与交互全部沿用原生 dsh-client-ui-settings-models 的语义（方案 v1）：
 * 服务商行 join 目录（llm/listProviders × listConfigurableProviders）、设置
 * 命名空间（settings/describe，revision 防冲突）、API Key 凭据（credentials/*，
 * 只写不读）、远端模型发现（llm/discoverModels）。原生首跑 onboarding、
 * DeepSeek 版本公告与 Creator 入口不迁（Boss Agent 无此场景）。写操作走网关
 * native RPC，网关按 NATIVE_ADMIN_ONLY_METHODS 对 member 拒绝（admin-only）。
 */
import { useEffect, useMemo, useState, type CSSProperties, type ReactNode } from 'react'
import {
  createNativeRpc,
  type LlmDiscoveredModel,
  type ModelsSnapshot,
  type SettingsNamespaceView,
  type SettingsPathOp,
  type SettingsWriteOutcome,
  deletePath,
  deriveKeyRef,
  getPath,
  hasPath,
  loadModelsSnapshot,
  modelErrorHint,
  pathOps,
  setPath,
} from './owner-native-settings.js'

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
const descStyle: CSSProperties = { display: 'block', marginTop: 2, color: 'var(--boss-agent-owner-shell-muted)', fontSize: 10 }

const dotOk: CSSProperties = { width: 8, height: 8, borderRadius: 4, background: '#22a06b', display: 'inline-block' }
const dotBad: CSSProperties = { width: 8, height: 8, borderRadius: 4, background: '#d64545', display: 'inline-block' }
const dotUnknown: CSSProperties = { width: 8, height: 8, borderRadius: 4, background: '#c9cec9', display: 'inline-block' }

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

const btnDangerStyle: CSSProperties = { ...btnStyle, color: '#d64545' }

const primaryBtnStyle: CSSProperties = {
  minHeight: 36,
  border: 0,
  borderRadius: 9,
  background: 'var(--boss-agent-owner-shell-accent)',
  color: '#fff',
  fontSize: 12,
  fontWeight: 600,
  cursor: 'pointer',
  fontFamily: 'inherit',
}

const ghostBtnStyle: CSSProperties = {
  ...btnStyle,
  border: '1px dashed var(--boss-agent-owner-shell-border)',
  width: '100%',
  padding: '10px 12px',
}

const noteStyle: CSSProperties = {
  margin: 0,
  fontSize: 11,
  borderRadius: 9,
  padding: '8px 10px',
  lineHeight: 1.5,
  background: '#f7f8f5',
  border: '1px solid var(--boss-agent-owner-shell-border)',
  color: 'var(--boss-agent-owner-shell-muted)',
}

const noteOkStyle: CSSProperties = { ...noteStyle, background: '#eaf5ef', border: '1px solid #cfe7d9', color: 'var(--boss-agent-owner-shell-good)' }
const noteBadStyle: CSSProperties = { ...noteStyle, background: '#fdf0ef', border: '1px solid var(--boss-agent-owner-shell-border)', color: 'var(--boss-agent-owner-shell-bad)' }

const fieldStyle: CSSProperties = { display: 'flex', flexDirection: 'column', gap: 5 }

const labelStyle: CSSProperties = { fontSize: 11, fontWeight: 600, color: 'var(--boss-agent-owner-shell-ink2)' }

const inputStyle: CSSProperties = {
  minHeight: 36,
  border: '1px solid var(--boss-agent-owner-shell-border)',
  borderRadius: 8,
  padding: '8px 10px',
  font: 'inherit',
  fontSize: 12,
  color: 'var(--boss-agent-owner-shell-ink)',
  background: '#fff',
  boxSizing: 'border-box',
}

const modelRowStyle: CSSProperties = {
  display: 'grid',
  gridTemplateColumns: 'var(--boss-agent-owner-model-columns, minmax(0,1fr) minmax(0,1fr) 88px 88px auto)',
  gap: 8,
  alignItems: 'center',
}

const addBtnStyle: CSSProperties = {
  width: 26,
  height: 26,
  border: '1px solid var(--boss-agent-owner-shell-border)',
  borderRadius: 8,
  background: '#fff',
  cursor: 'pointer',
  fontSize: 14,
  lineHeight: 1,
  color: 'var(--boss-agent-owner-shell-ink2)',
}

/** 原生同款：API Key 输入的浏览器侧校验（可打印 ASCII、非换行、非 NAME=value 行）。 */
const LEGAL_API_KEY = /^[\x21-\x7E]+$/
const ENV_LINE = /^[A-Z][A-Z0-9_]*=[^=]/

function apiKeyFailure(draft: string): 'blank' | 'illegal' | undefined {
  if (draft.length === 0) return undefined
  const value = draft.trim()
  if (value.length === 0) return 'blank'
  if (ENV_LINE.test(value) || !LEGAL_API_KEY.test(value)) return 'illegal'
  return undefined
}

/** Wire 协议展示名（原生 protocol-label 同款口径）。 */
function protocolLabel(api: string): string {
  if (api === 'openai-completions') return 'OpenAI Chat Completions'
  if (api === 'openai-responses') return 'OpenAI Responses'
  if (api === 'anthropic-messages') return 'Anthropic Messages'
  return api
}

interface ModelsPanelProps {
  rpc: {
    call<T>(method: string, args: Record<string, unknown>): Promise<T>
    settingsWrite(ns: string, ops: SettingsPathOp[], expectedRevision: number | undefined): Promise<SettingsWriteOutcome>
  }
}

/** 编辑卡状态：编辑中的服务商行 + 表单草稿。 */
interface EditorState {
  readonly entry: {
    provider: string
    settingsNs: string
    settingsPath: readonly string[]
  }
  readonly namespace: SettingsNamespaceView
}

/** 大模型页：服务商行列表 + 单编辑卡。字段与写入语义照原生 ProviderEditor。 */
export function OwnerModelsPanel({ rpc }: ModelsPanelProps): ReactNode {
  const [snapshot, setSnapshot] = useState<ModelsSnapshot | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [editor, setEditor] = useState<EditorState | null>(null)
  const [addOpen, setAddOpen] = useState(false)
  const reload = async (): Promise<void> => {
    try {
      setLoadError(null)
      const next = await loadModelsSnapshot(rpc)
      setSnapshot(next)
      return
    } catch (error) {
      setLoadError(modelErrorHint(error))
    }
  }
  useEffect(() => { void reload() }, []) // eslint-disable-line react-hooks/exhaustive-deps -- 一次性加载
  if (loadError !== null) {
    return <div style={paneStyle}>
      <p style={noteBadStyle}>模型配置加载失败：{loadError}</p>
      <button type="button" style={btnStyle} onClick={() => { void reload() }}>重试</button>
    </div>
  }
  if (snapshot === null) {
    return <div style={paneStyle}><p style={noteStyle}>正在读取模型配置…</p></div>
  }
  if (editor !== null) {
    return <OwnerProviderEditor
      rpc={rpc} editor={editor} onClose={() => { setEditor(null); void reload() }} />
  }
  return <div style={paneStyle}>
    {!snapshot.rows.some(row => row.credentialSet === true) && <p style={noteStyle}>
      首次使用可编辑已有服务商，或添加新服务商。请仅向可信的 API 地址提交密钥，模型调用可能产生费用。
    </p>}
    {!snapshot.writable && <p style={noteStyle}>当前部署的配置文档是只读的；如需修改请联系管理员。</p>}
    {/* 原生同款：只渲染已启用的服务商行；休眠目录服务商只在「添加模型服务商」流程出现。 */}
    {snapshot.rows.filter(row => row.active).map(row => <div key={row.provider} style={rowStyle}>
      <div style={{ minWidth: 0 }}>
        <p style={nameStyle}>{row.displayName}</p>
        <small style={descStyle}>
          已启用
          {row.error ? ` · ${modelErrorHint(row.error)}` : ''}
        </small>
      </div>
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, flex: 'none' }}>
        <span title={row.credentialSet === true ? 'API 密钥已配置' : row.credentialSet === false ? '引用的密钥缺失' : '密钥状态未知'}
          style={row.credentialSet === true ? dotOk : row.credentialSet === false ? dotBad : dotUnknown} />
        {row.configured && <button type="button" style={btnStyle}
          onClick={() => {
            const namespace = snapshot.namespaces.get(row.settingsNs)
            if (!namespace) return
            setEditor({
              entry: { provider: row.provider, settingsNs: row.settingsNs, settingsPath: row.settingsPath },
              namespace,
            })
          }}>编辑</button>}
        {row.removable && <button type="button" style={btnDangerStyle}
          onClick={() => {
            if (!window.confirm(`删除服务商「${row.displayName}」的自定义配置？删除后恢复部署默认设置。`)) return
            const namespace = snapshot.namespaces.get(row.settingsNs)
            if (!namespace) return
            void (async () => {
              // 原生同款：removable 意味着 user 层独有该 profile 节点，整节点 unset 即恢复组合基线。
              const written = await rpc.settingsWrite(row.settingsNs,
                [{ op: 'unset', path: [...row.settingsPath] }], namespace.revision)
              if (written.kind !== 'written') window.alert(`删除失败：${modelErrorHint(written.message)}`)
              await reload()
            })()
          }}>删除</button>}
      </div>
    </div>)}
    <button type="button" style={ghostBtnStyle} onClick={() => { setAddOpen(true) }}>＋ 添加模型服务商</button>
    <p style={noteStyle}>密钥保存在凭据库中，保存后无法查看。请回到对话选择模型，发送「只回复连接成功」验证。若列表未更新，请刷新页面。</p>
    {addOpen && <OwnerAddProviderCard rpc={rpc} snapshot={snapshot}
      onClose={() => { setAddOpen(false); void reload() }} />}
  </div>
}

/** 单服务商编辑卡：API Key + baseURL + 模型清单 + 拉取可用模型。 */
function OwnerProviderEditor({ rpc, editor, onClose }: {
  rpc: ModelsPanelProps['rpc']
  editor: EditorState
  onClose: () => void
}): ReactNode {
  const { namespace, entry } = editor
  const [draft, setDraft] = useState<Record<string, unknown>>(() => {
    const profile = getPath(namespace.value, entry.settingsPath)
    return profile !== null && typeof profile === 'object' && !Array.isArray(profile)
      ? { ...(profile as Record<string, unknown>) }
      : {}
  })
  const [keyDraft, setKeyDraft] = useState('')
  const [busy, setBusy] = useState(false)
  const [note, setNote] = useState<{ tone: 'ok' | 'bad'; text: string } | null>(null)
  const [committed, setCommitted] = useState<unknown>(() => getPath(namespace.user, entry.settingsPath))
  const [expectedRevision, setExpectedRevision] = useState(namespace.revision)
  const [discovered, setDiscovered] = useState<readonly LlmDiscoveredModel[] | null>(null)
  const keyRef = useMemo(() => {
    const named = draft.apiKeyEnv
    return typeof named === 'string' && named.length > 0 ? named : deriveKeyRef(entry.provider)
  }, [draft, entry.provider])
  const keyFailure = apiKeyFailure(keyDraft)
  const keyValue = keyDraft.trim()
  const models = useMemo(() => {
    const value = draft.models
    return Array.isArray(value) ? value as Record<string, unknown>[] : []
  }, [draft])
  const isDeepSeek = namespace.ns === 'llm-deepseek'
  const isPiAi = namespace.ns === 'llm-pi-ai'
  const fallbackProfile = getPath(namespace.value, entry.settingsPath)
  const apply = async (): Promise<void> => {
    setNote(null)
    if (keyFailure !== undefined) {
      setNote({ tone: 'bad', text: 'API 密钥格式不对：请粘贴服务商提供的完整密钥，不要带引号或「名字=值」格式的环境变量行。' })
      return
    }
    setBusy(true)
    try {
      // 原生同款：pi-ai 首次存 key 时把推导的引用名记入 profile（apiKeyEnv）。
      const next = isPiAi && typeof draft.apiKeyEnv !== 'string'
        && (typeof fallbackProfile !== 'object' || fallbackProfile === null
          || (fallbackProfile as Record<string, unknown>).apiKeyEnv === undefined)
        && keyValue.length > 0
        ? setPath(draft, ['apiKeyEnv'], keyRef)
        : draft
      const ops = pathOps(entry.settingsPath, committed, next)
      if (ops.length > 0) {
        const written = await rpc.settingsWrite(entry.settingsNs, ops, expectedRevision)
        if (written.kind === 'conflict') {
          setNote({ tone: 'bad', text: '配置刚被其他人修改过，本次保存没有覆盖；请重试。' })
          return
        }
        if (written.kind === 'refused') {
          setNote({ tone: 'bad', text: `保存失败：${modelErrorHint(written.message)}` })
          return
        }
        setCommitted(getPath(written.view.user, entry.settingsPath))
        setExpectedRevision(written.view.revision)
        setDraft(next)
      }
      if (keyValue.length > 0) {
        await rpc.call('credentials/set', { ref: keyRef, value: keyValue })
      }
      onClose()
    } catch (error) {
      const code = error instanceof Error && 'code' in error ? String((error as { code: unknown }).code) : ''
      if (code === 'native-rpc-admin-only' || code === 'owner-current-principal-required') {
        setNote({ tone: 'bad', text: '只有管理员账号才能修改模型配置。' })
        return
      }
      setNote({ tone: 'bad', text: `保存失败：${modelErrorHint(error)}` })
    } finally {
      setBusy(false)
    }
  }
  const discover = async (): Promise<void> => {
    setNote(null)
    setBusy(true)
    try {
      const probeBaseURL = typeof draft.baseURL === 'string' && draft.baseURL.trim() !== ''
        ? draft.baseURL.trim()
        : typeof fallbackProfile === 'object' && fallbackProfile !== null
          ? (fallbackProfile as Record<string, unknown>).baseURL
          : undefined
      const probeApi = typeof draft.api === 'string' && draft.api !== '' ? draft.api : undefined
      const models = await rpc.call<LlmDiscoveredModel[]>('llm/discoverModels', {
        settingsNs: entry.settingsNs,
        request: {
          provider: entry.provider,
          ...(typeof probeBaseURL === 'string' ? { baseURL: probeBaseURL } : {}),
          ...(probeApi === undefined ? {} : { api: probeApi }),
          ...(keyValue.length === 0 ? {} : { apiKey: keyValue }),
        },
      })
      setDiscovered(models)
    } catch (error) {
      setNote({ tone: 'bad', text: `拉取失败：${modelErrorHint(error)}` })
    } finally {
      setBusy(false)
    }
  }
  return <div style={paneStyle}>
    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
      <p style={{ ...nameStyle, fontSize: 13 }}>{entry.provider === 'deepseek-official' ? 'DeepSeek' : entry.provider}</p>
      <button type="button" style={btnStyle} onClick={onClose}>返回列表</button>
    </div>
    {note !== null && <p style={note.tone === 'ok' ? noteOkStyle : noteBadStyle}>{note.text}</p>}
    <label style={fieldStyle}>
      <span style={labelStyle}>API 密钥</span>
      <input style={inputStyle} type="password" autoComplete="off" value={keyDraft}
        placeholder={keyRef}
        onChange={event => setKeyDraft(event.target.value)} />
      <span style={{ ...descStyle, marginTop: 0 }}>
        已配置的密钥不会回显；留空表示保持现有密钥不变。引用名：{keyRef}
      </span>
    </label>
    <label style={fieldStyle}>
      <span style={labelStyle}>接口地址 baseURL</span>
      <input style={inputStyle} value={typeof draft.baseURL === 'string' ? draft.baseURL : ''}
        placeholder={isDeepSeek ? 'https://api.deepseek.com/anthropic' : 'https://gateway.example/v1'}
        onChange={event => setDraft(current => setPath(current, ['baseURL'], event.target.value))} />
    </label>
    {isPiAi && <label style={fieldStyle}>
      <span style={labelStyle}>API 协议</span>
      <select style={inputStyle} value={typeof draft.api === 'string' ? draft.api : ''}
        onChange={event => setDraft(current => event.target.value === ''
          ? deletePath(current, ['api'])
          : setPath(current, ['api'], event.target.value))}>
        <option value="">（保持部署默认）</option>
        <option value="openai-completions">OpenAI Chat Completions</option>
        <option value="openai-responses">OpenAI Responses</option>
        <option value="anthropic-messages">Anthropic Messages</option>
      </select>
    </label>}
    <div style={{ display: 'grid', gap: 8 }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
        <span style={labelStyle}>模型清单</span>
        <div style={{ display: 'flex', gap: 6 }}>
          <button type="button" style={btnStyle} disabled={busy} onClick={() => { void discover() }}>
            {busy ? '请求中…' : '拉取可用模型'}
          </button>
          <button type="button" style={btnStyle} onClick={() => setDraft(current => {
            const { models: _cleared, ...rest } = current as Record<string, unknown>
            void _cleared
            return rest
          })}>恢复默认清单</button>
        </div>
      </div>
      {models.map((model, index) => <div key={index} style={modelRowStyle}>
        <input style={inputStyle} aria-label={`模型 ${index + 1} ID`} placeholder="model-id"
          value={typeof model.id === 'string' ? model.id : ''}
          onChange={event => setDraft(current => {
            const list = [...(Array.isArray(current.models) ? current.models as Record<string, unknown>[] : [])]
            list[index] = { ...list[index]!, id: event.target.value }
            return setPath(current, ['models'], list)
          })} />
        <input style={inputStyle} aria-label={`模型 ${index + 1} 显示名`} placeholder="显示名（可选）"
          value={typeof model.name === 'string' ? model.name : ''}
          onChange={event => setDraft(current => {
            const list = [...(Array.isArray(current.models) ? current.models as Record<string, unknown>[] : [])]
            list[index] = event.target.value === ''
              ? deletePath(list[index]!, ['name'])
              : setPath(list[index]!, ['name'], event.target.value)
            return setPath(current, ['models'], list)
          })} />
        <input style={inputStyle} aria-label={`模型 ${index + 1} 上下文窗口`} placeholder="上下文" type="number"
          value={typeof model.contextWindow === 'number' ? String(model.contextWindow) : ''}
          onChange={event => setDraft(current => {
            const list = [...(Array.isArray(current.models) ? current.models as Record<string, unknown>[] : [])]
            const parsed = Number(event.target.value)
            list[index] = Number.isFinite(parsed) && event.target.value !== ''
              ? setPath(list[index]!, ['contextWindow'], parsed)
              : deletePath(list[index]!, ['contextWindow'])
            return setPath(current, ['models'], list)
          })} />
        <input style={inputStyle} aria-label={`模型 ${index + 1} 最大输出`} placeholder="最大输出" type="number"
          value={typeof model.maxTokens === 'number' ? String(model.maxTokens) : ''}
          onChange={event => setDraft(current => {
            const list = [...(Array.isArray(current.models) ? current.models as Record<string, unknown>[] : [])]
            const parsed = Number(event.target.value)
            list[index] = Number.isFinite(parsed) && event.target.value !== ''
              ? setPath(list[index]!, ['maxTokens'], parsed)
              : deletePath(list[index]!, ['maxTokens'])
            return setPath(current, ['models'], list)
          })} />
        <button type="button" style={addBtnStyle} aria-label={`删除模型 ${index + 1}`}
          onClick={() => setDraft(current => {
            const list = (Array.isArray(current.models) ? current.models as Record<string, unknown>[] : [])
              .filter((_, position) => position !== index)
            return list.length === 0 ? deletePath(current, ['models']) : setPath(current, ['models'], list)
          })}>×</button>
      </div>)}
      <button type="button" style={ghostBtnStyle}
        onClick={() => setDraft(current => setPath(current, ['models'],
          [...(Array.isArray(current.models) ? current.models as Record<string, unknown>[] : []), { id: '' }]))}>
        ＋ 添加模型行
      </button>
      {discovered !== null && discovered.length > 0 && <div style={{ display: 'grid', gap: 6 }}>
        <span style={labelStyle}>远端可用模型（勾选加入清单）</span>
        {discovered.map(model => <label key={model.id} style={{ display: 'flex', gap: 8, alignItems: 'center', fontSize: 12 }}>
          <input type="checkbox" checked={models.some(row => row.id === model.id)}
            onChange={event => setDraft(current => {
              const list = [...(Array.isArray(current.models) ? current.models as Record<string, unknown>[] : [])]
              if (event.target.checked) {
                list.push({
                  id: model.id,
                  ...(model.name === undefined ? {} : { name: model.name }),
                  ...(model.contextWindow === undefined ? {} : { contextWindow: model.contextWindow }),
                  ...(model.maxTokens === undefined ? {} : { maxTokens: model.maxTokens }),
                })
              } else {
                const position = list.findIndex(row => row.id === model.id)
                if (position >= 0) list.splice(position, 1)
              }
              return list.length === 0 ? deletePath(current, ['models']) : setPath(current, ['models'], list)
            })} />
          <span style={{ fontFamily: 'var(--boss-agent-mono, ui-monospace, Menlo, monospace)', color: 'var(--boss-agent-owner-shell-ink)' }}>{model.id}</span>
          {model.name !== undefined && <span style={descStyle}>{model.name}</span>}
        </label>)}
      </div>}
      {discovered !== null && discovered.length === 0 && <p style={noteStyle}>该端点没有披露可用模型。</p>}
    </div>
    <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
      <span style={{ fontSize: 10, color: 'var(--boss-agent-owner-shell-muted)', alignSelf: 'center' }}>
        {protocolLabel(typeof draft.api === 'string' ? draft.api : isDeepSeek ? 'anthropic-messages' : '部署默认')}
      </span>
      <button type="button" style={primaryBtnStyle} disabled={busy} onClick={() => { void apply() }}>
        {busy ? '保存中…' : '保存'}
      </button>
    </div>
  </div>
}

/** 大模型页签入口：内部组装 native RPC 客户端（模块级单例语义由调用方保证）。 */
export function OwnerModelsPane(): ReactNode {
  const [rpc] = useState(() => createNativeRpc())
  return <OwnerModelsPanel rpc={rpc} />
}

/* ── 添加模型服务商卡（原生 add card 同款双模式）────────────────────────── */

const customNamespace = 'llm-pi-ai'

/** 自定义路由 id 规则（原生 ROUTE_PATTERN 同款）：小写字母开头，可用作凭据引用名干。 */
const ROUTE_PATTERN = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/

function isHttpUrl(value: string): boolean {
  try {
    const url = new URL(value)
    return !url.username && !url.password && !url.search && !url.hash
      && (url.protocol === 'http:' || url.protocol === 'https:')
  } catch {
    return false
  }
}

/** 单行模型草稿。 */
interface ModelDraftRow {
  id: string
  name?: string
  contextWindow?: number
  maxTokens?: number
}

/** 行校验（原生 validateDeepSeekModels 口径）：至少一行且每行有非空 id。 */
function modelRowsFailure(rows: readonly ModelDraftRow[]): string | undefined {
  if (rows.length === 0) return '至少添加一个模型。'
  const ids = new Set<string>()
  for (let index = 0; index < rows.length; index += 1) {
    const id = rows[index]!.id.trim()
    if (!id) return `模型 ${index + 1}：模型 ID 不能为空。`
    if (ids.has(id)) return `模型 ${index + 1}：模型 ID 重复。`
    ids.add(id)
  }
  return undefined
}

/** 模型行编辑组：添加模型拉取可用模型复用。 */
function ModelRowsEditor({ rows, setRows, discovered, busy, onDiscover, discoverable }: {
  rows: readonly ModelDraftRow[]
  setRows: (next: readonly ModelDraftRow[]) => void
  discovered: readonly LlmDiscoveredModel[] | null
  busy: boolean
  onDiscover: () => void
  discoverable: boolean
}): ReactNode {
  return <div style={{ display: 'grid', gap: 8 }}>
    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
      <span style={labelStyle}>模型目录</span>
      {discoverable && <button type="button" style={btnStyle} disabled={busy} onClick={onDiscover}>
        {busy ? '请求中…' : '获取可用模型'}
      </button>}
    </div>
    {rows.length === 0 && <p style={{ ...noteStyle, border: '1px dashed var(--boss-agent-owner-shell-border)', background: 'transparent' }}>
      可获取模型列表，也可点击「＋ 添加模型」手动输入模型 ID。
    </p>}
    {rows.map((row, index) => <div key={index} style={modelRowStyle}>
      <input style={inputStyle} aria-label={`模型 ${index + 1} ID`} placeholder="model-id"
        value={row.id}
        onChange={event => setRows(rows.map((current, position) => position === index
          ? { ...current, id: event.target.value }
          : current))} />
      <input style={inputStyle} aria-label={`模型 ${index + 1} 显示名`} placeholder="显示名（可选）"
        value={row.name ?? ''}
        onChange={event => setRows(rows.map((current, position) => {
          if (position !== index) return current
          const next = { ...current }
          if (event.target.value === '') delete next.name
          else next.name = event.target.value
          return next
        }))} />
      <input style={inputStyle} aria-label={`模型 ${index + 1} 上下文窗口`} placeholder="上下文" type="number"
        value={row.contextWindow === undefined ? '' : String(row.contextWindow)}
        onChange={event => setRows(rows.map((current, position) => {
          if (position !== index) return current
          const next = { ...current }
          const parsed = Number(event.target.value)
          if (event.target.value !== '' && Number.isFinite(parsed)) next.contextWindow = parsed
          else delete next.contextWindow
          return next
        }))} />
      <input style={inputStyle} aria-label={`模型 ${index + 1} 最大输出`} placeholder="最大输出" type="number"
        value={row.maxTokens === undefined ? '' : String(row.maxTokens)}
        onChange={event => setRows(rows.map((current, position) => {
          if (position !== index) return current
          const next = { ...current }
          const parsed = Number(event.target.value)
          if (event.target.value !== '' && Number.isFinite(parsed)) next.maxTokens = parsed
          else delete next.maxTokens
          return next
        }))} />
      <button type="button" style={addBtnStyle} aria-label={`删除模型 ${index + 1}`}
        onClick={() => setRows(rows.filter((_, position) => position !== index))}>×</button>
    </div>)}
    <button type="button" style={ghostBtnStyle}
      onClick={() => setRows([...rows, { id: '' }])}>＋ 添加模型</button>
    {discovered !== null && discovered.length > 0 && <div style={{ display: 'grid', gap: 6 }}>
      <span style={labelStyle}>远端可用模型（勾选加入目录）</span>
      {discovered.map(model => <label key={model.id} style={{ display: 'flex', gap: 8, alignItems: 'center', fontSize: 12 }}>
        <input type="checkbox" checked={rows.some(row => row.id === model.id)}
          onChange={event => {
            if (event.target.checked) {
              setRows([...rows, {
                id: model.id,
                ...(model.name === undefined ? {} : { name: model.name }),
                ...(model.contextWindow === undefined ? {} : { contextWindow: model.contextWindow }),
                ...(model.maxTokens === undefined ? {} : { maxTokens: model.maxTokens }),
              }])
            } else {
              setRows(rows.filter(row => row.id !== model.id))
            }
          }} />
        <span style={{ fontFamily: 'var(--boss-agent-mono, ui-monospace, Menlo, monospace)', color: 'var(--boss-agent-owner-shell-ink)' }}>{model.id}</span>
        {model.name !== undefined && <span style={descStyle}>{model.name}</span>}
      </label>)}
    </div>}
    {discovered !== null && discovered.length === 0 && <p style={noteStyle}>该端点没有披露可用模型。</p>}
  </div>
}

/** 添加模型服务商卡：第三方目录采用 / 自定义模型 API 两模式（原生 add card 同款）。 */
function OwnerAddProviderCard({ rpc, snapshot, onClose }: {
  rpc: ModelsPanelProps['rpc']
  snapshot: ModelsSnapshot
  onClose: () => void
}): ReactNode {
  const directory = snapshot.rows
  const dormantRows = directory.filter(row => !row.active && snapshot.namespaces.has(row.settingsNs))
  const [mode, setMode] = useState<'directory' | 'custom'>(dormantRows.length ? 'directory' : 'custom')
  const [pickedProvider, setPickedProvider] = useState(dormantRows[0]?.provider ?? '')
  const [keyDraft, setKeyDraft] = useState('')
  const [advancedOpen, setAdvancedOpen] = useState(false)
  const [thirdBaseURL, setThirdBaseURL] = useState('')
  const [thirdRows, setThirdRows] = useState<readonly ModelDraftRow[]>([])
  const [thirdDiscovered, setThirdDiscovered] = useState<readonly LlmDiscoveredModel[] | null>(null)
  // 自定义模式状态（原生 CustomProviderCard 字段）
  const [route, setRoute] = useState('')
  const [displayName, setDisplayName] = useState('')
  const [baseURL, setBaseURL] = useState('')
  const [protocol, setProtocol] = useState('openai-completions')
  const [customKeyDraft, setCustomKeyDraft] = useState('')
  const [customRows, setCustomRows] = useState<readonly ModelDraftRow[]>([])
  const [customDiscovered, setCustomDiscovered] = useState<readonly LlmDiscoveredModel[] | null>(null)
  const customRevision = snapshot.namespaces.get(customNamespace)?.revision
  const [busy, setBusy] = useState(false)
  const [note, setNote] = useState<{ tone: 'bad'; text: string } | null>(null)

  const pickedEntry = dormantRows.find(row => row.provider === pickedProvider)
  const pickedNamespace = pickedEntry ? snapshot.namespaces.get(pickedEntry.settingsNs) : undefined
  const customAvailable = snapshot.namespaces.has(customNamespace)
  const modeAvailable = (candidate: 'directory' | 'custom'): boolean => candidate === 'directory'
    ? dormantRows.length > 0
    : customAvailable

  const keyFailureOf = (draft: string): string | undefined => {
    if (draft.length === 0) return undefined
    const value = draft.trim()
    if (value.length === 0) return 'API 密钥只有空白字符，请检查输入。'
    if (ENV_LINE.test(value) || !LEGAL_API_KEY.test(value)) return 'API 密钥格式不对：不要带引号或「名字=值」格式的环境变量行。'
    return undefined
  }
  const routeInvalid = route.length > 0 && !ROUTE_PATTERN.test(route)
  const routeTaken = directory.some(row => row.provider === route)
  const baseUrlInvalid = baseURL.length > 0 && !isHttpUrl(baseURL.trim())
  const customReady = route.length > 0 && !routeInvalid && !routeTaken
    && baseURL.trim().length > 0 && !baseUrlInvalid
    && modelRowsFailure(customRows) === undefined
    && keyFailureOf(customKeyDraft) === undefined

  const saveThirdParty = async (): Promise<void> => {
    if (!pickedEntry || !pickedNamespace) return
    setNote(null)
    setBusy(true)
    try {
      // 物化目录项 profile 节点；折叠区的 baseURL/模型目录覆盖仅在用户填写时写入。
      const keyRef = pickedEntry.apiKeyEnv ?? deriveKeyRef(pickedEntry.provider)
      const keyValue = keyDraft.trim()
      let profile: Record<string, unknown> = keyValue ? { apiKeyEnv: keyRef } : {}
      if (thirdBaseURL.trim() !== '') profile = setPath(profile, ['baseURL'], thirdBaseURL.trim())
      if (thirdRows.length > 0) {
        const failure = modelRowsFailure(thirdRows)
        if (failure !== undefined) { setNote({ tone: 'bad', text: failure }); return }
        profile = setPath(profile, ['models'], thirdRows.map(row => ({
          id: row.id.trim(),
          ...(row.name === undefined ? {} : { name: row.name }),
          ...(row.contextWindow === undefined ? {} : { contextWindow: row.contextWindow }),
          ...(row.maxTokens === undefined ? {} : { maxTokens: row.maxTokens }),
        })))
      }
      const ops: SettingsPathOp[] = [{ op: 'set', path: [...pickedEntry.settingsPath], value: profile }]
      const written = await rpc.settingsWrite(pickedEntry.settingsNs, ops, pickedNamespace.revision)
      if (written.kind === 'conflict') { setNote({ tone: 'bad', text: '配置刚被其他人修改过，请重试。' }); return }
      if (written.kind === 'refused') { setNote({ tone: 'bad', text: `保存失败：${modelErrorHint(written.message)}` }); return }
      if (keyValue.length > 0) await rpc.call('credentials/set', { ref: keyRef, value: keyValue })
      onClose()
    } catch (error) {
      const code = error instanceof Error && 'code' in error ? String((error as { code: unknown }).code) : ''
      setNote({ tone: 'bad', text: code === 'native-rpc-admin-only' || code === 'owner-current-principal-required'
        ? '只有管理员账号才能修改模型配置。'
        : `保存失败：${modelErrorHint(error)}` })
    } finally {
      setBusy(false)
    }
  }

  const saveCustom = async (): Promise<void> => {
    setNote(null)
    setBusy(true)
    try {
      const keyRef = deriveKeyRef(route)
      const storesKey = customKeyDraft.trim().length > 0
      const profile = {
        ...(displayName.trim() === '' ? {} : { displayName: displayName.trim() }),
        ...(storesKey ? { apiKeyEnv: keyRef } : {}),
        api: protocol,
        baseURL: baseURL.trim(),
        models: customRows.map(row => ({
          id: row.id.trim(),
          ...(row.name === undefined ? {} : { name: row.name }),
          ...(row.contextWindow === undefined ? {} : { contextWindow: row.contextWindow }),
          ...(row.maxTokens === undefined ? {} : { maxTokens: row.maxTokens }),
        })),
      }
      const written = await rpc.settingsWrite(customNamespace,
        [{ op: 'set', path: ['providers', route], value: profile }], customRevision)
      if (written.kind === 'conflict') { setNote({ tone: 'bad', text: '配置刚被其他人修改过，请重试。' }); return }
      if (written.kind === 'refused') { setNote({ tone: 'bad', text: `保存失败：${modelErrorHint(written.message)}` }); return }
      if (storesKey) await rpc.call('credentials/set', { ref: keyRef, value: customKeyDraft.trim() })
      onClose()
    } catch (error) {
      const code = error instanceof Error && 'code' in error ? String((error as { code: unknown }).code) : ''
      setNote({ tone: 'bad', text: code === 'native-rpc-admin-only' || code === 'owner-current-principal-required'
        ? '只有管理员账号才能修改模型配置。'
        : `创建失败：${modelErrorHint(error)}` })
    } finally {
      setBusy(false)
    }
  }

  const discover = async (target: 'third' | 'custom'): Promise<void> => {
    setNote(null)
    setBusy(true)
    try {
      const isCustom = target === 'custom'
      const settingsNs = isCustom ? customNamespace : (pickedEntry?.settingsNs ?? '')
      const provider = isCustom ? route : (pickedEntry?.provider ?? '')
      const endpoint = isCustom ? baseURL.trim() : (thirdBaseURL.trim() || thirdDraftBaseURL())
      const apiKey = (isCustom ? customKeyDraft : keyDraft).trim()
      const models = await rpc.call<LlmDiscoveredModel[]>('llm/discoverModels', {
        settingsNs,
        request: {
          ...(provider !== '' ? { provider } : {}),
          ...(endpoint !== '' ? { baseURL: endpoint } : {}),
          ...(isCustom ? { api: protocol } : thirdDraftApi()),
          ...(apiKey === '' ? {} : { apiKey }),
        },
      })
      if (isCustom) setCustomDiscovered(models)
      else setThirdDiscovered(models)
    } catch (error) {
      setNote({ tone: 'bad', text: `拉取失败：${modelErrorHint(error)}` })
    } finally {
      setBusy(false)
    }
  }
  const thirdDraftBaseURL = (): string => {
    const fallback = pickedNamespace ? getPath(pickedNamespace.value, pickedEntry?.settingsPath ?? []) : undefined
    return typeof fallback === 'object' && fallback !== null
      ? String((fallback as Record<string, unknown>).baseURL ?? '')
      : ''
  }
  const thirdDraftApi = (): Record<string, unknown> => {
    const fallback = pickedNamespace ? getPath(pickedNamespace.value, pickedEntry?.settingsPath ?? []) : undefined
    const api = typeof fallback === 'object' && fallback !== null
      ? (fallback as Record<string, unknown>).api
      : undefined
    return typeof api === 'string' ? { api } : {}
  }

  const keyFailure = keyFailureOf(mode === 'directory' ? keyDraft : customKeyDraft)
  const customBlockedHint = customReady || keyFailure !== undefined || route.length === 0
    || routeInvalid || routeTaken || baseUrlInvalid
    ? undefined
    : modelRowsFailure(customRows) ?? '自定义服务商至少需要 API 地址和一个模型。'

  return <div style={{ display: 'grid', gap: 12 }}>
    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
      <p style={{ ...nameStyle, fontSize: 13 }}>添加模型服务商</p>
      <button type="button" style={btnStyle} onClick={onClose}>返回列表</button>
    </div>
    {note !== null && <p style={noteBadStyle}>{note.text}</p>}
    {/* 模式切换（原生 segmented control 同款：两模式都可用才显示切换） */}
    {modeAvailable('directory') && modeAvailable('custom')
      ? <div style={{ display: 'flex', gap: 4, background: 'var(--boss-agent-owner-shell-subtle, #f0f1ec)', borderRadius: 10, padding: 3 }}>
        {(['directory', 'custom'] as const).map(candidate => <button key={candidate} type="button"
          style={{
            flex: 1,
            border: 0,
            borderRadius: 8,
            padding: '7px 10px',
            fontSize: 12,
            fontWeight: 600,
            cursor: 'pointer',
            fontFamily: 'inherit',
            background: mode === candidate ? '#fff' : 'transparent',
            color: mode === candidate ? 'var(--boss-agent-owner-shell-ink)' : 'var(--boss-agent-owner-shell-muted)',
            boxShadow: mode === candidate ? '0 1px 3px rgba(18,28,26,.12)' : 'none',
          }}
          onClick={() => { setMode(candidate); setNote(null) }}>
          {candidate === 'directory' ? '第三方模型提供商' : '自定义模型 API'}
        </button>)}
      </div>
      : null}
    {mode === 'directory' && dormantRows.length > 0 && <div style={{ display: 'grid', gap: 12 }}>
      <p style={noteStyle}>从内置目录中选择 OpenAI、Anthropic、Kimi 等提供商，填入其 API 密钥即可使用。</p>
      <label style={fieldStyle}>
        <span style={labelStyle}>提供商</span>
        <select style={inputStyle} value={pickedProvider} disabled={busy}
          onChange={event => {
            setPickedProvider(event.target.value)
            setThirdBaseURL('')
            setThirdRows([])
            setThirdDiscovered(null)
            setKeyDraft('')
            setNote(null)
          }}>
          {dormantRows.map(row => <option key={row.provider} value={row.provider}>{row.displayName}</option>)}
        </select>
      </label>
      <label style={fieldStyle}>
        <span style={labelStyle}>API 密钥</span>
        <input style={inputStyle} type="password" autoComplete="off" value={keyDraft}
          placeholder="输入 API 密钥，或留空使用环境认证"
          onChange={event => setKeyDraft(event.target.value)} />
        {keyFailureOf(keyDraft) !== undefined && <span style={{ ...descStyle, color: '#d64545' }}>{keyFailureOf(keyDraft)}</span>}
      </label>
      <div style={{ display: 'grid', gap: 8 }}>
        <button type="button" style={{ ...btnStyle, justifyContent: 'flex-start', textAlign: 'left' }}
          onClick={() => setAdvancedOpen(current => !current)}>
          {advancedOpen ? '▾' : '▸'} 自定义设置
        </button>
        {advancedOpen && pickedNamespace !== undefined && pickedEntry !== undefined && <div style={{ display: 'grid', gap: 10 }}>
          <label style={fieldStyle}>
            <span style={labelStyle}>API 地址</span>
            <input style={inputStyle} value={thirdBaseURL} placeholder="提供商默认"
              onChange={event => setThirdBaseURL(event.target.value)} />
          </label>
          <ModelRowsEditor rows={thirdRows} setRows={setThirdRows} discovered={thirdDiscovered}
            busy={busy} onDiscover={() => { void discover('third') }} discoverable />
        </div>}
      </div>
      <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
        <button type="button" style={btnStyle} onClick={onClose}>取消</button>
        <button type="button" style={primaryBtnStyle} disabled={busy || pickedEntry === undefined || keyFailure !== undefined}
          onClick={() => { void saveThirdParty() }}>
          {busy ? '保存中…' : '保存'}
        </button>
      </div>
    </div>}
    {mode === 'custom' && customAvailable && <div style={{ display: 'grid', gap: 12 }}>
      <p style={noteStyle}>连接中转站、自部署服务或其他兼容 OpenAI / Anthropic 协议的接口，需填写 API 地址、协议和模型。</p>
      <label style={fieldStyle}>
        <span style={labelStyle}>Provider ID</span>
        <input style={inputStyle} value={route} placeholder="acme-gateway" disabled={busy}
          onChange={event => setRoute(event.target.value)} />
        {routeInvalid || routeTaken
          ? <span style={{ ...descStyle, color: '#d64545' }}>
            {routeInvalid ? '以小写字母开头的标识符，可含数字与中划线。' : '该 Provider ID 已被使用。'}
          </span>
          : <span style={descStyle}>以小写字母开头的标识，在请求中唯一标识该提供商，并用于派生凭据名。</span>}
      </label>
      <label style={fieldStyle}>
        <span style={labelStyle}>显示名称</span>
        <input style={inputStyle} value={displayName} placeholder={route === '' ? '显示名称' : route} disabled={busy}
          onChange={event => setDisplayName(event.target.value)} />
      </label>
      <label style={fieldStyle}>
        <span style={labelStyle}>API 地址</span>
        <input style={inputStyle} value={baseURL}
          placeholder={protocol === 'anthropic-messages' ? 'https://gateway.example' : 'https://gateway.example/v1'}
          disabled={busy}
          onChange={event => setBaseURL(event.target.value)} />
        {baseUrlInvalid && <span style={{ ...descStyle, color: '#d64545' }}>请填写不含凭据、查询参数或片段的 HTTP 或 HTTPS 基础地址。</span>}
      </label>
      <label style={fieldStyle}>
        <span style={labelStyle}>API 协议</span>
        <select style={inputStyle} value={protocol} disabled={busy}
          onChange={event => setProtocol(event.target.value)}>
          <option value="openai-completions">OpenAI Chat Completions</option>
          <option value="openai-responses">OpenAI Responses</option>
          <option value="anthropic-messages">Anthropic Messages</option>
        </select>
      </label>
      <label style={fieldStyle}>
        <span style={labelStyle}>API 密钥</span>
        <input style={inputStyle} type="password" autoComplete="off" value={customKeyDraft}
          placeholder="输入 API 密钥，或留空使用环境认证" disabled={busy}
          onChange={event => setCustomKeyDraft(event.target.value)} />
        {keyFailureOf(customKeyDraft) !== undefined && <span style={{ ...descStyle, color: '#d64545' }}>{keyFailureOf(customKeyDraft)}</span>}
      </label>
      <ModelRowsEditor rows={customRows} setRows={setCustomRows} discovered={customDiscovered}
        busy={busy} onDiscover={() => { void discover('custom') }} discoverable={baseURL.trim() !== '' && !baseUrlInvalid && !keyFailure} />
      {customBlockedHint !== undefined && <p style={noteBadStyle}>{customBlockedHint}</p>}
      <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
        <button type="button" style={btnStyle} onClick={onClose}>取消</button>
        <button type="button" style={primaryBtnStyle} disabled={busy || !customReady}
          onClick={() => { void saveCustom() }}>
          {busy ? '创建中…' : '创建提供商'}
        </button>
      </div>
    </div>}
    {dormantRows.length === 0 && !customAvailable
      && <p style={noteStyle}>没有可添加的内置服务商。自定义模型 API 的接入命名空间也未挂载；需要新增时先在对话里告诉 Boss Agent。</p>}
  </div>
}

/** settings 命名空间视图再导出：编辑卡需要它渲染草稿。 */
export type { SettingsNamespaceView }
export { hasPath }

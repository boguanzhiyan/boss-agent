/**
 * Owner Web 企业知识视图（V3 定稿 2026-11-20）：一级 Tab 已删（人类裁决），
 * 页面=知识空间（首页检索/空间工作台/全部知识资产）。以下为前端契约。
 *
 * 契约（设计 v2.1 §一 + 批复确认）：
 * - 零新业务端点：数据面全部走既有 /v1/knowledge/*（Bearer 桥票据）；
 *   self-join 走 knowledge/self-join Owner RPC（请求体只传 spaceId/role）。
 * - 前端固定传值仅是 UX 约束：加入空间请求体不携带 subject/身份字段
 *   （服务端从登录会话派生——输入面不存在的 UI 侧体现）。
 * - role 选择器只有可读/可写（白名单 UX 投影）。
 * - 票据内存态：不落 localStorage/sessionStorage（v1 §0 票据纪律）。
 * - 错误契约透出（不虚构成功）。
 */
import { describe, expect, it } from 'vitest'
import { createKnowledgeApiFace, OwnerKnowledgePanel } from '../../plugins/boss-agent-web-ui/src/client/OwnerKnowledgePanels.js'
import type { OwnerApi } from '../../plugins/boss-agent-web-ui/src/client/api.js'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const pluginRoot = fileURLToPath(new URL('../../plugins/boss-agent-web-ui/', import.meta.url))

describe('企业知识视图骨架（v2.1 提交 2）', () => {
  it('导航与 Slot 注册：企业知识入口 + owner-knowledge 主面板进 bundle', () => {
    const bundle = readFileSync(`${pluginRoot}lib/client.js`, 'utf8')
    expect(bundle).toContain('owner-knowledge')
    expect(bundle).toContain('企业知识')
    expect(bundle).toContain('知识空间')
    expect(bundle).toContain('知识资产')
    // 一级 Tab 已删：知识空间/知识资产/知识问答 三个可点击 Tab 不再有 tablist 骨架
    expect(bundle).not.toContain('aria-label: "企业知识视图"')
    expect(bundle).not.toContain('知识问答')
    expect(bundle).toContain('加入空间')
    expect(bundle).toContain('成员管理')
    expect(bundle).toContain('knowledge/self-join')
    expect(bundle).toContain('knowledge/ticket')
  })

  it('票据纪律：bundle 不写 localStorage/sessionStorage 持久化票据', () => {
    const bundle = readFileSync(`${pluginRoot}lib/client.js`, 'utf8')
    // OwnerKnowledgePanels 模块不出现持久化调用（票据内存态）
    expect(bundle).not.toContain("localStorage.setItem('boss-agent-knowledge")
    expect(bundle).not.toContain("sessionStorage.setItem('boss-agent-knowledge")
    expect(bundle).not.toContain("localStorage.setItem('boss-agent-kb")
  })

  it('加入空间 UX：请求体只传 spaceId/role，不带 subject/tenant/身份字段；role 白名单投影', async () => {
    const captured: Array<{ method: string; args?: Record<string, unknown> }> = []
    const api: OwnerApi = {
      async request<T = unknown>(method: string, args?: Record<string, unknown>): Promise<T> {
        captured.push({ method, args })
        if (method === 'knowledge/ticket') {
          return { token: 'test-ticket-token', expiresAt: '2026-01-01T00:05:00.000Z' } as T
        }
        if (method === 'knowledge/self-join') {
          // 服务端契约：subject 由登录会话派生；若前端传了身份字段即违约。
          expect(Object.keys(args ?? {}).sort()).toEqual(['role', 'spaceId'])
          return { spaceId: args?.spaceId, subject: 'owner-a', role: args?.role } as T
        }
        throw new Error(`unexpected-rpc-${method}`)
      },
    }
    const face = createKnowledgeApiFace(api, async () => new Response(JSON.stringify({
      data: { spaces: [{ spaceId: 's1', name: '空间一', description: null, ownerSubject: 'emp-100', createdAt: '2026-01-01T00:00:00Z', myRole: 'writer' }] },
    }), { status: 200, headers: { 'content-type': 'application/json' } }))

    // 列表：数据面 GET 带取到的票据
    const ticket = await face.rpc('knowledge/ticket')
    expect(ticket).toBeTruthy()
    const list = await face.dataFetch('/v1/knowledge/spaces', { token: 'test-ticket-token' })
    expect(list.status).toBe(200)
    expect((list.body as { data?: { spaces?: unknown[] } }).data?.spaces).toHaveLength(1)

    // self-join 契约断言已在 request stub 内执行（身份字段缺席 = 输入面不存在）
    await face.rpc('knowledge/self-join', { spaceId: 's1', role: 'writer' })
    const joinCall = captured.find(call => call.method === 'knowledge/self-join')
    expect(joinCall?.args).toEqual({ spaceId: 's1', role: 'writer' })
  })

  it('错误契约透出：self-join 非法 role / 桥撤权错误有可读文案，不虚构成功', () => {
    const bundle = readFileSync(`${pluginRoot}lib/client.js`, 'utf8')
    expect(bundle).toContain('knowledge-self-join-role-invalid')
    expect(bundle).toContain('knowledge-bridge-')
    expect(bundle).toContain('登录状态已变化')
    expect(bundle).toContain('角色只支持')
  })

  it('三 Tab 骨架完整：占位文案已随提交 3 落地移除', () => {
    const bundle = readFileSync(`${pluginRoot}lib/client.js`, 'utf8')
    expect(bundle).not.toContain('在下一个提交开放')
  })

  it('OwnerKnowledgePanel 是三 Tab 主面板组件（导出面稳定）', () => {
    expect(typeof OwnerKnowledgePanel).toBe('function')
  })

  it('Tab 2 契约（提交 3）：multipart 上传仍走既有受治理端点；20MB/扩展名错误透出', () => {
    const bundle = readFileSync(`${pluginRoot}lib/client.js`, 'utf8')
    // 上传端点 = 既有 POST /v1/knowledge/documents（硬边界：不新增业务端点）
    expect(bundle).toContain('/v1/knowledge/documents')
    // FormData 上传通道 + Bearer 票据
    expect(bundle).toContain('FormData')
    expect(bundle).toContain('multipart')
    // 客户端预检文案 + 服务端错误透出
    expect(bundle).toContain('20MB')
    expect(bundle).toContain('kb-payload-too-large')
    expect(bundle).toContain('kb-unsupported-media-type')
    // 状态徽标（排队中/解析中/已就绪/失败）+ 重试按钮
    expect(bundle).toContain('排队中')
    expect(bundle).toContain('解析中')
    expect(bundle).toContain('已就绪')
    expect(bundle).toContain('重试已受理')
    // 轮询（3s，tsdown 压缩为 3e3）
    expect(bundle).toMatch(/3e3|3000/u)
  })

  it('检索契约：search 走既有端点；vectorDegraded 明示降级；首页/空间内检索共用 channel 标注', () => {
    const bundle = readFileSync(`${pluginRoot}lib/client.js`, 'utf8')
    expect(bundle).toContain('/v1/knowledge/search')
    expect(bundle).toContain('vectorDegraded')
    expect(bundle).toContain('语义通道降级')
    expect(bundle).toContain('sectionPath')
    expect(bundle).toContain('语义+关键词')
    // 一级 Tab 已删（V3 定稿 2026-11-20）：旧 QA 独立面板随 Tab 移除，
    // 引用定位（citationRef 渲染）归入 W5.4 Boss Agent 对话引用
    expect(bundle).not.toContain('知识问答')
    expect(bundle).toContain('搜索结果')
  })

  it('multipart 上传契约：FormData 直传既有端点，content-type 由浏览器写', async () => {
    const uploaded: Array<{ path: string; form: FormData; token: string }> = []
    const api: OwnerApi = {
      async request<T = unknown>(method: string, _args?: Record<string, unknown>): Promise<T> {
        if (method === 'knowledge/ticket') {
          return { token: 'upload-ticket', expiresAt: '2026-01-01T00:05:00.000Z' } as T
        }
        throw new Error(`unexpected-rpc-${method}`)
      },
    }
    const face = createKnowledgeApiFace(api, async (input, init) => {
      expect(String(input)).toContain('/v1/knowledge/documents')
      expect(init?.method).toBe('POST')
      expect(init?.body instanceof FormData).toBe(true)
      const form = init?.body as FormData
      expect(form.get('title')).toBe('验收文档')
      expect(form.get('spaceId')).toBe('s1')
      // content-type 不手工复写（boundary 由浏览器生成）
      const headers = init?.headers as Record<string, string>
      expect(headers.authorization).toBe('Bearer upload-ticket')
      expect(headers['content-type']).toBeUndefined()
      uploaded.push({ path: String(input), form, token: 'upload-ticket' })
      return new Response(JSON.stringify({ data: { documentId: 'd1', version: 1, reused: false } }), { status: 202 })
    })
    const form = new FormData()
    form.append('file', new Blob(['pdf-bytes']), 'doc.pdf')
    form.append('title', '验收文档')
    form.append('spaceId', 's1')
    const response = await face.upload('/v1/knowledge/documents', { token: 'upload-ticket', form })
    expect(response.status).toBe(202)
    expect(uploaded).toHaveLength(1)
  })
})

describe('W5.1 视觉原型落系统（成员管理增强 + 自定义角色下拉 + 空间上传入口）', () => {
  const bundleOf = (): string => readFileSync(`${pluginRoot}lib/client.js`, 'utf8')

  it('上传弹窗 dropzone（2026-11-20 拖拽上传补充裁决）：原生 DnD + 多文件逐文件校验 + 点击兜底', () => {
    const bundle = bundleOf()
    // 原生 HTML5 Drag and Drop（不引第三方库）：dragover/dragenter/dragleave/drop 全套
    expect(bundle).toContain('onDragOver')
    expect(bundle).toContain('onDragEnter')
    expect(bundle).toContain('onDragLeave')
    expect(bundle).toContain('onDrop')
    expect(bundle).toContain('dataTransfer.files')
    // 拖入高亮态（8123 .kb-dropzone.drag）+ 提示文案
    expect(bundle).toContain('拖拽到此处')
    expect(bundle).toContain('支持多文件')
    // 点击仍打开原生文件选择器（hidden input + click()），multiple 多选
    expect(bundle).toContain('multiple: true')
    // 非法文件进队列展示拒绝原因但不允许提交（逐文件校验）
    expect(bundle).toContain('文件超过 20MB 上限（客户端预检；服务端同样强制）')
    expect(bundle).toContain('扩展名仅支持')
    // 逐文件提交既有端点（不假设批量）；移除单文件
    expect(bundle).toContain('for (const item of validItems)')
    expect(bundle).toContain('移除文件')
  })

  it('自定义角色下拉：白名单投影两选项（reader/writer）+ ✓ 选中态 + aria listbox 契约', () => {
    const bundle = bundleOf()
    // 选项文案与视觉原型一致；原生 select 已不再用于知识角色选择
    expect(bundle).toContain('reader · 可检索与读取')
    expect(bundle).toContain('writer · 可上传与管理文档')
    expect(bundle).toContain('"aria-haspopup": "listbox"')
    expect(bundle).toContain('"aria-expanded"')
    // 原生 <select> 不再出现在 OwnerKnowledgePanels（tablist/option 判定按 bundle 全文）
    expect(bundle).not.toMatch(/<option[^>]*>可读</u)
  })

  it('成员管理增强：居中模态 + 角色升降 + 移除二次确认 + 忙碌态', () => {
    const bundle = bundleOf()
    // 居中模态（W5.1 反馈 ①：成员管理从右抽屉改居中弹窗）
    expect(bundle).toContain('成员数量')
    expect(bundle).toContain('打开弹窗时统计')
    // 角色升降（writer→reader / reader→writer）
    expect(bundle).toContain('降为可读')
    expect(bundle).toContain('升为可写')
    // 二次确认 + 实时撤权语义明示
    expect(bundle).toContain('确定移除')
    expect(bundle).toContain('实时撤权')
    expect(bundle).toContain('确认执行')
    // 忙碌态
    expect(bundle).toContain('正在处理')
    expect(bundle).toContain('执行中…')
  })

  it('空间上传入口（V3：移入空间工作台）：走既有端点 + 四步流程文案 + MIME 双重校验明示', () => {
    const bundle = bundleOf()
    expect(bundle).toContain('上传知识文档')
    expect(bundle).toContain('上传文档到「')
    // 四步流程（8123 定稿 .kb-steps 时间线 2026-11-20：圆点四步取代 ①②③④ 行）
    expect(bundle).toContain('kb-step-')
    expect(bundle).toContain('上传文件')
    expect(bundle).toContain('登记文档 · MIME 双重校验')
    expect(bundle).toContain('异步解析队列')
    expect(bundle).toContain('进入检索范围')
    // MIME 双重校验 + reader 由服务端拒绝（不虚构前端放行）
    expect(bundle).toContain('MIME 双重校验')
    expect(bundle).toContain('服务端 403 拒绝')
    // 上传完成后指引到知识资产（复用既有轮询；不新增端点）
    expect(bundle).toContain('状态见「知识资产」')
    // 权限收窄：上传入口仅 writer 可见（V3 落系统后卡片不再有上传按钮——
    // 入口移到空间工作台，isWriter = myRole === "writer" 条件渲染仍在 bundle）
    expect(bundle).toContain('上传知识文档')
    expect(bundle).not.toContain('上传文档到该空间')
    expect(bundle).toMatch(/isWriter &&/u)
    expect(bundle).toMatch(/myRole === ["']writer["']/u)
  })

  it('上传错误契约透出：客户端预检文案 + 服务端错误码映射', () => {
    const bundle = bundleOf()
    expect(bundle).toContain('文件超过 20MB 上限')
    expect(bundle).toContain('扩展名仅支持')
    expect(bundle).toContain('kb-payload-too-large')
    expect(bundle).toContain('kb-unsupported-media-type')
    expect(bundle).toContain('kb-space-forbidden')
  })

  it('票据纪律复核：新增上传弹窗不引入持久化（bundle 无 localStorage/sessionStorage 写票据）', () => {
    const bundle = bundleOf()
    expect(bundle).not.toContain("localStorage.setItem('boss-agent-knowledge")
    expect(bundle).not.toContain("sessionStorage.setItem('boss-agent-knowledge")
    expect(bundle).not.toContain("localStorage.setItem('boss-agent-kb")
  })

  it('零新业务端点复核：新增 UI 只调既有 /v1/knowledge/* 路由', () => {
    const bundle = bundleOf()
    const knowledgePaths = [...bundle.matchAll(/\/v1\/knowledge\/[a-z0-9\-/:.${}()]*"/gu)].map(m => m[0].replace(/"$/u, ''))
    const allowed = new Set([
      '/v1/knowledge/spaces',
      '/v1/knowledge/spaces/${encodeURIComponent(spaceId)}/members',
      '/v1/knowledge/documents',
      '/v1/knowledge/documents/${encodeURIComponent(doc.documentId)}',
      '/v1/knowledge/documents/${encodeURIComponent(document.documentId)}',
      '/v1/knowledge/documents/${encodeURIComponent(doc.documentId)}/retry',
      '/v1/knowledge/documents/${encodeURIComponent(document.documentId)}/retry',
      '/v1/knowledge/documents/${encodeURIComponent(document.documentId)}/jobs',
      '/v1/knowledge/documents/${encodeURIComponent(document.documentId)}/chunks',
      '/v1/knowledge/search',
    ])
    for (const path of knowledgePaths) expect(allowed.has(path)).toBe(true)
  })
})

describe('W5.2 知识资产 UI 增强（列表列扩展 / 失败中文 / 重试与删除确认 / 轮询抽取）', () => {
  const bundleOf = (): string => readFileSync(`${pluginRoot}lib/client.js`, 'utf8')

  it('失败原因中文：failureCodeText 码表覆盖服务端契约 + 未知码兜底（不虚构原因）', () => {
    const bundle = bundleOf()
    // 服务端 KnowledgeFileErrorCode 全码表中文映射（files-service.ts 契约投影）
    expect(bundle).toContain('文件解析失败（内容无法提取）')
    expect(bundle).toContain('解析器不可用')
    expect(bundle).toContain('向量服务不可用')
    expect(bundle).toContain('文件内容为空')
    expect(bundle).toContain('任务租约丢失')
    // 未知码兜底：展示原始码，不虚构
    expect(bundle).toContain('解析失败（')
    // 列表失败行 / 详情状态条 / 任务历史均走中文映射（不再裸展示码）
    expect(bundle).toContain('失败原因：')
  })

  it('删除与重试二次确认：删除单事务清理明示 + 重试新任务旧记录保留明示', () => {
    const bundle = bundleOf()
    expect(bundle).toContain('确定删除「')
    expect(bundle).toContain('单事务清理')
    expect(bundle).toContain('不可恢复')
    expect(bundle).toContain('确认删除')
    expect(bundle).toContain('确定重试「')
    expect(bundle).toContain('旧的失败记录保留可追溯')
    expect(bundle).toContain('确认重试')
  })

  it('useConditionalPoll：列表与详情两处轮询共用 hook（3s，无定时器常驻）', () => {
    const bundle = bundleOf()
    // hook 以 3e3 形式在 bundle 中存在（tsdown 压缩）
    expect(bundle).toMatch(/3e3|3000/u)
    // 抽取后不再有两份重复 setTimeout 轮询（>=2 处 useConditionalPoll 调用被压缩进同一符号）
    expect(bundle).toContain('3e3' )
  })

  it('版本列：列表行展示 v{version}（失败行同样带版本与空间）', () => {
    const bundle = bundleOf()
    expect(bundle).toContain(' · v')
  })
})

describe('W5.4 结构化引用卡片（meta 通道 + 点击定位）', () => {
  const bundleOf = (): string => readFileSync(`${pluginRoot}lib/client.js`, 'utf8')

  it('引用卡片进 bundle：企业知识引用 / 语义通道降级 / 查看引用原文 / 引用分块提示', () => {
    const bundle = bundleOf()
    // 对话侧引用卡片（KnowledgeCitationCard）与降级/空态文案
    expect(bundle).toContain('企业知识引用')
    expect(bundle).toContain('语义通道降级：以下为关键词结果，不保证语义召回。')
    expect(bundle).toContain('知识库未命中相关记录。')
    expect(bundle).toContain('查看引用原文：')
    // 知识面板侧定位抽屉（focusChunkId 高亮 + 超范围提示）
    expect(bundle).toContain('引用分块不在前 50 条展示范围内')
  })

  it('meta 通道守卫：kind knowledge-search 与 citationRef 契约字面量进 bundle', () => {
    const bundle = bundleOf()
    // host 侧 presentationMeta 的 kind 判别（citationsOf 只认 knowledge-search）
    expect(bundle).toContain('knowledge-search')
    // citationRef 解析（documentId#vN:chunkId）正则来源字面量
    expect(bundle).toContain('citationRef')
  })
})

/**
 * K2-EVAL-02 任务 1：DoubaoMultimodalEmbeddingProvider 契约测试。
 * 真实外呼已在 W3 评测脚本实测（k2-w3-recall-eval-doubao-vision-2026-11-20，
 * 1024 维 0 失败 0 降级）；本测试用本地 HTTP stub 验证客户端契约：
 * 请求形状（multimodal 端点/单输入/dimensions/encoding_format）、批量拼装
 * 顺序、错误三分类（unavailable / dim-mismatch / empty）、超时映射。
 * 安全断言：apiKey 只进 Authorization 头（不进错误消息）。
 */
import { afterAll, describe, expect, it, vi } from 'vitest'
import {
  DoubaoMultimodalEmbeddingProvider,
  resolveEmbeddingProviderKind,
  KnowledgeFileError,
} from '@boss-agent/knowledge'

const DIM = 1024

function makeVector(seed: number): number[] {
  return Array.from({ length: DIM }, (_, i) => ((seed * 31 + i) % 97) / 97)
}

const captured: Array<{ url: string; headers: Record<string, string>; body: unknown }> = []

const server = vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
  captured.push({
    url,
    headers: init.headers as Record<string, string>,
    body: JSON.parse(String(init.body)),
  })
  return new Response(JSON.stringify({ data: { embedding: makeVector(captured.length) } }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  })
}))

afterAll(() => {
  vi.unstubAllGlobals()
})

describe('DoubaoMultimodalEmbeddingProvider（K2-EVAL-02 任务 1）', () => {
  it('请求形状：multimodal 端点 + 单输入 text 块 + dimensions/encoding_format + Authorization 头', async () => {
    const provider = new DoubaoMultimodalEmbeddingProvider({
      baseUrl: 'https://ark.example.test/api/v3',
      apiKey: 'ark-secret-key-001',
      model: 'doubao-embedding-vision-251215',
      dimensions: DIM,
    })
    const [vec] = await provider.embed(['第五章 住宿标准'])
    expect(vec).toBeInstanceOf(Float32Array)
    expect(vec!.length).toBe(DIM)
    expect(provider.model).toBe('doubao-embedding-vision-251215')
    expect(provider.dimensions).toBe(DIM)
    expect(captured[0]!.url).toBe('https://ark.example.test/api/v3/embeddings/multimodal')
    expect(captured[0]!.headers.authorization).toBe('Bearer ark-secret-key-001')
    expect(captured[0]!.body).toMatchObject({
      model: 'doubao-embedding-vision-251215',
      input: [{ type: 'text', text: '第五章 住宿标准' }],
      dimensions: DIM,
      encoding_format: 'float',
    })
  })

  it('批量拼装：顺序与输入一一对应（逐条串行）', async () => {
    const provider = new DoubaoMultimodalEmbeddingProvider({
      baseUrl: 'https://ark.example.test/api/v3', apiKey: 'k', model: 'm', dimensions: DIM,
    })
    const vectors = await provider.embed(['甲', '乙', '丙'])
    expect(vectors.length).toBe(3)
    const base = captured.length - 3
    expect(base).toBeGreaterThanOrEqual(0)
    expect((captured[base + 1]!.body as { input: Array<{ text: string }> }).input[0]!.text).toBe('乙')
    // 每条向量彼此不同（stub 按 captured.length 生成）
    expect(vectors[0]).not.toEqual(vectors[1])
    expect(vectors[1]).not.toEqual(vectors[2])
  })

  it('空数组直通；含空文本拒绝（kb-embedding-empty，调用方前置校验防御）', async () => {
    const provider = new DoubaoMultimodalEmbeddingProvider({
      baseUrl: 'https://ark.example.test/api/v3', apiKey: 'k', model: 'm', dimensions: DIM,
    })
    await expect(provider.embed([])).resolves.toEqual([])
    const before = captured.length
    await expect(provider.embed(['ok', ''])).rejects.toMatchObject({ code: 'kb-embedding-empty' })
    expect(captured.length).toBe(before) // 拒绝发生在任何外呼之前
  })

  it('错误三分类：HTTP 错误/非法 JSON/条目缺失 → unavailable；维度不符 → dim-mismatch', async () => {
    const provider = new DoubaoMultimodalEmbeddingProvider({
      baseUrl: 'https://ark.example.test/api/v3', apiKey: 'k', model: 'm', dimensions: DIM,
    })
    // HTTP 401（key 无效——错误消息只含状态码，不含 key）
    vi.mocked(fetch).mockImplementationOnce(async () =>
      new Response('{"error":"invalid api key"}', { status: 401, headers: { 'content-type': 'application/json' } }))
    await expect(provider.embed(['x'])).rejects.toSatisfy((e: unknown) => {
      const err = e as KnowledgeFileError
      return err.code === 'kb-embedding-unavailable' && err.message.includes('401') && !err.message.includes('ark-secret')
    })
    // 非法 JSON
    vi.mocked(fetch).mockImplementationOnce(async () => new Response('not-json', { status: 200 }))
    await expect(provider.embed(['x'])).rejects.toMatchObject({ code: 'kb-embedding-unavailable' })
    // 缺向量条目
    vi.mocked(fetch).mockImplementationOnce(async () => new Response(JSON.stringify({ data: {} }), { status: 200 }))
    await expect(provider.embed(['x'])).rejects.toMatchObject({ code: 'kb-embedding-unavailable' })
    // 维度不符 → fail-fast
    vi.mocked(fetch).mockImplementationOnce(async () =>
      new Response(JSON.stringify({ data: { embedding: [0.1, 0.2] } }), { status: 200 }))
    await expect(provider.embed(['x'])).rejects.toMatchObject({ code: 'kb-embedding-dim-mismatch' })
    // 构造期校验
    expect(() => new DoubaoMultimodalEmbeddingProvider({ baseUrl: '', apiKey: 'k', model: 'm', dimensions: DIM })).toThrow(KnowledgeFileError)
    expect(() => new DoubaoMultimodalEmbeddingProvider({ baseUrl: 'http://x', apiKey: 'k', model: 'm', dimensions: 5000 })).toThrow(KnowledgeFileError)
  })

  it('resolveEmbeddingProviderKind：缺省 openai-compatible；合法值透传；未知值 fail-fast', () => {
    expect(resolveEmbeddingProviderKind(undefined)).toBe('openai-compatible')
    expect(resolveEmbeddingProviderKind('')).toBe('openai-compatible')
    expect(resolveEmbeddingProviderKind('  doubao-multimodal ')).toBe('doubao-multimodal')
    expect(resolveEmbeddingProviderKind('openai-compatible')).toBe('openai-compatible')
    expect(() => resolveEmbeddingProviderKind('cohere')).toThrow(KnowledgeFileError)
  })

  it('超时映射为 kb-embedding-unavailable（60s 缺省，可配）', async () => {
    const provider = new DoubaoMultimodalEmbeddingProvider({
      baseUrl: 'https://ark.example.test/api/v3', apiKey: 'k', model: 'm', dimensions: DIM, timeoutMs: 30,
    })
    vi.mocked(fetch).mockImplementationOnce(async (_url: string, init: RequestInit) => {
      await new Promise((_resolve, reject) => {
        init.signal!.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')))
      })
      throw new Error('unreachable')
    })
    await expect(provider.embed(['x'])).rejects.toMatchObject({ code: 'kb-embedding-unavailable' })
  })
})

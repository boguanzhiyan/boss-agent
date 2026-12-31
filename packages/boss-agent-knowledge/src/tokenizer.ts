/**
 * K1 分词器（Spike 结论：原生 unicode61 把 CJK 段当单 token，子串查询零命中；
 * 混合方案 = 拉丁词/编号原词保留 + CJK 连续段重叠 bigram）。
 * 索引与查询必须用同一实现（tokenizeForIndex / tokenizeForQuery 对称）。
 */

/** 索引侧：拉丁词原样，CJK 段转重叠 bigram，空格连接。 */
export function tokenizeForIndex(text: string): string {
  const latin = text.match(/[A-Za-z0-9][A-Za-z0-9.-]*/g) ?? []
  const parts: string[] = [...latin]
  for (const seg of text.match(cjkSegmentPattern) ?? []) {
    for (let i = 0; i < seg.length - 1; i++) parts.push(seg.slice(i, i + 2))
  }
  return parts.join(' ')
}

/** 查询侧：与索引同一分词；拉丁多词加引号短语保持顺序（编号含连字符需短语匹配）。 */
export function tokenizeForQuery(query: string): string {
  const latin = query.match(/[A-Za-z0-9][A-Za-z0-9.-]*/g) ?? []
  const parts: string[] = latin.map((w) => (w.includes('-') || /\d/.test(w) ? `"${w}"` : w))
  for (const seg of query.match(cjkSegmentPattern) ?? []) {
    for (let i = 0; i < seg.length - 1; i++) parts.push(seg.slice(i, i + 2))
  }
  return parts.join(' ')
}

const cjkSegmentPattern = /[一-鿿]+/g

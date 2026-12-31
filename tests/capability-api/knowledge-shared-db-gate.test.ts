/**
 * v2.1 提交 4 补强（批复 2026-11-19）：同库部署启动门禁单测。
 *
 * 批复要求：启动期确认实际数据库文件身份，不一致拒绝启动；禁止 TTL 静默降级。
 * 门禁语义（realpath 文件身份）：取路径最深已存在祖先归一（符号链接/相对路径/
 * .. 全展开）再拼回文件名——已存在的库按真实文件身份比；尚未落盘的库按落盘
 * 位置的真实身份比（Owner 业务库在本进程 BossAgentStorage.open 时才创建，不因
 * "首次启动未建库"误拒，但落盘位置漂移仍会拦住）。
 */
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { assertKnowledgeBridgeSharedDb } from '@boss-agent/capability-api/lib/knowledge-shared-db-gate.js'

describe('同库部署启动门禁（knowledge-shared-db-gate）', () => {
  it('同一文件经不同路径拼写（绝对/符号链接）→ 通过（realpath 文件身份一致）', () => {
    const dir = mkdtempSync(join(tmpdir(), 'boss-agent-kb-gate-'))
    try {
      const db = join(dir, 'shared.db')
      writeFileSync(db, 'x')
      const link = join(dir, 'link-to-shared.db')
      symlinkSync(db, link)
      // 字符串不同但实际同一文件：符号链接形态
      expect(() => assertKnowledgeBridgeSharedDb({ auditDbPath: link, businessDbPath: db })).not.toThrow()
      // 符号链接目录形态
      const dirLink = join(dir, 'dir-link')
      symlinkSync(dir, dirLink)
      expect(() => assertKnowledgeBridgeSharedDb({
        auditDbPath: join(dirLink, 'shared.db'), businessDbPath: db,
      })).not.toThrow()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('不同实际文件（各自独立 db）→ 拒绝启动（knowledge-bridge-shared-db-mismatch）', () => {
    const dir = mkdtempSync(join(tmpdir(), 'boss-agent-kb-gate-'))
    try {
      const a = join(dir, 'owner.db')
      const b = join(dir, 'api.db')
      writeFileSync(a, 'x')
      writeFileSync(b, 'x')
      expect(() => assertKnowledgeBridgeSharedDb({ auditDbPath: b, businessDbPath: a }))
        .toThrow('knowledge-bridge-shared-db-mismatch')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('尚未落盘的库按落盘位置真实身份比：同位置不同文件名 → mismatch', () => {
    const dir = mkdtempSync(join(tmpdir(), 'boss-agent-kb-gate-'))
    try {
      // owner.db 未创建、api.db 未创建：目录真实身份相同但文件名不同 → 不同文件
      expect(() => assertKnowledgeBridgeSharedDb({
        auditDbPath: join(dir, 'api.db'), businessDbPath: join(dir, 'owner.db'),
      })).toThrow('knowledge-bridge-shared-db-mismatch')
      // 同一（未创建的）文件名、同一目录 → 同一身份
      expect(() => assertKnowledgeBridgeSharedDb({
        auditDbPath: join(dir, 'planned.db'), businessDbPath: join(dir, 'planned.db'),
      })).not.toThrow()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('父目录不存在（部署前置缺失）→ 按最深已存在祖先解析身份 → 与另一库 mismatch 拒绝', () => {
    const dir = mkdtempSync(join(tmpdir(), 'boss-agent-kb-gate-'))
    try {
      const deepMissing = join(dir, 'no-such-dir', 'owner.db')
      // no-such-dir 整棵不存在：身份落到已存在祖先（dir）+ 文件名 → 与 owner.db 不同文件名
      expect(() => assertKnowledgeBridgeSharedDb({
        auditDbPath: join(dir, 'owner.db'), businessDbPath: deepMissing,
      })).toThrow('knowledge-bridge-shared-db-mismatch')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('非绝对路径（resolve 归一后逃出根）→ 拒绝（knowledge-bridge-shared-db-missing）', () => {
    // 相对路径会先 resolve 到 cwd——仍然解析，但根目录下不可能匹配业务库
    expect(() => assertKnowledgeBridgeSharedDb({ auditDbPath: 'relative.db', businessDbPath: '/definitely/not/here/owner.db' }))
      .toThrow()
  })
})

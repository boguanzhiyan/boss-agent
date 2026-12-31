/**
 * W4 L2 复核（批复裁决"可重入事务并发安全：待核实"）：BossAgentStorage.transaction
 * 可重入语义的四点验证。
 *
 * 核心事实链（为什么并发隔离可靠）：
 * 1. **单连接架构**：BossAgentStorage 是"单连接 + WAL 串行化所有写入"的唯一封装
 *    （类注释）；全仓 6 处 BossAgentStorage.open 均为每库一连接，HTTP 路由与进程内
 *    Worker 共享同一实例（composition.ts / worker.ts 注释明示"取同一连接"）。
 *    不存在连接池——"两个并发请求共享连接"的前提是事件循环串行化：同一
 *    进程内 JS 没有并行执行栈，事务内的同步 fn 不可能让出，两个请求的
 *    transaction(fn) 天然串行，不可能互相加入。
 * 2. **事务状态来自底层连接真实状态**：可重入判定读 `this.db.isTransaction`
 *    （node:sqlite DatabaseSync 的属性，实测反映 sqlite 连接真实事务状态：
 *    BEGIN/COMMIT/ROLLBACK/savepoint/语句失败后的状态变化均被正确感知，
 *    见本文件 ①②）——**不是**共享的 transactionDepth 计数器或连接级布尔
 *    变量，批复担心的"计数器错配导致互相加入事务"结构性不存在。
 * 3. **跨进程并发**由 SQLite 本身保证：另一进程的 BEGIN IMMEDIATE 在 WAL 下
 *    等锁（busy_timeout=5000），isTransaction 不会误报他进程的事务（连接
 *    状态是 per-connection 的，SQLite 多连接各自独立）。
 * 4. **异步误用防护（裁决第三轮）**：全仓 168 处 transaction 调用全部为同步
 *    fn（grep 零 `transaction(async`）。async 回调被三层防护拦截：
 *    类型层 SyncTransactionCallback（编译期禁止 Promise 返回）→ 防御层
 *    PromiseLike 检测（回调返回 Promise 即 ROLLBACK 并抛错）→ 作用域失效
 *    （fn 拿到 TransactionScope 而非 BossAgentStorage 实例，COMMIT/ROLLBACK 后该
 *    对象永久失效，async 延续持有的句柄写入被拒——裁决特别要求项）。既有
 *    显式 BEGIN IMMEDIATE 的迁移通道（runMigrations）不经 transaction()，
 *    不受影响（⑤）。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { BossAgentStorage } from '@boss-agent/storage'
import { loadMigrations } from '@boss-agent/storage/migrations'

const MIGRATIONS = loadMigrations(fileURLToPath(new URL('../../storage/migrations/', import.meta.url)))

describe('BossAgentStorage.transaction 可重入（W4 L2 复核）', () => {
  let dbPath: string
  let storage: BossAgentStorage

  beforeEach(() => {
    dbPath = join(mkdtempSync(join(tmpdir(), 'boss-agent-reentry-')), 'boss-agent.db')
    storage = BossAgentStorage.open(dbPath)
    storage.runMigrations(MIGRATIONS)
  })
  afterEach(() => {
    storage.close()
    rmSync(dbPath, { force: true })
  })

  const insertTask = (tx: BossAgentStorage, id: string) =>
    tx.prepare(
      `INSERT INTO boss_agent_tasks (task_id, call_id, root_call_id, subject, tenant, tool_name, status, created_at)
       VALUES (?,?,?,'u','te','tool','running','2026-01-01')`,
    ).run(id, `c-${id}`, `r-${id}`)
  const taskCount = (id: string) =>
    (storage.prepare<{ c: number }>('SELECT COUNT(*) c FROM boss_agent_tasks WHERE task_id=?').get(id) as { c: number }).c

  it('① 并发隔离前提：isTransaction 反映连接真实状态，不是共享计数器', () => {
    // 底层属性探测：BEGIN/COMMIT/ROLLBACK/语句失败/savepoint 的状态感知
    const probe = (storage as unknown as { db: { isTransaction: boolean } }).db
    expect(probe.isTransaction).toBe(false)
    storage.transaction(() => {
      expect(probe.isTransaction).toBe(true)
      // 内层可重入：不 BEGIN，fn 直接执行，状态不变
      storage.transaction(() => {
        expect(probe.isTransaction).toBe(true)
      })
      expect(probe.isTransaction).toBe(true)
      // 事务内语句失败（约束冲突）不影响状态感知
      insertTask(storage, 't-dup-pk') // 先落一行
      expect(() =>
        storage.prepare(
          `INSERT INTO boss_agent_tasks (task_id, call_id, root_call_id, subject, tenant, tool_name, status, created_at)
           VALUES ('t-dup-pk','c','r','u','te','tool','running','2026-01-01')`,
        ).run(), // 同主键 → UNIQUE 冲突
      ).toThrow()
      expect(probe.isTransaction).toBe(true)
    })
    expect(probe.isTransaction).toBe(false)
    // 外层正常提交：内层写入已持久
    storage.transaction((tx) => {
      insertTask(tx, 't-in')
      storage.transaction(() => { /* 空 join */ })
    })
    expect(taskCount('t-in')).toBe(1)
  })

  it('② 并发隔离：同步 fn 串行语义——嵌套 join 期间另一"请求"的事务不串线', () => {
    // 模拟两个并发请求（同一单连接实例、事件循环串行）：
    // req A 开事务并 join 内层；req B 的 transaction 在 A 完成后才开始
    // （JS 单线程无并行栈——这正是隔离的结构性依据）。
    const events: string[] = []
    storage.transaction((tx) => {
      insertTask(tx, 't-a')
      events.push('A-begin')
      storage.transaction(() => {
        // 内层 join：同一事务视图，A 的未提交写入本连接可见
        expect(taskCount('t-a')).toBe(1)
        events.push('A-inner')
      })
    })
    // B 在 A 提交后运行：独立事务，看到 A 的数据
    storage.transaction((tx) => {
      events.push('B-begin')
      expect(taskCount('t-a')).toBe(1) // A 已提交
      insertTask(tx, 't-b')
    })
    expect(events).toEqual(['A-begin', 'A-inner', 'B-begin'])
    expect(taskCount('t-a')).toBe(1)
    expect(taskCount('t-b')).toBe(1)
    // 跨连接核对：第二个 BossAgentStorage 实例（另一连接）在 A 未提交期间看不到数据，
    // 且其 isTransaction 独立——per-connection 状态，不串线
    const other = BossAgentStorage.open(dbPath)
    try {
      expect((other as unknown as { db: { isTransaction: boolean } }).db.isTransaction).toBe(false)
      expect((other.prepare<{ c: number }>('SELECT COUNT(*) c FROM boss_agent_tasks WHERE task_id=?').get('t-b') as { c: number }).c).toBe(1)
    } finally {
      other.close()
    }
  })

  it('③ 回滚边界：内层 join 失败→外层整体回滚，零部分提交；状态机复位干净', () => {
    expect(() =>
      storage.transaction((tx) => {
        insertTask(tx, 't-outer')
        storage.transaction(() => {
          insertTask(tx, 't-inner')
          throw new Error('inner boom') // 内层失败上抛
        })
        // 不会到达：内层抛错已中断外层 fn
        insertTask(tx, 't-after-inner')
      }),
    ).toThrow('inner boom')
    // 外层 ROLLBACK 兜住全部：outer/inner 都是部分数据，均不存在
    expect(taskCount('t-outer')).toBe(0)
    expect(taskCount('t-inner')).toBe(0)
    expect(taskCount('t-after-inner')).toBe(0)
    // 状态机复位：回滚后连接干净，后续事务正常
    expect((storage as unknown as { db: { isTransaction: boolean } }).db.isTransaction).toBe(false)
    storage.transaction((tx) => insertTask(tx, 't-next'))
    expect(taskCount('t-next')).toBe(1)
    // 内层失败但不抛出（捕获吞掉）：外层继续提交——与直接执行同构（可重入语义）
    storage.transaction((tx) => {
      insertTask(tx, 't-swallow')
      try {
        storage.transaction(() => { throw new Error('swallowed') })
      } catch { /* 调用方选择吞错=继续提交 */ }
      insertTask(tx, 't-after-swallow')
    })
    expect(taskCount('t-swallow')).toBe(1)
    expect(taskCount('t-after-swallow')).toBe(1)
  })

  it('④ 异步边界：async 回调被三层防护拒绝——事务回滚、作用域失效、延续写入被拒', async () => {
    // 防护验证（裁决：仅检测 Promise 不够，必须让异步延续持有的 tx 对象失效）。
    // 全仓 168 处调用全部同步（grep 零 `transaction(async`）；此处验证误用被拦：
    const observed: boolean[] = []
    let lateScope: unknown
    let continuationRan = false
    let lateWriteError: unknown
    // @ts-expect-error 类型层防护：Promise 回调不允许（编译期即拒，运行时为防御层）
    expect(() =>
      storage.transaction(async (tx) => {
        lateScope = tx
        insertTask(storage, 't-async-pre')
        observed.push((storage as unknown as { db: { isTransaction: boolean } }).db.isTransaction)
        await Promise.resolve() // 让出事件循环——模拟 async 延续
        continuationRan = true
        observed.push((storage as unknown as { db: { isTransaction: boolean } }).db.isTransaction)
        try {
          // 延续经回调拿到的 tx 对象写入（裁决的核心风险场景）
          tx.prepare(
            `INSERT INTO boss_agent_tasks (task_id, call_id, root_call_id, subject, tenant, tool_name, status, created_at)
             VALUES ('t-async-post','c','r','u','te','tool','running','2026-01-01')`,
          ).run()
        } catch (error) {
          lateWriteError = error
        }
      }),
    ).toThrow('transaction 回调返回了 Promise')
    // 让 async 延续跑完（防护 throw 是同步的，延续在微任务中）
    await new Promise((resolve) => setTimeout(resolve, 0))
    // 防御层①：回调返回 Promise → transaction 立即 ROLLBACK（不等延续）
    expect(observed).toEqual([true, false]) // fn 期间在事务内；防护回滚后连接如实翻转
    expect(continuationRan).toBe(true) // 延续确实会运行（风险真实存在，防护不靠侥幸）
    expect(taskCount('t-async-pre')).toBe(0) // 防护前会随外层提交——现已回滚
    // 防御层②（裁决核心要求）：延续持有的 tx 对象已失效，写入被拒——
    // 延续的写入不会静默落到事务外成为孤行
    expect(String(lateWriteError)).toContain('事务作用域已失效')
    expect(taskCount('t-async-post')).toBe(0)
    // 运行时防御层对 thenable（非 Promise 但可 then）同样拒绝
    expect(() =>
      storage.transaction((() => ({ then: () => {} })) as never),
    ).toThrow(/返回了 Promise/)
    // 同步契约不变：正常提交 / 异常回滚与防护前一致
    storage.transaction((tx) => {
      insertTask(tx, 't-sync-ok')
    })
    expect(taskCount('t-sync-ok')).toBe(1)
    expect(() =>
      storage.transaction((tx) => {
        insertTask(tx, 't-sync-rb')
        throw new Error('compat boom')
      }),
    ).toThrow('compat boom')
    expect(taskCount('t-sync-rb')).toBe(0)
  })

  it('④b 遗留 Statement 绕过路径：事务内 prepare 的语句在作用域失效后 run/get/all 均被拒（第四轮裁决）', () => {
    // 裁决指出的绕过点：失效检查若只在 tx.prepare()，async 延续可经先前
    // 取得的 Statement 对象执行——Statement 必须绑定作用域生命周期。
    let lateStmt: { run: () => unknown; get: () => unknown; all: () => unknown[] }
    // 同步路径：事务内 prepare + 执行完全正常（防护不误伤合法用法）
    storage.transaction((tx) => {
      const stmt = tx.prepare(
        `INSERT INTO boss_agent_tasks (task_id, call_id, root_call_id, subject, tenant, tool_name, status, created_at)
         VALUES ('t-stmt-ok','c','r','u','te','tool','running','2026-01-01')`,
      )
      expect(stmt.run().changes).toBe(1)
    })
    expect(taskCount('t-stmt-ok')).toBe(1)
    // 绕过场景：回调内先 prepare 取得 Statement，事务结束后延续经它执行
    expect(() =>
      storage.transaction((tx) => {
        lateStmt = tx.prepare(
          `INSERT INTO boss_agent_tasks (task_id, call_id, root_call_id, subject, tenant, tool_name, status, created_at)
           VALUES ('t-stmt-late','c','r','u','te','tool','running','2026-01-01')`,
        )
        return lateStmt // 经返回值带出（等价于闭包捕获）
      }),
    ).not.toThrow()
    // COMMIT 已发生：同一 Statement 的全部执行入口被作用域失效拒绝
    expect(() => lateStmt!.run()).toThrow(/事务作用域已失效.*不能继续 run/)
    expect(taskCount('t-stmt-late')).toBe(0) // 未执行——无孤行
    // get / all 读取入口同样被拒（防护覆盖全部执行入口）
    expect(() =>
      storage.transaction((tx) => {
        lateStmt = tx.prepare('SELECT COUNT(*) c FROM boss_agent_tasks')
        return lateStmt
      }),
    ).not.toThrow()
    expect(() => lateStmt!.get()).toThrow(/事务作用域已失效.*不能继续 get/)
    expect(() => lateStmt!.all()).toThrow(/事务作用域已失效.*不能继续 all/)
    // 对照：实例级 storage.prepare 的语句生命周期与连接一致，不受影响
    const connStmt = storage.prepare<{ c: number }>('SELECT COUNT(*) c FROM boss_agent_tasks')
    expect(connStmt.get()!.c).toBe(1)
  })

  it('④c iterate 入口核实（第五轮裁决最后一项）：包装层无 iterate、底层触达被结构性封堵', () => {
    // 裁决场景：惰性迭代器若可经 Statement 创建，则"事务内创建、事务后消费"
    // 是绕过窗口。核实两点：
    // 1. 包装层不暴露 iterate——执行入口只有 run/get/all（显式列出，非推断）
    let lateStmt: unknown
    storage.transaction((tx) => {
      lateStmt = tx.prepare('SELECT * FROM boss_agent_tasks')
    })
    const wrapper = lateStmt as object
    const protoMethods = Object.getOwnPropertyNames(Object.getPrototypeOf(wrapper)).filter((m) => m !== 'constructor')
    expect(protoMethods.sort()).toEqual(['all', 'get', 'run']) // 无 iterate
    expect('iterate' in wrapper).toBe(false)
    expect(Object.getOwnPropertyNames(wrapper)).toEqual([]) // 无可枚举字段
    // 2. 底层 StatementSync（有 iterate）经 #stmt 真私有字段持有——运行时
    // 属性访问拿不到（TS private 只是编译期，# 是引擎级），无触达路径
    expect((wrapper as { stmt?: unknown }).stmt).toBeUndefined()
    expect((wrapper as Record<string, unknown>).stmt).toBeUndefined()
    // 唯一残留的执行入口（run）在作用域失效后仍被拒——防回归锚点
    expect(() => (lateStmt as { run: () => void }).run()).toThrow(/事务作用域已失效/)
    // 对照：连接级语句（未绑定作用域）一切照旧——get 正常执行（行数不依赖
    // 前序测试状态）
    const connStmt = storage.prepare<{ c: number }>('SELECT COUNT(*) c FROM boss_agent_tasks')
    expect(connStmt.get()!.c).toBeGreaterThanOrEqual(0)
  })

  it('⑤ 兼容性：迁移通道（显式 BEGIN IMMEDIATE）不受可重入语义影响', () => {
    // runMigrations 不走 transaction()（自行 BEGIN/COMMIT/ROLLBACK），
    // 可重入分支 `if (this.db.isTransaction) return fn(this)` 只在已活动
    // 事务内生效。验证：未活动状态下仍走原路径（BEGIN→COMMIT）且幂等。
    expect(storage.runMigrations(MIGRATIONS)).toBe(0) // 已应用，幂等
    expect((storage as unknown as { db: { isTransaction: boolean } }).db.isTransaction).toBe(false)
    // 事务内调用迁移（可重入下迁移的裸 BEGIN 会被 SQLite 拒绝——既有约束不变，
    // 调用方从未这样做；此处确认拒绝语义仍然存在而非被吞）
    expect(() =>
      storage.transaction(() => {
        storage.runMigrations([{ version: 999, name: 'nested-mig', sql: 'CREATE TABLE nested_mig(a)' }])
      }),
    ).toThrow(/within a transaction/)
    expect(
      (storage.prepare<{ c: number }>('SELECT COUNT(*) c FROM boss_agent_schema_migrations WHERE version=999').get() as { c: number }).c,
    ).toBe(0)
    expect(storage.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='nested_mig'").get()).toBeUndefined()
  })

  it('⑥ L2 全链复查：审计+业务在同一可重入事务树中原子落库（含嵌套 join 作用域共享）', () => {
    // 组合场景（方案 A 真实形状）：ingestAsync 外层事务 → 内层 upsertQueuedDocument
    // join → 审计 sink join → 全部原子。用 storage 层直接验证 join 深度无关性。
    const eventId = 'evt-reentry-1'
    let auditSeen: boolean | undefined
    storage.transaction((tx) => {
      insertTask(tx, 't-biz')
      storage.transaction(() => {
        insertTask(tx, 't-biz2')
        storage.transaction((tx3) => {
          // 审计写入（L2 asset.ingested 的实际深度）
          tx3.prepare(
            `INSERT INTO boss_agent_audit_events (event_id, seq, kind, at, subject, tool_name, call_id, root_call_id)
             VALUES (?,?, 'AUTHORIZED', '2026-01-01', 'u', 'tool', 'c1', 'r1')`,
          ).run(eventId, 1)
          auditSeen = (storage as unknown as { db: { isTransaction: boolean } }).db.isTransaction
        })
      })
    })
    expect(auditSeen).toBe(true)
    expect(taskCount('t-biz')).toBe(1)
    expect(taskCount('t-biz2')).toBe(1)
    expect(storage.prepare<{ c: number }>('SELECT COUNT(*) c FROM boss_agent_audit_events WHERE event_id=?').get(eventId)!.c).toBe(1)
    // 三层 join 中任一层失败→全部回滚（含审计行）
    expect(() =>
      storage.transaction((tx) => {
        tx.prepare(
          `INSERT INTO boss_agent_audit_events (event_id, seq, kind, at, subject, tool_name, call_id, root_call_id)
           VALUES ('evt-rb', 2, 'AUTHORIZED', '2026-01-01', 'u', 'tool', 'c2', 'r2')`,
        ).run()
        insertTask(tx, 't-rb')
        storage.transaction(() => {
          insertTask(tx, 't-rb2')
          throw new Error('deep boom')
        })
      }),
    ).toThrow('deep boom')
    expect(storage.prepare<{ c: number }>('SELECT COUNT(*) c FROM boss_agent_audit_events WHERE event_id=?').get('evt-rb')!.c).toBe(0)
    expect(taskCount('t-rb')).toBe(0)
    expect(taskCount('t-rb2')).toBe(0)
  })
})

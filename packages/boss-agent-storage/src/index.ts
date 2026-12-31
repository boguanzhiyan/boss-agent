import { closeSync, existsSync, mkdirSync, openSync, chmodSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

export interface Migration {
  version: number
  name: string
  sql: string
  /**
   * 是否按 SQLite 官方"表重建"流程执行（见 runMigrations）。
   * 由 loadMigrations 从 SQL 文件首部的 `-- boss-agent:rebuild-table` 指令解析。
   */
  rebuild?: boolean
}

/**
 * Boss Agent SQLite 存储的唯一连接封装。
 * 单连接 + WAL 串行化所有写入；业务代码只经此包访问数据库。
 */
export class BossAgentStorage {
  private closed = false
  /** 当前活动事务的作用域（外层事务持有者）；事务结束即清除。 */
  private activeScope: TransactionScope | null = null
  private constructor(private readonly db: DatabaseSync, private readonly dbPath: string) {}

  static open(dbPath: string): BossAgentStorage {
    mkdirSync(dirname(dbPath), { recursive: true })
    // 新建文件先以 0600 创建，避免按进程 umask 短暂落地为 0644；
    // 已存在文件也无条件收紧一次（兼容修复前版本创建的 0644 库）。
    if (!existsSync(dbPath)) {
      const fd = openSync(dbPath, 'w', 0o600)
      closeSync(fd)
    }
    chmodSafe(dbPath)
    const db = new DatabaseSync(dbPath)
    // busy_timeout 必须先设：`PRAGMA journal_mode=WAL` 在库尚未是 WAL 时会取写锁，
    // 而默认 busy_timeout=0 会立刻抛 "database is locked"。多 Worker 同时启动
    // （H2 的接管场景）时这就是必现的启动失败，而不是竞争下的偶发。
    db.exec('PRAGMA busy_timeout=5000')
    const journal = db.prepare('PRAGMA journal_mode=WAL').get() as { journal_mode?: string } | undefined
    if (journal?.journal_mode !== 'wal') {
      throw new Error(`存储初始化失败：WAL 未生效（实际 ${String(journal?.journal_mode)}）`)
    }
    db.exec('PRAGMA foreign_keys=ON')
    tightenWalFiles(dbPath)
    return new BossAgentStorage(db, dbPath)
  }

  /** 当前是否处于未提交事务内（W4 L2：审计发射方据此避免嵌套 BEGIN）。 */
  get inTransaction(): boolean {
    return this.db.isTransaction === true
  }

  /**
   * 事务化执行；抛错整体回滚（回滚失败不掩盖原始异常）。
   * 可重入（W4 L2 方案 A）：已有未提交事务时直接加入外层事务执行 fn，不再
   * BEGIN——嵌套回滚交由外层统一负责。此前嵌套调用会抛 "cannot start a
   * transaction within a transaction"，故本语义变化对既有调用方严格 additive。
   *
   * 异步误用防护（W4 L2 复核裁决，第三/四轮）：
   * - 类型层：SyncTransactionCallback 经 F & RejectAsyncReturn<F> 交集约束，
   *   返回 PromiseLike 的回调（含 async fn 与 Promise 工厂）编译期即拒——
   *   编译期类型测试见 tests/storage/storage-transaction-types.test-d.ts；
   * - 防御层：回调返回 PromiseLike 时立即 ROLLBACK 并抛错；
   * - 作用域失效：fn 拿到的是本次调用专属的 TransactionScope（非 BossAgentStorage
   *   实例本身），COMMIT/ROLLBACK 后该对象永久失效，且 prepare 返回的
   *   Statement 同样绑定作用域生命周期（执行入口检查作用域有效性）——
   *   async 延续经事务句柄或遗留 Statement 写入均被拒绝。嵌套 join 传入
   *   外层作用域，外层结束时同样失效。
   *
   * API 契约（第四轮裁决第 3 点，明确不混谈）：运行时防护保证的是**传入的
   * 事务句柄（TransactionScope 及其派生的 Statement）失效**——提交/回滚后
   * 不存在经遗留句柄继续写入的路径。回调闭包若另持有 BossAgentStorage 实例引用，
   * 其 prepare/run 是独立的新连接操作（与其它调用方共享同一单连接语义），
   * 不在本防护范围内——这是既有"单连接共享"架构语义，不是本次防护承诺。
   * 全仓 168 处 src 调用点 grep 复核：事务回调内无外部 storage 另存引用
   * （回调均为内联闭包，只捕获 this.deps.storage 调 transaction 自身）。
   */
  transaction<F extends (tx: TransactionScope) => unknown>(fn: SyncTransactionCallback<F>): ReturnType<F> {
    if (this.db.isTransaction) {
      return fn(this.activeScope ?? TransactionScope.unmanaged(this.db)) as ReturnType<F>
    }
    this.db.exec('BEGIN IMMEDIATE')
    const scope = new TransactionScope(this.db)
    this.activeScope = scope
    try {
      const result = fn(scope) as ReturnType<F>
      assertSyncResult(result)
      this.db.exec('COMMIT')
      return result
    } catch (error) {
      try {
        this.db.exec('ROLLBACK')
      } catch {
        // 连接已失效等情况下回滚本身会失败，保留原始错误。
      }
      throw error
    } finally {
      // 提交与回滚两个终态都必须使作用域失效并解除登记——此后任何持有该
      // 对象的延续（同步闭包或 async 延续）都不能再借它写入。
      scope.invalidate()
      this.activeScope = null
    }
  }

  prepare<T = unknown>(sql: string): Statement<T> {
    return new Statement<T>(this.db.prepare(sql))
  }

  exec(sql: string): void {
    this.db.exec(sql)
  }

  /**
   * 顺序执行未应用的迁移（幂等；跨进程用 BEGIN IMMEDIATE 串行）。
   *
   * `migration.rebuild === true` 的迁移按 SQLite 官方表重建流程执行
   * （https://sqlite.org/lang_altertable.html#otheralter）：
   *   关闭 foreign_keys → BEGIN IMMEDIATE → 执行重建 SQL → PRAGMA foreign_key_check
   *   → 提交 → 恢复 foreign_keys。
   *
   * 为什么必须关 FK：重建要 DROP 被其它表以 ON DELETE RESTRICT 引用的父表；
   * FK 开关在事务内无效，而 defer_foreign_keys 只推迟"提交时"检查、对 RESTRICT
   * 的立即拒绝无效。foreign_key_check 是安全网：引用悬空即回滚。
   * 版本复查与 boss_agent_schema_migrations 写入仍在同一事务内，跨进程语义不变。
   */
  runMigrations(migrations: readonly Migration[]): number {
    this.db.exec(
      'CREATE TABLE IF NOT EXISTS boss_agent_schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL)',
    )
    const select = this.db.prepare('SELECT version FROM boss_agent_schema_migrations')
    const applied = new Set((select.all() as Array<{ version: number }>).map((row) => row.version))
    const versions = new Set<number>()
    const insert = this.db.prepare(
      'INSERT INTO boss_agent_schema_migrations (version, name, applied_at) VALUES (?, ?, ?)',
    )
    let count = 0
    for (const migration of [...migrations].sort((a, b) => a.version - b.version)) {
      if (versions.has(migration.version)) {
        throw new Error(`迁移版本重复：${migration.version}`)
      }
      versions.add(migration.version)
      if (applied.has(migration.version)) continue
      const rebuild = migration.rebuild === true
      if (rebuild) this.db.exec('PRAGMA foreign_keys=OFF')
      // BEGIN IMMEDIATE：跨进程共享同一 SQLite 时先取写锁，第二个进程在此等待；
      // 取锁后必须在事务内复查版本（首个进程可能已提交同一迁移），已应用则回滚跳过。
      this.db.exec('BEGIN IMMEDIATE')
      try {
        const nowApplied = this.db
          .prepare('SELECT 1 AS x FROM boss_agent_schema_migrations WHERE version=?')
          .get(migration.version) as { x: number } | undefined
        if (nowApplied) {
          this.db.exec('ROLLBACK')
          if (rebuild) this.db.exec('PRAGMA foreign_keys=ON')
          continue
        }
        this.db.exec(migration.sql)
        if (rebuild) {
          const dangling = this.db.prepare('PRAGMA foreign_key_check').all()
          if (dangling.length > 0) {
            throw new Error(`重建后存在悬空外键：${JSON.stringify(dangling).slice(0, 500)}`)
          }
        }
        insert.run(migration.version, migration.name, new Date().toISOString())
        this.db.exec('COMMIT')
        if (rebuild) this.db.exec('PRAGMA foreign_keys=ON')
        count++
        tightenWalFiles(this.dbPath)
      } catch (error) {
        try {
          this.db.exec('ROLLBACK')
        } catch {
          // 回滚本身失败时不掩盖迁移的真实错误。
        }
        if (rebuild) this.db.exec('PRAGMA foreign_keys=ON')
        throw new Error(`迁移 ${migration.version} ${migration.name} 失败：${String(error)}`)
      }
    }
    return count
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    try {
      this.db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
    } catch {
      // 关闭时 checkpoint 失败不阻断。
    }
    this.db.close()
  }
}

function chmodSafe(path: string): void {
  try {
    chmodSync(path, 0o600)
  } catch (error) {
    throw new Error(`无法将数据库文件权限收紧为 0600：${path}（${String(error)}）`)
  }
}

/** WAL 模式下 -wal/-shm 在首次写时按 umask 创建，显式收紧。 */
function tightenWalFiles(dbPath: string): void {
  for (const suffix of ['-wal', '-shm']) {
    const file = `${dbPath}${suffix}`
    if (existsSync(file)) chmodSafe(file)
  }
}

/** 供测试在写后立即收紧 WAL 文件权限。 */
export function tightenStorageFiles(dbPath: string): void {
  chmodSafe(dbPath)
  tightenWalFiles(dbPath)
}

/**
 * 事务回调的同步契约（W4 L2 第四轮裁决）：真正编译期排除 Promise 返回。
 *
 * 约束为 F extends (tx) => unknown 且 fn: F & RejectAsyncReturn<F>——当回调
 * 返回 PromiseLike 时 RejectAsyncReturn<F> 解析为 never，交集使参数不可赋值
 * （TS2345），async fn 与 `() => Promise.resolve(...)` 工厂均被拒；void、
 * 原始值、普通对象等同步返回全部正常通过。编译期类型测试：
 * tests/storage/storage-transaction-types.test-d.ts
 */
export type SyncTransactionCallback<F extends (tx: TransactionScope) => unknown> = F & RejectAsyncReturn<F>

/** 回调返回 PromiseLike（async fn / Promise 工厂）→ never；同步返回 → 原类型。 */
type RejectAsyncReturn<F> = F extends (tx: never) => PromiseLike<unknown> ? never : F

/** 运行时检测 async 回调：PromiseLike 一律拒绝（类型层之外的防御层）。 */
function assertSyncResult(result: unknown): void {
  if (
    result !== null &&
    typeof result === 'object' &&
    typeof (result as PromiseLike<unknown>).then === 'function'
  ) {
    throw new Error(
      'transaction 回调返回了 Promise——异步回调不被支持：事务会在回调让出事件循环后立即结束，' +
        'await 之后的写入会脱离事务。请使用同步回调；如需异步编排，请先 await 前置操作再进入 transaction。',
    )
  }
}

/**
 * 单次 transaction 调用的事务作用域（W4 L2 复核裁决：异步误用防护）。
 *
 * 为什么不是直接暴露 BossAgentStorage 实例：fn 闭包若在回调返回后（COMMIT 已发生）
 * 经原实例继续写入，写入会落入隐式自动提交——破坏调用方以为的事务原子性。
 * TransactionScope 在 COMMIT/ROLLBACK 后失效，失效后的写入一律拒绝并指明原因。
 *
 * 兼容性：prepare/exec 覆盖事务内全部合法用法（审批对账、补偿计划、审计
 * append 等全部经 Statement 执行）；事务内不存在 close/runMigrations 用法
 * （grep 核对零调用），故作用域不提供这两个方法即结构性禁止。
 */
export class TransactionScope {
  private active = true
  constructor(private readonly db: DatabaseSync) {}

  /**
   * 兜底路径：理论上不可达——transaction() 开启的事务总有 activeScope，
   * 非本类开启的事务（runMigrations 显式 BEGIN）不会有 transaction() 进入
   * 可重入分支（那会先撞裸 BEGIN 拒绝）。保留以防未来加入第二条开启路径
   * 时遗漏作用域登记：宁可给出不受限的旧语义句柄，也不让内层 fn 拿到 null。
   */
  static unmanaged(db: DatabaseSync): TransactionScope {
    const scope = new TransactionScope(db)
    // unmanaged 作用域随真实连接状态存活，本类无从感知其结束——标记为
    // 长效（active 不会被 invalidate），仅作为兜底不参与失效纪律。
    return scope
  }

  prepare<T = unknown>(sql: string): Statement<T> {
    this.assertActive('prepare')
    // Statement 绑定本作用域：作用域失效后 run/get/all 均被拒（第四轮裁决
    // 指出的绕过点——只检查 prepare 不够，遗留 Statement 必须同生命周期）。
    return new Statement<T>(this.db.prepare(sql), {
      assertUsable: (op: string) => this.assertActive(op),
    })
  }

  exec(sql: string): void {
    this.assertActive('exec')
    this.db.exec(sql)
  }

  /** 提交或回滚后由 transaction() 调用：此后本作用域的写入一律抛错。 */
  invalidate(): void {
    this.active = false
  }

  private assertActive(op: string): void {
    if (!this.active) {
      throw new Error(
        `事务作用域已失效（COMMIT/ROLLBACK 已发生），不能继续 ${op}——` +
          '异步回调在 await 之后持有的事务对象不再可用，写入将脱离事务原子性。',
      )
    }
  }
}

/**
 * 预编译语句。可绑定事务作用域生命周期（W4 L2 第四/五轮裁决）：事务内经
 * TransactionScope.prepare 取得的 Statement 在作用域失效后，run/get/all
 * 执行入口一律抛错——仅检查 tx.prepare() 不够，遗留 Statement 是异步延续
 * 绕过防护的真实路径（裁决指出的绕过点）。实例外直接构造的 Statement
 * （BossAgentStorage.prepare，生命周期与连接一致）不绑定作用域，行为不变。
 *
 * iterate 入口（第五轮裁决最后一项）：本包装层**不暴露 iterate**——底层
 * node:sqlite StatementSync 有 iterate（惰性迭代器，存在"创建于事务内、
 * 消费于事务后"的绕过窗口），但执行入口只有上述三个方法；包裹时用
 * #stmt 真私有字段（非 TS private）持有底层对象，结构性杜绝从包装对象
 * 触达底层 StatementSync.iterate（含运行时属性访问）——入口不存在，
 * 不存在"创建时有效、消费时漏检"的路径（定向测试证明）。
 */
export class Statement<T> {
  #stmt: import('node:sqlite').StatementSync
  /** 绑定的作用域；undefined = 未绑定（连接级语句，无失效检查）。 */
  #scope?: { assertUsable(op: string): void }

  constructor(stmt: import('node:sqlite').StatementSync, scope?: { assertUsable(op: string): void }) {
    this.#stmt = stmt
    this.#scope = scope
  }

  all(...params: unknown[]): T[] {
    this.#scope?.assertUsable('all')
    return this.#stmt.all(...normalizeParams(params)) as T[]
  }

  get(...params: unknown[]): T | undefined {
    this.#scope?.assertUsable('get')
    return this.#stmt.get(...normalizeParams(params)) as T | undefined
  }

  run(...params: unknown[]): { changes: number; lastInsertRowid: number | bigint } {
    this.#scope?.assertUsable('run')
    const result = this.#stmt.run(...normalizeParams(params))
    return { changes: Number(result.changes), lastInsertRowid: result.lastInsertRowid }
  }
}

/** node:sqlite 不接受布尔参数，统一转 0/1。 */
function normalizeParams(params: unknown[]): SqlValue[] {
  return params.map((value): SqlValue => {
    if (typeof value === 'boolean') return value ? 1 : 0
    return value as SqlValue
  })
}

type SqlValue = null | number | bigint | string | Uint8Array

import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

export interface Migration {
  version: number
  name: string
  sql: string
  /** SQL 首部含 `-- boss-agent:rebuild-table` 指令：按 SQLite 官方表重建流程执行。 */
  rebuild?: boolean
}

const REBUILD_DIRECTIVE = /^\s*--\s*boss-agent:rebuild-table\s*$/m

/**
 * 迁移加载器。SQL 权威源在仓库根 storage/migrations/；
 * boss-agent-storage 包不内置 SQL，避免双份漂移。
 */
export function loadMigrations(migrationsDir: string): Migration[] {
  return readdirSync(migrationsDir)
    .filter((file) => /^\d{4}-.+\.sql$/.test(file))
    .sort()
    .map((file) => {
      const [versionPart, ...rest] = file.replace(/\.sql$/, '').split('-')
      const sql = readFileSync(join(migrationsDir, file), 'utf8')
      const migration: Migration = {
        version: Number(versionPart),
        name: rest.join('-'),
        sql,
      }
      // 指令只在本文件被识别；重建语义由迁移作者显式声明，不按 SQL 内容猜测。
      if (REBUILD_DIRECTIVE.test(sql)) migration.rebuild = true
      return migration
    })
}

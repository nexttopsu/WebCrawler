import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { Database } from 'ormlet'
import { defineModels } from '../../database/models/index.js'
import { runMigrations } from '../../database/migrations/index.js'

/**
 * 创建一个可直接使用的新 SQLite 库。
 *
 * 用独立的临时连接建表并执行全部迁移，完成后立即关闭；不触碰业务 singleton，
 * 因此创建过程不会影响当前正在使用的库，也不要求任务空闲。
 * 新库首次被选中后，服务重启时 `initDatabase()` 会发现迁移已全部应用。
 */
export function createDatabaseFile(file: string): void {
  mkdirSync(dirname(file), { recursive: true })
  const db = new Database(file, { busyTimeout: 5000, journalMode: 'WAL' })
  try {
    defineModels(db)
    runMigrations(db)
  } finally {
    db.close()
  }
}

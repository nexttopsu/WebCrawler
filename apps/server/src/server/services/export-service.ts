/**
 * 清洗并导出数据库快照（供手机端扫码下载）。
 *
 * 流程刻意分成「快照 → 清洗 → 发布」三步，任何一步失败都不会碰到源库：
 *  1. `VACUUM INTO` 从源库拉一份一致性快照（源库用只读连接打开，绝不写入）；
 *     直接拷 `.db` 在 WAL 模式下会读到撕裂页，`VACUUM INTO` 顺带合并 WAL 并压掉空闲页；
 *  2. 在快照上做清洗：删无关表、清空 rawHtml、剔除空壳文章、VACUUM；
 *  3. 落回普通日志模式（`journal_mode=DELETE`）后发布到 `resources/database/`，
 *     手机端只读打开时不再依赖 `-wal` / `-shm` 侧车文件。
 */
import { copyFileSync, existsSync, mkdirSync, rmSync, statSync, unlinkSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { DatabaseSync } from 'node:sqlite'
import { basename, extname, resolve } from 'node:path'
import { ConflictError, NotFoundError } from '../errors.js'
import { listDatabaseFiles } from '../lib/database-registry.js'
import { resolveExportDir, toExportUrl } from '../lib/export-files.js'

/** 客户端只需要的表；其余（日志、错误、调试样本、代理、插件、调度…）一律不导出。 */
const KEEP_TABLES = new Set(['article', 'site', 'category'])

/** 正文短于该长度的行视为采集失败的空壳，直接剔除。 */
export const MIN_CONTENT_LENGTH = 50

export interface ExportResult {
  name: string
  url: string
  size: number
  articleCount: number
  /** 被丢弃的表名，便于确认清洗范围。 */
  droppedTables: string[]
  /** 因正文过短被删除的文章数。 */
  removedArticles: number
  /** 是否覆盖了同名旧文件（同一天重复导出）。 */
  replaced: boolean
}

/** 导出是重 IO 操作，同进程内只允许一个在跑。 */
let running = false

export function isExportRunning(): boolean {
  return running
}

/** 本地日期戳：`20261201`。 */
function dateStamp(now: Date): string {
  const y = now.getFullYear()
  const m = String(now.getMonth() + 1).padStart(2, '0')
  const d = String(now.getDate()).padStart(2, '0')
  return `${y}${m}${d}`
}

/** SQLite 字符串字面量转义（路径含单引号时也不会拼坏语句）。 */
function quotePath(file: string): string {
  return `'${file.replace(/\\/g, '/').replace(/'/g, "''")}'`
}

function countArticles(db: DatabaseSync, table = 'article'): number {
  const row = db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number } | undefined
  return Number(row?.n ?? 0)
}

/** 删除不需要的表；先删视图与触发器，避免它们引用到已删的表。 */
function dropUnusedTables(db: DatabaseSync): string[] {
  const views = db
    .prepare("SELECT name FROM sqlite_master WHERE type IN ('view','trigger')")
    .all() as Array<{ name: string }>
  for (const item of views) {
    db.exec(`DROP VIEW IF EXISTS "${item.name}"`)
    db.exec(`DROP TRIGGER IF EXISTS "${item.name}"`)
  }

  const tables = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
    .all() as Array<{ name: string }>

  const dropped: string[] = []
  for (const item of tables) {
    const name = item.name
    if (name.startsWith('sqlite_')) continue // sqlite_sequence 等系统表不可删
    if (KEEP_TABLES.has(name)) continue
    db.exec(`DROP TABLE IF EXISTS "${name}"`)
    dropped.push(name)
  }
  return dropped
}

/**
 * 导出一份清洗后的库。
 *
 * @param sourceName 数据目录中的库文件名（`webcrawler.db`）
 * @param now 生成日期戳用，测试可注入
 */
export function exportCleanedDatabase(sourceName: string, now: Date = new Date()): ExportResult {
  const source = listDatabaseFiles().find((item) => item.name === sourceName)
  if (!source) throw new NotFoundError(`数据库文件 ${sourceName} 不存在`)
  if (running) throw new ConflictError('已有导出任务正在进行，请稍后再试')

  running = true
  const snapshot = resolve(tmpdir(), `webcrawler-export-${randomUUID()}.db`)
  const exportDir = resolveExportDir()
  const ext = extname(source.name) || '.db'
  const base = basename(source.name, ext)
  const outName = `${base}-${dateStamp(now)}${ext}`
  const outFile = resolve(exportDir, outName)

  try {
    mkdirSync(exportDir, { recursive: true })

    // 1) 一致性快照：只读连接，不动源库
    const src = new DatabaseSync(source.file, { readOnly: true })
    try {
      src.exec(`VACUUM INTO ${quotePath(snapshot)}`)
    } finally {
      src.close()
    }

    // 2) 在快照上清洗
    let articleCount = 0
    let removedArticles = 0
    let droppedTables: string[] = []

    const db = new DatabaseSync(snapshot)
    try {
      db.exec('PRAGMA busy_timeout = 5000')
      droppedTables = dropUnusedTables(db)
      db.exec('UPDATE article SET rawHtml = NULL')

      const before = countArticles(db)
      db.exec(
        `DELETE FROM article WHERE content IS NULL OR length(trim(content)) < ${MIN_CONTENT_LENGTH}`,
      )
      articleCount = countArticles(db)
      removedArticles = before - articleCount

      db.exec('VACUUM')
      // 3) 落回普通日志模式：只读端不再需要 -wal / -shm
      db.exec('PRAGMA journal_mode = DELETE')
    } finally {
      db.close()
    }

    // 4) 发布：先删同名的旧文件（含残留侧车文件），再拷入
    const replaced = existsSync(outFile)
    for (const suffix of ['', '-wal', '-shm']) rmSync(outFile + suffix, { force: true })
    copyFileSync(snapshot, outFile)

    return {
      name: outName,
      url: toExportUrl(outName),
      size: statSync(outFile).size,
      articleCount,
      droppedTables,
      removedArticles,
      replaced,
    }
  } finally {
    for (const suffix of ['', '-wal', '-shm', '-journal']) rmSync(snapshot + suffix, { force: true })
    try {
      if (existsSync(snapshot)) unlinkSync(snapshot)
    } catch {
      // 清理失败不影响导出结果
    }
    running = false
  }
}

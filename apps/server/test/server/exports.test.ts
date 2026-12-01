import { existsSync, mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { call, startTestApp, stopTestApp } from './helpers/app.js'

/**
 * 数据导出接口。
 *
 * 重点验证三件事：清洗规则真的生效（只留三张表、清空 rawHtml、剔除空壳）、
 * 文件名符合「原名-日期」，以及下载路由支持 Range 与路径穿越拦截。
 */

const dirs: string[] = []
const previousDataDir = process.env.WEBCRAWLER_DATA_DIR
const previousResourcesDir = process.env.RESOURCES_DIR

afterEach(() => {
  stopTestApp()
  if (previousDataDir === undefined) delete process.env.WEBCRAWLER_DATA_DIR
  else process.env.WEBCRAWLER_DATA_DIR = previousDataDir
  if (previousResourcesDir === undefined) delete process.env.RESOURCES_DIR
  else process.env.RESOURCES_DIR = previousResourcesDir
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/** 造一个含无关表、rawHtml 与空壳文章的源库。 */
function setup(): { dataDir: string; exportDir: string } {
  const dataDir = mkdtempSync(join(tmpdir(), 'wc-export-data-'))
  const exportDir = mkdtempSync(join(tmpdir(), 'wc-export-out-'))
  dirs.push(dataDir, exportDir)

  const file = join(dataDir, 'src.db')
  const db = new DatabaseSync(file)
  try {
    db.exec('CREATE TABLE article (id INTEGER PRIMARY KEY, title TEXT, content TEXT, rawHtml TEXT, url TEXT) STRICT')
    db.exec('CREATE TABLE site (id INTEGER PRIMARY KEY, name TEXT) STRICT')
    db.exec('CREATE TABLE category (id INTEGER PRIMARY KEY, name TEXT) STRICT')
    db.exec('CREATE TABLE crawl_log (id INTEGER PRIMARY KEY, message TEXT) STRICT')
    db.exec("INSERT INTO site (id, name) VALUES (1, '示例站点')")
    db.exec("INSERT INTO category (id, name) VALUES (1, '示例栏目')")
    db.exec("INSERT INTO crawl_log (id, message) VALUES (1, '不该出现在导出库中')")
    const insert = db.prepare('INSERT INTO article (id, title, content, rawHtml, url) VALUES (?, ?, ?, ?, ?)')
    insert.run(1, '长文一', '正'.repeat(200), '<p>原始 HTML</p>', 'https://example.com/1')
    insert.run(2, '长文二', '文'.repeat(120), '<p>原始 HTML</p>', 'https://example.com/2')
    insert.run(3, '空壳', '太短', '<p>原始 HTML</p>', 'https://example.com/3')
  } finally {
    db.close()
  }

  process.env.WEBCRAWLER_DATA_DIR = dataDir
  process.env.RESOURCES_DIR = exportDir
  return { dataDir, exportDir }
}

describe('数据导出接口', () => {
  it('清洗后导出到 resources/database，只留三张表并清空 rawHtml', async () => {
    const { exportDir } = setup()
    const app = startTestApp()

    const empty = await call(app, '/api/system/exports')
    expect(empty.status).toBe(200)
    expect(empty.body.data.files).toEqual([])
    expect(empty.body.data.minContentLength).toBe(50)

    const response = await call(app, '/api/system/exports', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ source: 'src.db' }),
    })

    expect(response.status).toBe(200)
    const result = response.body.data
    expect(result.name).toMatch(/^src-\d{8}\.db$/)
    expect(result.url).toBe(`/resources/database/${encodeURIComponent(result.name)}`)
    expect(result.articleCount).toBe(2)
    expect(result.removedArticles).toBe(1)
    expect(result.droppedTables).toContain('crawl_log')
    expect(result.droppedTables).not.toContain('article')

    const file = join(exportDir, 'database', result.name)
    expect(existsSync(file)).toBe(true)
    expect(statSync(file).size).toBeGreaterThan(0)
    // 导出后不应留下 WAL 侧车文件
    expect(existsSync(`${file}-wal`)).toBe(false)

    const check = new DatabaseSync(file, { readOnly: true })
    try {
      const tables = (
        check.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as Array<{
          name: string
        }>
      ).map((row) => row.name)
      expect(tables).toEqual(['article', 'category', 'site'])

      const stats = check
        .prepare('SELECT COUNT(*) AS n, SUM(CASE WHEN rawHtml IS NULL THEN 1 ELSE 0 END) AS cleared FROM article')
        .get() as { n: number; cleared: number }
      expect(stats.n).toBe(2)
      expect(stats.cleared).toBe(2)

      const journal = check.prepare('PRAGMA journal_mode').get() as { journal_mode: string }
      expect(journal.journal_mode).toBe('delete')
    } finally {
      check.close()
    }

    const list = await call(app, '/api/system/exports')
    expect(list.body.data.files.map((item: { name: string }) => item.name)).toEqual([result.name])
  })

  it('下载路由支持 Range，越界返回 416，非法文件名被拦截', async () => {
    setup()
    const app = startTestApp()

    const created = await call(app, '/api/system/exports', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ source: 'src.db' }),
    })
    const url = created.body.data.url as string
    const size = created.body.data.size as number

    const full = await app.request(url)
    expect(full.status).toBe(200)
    expect(full.headers.get('accept-ranges')).toBe('bytes')
    expect(full.headers.get('content-length')).toBe(String(size))
    expect(full.headers.get('content-type')).toBe('application/vnd.sqlite3')

    const partial = await app.request(url, { headers: { range: 'bytes=0-15' } })
    expect(partial.status).toBe(206)
    expect(partial.headers.get('content-range')).toBe(`bytes 0-15/${size}`)
    const head = Buffer.from(await partial.arrayBuffer()).toString('latin1')
    expect(head).toBe('SQLite format 3\u0000')

    const invalid = await app.request(url, { headers: { range: `bytes=${size}-` } })
    expect(invalid.status).toBe(416)

    // 路径穿越：编码后的 ..%2F 不能命中任何真实文件
    const traversal = await app.request('/resources/database/..%2F..%2Fpackage.json')
    expect(traversal.status).toBe(404)
  })

  it('删除导出文件后列表为空，重复删除返回 404', async () => {
    setup()
    const app = startTestApp()

    const created = await call(app, '/api/system/exports', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ source: 'src.db' }),
    })
    const name = created.body.data.name as string

    const removed = await call(app, `/api/system/exports/${encodeURIComponent(name)}`, { method: 'DELETE' })
    expect(removed.status).toBe(200)
    expect(removed.body.data).toEqual({ name, deleted: true })

    const again = await call(app, `/api/system/exports/${encodeURIComponent(name)}`, { method: 'DELETE' })
    expect(again.status).toBe(404)
  })

  it('源库不存在时返回 404', async () => {
    setup()
    const app = startTestApp()

    const response = await call(app, '/api/system/exports', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ source: 'missing.db' }),
    })
    expect(response.status).toBe(404)
  })
})

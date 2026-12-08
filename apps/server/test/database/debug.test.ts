/**
 * 调试样本表已并入业务库（迁移 009 建表，迁移 010 把「可覆盖」换成「可用」）。
 *
 * 关注三件事：
 * 1. 主库初始化后 `debug_sample` 表与索引必须可用；
 * 2. `enabled` 默认可用，旧的 `overridable` 列已不再使用；
 * 3. 调试数据服务通过主连接读写，切库时样本跟着切。
 */
import { afterEach, describe, expect, it } from 'vitest'
import {
  closeDatabase,
  getDatabaseContext,
  initDatabase,
} from '../../src/database/index.js'

afterEach(() => {
  closeDatabase()
})

describe('调试样本表（业务库内）', () => {
  it('主库初始化后自动建表并记录迁移', () => {
    const context = initDatabase({ file: ':memory:' })

    expect(context.migrations.map((item) => item.id)).toEqual(
      expect.arrayContaining([9, 10]),
    )
    const tables = context.db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all() as unknown as Array<{ name: string }>
    expect(tables.map((row) => row.name)).toContain('debug_sample')

    const indexes = context.db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'debug_sample'")
      .all() as unknown as Array<{ name: string }>
    expect(indexes.map((row) => row.name)).toContain('ux_debug_sample_url')
    expect(indexes.map((row) => row.name)).toContain('ix_debug_sample_created_at')
  })

  it('写入后能读回，enabled 默认为可用', () => {
    initDatabase({ file: ':memory:' })
    const db = getDatabaseContext().db

    db.prepare(
      `INSERT INTO debug_sample (url, raw, statusCode, contentType, createdAt, updatedAt)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(
      'https://debug.local/a',
      '<html></html>',
      200,
      'html',
      '2026-01-01T00:00:00.000Z',
      '2026-01-01T00:00:00.000Z',
    )

    const row = db
      .prepare('SELECT url, enabled FROM debug_sample WHERE url = ?')
      .get('https://debug.local/a') as unknown as { url: string; enabled: number }
    expect(row.url).toBe('https://debug.local/a')
    expect(row.enabled).toBe(1)
  })

  it('迁移 010 把旧的 overridable 列换成 enabled', () => {
    const context = initDatabase({ file: ':memory:' })
    const columns = context.db
      .prepare('PRAGMA table_info(debug_sample)')
      .all() as unknown as Array<{ name: string }>
    const names = columns.map((column) => column.name)
    expect(names).toContain('enabled')
    expect(names).not.toContain('overridable')
  })

  it('同网址唯一索引生效', () => {
    initDatabase({ file: ':memory:' })
    const db = getDatabaseContext().db
    const insert = () =>
      db
        .prepare(
          `INSERT INTO debug_sample (url, raw, createdAt, updatedAt)
           VALUES (?, ?, ?, ?)`,
        )
        .run('https://debug.local/dup', '', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')

    insert()
    expect(insert).toThrow()
  })
})

import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { call, getTestRuntime, startTestApp, stopTestApp } from './helpers/app.js'

const dirs: string[] = []
let previousDataDir: string | undefined

afterEach(() => {
  stopTestApp()
  if (previousDataDir === undefined) delete process.env.WEBCRAWLER_DATA_DIR
  else process.env.WEBCRAWLER_DATA_DIR = previousDataDir
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function setup(): string {
  const dir = mkdtempSync(join(tmpdir(), 'wc-db-routes-'))
  dirs.push(dir)
  writeFileSync(join(dir, 'webcrawler.db'), '')
  writeFileSync(join(dir, 'backup.db'), '')
  writeFileSync(join(dir, 'current.txt'), 'webcrawler.db\n')
  previousDataDir = process.env.WEBCRAWLER_DATA_DIR
  process.env.WEBCRAWLER_DATA_DIR = dir
  return dir
}

describe('数据库文件管理接口', () => {
  it('列出目录中的库并标记当前选中项', async () => {
    setup()
    const app = startTestApp()

    const response = await call(app, '/api/system/databases')
    expect(response.status).toBe(200)
    expect(response.body.data.files.map((item: { name: string }) => item.name)).toEqual([
      'backup.db',
      'webcrawler.db',
    ])
    expect(response.body.data.selectedName).toBe('webcrawler.db')
    expect(response.body.data.locked).toBe(false)
  })

  it('创建新库后出现在列表中，且不改变当前指针', async () => {
    const dir = setup()
    const app = startTestApp()

    const response = await call(app, '/api/system/databases/create', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'archive.db' }),
    })

    expect(response.status).toBe(200)
    expect(response.body.data).toMatchObject({ name: 'archive.db', created: true })
    expect(existsSync(join(dir, 'archive.db'))).toBe(true)
    expect(statSync(join(dir, 'archive.db')).size).toBeGreaterThan(0)
    expect(readFileSync(join(dir, 'current.txt'), 'utf8').trim()).toBe('webcrawler.db')

    const list = await call(app, '/api/system/databases')
    expect(list.body.data.files.map((item: { name: string }) => item.name)).toContain('archive.db')
  })

  it('拒绝创建重名库与非法文件名', async () => {
    setup()
    const app = startTestApp()
    const post = (name: string) =>
      call(app, '/api/system/databases/create', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name }),
      })

    expect((await post('webcrawler.db')).status).toBe(409)
    expect((await post('../escape.db')).status).toBe(400)
    expect((await post('plain.txt')).status).toBe(400)
  })

  it('选择其他库时写入指针文件', async () => {
    const dir = setup()
    const app = startTestApp()

    const response = await call(app, '/api/system/databases/select', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'backup.db' }),
    })

    expect(response.status).toBe(200)
    expect(response.body.data.changed).toBe(true)
    expect(response.body.data.restartRequired).toBe(true)
    expect(readFileSync(join(dir, 'current.txt'), 'utf8').trim()).toBe('backup.db')
  })

  it('采集中拒绝切换', async () => {
    const dir = setup()
    const app = startTestApp()
    const runtime = getTestRuntime() as unknown as { running: Map<number, unknown> }
    runtime.running.set(1, { controller: new AbortController(), pauseRequested: false })

    try {
      const response = await call(app, '/api/system/databases/select', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'backup.db' }),
      })

      expect(response.status).toBe(409)
      expect(readFileSync(join(dir, 'current.txt'), 'utf8').trim()).toBe('webcrawler.db')
    } finally {
      runtime.running.delete(1)
    }
  })

  it('拒绝目录外的文件名', async () => {
    const dir = setup()
    const app = startTestApp()

    const response = await call(app, '/api/system/databases/select', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: '../escape.db' }),
    })

    expect(response.status).toBe(400)
    expect(readFileSync(join(dir, 'current.txt'), 'utf8').trim()).toBe('webcrawler.db')
  })
})

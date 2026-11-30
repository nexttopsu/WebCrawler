import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  DEFAULT_DATABASE_NAME,
  findProjectRoot,
  getDataDir,
  listDatabaseFiles,
  resolveDatabaseFile,
  writeSelectedName,
} from '../../src/server/lib/database-registry.js'

const dirs: string[] = []

function envFor(dir: string): NodeJS.ProcessEnv {
  return { WEBCRAWLER_DATA_DIR: dir }
}

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'wc-db-registry-'))
  dirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('数据库目录与指针文件', () => {
  it('默认目录固定在项目根目录，不受启动目录影响', () => {
    const root = findProjectRoot()
    expect(existsSync(join(root, 'pnpm-workspace.yaml'))).toBe(true)
    expect(getDataDir({})).toBe(join(root, 'database'))
    expect(getDataDir(envFor(tempDir()))).not.toBe(join(root, 'database'))
  })

  it('扫描库文件、忽略 WAL 附属文件与指针文件', () => {
    const dir = tempDir()
    for (const name of ['webcrawler.db', 'backup.sqlite3', 'capture.db-wal', 'current.txt']) {
      writeFileSync(join(dir, name), name === 'current.txt' ? 'backup.sqlite3\n' : '')
    }

    const files = listDatabaseFiles(envFor(dir))
    expect(files.map((item) => item.name)).toEqual(['backup.sqlite3', 'webcrawler.db'])
    expect(files.find((item) => item.name === 'backup.sqlite3')?.selected).toBe(true)
    expect(files.find((item) => item.name === 'webcrawler.db')?.selected).toBe(false)
  })

  it('指针缺失、损坏或指向不存在文件时一律回退默认库', () => {
    const dir = tempDir()
    const env = envFor(dir)

    expect(resolveDatabaseFile(env)).toMatchObject({
      name: DEFAULT_DATABASE_NAME,
      source: 'default',
    })

    writeFileSync(join(dir, 'current.txt'), '../escape.db\n')
    expect(resolveDatabaseFile(env)).toMatchObject({
      name: DEFAULT_DATABASE_NAME,
      source: 'default',
    })

    writeFileSync(join(dir, 'current.txt'), 'missing.db\n')
    expect(resolveDatabaseFile(env)).toMatchObject({
      name: DEFAULT_DATABASE_NAME,
      source: 'default',
    })

    writeFileSync(join(dir, DEFAULT_DATABASE_NAME), '')
    writeFileSync(join(dir, 'current.txt'), `${DEFAULT_DATABASE_NAME}\n`)
    expect(resolveDatabaseFile(env)).toMatchObject({
      name: DEFAULT_DATABASE_NAME,
      source: 'pointer',
    })
  })

  it('解析优先级：环境变量 > 指针 > 默认', () => {
    const dir = tempDir()
    writeFileSync(join(dir, 'profile.db'), '')

    expect(resolveDatabaseFile(envFor(dir)).name).toBe(DEFAULT_DATABASE_NAME)
    expect(resolveDatabaseFile(envFor(dir)).source).toBe('default')

    writeSelectedName('profile.db', envFor(dir))
    expect(resolveDatabaseFile(envFor(dir)).name).toBe('profile.db')
    expect(resolveDatabaseFile(envFor(dir)).source).toBe('pointer')

    const fromEnv = resolveDatabaseFile({ ...envFor(dir), DATABASE_FILE: join(dir, 'custom.db') })
    expect(fromEnv.name).toBe('custom.db')
    expect(fromEnv.source).toBe('env')
  })

  it('指针文件只接受纯文件名', () => {
    const dir = tempDir()
    writeFileSync(join(dir, 'safe.db'), '')

    expect(() => writeSelectedName('../escape.db', envFor(dir))).toThrow('不合法')
    expect(() => writeSelectedName('missing.db', envFor(dir))).toThrow('不存在')

    writeSelectedName('safe.db', envFor(dir))
    expect(readFileSync(join(dir, 'current.txt'), 'utf8').trim()).toBe('safe.db')
  })
})

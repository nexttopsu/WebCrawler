import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { basename, dirname, isAbsolute, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const DEFAULT_DATABASE_NAME = 'webcrawler.db'
export const POINTER_FILE_NAME = 'current.txt'

const DB_EXTENSIONS = new Set(['.db', '.sqlite', '.sqlite3'])
const NAME_PATTERN = /^[^\\/:*?"<>|\r\n]+\.(?:db|sqlite|sqlite3)$/i

export type DatabaseFileSource = 'env' | 'pointer' | 'default'

export interface DatabaseFileInfo {
  name: string
  file: string
  size: number
  modifiedAt: string
  selected: boolean
}

export interface DatabaseFileResolution {
  file: string
  name: string
  source: DatabaseFileSource
}

/**
 * 项目根目录：从当前模块位置向上查找 `pnpm-workspace.yaml`。
 *
 * 用模块位置而不是 `process.cwd()`，确保从仓库根、`apps/server` 或其它目录
 * 启动时，数据目录都落在同一个地方（方便直接打开 `database/` 修改库文件）。
 */
export function findProjectRoot(): string {
  let dir = dirname(fileURLToPath(import.meta.url))
  for (;;) {
    if (existsSync(resolve(dir, 'pnpm-workspace.yaml'))) return dir
    const parent = dirname(dir)
    if (parent === dir) return process.cwd()
    dir = parent
  }
}

/** 数据库目录：默认 `<项目根>/database`，可用 WEBCRAWLER_DATA_DIR 覆盖。 */
export function getDataDir(env: NodeJS.ProcessEnv = process.env): string {
  const raw = env.WEBCRAWLER_DATA_DIR?.trim()
  return raw ? resolve(raw) : resolve(findProjectRoot(), 'database')
}

/** 指针文件：只存选中的文件名，不存路径，目录整体搬迁后仍然有效。 */
export function getPointerFile(env: NodeJS.ProcessEnv = process.env): string {
  return resolve(getDataDir(env), POINTER_FILE_NAME)
}

/** 文件名白名单校验：只允许纯文件名，杜绝路径穿越。 */
export function isValidDatabaseName(name: string): boolean {
  return NAME_PATTERN.test(name.trim())
}

/**
 * 读取指针并返回选中文件与来源。
 *
 * 容错：指针缺失、内容非法、指向的文件不存在或读不动时，一律回退默认库
 * `webcrawler.db`，并把来源标记为 `default`，避免把无效指针当成用户的选择。
 */
export function readSelectedState(
  env: NodeJS.ProcessEnv = process.env,
): { name: string; source: 'pointer' | 'default' } {
  const pointer = getPointerFile(env)
  if (!existsSync(pointer)) return { name: DEFAULT_DATABASE_NAME, source: 'default' }
  try {
    const name = readFileSync(pointer, 'utf8').trim()
    if (isValidDatabaseName(name) && existsSync(resolve(getDataDir(env), name))) {
      return { name, source: 'pointer' }
    }
  } catch {
    // 指针文件读不动时按未配置处理
  }
  return { name: DEFAULT_DATABASE_NAME, source: 'default' }
}

/** 当前选中的文件名（兼容旧调用方）。 */
export function readSelectedName(env: NodeJS.ProcessEnv = process.env): string {
  return readSelectedState(env).name
}

/** 原子写入指针文件。目标库必须已经存在于数据目录中。 */
export function writeSelectedName(name: string, env: NodeJS.ProcessEnv = process.env): void {
  const trimmed = name.trim()
  if (!isValidDatabaseName(trimmed)) throw new Error('数据库文件名不合法')
  const dir = getDataDir(env)
  const target = resolve(dir, trimmed)
  if (!existsSync(target)) throw new Error(`数据库文件不存在：${trimmed}`)

  mkdirSync(dir, { recursive: true })
  const pointer = getPointerFile(env)
  const tmp = `${pointer}.tmp`
  writeFileSync(tmp, `${trimmed}\n`, 'utf8')
  renameSync(tmp, pointer)
}

/** 扫描数据目录中的所有 SQLite 库文件。 */
export function listDatabaseFiles(env: NodeJS.ProcessEnv = process.env): DatabaseFileInfo[] {
  const dir = getDataDir(env)
  if (!existsSync(dir)) return []

  const selected = readSelectedName(env)
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && DB_EXTENSIONS.has(entry.name.slice(entry.name.lastIndexOf('.')).toLowerCase()))
    .map((entry) => {
      const file = resolve(dir, entry.name)
      const stat = statSync(file)
      return {
        name: entry.name,
        file,
        size: stat.size,
        modifiedAt: stat.mtime.toISOString(),
        selected: entry.name === selected,
      }
    })
    .sort((a, b) => a.name.localeCompare(b.name))
}

/**
 * 启动配置解析：显式环境变量 > 指针文件 > 默认库。
 *
 * env 由部署方指定，优先级最高；一旦设置，界面上的选择不会在重启后生效。
 */
export function resolveDatabaseFile(env: NodeJS.ProcessEnv = process.env): DatabaseFileResolution {
  const fromEnv = env.DATABASE_FILE?.trim()
  if (fromEnv) {
    const file = isAbsolute(fromEnv) ? fromEnv : resolve(fromEnv)
    return { file, name: basename(file), source: 'env' }
  }

  const { name, source } = readSelectedState(env)
  return {
    file: resolve(getDataDir(env), name),
    name,
    source,
  }
}

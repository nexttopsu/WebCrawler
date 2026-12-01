/**
 * 导出目录（`resources/database/`）的定位、扫描与删除。
 *
 * 清洗后的库放这里，由 `GET /resources/**` 直接静态托管，手机扫码即可下载：
 * 不需要接口、不需要鉴权、断点续传由静态服务天然提供。
 */
import { existsSync, readdirSync, statSync, unlinkSync } from 'node:fs'
import { resolve } from 'node:path'
import { resolveResourcesDir } from './resources.js'

/** 资源根下的子目录名。 */
export const EXPORT_SUBDIR = 'database'

/** 对外 URL 前缀：与静态托管路由保持一致。 */
export const EXPORT_URL_PREFIX = '/resources/database'

/** 与数据目录同款命名约束：只允许单个文件名，天然挡住路径穿越。 */
const NAME_PATTERN = /^[^\\/:*?"<>|\r\n]+\.(?:db|sqlite|sqlite3)$/i

export interface ExportFileInfo {
  name: string
  size: number
  modifiedAt: string
  /** 可直接拼到服务地址后面的下载路径。 */
  url: string
}

/** 导出目录：`<resources>/database`。 */
export function resolveExportDir(env: NodeJS.ProcessEnv = process.env): string {
  return resolve(resolveResourcesDir(env), EXPORT_SUBDIR)
}

export function isValidExportName(name: string): boolean {
  return NAME_PATTERN.test(name)
}

/** 把文件名拼成相对 URL（中文/空格等需要编码）。 */
export function toExportUrl(name: string): string {
  return `${EXPORT_URL_PREFIX}/${encodeURIComponent(name)}`
}

/** 扫描导出目录；目录不存在或读取失败时返回空数组，不抛错。 */
export function listExportFiles(env: NodeJS.ProcessEnv = process.env): ExportFileInfo[] {
  const dir = resolveExportDir(env)
  if (!existsSync(dir)) return []

  const files: ExportFileInfo[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isFile()) continue
    if (!NAME_PATTERN.test(entry.name)) continue
    try {
      const stats = statSync(resolve(dir, entry.name))
      files.push({
        name: entry.name,
        size: stats.size,
        modifiedAt: stats.mtime.toISOString(),
        url: toExportUrl(entry.name),
      })
    } catch {
      // 单个文件读不到时跳过，不影响列表
    }
  }
  return files.sort((a, b) => b.modifiedAt.localeCompare(a.modifiedAt))
}

/** 把导出文件名解析为绝对路径；名字非法返回 undefined。 */
export function resolveExportFile(
  name: string,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  if (!isValidExportName(name)) return undefined
  const dir = resolveExportDir(env)
  const target = resolve(dir, name)
  // 二次确认仍在导出目录内（NAME_PATTERN 已排除分隔符，这里是兜底）
  if (!target.startsWith(dir + '\\') && !target.startsWith(dir + '/')) return undefined
  return target
}

/** 删除导出文件；文件不存在返回 false。 */
export function deleteExportFile(name: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const file = resolveExportFile(name, env)
  if (!file || !existsSync(file)) return false
  unlinkSync(file)
  return true
}

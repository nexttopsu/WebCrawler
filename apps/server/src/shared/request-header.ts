import type { SiteSnapshot } from './crawl.js'

/**
 * 站点级自定义请求头。
 *
 * 存在 `site.headers` 里，是一个 JSON 数组：
 * `[{ name: 'Cookie', value: 'a=1; b=2', disabled: false }]`。
 *
 * 采集时按「站点域名」匹配后注入请求；响应带回 `Set-Cookie` 时，
 * **只更新已存在且未停用的 Cookie 项**，没有 Cookie 项就不写入 ——
 * 避免把第三方 Cookie 悄悄塞进站点配置。
 */

/** 一条请求头。 */
export interface HeaderItem {
  name: string
  value: string
  /** 停用后不参与请求，也不会被 Set-Cookie 回写 */
  disabled: boolean
}

/** 单站点请求头条数上限：够用即可，避免一条配置把请求头撑爆。 */
export const MAX_HEADER_ITEMS = 50
export const MAX_HEADER_NAME_LENGTH = 100
export const MAX_HEADER_VALUE_LENGTH = 8192

/** RFC 7230 的 token 字符集：名称里不能出现空格、冒号等破坏请求行的字符。 */
export const HEADER_NAME_PATTERN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/

/** 是否是 Cookie 头（大小写不敏感）。 */
export function isCookieHeaderName(name: string): boolean {
  return name.trim().toLowerCase() === 'cookie'
}

/**
 * 解析库里的 JSON。
 *
 * 宽松处理：坏数据不应该让整个站点读不出来，无法识别的条目直接跳过。
 */
export function parseHeaderItems(raw: string | null | undefined): HeaderItem[] {
  if (!raw) return []
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return []
  }
  if (!Array.isArray(parsed)) return []

  const items: HeaderItem[] = []
  for (const entry of parsed) {
    if (!entry || typeof entry !== 'object') continue
    const record = entry as Record<string, unknown>
    const name = typeof record.name === 'string' ? record.name.trim() : ''
    if (!name) continue
    items.push({
      name,
      value: typeof record.value === 'string' ? record.value : String(record.value ?? ''),
      disabled: record.disabled === true,
    })
  }
  return items
}

/** 序列化为库里的 JSON。 */
export function serializeHeaderItems(items: readonly HeaderItem[]): string {
  return JSON.stringify(items.map((item) => ({ name: item.name, value: item.value, disabled: item.disabled })))
}

/**
 * 归一化：去空白、丢空名称、同名去重（后者覆盖前者、位置保留第一次出现）。
 *
 * 同名请求头在 HTTP 里只能有一个值（Cookie 例外，但由注入层合并），
 * 留着两条只会让「到底发的是哪个」变成玄学。
 *
 * 入参允许 `disabled` 缺省：接口层没传时按「启用」处理。
 */
export function normalizeHeaderItems(
  items: readonly { name: string; value: string; disabled?: boolean }[],
): HeaderItem[] {
  const merged = new Map<string, HeaderItem>()
  for (const item of items) {
    const name = item.name.trim()
    if (!name) continue
    merged.set(name.toLowerCase(), {
      name,
      value: item.value,
      disabled: item.disabled === true,
    })
  }
  return [...merged.values()]
}

/**
 * 站点请求头的运行时来源。
 *
 * 引擎不直接依赖数据库，由应用层注入实现（见 `site-header-service`）：
 * - `resolve`：本次请求该带哪些头，null 表示不带；
 * - `recordCookies`：把响应的 `Set-Cookie` 回写到站点配置。
 */
export interface SiteHeaderSource {
  resolve(site: SiteSnapshot, url: string): Record<string, string> | null
  recordCookies(site: SiteSnapshot, url: string, setCookies: readonly string[]): void
}

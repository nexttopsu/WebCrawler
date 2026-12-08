/**
 * Cookie 字符串工具。
 *
 * 请求层与服务层共用：
 * - 请求层用它在一个请求的多跳重定向之间维持 Cookie 罐（登录跳转要靠它）；
 * - 服务层用它把响应的 `Set-Cookie` 合并回站点配置里已有的 Cookie 字段。
 *
 * 作用域按域名判定：Cookie 只发给「设置它的域及其子域」，
 * 重定向到第三方域时不会把站点登录态带过去。
 */

/** 从 URL 取主机名（小写、去结尾的点）；非法地址返回 null。 */
export function hostnameOf(url: string): string | null {
  try {
    return new URL(url).hostname.toLowerCase().replace(/\.$/, '')
  } catch {
    return null
  }
}

/** `host` 是否属于 `domain`：相等，或为它的子域。 */
export function hostMatchesDomain(host: string, domain: string): boolean {
  const target = domain.trim().toLowerCase().replace(/^\./, '').replace(/\.$/, '')
  if (!target) return false
  const source = host.trim().toLowerCase().replace(/\.$/, '')
  if (!source) return false
  return source === target || source.endsWith(`.${target}`)
}

/** `a=1; b=2` → `[['a', '1'], ['b', '2']]`；空串返回空数组。 */
export function parseCookiePairs(value: string): Array<[string, string]> {
  const pairs: Array<[string, string]> = []
  for (const part of value.split(';')) {
    const item = part.trim()
    if (!item) continue
    const eq = item.indexOf('=')
    if (eq <= 0) {
      pairs.push([item, ''])
      continue
    }
    pairs.push([item.slice(0, eq).trim(), item.slice(eq + 1).trim()])
  }
  return pairs
}

/** 键值对 → `a=1; b=2`。 */
export function serializeCookiePairs(pairs: Iterable<readonly [string, string]>): string {
  return [...pairs].map(([name, value]) => `${name}=${value}`).join('; ')
}

interface ParsedSetCookie {
  name: string
  value: string
  /** `Domain` 属性（已去掉前导点）；未设置时为 null，表示只属于请求主机 */
  domain: string | null
  /** `Max-Age<=0` 或 `Expires` 已过期：这条 Cookie 应当被删除 */
  expired: boolean
}

/** 解析一条 `Set-Cookie`。只关心名称、值与作用域，其余属性（Path / HttpOnly / SameSite）对采集无影响。 */
function parseSetCookie(raw: string): ParsedSetCookie | null {
  const segments = raw.split(';')
  const first = segments[0] ?? ''
  const eq = first.indexOf('=')
  if (eq <= 0) return null

  const name = first.slice(0, eq).trim()
  if (!name) return null
  const value = first.slice(eq + 1).trim()

  let domain: string | null = null
  let maxAge: number | undefined
  let expires: number | undefined

  for (const segment of segments.slice(1)) {
    const index = segment.indexOf('=')
    const key = (index === -1 ? segment : segment.slice(0, index)).trim().toLowerCase()
    const val = index === -1 ? '' : segment.slice(index + 1).trim()

    if (key === 'domain') {
      const normalized = val.toLowerCase().replace(/^\./, '').replace(/\.$/, '')
      if (normalized) domain = normalized
    } else if (key === 'max-age') {
      const parsed = Number(val)
      if (Number.isFinite(parsed)) maxAge = parsed
    } else if (key === 'expires') {
      const parsed = Date.parse(val)
      if (Number.isFinite(parsed)) expires = parsed
    }
  }

  const expired =
    (maxAge !== undefined && maxAge <= 0) || (expires !== undefined && expires <= Date.now())

  return { name, value, domain, expired }
}

/** 一个请求内的 Cookie 罐。键为「域名 + 名称」，同名 Cookie 在不同域下互不覆盖。 */
export interface CookieJar {
  entries: Map<string, { name: string; value: string; domain: string }>
}

function jarKey(domain: string, name: string): string {
  return `${domain}\n${name}`
}

/** 创建 Cookie 罐；`initial` 里的 Cookie 视为属于 `host`。 */
export function createCookieJar(initial?: Record<string, string>, host?: string): CookieJar {
  const jar: CookieJar = { entries: new Map() }
  const scope = host?.trim().toLowerCase() ?? ''
  if (initial && scope) {
    for (const [name, value] of Object.entries(initial)) {
      jar.entries.set(jarKey(scope, name), { name, value, domain: scope })
    }
  }
  return jar
}

/** 把一批 `Set-Cookie` 应用到罐里；不属于当前主机的域直接丢弃。 */
export function applySetCookies(jar: CookieJar, setCookies: readonly string[], requestHost: string): void {
  for (const raw of setCookies) {
    const parsed = parseSetCookie(raw)
    if (!parsed) continue

    const domain = parsed.domain ?? requestHost
    if (!hostMatchesDomain(requestHost, domain)) continue

    const key = jarKey(domain, parsed.name)
    if (parsed.expired) {
      jar.entries.delete(key)
      continue
    }
    jar.entries.set(key, { name: parsed.name, value: parsed.value, domain })
  }
}

/** 取发给 `host` 的 Cookie 键值；没有可用 Cookie 时返回 undefined。 */
export function cookiesFor(jar: CookieJar, host: string): Record<string, string> | undefined {
  const result: Record<string, string> = {}
  let count = 0
  for (const entry of jar.entries.values()) {
    if (!hostMatchesDomain(host, entry.domain)) continue
    result[entry.name] = entry.value
    count += 1
  }
  return count > 0 ? result : undefined
}

/**
 * 把 `Set-Cookie` 合并进一段 Cookie 头字符串。
 *
 * 服务层回写站点配置时用它：已有键原地替换、新键追加、过期键删除，
 * 顺序保持不变，避免每次请求都把 Cookie 串重排。
 */
export function mergeSetCookies(
  current: string,
  setCookies: readonly string[],
  requestHost: string,
): string {
  const jar = createCookieJar(
    Object.fromEntries(parseCookiePairs(current)),
    requestHost,
  )
  applySetCookies(jar, setCookies, requestHost)
  return serializeCookiePairs(
    [...jar.entries.values()].map((entry) => [entry.name, entry.value] as [string, string]),
  )
}

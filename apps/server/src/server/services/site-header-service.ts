import { getModels, isDatabaseInitialized } from '../../database/index.js'
import {
  hostMatchesDomain,
  hostnameOf,
  isCookieHeaderName,
  mergeSetCookies,
  normalizeHeaderItems,
  parseCookiePairs,
  parseHeaderItems,
  serializeCookiePairs,
  serializeHeaderItems,
  type HeaderItem,
  type SiteHeaderSource,
  type SiteSnapshot,
} from '../../shared/index.js'

/**
 * 站点请求头的运行时解析与 Cookie 回写。
 *
 * 三件事：
 * 1. **匹配**：请求地址的主机名等于站点域名，或是它的子域时才注入
 *    （`api.example.com` 能拿到 `example.com` 的配置，`passport.other.com` 拿不到）；
 * 2. **注入**：停用的条目跳过；多条 Cookie 项合并成一个 Cookie 头；
 * 3. **回写**：响应里的 `Set-Cookie` 只更新**已存在且未停用**的 Cookie 项，
 *    没有 Cookie 项就不写入。写入走内存缓存 + 防抖落库，避免每篇文一次 UPDATE。
 */

/** 回写落库的防抖间隔：一篇文一次请求，攒 1 秒再写一次就够。 */
const FLUSH_DELAY_MS = 1000

interface CacheEntry {
  items: HeaderItem[]
  /** 内存里有尚未落库的改动 */
  dirty: boolean
}

const cache = new Map<number, CacheEntry>()
const timers = new Map<number, ReturnType<typeof setTimeout>>()

function siteIdOf(site: SiteSnapshot): number | null {
  const id = Number(site.id)
  return Number.isInteger(id) && id > 0 ? id : null
}

/** 读缓存，未命中时从库里取一次。 */
function loadEntry(siteId: number): CacheEntry {
  const cached = cache.get(siteId)
  if (cached) return cached

  const row = getModels().site.findById(siteId)
  const entry: CacheEntry = {
    items: normalizeHeaderItems(parseHeaderItems(row?.headers)),
    dirty: false,
  }
  cache.set(siteId, entry)
  return entry
}

/**
 * 站点配置被改写（或站点被删除）后清掉缓存，下次请求重新读库。
 *
 * 这里**不刷盘**：调用方（site-service）刚刚把新配置写进库，
 * 把旧缓存刷回去只会把用户刚保存的请求头覆盖掉。
 * 还没落库的 Cookie 更新随缓存一起丢弃——用户已经整份重写了配置。
 */
export function invalidateSiteHeaders(siteId: number): void {
  cache.delete(siteId)
  const timer = timers.get(siteId)
  if (timer) {
    clearTimeout(timer)
    timers.delete(siteId)
  }
}

/** 切换数据库后调用：旧库的站点配置不能继续沿用。 */
export function resetSiteHeaderCache(): void {
  for (const timer of timers.values()) clearTimeout(timer)
  timers.clear()
  cache.clear()
}

/** 立即把某个站点的改动写回库（幂等，没有改动时直接返回）。 */
export function flushSiteHeaders(siteId: number): void {
  const entry = cache.get(siteId)
  if (!entry?.dirty) return

  const timer = timers.get(siteId)
  if (timer) {
    clearTimeout(timer)
    timers.delete(siteId)
  }

  entry.dirty = false
  try {
    getModels().site.update(siteId, { headers: serializeHeaderItems(entry.items) })
  } catch {
    // 落库失败不阻塞采集：标回脏，等下一次请求或进程退出前再试
    entry.dirty = true
  }
}

/** 把全部待写改动落库，供停机流程调用。 */
export function flushAllSiteHeaders(): void {
  for (const siteId of cache.keys()) flushSiteHeaders(siteId)
}

function scheduleFlush(siteId: number): void {
  if (timers.has(siteId)) return
  const timer = setTimeout(() => {
    timers.delete(siteId)
    flushSiteHeaders(siteId)
  }, FLUSH_DELAY_MS)
  // 不因为一次待写就把进程留在事件循环里
  timer.unref?.()
  timers.set(siteId, timer)
}

/** 本次请求是否该带站点请求头；不带时返回 null。 */
export function resolveSiteHeaders(site: SiteSnapshot, url: string): Record<string, string> | null {
  const host = hostnameOf(url)
  if (!host || !hostMatchesDomain(host, site.domain)) return null

  const siteId = siteIdOf(site)
  if (siteId === null) return null
  // 没有初始化数据库（引擎单测、插件上下文单测）就等于没有站点配置，
  // 不去抛错打断采集主流程
  if (!isDatabaseInitialized()) return null

  const items = loadEntry(siteId).items
  if (items.length === 0) return null

  const headers: Record<string, string> = {}
  const cookiePairs: Array<[string, string]> = []

  for (const item of items) {
    if (item.disabled) continue
    if (isCookieHeaderName(item.name)) {
      cookiePairs.push(...parseCookiePairs(item.value))
      continue
    }
    headers[item.name] = item.value
  }

  // 多条 Cookie 项合并成一个头：HTTP 不允许重复的 Cookie
  if (cookiePairs.length > 0) headers.Cookie = serializeCookiePairs(cookiePairs)

  return Object.keys(headers).length > 0 ? headers : null
}

/** 生效请求头的三个来源（站点级 < 规则 < 本次运行选项）。 */
export interface EffectiveHeaderSource {
  site: SiteSnapshot
  /** 目标地址：决定站点级请求头是否注入 */
  url: string
  /** 规则 `request.headers` */
  ruleHeaders?: Record<string, string>
  /** 本次运行（测试器 / 任务选项）显式给的请求头 */
  requestHeaders?: Record<string, string>
}

/**
 * 解析「发给某个地址」的生效请求头，供插件用 `ctx.request` 时直接复用。
 *
 * 合并顺序与引擎 `fetchPage` 完全一致：站点级 < 规则 < 本次运行选项，
 * 后者更具体所以覆盖前者。差别只有一处，也是这里存在的理由：
 *
 * **跨域直接返回空对象**。站点 Cookie 只能发给站点自己的域，
 * 插件里抓微信公众号、图片 CDN 这类外链时不能把登录态带过去；
 * 规则 / 运行选项里的头同样按这个规则处理——它们是为这个站配的。
 *
 * 站点域名为空（规则测试器没有真实站点）时不做域名校验，原样合并。
 */
export function resolveEffectiveHeaders(source: EffectiveHeaderSource): Record<string, string> {
  const { site, url, ruleHeaders, requestHeaders } = source
  const host = hostnameOf(url)

  // 没有站点域名 = 规则测试器这类临时上下文，无从校验，按用户填的来
  const crossDomain = site.domain !== '' && host !== null && !hostMatchesDomain(host, site.domain)
  if (crossDomain) return {}

  return {
    ...(resolveSiteHeaders(site, url) ?? {}),
    ...ruleHeaders,
    ...requestHeaders,
  }
}

/**
 * 把响应的 `Set-Cookie` 回写到站点配置。
 *
 * 规则与需求一致：**没有启用的 Cookie 项就什么都不做**，
 * 避免把第三方埋点 Cookie 写成站点配置。
 */
export function recordSiteCookies(
  site: SiteSnapshot,
  url: string,
  setCookies: readonly string[],
): void {
  if (setCookies.length === 0) return

  const host = hostnameOf(url)
  if (!host || !hostMatchesDomain(host, site.domain)) return

  const siteId = siteIdOf(site)
  if (siteId === null) return

  const entry = loadEntry(siteId)
  const cookieItem = entry.items.find((item) => isCookieHeaderName(item.name) && !item.disabled)
  if (!cookieItem) return

  const next = mergeSetCookies(cookieItem.value, setCookies, host)
  if (next === cookieItem.value) return

  cookieItem.value = next
  entry.dirty = true
  scheduleFlush(siteId)
}

/** 引擎使用的实现。 */
export const siteHeaderSource: SiteHeaderSource = {
  resolve: resolveSiteHeaders,
  recordCookies: recordSiteCookies,
}

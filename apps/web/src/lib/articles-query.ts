/**
 * 文章列表的 URL 查询参数。
 *
 * 分页和筛选条件共用一套地址栏状态：解析时把非法值退回默认值，
 * 序列化时只写非默认值，方便复制链接、刷新和浏览器前进后退。
 */
import type { LocationQuery, LocationQueryRaw, LocationQueryValue } from 'vue-router'

export type ArticleDetailStatus = '' | 'pending' | 'collected' | 'failed'

export interface ArticleListState {
  page: number
  pageSize: number
  keyword: string
  siteId?: number
  categoryId?: number
  detailStatus: ArticleDetailStatus
  /** [开始, 结束]，与 el-date-picker 的 datetimerange 值一致 */
  range: [string, string] | null
}

export const DEFAULT_PAGE_SIZE = 20
/** 与后端 paginationFields 的 pageSize 上限保持一致。 */
const MAX_PAGE_SIZE = 100

/** 本模块负责的参数：写入前先从 query 中清掉，避免残留旧值。 */
const MANAGED_KEYS = [
  'page',
  'pageSize',
  'keyword',
  'siteId',
  'categoryId',
  'detailStatus',
  'createdFrom',
  'createdTo',
] as const

const DETAIL_STATUSES = new Set(['pending', 'collected', 'failed'])

/** 地址栏里重复出现同一个参数时只取第一个（vue-router 会解析成数组）。 */
function firstValue(
  raw: LocationQueryValue | LocationQueryValue[] | undefined,
  trim = true,
): string | undefined {
  const value = Array.isArray(raw) ? raw[0] : raw
  if (value == null) return undefined
  const text = trim ? String(value).trim() : String(value)
  return text === '' ? undefined : text
}

function positiveInt(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback
  const value = Number(raw)
  return Number.isInteger(value) && value > 0 ? value : fallback
}

function isoDate(raw: string | undefined): string | undefined {
  return raw && !Number.isNaN(Date.parse(raw)) ? raw : undefined
}

/** URL → 列表状态。 */
export function parseArticleListQuery(query: LocationQuery): ArticleListState {
  const detailStatus = firstValue(query.detailStatus)
  const from = isoDate(firstValue(query.createdFrom))
  const to = isoDate(firstValue(query.createdTo))
  // 关键词保留原始空白，保证「状态 → URL → 状态」往返一致，不会触发多余请求；
  // 纯空白视为空，避免把 trim 后为空的关键词发给后端导致 400。
  const rawKeyword = firstValue(query.keyword, false) ?? ''
  return {
    page: positiveInt(firstValue(query.page), 1),
    pageSize: Math.min(positiveInt(firstValue(query.pageSize), DEFAULT_PAGE_SIZE), MAX_PAGE_SIZE),
    keyword: rawKeyword.trim() ? rawKeyword : '',
    siteId: positiveInt(firstValue(query.siteId), 0) || undefined,
    categoryId: positiveInt(firstValue(query.categoryId), 0) || undefined,
    detailStatus: detailStatus && DETAIL_STATUSES.has(detailStatus)
      ? (detailStatus as ArticleDetailStatus)
      : '',
    range: from && to ? [from, to] : null,
  }
}

/** 列表状态 → URL：在现有 query 上改写，其他业务参数原样保留。 */
export function writeArticleListQuery(query: LocationQuery, state: ArticleListState): LocationQueryRaw {
  const next: LocationQueryRaw = { ...query }
  for (const key of MANAGED_KEYS) delete next[key]

  if (state.page !== 1) next.page = String(state.page)
  if (state.pageSize !== DEFAULT_PAGE_SIZE) next.pageSize = String(state.pageSize)
  if (state.keyword.trim()) next.keyword = state.keyword
  if (state.siteId) next.siteId = String(state.siteId)
  if (state.categoryId) next.categoryId = String(state.categoryId)
  if (state.detailStatus) next.detailStatus = state.detailStatus
  if (state.range?.[0] && state.range[1]) {
    next.createdFrom = state.range[0]
    next.createdTo = state.range[1]
  }
  return next
}

/** 比较两个 query 是否等价，避免无变化时触发路由导航。 */
export function sameLocationQuery(a: LocationQueryRaw, b: LocationQuery): boolean {
  const keys = Object.keys(a)
  if (keys.length !== Object.keys(b).length) return false
  return keys.every((key) => {
    const left = a[key]
    const right = b[key]
    if (Array.isArray(left) || Array.isArray(right)) {
      if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false
      return left.every((value, index) => String(value) === String(right[index]))
    }
    return left === right
  })
}

/** 比较两个列表状态是否等价，避免 URL 自写回时重复请求。 */
export function sameArticleListState(a: ArticleListState, b: ArticleListState): boolean {
  return (
    a.page === b.page &&
    a.pageSize === b.pageSize &&
    a.keyword === b.keyword &&
    a.siteId === b.siteId &&
    a.categoryId === b.categoryId &&
    a.detailStatus === b.detailStatus &&
    (a.range?.[0] ?? null) === (b.range?.[0] ?? null) &&
    (a.range?.[1] ?? null) === (b.range?.[1] ?? null)
  )
}

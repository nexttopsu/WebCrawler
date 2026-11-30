import { describe, expect, it } from 'vitest'
import type { LocationQuery } from 'vue-router'
import {
  parseArticleListQuery,
  sameArticleListState,
  sameLocationQuery,
  writeArticleListQuery,
  type ArticleListState,
} from '../src/lib/articles-query'

function state(overrides: Partial<ArticleListState> = {}): ArticleListState {
  return {
    page: 1,
    pageSize: 20,
    keyword: '',
    detailStatus: '',
    range: null,
    ...overrides,
  }
}

describe('parseArticleListQuery', () => {
  it('空 query 回退到默认值', () => {
    expect(parseArticleListQuery({})).toEqual(state())
  })

  it('解析全部筛选与分页参数，重复参数取第一个', () => {
    const query: LocationQuery = {
      page: '3',
      pageSize: '50',
      keyword: ['战争', '和平'],
      siteId: '7',
      categoryId: '12',
      detailStatus: 'failed',
      createdFrom: '2026-11-01T00:00:00.000+08:00',
      createdTo: '2026-11-30T23:59:59.999+08:00',
    }
    expect(parseArticleListQuery(query)).toEqual(
      state({
        page: 3,
        pageSize: 50,
        keyword: '战争',
        siteId: 7,
        categoryId: 12,
        detailStatus: 'failed',
        range: ['2026-11-01T00:00:00.000+08:00', '2026-11-30T23:59:59.999+08:00'],
      }),
    )
  })

  it('非法值安全回退，pageSize 收敛到后端上限', () => {
    const query: LocationQuery = {
      page: '0',
      pageSize: '999',
      siteId: '-1',
      categoryId: 'abc',
      detailStatus: 'bogus',
      createdFrom: 'not-a-date',
      createdTo: '2026-11-30T00:00:00.000Z',
    }
    expect(parseArticleListQuery(query)).toEqual(state({ pageSize: 100 }))
  })

  it('关键词保留首尾空白，纯空白视为空', () => {
    expect(parseArticleListQuery({ keyword: '  战争  ' }).keyword).toBe('  战争  ')
    expect(parseArticleListQuery({ keyword: '   ' }).keyword).toBe('')
  })
})

describe('writeArticleListQuery', () => {
  it('默认值不写入，保留无关参数', () => {
    const query = writeArticleListQuery({ tab: 'all', keyword: '旧词', page: '2' }, state())
    expect(query).toEqual({ tab: 'all' })
  })

  it('写入非默认的分页与筛选条件', () => {
    const query = writeArticleListQuery(
      {},
      state({
        page: 2,
        pageSize: 50,
        keyword: '战争',
        siteId: 7,
        categoryId: 12,
        detailStatus: 'collected',
        range: ['2026-11-01T00:00:00.000Z', '2026-11-30T00:00:00.000Z'],
      }),
    )
    expect(query).toEqual({
      page: '2',
      pageSize: '50',
      keyword: '战争',
      siteId: '7',
      categoryId: '12',
      detailStatus: 'collected',
      createdFrom: '2026-11-01T00:00:00.000Z',
      createdTo: '2026-11-30T00:00:00.000Z',
    })
  })

  it('解析与序列化往返一致（含关键词空白）', () => {
    const original = state({
      page: 4,
      keyword: '  战争  ',
      siteId: 7,
      range: ['2026-11-01T00:00:00.000Z', '2026-11-30T00:00:00.000Z'],
    })
    expect(parseArticleListQuery(writeArticleListQuery({}, original))).toEqual(original)
  })
})

describe('比较函数', () => {
  it('sameLocationQuery 比较出现顺序不敏感', () => {
    expect(sameLocationQuery({ page: '2', keyword: '战争' }, { keyword: '战争', page: '2' })).toBe(true)
    expect(sameLocationQuery({ page: '2' }, { page: '3' })).toBe(false)
    expect(sameLocationQuery({ keyword: ['a', 'b'] }, { keyword: ['a', 'b'] })).toBe(true)
  })

  it('sameArticleListState 比较 range 的空值', () => {
    expect(sameArticleListState(state(), state())).toBe(true)
    expect(sameArticleListState(state(), state({ range: null }))).toBe(true)
    expect(sameArticleListState(state(), state({ page: 2 }))).toBe(false)
    expect(
      sameArticleListState(state({ range: ['a', 'b'] }), state({ range: ['a', 'c'] })),
    ).toBe(false)
  })
})

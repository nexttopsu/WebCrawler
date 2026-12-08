import { describe, expect, it } from 'vitest'
import {
  applySetCookies,
  cookiesFor,
  createCookieJar,
  hostMatchesDomain,
  mergeSetCookies,
  parseCookiePairs,
} from '../../src/shared/cookie.js'
import {
  normalizeHeaderItems,
  parseHeaderItems,
  serializeHeaderItems,
} from '../../src/shared/request-header.js'

describe('hostMatchesDomain', () => {
  it('相等或子域命中', () => {
    expect(hostMatchesDomain('example.com', 'example.com')).toBe(true)
    expect(hostMatchesDomain('www.example.com', 'example.com')).toBe(true)
    expect(hostMatchesDomain('a.b.example.com', 'example.com')).toBe(true)
  })

  it('同后缀但不是子域时不命中', () => {
    expect(hostMatchesDomain('notexample.com', 'example.com')).toBe(false)
    expect(hostMatchesDomain('example.com.evil.com', 'example.com')).toBe(false)
    expect(hostMatchesDomain('other.com', 'example.com')).toBe(false)
  })

  it('域名前导点与结尾点、大小写都能归一', () => {
    expect(hostMatchesDomain('WWW.Example.COM', '.example.com.')).toBe(true)
  })
})

describe('parseCookiePairs', () => {
  it('按分号拆分并去掉空白', () => {
    expect(parseCookiePairs(' a=1 ; b = 2 ;; c=')).toEqual([
      ['a', '1'],
      ['b', '2'],
      ['c', ''],
    ])
  })

  it('空串返回空数组', () => {
    expect(parseCookiePairs('')).toEqual([])
  })
})

describe('mergeSetCookies', () => {
  it('新 Cookie 追加、同名 Cookie 原地替换', () => {
    expect(mergeSetCookies('sid=old; keep=1', ['sid=new'], 'example.com')).toBe('sid=new; keep=1')
    expect(mergeSetCookies('a=1', ['b=2'], 'example.com')).toBe('a=1; b=2')
  })

  it('Max-Age<=0 视为删除', () => {
    expect(mergeSetCookies('a=1; b=2', ['a=; Max-Age=0'], 'example.com')).toBe('b=2')
  })

  it('Expires 已过期视为删除，未过期保留', () => {
    expect(
      mergeSetCookies('a=1', ['a=; Expires=Thu, 01 Jan 1970 00:00:00 GMT'], 'example.com'),
    ).toBe('')
    expect(
      mergeSetCookies('a=1', ['a=2; Expires=Fri, 01 Jan 2100 00:00:00 GMT'], 'example.com'),
    ).toBe('a=2')
  })

  it('只接收当前站点域的 Set-Cookie', () => {
    expect(mergeSetCookies('a=1', ['tracker=9; Domain=other.com'], 'example.com')).toBe('a=1')
    // 父域下发的 Cookie 仍然接收
    expect(mergeSetCookies('a=1', ['sid=2; Domain=.example.com'], 'www.example.com')).toBe(
      'a=1; sid=2',
    )
  })

  it('值里带等号也能正确保留', () => {
    expect(mergeSetCookies('', ['token=abc=='], 'example.com')).toBe('token=abc==')
  })
})

describe('Cookie 罐的作用域', () => {
  it('只把 Cookie 发给设置它的域及其子域', () => {
    const jar = createCookieJar({ sid: '1' }, 'example.com')
    expect(cookiesFor(jar, 'www.example.com')).toEqual({ sid: '1' })
    expect(cookiesFor(jar, 'other.com')).toBeUndefined()
  })

  it('重定向到第三方域时不会带上站点 Cookie', () => {
    const jar = createCookieJar({ sid: '1' }, 'example.com')
    applySetCookies(jar, ['jump=1; Domain=passport.example.com'], 'passport.example.com')
    expect(cookiesFor(jar, 'example.com')).toEqual({ sid: '1' })
    expect(cookiesFor(jar, 'passport.example.com')).toEqual({ sid: '1', jump: '1' })
    expect(cookiesFor(jar, 'cdn.other.com')).toBeUndefined()
  })
})

describe('站点请求头 JSON', () => {
  it('坏数据不抛错，只跳过无法识别的条目', () => {
    expect(parseHeaderItems('not json')).toEqual([])
    expect(parseHeaderItems('{}')).toEqual([])
    expect(parseHeaderItems('[null, {"name":"  "}, {"name":"Cookie","value":"a=1"}]')).toEqual([
      { name: 'Cookie', value: 'a=1', disabled: false },
    ])
  })

  it('序列化后能原样读回', () => {
    const items = [{ name: 'Cookie', value: 'a=1; b=2', disabled: true }]
    expect(parseHeaderItems(serializeHeaderItems(items))).toEqual(items)
  })

  it('同名去重：后者覆盖前者，位置保留第一次出现', () => {
    expect(
      normalizeHeaderItems([
        { name: 'Cookie', value: 'a=1' },
        { name: 'X-Token', value: 't' },
        { name: 'cookie', value: 'b=2', disabled: true },
      ]),
    ).toEqual([
      { name: 'cookie', value: 'b=2', disabled: true },
      { name: 'X-Token', value: 't', disabled: false },
    ])
  })
})

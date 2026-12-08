import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { H3 } from 'h3'
import { getModels } from '../../src/database/index.js'
import type { SiteSnapshot } from '../../src/shared/index.js'
import {
  flushSiteHeaders,
  invalidateSiteHeaders,
  recordSiteCookies,
  resetSiteHeaderCache,
  resolveSiteHeaders,
} from '../../src/server/services/site-header-service.js'
import { call, createSite, json, startTestApp, stopTestApp } from './helpers/app.js'

/**
 * 站点请求头的注入与回写。
 *
 * 这里直接调服务层而不是发采集请求：注入点是 `engine.fetchPage`，
 * 但「匹配哪个域名、带哪些头、Set-Cookie 怎么写回」全部由本模块决定，
 * 在这里验证比拉一个 fixture 站点跑真实采集更稳定。
 */

let app: H3
let seq = 0

function snapshot(id: number, domain: string): SiteSnapshot {
  return { id: String(id), name: `站点${id}`, domain, baseUrl: `https://${domain}` }
}

function readHeaders(siteId: number) {
  return JSON.parse(getModels().site.findById(siteId)?.headers ?? '[]') as Array<{
    name: string
    value: string
    disabled: boolean
  }>
}

beforeAll(() => {
  app = startTestApp()
})

beforeEach(() => {
  resetSiteHeaderCache()
})

afterAll(() => {
  stopTestApp()
})

describe('按域名注入站点请求头', () => {
  it('主域与子域都命中，其它域不命中', async () => {
    const site = await createSite(app, {
      domain: `inject${++seq}.example.com`,
      headers: [
        { name: 'Cookie', value: 'sid=abc; theme=dark' },
        { name: 'X-Token', value: 'token-1' },
      ],
    })
    const target = snapshot(site.id, site.domain)

    expect(resolveSiteHeaders(target, `https://${site.domain}/news`)).toEqual({
      Cookie: 'sid=abc; theme=dark',
      'X-Token': 'token-1',
    })
    expect(resolveSiteHeaders(target, `https://api.${site.domain}/v1/list`)).toMatchObject({
      'X-Token': 'token-1',
    })
    expect(resolveSiteHeaders(target, 'https://other.com/news')).toBeNull()
  })

  it('Cookie 里的多组键值原样保留，停用项不发送', async () => {
    const site = await createSite(app, {
      domain: `merge${++seq}.example.com`,
      headers: [
        { name: 'Cookie', value: 'a=1; b=2' },
        { name: 'X-Off', value: 'x', disabled: true },
      ],
    })
    const headers = resolveSiteHeaders(snapshot(site.id, site.domain), `https://${site.domain}/`)
    expect(headers).toEqual({ Cookie: 'a=1; b=2' })
  })

  it('没有配置请求头时返回 null', async () => {
    const site = await createSite(app, { domain: `empty${++seq}.example.com` })
    expect(resolveSiteHeaders(snapshot(site.id, site.domain), `https://${site.domain}/`)).toBeNull()
  })

  it('站点配置被改写后缓存失效，下次读到新值', async () => {
    const site = await createSite(app, {
      domain: `cache${++seq}.example.com`,
      headers: [{ name: 'X-Token', value: 'old' }],
    })
    const target = snapshot(site.id, site.domain)
    expect(resolveSiteHeaders(target, `https://${site.domain}/`)).toEqual({ 'X-Token': 'old' })

    getModels().site.update(site.id, {
      headers: JSON.stringify([{ name: 'X-Token', value: 'new', disabled: false }]),
    })
    invalidateSiteHeaders(site.id)

    expect(resolveSiteHeaders(target, `https://${site.domain}/`)).toEqual({ 'X-Token': 'new' })
  })
})

describe('Set-Cookie 回写', () => {
  it('已存在的 Cookie 项被更新并落库', async () => {
    const site = await createSite(app, {
      domain: `write${++seq}.example.com`,
      headers: [{ name: 'Cookie', value: 'sid=old' }],
    })
    const target = snapshot(site.id, site.domain)

    recordSiteCookies(target, `https://${site.domain}/a`, ['sid=new; Path=/; HttpOnly', 'uid=9'])
    flushSiteHeaders(site.id)

    expect(readHeaders(site.id)).toEqual([
      { name: 'Cookie', value: 'sid=new; uid=9', disabled: false },
    ])
  })

  it('没有 Cookie 项时什么都不写', async () => {
    const site = await createSite(app, {
      domain: `nocookie${++seq}.example.com`,
      headers: [{ name: 'X-Token', value: 't' }],
    })

    recordSiteCookies(snapshot(site.id, site.domain), `https://${site.domain}/a`, ['sid=new'])
    flushSiteHeaders(site.id)

    expect(readHeaders(site.id)).toEqual([{ name: 'X-Token', value: 't', disabled: false }])
  })

  it('Cookie 项被停用时不回写', async () => {
    const site = await createSite(app, {
      domain: `disabled${++seq}.example.com`,
      headers: [{ name: 'Cookie', value: 'sid=old', disabled: true }],
    })

    recordSiteCookies(snapshot(site.id, site.domain), `https://${site.domain}/a`, ['sid=new'])
    flushSiteHeaders(site.id)

    expect(readHeaders(site.id)).toEqual([{ name: 'Cookie', value: 'sid=old', disabled: true }])
  })

  it('第三方域下发的 Set-Cookie 不写进站点配置', async () => {
    const site = await createSite(app, {
      domain: `thirdparty${++seq}.example.com`,
      headers: [{ name: 'Cookie', value: 'sid=old' }],
    })

    recordSiteCookies(snapshot(site.id, site.domain), `https://${site.domain}/a`, [
      'tracker=1; Domain=other.com',
    ])
    flushSiteHeaders(site.id)

    expect(readHeaders(site.id)).toEqual([{ name: 'Cookie', value: 'sid=old', disabled: false }])
  })

  it('不同站点之间互不影响', async () => {
    const left = await createSite(app, {
      domain: `left${++seq}.example.com`,
      headers: [{ name: 'Cookie', value: 'sid=left' }],
    })
    const right = await createSite(app, {
      domain: `right${++seq}.example.com`,
      headers: [{ name: 'Cookie', value: 'sid=right' }],
    })

    recordSiteCookies(snapshot(left.id, left.domain), `https://${left.domain}/`, ['sid=left-new'])
    flushSiteHeaders(left.id)
    flushSiteHeaders(right.id)

    expect(readHeaders(left.id)[0]?.value).toBe('sid=left-new')
    expect(readHeaders(right.id)[0]?.value).toBe('sid=right')
  })
})

describe('接口层校验', () => {
  it('请求头名称非法时返回 400', async () => {
    const response = await call(
      app,
      '/api/sites',
      json({
        name: '非法头',
        domain: `bad${++seq}.example.com`,
        headers: [{ name: 'Bad Name', value: 'x' }],
      }),
    )
    expect(response.status).toBe(400)
  })

  it('创建后读回的顺序与内容一致', async () => {
    const site = await createSite(app, {
      domain: `roundtrip${++seq}.example.com`,
      headers: [
        { name: 'Cookie', value: 'a=1' },
        { name: 'Referer', value: 'https://ref.example.com/' },
      ],
    })
    const response = await call(app, `/api/sites/${site.id}`)
    expect(response.body.data.headers).toEqual([
      { name: 'Cookie', value: 'a=1', disabled: false },
      { name: 'Referer', value: 'https://ref.example.com/', disabled: false },
    ])
  })
})

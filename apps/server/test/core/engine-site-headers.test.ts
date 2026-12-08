import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { CrawlContext, CrawlRuleConfig, SiteSnapshot } from '../../src/shared/index.js'
import { createRequestClient, type RequestClient } from '../../src/request/index.js'
import { CrawlEngine } from '../../src/core/index.js'

/**
 * 站点请求头在引擎里的真实注入。
 *
 * 服务层的「匹配哪个域名、怎么合并」已由 site-headers.test.ts 覆盖，
 * 这里只钉引擎这一层：请求真的带上了头、Set-Cookie 真的回写了。
 */

const silentLogger = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
}

const rule: CrawlRuleConfig = {
  version: 1,
  request: { timeoutMs: 5000 },
  list: { itemSelector: '.item', linkSelector: 'a' },
  detail: { fields: { title: { type: 'text', selector: 'h1' } } },
}

let origin = ''
let server: ReturnType<typeof createServer>
let request: RequestClient
let seen: Array<Record<string, string | string[] | undefined>> = []

beforeAll(async () => {
  server = createServer((req, res) => {
    seen.push({ ...req.headers })
    const path = (req.url ?? '/').split('?')[0] ?? '/'

    // 登录跳转：302 上带 Set-Cookie，最终 200 才是正文
    if (path === '/jump') {
      res.writeHead(302, { location: '/page', 'set-cookie': 'sid=fresh; Path=/; HttpOnly' })
      return res.end()
    }

    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    res.end('<html><body><h1>正文</h1></body></html>')
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address() as AddressInfo
  origin = `http://127.0.0.1:${address.port}`
  request = createRequestClient({ ssrf: { allowPrivateNetwork: true }, timeoutMs: 10_000 })
}, 60_000)

afterAll(async () => {
  request.close()
  await new Promise<void>((resolve) => server.close(() => resolve()))
})

const site: SiteSnapshot = { id: '1', name: '测试站', domain: '127.0.0.1', baseUrl: origin }

function makeContext(url: string, headers: Record<string, string> = {}): CrawlContext {
  return {
    site,
    category: { id: '10', siteId: '1', name: '新闻', listUrl: url },
    rule: { version: 1, config: rule },
    url,
    requestOptions: { headers },
    proxy: null,
    signal: new AbortController().signal,
    logger: silentLogger,
    metadata: {},
  }
}

describe('引擎注入站点请求头', () => {
  it('站点请求头随请求发出，显式传入的头优先', async () => {
    const recorded: string[][] = []
    const engine = new CrawlEngine({
      request,
      headerSource: {
        resolve: () => ({ Cookie: 'sid=abc', 'X-Token': 'site' }),
        recordCookies: (_site, _url, setCookies) => recorded.push([...setCookies]),
      },
    })

    seen = []
    await engine.fetchPage(makeContext(`${origin}/page`, { 'X-Token': 'override' }))

    const sent = seen[0] ?? {}
    expect(sent.cookie).toBe('sid=abc')
    // 运行选项比站点配置更具体，应当覆盖
    expect(sent['x-token']).toBe('override')
  })

  it('跳转链上的 Set-Cookie 全部回写', async () => {
    const recorded: string[][] = []
    const engine = new CrawlEngine({
      request,
      headerSource: {
        resolve: () => ({ Cookie: 'sid=old' }),
        recordCookies: (_site, _url, setCookies) => recorded.push([...setCookies]),
      },
    })

    const page = await engine.fetchPage(makeContext(`${origin}/jump`))

    expect(page.finalUrl).toBe(`${origin}/page`)
    expect(recorded.flat()).toContain('sid=fresh; Path=/; HttpOnly')
  })

  it('没配请求头时不发 Cookie，也不误触发回写', async () => {
    let called = 0
    const engine = new CrawlEngine({
      request,
      headerSource: {
        resolve: () => null,
        recordCookies: () => {
          called += 1
        },
      },
    })

    seen = []
    await engine.fetchPage(makeContext(`${origin}/page`))

    expect(seen[0]?.cookie).toBeUndefined()
    expect(called).toBe(0)
  })
})

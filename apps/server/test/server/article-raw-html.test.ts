import type { H3 } from 'h3'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { getModels } from '../../src/database/index.js'
import type {
  HttpRequestOptions,
  HttpResponse,
  RequestClient,
} from '../../src/request/index.js'
import { saveArticleRawHtmlForDebug, truncateUtf8 } from '../../src/server/services/article-service.js'
import {
  call,
  createCategory,
  createRule,
  createSite,
  getTestRuntime,
  json,
  sampleConfig,
  startTestApp,
  stopTestApp,
} from './helpers/app.js'

/**
 * 原始 HTML 的落库策略。
 *
 * 整页原文约占文章数据一半体积，默认不写；只有两种情况保留：
 * - 设置 `article.keepRawHtml` 打开（排查提取规则时用）；
 * - 详情校验失败，留一份诊断快照。
 */

const BASE = 'http://crawler.test'
const LIST_URL = `${BASE}/list`

function htmlResponse(url: string, text: string): HttpResponse {
  const body = Buffer.from(text, 'utf8')
  return {
    status: 200,
    ok: true,
    headers: {},
    body,
    text,
    charset: 'utf-8',
    contentType: 'text/html; charset=utf-8',
    isText: true,
    finalUrl: url,
    redirects: [],
    setCookies: [],
    elapsedMs: 1,
    timings: { totalMs: 1, hopsMs: [1] },
    json: <T>() => JSON.parse(text) as T,
  }
}

/** 详情页；`withTitle = false` 时缺必填标题，用来制造校验失败。 */
function detailHtml(withTitle = true): string {
  const title = withTitle ? '<h1 class="article-title">原始 HTML 测试</h1>' : ''
  return `<html><body>${title}<div class="article-content">这是一段足够长的正文，用于通过采集校验。</div></body></html>`
}

class ScriptedRequest {
  withTitle = true

  async get(url: string, _options: Omit<HttpRequestOptions, 'url' | 'method'> = {}): Promise<HttpResponse> {
    if (url.includes('/article/')) return htmlResponse(url, detailHtml(this.withTitle))
    return htmlResponse(url, '<html><body><div class="news-list"></div></body></html>')
  }
}

describe('原始 HTML 落库策略', () => {
  let app: H3
  let scripted: ScriptedRequest
  let site: any
  let category: any

  beforeEach(async () => {
    scripted = new ScriptedRequest()
    app = startTestApp({ request: scripted as unknown as RequestClient, taskRateLimitMs: 0 })
    site = await createSite(app, { name: '原文策略站点', domain: 'crawler.test', baseUrl: BASE })
    category = await createCategory(app, {
      siteId: site.id,
      name: '新闻',
      listUrl: LIST_URL,
    })
    const rule = await createRule(app, {
      siteId: site.id,
      name: '默认规则',
      config: sampleConfig({
        list: {
          itemSelector: '.news-item',
          linkSelector: 'a.title',
          titleSelector: '.title',
          pagination: { type: 'none' },
        },
        detail: {
          fields: {
            title: { type: 'text', selector: 'h1.article-title', required: true },
            content: { type: 'html', selector: '.article-content' },
          },
        },
      }),
    })
    const patched = await call(app, `/api/categories/${category.id}`, json({ ruleId: rule.id }, 'PATCH'))
    expect(patched.status).toBe(200)
  })

  afterEach(() => {
    stopTestApp()
  })

  /** 先落一条 pending 文章，再按 id 触发详情补采（等价于列表 → 详情两阶段）。 */
  async function collectDetail(withTitle = true): Promise<number> {
    scripted.withTitle = withTitle
    const created = await call(
      app,
      '/api/articles/collect-detail',
      json({ siteId: site.id, categoryId: category.id, limit: 10 }),
    )
    expect(created.status).toBe(200)
    return created.body.data.articleCount as number
  }

  async function seedPending(n: number): Promise<number[]> {
    const ids: number[] = []
    for (let i = 1; i <= n; i += 1) {
      const row = getModels().article.create({
        siteId: site.id,
        categoryId: category.id,
        taskId: null,
        title: `待补采 ${i}`,
        url: `${BASE}/article/${i}`,
        content: '',
        detailStatus: 'pending',
        extra: '{}',
      })
      ids.push(row.id)
    }
    return ids
  }

  it('默认不保存整页原文', async () => {
    await seedPending(2)
    expect(await collectDetail()).toBe(2)
    await getTestRuntime().whenIdle(10_000)

    const rows = getModels().article.findMany({})
    expect(rows).toHaveLength(2)
    for (const row of rows) {
      expect(row.detailStatus).toBe('collected')
      expect(row.content).toContain('足够长的正文')
      expect(row.rawHtml).toBeNull()
    }
  })

  it('打开 article.keepRawHtml 后保存整页原文', async () => {
    const patched = await call(
      app,
      '/api/settings',
      json({ 'article.keepRawHtml': true }, 'PATCH'),
    )
    expect(patched.status).toBe(200)
    expect(patched.body.data.applied).toContain('article.keepRawHtml')

    await seedPending(1)
    expect(await collectDetail()).toBe(1)
    await getTestRuntime().whenIdle(10_000)

    const row = getModels().article.findOne({ url: `${BASE}/article/1` })
    expect(row?.rawHtml).toContain('<html>')
    expect(row?.rawHtml).toContain('article-content')
  })

  it('详情校验失败时保留诊断快照', async () => {
    await seedPending(1)
    expect(await collectDetail(false)).toBe(1)
    await getTestRuntime().whenIdle(10_000)

    const row = getModels().article.findOne({ url: `${BASE}/article/1` })
    expect(row?.detailStatus).toBe('failed')
    expect(row?.rawHtml).toContain('<html>')
    expect(row?.rawHtml).toContain('article-content')
  })

  it('补采成功后清掉上次失败留下的快照', async () => {
    await seedPending(1)
    expect(await collectDetail(false)).toBe(1)
    await getTestRuntime().whenIdle(10_000)
    expect(getModels().article.findOne({ url: `${BASE}/article/1` })?.rawHtml).toContain('<html>')

    // 同一个 URL 再补采一次，这次详情页完整
    expect(await collectDetail(true)).toBe(1)
    await getTestRuntime().whenIdle(10_000)

    const row = getModels().article.findOne({ url: `${BASE}/article/1` })
    expect(row?.detailStatus).toBe('collected')
    expect(row?.rawHtml).toBeNull()
    expect(row?.content).toContain('足够长的正文')
  })
})

describe('原始 HTML 辅助函数', () => {
  it('按 UTF-8 字节截断，不会把中文算成 512 KB 上限的 1/3', () => {
    const text = '中'.repeat(1000) // 3000 字节
    expect(Buffer.byteLength(truncateUtf8(text, 3000), 'utf8')).toBe(3000)
    const cut = truncateUtf8(text, 1000)
    expect(Buffer.byteLength(cut, 'utf8')).toBeLessThanOrEqual(1000)
    expect(cut).not.toContain('\uFFFD')
  })

  it('未超限时原样返回', () => {
    expect(truncateUtf8('<html>短页面</html>', 1024)).toBe('<html>短页面</html>')
  })

  it('文章不存在时快照写入返回 false', () => {
    startTestApp()
    try {
      expect(saveArticleRawHtmlForDebug(99999, '<html></html>')).toBe(false)
      expect(saveArticleRawHtmlForDebug(1, null)).toBe(false)
    } finally {
      stopTestApp()
    }
  })
})

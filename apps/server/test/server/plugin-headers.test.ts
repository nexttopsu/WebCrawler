import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { H3 } from 'h3'
import { createRequestClient } from '../../src/request/index.js'
import { createPluginRegistry, type PluginContext } from '../../src/plugin-system/index.js'
import type { CrawlContext, SiteSnapshot } from '../../src/shared/index.js'
import { createFlowPluginRunner } from '../../src/server/services/task-executor.js'
import { resetSiteHeaderCache, resolveEffectiveHeaders } from '../../src/server/services/site-header-service.js'
import { createSite, startTestApp, stopTestApp } from './helpers/app.js'

/**
 * 插件拿请求头。
 *
 * 插件用 `ctx.request` 发请求时绕过了引擎的 `fetchPage`，站点请求头必须由
 * `ctx.headers` / `ctx.headersFor(url)` 显式传入。这里验证三件事：
 * 1. 合并顺序与引擎一致（站点级 < 规则 < 运行选项）；
 * 2. 跨域返回空对象——站点 Cookie 不能发给第三方域；
 * 3. 全流程插件真的能从上下文里读到这些头。
 */

let app: H3
let seq = 0

function snapshot(id: number, domain: string): SiteSnapshot {
  return { id: String(id), name: `站点${id}`, domain, baseUrl: `https://${domain}` }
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

describe('插件生效请求头', () => {
  it('同域：站点级 < 规则 < 运行选项，后者覆盖前者', async () => {
    const site = await createSite(app, {
      domain: `ctx${++seq}.example.com`,
      headers: [
        { name: 'Cookie', value: 'sid=abc' },
        { name: 'X-Token', value: 'site' },
        { name: 'X-Only-Site', value: 'keep' },
      ],
    })

    const headers = resolveEffectiveHeaders({
      site: snapshot(site.id, site.domain),
      url: `https://${site.domain}/news`,
      ruleHeaders: { 'X-Token': 'rule' },
      requestHeaders: { 'X-Token': 'run', 'X-Run': '1' },
    })

    expect(headers).toEqual({
      Cookie: 'sid=abc',
      'X-Only-Site': 'keep',
      'X-Token': 'run',
      'X-Run': '1',
    })
  })

  it('跨域返回空对象：规则头也不发', async () => {
    const site = await createSite(app, {
      domain: `cross${++seq}.example.com`,
      headers: [{ name: 'Cookie', value: 'sid=abc' }],
    })

    expect(
      resolveEffectiveHeaders({
        site: snapshot(site.id, site.domain),
        url: 'https://mp.weixin.qq.com/s/abc',
        ruleHeaders: { Referer: 'https://x/' },
        requestHeaders: { 'X-Run': '1' },
      }),
    ).toEqual({})
  })

  it('子域命中，站点没有配置时只回规则与运行选项', async () => {
    const site = await createSite(app, { domain: `sub${++seq}.example.com` })

    expect(
      resolveEffectiveHeaders({
        site: snapshot(site.id, site.domain),
        url: `https://api.${site.domain}/v1/list`,
        requestHeaders: { 'X-Run': '1' },
      }),
    ).toEqual({ 'X-Run': '1' })
  })

  it('站点域名为空（规则测试器）时不做域名校验', async () => {
    expect(
      resolveEffectiveHeaders({
        site: { id: '0', name: '规则测试器', domain: '', baseUrl: 'https://example.com' },
        url: 'https://example.com/a',
        requestHeaders: { 'X-Run': '1' },
      }),
    ).toEqual({ 'X-Run': '1' })
  })
})

describe('全流程插件读取请求头', () => {
  it('ctx.headers 带当前页面的头，ctx.headersFor 对跨域返回空', async () => {
    const site = await createSite(app, {
      domain: `probe${++seq}.example.com`,
      headers: [{ name: 'Cookie', value: 'sid=probe' }],
    })

    const registry = createPluginRegistry()
    registry.register({
      config: { id: 'header-probe', name: '请求头探头', type: 'flow' },
      source: 'test/plugin-headers',
      async getDetail(_url, ctx: PluginContext) {
        return {
          title: 'probe',
          extra: {
            headers: ctx.headers,
            crossDomain: ctx.headersFor('https://mp.weixin.qq.com/s/abc'),
          },
        }
      },
    })

    const runner = createFlowPluginRunner(registry, createRequestClient())
    const context: CrawlContext = {
      site: snapshot(site.id, site.domain),
      category: { id: '1', siteId: String(site.id), name: '栏目', listUrl: `https://${site.domain}/` },
      rule: { version: 1, config: { version: 1, request: { headers: { 'X-Token': 'rule' } } } },
      url: `https://${site.domain}/a`,
      requestOptions: { headers: { 'X-Run': '1' } },
      proxy: null,
      signal: new AbortController().signal,
      logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
      metadata: {},
    }

    const result = (await runner({
      pluginId: 'header-probe',
      slot: 'detail',
      url: context.url,
      context,
    })) as { extra: unknown }

    expect(result.extra).toEqual({
      headers: { Cookie: 'sid=probe', 'X-Token': 'rule', 'X-Run': '1' },
      crossDomain: {},
    })
  })
})

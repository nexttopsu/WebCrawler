import type { H3 } from 'h3'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { getModels } from '../../src/database/index.js'
import type {
  HttpRequestOptions,
  HttpResponse,
  RequestClient,
} from '../../src/request/index.js'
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
 * 采集任务「流转」回归测试。
 *
 * 用可控请求桩在特定请求上挂起，精确制造「抓到第 N 篇时点暂停」的时序，
 * 验证暂停后点击继续是否真的从断点往下走，而不是直接结束或重复计数。
 */

const BASE = 'http://crawler.test'
const LIST_URL = `${BASE}/paged?page=1`
const IDS = [1, 2, 3, 4, 5]

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

async function waitFor<T>(promise: Promise<T>, ms = 5000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`等待超时 ${ms}ms`)), ms)
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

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

function listHtml(): string {
  const items = IDS.map(
    (id) =>
      `<div class="news-item"><a class="title" href="${BASE}/article/${id}">标题${id}</a></div>`,
  ).join('')
  return `<html><body><div class="news-list">${items}</div></body></html>`
}

function detailHtml(id: number): string {
  return `<html><body><h1 class="article-title">标题${id}</h1><div class="article-content">正文${id}</div></body></html>`
}

class ScriptedRequest {
  onGet?: (url: string, options: Omit<HttpRequestOptions, 'url' | 'method'>) => Promise<void> | void

  async get(url: string, options: Omit<HttpRequestOptions, 'url' | 'method'> = {}): Promise<HttpResponse> {
    await this.onGet?.(url, options)
    const text = url.includes('/article/')
      ? detailHtml(Number(url.split('/article/')[1]))
      : url.includes('/paged')
        ? listHtml()
        : '<html><body></body></html>'
    return htmlResponse(url, text)
  }
}

describe('任务流转：暂停与继续', () => {
  let app: H3
  let scripted: ScriptedRequest
  let site: any
  let category: any

  beforeEach(async () => {
    scripted = new ScriptedRequest()
    app = startTestApp({
      request: scripted as unknown as RequestClient,
      taskRateLimitMs: 0,
    })
    site = await createSite(app, {
      name: '流转测试站',
      domain: 'crawler.test',
      baseUrl: BASE,
    })
    category = await createCategory(app, {
      siteId: site.id,
      name: '分页列表',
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
    await call(app, `/api/categories/${category.id}`, json({ ruleId: rule.id }, 'PATCH'))
  })

  afterEach(() => {
    stopTestApp()
  })

  async function createTask(type: string, options: Record<string, unknown> = {}): Promise<number> {
    const response = await call(
      app,
      '/api/tasks',
      json({
        siteId: site.id,
        type,
        categoryIds: [category.id],
        name: `流转测试-${type}`,
        options: { rateLimitMs: 0, ...options },
      }),
    )
    expect(response.status).toBe(201)
    return response.body.data.id
  }

  async function detail(id: number) {
    const response = await call(app, `/api/tasks/${id}`)
    expect(response.status).toBe(200)
    return response.body.data
  }

  const idle = () => getTestRuntime().whenIdle(10_000)

  it('运行中暂停再继续：从断点抓完剩余文章，进度不重复计数', async () => {
    const secondStarted = deferred()
    const releaseSecond = deferred()
    let gated = false
    scripted.onGet = async (url) => {
      if (url.includes('/article/2') && !gated) {
        gated = true
        secondStarted.resolve()
        await releaseSecond.promise
      }
    }

    const taskId = await createTask('full')
    await waitFor(secondStarted.promise)

    const paused = await call(app, `/api/tasks/${taskId}/pause`, { method: 'POST' })
    expect(paused.status).toBe(200)
    expect(paused.body.data.status).toBe('paused')

    releaseSecond.resolve()
    await idle()

    const atPause = await detail(taskId)
    expect(atPause.status).toBe('paused')
    expect(atPause.checkpoint.processedUrls).toHaveLength(2)

    const resumed = await call(app, `/api/tasks/${taskId}/resume`, { method: 'POST' })
    expect(resumed.status).toBe(200)
    expect(resumed.body.data.status).toBe('pending')

    await idle()

    const finished = await detail(taskId)
    expect(finished.status).toBe('completed')
    expect(finished.progress.success).toBe(5)
    expect(finished.progress.total).toBe(5)
    expect(finished.progress.percent).toBe(100)
    expect(getModels().article.count()).toBe(5)
  })

  it('排队中暂停再继续：重新入队并正常完成', async () => {
    const firstListStarted = deferred()
    const releaseFirstList = deferred()
    let gated = false
    scripted.onGet = async (url) => {
      if (url.includes('/paged') && !gated) {
        gated = true
        firstListStarted.resolve()
        await releaseFirstList.promise
      }
    }

    const firstId = await createTask('full')
    await waitFor(firstListStarted.promise)

    const secondId = await createTask('full')
    expect((await detail(secondId)).status).toBe('pending')

    const paused = await call(app, `/api/tasks/${secondId}/pause`, { method: 'POST' })
    expect(paused.status).toBe(200)
    expect(paused.body.data.status).toBe('paused')

    const resumed = await call(app, `/api/tasks/${secondId}/resume`, { method: 'POST' })
    expect(resumed.status).toBe(200)
    expect(resumed.body.data.status).toBe('pending')

    releaseFirstList.resolve()
    await idle()

    expect((await detail(firstId)).status).toBe('completed')
    expect((await detail(secondId)).status).toBe('completed')
  })

  it('仅列表任务：暂停后停止写库，继续后补齐剩余列表项', async () => {
    const listStarted = deferred()
    const releaseList = deferred()
    let gated = false
    scripted.onGet = async (url) => {
      if (url.includes('/paged') && !gated) {
        gated = true
        listStarted.resolve()
        await releaseList.promise
      }
    }

    const taskId = await createTask('list')
    await waitFor(listStarted.promise)

    const paused = await call(app, `/api/tasks/${taskId}/pause`, { method: 'POST' })
    expect(paused.status).toBe(200)

    releaseList.resolve()
    await idle()

    const atPause = await detail(taskId)
    expect(atPause.status).toBe('paused')
    expect(atPause.progress.success).toBe(0)
    expect(getModels().article.count()).toBe(0)

    const resumed = await call(app, `/api/tasks/${taskId}/resume`, { method: 'POST' })
    expect(resumed.status).toBe(200)
    await idle()

    const finished = await detail(taskId)
    expect(finished.status).toBe('completed')
    expect(finished.progress.success).toBe(5)
    expect(finished.progress.total).toBe(5)
    expect(finished.progress.percent).toBe(100)
    expect(getModels().article.count()).toBe(5)
  })

  it('详情补采任务：暂停后停止处理，继续后补完剩余文章', async () => {
    // 先跑一轮仅列表任务，造出 5 篇待补采文章
    const listTaskId = await createTask('list')
    await idle()
    expect((await detail(listTaskId)).progress.success).toBe(5)

    const secondStarted = deferred()
    const releaseSecond = deferred()
    let gated = false
    scripted.onGet = async (url) => {
      if (url.includes('/article/2') && !gated) {
        gated = true
        secondStarted.resolve()
        await releaseSecond.promise
      }
    }

    const taskId = await createTask('detail')
    await waitFor(secondStarted.promise)

    const paused = await call(app, `/api/tasks/${taskId}/pause`, { method: 'POST' })
    expect(paused.status).toBe(200)

    releaseSecond.resolve()
    await idle()

    const atPause = await detail(taskId)
    expect(atPause.status).toBe('paused')
    // 第 2 篇的请求在暂停时已发出，按设计让它自然完成，因此最多处理 2 篇
    expect(atPause.progress.success).toBe(2)

    const resumed = await call(app, `/api/tasks/${taskId}/resume`, { method: 'POST' })
    expect(resumed.status).toBe(200)
    await idle()

    const finished = await detail(taskId)
    expect(finished.status).toBe('completed')
    expect(finished.progress.success).toBe(5)
    expect(finished.progress.total).toBe(5)
    expect(finished.progress.percent).toBe(100)
  })

  it('连续两次暂停继续：每轮从断点往下走，最终抓完且进度到 100%', async () => {
    const gates = [2, 4].map((id) => ({
      marker: `/article/${id}`,
      started: deferred(),
      release: deferred(),
      used: false,
    }))
    scripted.onGet = async (url) => {
      for (const gate of gates) {
        if (!gate.used && url.includes(gate.marker)) {
          gate.used = true
          gate.started.resolve()
          await gate.release.promise
        }
      }
    }

    const taskId = await createTask('full')
    await waitFor(gates[0]!.started.promise)
    await call(app, `/api/tasks/${taskId}/pause`, { method: 'POST' })
    gates[0]!.release.resolve()
    await idle()
    expect((await detail(taskId)).progress.success).toBe(2)

    await call(app, `/api/tasks/${taskId}/resume`, { method: 'POST' })
    await waitFor(gates[1]!.started.promise)
    await call(app, `/api/tasks/${taskId}/pause`, { method: 'POST' })
    gates[1]!.release.resolve()
    await idle()
    expect((await detail(taskId)).progress.success).toBe(4)

    await call(app, `/api/tasks/${taskId}/resume`, { method: 'POST' })
    await idle()

    const finished = await detail(taskId)
    expect(finished.status).toBe('completed')
    expect(finished.progress.success).toBe(5)
    expect(finished.progress.total).toBe(5)
    expect(finished.progress.percent).toBe(100)
    expect(getModels().article.count()).toBe(5)
  })

  it('取消后的任务不能通过「继续」重新入队', async () => {
    const taskId = await createTask('full')
    const cancelled = await call(app, `/api/tasks/${taskId}/cancel`, { method: 'POST' })
    expect(cancelled.status).toBe(200)
    expect(cancelled.body.data.status).toBe('cancelled')

    const resumed = await call(app, `/api/tasks/${taskId}/resume`, { method: 'POST' })
    expect(resumed.status).toBe(409)
    expect((await detail(taskId)).status).toBe('cancelled')
  })
})

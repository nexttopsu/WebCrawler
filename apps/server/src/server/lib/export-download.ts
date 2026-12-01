/**
 * `GET /resources/database/**` 的专用下载处理器。
 *
 * 为什么不复用通用的 `createResourcesHandler`：那条路径用 `readFile` 把整个文件读进内存，
 * 一个 100 MB 的库每次下载就占 100 MB 常驻内存，两个人同时下就翻倍。
 * 这里改用 `createReadStream` 流式发送，并显式支持单段 `Range`（断点续传）。
 */
import { createReadStream, statSync } from 'node:fs'
import { Readable } from 'node:stream'
import { getHeader, getRequestURL, setResponseStatus, type H3Event } from 'h3'
import { NotFoundError } from '../errors.js'
import { EXPORT_URL_PREFIX, resolveExportFile } from './export-files.js'

const PREFIX = `${EXPORT_URL_PREFIX}/`

function pickFileName(event: H3Event): string {
  let pathname = ''
  try {
    pathname = getRequestURL(event).pathname
  } catch {
    pathname = ''
  }
  if (!pathname.startsWith(PREFIX)) return ''
  const raw = pathname.slice(PREFIX.length)
  try {
    return decodeURIComponent(raw)
  } catch {
    return ''
  }
}

/** 解析单段 Range；返回 undefined 表示按整文件发送。 */
function parseRange(
  header: string | undefined,
  size: number,
): { start: number; end: number } | undefined {
  if (!header) return undefined
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim())
  if (!match) return undefined
  const [, rawStart, rawEnd] = match
  if (!rawStart && !rawEnd) return undefined

  if (!rawStart) {
    // bytes=-500：最后 500 字节
    const suffix = Number(rawEnd)
    if (!Number.isFinite(suffix) || suffix <= 0) return undefined
    return { start: Math.max(0, size - suffix), end: size - 1 }
  }

  const start = Number(rawStart)
  const end = rawEnd ? Math.min(Number(rawEnd), size - 1) : size - 1
  if (!Number.isFinite(start) || start >= size || start > end) return undefined
  return { start, end }
}

export function createExportDownloadHandler() {
  return function serveExportDownload(event: H3Event): Response | Promise<Response> {
    const name = pickFileName(event)
    const file = name ? resolveExportFile(name) : undefined
    if (!file) throw new NotFoundError('导出文件不存在')

    let stats
    try {
      stats = statSync(file)
    } catch {
      throw new NotFoundError('导出文件不存在')
    }
    if (!stats.isFile()) throw new NotFoundError('导出文件不存在')

    const size = stats.size
    const rangeHeader = getHeader(event, 'range')
    const range = parseRange(rangeHeader, size)

    // Range 不合法（越界）时按 HTTP 规范回 416，让客户端从头重下
    if (rangeHeader && !range) {
      const match = /^bytes=(\d+)-/.exec(rangeHeader.trim())
      if (match && Number(match[1]) >= size) {
        setResponseStatus(event, 416)
        return new Response(null, {
          status: 416,
          headers: { 'content-range': `bytes */${size}`, 'accept-ranges': 'bytes' },
        })
      }
    }

    const start = range?.start ?? 0
    const end = range?.end ?? size - 1
    const status = range ? 206 : 200

    const headers: Record<string, string> = {
      'content-type': 'application/vnd.sqlite3',
      'content-length': String(end - start + 1),
      'accept-ranges': 'bytes',
      'content-disposition': `attachment; filename="${name.replace(/["\\]/g, '')}"`,
      'cache-control': 'no-cache',
      'last-modified': stats.mtime.toUTCString(),
    }
    if (range) headers['content-range'] = `bytes ${start}-${end}/${size}`

    const stream = createReadStream(file, { start, end })
    return new Response(Readable.toWeb(stream) as unknown as ReadableStream, { status, headers })
  }
}

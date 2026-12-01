/**
 * 数据库导出（手机扫码下载）相关接口。
 *
 * - `GET    /api/system/exports`         列出 `resources/database/` 中的文件与可用局域网地址
 * - `POST   /api/system/exports`         清洗指定库并导出到该目录
 * - `DELETE /api/system/exports/:name`   删除导出文件
 *
 * 导出的文件由 `/resources/**` 静态托管，客户端直接 GET 即可，不需要额外接口。
 */
import { networkInterfaces } from 'node:os'
import { getRouterParam } from 'h3'
import { z } from 'zod'
import { jsonOk } from '../lib/response.js'
import { parseBody } from '../lib/validation.js'
import { BadRequestError, NotFoundError } from '../errors.js'
import {
  EXPORT_URL_PREFIX,
  deleteExportFile,
  isValidExportName,
  listExportFiles,
  resolveExportDir,
  type ExportFileInfo,
} from '../lib/export-files.js'
import {
  MIN_CONTENT_LENGTH,
  exportCleanedDatabase,
  isExportRunning,
  type ExportResult,
} from '../services/export-service.js'
import type { ServiceDeps } from './deps.js'
import type { ApiRoute } from './types.js'

const exportSchema = z.object({ source: z.string().trim().min(1, '请选择要导出的数据库') }).strict()

export interface ExportListPayload {
  dir: string
  urlPrefix: string
  files: ExportFileInfo[]
  /** 服务端当前可用的局域网地址（已带端口），前端用来生成二维码。 */
  addresses: string[]
  /** 服务监听地址；为回环地址时手机无法访问，界面需要提示。 */
  host: string
  lanReachable: boolean
  exporting: boolean
  minContentLength: number
}

export interface ExportDeletePayload {
  name: string
  deleted: true
}

/**
 * 网卡优先级：优先真实局域网段，把 WSL/Docker/VMware 这类虚拟网卡排到后面，
 * 否则二维码里会是一个手机根本连不上的 172.17.x 地址。
 */
function lanScore(ip: string): number {
  if (ip.startsWith('169.254.')) return 9 // 链路本地地址，基本不可用
  if (/^192\.168\.(?!56\.)/.test(ip)) return 0 // 家用/办公 Wi-Fi 最常见
  if (/^10\./.test(ip)) return 1
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(ip)) return 4 // Docker / WSL / Hyper-V 常驻
  return 2
}

/** 收集本机 IPv4 局域网地址，拼上端口。 */
function lanAddresses(port: number): string[] {
  const addresses: string[] = []
  for (const entries of Object.values(networkInterfaces())) {
    for (const entry of entries ?? []) {
      if (entry.family !== 'IPv4' || entry.internal) continue
      addresses.push(entry.address)
    }
  }
  return addresses
    .sort((a, b) => lanScore(a) - lanScore(b) || a.localeCompare(b))
    .map((ip) => `http://${ip}:${port}`)
}

/** 回环地址意味着手机连不上，前端据此给出提示。 */
function isLoopback(host: string): boolean {
  return host === '127.0.0.1' || host === '::1' || host === 'localhost'
}

export function exportRoutes(deps: ServiceDeps): ApiRoute[] {
  return [
    {
      method: 'GET',
      path: '/api/system/exports',
      handler: (event) => {
        const payload: ExportListPayload = {
          dir: resolveExportDir(),
          urlPrefix: EXPORT_URL_PREFIX,
          files: listExportFiles(),
          addresses: lanAddresses(deps.config.port),
          host: deps.config.host,
          lanReachable: !isLoopback(deps.config.host),
          exporting: isExportRunning(),
          minContentLength: MIN_CONTENT_LENGTH,
        }
        return jsonOk(event, payload)
      },
    },
    {
      method: 'POST',
      path: '/api/system/exports',
      handler: async (event) => {
        const { source } = await parseBody(event, exportSchema)
        const result: ExportResult = exportCleanedDatabase(source)
        return jsonOk(event, result)
      },
    },
    {
      method: 'DELETE',
      path: '/api/system/exports/:name',
      handler: (event) => {
        const raw = getRouterParam(event, 'name')
        const name = raw ? decodeURIComponent(raw) : ''
        if (!name || !isValidExportName(name)) {
          throw new BadRequestError('文件名不合法，只允许 .db / .sqlite / .sqlite3')
        }
        if (!deleteExportFile(name)) {
          throw new NotFoundError(`文件 ${name} 不存在`)
        }
        return jsonOk(event, { name, deleted: true } satisfies ExportDeletePayload)
      },
    },
  ]
}

import { resolve } from 'node:path'
import { z } from 'zod'
import { jsonOk } from '../lib/response.js'
import {
  getDataDir,
  isValidDatabaseName,
  listDatabaseFiles,
  writeSelectedName,
  type DatabaseFileInfo,
  type DatabaseFileSource,
} from '../lib/database-registry.js'
import { createDatabaseFile } from '../lib/database-create.js'
import { requestRestart } from '../lib/restart.js'
import { parseBody } from '../lib/validation.js'
import { BadRequestError, ConflictError, ValidationError } from '../errors.js'
import { getDebugCaptureStatus } from '../services/debug-capture-service.js'
import type { ServiceDeps } from './deps.js'
import type { ApiRoute } from './types.js'

const selectSchema = z
  .object({
    name: z.string().trim().min(1, '请选择数据库文件'),
  })
  .strict()

const createSchema = z
  .object({
    name: z.string().trim().min(1, '请输入新数据库名称'),
  })
  .strict()

export interface DatabaseListPayload {
  files: DatabaseFileInfo[]
  selectedName: string | null
  source: DatabaseFileSource
  /** env 覆盖时界面禁用切换 */
  locked: boolean
}

export interface DatabaseSelectPayload {
  name: string
  changed: boolean
  restartRequired: boolean
  restartScheduled: boolean
}

export interface DatabaseCreatePayload {
  name: string
  file: string
  created: true
}

/** 数据库文件管理：扫描、创建、选择当前库。选择本身不切连接，靠重启生效。 */
export function databaseRoutes(deps: ServiceDeps): ApiRoute[] {
  return [
    {
      method: 'GET',
      path: '/api/system/databases',
      handler: (event) => {
        const files = listDatabaseFiles()
        const payload: DatabaseListPayload = {
          files,
          selectedName: files.find((item) => item.selected)?.name ?? null,
          source: deps.config.databaseFileSource,
          locked: deps.config.databaseFileSource === 'env',
        }
        return jsonOk(event, payload)
      },
    },
    {
      method: 'POST',
      path: '/api/system/databases/create',
      handler: async (event) => {
        const { name } = await parseBody(event, createSchema)
        if (!isValidDatabaseName(name)) {
          throw new ValidationError('数据库名称不合法', [
            {
              path: 'name',
              message: '只允许字母、数字、下划线、连字符，并以 .db / .sqlite / .sqlite3 结尾',
              code: 'custom',
            },
          ])
        }
        if (listDatabaseFiles().some((item) => item.name === name)) {
          throw new ConflictError('数据库文件已存在')
        }

        const file = resolve(getDataDir(), name)
        createDatabaseFile(file)
        return jsonOk(event, { name, file, created: true } satisfies DatabaseCreatePayload)
      },
    },
    {
      method: 'POST',
      path: '/api/system/databases/select',
      handler: async (event) => {
        if (deps.config.databaseFileSource === 'env') {
          throw new BadRequestError('数据库路径由 DATABASE_FILE 环境变量指定，无法在界面切换')
        }

        const { name } = await parseBody(event, selectSchema)
        const target = listDatabaseFiles().find((item) => item.name === name)
        if (!target) {
          throw new ValidationError('数据库文件不存在', [
            { path: 'name', message: '请选择数据目录中存在的数据库文件', code: 'custom' },
          ])
        }

        if (target.selected) {
          return jsonOk(event, {
            name,
            changed: false,
            restartRequired: false,
            restartScheduled: false,
          } satisfies DatabaseSelectPayload)
        }

        const busy =
          deps.runtime.activeCount > 0 ||
          deps.runtime.queuedCount > 0 ||
          deps.scheduler.inFlight > 0 ||
          getDebugCaptureStatus().state === 'running'
        if (busy) {
          throw new ConflictError('正在采集、调度或捕获调试数据，请等待完成后再切换数据库')
        }

        writeSelectedName(name)
        const restartScheduled = requestRestart()
        return jsonOk(event, {
          name,
          changed: true,
          restartRequired: true,
          restartScheduled,
        } satisfies DatabaseSelectPayload)
      },
    },
  ]
}

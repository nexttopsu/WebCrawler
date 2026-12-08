import { setHeader } from 'h3'
import { jsonOk } from '../lib/response.js'
import { parseBody, parseIdParam, parseQuery } from '../lib/validation.js'
import {
  createDebugSample,
  debugSampleCreateSchema,
  debugSampleDeleteQuerySchema,
  debugSampleListQuerySchema,
  debugSampleEnabledQuerySchema,
  debugSampleUpdateSchema,
  deleteDebugSample,
  deleteDebugSamples,
  getDebugSample,
  listDebugSamples,
  setDebugSamplesEnabled,
  updateDebugSample,
} from '../services/debug-data-service.js'
import type { ServiceDeps } from './deps.js'
import type { ApiRoute } from './types.js'

/**
 * 调试数据 API。
 *
 * 列表刻意不返回 raw（原文可能几百 KB），编辑 / 查看单个条目时才取详情；
 * 删除支持「勾选批量」与「按筛选条件批量」两种，语义与日志中心一致；
 * 「可用」同样支持单条编辑与批量设置，禁用后等同于这条数据不存在。
 */
export function debugDataRoutes(_deps: ServiceDeps): ApiRoute[] {
  return [
    {
      method: 'GET',
      path: '/api/debug-data',
      handler: (event) => jsonOk(event, listDebugSamples(parseQuery(event, debugSampleListQuerySchema))),
    },
    {
      method: 'POST',
      path: '/api/debug-data',
      handler: async (event) => {
        const input = await parseBody(event, debugSampleCreateSchema)
        const created = createDebugSample(input)
        setHeader(event, 'location', `/api/debug-data/${created.id}`)
        return jsonOk(event, created, 201)
      },
    },
    {
      method: 'GET',
      path: '/api/debug-data/:id',
      handler: (event) => jsonOk(event, getDebugSample(parseIdParam(event))),
    },
    {
      method: 'PUT',
      path: '/api/debug-data/:id',
      handler: async (event) => {
        const id = parseIdParam(event)
        const input = await parseBody(event, debugSampleUpdateSchema)
        return jsonOk(event, updateDebugSample(id, input))
      },
    },
    {
      method: 'DELETE',
      path: '/api/debug-data/:id',
      handler: (event) => jsonOk(event, deleteDebugSample(parseIdParam(event))),
    },
    {
      // 批量删除：?ids=1,2,3 或按当前筛选条件（至少给一个条件）
      method: 'DELETE',
      path: '/api/debug-data',
      handler: (event) => jsonOk(event, deleteDebugSamples(parseQuery(event, debugSampleDeleteQuerySchema))),
    },
    {
      // 批量设置「可用」：?enabled=false&ids=1,2,3（或按筛选条件圈定范围）
      // 必须排在 `/:id` 之前，避免 enabled 被当成 id
      method: 'PATCH',
      path: '/api/debug-data/enabled',
      handler: (event) =>
        jsonOk(event, setDebugSamplesEnabled(parseQuery(event, debugSampleEnabledQuerySchema))),
    },
  ]
}

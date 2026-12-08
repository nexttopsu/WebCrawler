import type {
  DebugContentType,
  DebugSampleDetailDto,
  DebugSampleDto,
  PaginatedData,
} from '@webcrawler/shared'
import { api } from './client'

/** 调试数据列表参数：列表不返回 raw（原文），只给字节数。 */
export interface DebugSampleListParams {
  page?: number
  pageSize?: number
  keyword?: string
  contentType?: DebugContentType
  enabled?: 'true' | 'false'
}

/** 新增 / 编辑调试数据的字段。 */
export interface DebugSamplePayload {
  url: string
  raw: string
  statusCode?: number
  contentType?: DebugContentType
  note?: string | null
  enabled?: boolean
}

/** 批量删除：给 ids（勾选）或筛选条件（至少一个）。 */
export interface DebugSampleDeleteParams {
  ids?: string
  keyword?: string
  contentType?: DebugContentType
  enabled?: 'true' | 'false'
}

/** 批量设置「可用」：enabled 是目标值，ids / 筛选条件圈定范围（至少一个）。 */
export interface DebugSampleEnabledParams {
  enabled: 'true' | 'false'
  ids?: string
  keyword?: string
  contentType?: DebugContentType
}

export function listDebugSamples(
  params: DebugSampleListParams = {},
): Promise<PaginatedData<DebugSampleDto>> {
  return api.get<PaginatedData<DebugSampleDto>>('/debug-data', params)
}

/** 单条详情：含 raw，仅在查看 / 编辑时调用。 */
export function getDebugSample(id: number): Promise<DebugSampleDetailDto> {
  return api.get<DebugSampleDetailDto>(`/debug-data/${id}`)
}

export function createDebugSample(payload: DebugSamplePayload): Promise<DebugSampleDetailDto> {
  return api.post<DebugSampleDetailDto>('/debug-data', payload)
}

export function updateDebugSample(
  id: number,
  payload: Partial<DebugSamplePayload>,
): Promise<DebugSampleDetailDto> {
  return api.put<DebugSampleDetailDto>(`/debug-data/${id}`, payload)
}

export function deleteDebugSample(id: number): Promise<{ deleted: number }> {
  return api.delete<{ deleted: number }>(`/debug-data/${id}`)
}

export function deleteDebugSamples(params: DebugSampleDeleteParams): Promise<{ deleted: number }> {
  return api.delete<{ deleted: number }>('/debug-data', params)
}

/** 批量设置「可用」：禁用后等同于这些数据不存在，采集与测试会跳过。 */
export function setDebugSamplesEnabled(
  params: DebugSampleEnabledParams,
): Promise<{ updated: number }> {
  return api.patch<{ updated: number }>('/debug-data/enabled', undefined, { params })
}

import { apiRequest } from './http'
import type {
  DatabaseCreatePayload,
  DatabaseListPayload,
  DatabaseSelectPayload,
  ExportListPayload,
  ExportResultPayload,
  HealthPayload,
  SystemInfoPayload,
} from './types'

/** 健康检查。 */
export function fetchHealth(): Promise<HealthPayload> {
  return apiRequest<HealthPayload>('/health')
}

/** 系统信息；`verbose` 为真时服务端会附带内存与配置细节。 */
export function fetchSystemInfo(verbose = false): Promise<SystemInfoPayload> {
  return apiRequest<SystemInfoPayload>(`/system/info${verbose ? '?verbose=true' : ''}`)
}

/** 扫描数据目录中的 SQLite 库文件。 */
export function fetchDatabases(): Promise<DatabaseListPayload> {
  return apiRequest<DatabaseListPayload>('/system/databases')
}

/** 在数据库目录中创建新库（含完整表结构与迁移）。 */
export function createDatabase(name: string): Promise<DatabaseCreatePayload> {
  return apiRequest<DatabaseCreatePayload>('/system/databases/create', {
    method: 'POST',
    body: JSON.stringify({ name }),
  })
}

/** 选择当前库；重启后生效。 */
export function selectDatabase(name: string): Promise<DatabaseSelectPayload> {
  return apiRequest<DatabaseSelectPayload>('/system/databases/select', {
    method: 'POST',
    body: JSON.stringify({ name }),
  })
}

/** 列出 `resources/database/` 中的导出文件与可用局域网地址。 */
export function fetchExports(): Promise<ExportListPayload> {
  return apiRequest<ExportListPayload>('/system/exports')
}

/** 清洗指定数据库并导出到 `resources/database/`。 */
export function exportDatabase(source: string): Promise<ExportResultPayload> {
  return apiRequest<ExportResultPayload>('/system/exports', {
    method: 'POST',
    body: JSON.stringify({ source }),
  })
}

/** 删除导出文件。 */
export function deleteExport(name: string): Promise<{ name: string; deleted: true }> {
  return apiRequest<{ name: string; deleted: true }>(
    `/system/exports/${encodeURIComponent(name)}`,
    { method: 'DELETE' },
  )
}

import type { PackageInfo } from '@webcrawler/shared'

/** 服务端 `/api/system/info` 的返回载荷。 */
export interface SystemInfoPayload {
  name: string
  version: string
  env: string
  timestamp: string
  runtime: {
    node: string
    platform: string
    arch: string
    pid: number
    uptimeSeconds: number
  }
  database: {
    driver: string
    file: string
    schemaVersion: number
    migrations: Array<{ id: number; name: string; appliedAt: string }>
    models: string[]
  }
  packages: PackageInfo[]
  plugins: {
    registered: number
    items: Array<{ name: string; version: string; type: string; description?: string }>
  }
  verbose?: {
    memory: Record<string, number>
    cwd: string
    config: { host: string; port: number; corsOrigins: '*' | string[] }
  }
}

/** 数据目录中的一个 SQLite 库文件。 */
export interface DatabaseFileDto {
  name: string
  file: string
  size: number
  modifiedAt: string
  selected: boolean
}

/** `/api/system/databases` 返回载荷。 */
export interface DatabaseListPayload {
  files: DatabaseFileDto[]
  selectedName: string | null
  source: 'env' | 'pointer' | 'default'
  locked: boolean
}

/** `/api/system/databases/create` 返回载荷。 */
export interface DatabaseCreatePayload {
  name: string
  file: string
  created: true
}

/** `/api/system/databases/select` 返回载荷。 */
export interface DatabaseSelectPayload {
  name: string
  changed: boolean
  restartRequired: boolean
  restartScheduled: boolean
}

/** 服务端 `/api/health` 的返回载荷。 */
export interface HealthPayload {
  status: 'ok'
  version: string
  uptimeSeconds: number
  timestamp: string
  database: {
    status: 'up'
    driver: string
    file: string
    latencyMs: number
  }
}

/**
 * 调试数据契约。
 *
 * 调试数据是「按网址存档的响应原文」：采集任务与规则测试器在发请求之前先查这里，
 * **网址完全相等**时直接拿存档的 raw，不再访问目标站点。
 * 它存在独立的 SQLite 库（`data/debug.db`）里，和业务库分开，随时可以整库删掉重建。
 *
 * 列表接口刻意不返回 raw（可能几百 KB），只返回大小；编辑时单独取详情。
 */

/** 存档原文的类型：json 时管道按 JSON 解析，其余按 HTML。 */
export type DebugContentType = 'html' | 'json'

/** 调试数据列表项（不含 raw）。 */
export interface DebugSampleDto {
  id: number
  /** 精确匹配键：采集 / 测试时的完整网址 */
  url: string
  /** 命中后返回给采集流程的状态码 */
  statusCode: number
  contentType: DebugContentType
  /** 备注，便于说明这条数据是怎么来的 */
  note: string | null
  /**
   * 是否可用。禁用等同于这条数据不存在：采集与测试命中时直接跳过，
   * 但原文仍保留在库里，随时可以重新启用。默认可用。
   */
  enabled: boolean
  /** 原文长度（字节），列表里代替 raw 展示 */
  rawSize: number
  /** 被采集 / 测试命中的次数 */
  hitCount: number
  /** 最近一次命中的时间（ISO 8601） */
  lastHitAt: string | null
  createdAt: string
  updatedAt: string
}

/** 调试数据详情（含 raw），只在查看 / 编辑单个条目时返回。 */
export interface DebugSampleDetailDto extends DebugSampleDto {
  raw: string
}

/** 新增 / 编辑调试数据的入参。 */
export interface DebugSampleInput {
  url: string
  raw: string
  statusCode?: number
  contentType?: DebugContentType
  note?: string | null
  enabled?: boolean
}

/** 调试数据列表的筛选条件（服务端 Schema 的对外形态）。 */
export interface DebugSampleQuery {
  keyword?: string
  contentType?: DebugContentType
  enabled?: boolean
}

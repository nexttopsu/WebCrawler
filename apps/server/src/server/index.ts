import { networkInterfaces } from 'node:os'
import { serve } from 'h3'
import { closeDatabase, initDatabase } from '../database/index.js'
import { createApp } from './app.js'
import { startBackgroundJobs, stopBackgroundJobs } from './app-runtime.js'
import { loadConfig } from './config.js'
import { createLogger } from './lib/logger.js'
import { setRestartHandler } from './lib/restart.js'

const config = loadConfig()
const logger = createLogger(config.logLevel)

/**
 * 启动日志里展示的访问地址。
 *
 * 监听 `0.0.0.0` 时打印具体网卡地址：`http://0.0.0.0:3000` 既点不开，
 * 也没法直接告诉用户手机上该输哪个 IP。
 */
function describeUrls(host: string, port: number): string[] {
  if (host !== '0.0.0.0' && host !== '::') return [`http://${host}:${port}`]

  const urls: string[] = []
  for (const entries of Object.values(networkInterfaces())) {
    for (const entry of entries ?? []) {
      if (entry.family === 'IPv4' && !entry.internal) urls.push(`http://${entry.address}:${port}`)
    }
  }
  return urls.length > 0 ? urls : [`http://localhost:${port}`]
}

async function main(): Promise<void> {
  const database = initDatabase({ file: config.databaseFile })
  const app = createApp({ config, logger })
  const background = startBackgroundJobs({ scheduler: config.schedulerEnabled })

  const server = serve(app, { port: config.port, hostname: config.host })

  logger.info(`${config.name} v${config.version} 已启动`, {
    url: describeUrls(config.host, config.port),
    host: config.host,
    env: config.env,
    database: database.file,
    schemaVersion: database.migrations.at(-1)?.id ?? 0,
    recoveredTasks: background.recovery.requeued.length,
    interruptedTasks: background.recovery.failed.length,
    schedules: background.schedules,
  })

  let shuttingDown = false
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) return
    shuttingDown = true
    logger.info(`收到 ${signal}，正在关闭服务`)

    try {
      await stopBackgroundJobs()
      await server.close()
      closeDatabase()
      logger.info('服务已停止')
      process.exit(0)
    } catch (error) {
      logger.error('关闭服务失败', {
        error: error instanceof Error ? error.message : String(error),
      })
      process.exit(1)
    }
  }

  // 生产环境由外部进程管理器拉起；本地开发保留进程，前端提示手动重启
  if (config.env === 'production') {
    setRestartHandler(() => void shutdown('DB_SWITCH'))
  }

  process.once('SIGINT', () => void shutdown('SIGINT'))
  process.once('SIGTERM', () => void shutdown('SIGTERM'))
}

main().catch((error: unknown) => {
  logger.error('服务启动失败', {
    error: error instanceof Error ? { name: error.name, message: error.message, stack: error.stack } : String(error),
  })
  closeDatabase()
  process.exit(1)
})

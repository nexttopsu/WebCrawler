/**
 * 受控重启钩子。
 *
 * 纯网页版没有桌面壳负责拉起进程：生产环境由 index.ts 注册优雅停机回调，
 * 外部进程管理器（systemd / pm2 / docker）负责重新拉起；本地开发不注册，
 * 切换接口只返回 `restartRequired`，由前端提示手动重启，避免开发服务器被误杀。
 */
type RestartHandler = () => void

let handler: RestartHandler | null = null

export function setRestartHandler(fn: RestartHandler): void {
  handler = fn
}

export function clearRestartHandler(): void {
  handler = null
}

/** 安排一次重启；返回 false 表示当前进程没有注册重启钩子。 */
export function requestRestart(delayMs = 300): boolean {
  if (!handler) return false
  const timer = setTimeout(() => handler?.(), delayMs)
  timer.unref?.()
  return true
}

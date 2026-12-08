import { ipcMain, shell } from 'electron'
import {
  createLogger,
  ensureLogsDir,
  logSettings,
  recentLogs,
  clearLogs,
  reconfigureLogs
} from '../services/logging'
import { fail } from './_util'

/** 日志管理 IPC(设置 → 日志 tab):近实时尾部/打开目录/清空/策略配置 */

const log = createLogger('logs')

export function registerLogHandlers(): void {
  // 读取一次 app_config 中的日志策略(logs.keepDays/logs.ringMax)
  try {
    reconfigureLogs()
  } catch {
    /* db 未就绪时保持默认,applyConfig 可随时刷新 */
  }

  ipcMain.handle(
    'cs:logs:recent',
    (
      _e,
      opts: {
        minLevel?: 'debug' | 'info' | 'warn' | 'error'
        scope?: string
        query?: string
        sinceMs?: number
        max?: number
      }
    ) => {
      try {
        const max = Math.min(Math.max(Math.floor(Number(opts?.max) || 500), 1), 2000)
        return { ok: true as const, entries: recentLogs({ ...opts, max }) }
      } catch (err) {
        return {
          ok: false as const,
          error: err instanceof Error ? err.message : String(err)
        }
      }
    }
  )

  /**
   * 渲染端异常上报：错误边界捕获的崩溃写进主进程日志。
   * 没有这条时，用户端出现的白屏/异常只能靠"复现"，日志里什么都没有。
   * 只收结构化摘要（message + 组件栈前几行），不接收任意对象。
   */
  ipcMain.handle(
    'cs:logs:renderer',
    (_e, payload: { message?: string; stack?: string; where?: string }) => {
      try {
        const msg = String(payload?.message ?? '').slice(0, 500)
        const stack = String(payload?.stack ?? '').slice(0, 1200)
        log.error(`渲染端异常[${String(payload?.where ?? 'unknown')}]: ${msg}`, stack)
        return { ok: true as const }
      } catch (err) {
        return fail(err)
      }
    }
  )

  ipcMain.handle('cs:logs:openFolder', () => {
    try {
      const dir = ensureLogsDir()
      void shell.openPath(dir)
      return { ok: true as const }
    } catch (err) {
      return fail(err)
    }
  })

  ipcMain.handle('cs:logs:clear', () => {
    try {
      const { removed } = clearLogs()
      log.info(`日志已清空(移除 ${removed} 个文件)`)
      return { ok: true as const, removed }
    } catch (err) {
      return fail(err)
    }
  })

  ipcMain.handle('cs:logs:applyConfig', () => {
    try {
      reconfigureLogs()
      const s = logSettings()
      log.info(`日志策略已应用:保留 ${s.keepDays} 天 / 内存 ${s.ringMax} 条`)
      return { ok: true as const, ...s }
    } catch (err) {
      return fail(err)
    }
  })
}

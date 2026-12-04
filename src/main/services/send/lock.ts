import { app } from 'electron'
import { closeSync, openSync, readFileSync, rmSync, writeSync } from 'fs'
import { join } from 'path'
import { decideSendLock, parseSendLock, SEND_LOCK_STALE_MS } from './lockLogic'

/**
 * 跨进程发送锁的 IO 部分（判定在 lockLogic.ts）。
 *
 * 锁文件用 wx 独占创建：先写临时判断、再由内核仲裁"谁先创建"，比"读一眼再写"可靠一档。
 * 任何拿不到锁的情况都返回 null，由调用方拒绝这次发送——宁可少发一条，也不要两个实例
 * 同时往微信里打字。
 */

export interface SendLockHandle {
  path: string
  release: () => void
}

/**
 * 锁必须在**用户会话级**共享，而不是 userData 级：打包版与开发版的 userData 不是同一个目录，
 * 放在 userData 里等于两个副本各锁各的，正好漏掉要防的场景。临时目录是按用户隔离、跨安装包
 * 共享的，语义正好（不同 Windows 会话有各自的桌面，本来就不冲突）。
 */
function lockPath(): string {
  return join(app.getPath('temp'), 'wechat-cs-send.lock')
}

function readLock(path: string): ReturnType<typeof parseSendLock> {
  try {
    return parseSendLock(readFileSync(path, 'utf8'))
  } catch {
    return null
  }
}

/** 进程是否还活着：EPERM 说明存在但没权限（仍算活着），ESRCH 才是死了 */
function holderAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM'
  }
}

export function acquireSendLock(staleMs: number = SEND_LOCK_STALE_MS): SendLockHandle | null {
  const path = lockPath()
  const existing = readLock(path)
  const decision = decideSendLock(
    existing,
    Date.now(),
    process.pid,
    existing ? holderAlive(existing.pid) : false,
    staleMs
  )
  if (decision === 'wait') return null

  const payload = JSON.stringify({
    pid: process.pid,
    since: Date.now(),
    scope: app.getPath('userData')
  })
  try {
    // 'wx' = 只有文件不存在才创建；被抢了就重读一次再判（说明对方比我们快一步）
    const fd = openSync(path, 'wx')
    try {
      writeSync(fd, payload)
    } finally {
      closeSync(fd)
    }
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST') return null
    const again = readLock(path)
    const retry = decideSendLock(
      again,
      Date.now(),
      process.pid,
      again ? holderAlive(again.pid) : false,
      staleMs
    )
    if (retry === 'wait') return null
    try {
      const fd = openSync(path, 'w')
      try {
        writeSync(fd, payload)
      } finally {
        closeSync(fd)
      }
    } catch {
      return null
    }
  }

  return {
    path,
    release: () => {
      try {
        if (parseSendLock(readFileSync(path, 'utf8'))?.pid === process.pid)
          rmSync(path, { force: true })
      } catch {
        /* 锁已经不在或读不出来：本来就不该再动别人的文件 */
      }
    }
  }
}

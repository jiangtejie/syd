/**
 * 跨进程发送锁的**判定**（纯函数，可自检）。
 *
 * 为什么需要：注入是"抢键盘 + 改剪贴板"的独占动作，而 Electron 的 requestSingleInstanceLock
 * 只防"同一个安装包开两份"。打包版 + 开发版、或两个 Windows 用户会话，可以同时驱动同一块
 * 桌面——两边互相抢焦点、互相覆盖剪贴板，表现就是"发送时灵时不灵"。
 *
 * 锁文件放在 userData 下，内容是持有者的 pid 与时间戳。判定只看三件事：是不是自己、持有者
 * 还活着吗、有没有超时没释放。IO 在 lock.ts，这里只留决策，方便把边界情况钉死在自检里。
 */

export interface SendLockInfo {
  /** 持有者进程号 */
  pid: number
  /** 拿锁时刻（ms） */
  since: number
  /** 实例范围（userData 路径），只用于日志 */
  scope: string
}

export type SendLockDecision =
  /** 没有锁 / 坏文件 / 是自己 / 持有者已死 / 已超时 → 直接接管 */
  | 'acquire'
  /** 别人正持有且还新鲜 → 让路 */
  | 'wait'

/**
 * 默认 2 分钟：一次注入最坏约 45s（脚本超时）+ 12s（文件校验），留足余量。
 * 超时后接管是有意的：进程被挂起或崩溃但 PID 被复用时，锁文件会永远挡着发送。
 */
export const SEND_LOCK_STALE_MS = 120_000

export function parseSendLock(raw: string | null | undefined): SendLockInfo | null {
  if (!raw) return null
  try {
    const j = JSON.parse(raw) as Partial<SendLockInfo>
    if (!j || typeof j.pid !== 'number' || typeof j.since !== 'number') return null
    if (!Number.isInteger(j.pid) || j.pid <= 0) return null
    if (!Number.isFinite(j.since)) return null
    return { pid: j.pid, since: j.since, scope: typeof j.scope === 'string' ? j.scope : '' }
  } catch {
    return null
  }
}

export function decideSendLock(
  existing: SendLockInfo | null,
  now: number,
  myPid: number,
  holderAlive: boolean,
  staleMs: number = SEND_LOCK_STALE_MS
): SendLockDecision {
  if (!existing) return 'acquire'
  if (existing.pid === myPid) return 'acquire'
  if (!holderAlive) return 'acquire'
  const age = now - existing.since
  if (!Number.isFinite(age) || age < 0) return 'wait'
  return age >= staleMs ? 'acquire' : 'wait'
}

/** 释放时只删自己的锁：别人接管过之后，不能把别人的锁删掉 */
export function shouldReleaseSendLock(existing: SendLockInfo | null, myPid: number): boolean {
  return !!existing && existing.pid === myPid
}

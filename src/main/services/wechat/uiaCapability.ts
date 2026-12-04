import { execFile } from 'child_process'
import { promisify } from 'util'
import { join } from 'path'
import { app } from 'electron'
import { getConfig, setConfig } from '../../db/repos/config'
import { createLogger } from '../logging'
import type { UiaCapability } from '../../../shared/types'

const uiaLog = createLogger('uia')
const execFileP = promisify(execFile)

/**
 * UIA 能力探测（可选能力，发送链路不依赖它）。
 *
 * 为什么需要：整套 UIA 方案只在"客户端真的暴露控件树"时才有意义，而控件树随微信版本变化。
 * 与其写死一张版本表，不如让应用自己回答"这台机器上的客户端支不支持"：
 *   ① 扫描 Weixin.dll 找 QAccessible 闸门地址（自带 PE 扫描，不依赖外部工具）；
 *   ② 写 1 字节 → 读无障碍树 → **无论结果如何都写回原值**；
 *   ③ 结论按 DLL 身份（版本目录 + 大小 + mtime）缓存，微信升级后自动重测一次。
 *
 * 结论只是"能不能用"，本轮不启用 UIA 操作——真要用起来时，这里是现成的开关。
 */
function scriptPath(): string {
  return app.isPackaged
    ? join(process.resourcesPath, 'ps/wechat-uia.ps1')
    : join(app.getAppPath(), 'resources/ps/wechat-uia.ps1')
}

function psCachePath(): string {
  return join(app.getPath('userData'), 'uia-capability.json')
}

/** 读上次的探测结论（没有 / 解析失败返回 null） */
export function cachedUiaCapability(): UiaCapability | null {
  try {
    const raw = getConfig('uia.capability')
    if (!raw) return null
    const j = JSON.parse(raw) as Partial<UiaCapability>
    if (typeof j?.identity !== 'string' || !j.identity) return null
    return {
      identity: j.identity,
      supported: j.supported === true,
      descendants: Number.isFinite(j.descendants as number) ? Number(j.descendants) : -1,
      rootClass: typeof j.rootClass === 'string' ? j.rootClass : '',
      gateRva: Number.isFinite(j.gateRva as number) ? Number(j.gateRva) : -1,
      at: Number.isFinite(j.at as number) ? Number(j.at) : 0
    }
  } catch {
    return null
  }
}

async function runUia(args: string[]): Promise<Record<string, unknown> | null> {
  try {
    const { stdout } = await execFileP(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy',
        'Bypass',
        '-File',
        scriptPath(),
        ...args
      ],
      { timeout: 90_000, windowsHide: true }
    )
    const last = stdout.trim().split(/\r?\n/).pop() ?? ''
    const a = last.indexOf('{')
    const b = last.lastIndexOf('}')
    if (a < 0 || b <= a) return null
    return JSON.parse(last.slice(a, b + 1)) as Record<string, unknown>
  } catch {
    return null
  }
}

/**
 * 探测一次（或命中脚本缓存）。设为强制时忽略缓存——设置页的「重新检测」用它。
 * 设置里 inject.uiaProbe=0 时只读缓存、不再写内存（force 除外，那是用户手点的）。
 */
export async function probeUiaCapability(
  force = false
): Promise<{ ok: boolean; capability?: UiaCapability; error?: string }> {
  if (!force && getConfig('inject.uiaProbe') === '0') return { ok: false, error: 'UIA 探测已关闭' }
  const args = ['-Action', 'probe', '-CachePath', psCachePath()]
  if (force) args.push('-Force')
  const r = await runUia(args)
  if (!r || r.ok !== true || typeof r.identity !== 'string') {
    return { ok: false, error: String(r?.error ?? r?.note ?? '探测失败') }
  }
  const cap: UiaCapability = {
    identity: String(r.identity),
    supported: r.supported === true,
    descendants: Number.isFinite(r.descendants as number) ? Number(r.descendants) : -1,
    rootClass: typeof r.rootClass === 'string' ? r.rootClass : '',
    gateRva: Number.isFinite(r.gateRva as number) ? Number(r.gateRva) : -1,
    at: Date.now()
  }
  setConfig('uia.capability', JSON.stringify(cap))
  uiaLog.info(
    cap.supported
      ? `UIA 可用：客户端 ${cap.identity}，控件 ${cap.descendants} 个（闸门 RVA 0x${cap.gateRva.toString(16)}）`
      : `UIA 不可用：客户端 ${cap.identity} 只暴露自绘表面（后代 ${cap.descendants}，闸门 RVA 0x${cap.gateRva.toString(16)}）`
  )
  return { ok: true, capability: cap }
}

/**
 * 应用连上微信后调一次：身份没变就什么都不做（不写内存），换了版本才重新探测。
 * 这样"微信升级后自动支持上"不需要任何人记得点按钮。
 */
export async function ensureUiaCapability(): Promise<void> {
  if (getConfig('inject.uiaProbe') === '0') return
  const st = await runUia(['-Action', 'status', '-CachePath', psCachePath()])
  const identity = typeof st?.identity === 'string' ? st.identity : ''
  const cached = cachedUiaCapability()
  if (!identity) return
  if (cached && cached.identity === identity) return
  await probeUiaCapability(false)
}

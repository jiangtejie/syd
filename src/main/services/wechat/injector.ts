import { execFile } from 'child_process'
import { promisify } from 'util'
import { join } from 'path'
import { app, BrowserWindow } from 'electron'
import { existsSync, statSync, writeFileSync, rmSync, mkdirSync, readFileSync } from 'fs'
import { getConfig, getConfigNumber } from '../../db/repos/config'
import { injectShotDir } from './injectShots'
import { createLogger } from '../logging'

/**
 * 注入失败原文的落点。
 * humanizeInjectError 会把英文原文翻成面向用户的中文提示——那是对的，但**原文里的
 * stage 与遮挡详情随之丢失**，事后只能靠猜（12:58 那三次失败就是这样：日志里只剩中文，
 * 分不清是"没抢到前台"还是"搜索框被盖住"）。原文一律先落日志，再翻译。
 */
const injectLog = createLogger('inject')

/**
 * 微信桌面注入引擎（T8，方案 §4.2 发送层）。
 * 通过 PowerShell 调用 Win32 API（user32）：找窗口 → 抢前台 → Ctrl+F 搜索会话 →
 * 剪贴板粘贴正文 → Enter 发送。注入是全局独占资源，串行化由 sendService 队列保证。
 */

const execFileP = promisify(execFile)

export interface InjectResult {
  ok: boolean
  error?: string
  /**
   * 稳定失败码（脚本侧由 wechat-ocr.ps1 的 Get-WxErrorCode 产出；进程层失败由本文件给出
   * STATE_UNKNOWN / TIMEOUT / SCRIPT_ERROR）。重试策略只看它，不看提示文案。
   */
  code?: string
  /** 是否已确认微信在前台完成注入 */
  sent?: boolean
  /** 实际打开的会话标题(OCR 读回,用于审计与排查) */
  opened?: string
  /** 本次发送的诊断目录（截图 / OCR 行 / phase 时间线），失败时打日志指路 */
  shotDir?: string
}

/**
 * 打开会话时的判定依据(传给 wechat-inject.ps1 的 -NamesFile / -IsGroup):
 * 微信 4.x 是自绘界面(UI Automation 只有一个 MMUIRender 表面),搜索结果第一行
 * 永远是「搜索网络结果」而不是群聊,所以脚本改成截图 + 系统 OCR 定位结果行并点击,
 * 读完会话标题确认无误才输入。names 是会话列表的全部展示名,用来判断「刚打开的
 * 会话」是不是目标——比目标更接近别的会话名时直接中止,一个字都不输入。
 */
export interface InjectContext {
  names?: string[]
  /** 目标是群聊(sessionId 以 @chatroom 结尾):决定在搜索结果的哪个区块里找 */
  isGroup?: boolean
  /**
   * 上一次发送打开、且尚未确认失效的会话标题。非空时脚本先只读一帧会话标题：
   * 证明它就是目标就跳过整段搜索（两次点击 + 三张截图 + 两次清空），否则照旧全流程。
   * 复用只在"标题严格匹配且没有更近的会话名"时成立，判错的方向永远是"多发一次搜索"。
   */
  assumeOpen?: string
}

function pad2(n: number): string {
  return n < 10 ? '0' + n : String(n)
}

/** 目录名形状必须与 securityPolicy.ts 的 INJECT_JOB_DIR_PATTERN 一致（清理会整目录删） */
function jobDirName(now: Date = new Date()): string {
  return (
    String(now.getFullYear()) +
    pad2(now.getMonth() + 1) +
    pad2(now.getDate()) +
    '-' +
    pad2(now.getHours()) +
    pad2(now.getMinutes()) +
    pad2(now.getSeconds()) +
    '-' +
    Math.random().toString(36).slice(2, 6)
  )
}

/**
 * 每次发送一个诊断目录：截图（wx-*.png）、OCR 行（ocr-*.json）、阶段时间线（phase.log）
 * 全在里面，事后可以整目录回放"当时屏幕是什么、识别成了什么、走到哪一步"。
 *
 * 固定文件名互相覆盖是旧形态的根因：连发两条之后，第一条的现场就没了。失败时这个目录
 * 会被写进日志，排查不用再等复现。
 */
function createJobShotDir(): string {
  const root = injectShotDir()
  const dir = join(root, jobDirName())
  try {
    mkdirSync(dir, { recursive: true })
    return dir
  } catch {
    try {
      mkdirSync(root, { recursive: true })
      return root
    } catch {
      return app.getPath('temp')
    }
  }
}

/**
 * 注入脚本写在截图旁边的阶段标记(见 wechat-inject.ps1 的 Set-WxPhase)。
 * 进程被杀/超时后靠它区分「一个字都还没输入」与「回车已经按下」——
 * 前者可以安全重试,后者再发一次就是重复消息。
 */
function readPhase(dir: string): string {
  try {
    return readFileSync(join(dir, 'wx-phase.txt'), 'utf8').trim()
  } catch {
    return ''
  }
}

function clearPhase(dir: string): void {
  try {
    rmSync(join(dir, 'wx-phase.txt'), { force: true })
  } catch {
    /* 没有残留也无所谓 */
  }
}

/** 脚本返回的 code 只接受字符串；其他形态一律当作"没有 code"（走兜底判据） */
function readCode(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

/** 状态未知(可能已发出):绝不自动重试,交人工确认 */
function unknownStateResult(): InjectResult {
  return {
    ok: false,
    code: 'STATE_UNKNOWN',
    error:
      '发送状态未知:注入过程被中断,但回车已经按下过——请到该会话确认是否已发出(系统不会自动重试)'
  }
}

/**
 * 进程层失败：脚本被杀 / 超时 / 输出不是 JSON。
 * 这一类拿不到脚本的 code，必须自己给一个——而且方向只有一个：**不确定就绝不重试**。
 */
function describeRunError(e: unknown, dir: string): InjectResult {
  // 回车之前被杀才可以安全重来；phase 已经走到 enter/done 就只能交人工确认
  const phase = readPhase(dir)
  if (phase === 'enter' || phase === 'done') return unknownStateResult()
  const raw = e instanceof Error ? e.message : String(e)
  const meta = e as { killed?: boolean; signal?: string; code?: string | number } | null
  const timedOut =
    meta?.killed === true ||
    meta?.signal === 'SIGTERM' ||
    meta?.code === 'ETIMEDOUT' ||
    /timed? ?out|ETIMEDOUT/i.test(raw)
  if (timedOut) {
    return { ok: false, code: 'TIMEOUT', error: humanizeInjectError('timed out') ?? raw }
  }
  return { ok: false, code: 'SCRIPT_ERROR', error: humanizeInjectError(raw) ?? raw }
}

/** 会话名清单(一行一个,UTF-8)交给 PS 侧做最近邻校验;用完即删 */
function writeNamesFile(names: string[] | undefined): string | null {
  if (!names || names.length === 0) return null
  try {
    const p = join(app.getPath('temp'), 'wx-names-' + process.pid + '-' + Date.now() + '.txt')
    writeFileSync(p, names.slice(0, 5000).join('\n'), 'utf8')
    return p
  } catch {
    return null
  }
}

function scriptPath(): string {
  return app.isPackaged
    ? join(process.resourcesPath, 'ps/wechat-inject.ps1')
    : join(app.getAppPath(), 'resources/ps/wechat-inject.ps1')
}

/**
 * 注入时把自己的窗口让开。
 *
 * 生产环境里挡在微信前面的往往就是本应用：运维刚在这里点了「发送」，而 Windows 不允许
 * 一个后台进程把前台从另一个应用手里抢走（SetForegroundWindow 会被静默拒绝），于是脚本
 * 的截图会拍到本应用、按键也会落在本应用上。把窗口最小化同时解决两件事——不再遮挡、
 * 也不再是前台持有者。
 *
 * 只在"窗口可见 + 获得焦点"时让开（后台自动发送不该动用户的窗口）；恢复放在 finally 里
 * 由 Node 执行（不是 PowerShell 子进程），所以子进程被超时杀掉也不会把应用留在最小化。
 */
interface YieldedWindow {
  win: BrowserWindow
  wasMaximized: boolean
}

function yieldAppWindow(): YieldedWindow | null {
  if (getConfig('inject.yieldWindow') === '0') return null
  for (const win of BrowserWindow.getAllWindows()) {
    if (win.isDestroyed() || !win.isVisible() || win.isMinimized() || !win.isFocused()) continue
    const wasMaximized = win.isMaximized()
    try {
      win.minimize()
    } catch {
      return null
    }
    return { win, wasMaximized }
  }
  return null
}

function restoreAppWindow(state: YieldedWindow | null): void {
  if (!state) return
  const { win, wasMaximized } = state
  try {
    // 只恢复"我们按下去的"：用户中途自己把窗口收起来，不该被我们还回来
    if (win.isDestroyed() || !win.isMinimized()) return
    win.restore()
    if (wasMaximized && !win.isMaximized()) win.maximize()
  } catch {
    /* 窗口恢复失败不该影响发送结果 */
  }
}

/**
 * 单次注入的超时。
 * 30s 对"等用户空闲 + 三轮搜索重试 + 五帧 OCR"来说太紧：最坏路径会越过它，而超时会被
 * 判成"状态未知"（等于白等一次、还可能让用户重复点发送）。节点侧 45s 仍小于渲染端 60s。
 */
const INJECT_TIMEOUT_MS = 45_000

async function runPs(args: string[]): Promise<Record<string, unknown>> {
  const yielded = yieldAppWindow()
  try {
    return await runPsInner(args)
  } finally {
    restoreAppWindow(yielded)
  }
}

async function runPsInner(args: string[]): Promise<Record<string, unknown>> {
  const { stdout } = await execFileP(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', scriptPath(), ...args],
    { timeout: INJECT_TIMEOUT_MS, windowsHide: true }
  )
  const lines = stdout.trim().split(/\r?\n/)
  const last = lines[lines.length - 1] ?? ''
  const start = last.indexOf('{')
  const end = last.lastIndexOf('}')
  if (start < 0 || end < 0) throw new Error(`注入脚本输出异常: ${stdout.slice(0, 200)}`)
  return JSON.parse(last.slice(start, end + 1)) as Record<string, unknown>
}

/** 注入错误 → 可行动中文提示(脚本/异常信息对普通用户不友好) */
export function humanizeInjectError(raw: string | undefined): string | undefined {
  if (!raw) return undefined
  if (/wechat window not found|window not found/i.test(raw)) {
    return '未检测到微信窗口:请先登录桌面微信并保持打开(最小化也可以),再重试发送'
  }
  if (/focus stolen/i.test(raw)) {
    return '微信窗口焦点被抢:发送期间请勿点击其它窗口或弹窗,稍后重试'
  }
  if (/clipboard busy/i.test(raw)) {
    return '系统剪贴板正被占用,请稍等几秒重试'
  }
  if (/workstation is locked/i.test(raw)) {
    return '电脑已锁屏:锁屏期间无法操作微信,请解锁后再重试(排队中的发送不会被消耗)'
  }
  // 焦点失败 ≠ 被遮挡：脚本只有在真的扫到"别人盖在微信上"时才报 covered，
  // 这里必须单独说清，否则用户会去挪窗口而不是关弹窗。
  if (/did not take focus/i.test(raw)) {
    // 原文形如 "did not take focus (in front: msedge "标题"): ..."
    const blocker = raw.match(/in front:\s*([^)]*)\)/i)
    const who = blocker && blocker[1].trim() ? `（前台被 ${blocker[1].trim()} 占着）` : ''
    return `微信没能到前台${who}:先点一下微信窗口（或最小化占着前台的那个程序）再重试；锁屏/UAC 弹窗也会这样`
  }
  // 「窗口闪一下又退回后台」的实际原因:注入时微信没抢到前台/被别的窗口盖住。
  // 脚本现在会点名挡在前面的应用(Get-WxCoveredBy),这里直接把它翻译成可执行的建议。
  if (/window is covered by another window/i.test(raw)) {
    const who = raw.match(/covered by another window at[^:]*:\s*([^"(]+)/i)?.[1]?.trim()
    const title = raw.match(/\("([^"]*)"\)/)?.[1]?.trim()
    const blocker = [who, title ? `「${title}」` : ''].filter(Boolean).join(' ')
    return `微信窗口被其它窗口盖住了${blocker ? `（挡在前面的是 ${blocker}）` : ''}:请把微信窗口拖到没被遮挡的位置、或先点一下微信窗口让它到最前,再重试`
  }
  // 两种 not clickable 的处置不同:搜索框点不到 vs 结果行点不到,分开说
  if (/search box is not clickable/i.test(raw)) {
    return '微信搜索框点不到(窗口太小、被别的窗口挡住或已移出屏幕):请把微信窗口摆好后再重试'
  }
  if (/search result row is not clickable/i.test(raw)) {
    return '微信搜索结果行点不到(窗口被移走或被挡住):请让微信窗口保持可见后重试'
  }
  if (/not clickable/i.test(raw)) {
    return '微信窗口不可点击(可能已移出屏幕/被遮挡/太小):请把微信窗口摆好后再重试'
  }
  if (/attachment draft not detected/i.test(raw)) {
    return '图片/文件没能粘进聊天输入框(回车未按下,什么都没发出):请重试;若反复出现请检查微信是否卡住'
  }
  if (/body text is not in the chat input/i.test(raw)) {
    return '正文没能进到聊天输入框(回车未按下,什么都没发出):请重试;若反复出现请检查微信是否卡住'
  }
  if (/user is actively typing/i.test(raw)) {
    return '检测到你正在操作,这次发送已让路(避免和你的输入打架):等你停下来再点一次即可'
  }
  if (/user took the mouse/i.test(raw)) {
    return '发送过程中鼠标被移走了,已中止(还没输入任何内容):请勿在发送期间操作,稍后重试'
  }
  if (/multiple wechat windows/i.test(raw)) {
    // 脚本只在「真的多开」(多个微信进程各有一个主窗口)时返回,并带上实例明细:
    // "Multiple WeChat windows found: 2 instances (pid 1 微信; pid 2 微信)"
    const detail = raw.match(/multiple wechat windows[^(]*\(([^)]*)\)/i)?.[1]?.trim()
    const which = detail ? `(${detail})` : ''
    return `检测到多个微信实例${which}:为避免发错群,请退出多余的微信(只保留一个)后重试`
  }
  if (/wrong chat opened/i.test(raw)) {
    // 脚本 OCR 读回的会话标题与原目标不符时中止,此时一个字都没输入
    const m = raw.match(/header reads "([^"]*)"/i)
    const which = m?.[1]?.trim()
    return which
      ? '打开的会话不是目标会话(实际打开:' + which + '):已中止,未发出任何内容'
      : '打开的会话不是目标会话:已中止,未发出任何内容'
  }
  if (/target row not found in search results/i.test(raw)) {
    return '未在微信搜索结果里找到该会话:请确认群名/备注是否正确、微信窗口能正常操作后重试'
  }
  if (/search box did not open/i.test(raw)) {
    return '微信搜索框没能打开:请确认微信窗口没有被遮挡或卡住,稍后重试'
  }
  if (/ocr unavailable/i.test(raw)) {
    return '系统缺少中文 OCR 组件:设置 → 时间和语言 → 语言和区域 → 中文(简体) → 语言选项 → 可选功能里安装「光学字符识别」后重试'
  }
  if (/screenshot failed|ocr failed/i.test(raw)) {
    return '微信窗口截图/识别失败:请让微信窗口保持可见(不要被其它窗口盖住)后重试'
  }
  if (/file not found/i.test(raw)) {
    return '待发送的文件不存在或已被移动,请重新选择'
  }
  if (/timed out|timeout|timedout/i.test(raw)) {
    return '微信未在限时内响应:请确认微信窗口可输入(未锁屏/未卡死)后重试'
  }
  if (!/[\u4e00-\u9fa5]/.test(raw) && /failed to|exception|error|输出异常/i.test(raw)) {
    return `注入执行失败(${raw.slice(0, 90)})`
  }
  return undefined
}

/**
 * 发送/文件动作共用的可选参数:
 * - AssumeOpen  : 复用已打开的会话(省掉整段搜索)
 * - IdleTimeoutMs: 等操作者停手的时间,超出才放弃(默认 15s;0 表示不等待)
 */
function pushInjectOptions(args: string[], ctx: InjectContext): void {
  if (ctx.assumeOpen) args.push('-AssumeOpen', ctx.assumeOpen)
  const idle = getConfigNumber('inject.idleTimeoutMs', 15_000)
  args.push('-IdleTimeoutMs', String(Math.max(0, Math.round(idle))))
  // 注入期间把微信临时置顶：最大化的浏览器会把每个探针点判成"被遮挡"、把每个按键吃掉。
  // 默认开；发送结束（含所有失败分支）由脚本 finally 收回。
  args.push('-KeepTopMost', getConfig('inject.keepTopMost') === '0' ? '0' : '1')
}

/** 搜索会话名 → 打开(OCR 定位+点击+标题校验) → 粘贴正文 → Enter */
export async function sendToChat(
  targetName: string,
  text: string,
  ctx: InjectContext = {}
): Promise<InjectResult> {
  // 会话名过长时截断（搜索框有长度限制）
  const target = targetName.length > 30 ? targetName.slice(0, 30) : targetName
  const jobDir = createJobShotDir()
  const namesFile = writeNamesFile(ctx.names)
  clearPhase(jobDir)
  try {
    const args = [
      '-Action',
      'send',
      '-Target',
      target,
      '-Text',
      text,
      '-IsGroup',
      ctx.isGroup === false ? '0' : '1',
      '-ShotDir',
      jobDir
    ]
    if (namesFile) args.push('-NamesFile', namesFile)
    pushInjectOptions(args, ctx)
    const r = await runPs(args)
    const rawErr = r.error as string | undefined
    if (!r.ok && rawErr) injectLog.warn(`注入失败原文：${rawErr}`)
    return {
      ok: !!r.ok,
      code: readCode(r.code),
      error: humanizeInjectError(rawErr) ?? rawErr,
      sent: r.sent as boolean | undefined,
      opened: r.opened as string | undefined,
      shotDir: jobDir
    }
  } catch (e) {
    return { ...describeRunError(e, jobDir), shotDir: jobDir }
  } finally {
    if (namesFile) {
      try {
        rmSync(namesFile, { force: true })
      } catch {
        /* 临时文件删不掉不影响发送 */
      }
    }
  }
}

/**
 * 只打开会话，不输入任何内容（补图前把微信切到目标会话）。
 *
 * 复用发送链路同一条搜索/点击/标题校验逻辑，但走脚本的 `open` 动作：
 * 它把正文写入之前的每一步都做了（搜索、点结果行、读标题、最近邻校验），
 * 只是不粘贴、不按回车；开着 `-KeepTopMost 0`，不改变窗口层级。
 */
export async function openChatToSession(
  targetName: string,
  ctx: InjectContext = {}
): Promise<InjectResult> {
  const target = targetName.length > 30 ? targetName.slice(0, 30) : targetName
  const jobDir = createJobShotDir()
  const namesFile = writeNamesFile(ctx.names)
  clearPhase(jobDir)
  try {
    const args = [
      '-Action',
      'open',
      '-Target',
      target,
      '-IsGroup',
      ctx.isGroup === false ? '0' : '1',
      '-ShotDir',
      jobDir,
      '-IdleTimeoutMs',
      '8000'
    ]
    if (namesFile) args.push('-NamesFile', namesFile)
    const r = await runPs(args)
    const rawErr = r.error as string | undefined
    if (!r.ok && rawErr) injectLog.warn(`打开会话失败原文：${rawErr}`)
    return {
      ok: !!r.ok,
      code: readCode(r.code),
      error: humanizeInjectError(rawErr) ?? rawErr,
      opened: r.opened as string | undefined,
      shotDir: jobDir
    }
  } catch (e) {
    return { ...describeRunError(e, jobDir), shotDir: jobDir }
  } finally {
    if (namesFile) {
      try {
        rmSync(namesFile, { force: true })
      } catch {
        /* 临时文件删不掉不影响结果 */
      }
    }
  }
}

/* ── 图片/文件发送 ── */

/** 单文件发送上限(微信对文件/图片的常规限制内留余量) */
const MAX_FILE_BYTES = 100 * 1024 * 1024
/** kind=image 时的可粘贴位图格式;webp 等无法经 System.Drawing 解码,自动按文件发送 */
const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.bmp', '.gif', '.webp'])

export interface SendFileResult extends InjectResult {
  /** true=按图片粘贴发送;false=按文件粘贴发送 */
  asImage?: boolean
}

/** 本地校验文件(存在/类型/大小),通过才发起注入 */
export function validateSendFile(path: string, kind: 'image' | 'file'): string | null {
  if (!path || !path.trim()) return '文件路径为空'
  const p = path.trim()
  if (!existsSync(p)) return '文件不存在或已被移动'
  const st = statSync(p)
  if (!st.isFile()) return '不是文件'
  if (st.size <= 0) return '文件为空'
  if (st.size > MAX_FILE_BYTES) return `文件超过 ${MAX_FILE_BYTES / 1024 / 1024}MB 上限`
  if (kind === 'image') {
    const ext = p.slice(p.lastIndexOf('.')).toLowerCase()
    if (!IMAGE_EXTS.has(ext)) return '不支持的图片格式(支持 png/jpg/jpeg/bmp/gif/webp)'
  }
  return null
}

/** 注入单个文件/图片:打开会话(OCR 校验) → 剪贴板(位图或文件列表) → Ctrl+V → Enter */
export async function sendFileToChat(
  targetName: string,
  path: string,
  kind: 'image' | 'file',
  ctx: InjectContext = {}
): Promise<SendFileResult> {
  const err = validateSendFile(path, kind)
  if (err) return { ok: false, error: err }
  const target = targetName.length > 30 ? targetName.slice(0, 30) : targetName
  const jobDir = createJobShotDir()
  const namesFile = writeNamesFile(ctx.names)
  clearPhase(jobDir)
  try {
    const args = [
      '-Action',
      'sendfile',
      '-Target',
      target,
      '-Path',
      path,
      '-FileKind',
      kind,
      '-IsGroup',
      ctx.isGroup === false ? '0' : '1',
      '-ShotDir',
      jobDir
    ]
    if (namesFile) args.push('-NamesFile', namesFile)
    pushInjectOptions(args, ctx)
    const r = await runPs(args)
    if (!r.ok && typeof r.error === 'string') injectLog.warn(`注入失败原文：${r.error}`)
    return {
      ok: !!r.ok,
      code: readCode(r.code),
      error: humanizeInjectError(r.error as string | undefined) ?? (r.error as string | undefined),
      sent: r.sent as boolean | undefined,
      asImage: r.asImage === true,
      opened: r.opened as string | undefined,
      shotDir: jobDir
    }
  } catch (e) {
    return { ...describeRunError(e, jobDir), shotDir: jobDir }
  } finally {
    if (namesFile) {
      try {
        rmSync(namesFile, { force: true })
      } catch {
        /* 临时文件删不掉不影响发送 */
      }
    }
  }
}

/** 手动注入开关（app_config: inject.enabled，默认开） */
export function injectEnabled(): boolean {
  return getConfig('inject.enabled') !== '0'
}

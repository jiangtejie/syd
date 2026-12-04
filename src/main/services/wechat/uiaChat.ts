import { execFile } from 'child_process'
import { promisify } from 'util'
import { join } from 'path'
import { app } from 'electron'
import { cachedUiaCapability, ensureUiaCapability } from './uiaCapability'
import { openChatToSession } from './injector'
import { pickUniqueTarget } from '../send/guard'
import * as wxService from './wxService'
import { imageTierFiles } from '../media/mediaService'
import { createLogger } from '../logging'
import { clickPointForRow, imageRows, type UiaChatRow } from '../../../shared/uiaImageOpen'
import {
  alignTargetRow,
  alignWindow,
  orderCandidates,
  planScroll,
  toAlignRows,
  type AlignMsg
} from '../../../shared/uiaChatAlign'
import type { ChatMessage } from '../../../shared/types'

const execFileP = promisify(execFile)
const chatLog = createLogger('uia-chat')

/**
 * 「在微信里打开这张图」的主进程侧（参考 wechatauto-replica 的 media.py 移植）。
 *
 * 链路：
 *   1. 本地已有默认图 → 直接成功（预览页档位可能过期）；
 *   2. 确保微信停在目标会话（不在就复用注入层的搜索/点击打开）；
 *   3. 关掉可能残留的图片预览窗，避免"点开"判据失真；
 *   4. 可视行 ↔ DB 消息序列滑窗对齐；目标不在可视区就按行差滚轮过去再对齐；
 *   5. 对不齐（纯图屏/锚点不够）才退回"目标下面压着几张更新的图"的计数法；
 *   6. 逐张点、点前先查文件、点后用 <md5>.dat 是否落地验收，命中即停。
 *
 * 所有失败都带可执行原因，绝不在"认不出"的时候盲点。
 */

const MAX_SCROLLS = 6
/** 对不齐时先盲滚几屏找文字锚点（参考项目没做这一步，会直接放弃） */
const MAX_BLIND_SCROLLS = 4
const BLIND_NOTCHES = 6
const TOTAL_BUDGET_MS = 60_000
const SIDE_TRIES = 2
const MAX_CANDIDATES = 4

function scriptPath(): string {
  return app.isPackaged
    ? join(process.resourcesPath, 'ps/wechat-uia-chat.ps1')
    : join(app.getAppPath(), 'resources/ps/wechat-uia-chat.ps1')
}

async function runChatUia(args: string[]): Promise<Record<string, unknown> | null> {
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
      { timeout: 40_000, windowsHide: true }
    )
    const last = stdout.trim().split(/\r?\n/).pop() ?? ''
    const a = last.indexOf('{')
    const b = last.lastIndexOf('}')
    if (a < 0 || b <= a) return null
    return JSON.parse(last.slice(a, b + 1)) as Record<string, unknown>
  } catch (e) {
    // 脚本的失败分支是 Emit + exit 2/3/4：execFile 会因非零退出码 reject，
    // 但 stdout 里仍有结构化错误。丢掉它只会得到一句没用的 "Command failed"。
    const err = e as { stdout?: string; stderr?: string; message?: string }
    const out = typeof err.stdout === 'string' ? err.stdout : ''
    const a = out.indexOf('{')
    const b = out.lastIndexOf('}')
    if (a >= 0 && b > a) {
      try {
        return JSON.parse(out.slice(a, b + 1)) as Record<string, unknown>
      } catch {
        /* 非 JSON 输出：走下面的通用日志 */
      }
    }
    chatLog.warn(
      'UIA 调用失败 ' +
        (args[0] ?? '') +
        ': ' +
        (e instanceof Error ? e.message : String(e)) +
        (err.stderr ? ' | stderr=' + String(err.stderr).trim().slice(0, 300) : '')
    )
    return null
  }
}

async function gate(): Promise<{ ok: true; gateRva: number } | { ok: false; error: string }> {
  if (!cachedUiaCapability()) await ensureUiaCapability()
  const cap = cachedUiaCapability()
  if (!cap) return { ok: false, error: '还没有 UIA 探测结果，请先到设置 → 微信里重新检测' }
  if (!cap.supported) return { ok: false, error: '当前微信客户端没有暴露控件树（UIA 不可用）' }
  if (!(cap.gateRva > 0)) return { ok: false, error: 'UIA 闸门地址缺失，请重新检测' }
  return { ok: true, gateRva: cap.gateRva }
}

export interface ChatRowsResult {
  ok: boolean
  error?: string
  chatTitle?: string
  rows?: UiaChatRow[]
  listRect?: number[]
}

export async function listChatRows(scrollToBottom = false): Promise<ChatRowsResult> {
  const g = await gate()
  if (!g.ok) return { ok: false, error: g.error }
  const args = ['-Action', 'rows', '-GateRva', String(g.gateRva)]
  if (scrollToBottom) args.push('-ScrollToBottom', '1')
  const r = await runChatUia(args)
  if (!r || r.ok !== true) return { ok: false, error: String(r?.error ?? '读取微信控件树失败') }
  const rows = Array.isArray(r.rows) ? (r.rows as UiaChatRow[]) : []
  const listRect = Array.isArray(r.listRect) ? (r.listRect as number[]) : []
  return {
    ok: true,
    chatTitle: typeof r.chatTitle === 'string' ? r.chatTitle : '',
    rows,
    listRect
  }
}

function normalizeName(s: string | undefined | null): string {
  return (s || '')
    .replace(/[\u200b-\u200d\ufeff]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms))
}

/** 盲滚前后用首尾两行判断「列表到底动没动」，没动就反向再试 */
function screenKey(rows: UiaChatRow[]): string {
  if (rows.length === 0) return ''
  const first = rows[0]
  const last = rows[rows.length - 1]
  return [
    first.name,
    first.cls,
    first.rect.join(','),
    last.name,
    last.cls,
    last.rect.join(',')
  ].join('|')
}

function msgId(m: ChatMessage): string {
  return m.serverId || m.sortSeq + ':' + m.localId
}

function buildDbSeq(messages: ChatMessage[], targetId: string): AlignMsg[] {
  const sorted = [...messages].sort((a, b) => (Number(a.sortSeq) || 0) - (Number(b.sortSeq) || 0))
  const seq: AlignMsg[] = []
  for (const m of sorted) {
    if (m.localType === 10000 || m.localType === 10002) continue
    if (m.localType === 3 && m.imageMd5) {
      seq.push({
        id: msgId(m),
        kind: 'image',
        text: '',
        imageMd5: m.imageMd5.toLowerCase(),
        isSend: m.isSend
      })
      continue
    }
    // 只有 localType 1 在 UIA 里是 ChatTextItemView；语音/文件/链接/引用行不参与对齐。
    // 把它们的正文也塞进 DB 序列会让滑动窗口错位（移植参考实现时最容易踩的坑）。
    if (m.localType !== 1) continue
    const text = (m.parsedContent || '').trim()
    if (!text) continue
    seq.push({ id: msgId(m), kind: 'text', text, isSend: m.isSend })
  }
  // 目标行若不在序列里（比如被系统消息过滤），用目标本身补一条，保证对齐能定位
  if (!seq.some((s) => s.id === targetId)) {
    const t = messages.find((m) => msgId(m) === targetId)
    if (t && t.localType === 3 && t.imageMd5) {
      seq.push({ id: targetId, kind: 'image', text: '', imageMd5: t.imageMd5.toLowerCase() })
      seq.sort((a, b) => {
        const ma = messages.find((m) => msgId(m) === a.id)
        const mb = messages.find((m) => msgId(m) === b.id)
        return (Number(ma?.sortSeq) || 0) - (Number(mb?.sortSeq) || 0)
      })
    }
  }
  return seq
}

function newerImageCount(messages: ChatMessage[], targetSeq: number): number {
  const t = Number(targetSeq) || 0
  return messages.filter((m) => m.localType === 3 && !!m.imageMd5 && (Number(m.sortSeq) || 0) > t)
    .length
}

async function clickImageRow(
  row: UiaChatRow,
  side: 'left' | 'right'
): Promise<{ ok: boolean; error?: string; opened?: boolean }> {
  const pt = clickPointForRow(row.rect, side)
  const r = await runChatUia([
    '-Action',
    'open-image',
    '-X',
    String(pt.x),
    '-Y',
    String(pt.y),
    '-Esc',
    '1',
    '-WaitMs',
    '2500'
  ])
  if (!r || r.ok !== true) return { ok: false, error: String(r?.error ?? '点击图片失败') }
  return { ok: true, opened: r.opened === true }
}

/** 先点发送方那一侧，没打开再点另一侧（行矩形是整行宽，气泡只占一侧） */
async function clickRowBothSides(
  row: UiaChatRow,
  isSend: boolean
): Promise<{ ok: boolean; error?: string; opened?: boolean }> {
  const primary: 'left' | 'right' = isSend ? 'right' : 'left'
  const secondary: 'left' | 'right' = isSend ? 'left' : 'right'
  for (let i = 0; i < SIDE_TRIES; i++) {
    const side = i === 0 ? primary : secondary
    const r = await clickImageRow(row, side)
    if (!r.ok) return r
    if (r.opened) return r
    await sleep(300)
  }
  return { ok: true, opened: false }
}

async function scrollChat(
  sign: -1 | 1,
  notches: number,
  point: { x: number; y: number }
): Promise<{ ok: boolean; error?: string }> {
  const r = await runChatUia([
    '-Action',
    'scroll',
    '-X',
    String(point.x),
    '-Y',
    String(point.y),
    '-Direction',
    sign < 0 ? 'down' : 'up',
    '-Notches',
    String(notches)
  ])
  if (!r || r.ok !== true) return { ok: false, error: String(r?.error ?? '滚动失败') }
  return { ok: true }
}

async function closePreview(): Promise<void> {
  await runChatUia(['-Action', 'close-preview'])
}

function scrollPoint(
  listRect: number[] | undefined,
  rows: UiaChatRow[] | undefined
): { x: number; y: number } | null {
  if (Array.isArray(listRect) && listRect.length >= 4 && listRect[2] > 0 && listRect[3] > 0) {
    return {
      x: Math.round(listRect[0] + listRect[2] / 2),
      y: Math.round(listRect[1] + listRect[3] / 2)
    }
  }
  const rs = (rows || []).filter((r) => r.rect && r.rect[2] > 0)
  if (rs.length === 0) return null
  const top = Math.min(...rs.map((r) => r.rect[1]))
  const bottom = Math.max(...rs.map((r) => r.rect[1] + r.rect[3]))
  const left = Math.min(...rs.map((r) => r.rect[0]))
  const right = Math.max(...rs.map((r) => r.rect[0] + r.rect[2]))
  return { x: Math.round((left + right) / 2), y: Math.round((top + bottom) / 2) }
}

function harvest(wxid: string, md5: string): boolean {
  return !!imageTierFiles(wxid, md5).orig
}

export interface OpenImageResult {
  ok: boolean
  error?: string
  attempts?: number
  tier?: 'orig'
  note?: string
}

export async function openImageInWeChat(opts: {
  wxid: string
  sessionId: string
  imageMd5: string
}): Promise<OpenImageResult> {
  const wxid = (opts?.wxid || '').trim()
  const sessionId = (opts?.sessionId || '').trim()
  const md5 = (opts?.imageMd5 || '').trim().toLowerCase()
  if (!wxid || !sessionId || !/^[0-9a-f]{32}$/.test(md5)) {
    return { ok: false, error: '参数不完整（wxid / sessionId / imageMd5）' }
  }
  // 微信升级后缓存里的 gate RVA 会失效；每次补图前按 DLL 身份重测一次（命中缓存时只花几百毫秒）
  await ensureUiaCapability()
  const g = await gate()
  if (!g.ok) return { ok: false, error: g.error }

  const msgs = wxService.getMessages(wxid, sessionId, 400, undefined, true)
  if (!msgs.ok || !msgs.messages) return { ok: false, error: msgs.error || '读取会话消息失败' }
  const target = msgs.messages.find((m) => (m.imageMd5 || '').toLowerCase() === md5)
  if (!target) return { ok: false, error: '当前会话最近 400 条里没有这张图' }

  // 预览页的档位是打开时缓存的，可能已经补过 → 直接成功，让渲染端清缓存重解
  if (harvest(wxid, md5)) {
    return { ok: true, attempts: 0, tier: 'orig', note: '默认图已经在本机（上次已补过）' }
  }

  const sessionsRes = wxService.getSessions(wxid)
  if (!sessionsRes.ok || !sessionsRes.sessions) {
    return { ok: false, error: sessionsRes.error || '读取会话列表失败' }
  }
  const session = sessionsRes.sessions.find((s) => s.username === sessionId)
  if (!session) return { ok: false, error: '会话列表里找不到该会话' }

  // 微信必须停在目标会话上：不是就切过去（复用发送链路的搜索/点击）
  let listed = await listChatRows()
  if (!listed.ok) return { ok: false, error: listed.error }
  if (normalizeName(listed.chatTitle) !== normalizeName(session.displayName)) {
    // 同名/前缀撞车的会话不能用搜索打开：会进错群（发送链路有同样的闸门，这里必须复用）
    const decision = pickUniqueTarget(
      sessionsRes.sessions.map((s) => ({ username: s.username, displayName: s.displayName })),
      sessionId,
      session.displayName
    )
    if (!decision.ok) return { ok: false, error: decision.error || '会话名不唯一，无法安全切换' }
    chatLog.info('切换微信会话：' + (listed.chatTitle || '(未知)') + ' → ' + decision.name)
    const opened = await openChatToSession(decision.name, {
      names: sessionsRes.sessions.map((s) => s.displayName),
      isGroup: session.isGroup
    })
    if (!opened.ok) return { ok: false, error: opened.error || '在微信里打开会话失败' }
    await sleep(400)
    listed = await listChatRows()
    if (!listed.ok) return { ok: false, error: listed.error }
    if (normalizeName(listed.chatTitle) !== normalizeName(session.displayName)) {
      return {
        ok: false,
        error: '微信没有切到目标会话（当前是「' + (listed.chatTitle || '未知') + '」）'
      }
    }
  }

  await closePreview()

  const targetId = msgId(target)
  const dbSeq = buildDbSeq(msgs.messages, targetId)
  const targetSeq = Number(target.sortSeq) || 0
  const deadline = Date.now() + TOTAL_BUDGET_MS
  let rowsPerNotch = 1
  let lastOffset: number | null = null
  let lastNotches = 0
  let note = ''
  let targetRow: UiaChatRow | null = null
  const nNewer = newerImageCount(msgs.messages, targetSeq)
  let blindScrolls = 0
  let preciseScrolls = 0
  let lastBlindKey = ''
  let lastBlindDir: 1 | -1 | null = null

  for (let attempt = 0; attempt <= MAX_SCROLLS + MAX_BLIND_SCROLLS + 2; attempt++) {
    if (Date.now() > deadline) {
      note = 'timeout'
      break
    }
    if (attempt > 0) {
      listed = await listChatRows()
      if (!listed.ok) return { ok: false, error: listed.error }
    }
    const ui = toAlignRows(listed.rows)
    const w = alignWindow(ui, dbSeq)
    if (!w) {
      // 参考实现走到这里就返回 align（当前屏没有足够文字锚点，不再尝试）。
      // 这里补一步：先盲滚一屏，换一屏文字再试对齐；方向按「目标下面还有多少张
      // 更新的图」估；滚完首尾行没变说明到顶/到底或方向错了，下次反向。
      if (blindScrolls >= MAX_BLIND_SCROLLS) {
        note = 'align'
        break
      }
      const pt = scrollPoint(listed.listRect, listed.rows)
      if (!pt) {
        note = 'no-scroll-point'
        break
      }
      const key = screenKey(listed.rows || [])
      let dir: 1 | -1 = nNewer >= 3 ? 1 : -1
      if (lastBlindKey && key === lastBlindKey && lastBlindDir === dir) {
        dir = dir === 1 ? -1 : 1
      }
      const scrolled = await scrollChat(dir, BLIND_NOTCHES, pt)
      if (!scrolled.ok) {
        note = 'scroll-blocked:' + (scrolled.error || '')
        break
      }
      blindScrolls += 1
      lastBlindKey = key
      lastBlindDir = dir
      chatLog.info(
        '当前屏无法对齐，盲滚' +
          (dir === 1 ? '上' : '下') +
          '一屏找文字锚点（' +
          blindScrolls +
          '/' +
          MAX_BLIND_SCROLLS +
          '）'
      )
      await sleep(900)
      listed = await listChatRows()
      if (!listed.ok) return { ok: false, error: listed.error }
      continue
    }
    const idx = alignTargetRow(ui, dbSeq, targetId)
    if (idx !== null) {
      targetRow = ui[idx].row
      note = 'aligned'
      break
    }
    const ti = dbSeq.findIndex((m) => m.id === targetId)
    if (ti < 0) {
      note = 'target-not-in-db'
      break
    }
    if (lastOffset !== null) {
      if (w.offset === lastOffset) {
        note = 'scroll-stuck'
        break
      }
      rowsPerNotch = Math.max(0.2, Math.abs(w.offset - lastOffset) / Math.max(1, lastNotches))
      lastOffset = null
    }
    if (preciseScrolls >= MAX_SCROLLS) {
      note = 'scroll-limit'
      break
    }
    const o = w.offset
    const n = ui.length
    const deltaRows = ti >= o + n ? ti - (o + n - 1) : ti - o
    const plan = planScroll(deltaRows, rowsPerNotch)
    if (!plan) {
      note = 'align'
      break
    }
    const pt = scrollPoint(listed.listRect, listed.rows)
    if (!pt) {
      note = 'no-scroll-point'
      break
    }
    const scrolled = await scrollChat(plan.sign, plan.notches, pt)
    if (!scrolled.ok) {
      note = 'scroll-blocked:' + (scrolled.error || '')
      break
    }
    lastOffset = w.offset
    lastNotches = plan.notches
    preciseScrolls += 1
    chatLog.info('目标不在可视区：滚 ' + plan.notches + ' 格（方向 ' + plan.sign + '）')
    await sleep(800)
  }

  const imgs = imageRows(listed.rows)
  const candidates: UiaChatRow[] = []
  if (targetRow) {
    candidates.push(targetRow)
  } else if (imgs.length > 0) {
    const order = orderCandidates(imgs, nNewer)
    candidates.push(...order)
    note = note || 'count'
  }

  if (candidates.length === 0) {
    const why =
      note === 'align'
        ? '当前屏无法与聊天记录对齐（缺少可辨认的文字），也没有可点的图片气泡'
        : note.indexOf('scroll-blocked') === 0
          ? '滚动失败：微信没有到前台，或滚轮落点不在微信上'
          : note === 'scroll-stuck'
            ? '滚了但消息列表没有动（可能已到顶/底）'
            : note === 'scroll-limit' || note === 'timeout'
              ? '滚动查找超过上限，仍未定位到目标图'
              : '没有定位到目标图（' + (note || 'unknown') + '）'
    const blindHint = blindScrolls > 0 ? '（已自动上下查找 ' + blindScrolls + ' 屏）' : ''
    return {
      ok: false,
      error:
        why + blindHint + '；请先在微信里把这张图滚到可见位置（上下最好各有一条文字消息），再试一次'
    }
  }

  const sideIsSend = !!target.isSend
  let attempts = 0
  for (const row of candidates.slice(0, MAX_CANDIDATES)) {
    if (Date.now() > deadline) break
    if (harvest(wxid, md5)) {
      return { ok: true, attempts, tier: 'orig', note: '默认图已在本机' }
    }
    attempts += 1
    const clicked = await clickRowBothSides(row, sideIsSend)
    if (!clicked.ok) {
      return { ok: false, error: clicked.error || '点击图片失败', attempts }
    }
    if (!clicked.opened) continue
    // 微信写盘时机不定（实测有 13s 才落盘的）；点开后最多等 20 秒
    for (let i = 0; i < 50; i++) {
      if (Date.now() > deadline) break
      if (harvest(wxid, md5)) {
        chatLog.info('补图成功：' + md5.slice(0, 8) + '… 第 ' + attempts + ' 张命中')
        return { ok: true, attempts, tier: 'orig', note: '默认图已下载到本机' }
      }
      await sleep(400)
    }
  }

  return {
    ok: false,
    attempts,
    error:
      attempts === 0
        ? '没有可点的图片气泡；请先在微信里把这张图滚到可见位置再试'
        : '已点开 ' +
          attempts +
          ' 张可见图片，但目标图没有落地（可能不在这张屏）' +
          (blindScrolls > 0 ? '；已自动上下查找 ' + blindScrolls + ' 屏' : '') +
          '；请把目标图滚到屏幕中间再试'
  }
}

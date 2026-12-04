import { createAiProvider, readProviderConfig } from './provider'
import { ocrImageMd5 } from '../media/imageOcr'
import * as wxService from '../wechat/wxService'
import { createLogger } from '../logging'
import type { ChatMessage } from '../../../shared/types'

const imageLog = createLogger('ai-image')

/**
 * 聊天图片理解（右键「AI 识别图片内容」）。
 *
 * 为什么先 OCR 再让文本模型理解：
 *   本地通道是 OpenAI 兼容的文本模型（当前配置 deepseek-v4-flash），不保证支持
 *   image_url 多模态输入；而私域群里绝大多数图片是单据/通知/聊天截图，文字就是
 *   最关键的信息。先用 Windows 自带 OCR 把字取出来，再把 OCR 文本 + 前后聊天
 *   记录交给文本模型，既能工作又不依赖换模型。
 *
 * 输出固定三段：图片内容 / 想表达的意思 / 建议跟进，UI 直接展示。
 */

export interface UnderstandImageResult {
  ok: boolean
  text?: string
  error?: string
  model?: string
  /** OCR 实际识别到的字符数（0 表示这张图没有可读文字） */
  ocrChars?: number
  tier?: string
}

function msgKey(m: ChatMessage): string {
  return m.serverId || m.sortSeq + ':' + m.localId
}

function fmtTime(ms: number | undefined): string {
  const t = Number(ms) || 0
  if (!t) return ''
  const d = new Date(t)
  const pad = (n: number): string => String(n).padStart(2, '0')
  return (
    pad(d.getMonth() + 1) +
    '-' +
    pad(d.getDate()) +
    ' ' +
    pad(d.getHours()) +
    ':' +
    pad(d.getMinutes())
  )
}

function senderOf(m: ChatMessage): string {
  if (m.isSend) return '我'
  return (m.senderNickname || m.senderUsername || '对方').trim()
}

/** 取目标图前后各一段聊天，给模型提供语境 */
function buildContext(messages: ChatMessage[], target: ChatMessage): string {
  const sorted = [...messages].sort((a, b) => (Number(a.sortSeq) || 0) - (Number(b.sortSeq) || 0))
  const targetKey = msgKey(target)
  let idx = sorted.findIndex((m) => msgKey(m) === targetKey)
  if (idx < 0) idx = sorted.length - 1
  const from = Math.max(0, idx - 18)
  const to = Math.min(sorted.length, idx + 6)
  const lines: string[] = []
  for (let i = from; i < to; i++) {
    const m = sorted[i]
    const text = (m.parsedContent || '').replace(/\s+/g, ' ').trim().slice(0, 120)
    const time = fmtTime(m.createTime)
    const marker = i === idx ? '  ← 目标图片' : ''
    const body = text || '[消息]'
    lines.push('[' + (time || '--') + '] ' + senderOf(m) + '：' + body + marker)
  }
  return lines.join('\n')
}

function friendlyAiError(e: unknown): string {
  const msg = e instanceof Error ? e.message : String(e)
  if (/401|403|unauthorized|invalid.*(key|token)/i.test(msg)) {
    return 'AI 密钥无效或没有权限，请到 设置 → 智能体 做一次连接测试'
  }
  if (/429|rate.?limit/i.test(msg)) return 'AI 请求被限流，稍后再试'
  if (/timeout|ETIMEDOUT|abort/i.test(msg)) return 'AI 请求超时，稍后再试'
  if (/max.*token|context.*length|too long/i.test(msg)) {
    return '图片文字太多，超出模型上下文；换一张图或裁掉无关部分再试'
  }
  return 'AI 调用失败：' + msg.slice(0, 160)
}

const SYSTEM_PROMPT = [
  '你是餐饮供应链私域运营团队的看图助手。用户会给你一张聊天图片里的 OCR 文字，以及这张图前后的聊天记录。',
  '请完成三件事：',
  '1) 客观提取图片里能确认的信息（单据号、商品、数量、金额、日期、地址、电话、通知要点等），只写图中确实出现的，不要编造或补全看不清的内容；',
  '2) 结合聊天上下文，说明这张图想传达什么、对方期待我方做什么；',
  '3) 如果 OCR 明显残缺、关键信息缺失，指出需要人工核实什么。',
  '输出纯文本三段，用「图片内容：」「想表达的意思：」「建议跟进：」开头，不要用 Markdown 表格。'
].join('\n')

export async function understandImage(opts: {
  wxid: string
  sessionId: string
  imageMd5: string
}): Promise<UnderstandImageResult> {
  const wxid = (opts?.wxid || '').trim()
  const sessionId = (opts?.sessionId || '').trim()
  const md5 = (opts?.imageMd5 || '').trim().toLowerCase()
  if (!wxid || !sessionId || !/^[0-9a-f]{32}$/.test(md5)) {
    return { ok: false, error: '参数不完整（wxid / sessionId / imageMd5）' }
  }

  const started = Date.now()
  const ocr = await ocrImageMd5(wxid, md5)
  if (!ocr.ok) {
    return { ok: false, error: ocr.error || 'OCR 失败', tier: ocr.tier }
  }
  const ocrText = ocr.text || ''
  if (ocrText.length < 4) {
    return {
      ok: false,
      ocrChars: ocrText.length,
      tier: ocr.tier,
      error:
        '图片里几乎没有识别到文字（可能是纯照片/表情）。当前通道是文本模型，暂时只能理解单据、通知、聊天截图这类带文字的图片。'
    }
  }

  const provider = createAiProvider('image-understand')
  if (!provider) {
    return { ok: false, error: 'AI 未启用或未配置，请先到 设置 → 智能体 配置模型' }
  }

  const sessions = wxService.getSessions(wxid)
  const session = sessions.ok
    ? (sessions.sessions || []).find((s) => s.username === sessionId)
    : undefined
  const sessionName = session?.displayName || sessionId

  const messagesRes = wxService.getMessages(wxid, sessionId, 400, undefined, true)
  if (!messagesRes.ok || !messagesRes.messages) {
    return { ok: false, error: messagesRes.error || '读取聊天记录失败' }
  }
  const target = messagesRes.messages.find((m) => (m.imageMd5 || '').toLowerCase() === md5)
  const context = target
    ? buildContext(messagesRes.messages, target)
    : '（没找到这张图所在的消息位置）'

  const userPrompt = [
    '会话：' + sessionName,
    '时间：' + fmtTime(Date.now()),
    '',
    '聊天上下文（按时间排序，标「目标图片」的就是要理解的这张图）：',
    context,
    '',
    '图片 OCR 文本（识别可能有误差，不要照抄错字）：',
    ocrText,
    '',
    '请按要求输出三段。'
  ].join('\n')

  try {
    const text = await provider.complete(SYSTEM_PROMPT, userPrompt, { maxTokens: 900 })
    const trimmed = (text || '').trim()
    if (!trimmed) return { ok: false, error: 'AI 返回为空，请稍后重试' }
    imageLog.info('图片理解完成 ' + md5.slice(0, 8) + '… 耗时=' + (Date.now() - started) + 'ms')
    return {
      ok: true,
      text: trimmed,
      model: readProviderConfig().model,
      ocrChars: ocrText.length,
      tier: ocr.tier
    }
  } catch (e) {
    imageLog.warn('图片理解失败：' + (e instanceof Error ? e.message : String(e)))
    return { ok: false, error: friendlyAiError(e), ocrChars: ocrText.length, tier: ocr.tier }
  }
}

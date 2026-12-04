/**
 * UIA 图片消息定位的**纯逻辑**（零依赖，可离线自检）。
 *
 * 微信 4.x 的消息列表在翻转无障碍闸门后是一条条真实控件：
 *   mmui::ChatItemView            时间分隔行（Name 形如 "13:10" / "9月13日 14:10"）
 *   mmui::ChatTextItemView        文本（Name 是截断后的正文）
 *   mmui::ChatSystemInfoItemView  系统提示
 *   mmui::ChatImageItemView       图片气泡（新版，Name 固定为「图片」）
 *   mmui::ChatBubbleReferItemView 图片气泡（旧版；引用卡片也用这个类名，只有 Name=='图片' 才是图）
 *
 * 行矩形是**整行宽**，图片气泡只占其中一侧：所以点击点必须按发送方向取在行内一侧，
 * 再留出气泡内边距——点到行的最左/最右边缘会落在空白或列表滚动条上。
 */

export interface UiaChatRow {
  cls: string
  ctrl: string
  name: string
  /** [x, y, width, height]，屏幕坐标 */
  rect: [number, number, number, number]
}

/** 图片气泡的两种类名（跨微信版本；只认 Name=='图片' 的行） */
export function isImageRow(row: UiaChatRow | null | undefined): boolean {
  if (!row) return false
  if (row.name !== '图片') return false
  return row.cls === 'mmui::ChatImageItemView' || row.cls === 'mmui::ChatBubbleReferItemView'
}

/** 图片消息行，自上而下（＝自旧到新） */
export function imageRows(rows: UiaChatRow[] | null | undefined): UiaChatRow[] {
  return (rows || []).filter(isImageRow)
}

export type ClickSide = 'left' | 'right'

/**
 * 行内点击点：左/右一侧、行高一半，距边缘最多 120px（也最多行宽的 18%）。
 * 发送方一侧 = 气泡所在侧；气泡本身还有约 12px 内边距，所以不能贴边。
 */
export function clickPointForRow(
  rect: [number, number, number, number],
  side: ClickSide
): { x: number; y: number } {
  const [x, y, w, h] = rect
  const inset = Math.min(120, Math.max(24, Math.floor(w * 0.18)))
  return {
    x: side === 'left' ? x + inset : x + w - inset,
    y: y + Math.min(120, Math.max(16, Math.floor(h / 2)))
  }
}
/** 与 UIA 行对齐所需的最小消息字段（ChatMessage 的子集） */
export interface AlignMsg {
  localType: number
  parsedContent: string
  imageMd5?: string
}

function normText(s: string | undefined | null): string {
  return (s || '')
    .replace(/[\u200b-\u200d\ufeff]/g, '')
    .replace(/\s+/g, '')
    .toLowerCase()
}

function isTextRow(row: UiaChatRow): boolean {
  return row.cls === 'mmui::ChatTextItemView'
}

function isTextMsg(m: AlignMsg): boolean {
  if (m.localType === 3) return false
  if (m.localType === 10000 || m.localType === 10002) return false
  return normText(m.parsedContent).length > 0
}

function matchAnchor(rowName: string, msgText: string): boolean {
  const a = normText(rowName)
  const b = normText(msgText)
  if (!a || !b) return false
  const n = Math.min(8, a.length, b.length)
  if (n < 3) return false
  const a8 = a.slice(0, n)
  const b8 = b.slice(0, n)
  return (
    a8 === b8 ||
    a.includes(b.slice(0, Math.min(8, b.length))) ||
    b.includes(a.slice(0, Math.min(8, a.length)))
  )
}

/**
 * 在可视行里找「目标图片」那一行：**用上下最近的一条文字消息做锚点**，
 * 而不是按「从底部数第几张图」猜。
 *
 * 为什么不能数：微信打开会话时不一定滚到最底部，可视区里的图片集合可能只是中间一段；
 * 早先按「新图数量」反推，点错过上一张图（用户实测）。文字锚点要求这张图的上下
 * 至少有一条可辨认的文字消息，认不出就拒绝点击——宁可让用户滚一下，也不能点错。
 */
export function locateImageRow(
  rows: UiaChatRow[] | null | undefined,
  messages: AlignMsg[] | null | undefined,
  targetMd5: string
): { ok: true; row: UiaChatRow } | { ok: false; error: string } {
  const visible = rows || []
  const list = messages || []
  const md5 = (targetMd5 || '').toLowerCase()
  const ti = list.findIndex((m) => (m.imageMd5 || '').toLowerCase() === md5)
  if (ti < 0) return { ok: false, error: '会话消息里没有这张图' }

  const belowMsg = list.slice(ti + 1).find(isTextMsg)
  const aboveMsg = [...list.slice(0, ti)].reverse().find(isTextMsg)

  const candidates: UiaChatRow[] = []
  for (let i = 0; i < visible.length; i++) {
    if (!isImageRow(visible[i])) continue
    const belowRow = visible.slice(i + 1).find(isTextRow)
    const aboveRow = [...visible.slice(0, i)].reverse().find(isTextRow)
    const belowOk = !!belowRow && !!belowMsg && matchAnchor(belowRow.name, belowMsg.parsedContent)
    const aboveOk = !!aboveRow && !!aboveMsg && matchAnchor(aboveRow.name, aboveMsg.parsedContent)
    // 两侧都有可对文字时必须都对上：相邻两张图共用同一段上下文时，单侧命中的误判率很高
    // （实测把「上一张图」认成了目标）。只有一条边时（图片靠近屏幕边缘）才接受单侧。
    const strict = !!belowRow && !!aboveRow
    if (strict ? belowOk && aboveOk : belowOk || aboveOk) candidates.push(visible[i])
  }
  if (candidates.length === 1) return { ok: true, row: candidates[0] }
  if (candidates.length === 0) {
    return {
      ok: false,
      error:
        '无法确认这张图在屏幕上的位置：请先在微信里把目标图滚到可见位置（上下最好各有一条文字消息），再点一次'
    }
  }
  return {
    ok: false,
    error: '屏幕上有多个位置都像这张图，无法确定是哪一张：请把目标图滚到屏幕中间再点一次'
  }
}

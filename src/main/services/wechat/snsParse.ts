import type { SnsComment, SnsMedia, SnsMoment, SnsShare } from '../../../shared/sns'

/**
 * SnsTimeLine.content XML 的纯函数解析。
 *
 * 不依赖 Electron/DB，方便用真实库样本或自检直接跑。
 * 字段口径来自微信 4.x 的实际 XML：
 *   <SnsDataItem><TimelineObject>…</TimelineObject><LocalExtraInfo>…</LocalExtraInfo></SnsDataItem>
 * 点赞/评论在 LocalExtraInfo 的 like_user_list / comment_user_list 下。
 * 没有做 XML 库依赖：这些节点层级固定，正则足够；解析失败时降级为空，不阻断整条时间线。
 */

function decodeXml(raw: string): string {
  if (!raw) return ''
  return raw
    .replace(/^<!\[CDATA\[([\s\S]*?)\]\]>$/i, '$1')
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(parseInt(d, 10)))
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&')
}

function cleanText(raw: string): string {
  if (!raw) return ''
  return decodeXml(raw)
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .trim()
}

function firstTag(xml: string, name: string): string {
  if (!xml) return ''
  const re = new RegExp('<' + name + '\\b[^>]*>([\\s\\S]*?)<\\/' + name + '>', 'i')
  return re.exec(xml)?.[1] ?? ''
}

function allTags(xml: string, name: string): string[] {
  if (!xml) return []
  const out: string[] = []
  const re = new RegExp('<' + name + '\\b[^>]*>([\\s\\S]*?)<\\/' + name + '>', 'gi')
  let m: RegExpExecArray | null
  while ((m = re.exec(xml)) !== null) out.push(m[1])
  return out
}

function openingTag(xml: string, name: string): string {
  if (!xml) return ''
  return new RegExp('<' + name + '\\b([^>]*)>', 'i').exec(xml)?.[1] ?? ''
}

function attr(attrs: string, name: string): string | undefined {
  if (!attrs) return undefined
  const m = new RegExp(name + '="([^"]*)"', 'i').exec(attrs)
  return m?.[1]
}

function numAttr(attrs: string, name: string): number | undefined {
  const v = attr(attrs, name)
  if (v === undefined || v === '') return undefined
  const n = Number(v)
  return Number.isFinite(n) ? n : undefined
}

function isVideoUrl(url: string): boolean {
  return /snsvideodownload|\/video\/|\.mp4(?:\?|$)/i.test(url)
}

function parseMediaList(scope: string): SnsMedia[] {
  const list = firstTag(scope, 'mediaList')
  if (!list) return []
  const out: SnsMedia[] = []
  for (const media of allTags(list, 'media')) {
    const urlTag = openingTag(media, 'url')
    const thumbTag = openingTag(media, 'thumb')
    const url = cleanText(firstTag(media, 'url'))
    const thumb = cleanText(firstTag(media, 'thumb'))
    if (!url && !thumb) continue
    const sizeTag = openingTag(media, 'size')
    const encTag = openingTag(media, 'enc')
    const liveScope = firstTag(media, 'LivePhoto') || firstTag(media, 'livePhoto')
    const liveMedia = liveScope ? firstTag(liveScope, 'liveMedia') : ''
    const liveUrl = liveMedia ? cleanText(firstTag(liveMedia, 'url')) : ''
    const liveThumb = liveMedia ? cleanText(firstTag(liveMedia, 'thumb')) : ''
    const liveUrlTag = liveMedia ? openingTag(liveMedia, 'url') : ''
    const liveThumbTag = liveMedia ? openingTag(liveMedia, 'thumb') : ''
    const video = isVideoUrl(url) || isVideoUrl(thumb)
    out.push({
      url,
      thumb: thumb || url,
      kind: video ? 'video' : 'image',
      token: attr(urlTag, 'token') || attr(thumbTag, 'token'),
      key: attr(urlTag, 'key') || attr(thumbTag, 'key') || attr(encTag, 'key'),
      thumbKey: attr(thumbTag, 'key'),
      md5: attr(urlTag, 'md5'),
      width: numAttr(sizeTag, 'width'),
      height: numAttr(sizeTag, 'height'),
      ...(liveUrl
        ? {
            livePhoto: {
              url: liveUrl,
              thumb: liveThumb || liveUrl,
              token: attr(liveUrlTag, 'token') || attr(liveThumbTag, 'token'),
              key: attr(liveUrlTag, 'key') || attr(liveThumbTag, 'key')
            }
          }
        : {})
    })
  }
  return out
}

function parseShare(scope: string): SnsShare | undefined {
  const obj = firstTag(scope, 'ContentObject')
  if (!obj) return undefined
  const title = cleanText(firstTag(obj, 'title'))
  const contentUrl = cleanText(firstTag(obj, 'contentUrl'))
  if (!title && !contentUrl) return undefined
  const appInfo = firstTag(obj, 'appInfo')
  const appName =
    cleanText(firstTag(appInfo, 'appName')) || cleanText(firstTag(obj, 'sourceNickName'))
  const finder = firstTag(obj, 'finderFeed')
  const finderTitle = finder ? cleanText(firstTag(finder, 'nickname')) : ''
  return {
    title: title || finderTitle || '分享',
    description: cleanText(firstTag(obj, 'description')) || undefined,
    url: contentUrl || undefined,
    appName: appName || (finder ? '视频号' : undefined),
    type: Number(firstTag(obj, 'type')) || undefined
  }
}

function parseLikes(local: string): string[] {
  const block = firstTag(local, 'like_user_list') || firstTag(local, 'LikeUserList')
  if (!block) return []
  const seen = new Set<string>()
  const out: string[] = []
  for (const item of allTags(block, 'user_comment')) {
    const name = cleanText(firstTag(item, 'nickname'))
    if (name && !seen.has(name)) {
      seen.add(name)
      out.push(name)
    }
  }
  return out
}

function parseComments(local: string): SnsComment[] {
  const block = firstTag(local, 'comment_user_list') || firstTag(local, 'CommentUserList')
  if (!block) return []
  const items: SnsComment[] = []
  for (const item of allTags(block, 'user_comment')) {
    if (firstTag(item, 'b_deleted').trim() === '1') continue
    const content = cleanText(firstTag(item, 'content'))
    const nickname = cleanText(firstTag(item, 'nickname')) || '匿名'
    if (!content) continue
    items.push({
      id: cleanText(firstTag(item, 'comment_id')) || undefined,
      nickname,
      content
    })
  }
  const byId = new Map(items.map((c) => [c.id, c.nickname]))
  // 二次扫描填 refNickname（保持纯函数，不引入状态）
  let i = 0
  for (const raw of allTags(block, 'user_comment')) {
    if (firstTag(raw, 'b_deleted').trim() === '1') continue
    const content = cleanText(firstTag(raw, 'content'))
    if (!content) continue
    const refId = cleanText(firstTag(raw, 'ref_comment_id'))
    if (refId && byId.has(refId)) items[i].refNickname = byId.get(refId)
    i += 1
  }
  return items.slice(0, 200)
}

export function parseSnsXml(xml: string, fallbackTid?: string): SnsMoment | null {
  if (!xml || !xml.trim()) return null
  const timeline = firstTag(xml, 'TimelineObject') || xml
  const local = firstTag(xml, 'LocalExtraInfo') || ''
  const username = cleanText(firstTag(timeline, 'username'))
  if (!username) return null
  const id =
    cleanText(firstTag(timeline, 'id')) ||
    cleanText(firstTag(local, 'tid')) ||
    String(fallbackTid || '')
  if (!id) return null
  let createTime = Number(firstTag(timeline, 'createTime')) || 0
  if (createTime > 1e12) createTime = Math.floor(createTime / 1000)
  const content = cleanText(firstTag(timeline, 'contentDesc'))
  const type = Number(firstTag(timeline, 'type')) || undefined
  return {
    id,
    username,
    nickname: cleanText(firstTag(local, 'nickname')) || username,
    createTime,
    content,
    type,
    media: parseMediaList(timeline),
    likes: parseLikes(local),
    comments: parseComments(local),
    share: parseShare(timeline)
  }
}

/** 从 SnsTimeLine 行（tid/user_name/content）解析；content 不是合法 XML 时返回 null */
export function parseSnsRow(row: {
  tid?: unknown
  user_name?: unknown
  content?: unknown
}): SnsMoment | null {
  const xml = typeof row.content === 'string' ? row.content : ''
  return parseSnsXml(xml, row.tid === undefined ? undefined : String(row.tid))
}

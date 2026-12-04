/**
 * 朋友圈（sns）只读视图类型。
 *
 * 来源：微信 4.x 账号目录下的 sns/sns.db → SnsTimeLine.content（XML）。
 * 只暴露解析后的字段，不回传原始 XML；媒体 URL 仍指向微信 CDN。
 */

export interface SnsMedia {
  /** 原图/视频地址（微信 CDN） */
  url: string
  /** 缩略图地址 */
  thumb: string
  kind: 'image' | 'video'
  token?: string
  key?: string
  /** 缩略图自己的 key（可能和原图不同） */
  thumbKey?: string
  md5?: string
  width?: number
  height?: number
  /** 实况照片（视频部分在 liveUrl） */
  livePhoto?: {
    url: string
    thumb: string
    token?: string
    key?: string
  }
}

export interface SnsShare {
  title: string
  description?: string
  url?: string
  appName?: string
  type?: number
}

export interface SnsComment {
  id?: string
  nickname: string
  content: string
  /** 回复谁（若有） */
  refNickname?: string
}

export interface SnsMoment {
  /** 动态 id（XML <id>，退化时用 tid） */
  id: string
  username: string
  /** 展示名：联系人备注/昵称，取不到时回落 username */
  nickname: string
  /** Unix 秒 */
  createTime: number
  /** 正文纯文本（空 = 纯图片/视频/分享） */
  content: string
  type?: number
  media: SnsMedia[]
  likes: string[]
  comments: SnsComment[]
  share?: SnsShare
}

export interface SnsAnalysisResult {
  ok: boolean
  /** 模型生成的客观总结；不包含原文 URL */
  text?: string
  error?: string
}

export interface SnsMediaResult {
  ok: boolean
  /** ct-media:// 本地缓存地址；不返回微信 CDN URL */
  url?: string
  error?: string
}

export interface SnsTimelineQuery {
  limit?: number
  offset?: number
  /** 发布者 wxid */
  username?: string
  /** 正文/XML 关键词 */
  keyword?: string
}

export interface SnsTimelineResult {
  ok: boolean
  moments?: SnsMoment[]
  total?: number
  hasMore?: boolean
  /** 诊断：sns.db 路径、解密层等（不含正文） */
  source?: {
    dbPath: string
    plaintext: boolean
    count: number
  }
  error?: string
}

export interface SnsStatus {
  ok: boolean
  /** sns.db 是否定位到 */
  found: boolean
  dbPath?: string
  /** 解密后是否可读 */
  readable?: boolean
  count?: number
  minTime?: number
  maxTime?: number
  error?: string
}

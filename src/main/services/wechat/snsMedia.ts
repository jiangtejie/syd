import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { SnsMediaResult } from '../../../shared/sns'
import { getMediaCacheDir } from '../paths'
import { toMediaUrl, WXID_RE } from '../media/mediaProtocol'
import { xorIsaac64 } from './isaac64'

/**
 * 朋友圈图片拉取 + 解密 + 缓存。
 *
 * 朋友圈媒体不在 sns.db 里，XML 只存微信 CDN URL（带 token）与 Isaac64 key。
 * 这里按需下载，校验图片 magic，必要时 XOR 解密，写入 <cache>/media/<wxid>/<hash>_sns.<ext>，
 * 再由 ct-media 协议给渲染端。只允许微信 CDN 域名，避免把接口变成任意 URL 代理。
 */

const MAX_BYTES = 12 * 1024 * 1024

function isAllowedUrl(raw: string): URL | null {
  try {
    const u = new URL(raw)
    if (u.protocol === 'http:') u.protocol = 'https:'
    if (u.protocol !== 'https:') return null
    const host = u.hostname.toLowerCase()
    const allowed = ['qpic.cn', 'qlogo.cn', 'qq.com', 'gtimg.cn', 'weixin.qq.com']
    return allowed.some((suffix) => host === suffix || host.endsWith('.' + suffix)) ? u : null
  } catch {
    return null
  }
}

type ImageExt = 'jpg' | 'png' | 'gif' | 'webp'

function imageExt(buf: Buffer): ImageExt | null {
  if (buf.length < 12) return null
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpg'
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'png'
  const head6 = buf.subarray(0, 6).toString('ascii')
  if (head6 === 'GIF87a' || head6 === 'GIF89a') return 'gif'
  if (
    buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buf.subarray(8, 12).toString('ascii') === 'WEBP'
  )
    return 'webp'
  return null
}

function cachedUrl(wxid: string, hash: string): string | null {
  for (const ext of ['jpg', 'png', 'gif', 'webp'] as const) {
    const name = `${hash}_sns.${ext}`
    if (existsSync(join(getMediaCacheDir(wxid), name))) return toMediaUrl(wxid, name)
  }
  return null
}

export async function getSnsMedia(
  wxid: string,
  url: string,
  key?: string | number
): Promise<SnsMediaResult> {
  if (!WXID_RE.test(wxid || '')) return { ok: false, error: '账号参数不合法' }
  const parsed = isAllowedUrl(String(url || ''))
  if (!parsed) return { ok: false, error: '不支持的图片地址' }

  const hash = createHash('md5').update(parsed.toString()).digest('hex')
  const hit = cachedUrl(wxid, hash)
  if (hit) return { ok: true, url: hit }

  try {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 15_000)
    const res = await fetch(parsed, {
      signal: controller.signal,
      redirect: 'follow',
      headers: {
        'User-Agent': 'MicroMessenger Client',
        Accept: '*/*',
        'Accept-Language': 'zh-CN,zh;q=0.9'
      }
    }).finally(() => clearTimeout(timer))
    if (!res.ok) return { ok: false, error: `图片下载失败（HTTP ${res.status}）` }

    const finalUrl = isAllowedUrl(res.url)
    if (!finalUrl) return { ok: false, error: '图片重定向到非微信域名' }
    const raw = Buffer.from(await res.arrayBuffer())
    if (raw.length === 0) return { ok: false, error: '图片为空' }
    if (raw.length > MAX_BYTES) return { ok: false, error: '图片超过 12MB' }

    let data: Buffer = raw
    let ext = imageExt(data)
    if (!ext) {
      data = xorIsaac64(raw, key)
      ext = imageExt(data)
    }
    if (!ext) return { ok: false, error: '图片解密失败（可能是视频/过期链接）' }

    const dir = getMediaCacheDir(wxid)
    mkdirSync(dir, { recursive: true })
    const name = `${hash}_sns.${ext}`
    writeFileSync(join(dir, name), data)
    return { ok: true, url: toMediaUrl(wxid, name) }
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    return { ok: false, error: msg.includes('abort') ? '图片下载超时' : '图片下载失败' }
  }
}

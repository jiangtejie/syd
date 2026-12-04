import { execFile } from 'child_process'
import { promisify } from 'util'
import { join } from 'path'
import { app } from 'electron'
import { existsSync, readFileSync, writeFileSync } from 'fs'
import { getMediaCacheDir } from '../paths'
import { imageFileForAi } from './mediaService'
import { createLogger } from '../logging'

const execFileP = promisify(execFile)
const ocrLog = createLogger('image-ocr')

/**
 * 本地图片 OCR（Windows.Media.Ocr）。
 *
 * 为什么独立成模块：图片右键「AI 识别图片内容」和群问题提取都要用；OCR 结果按
 * <md5>_<档位>_ocr.txt 缓存在媒体缓存目录，同一张图只跑一次。
 *
 * 只做「图片 → 文字」；怎么理解交给上层（文本模型 + 上下文）。
 */

function scriptPath(): string {
  return app.isPackaged
    ? join(process.resourcesPath, 'ps/image-ocr.ps1')
    : join(app.getAppPath(), 'resources/ps/image-ocr.ps1')
}

export interface ImageOcrResult {
  ok: boolean
  text?: string
  error?: string
}

/** 对一张本地图片文件跑 OCR（不缓存） */
export async function ocrImageFile(path: string): Promise<ImageOcrResult> {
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
        '-Path',
        path
      ],
      { timeout: 60_000, windowsHide: true, maxBuffer: 8 * 1024 * 1024 }
    )
    const last = stdout.trim().split(/\r?\n/).pop() ?? ''
    const a = last.indexOf('{')
    const b = last.lastIndexOf('}')
    if (a < 0 || b <= a) return { ok: false, error: 'OCR 输出无法解析' }
    const parsed = JSON.parse(last.slice(a, b + 1)) as {
      ok?: boolean
      text?: string
      error?: string
    }
    if (!parsed.ok) return { ok: false, error: parsed.error || 'OCR 失败' }
    return { ok: true, text: parsed.text ?? '' }
  } catch (e) {
    const err = e as { stdout?: string; message?: string }
    const out = typeof err.stdout === 'string' ? err.stdout : ''
    const a = out.indexOf('{')
    const b = out.lastIndexOf('}')
    if (a >= 0 && b > a) {
      try {
        const parsed = JSON.parse(out.slice(a, b + 1)) as {
          ok?: boolean
          text?: string
          error?: string
        }
        if (parsed.ok) return { ok: true, text: parsed.text ?? '' }
        return { ok: false, error: parsed.error || 'OCR 失败' }
      } catch {
        /* fall through */
      }
    }
    ocrLog.warn('OCR 调用失败：' + (e instanceof Error ? e.message : String(e)))
    return { ok: false, error: 'OCR 调用失败（Windows OCR 不可用？）' }
  }
}

/** 去掉 OCR 在汉字之间插入的空格；保留换行，默认截断到 4000 字 */
export function cleanOcrText(raw: string, max = 4000): string {
  const normalized = String(raw || '')
    .split(/\r?\n/)
    .map((line) => line.replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .join('\n')
    .replace(/([\u4e00-\u9fff])\s+(?=[\u4e00-\u9fff])/g, '$1')
    .replace(/\n{3,}/g, '\n\n')
  if (max <= 0 || normalized.length <= max) return normalized
  return normalized.slice(0, max) + '…'
}

export interface ImageOcrMd5Result extends ImageOcrResult {
  /** 实际解密的档位（hd/orig/thumb），缓存键按档位隔离 */
  tier?: string
  cached?: boolean
}

/**
 * 按图片 md5 取 OCR 文本（解密 → OCR → 落缓存）。
 * 缓存文件名带档位：同一张图后来补到了更高清档位，会重新 OCR 而不是复用模糊结果。
 */
export async function ocrImageMd5(wxid: string, imageMd5: string): Promise<ImageOcrMd5Result> {
  const id = (wxid || '').trim()
  const md5 = (imageMd5 || '').trim().toLowerCase()
  if (!id || !/^[0-9a-f]{32}$/.test(md5)) return { ok: false, error: '缺少有效的 wxid / imageMd5' }

  const file = await imageFileForAi(id, md5)
  if (!file.ok || !file.path) {
    return { ok: false, error: file.error || '图片还没下载到本机，先在微信里点开一次再试' }
  }
  const tier = file.tier ?? 'unknown'
  const cacheDir = getMediaCacheDir(id)
  const cacheFile = join(cacheDir, md5 + '_' + tier + '_ocr.txt')
  try {
    if (existsSync(cacheFile)) {
      return { ok: true, text: readFileSync(cacheFile, 'utf8'), tier, cached: true }
    }
  } catch {
    /* 读不到缓存就重跑 */
  }

  const started = Date.now()
  const r = await ocrImageFile(file.path)
  if (!r.ok) return { ok: false, error: r.error, tier }
  const text = cleanOcrText(r.text || '')
  try {
    writeFileSync(cacheFile, text, 'utf8')
  } catch {
    /* 缓存写失败不影响本次结果 */
  }
  ocrLog.info(
    'md5=' +
      md5.slice(0, 8) +
      '… tier=' +
      tier +
      ' chars=' +
      text.length +
      ' 耗时=' +
      (Date.now() - started) +
      'ms'
  )
  return { ok: true, text, tier, cached: false }
}

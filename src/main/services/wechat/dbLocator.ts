import { existsSync, readdirSync, statSync } from 'node:fs'
import { basename, join } from 'node:path'

/**
 * 微信数据库文件定位（自研实现，参考微信数据目录形态）。
 *
 * 目录形态兼容：
 *   - <root>/db_storage
 *   - <root>/<wxid>/db_storage
 *   - <root>/<wxid>_xxxx/db_storage
 */

export interface WeChatDbPaths {
  /** db_storage 根目录 */
  dbStoragePath: string | null
  /** 消息库文件（msg_*.db / message_*.db） */
  msgDbFiles: string[]
  /** session 库（会话表所在），可能不存在 */
  sessionDbFile: string | null
}

/** 从用户填写的微信数据根目录解析 db_storage 实际路径 */
export function resolveDbStoragePath(dbPath: string, wxid: string): string | null {
  if (!dbPath) return null
  const normalized = dbPath.replace(/[\\/]+$/, '')
  if (basename(normalized).toLowerCase() === 'db_storage' && existsSync(normalized))
    return normalized

  const direct = join(normalized, 'db_storage')
  if (existsSync(direct)) return direct

  if (wxid) {
    const viaWxid = join(normalized, wxid, 'db_storage')
    if (existsSync(viaWxid)) return viaWxid
    try {
      const lowerWxid = wxid.toLowerCase()
      for (const entry of readdirSync(normalized)) {
        const entryPath = join(normalized, entry)
        try {
          if (!statSync(entryPath).isDirectory()) continue
        } catch {
          continue
        }
        const lowerEntry = entry.toLowerCase()
        if (lowerEntry !== lowerWxid && !lowerEntry.startsWith(`${lowerWxid}_`)) continue
        const candidate = join(entryPath, 'db_storage')
        if (existsSync(candidate)) return candidate
      }
    } catch {
      /* ignore */
    }
  }
  return null
}

/** 扫描 db_storage 下所有消息库文件（递归，限制深度防失控） */
export function findMsgDbFiles(dbStoragePath: string, depth = 0): string[] {
  const results: string[] = []
  if (depth > 4) return results
  let entries: string[]
  try {
    entries = readdirSync(dbStoragePath)
  } catch {
    return results
  }
  for (const entry of entries) {
    const full = join(dbStoragePath, entry)
    let st: ReturnType<typeof statSync>
    try {
      st = statSync(full)
    } catch {
      continue
    }
    if (st.isFile()) {
      const lower = entry.toLowerCase()
      if ((lower.startsWith('msg_') || lower.startsWith('message_')) && lower.endsWith('.db')) {
        if (!results.includes(full)) results.push(full)
      }
    } else if (st.isDirectory()) {
      results.push(...findMsgDbFiles(full, depth + 1))
    }
  }
  return results
}

/** 在 db_storage 下定位 session.db（加权选择最可能的路径） */
export function findSessionDbFile(dbStoragePath: string): string | null {
  const candidates: string[] = []
  const walk = (dir: string, depth: number): void => {
    if (depth > 5) return
    let entries: string[]
    try {
      entries = readdirSync(dir)
    } catch {
      return
    }
    for (const entry of entries) {
      const full = join(dir, entry)
      let st: ReturnType<typeof statSync>
      try {
        st = statSync(full)
      } catch {
        continue
      }
      if (st.isFile() && entry.toLowerCase() === 'session.db') {
        candidates.push(full)
      } else if (st.isDirectory()) {
        walk(full, depth + 1)
      }
    }
  }
  walk(dbStoragePath, 0)

  const score = (p: string): number => {
    const normalized = p.replace(/\\/g, '/').toLowerCase()
    let s = 0
    if (normalized.endsWith('/session/session.db')) s += 40
    if (normalized.includes('/db_storage/session/')) s += 20
    if (normalized.includes('/db_storage/')) s += 10
    return s
  }
  if (candidates.length === 0) return null
  return candidates.sort((a, b) => score(b) - score(a) || a.localeCompare(b))[0]
}

/** 定位朋友圈库（新版在 db_storage/sns/sns.db；兼容平铺/深层目录） */
export function findSnsDbFile(dbStoragePath: string): string | null {
  return findFileCached(dbStoragePath, 'sns', () => {
    const candidates: string[] = []
    const walk = (dir: string, depth: number): void => {
      if (depth > 5) return
      let entries: string[]
      try {
        entries = readdirSync(dir)
      } catch {
        return
      }
      for (const entry of entries) {
        const full = join(dir, entry)
        let st: ReturnType<typeof statSync>
        try {
          st = statSync(full)
        } catch {
          continue
        }
        if (st.isFile() && entry.toLowerCase() === 'sns.db') candidates.push(full)
        else if (st.isDirectory()) walk(full, depth + 1)
      }
    }
    walk(dbStoragePath, 0)
    if (candidates.length === 0) return null
    const score = (p: string): number => {
      const n = p.replace(/\\/g, '/').toLowerCase()
      return (n.endsWith('/sns/sns.db') ? 40 : 0) + (n.includes('/db_storage/') ? 10 : 0)
    }
    return candidates.sort((a, b) => score(b) - score(a) || a.localeCompare(b))[0]
  })
}

/**
 * 路径定位缓存。
 * 每次查询都递归 readdir+stat 整个微信数据目录代价很高（一次 getSessions 会走 4 遍），
 * 而目录形态极少变化：加 30s TTL，并在 watchService 广播 dbChanged 时精确失效。
 */
const LOCATE_TTL_MS = 30_000
const FILE_FIND_TTL_MS = 60_000
const locateCache = new Map<string, { at: number; paths: WeChatDbPaths }>()
const fileFindCache = new Map<string, { at: number; path: string | null }>()

/** 使路径缓存失效（微信库变化 / 切换账号 / 清理缓存后调用） */
export function invalidateWxPathCaches(): void {
  locateCache.clear()
  fileFindCache.clear()
}

/** 汇总一次完整的库定位（带 30s 缓存） */
export function locateWeChatDbs(dbPath: string, wxid: string): WeChatDbPaths {
  const cacheKey = `${dbPath}|${wxid}`
  const hit = locateCache.get(cacheKey)
  if (hit && Date.now() - hit.at < LOCATE_TTL_MS) return hit.paths

  const dbStoragePath = resolveDbStoragePath(dbPath, wxid)
  const paths: WeChatDbPaths = dbStoragePath
    ? {
        dbStoragePath,
        msgDbFiles: findMsgDbFiles(dbStoragePath),
        sessionDbFile: findSessionDbFile(dbStoragePath)
      }
    : { dbStoragePath: null, msgDbFiles: [], sessionDbFile: null }

  if (locateCache.size >= 32) locateCache.clear()
  locateCache.set(cacheKey, { at: Date.now(), paths })
  return paths
}

/**
 * 带缓存的「按名找库」：把递归遍历结果记在进程内（60s TTL）。
 * find 返回 null 也会被缓存，避免每次都白扫一遍整棵树。
 */
export function findFileCached(
  dbStoragePath: string,
  key: string,
  find: () => string | null
): string | null {
  const cacheKey = `${key}|${dbStoragePath}`
  const hit = fileFindCache.get(cacheKey)
  if (hit && Date.now() - hit.at < FILE_FIND_TTL_MS) return hit.path
  const path = find()
  if (fileFindCache.size >= 64) fileFindCache.clear()
  fileFindCache.set(cacheKey, { at: Date.now(), path })
  return path
}

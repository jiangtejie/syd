/**
 * 共性问题（跨客户）聚合 —— 纯函数，零 IO。
 *
 * 背景：单个议题是按客户/按事件建的，同一批次、同一商品如果多个客户都在反馈，
 * 会散成多条互相看不见的待办。运营真正要的早信号是「猪蹄这周 3 个客户都在说」。
 *
 * 做法（MVP）：从议题标题抽中文 2-gram，同一类型 + 7 天窗口内、出现在 ≥2 条议题、
 * 且覆盖 ≥2 个不同客户，才算一个共性问题；泛化词（客户/反馈/补发/包装…）全部剔除。
 * 只做提示，不改写议题，也不自动合并。
 */

export interface BatchSignalInput {
  id: number
  type: string
  title: string
  occurAt: number
  customers?: string[]
  /** 跨群展示用；单群面板可缺省 */
  groupUsername?: string
  groupName?: string
}

export interface BatchSignal {
  /** 命中的商品/主题词（中文 2-gram） */
  token: string
  type: string
  issueIds: number[]
  /** 去重后的客户昵称 */
  customers: string[]
  /** 命中的群（跨群共性问题会 >1） */
  groups: string[]
  count: number
  firstAt: number
  lastAt: number
}

const WINDOW_MS = 7 * 24 * 3600_000
const MAX_SIGNALS = 3
const MIN_ISSUES = 2
const MIN_CUSTOMERS = 2

/**
 * 商品词表：只认明确的商品名，避免「发货 / 包装 / 其他」这类 bigram 把不相干议题并在一起。
 * 新增品类时往这里加即可；命中时保留最长词（牛肉丸优先于牛肉）。
 */
const PRODUCTS = [
  '猪蹄',
  '鸡爪',
  '牛腩',
  '鸭掌',
  '肥肠',
  '毛肚',
  '虾滑',
  '酥肉',
  '底料',
  '红油',
  '菌菇酱',
  '竹筷',
  '卤料包',
  '腌粉',
  '孜然粉',
  '葱油',
  '糯米肉肠',
  '航空杯',
  '糖浆',
  '椰浆',
  '五花肉',
  '掌中宝',
  '鱿鱼须',
  '藤椒',
  '椒麻包',
  '牛油',
  '鸡精',
  '味精',
  '豆瓣',
  '泡椒',
  '酸菜',
  '豆皮',
  '腐竹',
  '粉丝',
  '粉条',
  '木耳',
  '香菇',
  '金针菇',
  '午餐肉',
  '火腿肠',
  '鹌鹑蛋',
  '鱼豆腐',
  '蟹棒',
  '蛋饺',
  '小酥肉',
  '排骨',
  '牛肉',
  '羊肉',
  '猪肉',
  '鸡肉',
  '鸭血',
  '猪血',
  '黄喉',
  '百叶',
  '千层肚',
  '脑花',
  '腰片',
  '鱼片',
  '黑鱼片',
  '巴沙鱼',
  '龙利鱼',
  '虾仁',
  '鱿鱼',
  '墨鱼',
  '花甲',
  '生蚝',
  '扇贝',
  '鸭肠',
  '鹅肠',
  '鸡胗',
  '鸭胗',
  '猪肚',
  '牛肚',
  '牛舌',
  '牛肉丸',
  '虾饺',
  '鱼丸',
  '蟹柳',
  '千张',
  '豆干',
  '海带',
  '藕片',
  '土豆粉',
  '宽粉',
  '火锅粉',
  '蘸料',
  '香油',
  '芝麻酱',
  '蒜蓉',
  '辣椒面',
  '花椒',
  '麻椒',
  '八角',
  '桂皮',
  '香叶',
  '草果',
  '白芷',
  '砂仁',
  '丁香',
  '小茴香'
]

function productsInTitle(title: string): string[] {
  const t = String(title || '')
  const hits = PRODUCTS.filter((p) => t.includes(p))
  // 命中「牛肉丸」时不再单独产出「牛肉」
  return hits.filter((p) => !hits.some((q) => q !== p && q.includes(p)))
}

function uniqCustomers(it: BatchSignalInput): string[] {
  return Array.from(new Set((it.customers ?? []).map((c) => c.trim()).filter((c) => c.length > 0)))
}

/**
 * 找共性问题信号。按「覆盖议题数 + 客户数」排序，重叠度 >70% 的只留更强的一条。
 */
export function findBatchSignals(
  issues: BatchSignalInput[],
  opts: { windowMs?: number; maxSignals?: number } = {}
): BatchSignal[] {
  const windowMs = opts.windowMs ?? WINDOW_MS
  const maxSignals = opts.maxSignals ?? MAX_SIGNALS
  const rows = (issues || []).filter(
    (it) => it && it.title && Number.isFinite(it.occurAt) && it.type
  )
  const map = new Map<string, BatchSignalInput[]>()
  for (const it of rows) {
    for (const token of new Set(productsInTitle(it.title))) {
      const arr = map.get(token)
      if (arr) arr.push(it)
      else map.set(token, [it])
    }
  }

  const signals: BatchSignal[] = []
  for (const [token, list] of map) {
    if (list.length < MIN_ISSUES) continue
    // 同类型分开聚合：同一商品的质量问题和价格问题不是一件事
    const byType = new Map<string, BatchSignalInput[]>()
    for (const it of list) {
      const arr = byType.get(it.type)
      if (arr) arr.push(it)
      else byType.set(it.type, [it])
    }
    for (const [type, group] of byType) {
      if (group.length < MIN_ISSUES) continue
      const customers = Array.from(new Set(group.flatMap(uniqCustomers)))
      if (customers.length < MIN_CUSTOMERS) continue
      const times = group.map((x) => x.occurAt).sort((a, b) => a - b)
      if (times[times.length - 1] - times[0] > windowMs) continue
      const groups = Array.from(
        new Set(group.map((x) => (x.groupName || x.groupUsername || '').trim()).filter(Boolean))
      )
      signals.push({
        token,
        type,
        issueIds: group.map((x) => x.id),
        customers,
        groups,
        count: group.length,
        firstAt: times[0],
        lastAt: times[times.length - 1]
      })
    }
  }

  signals.sort(
    (a, b) => b.customers.length - a.customers.length || b.count - a.count || a.firstAt - b.firstAt
  )

  const out: BatchSignal[] = []
  for (const s of signals) {
    const overlap = out.some((o) => {
      const a = new Set(s.issueIds)
      const b = new Set(o.issueIds)
      let shared = 0
      for (const id of a) if (b.has(id)) shared++
      return shared / Math.min(a.size, b.size) > 0.7
    })
    if (!overlap) out.push(s)
    if (out.length >= maxSignals) break
  }
  return out
}

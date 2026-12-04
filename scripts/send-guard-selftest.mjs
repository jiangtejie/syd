#!/usr/bin/env node
/**
 * 发送前目标校验 + 发送后文本比对自检（纯函数，零依赖不联网）：
 *   node --experimental-strip-types scripts/send-guard-selftest.mjs
 *
 * 为什么必须测：发消息靠「搜会话名 → 回车打开第一个结果」，判错就是**发错群且收不回**。
 * 这里把重名/前缀撞车/包含关系三类危险场景钉死，避免以后有人「顺手放宽」判定。
 */
import {
  normalizeForCompare,
  normalizeName,
  pickUniqueTarget,
  searchKey,
  textMatchesSent,
  sessionBurstCheck,
  contentDupCheck,
  pickWatermark,
  isAfterWatermark,
  checkTextLanded,
  checkFileLanded,
  shouldReuseChat,
  retryPolicyFor
} from '../src/main/services/send/guard.ts'
import { pollLanded } from '../src/main/services/send/landed.ts'
import {
  decideSendLock,
  parseSendLock,
  shouldReleaseSendLock,
  SEND_LOCK_STALE_MS
} from '../src/main/services/send/lockLogic.ts'

let failed = 0
const log = (ok, name, detail) => {
  if (!ok) failed++
  console.log(`${ok ? '  ok  ' : ' FAIL '} ${name}${detail ? ' — ' + detail : ''}`)
}

const S = (username, displayName) => ({ username, displayName })

console.log('\n[1] 唯一目标 → 放行，并回传真实展示名用于注入')
const okList = [
  S('g1@chatroom', '杨老头成都保利星荟店物配对接群'),
  S('g2@chatroom', '喜甜 & 奶茶桶纸杯 采购群'),
  S('u1', '颜总')
]
const r1 = pickUniqueTarget(okList, 'g1@chatroom', '杨老头成都保利星荟店物配对接群')
log(r1.ok, '唯一 → 放行')
log(r1.name === '杨老头成都保利星荟店物配对接群', '注入名取列表里的真实名', r1.name)
const r1b = pickUniqueTarget(okList, 'g1@chatroom', '旧的群名（已改名）')
log(
  r1b.ok && r1b.name === '杨老头成都保利星荟店物配对接群',
  '传入名过时时以列表真实名为准',
  r1b.name
)

console.log('\n[2] 同名会话 → 拒绝（这是最常见的错发来源）')
const dup = [S('g1', '杨老头成都保利星荟店物配对接群'), S('g2', '杨老头成都保利星荟店物配对接群')]
const r2 = pickUniqueTarget(dup, 'g1', '杨老头成都保利星荟店物配对接群')
log(!r2.ok, '同名 → 拒绝')
log(/同名会话/.test(r2.error ?? ''), '错误信息点明同名', r2.error)

console.log('\n[3] 前缀撞车（超长名截断后相同）→ 拒绝')
const longA = 'A'.repeat(40) + '店'
const longB = 'A'.repeat(40) + '仓'
const r3 = pickUniqueTarget([S('g1', longA), S('g2', longB)], 'g1', longA)
log(!r3.ok, '前 30 字相同 → 拒绝', r3.error)

console.log('\n[4] 包含关系 → 拒绝（短名群最危险）')
const r4 = pickUniqueTarget([S('g1', '宜家'), S('g2', '宜家德邦快运群')], 'g1', '宜家')
log(!r4.ok, '「宜家」会命中「宜家德邦快运群」→ 拒绝', r4.error)
const r4b = pickUniqueTarget(
  [S('g1', '保利星荟店物配对接群'), S('g2', '物配对接群')],
  'g1',
  '保利星荟店物配对接群'
)
log(!r4b.ok, '别人的名字是自己的子串 → 拒绝', r4b.error)

console.log('\n[5] 目标不在列表里 → 按唯一性放行（刚建的群/列表还没刷新）')
const r5 = pickUniqueTarget([S('g2', '别的群')], 'gNew', '新拉的客户群')
log(r5.ok, '不在列表但无冲突 → 放行', r5.note)

console.log('\n[6] 归一化与搜索词')
log(
  normalizeName('  杨老头　成都 ') === '杨老头 成都',
  '全角空格/首尾空白归一',
  normalizeName('  杨老头　成都 ')
)
log(normalizeName('a\u200bb') === 'ab', '零宽字符去掉')
log(
  searchKey('x'.repeat(50)).length === 30,
  '搜索词截断到 30 字与注入脚本一致',
  String(searchKey('x'.repeat(50)).length)
)
log(pickUniqueTarget(okList, 'g1@chatroom', '   ').ok === false, '空名 → 拒绝')

console.log('\n[7] 发送后文本比对（容忍空白/零宽/截断）')
log(textMatchesSent('您好，孜然粉到货了，我帮您安排', '您好，孜然粉到货了，我帮您安排'), '完全相同')
log(
  textMatchesSent('您好， 孜然粉\n到货了，我帮您安排', '您好，孜然粉到货了，我帮您安排'),
  '换行/空格差异仍算匹配'
)
log(
  textMatchesSent('您好，孜然粉到货了，我帮您安排一下，明天发出', '您好，孜然粉到货了，我帮您安排'),
  '库里更长（带后缀）→ 匹配'
)
log(!textMatchesSent('今天发货', '你好，请问到货了吗'), '内容不同 → 不匹配')
log(!textMatchesSent('', 'abc'), '空文本 → 不匹配（避免误判成功）')
log(
  normalizeForCompare('x'.repeat(200)).length === 80,
  '比对只在归一化后前 80 字',
  String(normalizeForCompare('x'.repeat(200)).length)
)

console.log('\n[8] 风控：同会话连发（机器连发是特征，正常客服不该被挡）')
const now = Date.now()
const ago = (sec) => now - sec * 1000
log(sessionBurstCheck([], now, 90, 3).ok, '该会话没发过 → 放行')
log(sessionBurstCheck([ago(10), ago(30)], now, 90, 3).ok, '90 秒内已发 2 条 → 放行（这是第 3 条）')
log(
  !sessionBurstCheck([ago(10), ago(30), ago(50)], now, 90, 3).ok,
  '90 秒内已发 3 条 → 拦截第 4 条'
)
const b = sessionBurstCheck([ago(10), ago(30), ago(50)], now, 90, 3)
log(
  b.count === 3 && b.waitSec > 0,
  '拦截时给出已发条数与还需等待秒数',
  `count=${b.count} wait=${b.waitSec}s`
)
log(sessionBurstCheck([ago(200), ago(300)], now, 90, 3).ok, '窗口外的不算（人慢节奏回复不受影响）')
log(!sessionBurstCheck([ago(89)], now, 90, 1).ok, '窗口 90s + 上限 1 条 = 「硬间隔」口径也成立')
log(sessionBurstCheck([ago(1), ago(2), ago(3)], now, 0, 3).ok, '窗口 0 → 关闭该限制')
log(sessionBurstCheck([ago(1), ago(2), ago(3), ago(4)], now, 90, 0).ok, '上限 0 → 关闭该限制')

console.log('\n[9] 风控：内容重复率（同文案群发是风控第一触发点）')
const sameText = '您好，孜然粉到货了，我帮您安排'
const dupRows = (n) =>
  Array.from({ length: n }, (_, i) => ({ sessionId: `g${i}@chatroom`, message: sameText }))
log(contentDupCheck(dupRows(19), sameText, 20).ok, '已发 19 个会话 → 放行（这是第 20 条）')
log(!contentDupCheck(dupRows(20), sameText, 20).ok, '已发 20 个会话 → 拦截')
log(contentDupCheck(dupRows(50), '今天发货安排一下', 20).ok, '内容不同 → 放行')
log(
  contentDupCheck([{ sessionId: 'a', message: ' 您好， 孜然粉\n到货了，我帮您安排 ' }], sameText, 1)
    .sessions === 1,
  '空白/换行差异算同一条文案'
)
log(
  contentDupCheck(
    [
      { sessionId: 'a@chatroom', message: sameText },
      { sessionId: 'a@chatroom', message: sameText }
    ],
    sameText,
    5
  ).sessions === 1,
  '同一会话发多次只算一个会话'
)
log(contentDupCheck(dupRows(50), sameText, 0).ok, '阈值 0 → 不限制')
log(contentDupCheck([], sameText, 1).ok, '窗口内没有记录 → 放行')

console.log('\n[10] 闭环校验：水位（发送后只认严格越过水位的新我方消息）')
// 为什么不是时间窗：旧实现「两分钟内该会话有我方任意消息就算发了」会把失败记成成功。
// 水位 = 发送前最大 sort_seq + 该序号上的身份集合（真实库里 sort_seq 大量并列）。
const base = [
  { sortSeq: 100, localId: 7, isSend: true, localType: 1 }, // 同序号的并列行
  { sortSeq: 100, localId: 8, isSend: false, localType: 1 },
  { sortSeq: 90, localId: 6, isSend: true, localType: 1 }
]
const wm = pickWatermark(base)
log(wm.maxSeq === 100, '水位取最大 sort_seq', `maxSeq=${wm.maxSeq}`)
log(wm.ids.length === 2, '同序号的行全部记进身份集合', wm.ids.join(','))
log(pickWatermark([]) === null, '空列表拍不出水位（调用方据此判「无法校验」）')
log(isAfterWatermark({ sortSeq: 101, localId: 1 }, wm), '更大的序号 → 在水位之后')
log(!isAfterWatermark({ sortSeq: 99, localId: 1 }, wm), '更小的序号 → 在水位之前')
log(!isAfterWatermark({ sortSeq: 100, localId: 7 }, wm), '同序号且身份已记录 → 是旧消息')
log(
  isAfterWatermark({ sortSeq: 100, localId: 9 }, wm),
  '同序号但身份未知 → 是新消息（并列序号的关键）'
)
log(!isAfterWatermark({ sortSeq: 100, localId: 9 }, null), '没有水位 → 一律不算新消息')

const text = '您好，孜然粉到货了，我帮您安排'
log(
  checkTextLanded(
    [...base, { sortSeq: 101, localId: 9, isSend: true, localType: 1, parsedContent: text }],
    wm,
    text
  ).matched,
  '水位之后出现内容一致的我方消息 → 确认发送'
)
log(
  !checkTextLanded(
    [...base, { sortSeq: 101, localId: 9, isSend: true, localType: 1, parsedContent: text }],
    wm,
    '另一条完全不同的话'
  ).matched,
  '内容对不上 → 不算确认'
)
const stale = checkTextLanded(base, wm, text)
log(!stale.matched && !stale.newOutgoing, '水位之前就存在的同文消息不能冒充这一次发送')
const inflight = checkTextLanded(
  [...base, { sortSeq: 101, localId: 9, isSend: false, localType: 1, parsedContent: text }],
  wm,
  text
)
log(!inflight.matched && !inflight.newOutgoing, '新消息是对方发的（isSend=false）→ 不算发送成功')
const otherText = checkTextLanded(
  [...base, { sortSeq: 101, localId: 9, isSend: true, localType: 1, parsedContent: '在吗' }],
  wm,
  text
)
log(
  !otherText.matched && otherText.newOutgoing,
  '有新的我方消息但内容不同 → 未确认（不计失败，由调用方判）'
)
log(
  !checkTextLanded([...base], null, text).matched,
  '没拍成水位 → 不确认（退化为「无法校验」，不误报成功）'
)

console.log('\n[11] 闭环校验：附件（图片只能认类型，文件再比文件名）')
const imgWm = pickWatermark([{ sortSeq: 50, localId: 1, isSend: true, localType: 1 }])
log(
  checkFileLanded(
    [{ sortSeq: 60, localId: 2, isSend: true, localType: 3 }],
    imgWm,
    'image',
    'a.png'
  ).matched,
  '水位之后出现我方图片消息 → 图片确认'
)
log(
  !checkFileLanded(
    [{ sortSeq: 60, localId: 2, isSend: false, localType: 3 }],
    imgWm,
    'image',
    'a.png'
  ).matched,
  '对方发的图片不算我方发送成功'
)
log(
  checkFileLanded(
    [{ sortSeq: 60, localId: 2, isSend: true, localType: 49, fileName: '报价单.xlsx' }],
    imgWm,
    'file',
    '报价单.xlsx'
  ).matched,
  '文件消息文件名一致 → 文件确认'
)
log(
  checkFileLanded(
    [
      {
        sortSeq: 60,
        localId: 2,
        isSend: true,
        localType: 49,
        parsedContent: '[文件] 报价单(1).xlsx'
      }
    ],
    imgWm,
    'file',
    '报价单.xlsx'
  ).matched,
  '同名文件被加了 (1) 后缀仍然认得出'
)
const wrongFile = checkFileLanded(
  [{ sortSeq: 60, localId: 2, isSend: true, localType: 49, fileName: '别的文件.pdf' }],
  imgWm,
  'file',
  '报价单.xlsx'
)
log(!wrongFile.matched && wrongFile.newOutgoing, '文件类型对但名字不同 → 未确认，不冒充成功')
log(
  !checkFileLanded([], imgWm, 'file', '报价单.xlsx').matched,
  '会话里没有新消息 → 文件未确认（旧实现这里会乐观记 sent）'
)

console.log('\n[12] 会话复用：同一会话连发时跳过整段搜索')
// 复用不是省一次搜索那么简单：搜索是整条链路里最脆的一段（两次点击 + 三张截图 + 两次清空）。
// 真正决定能不能复用发生在脚本里（重读会话标题 + 最近邻比对），这里只钉住缓存的时间/归属条件。
const cachedChat = {
  wxid: 'wxid_a',
  sessionId: 'g1@chatroom',
  title: '杨老头成都保利星荟店物配对接群',
  at: 1000
}
log(
  shouldReuseChat(cachedChat, 'wxid_a', 'g1@chatroom', 30000, 60000),
  '同一账号同一会话、60 秒内 → 复用'
)
log(
  !shouldReuseChat(cachedChat, 'wxid_a', 'g2@chatroom', 30000, 60000),
  '换了会话 → 不复用（重新搜索）'
)
log(!shouldReuseChat(cachedChat, 'wxid_b', 'g1@chatroom', 30000, 60000), '换了账号 → 不复用')
log(!shouldReuseChat(cachedChat, 'wxid_a', 'g1@chatroom', 120000, 60000), '超过 TTL → 不复用')
log(!shouldReuseChat(cachedChat, 'wxid_a', 'g1@chatroom', 30000, 0), 'TTL 0 → 关闭复用')
log(!shouldReuseChat(null, 'wxid_a', 'g1@chatroom', 30000, 60000), '没有缓存 → 不复用')
log(
  !shouldReuseChat({ ...cachedChat, title: '   ' }, 'wxid_a', 'g1@chatroom', 30000, 60000),
  '标题读空 → 不复用'
)
log(
  !shouldReuseChat({ ...cachedChat, at: 50000 }, 'wxid_a', 'g1@chatroom', 30000, 60000),
  '时钟回退（负年龄）→ 不复用'
)

console.log('\n[13] 失败码 → 重试策略（不再靠中文正则反推）')
// 旧实现先翻译成中文、再用中英混合正则反推能不能重试：改一句提示就静默改了语义。
// 现在脚本给稳定 code，策略只查表；没 code 的才退回字符串判据。
const p1 = retryPolicyFor('CLIPBOARD_BUSY')
log(p1 && p1.retryable && p1.retryAfterMs === 800, '剪贴板忙 → 快速重试一次', JSON.stringify(p1))
log(
  retryPolicyFor('SEARCH_ROW_MISSING').retryable,
  '搜索结果 OCR 漏读 → 重试（旧实现不重试，白丢一次）'
)
log(!retryPolicyFor('STATE_UNKNOWN').retryable, '状态未知 → 绝不重试（回车可能已按下）')
log(!retryPolicyFor('TIMEOUT').retryable, '超时 → 绝不重试')
log(!retryPolicyFor('FOCUS_FAILED').retryable, '抢不到前台 → 重试没用，交人工')
log(!retryPolicyFor('WINDOW_COVERED').retryable, '被遮挡 → 立刻重试还是被挡')
log(
  retryPolicyFor('BODY_NOT_IN_INPUT').countsTowardsBreaker,
  '正文进不了输入框 → 计入熔断（链路不可信）'
)
log(retryPolicyFor('OCR_MISSING').countsTowardsBreaker, '缺 OCR 组件 → 计入熔断（重试无意义）')
log(!retryPolicyFor('USER_ACTIVE').countsTowardsBreaker, '用户在操作 → 不计熔断（一次性环境问题）')
log(!retryPolicyFor('WORKSTATION_LOCKED').countsTowardsBreaker, '锁屏 → 不计熔断')
log(!retryPolicyFor('WINDOW_COVERED').countsTowardsBreaker, '被遮挡 → 不计熔断')
log(retryPolicyFor('ATTACHMENT_MISSING').retryable, '附件没进输入框 → 重试（这次什么都没发出去）')
log(!retryPolicyFor('ATTACHMENT_MISSING').countsTowardsBreaker, '附件没进输入框 → 不计熔断')
log(retryPolicyFor('NO_SUCH_CODE') === null, '未知 code → null（调用方走老兜底，不猜策略）')
log(retryPolicyFor('') === null && retryPolicyFor(null) === null, '空 code → null')

console.log('\n[14] 跨进程发送锁：两个实例不能同时驱动键盘/剪贴板')
// requestSingleInstanceLock 只防同一个安装包开两份；打包版 + 开发版照样会互相抢焦点。
// 判定只看：是不是自己、持有者还活着吗、有没有超时没释放。
const lockFresh = { pid: 4242, since: 1_000_000, scope: 'C:/app' }
const T0 = 1_000_000 + 10_000
log(decideSendLock(null, T0, 111, false) === 'acquire', '没有锁 → 拿')
log(decideSendLock(lockFresh, T0, 4242, true) === 'acquire', '锁是自己的（上次异常退出残留）→ 拿')
log(decideSendLock(lockFresh, T0, 111, false) === 'acquire', '持有者进程已死 → 抢')
log(decideSendLock(lockFresh, T0, 111, true) === 'wait', '持有者活着且新鲜 → 让路')
log(
  decideSendLock(lockFresh, T0, 111, true, 5_000) === 'acquire',
  '持有者活着但超时没释放 → 抢（避免崩溃后永久卡死）'
)
log(SEND_LOCK_STALE_MS === 120_000, '默认超时 2 分钟，覆盖一次最坏发送', String(SEND_LOCK_STALE_MS))
log(
  decideSendLock({ ...lockFresh, since: T0 + 5_000 }, T0, 111, true) === 'wait',
  '时钟回退（负年龄）→ 让路，不抢'
)
log(parseSendLock('{"pid":7,"since":1,"scope":"x"}').pid === 7, '正常锁文件可解析')
log(parseSendLock('not json') === null, '坏文件 → null（按没有锁处理，不挡住发送）')
log(parseSendLock('{"pid":0,"since":1}') === null, '非法 pid → null')
log(shouldReleaseSendLock(lockFresh, 4242), '释放时只删自己的锁')
log(!shouldReleaseSendLock(lockFresh, 111), '别人接管过之后，不能把别人的锁删掉')
log(!shouldReleaseSendLock(null, 111), '没有锁文件 → 不删任何东西')

console.log('\n[15] 发送后轮询：四种结论各走哪条路（读库与时钟都注入，不用真机）')
// 这段循环决定一次发送被记成 verified / unverified / missing / unverifiable，
// 分别对应「成功」「成功但没确认」「失败并计熔断」「无法校验且不计数」——判错就是熔断误触发或失败被记成成功。
const mkMsg = (over) =>
  Object.assign({ sortSeq: 1, localId: 1, isSend: true, localType: 1, parsedContent: '' }, over)
const wmTest = { maxSeq: 100, ids: ['100:1'] }
const mkClock = () => {
  const c = { t: 0 }
  c.now = () => c.t
  c.sleep = async (ms) => {
    c.t += ms
  }
  return c
}

{
  // 第一次就读到 → verified，且只轮询一次
  const c = mkClock()
  const ok = [mkMsg({ sortSeq: 101, localId: 2, parsedContent: '好的' })]
  const r = await pollLanded({
    read: () => ok,
    judge: (ms) => checkTextLanded(ms, wmTest, '好的'),
    now: c.now,
    sleep: c.sleep,
    intervalMs: 1000,
    timeoutMs: 5000
  })
  log(
    r.status === 'verified' && r.polls === 1,
    '第一次就读到 → verified，只读一次',
    JSON.stringify(r)
  )
}

{
  // 前两次什么都没读到，第三次读到 → verified，且时钟按间隔推进
  const c = mkClock()
  let n = 0
  const r = await pollLanded({
    read: () => {
      n += 1
      return n >= 3 ? [mkMsg({ sortSeq: 101, localId: 2, parsedContent: '收到' })] : []
    },
    judge: (ms) => checkTextLanded(ms, wmTest, '收到'),
    now: c.now,
    sleep: c.sleep,
    intervalMs: 1000,
    timeoutMs: 5000
  })
  log(
    r.status === 'verified' && r.polls === 3,
    '落库慢一拍也能等到 → verified（第 3 次轮询命中）',
    JSON.stringify(r)
  )
  log(c.t === 2000, '两次空轮询正好等了两个间隔', String(c.t))
}

{
  // 一直读不到任何消息 → missing（唯一计熔断的一种）
  const c = mkClock()
  const r = await pollLanded({
    read: () => [],
    judge: (ms) => checkTextLanded(ms, wmTest, '好的'),
    now: c.now,
    sleep: c.sleep,
    intervalMs: 1000,
    timeoutMs: 2500
  })
  log(r.status === 'missing', '超时且确实没有新消息 → missing（计熔断）', JSON.stringify(r))
  log(
    r.polls === 4 && c.t === 2500,
    '预算用满才下结论，不四舍五入到整间隔',
    'polls=' + r.polls + ' t=' + c.t
  )
}

{
  // 有新的我方消息，但内容对不上 → unverified（不计熔断）
  const c = mkClock()
  const r = await pollLanded({
    read: () => [mkMsg({ sortSeq: 101, localId: 2, parsedContent: '在吗' })],
    judge: (ms) => checkTextLanded(ms, wmTest, '好的收到'),
    now: c.now,
    sleep: c.sleep,
    intervalMs: 1000,
    timeoutMs: 2000
  })
  log(
    r.status === 'unverified',
    '有新的我方消息但内容不同 → unverified（不计熔断）',
    JSON.stringify(r)
  )
}

{
  // 库一直读不出来 → unverifiable（观测能力问题，不算发送失败）
  const c = mkClock()
  const r = await pollLanded({
    read: () => null,
    judge: (ms) => checkTextLanded(ms, wmTest, '好的'),
    now: c.now,
    sleep: c.sleep,
    intervalMs: 1000,
    timeoutMs: 2000
  })
  log(
    r.status === 'unverifiable',
    '库读不出来 → unverifiable（不计熔断，也不误报成功）',
    JSON.stringify(r)
  )
}

{
  // 读一次抛异常，不能把异常当成「没发出去」；后面读到了照样 verified
  const c = mkClock()
  let n = 0
  const r = await pollLanded({
    read: () => {
      n += 1
      if (n === 1) throw new Error('db locked')
      return [mkMsg({ sortSeq: 101, localId: 2, parsedContent: '好的' })]
    },
    judge: (ms) => checkTextLanded(ms, wmTest, '好的'),
    now: c.now,
    sleep: c.sleep,
    intervalMs: 500,
    timeoutMs: 3000
  })
  log(
    r.status === 'verified' && r.polls === 2,
    '读库抛一次异常被当成「这一轮没看见」，不中断轮询',
    JSON.stringify(r)
  )
}
console.log(failed === 0 ? '\n全部通过 ✅' : `\n${failed} 项未通过 ❌`)
process.exit(failed === 0 ? 0 : 1)

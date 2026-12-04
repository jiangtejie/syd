#!/usr/bin/env node
/**
 * 图片定位纯逻辑自检（对齐 / 滚动规划 / 计数回退）：
 *   node --experimental-strip-types scripts/uia-chat-align-selftest.mjs
 */
import {
  toAlignRows,
  alignWindow,
  alignTargetRow,
  planScroll,
  orderCandidates
} from '../src/shared/uiaChatAlign.ts'

let failed = 0
const log = (ok, name, detail) => {
  if (!ok) failed++
  console.log(`${ok ? '  ok  ' : ' FAIL '} ${name}${detail ? ' — ' + detail : ''}`)
}
const row = (cls, name, rect = [0, 0, 500, 80]) => ({ cls, name, ctrl: 'ListItem', rect })
const msg = (id, kind, text = '', md5) => ({ id, kind, text, imageMd5: md5 })

console.log('\n[1] 可视行过滤：系统/时间行不参与对齐')
{
  const rows = toAlignRows([
    row('mmui::ChatItemView', '14:23'),
    row('mmui::ChatTextItemView', '第一条消息'),
    row('mmui::ChatBubbleReferItemView', '图片'),
    row('mmui::ChatSystemInfoItemView', '你撤回了一条消息'),
    row('mmui::ChatImageItemView', '图片'),
    row('mmui::ChatBubbleReferItemView', '引用卡片')
  ])
  log(rows.length === 3, '只留文本与两种图片行', 'n=' + rows.length)
  log(rows[1].kind === 'image' && rows[2].kind === 'image', '两种图片类名都识别')
}

console.log('\n[2] 滑窗对齐：文本锚点 + 种类序列')
{
  const db = [
    msg('m0', 'text', '第一条消息'),
    msg('m1', 'image', '', 'a'.repeat(32)),
    msg('m2', 'text', '第二条消息内容'),
    msg('m3', 'text', '第三条消息内容'),
    msg('m4', 'image', '', 'b'.repeat(32)),
    msg('m5', 'text', '第四条消息内容')
  ]
  const ui = [
    { kind: 'image', text: '图片', row: row('mmui::ChatImageItemView', '图片') },
    { kind: 'text', text: '第二条消息内容（微信截断……', row: row('mmui::ChatTextItemView', 'x') },
    { kind: 'text', text: '第三条消息内容', row: row('mmui::ChatTextItemView', 'y') },
    { kind: 'image', text: '图片', row: row('mmui::ChatImageItemView', '图片') }
  ]
  const w = alignWindow(ui, db)
  log(!!w && w.offset === 1, '窗口偏移 = 1', JSON.stringify(w))
  log(!!w && w.anchors === 2 && w.score === 1, '两条文本锚点、逐行吻合')
  log(alignTargetRow(ui, db, 'm4') === 3, '目标 b 映射到可视第 4 行')
  log(alignTargetRow(ui, db, 'm1') === 0, '目标 a 映射到可视第 1 行')
  log(alignTargetRow(ui, db, 'm0') === null, '目标不在可视窗口 → null')
}

console.log('\n[3] 锚点不足：纯图屏不做对齐')
{
  const db = [msg('m0', 'image', '', 'a'), msg('m1', 'image', '', 'b'), msg('m2', 'image', '', 'c')]
  const ui = [
    { kind: 'image', text: '图片', row: row('mmui::ChatImageItemView', '图片') },
    { kind: 'image', text: '图片', row: row('mmui::ChatImageItemView', '图片') }
  ]
  log(alignWindow(ui, db) === null, '只有图片行 → 拒绝对齐（走计数回退）')
}

console.log('\n[4] 并列最优：指向不同行时拒绝')
{
  const db = [
    msg('m0', 'text', '同样的话'),
    msg('m1', 'image', '', 'a'),
    msg('m2', 'text', '同样的话'),
    msg('m3', 'image', '', 'b'),
    msg('m4', 'text', '同样的话'),
    msg('m5', 'image', '', 'c'),
    msg('m6', 'text', '同样的话')
  ]
  const ui = [
    { kind: 'text', text: '同样的话', row: row('mmui::ChatTextItemView', 't1') },
    { kind: 'image', text: '图片', row: row('mmui::ChatImageItemView', 'i1') },
    { kind: 'text', text: '同样的话', row: row('mmui::ChatTextItemView', 't2') },
    { kind: 'image', text: '图片', row: row('mmui::ChatImageItemView', 'i2') }
  ]
  const w = alignWindow(ui, db)
  log(!!w && w.ties.length > 1, '存在并列最优窗口', JSON.stringify(w && w.ties))
  log(alignTargetRow(ui, db, 'm3') === null, '并列指向不同图片行 → 拒绝')
}

console.log('\n[5] 滚动规划')
{
  log(
    planScroll(5, 1).sign === -1 && planScroll(5, 1).notches === 5,
    '目标更新（下方）→ 向下滚 5 格',
    JSON.stringify(planScroll(5, 1))
  )
  log(
    planScroll(-3, 1.5).sign === 1 && planScroll(-3, 1.5).notches === 2,
    '目标更早（上方）→ 向上滚 2 格',
    JSON.stringify(planScroll(-3, 1.5))
  )
  log(planScroll(0, 1) === null, '零行差 → 不滚')
  log(planScroll(100, 1).notches === 12, '单轮封顶 12 格')
}

console.log('\n[6] 计数回退排序')
{
  const items = ['a', 'b', 'c', 'd']
  log(
    JSON.stringify(orderCandidates(items, 0)) === JSON.stringify(['d', 'a', 'b', 'c']),
    '目标最新 → 先试最底部，其余按可视顺序'
  )
  log(
    JSON.stringify(orderCandidates(items, 1)) === JSON.stringify(['c', 'a', 'b', 'd']),
    '目标倒数第二 → 先试 c，其余按可视顺序'
  )
  log(
    JSON.stringify(orderCandidates(items, 3)) === JSON.stringify(['a', 'b', 'c', 'd']),
    '目标最旧 → 从最顶部开始'
  )
  log(orderCandidates(items, 4).length === 0, '计数越界 → 不猜')
  log(orderCandidates([], 0).length === 0, '空列表安全')
}

console.log(failed === 0 ? '\n全部通过 ✅' : '\n' + failed + ' 项未通过 ❌')
process.exit(failed === 0 ? 0 : 1)

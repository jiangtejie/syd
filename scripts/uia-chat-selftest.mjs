#!/usr/bin/env node
/**
 * UIA 图片行定位的纯逻辑自检：
 *   node --experimental-strip-types scripts/uia-chat-selftest.mjs
 *
 * 钉住的事故形态：微信 4.x 的消息行是"整行宽"的控件，图片气泡只占其中一侧。
 * 早期按行中心点击，命中过空白区/滚动条；发送方一侧 + 内边距才是可靠落点。
 */
import { isImageRow, imageRows, clickPointForRow, locateImageRow } from '../src/shared/uiaImageOpen.ts'

let failed = 0
const log = (ok, name, detail) => {
  if (!ok) failed++
  console.log(`${ok ? '  ok  ' : ' FAIL '} ${name}${detail ? ' — ' + detail : ''}`)
}

const row = (cls, name, rect = [0, 0, 500, 80]) => ({ cls, name, ctrl: 'ListItem', rect })

console.log('\n[1] 图片行的识别（两种类名 + Name 必须是「图片」）')
log(isImageRow(row('mmui::ChatImageItemView', '图片')), '新版类名被认成图片行')
log(isImageRow(row('mmui::ChatBubbleReferItemView', '图片')), '旧版类名被认成图片行')
log(
  !isImageRow(row('mmui::ChatBubbleReferItemView', '引用了一条消息')),
  '同类名的引用卡片不是图片行'
)
log(!isImageRow(row('mmui::ChatTextItemView', '图片')), '文本行即使正文是「图片」也不算')
log(!isImageRow(null), '空行安全')
log(
  imageRows([row('mmui::ChatItemView', '13:10'), row('mmui::ChatImageItemView', '图片')]).length ===
    1,
  '混合行里只留图片行'
)

console.log('\n[2] 点击点：发送方一侧、留内边距、行高一半')
{
  const r = [100, 200, 500, 80]
  const left = clickPointForRow(r, 'left')
  log(left.x === 190 && left.y === 240, '收图点左侧（内边距 90/高 40）', JSON.stringify(left))
  const right = clickPointForRow(r, 'right')
  log(right.x === 510 && right.y === 240, '发图点右侧', JSON.stringify(right))
}

console.log('\n[3] 边界：窄行/矮行/超宽行')
{
  const tiny = clickPointForRow([0, 0, 100, 20], 'left')
  log(tiny.x === 24 && tiny.y === 16, '窄矮行不低于 24px 内边距 / 16px 行高', JSON.stringify(tiny))
  const wide = clickPointForRow([0, 0, 2000, 300], 'right')
  log(wide.x === 2000 - 120 && wide.y === 120, '超宽行内边距封顶 120px', JSON.stringify(wide))
}



console.log('\n[4] 目标行定位：用上下文字消息做锚点')
{
  const md5 = 'a'.repeat(32)
  const rows = [
    row('mmui::ChatTextItemView', '几乎全是霉的'),
    row('mmui::ChatBubbleReferItemView', '图片', [0, 80, 500, 200]),
    row('mmui::ChatTextItemView', '好，那您先不要清洗使用')
  ]
  const msgs = [
    { localType: 1, parsedContent: '几乎全是霉的' },
    { localType: 3, parsedContent: '[图片]', imageMd5: md5 },
    { localType: 1, parsedContent: '好，那您先不要清洗使用，我对接好给您答复' }
  ]
  const hit = locateImageRow(rows, msgs, md5)
  log(hit.ok && hit.row.rect[1] === 80, '上下文字都能对上 → 命中图片行', JSON.stringify(hit.ok ? hit.row.rect : hit))

  const noAnchor = locateImageRow(
    [row('mmui::ChatTextItemView', '完全无关的一句话'), row('mmui::ChatBubbleReferItemView', '图片')],
    msgs,
    md5
  )
  log(!noAnchor.ok, '锚点对不上 → 拒绝点击，不盲猜', noAnchor.error.slice(0, 24))

  const missing = locateImageRow(rows, msgs, 'b'.repeat(32))
  log(!missing.ok, '目标 md5 不在会话消息里 → 拒绝')

  const ambiguousRows = [
    row('mmui::ChatTextItemView', '第一条文字'),
    row('mmui::ChatImageItemView', '图片', [0, 80, 500, 200]),
    row('mmui::ChatTextItemView', '中间文字'),
    row('mmui::ChatImageItemView', '图片', [0, 300, 500, 200]),
    row('mmui::ChatTextItemView', '最后文字')
  ]
  const ambiguousMsgs = [
    { localType: 1, parsedContent: '第一条文字' },
    { localType: 3, parsedContent: '[图片]', imageMd5: md5 },
    { localType: 1, parsedContent: '中间文字' },
    { localType: 3, parsedContent: '[图片]', imageMd5: 'c'.repeat(32) },
    { localType: 1, parsedContent: '最后文字' }
  ]
  const amb = locateImageRow(ambiguousRows, ambiguousMsgs, md5)
  log(amb.ok && amb.row.rect[1] === 80, '目标只有一张图、锚点唯一 → 命中正确的第一张', JSON.stringify(amb.ok ? amb.row.rect : amb))
}

console.log(failed === 0 ? '\n全部通过 ✅' : '\n' + failed + ' 项未通过 ❌')
process.exit(failed === 0 ? 0 : 1)
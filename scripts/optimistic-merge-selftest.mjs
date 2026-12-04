#!/usr/bin/env node
/**
 * 发送后「本地占位行 + 真实消息」合并的自检（纯函数，零依赖）：
 *   node --experimental-strip-types scripts/optimistic-merge-selftest.mjs
 *
 * 钉住的事故形态：文本发出后列表里先有一条 local-* 占位行，1.6 秒后增量刷新把真实消息
 * 追加进来——identity 不同，纯追加会让同一条消息**显示两遍**；而对方发言不能顶掉占位行
 * （那是「没发出去」，用户必须看得见）。
 */
import {
  mergeIncoming,
  sameSentText,
  isLocalOptimistic,
  isSystemNotice,
  applyRecallNotices
} from '../src/renderer/src/lib/optimisticMerge.ts'

let failed = 0
const log = (ok, name, detail) => {
  if (!ok) failed++
  console.log(`${ok ? '  ok  ' : ' FAIL '} ${name}${detail ? ' — ' + detail : ''}`)
}

const msg = (over) =>
  Object.assign(
    {
      localId: 1,
      serverId: 's1',
      serverSeq: 0,
      localType: 1,
      createTime: 1,
      sortSeq: 1,
      isSend: true,
      senderUsername: null,
      parsedContent: '',
      rawContent: ''
    },
    over
  )
const local = (text, over) =>
  msg({ serverId: 'local-' + 99, parsedContent: text, rawContent: text, ...over })

console.log('\n[1] 占位行与真实消息的识别')
log(isLocalOptimistic({ serverId: 'local-1700000000000' }), 'local-* 被认成占位行')
log(!isLocalOptimistic({ serverId: 's:123' }), '真实 serverId 不是占位行')
log(!isLocalOptimistic({ serverId: null }), '空 serverId 安全')
log(sameSentText('好的', '好 的'), '空白差异算同一句')
log(!sameSentText('好的', '收到'), '不同文本不算')

console.log('\n[2] 合并：真行到了就摘掉占位行（否则同一条显示两遍）')
{
  const existing = [local('自动消息发送测试')]
  const incoming = [msg({ serverId: 's9', parsedContent: '自动消息发送测试' })]
  const r = mergeIncoming(existing, incoming)
  log(
    r.appended === 1 && r.droppedOptimistic === 1,
    '占位行被真行替代',
    JSON.stringify(r).slice(0, 80)
  )
  log(r.messages.length === 1 && r.messages[0].serverId === 's9', '列表里只剩一条真消息')
}

console.log('\n[3] 合并：文本对不上就不摘（那是没发出去，用户要看得见）')
{
  const existing = [local('自动消息发送测试')]
  const incoming = [msg({ serverId: 's9', parsedContent: '完全不同的一句话' })]
  const r = mergeIncoming(existing, incoming)
  log(r.droppedOptimistic === 0, '没匹配上就保留占位行')
  log(r.messages.length === 2, '真消息照样追加')
}

console.log('\n[4] 对方的回复不能顶掉占位行')
{
  const existing = [local('好的')]
  const incoming = [msg({ serverId: 's10', isSend: false, parsedContent: '好的' })]
  const r = mergeIncoming(existing, incoming)
  log(r.droppedOptimistic === 0, '对方发同样的话，占位行保留')
  log(r.messages.length === 2, '两条都在')
}

console.log('\n[5] 重复拉取不会长出第二行')
{
  const existing = [msg({ serverId: 's1' }), msg({ serverId: 's2' })]
  const r = mergeIncoming(existing, [msg({ serverId: 's1' }), msg({ serverId: 's2' })])
  log(r.appended === 0 && r.messages.length === 2, 'identity 去重生效')
}

console.log('\n[6] 空增量 / 空列表')
{
  const existing = [msg({ serverId: 's1' })]
  const r = mergeIncoming(existing, [])
  log(r.appended === 0 && r.droppedOptimistic === 0 && r.messages.length === 1, '空增量原样返回')
  const r2 = mergeIncoming([], [msg({ serverId: 's1' })])
  log(r2.appended === 1, '空列表直接收下真实消息')
}

console.log('\n[7] 撤回：气泡必须消失，只留系统提示')
{
  const notice = (over) =>
    msg({
      serverId: 'sys1',
      localType: 10000,
      isSend: false,
      parsedContent: '你撤回了一条消息',
      ...over
    })
  log(isSystemNotice(notice({})), 'localType 10000 被认成系统消息')
  log(
    isSystemNotice(msg({ localType: 1, isSend: false, parsedContent: '对方撤回了一条消息' })),
    '仅凭正文也能认出撤回提示'
  )

  const own = [
    msg({ serverId: 'a1', isSend: true, parsedContent: '自动消息发送测试' }),
    notice({ parsedContent: '你撤回了一条消息' })
  ]
  const r1 = applyRecallNotices(own)
  log(
    r1.length === 1 && r1[0].localType === 10000,
    '自己撤回：上一条我方气泡被摘掉',
    'left=' + r1.length
  )

  const peer = [
    msg({ serverId: 'b1', isSend: false, senderUsername: 'wxid_x', parsedContent: '在吗' }),
    notice({ isSend: false, senderUsername: 'wxid_x', parsedContent: '「张三」撤回了一条消息' })
  ]
  const r2 = applyRecallNotices(peer)
  log(r2.length === 1, '对方撤回：上一条对方气泡被摘掉', 'left=' + r2.length)

  const otherPeer = [
    msg({ serverId: 'c1', isSend: false, senderUsername: 'wxid_y', parsedContent: '不是他撤回的' }),
    notice({ isSend: false, senderUsername: 'wxid_x', parsedContent: '「张三」撤回了一条消息' })
  ]
  log(applyRecallNotices(otherPeer).length === 2, '别人的消息不会被别人的撤回提示带走')

  const noTarget = [notice({ parsedContent: '你撤回了一条消息' })]
  log(applyRecallNotices(noTarget).length === 1, '没有可撤回的消息时保持原样')

  const mixed = [
    msg({ serverId: 'd1', isSend: true, parsedContent: '一' }),
    msg({ serverId: 'd2', isSend: false, senderUsername: 'wxid_x', parsedContent: '二' }),
    notice({ isSend: true, parsedContent: '你撤回了一条消息' })
  ]
  const r3 = applyRecallNotices(mixed)
  log(r3.length === 2 && r3[0].serverId === 'd2', '只摘同侧的那一条，不碰对方消息')

  const viaMerge = mergeIncoming(
    [msg({ serverId: 'e1', isSend: true, parsedContent: '待撤回' })],
    [notice({ isSend: true, parsedContent: '你撤回了一条消息' })]
  )
  log(
    viaMerge.messages.length === 1,
    '增量合并时同样会应用撤回过滤',
    'left=' + viaMerge.messages.length
  )
}

console.log(failed === 0 ? '\n全部通过 ✅' : '\n' + failed + ' 项未通过 ❌')
process.exit(failed === 0 ? 0 : 1)

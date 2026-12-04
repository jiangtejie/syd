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

console.log('\n[7] 撤回：气泡保留并打标，提示行被吸收')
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
    r1.length === 1 && r1[0].serverId === 'a1' && r1[0].recalled === true,
    '自己撤回：保留我方气泡并打 recalled 标记',
    'left=' + r1.length
  )
  log(r1[0]?.recalledNote === '你撤回了一条消息', '标记里带上提示原文，角标可据此说明')

  const peer = [
    msg({ serverId: 'b1', isSend: false, senderUsername: 'wxid_x', parsedContent: '在吗' }),
    notice({ isSend: false, senderUsername: 'wxid_x', parsedContent: '「张三」撤回了一条消息' })
  ]
  const r2 = applyRecallNotices(peer)
  log(
    r2.length === 1 && r2[0].serverId === 'b1' && r2[0].recalled === true,
    '对方撤回：保留对方气泡并打标',
    'left=' + r2.length
  )

  const otherPeer = [
    msg({ serverId: 'c1', isSend: false, senderUsername: 'wxid_y', parsedContent: '不是他撤回的' }),
    notice({ isSend: false, senderUsername: 'wxid_x', parsedContent: '「张三」撤回了一条消息' })
  ]
  const r0 = applyRecallNotices(otherPeer)
  log(r0.length === 2 && !r0[0].recalled, '别人的消息不会被别人的撤回提示打标')

  const noTarget = [notice({ parsedContent: '你撤回了一条消息' })]
  const rn = applyRecallNotices(noTarget)
  log(rn.length === 1 && rn[0].localType === 10000, '找不到归属时保留提示行（唯一的时间线证据）')

  const mixed = [
    msg({ serverId: 'd1', isSend: true, parsedContent: '一' }),
    msg({ serverId: 'd2', isSend: false, senderUsername: 'wxid_x', parsedContent: '二' }),
    notice({ isSend: true, parsedContent: '你撤回了一条消息' })
  ]
  const r3 = applyRecallNotices(mixed)
  log(
    r3.length === 2 && r3[0].serverId === 'd1' && r3[0].recalled === true && !r3[1].recalled,
    '只标同侧的那一条，不碰对方消息'
  )

  const viaMerge = mergeIncoming(
    [msg({ serverId: 'e1', isSend: true, parsedContent: '待撤回' })],
    [notice({ isSend: true, parsedContent: '你撤回了一条消息' })]
  )
  log(
    viaMerge.messages.length === 1 && viaMerge.messages[0].recalled === true,
    '增量合并时同样会应用撤回标记',
    'left=' + viaMerge.messages.length
  )

  // 幂等：同一批数据再过一遍，不会重复打标或丢消息
  const again = applyRecallNotices(r1)
  log(again.length === 1 && again[0].recalled === true, '重复应用是幂等的')
}

console.log('\n[8] 撤回的边界：群昵称、时间闸、认不出就不动')
{
  const base = 1700000000000
  const notice = (over) =>
    msg({
      serverId: 'sys9',
      localType: 10000,
      isSend: false,
      parsedContent: '「张三」撤回了一条消息',
      createTime: base,
      ...over
    })
  const peerMsg = (over) =>
    msg({
      serverId: 'p1',
      isSend: false,
      senderNickname: '张三',
      parsedContent: '在吗',
      createTime: base - 60000,
      ...over
    })

  const hit = applyRecallNotices([peerMsg(), notice({})])
  log(hit.length === 1 && hit[0].recalled === true, '群昵称对得上 → 标记并吸收提示')

  const miss = applyRecallNotices([peerMsg({ senderNickname: '李四' }), notice({})])
  log(miss.length === 2 && !miss[0].recalled, '昵称对不上 → 不动，保留提示行')

  const old = applyRecallNotices([peerMsg({ createTime: base - 30 * 60000 }), notice({})])
  log(old.length === 2, '超过 10 分钟的旧消息 → 不误标')

  const noWho = applyRecallNotices([peerMsg({ senderNickname: '' }), notice({})])
  log(noWho.length === 2, '没有 senderUsername 也没有昵称 → 不动')

  const ownOld = applyRecallNotices([
    msg({ serverId: 'o1', isSend: true, parsedContent: '很久以前', createTime: base - 30 * 60000 }),
    notice({ parsedContent: '你撤回了一条消息' })
  ])
  log(ownOld.length === 2, '自己的旧消息被撤回 → 保留提示，不误标')
}

console.log(failed === 0 ? '\n全部通过 ✅' : '\n' + failed + ' 项未通过 ❌')
process.exit(failed === 0 ? 0 : 1)

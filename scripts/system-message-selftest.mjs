#!/usr/bin/env node
/**
 * 系统消息回显自检（sysmsgtemplate 模板还原 + 前缀剥离）：
 *   node --experimental-strip-types scripts/system-message-selftest.mjs
 *
 * 样本来自真实库：入群邀请消息以前回显成 "49839064426@chatroom:"。
 */
import { cleanSystemMessage } from '../src/main/services/wechat/content.ts'

let failed = 0
const log = (ok, name, detail) => {
  if (!ok) failed++
  console.log(`${ok ? '  ok  ' : ' FAIL '} ${name}${detail ? ' — ' + detail : ''}`)
}

const inviteWithNames =
  '49839064426@chatroom:\n<sysmsg type="sysmsgtemplate">\n\t<sysmsgtemplate>\n\t\t<content_template type="tmpl_type_profile">\n' +
  '\t\t\t<plain><![CDATA[]]></plain>\n' +
  '\t\t\t<template><![CDATA["$username$"邀请"$names$"加入了群聊]]></template>\n' +
  '\t\t\t<link_list>\n' +
  '\t\t\t\t<link name="username" type="link_profile"><memberlist><member><username><![CDATA[wxid_nrupl7ysmkuj22]]></username>' +
  '<nickname><![CDATA[牛志华-萍姐厨师长：15938132027]]></nickname></member></memberlist></link>\n' +
  '\t\t\t\t<link name="names" type="link_profile"><memberlist>' +
  '<member><username><![CDATA[wxid_7uj5cx82kdq922]]></username><nickname><![CDATA[7L.]]></nickname></member>' +
  '<member><username><![CDATA[wxid_pbqxbib0edbm12]]></username><nickname><![CDATA[x]]></nickname></member>' +
  '</memberlist><separator><![CDATA[、]]></separator></link>\n' +
  '\t\t\t</link_list>\n\t\t</content_template>\n\t</sysmsgtemplate>\n</sysmsg>\n'

const inviteYou =
  '49839064426@chatroom:\n<sysmsg type="sysmsgtemplate"><sysmsgtemplate><content_template type="tmpl_type_profile">' +
  '<plain><![CDATA[]]></plain><template><![CDATA["$username$"邀请你加入了群聊，群聊参与人还有：$others$]]></template>' +
  '<link_list><link name="username" type="link_profile"><memberlist><member><username><![CDATA[wxid_yhzh8qdzwkzj22]]></username>' +
  '<nickname><![CDATA[亚特物配客服-阿秋-17723585776]]></nickname></member></memberlist></link>' +
  '<link name="others" type="link_plain"><plain><![CDATA[小龙 จุ๊บ、亚特餐饮-赵一轹、贺玲]]></plain></link>' +
  '</link_list></content_template></sysmsgtemplate></sysmsg>'

const revoke =
  '<sysmsg type="revokemsg"><revokemsg><session>wxid_x</session><replacemsg><![CDATA["张三" 撤回了一条消息]]></replacemsg></revokemsg></sysmsg>'

console.log('\n[1] 入群邀请：模板 + 昵称还原')
{
  const out = cleanSystemMessage(inviteWithNames)
  log(!out.includes('@chatroom'), '不再回显群 id', out)
  log(out.includes('牛志华-萍姐厨师长：15938132027'), '模板里的 $username$ 被替换成昵称', out)
  log(out.includes('7L.、x'), '$names$ 用分隔符连接', out)
  log(out.includes('加入了群聊'), '模板其余文案保留', out)
}

console.log('\n[2] 邀请你入群 + $others$ 名单')
{
  const out = cleanSystemMessage(inviteYou)
  log(
    out.startsWith('"亚特物配客服-阿秋-17723585776"邀请你加入了群聊'),
    '前缀剥离且模板还原',
    out.slice(0, 60)
  )
  log(out.includes('小龙 จุ๊บ、亚特餐饮-赵一轹、贺玲'), '$others$ 用 plain 名单', out)
  log(!out.includes('$'), '没有残留占位符', out)
}

console.log('\n[3] 撤回等非模板系统消息')
{
  const out = cleanSystemMessage(revoke)
  log(out.includes('撤回了一条消息') && !out.includes('<'), '剥标签后保留提示文案', out)
  log(cleanSystemMessage('你撤回了一条消息') === '你撤回了一条消息', '纯文本系统消息原样保留')
}

console.log(failed === 0 ? '\n全部通过 ✅' : '\n' + failed + ' 项未通过 ❌')
process.exit(failed === 0 ? 0 : 1)

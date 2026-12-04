import { parseSnsXml, parseSnsRow } from '../src/main/services/wechat/snsParse.ts'
import { Isaac64 } from '../src/main/services/wechat/isaac64.ts'

const xml = `<SnsDataItem><TimelineObject>
  <id>14995901953048392311</id>
  <username>wxid_test</username>
  <createTime>1700000000</createTime>
  <contentDesc>新品到店 &amp; 活动</contentDesc>
  <ContentObject><type>3</type><title>活动</title><contentUrl>https://example.com/a</contentUrl><description>点开看看</description></ContentObject>
  <mediaList>
    <media>
      <url type="1" md5="abc" key="123" token="tok">http://example.com/a.jpg</url>
      <thumb type="1" token="tok">http://example.com/a_thumb.jpg</thumb>
      <size width="800" height="600" totalSize="1234"/>
    </media>
  </mediaList>
</TimelineObject><LocalExtraInfo>
  <tid>14995901953048392311</tid><nickname>测试作者</nickname>
  <like_user_list><user_comment><nickname>Alice</nickname></user_comment><user_comment><nickname>Bob</nickname></user_comment></like_user_list>
  <comment_user_list><user_comment><comment_id>9</comment_id><nickname>Carol</nickname><content>好看</content><ref_comment_id>8</ref_comment_id></user_comment></comment_user_list>
</LocalExtraInfo></SnsDataItem>`

const m = parseSnsXml(xml)
if (!m) throw new Error('parse returned null')
if (m.id !== '14995901953048392311') throw new Error('id')
if (m.createTime !== 1700000000) throw new Error('time')
if (m.content !== '新品到店 & 活动') throw new Error('content: ' + m.content)
if (m.media.length !== 1 || m.media[0].width !== 800 || m.media[0].kind !== 'image') throw new Error('media')
if (m.likes.length !== 2 || m.comments.length !== 1) throw new Error('likes/comments')
if (m.share?.title !== '活动') throw new Error('share')
if (m.nickname !== '测试作者') throw new Error('nickname')

const fallback = parseSnsRow({ tid: '42', content: xml })
if (!fallback || fallback.id !== '14995901953048392311') throw new Error('fallback')
if (parseSnsXml('not xml') !== null) throw new Error('invalid should be null')
// ISAAC64 与参考实现一致（seed=123 的前 12 字节）
const ks = new Isaac64('123').keystreamBE(12).toString('hex')
if (ks !== '7168c2f1072a4232913221fc') throw new Error('isaac64 keystream: ' + ks)
console.log('sns parser ok')

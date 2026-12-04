import type { SnsAnalysisResult } from '../../../shared/sns'
import { createAiProvider } from '../ai/provider'
import { listSnsMoments } from './snsService'

/**
 * 朋友圈只读分析：把当前客户最近 N 条动态的文本/计数交给已配置模型，
 * 产出「近期关注点 + 可跟进机会 + 建议互动」。
 *
 * 仅在用户点击「AI 分析」时调用；不自动、不定时、不写库。
 * 不把媒体 URL 发给模型，也不做敏感身份推断。
 */

const SYSTEM = [
  '你是私域客服的助理。只根据用户提供的朋友圈动态做客观总结。',
  '输出 3 段、总共不超过 220 字：',
  '1) 近期关注点：反复出现的主题、产品/价格/活动线索；',
  '2) 可跟进机会：适合私聊或评论的点，给出一句具体建议；',
  '3) 注意事项：信息不足或不应外推的地方。',
  '不要编造未出现的事实，不要做消费能力/健康/家庭等敏感推断，不要输出点赞/评论的自动化建议。'
].join('\n')

export async function analyzeSnsMoments(
  wxid: string,
  username: string,
  limit = 20
): Promise<SnsAnalysisResult> {
  let provider: ReturnType<typeof createAiProvider> = null
  try {
    provider = createAiProvider('sns-analyze')
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : 'AI 配置读取失败' }
  }
  if (!provider) return { ok: false, error: '未启用 AI 或未配置模型，请先到设置配置 AI 通道' }

  const res = listSnsMoments(wxid, { username, limit: Math.min(Math.max(limit, 1), 30) })
  if (!res.ok) return { ok: false, error: res.error || '朋友圈读取失败' }
  const moments = res.moments ?? []
  if (moments.length === 0) {
    return { ok: false, error: '本机没有缓存到该客户的朋友圈，无法分析' }
  }

  const clip = (t: string, n: number): string => (t.length > n ? t.slice(0, n) + '…' : t)
  const lines = moments.map((m, i) => {
    const images = m.media.filter((x) => x.kind === 'image').length
    const videos = m.media.filter((x) => x.kind === 'video').length
    const body =
      m.content ||
      (m.share ? `[分享] ${m.share.title}` : m.media.length > 0 ? '[图片/视频]' : '[空]')
    const d = new Date(m.createTime * 1000)
    const time = Number.isNaN(d.getTime())
      ? ''
      : `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
    return `${i + 1}. ${time} ${clip(body, 180)}（图片${images}/视频${videos}，赞${m.likes.length}，评${m.comments.length}）`
  })
  const user = `某客户最近 ${moments.length} 条朋友圈：\n${lines.join('\n')}`

  try {
    const text = await provider.complete(SYSTEM, user, { maxTokens: 500 })
    const out = String(text || '').trim()
    if (!out) return { ok: false, error: '模型没有返回内容' }
    return { ok: true, text: out }
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : 'AI 分析失败' }
  }
}

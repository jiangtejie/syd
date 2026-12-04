import { ipcMain } from 'electron'
import type { AiGenOptions, ChatMessage } from '../../shared/types'
import { generateSuggestions } from '../services/ai/suggest'
import { understandImage } from '../services/ai/imageUnderstand'
import { listRemoteModels, readProviderConfig, testAiConnection } from '../services/ai/provider'
import { createLogger } from '../services/logging'
import { aiRunSummary } from '../db/repos/aiRunRepo'

const aiLog = createLogger('ai')

/**
 * AI 建议生成 IPC（T7）。
 * cs:ai:generateReply(wxid, sessionId, sessionName, messages, opts) → Result<{ candidates, llm, error? }>
 * 消息上下文由渲染端传入；wxid/sessionId 供 Agent 增强读取本地事实（群问题/团队名单，全只读）。
 * 未启用/未配置通道时 candidates 为空且 error 携带引导文案。
 * cs:ai:test({ baseUrl?, apiKey?, model? }) → 用传入/已保存参数测试 OpenAI 兼容通道连通性
 */
export function registerAiHandlers(): void {
  // 聊天图片右键「AI 识别图片内容」：本地 OCR + 前后会话上下文 → 文本模型生成三段解释
  ipcMain.handle(
    'cs:ai:understandImage',
    async (_e, opts: { wxid: string; sessionId: string; imageMd5: string }) => {
      try {
        return await understandImage(opts)
      } catch (e) {
        aiLog.error('understandImage failed', e)
        return { ok: false, error: e instanceof Error ? e.message : String(e) }
      }
    }
  )

  ipcMain.handle(
    'cs:ai:generateReply',
    async (
      _e,
      wxid: string,
      sessionId: string,
      sessionName: string,
      messages: ChatMessage[],
      opts?: AiGenOptions
    ) => {
      try {
        const list = Array.isArray(messages) ? messages : []
        const res = await generateSuggestions(
          wxid ?? '',
          sessionId ?? '',
          sessionName ?? '',
          list,
          opts ?? {}
        )
        return {
          ok: true,
          candidates: res.candidates,
          llm: res.llm,
          error: res.error,
          toolsUsed: res.toolsUsed
        } as const
      } catch (e) {
        aiLog.error('generateReply failed', e)
        return {
          ok: false,
          error: e instanceof Error ? e.message : '生成建议失败'
        } as const
      }
    }
  )

  ipcMain.handle(
    'cs:ai:test',
    async (
      _e,
      input?: { baseUrl?: string; apiKey?: string; model?: string; timeoutMs?: number }
    ) => {
      // 未显式传参的字段回落到已保存配置（设置页未保存先测试时传当前表单值）
      const saved = readProviderConfig()
      const merged = { ...saved, ...(input ?? {}) }
      const res = await testAiConnection(merged, input?.timeoutMs)
      return res.ok
        ? { ok: true as const, latencyMs: res.latencyMs }
        : { ok: false as const, error: res.error }
    }
  )

  /**
   * AI 运行与成本汇总（近 N 天，落库）。
   * 与 cs:wb:reliability 的区别：那张卡是内存态、重启清零、只覆盖工作台；
   * 这里是**所有模块**每次真实调用的记录（含后台的群问题提取与数字员工值班）。
   */
  ipcMain.handle('cs:ai:runSummary', async (_e, days?: number) => {
    try {
      return { ok: true as const, summary: aiRunSummary(Number(days) || 7) }
    } catch (e) {
      return { ok: false as const, error: e instanceof Error ? e.message : '读取失败' }
    }
  })

  ipcMain.handle(
    'cs:ai:models',
    async (_e, input?: { baseUrl?: string; apiKey?: string; timeoutMs?: number }) => {
      const saved = readProviderConfig()
      const merged = { ...saved, ...(input ?? {}) }
      return listRemoteModels(merged.baseUrl, merged.apiKey, input?.timeoutMs)
    }
  )
}

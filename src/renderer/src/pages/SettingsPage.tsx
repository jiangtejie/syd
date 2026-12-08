import { useEffect, useMemo, useState } from 'react'
import type { SendOverview, SendStatusInfo, UiaCapability } from '../../../shared/types'
import { APP_NAME } from '../../../shared/appInfo'
import WechatKeySection from '../components/settings/WechatKeySection'
import CryptoCenterSection from '../components/settings/CryptoCenterSection'
import AgentSettingsSection from '../components/settings/AgentSettingsSection'
import { agentFormDirty } from '../components/settings/agentDirty'
import WorkbenchApprovalSection from '../components/settings/WorkbenchApprovalSection'
import WorkbenchMemoSection from '../components/settings/WorkbenchMemoSection'
import WorkbenchReliabilitySection from '../components/settings/WorkbenchReliabilitySection'
import AiRunPanel from '../components/settings/AiRunPanel'
import { FeishuNotifySection } from '../components/settings/FeishuNotifySection'
import WorkbenchSkillsSection from '../components/settings/WorkbenchSkillsSection'
import { LogSection } from '../components/settings/LogSection'
import { FieldRow, SettingsCard, StatusPill, SwitchRow } from '../components/settings/ui'
import { SettingsQueryContext } from '../components/settings/searchContext'
import { toast } from '../stores/toast'
import { confirmAsk } from '../stores/confirmDialog'
import { setIssueAlertPref } from '../lib/issueAlert'
import { readThemeMode, setThemeMode } from '../lib/appearance'
import type { ThemeMode } from '../../../shared/theme'
import './settings.css'

/**
 * 设置页：微信数据与密钥 / AI 通道 / 发送频控 / 注入开关 / 熔断复位。
 * 配置真实读写主进程 app_config（cs:config），保存即生效。
 */

interface FormState {
  'ai.enabled': string
  'ai.provider': string
  'ai.baseUrl': string
  'ai.apiKey': string
  'ai.model': string
  'send.dailyLimit': string
  'send.humanizeDelay': string
  'send.sessionBurstWindowSec': string
  'send.dupMaxSessions': string
  'inject.enabled': string
  'notify.enabled': string
  'lark.appId': string
  'lark.appSecret': string
}

/** AI 通道预设（OpenAI 兼容 chat/completions）：仅预置官方接口地址；模型名不预置，通过「获取模型」拉取或手动填写 */
interface AiPreset {
  id: string
  label: string
  baseUrl: string
}

const AI_PRESETS: AiPreset[] = [
  {
    id: 'openai',
    label: 'OpenAI',
    baseUrl: 'https://api.openai.com/v1'
  },
  {
    id: 'deepseek',
    label: 'DeepSeek（深度求索）',
    baseUrl: 'https://api.deepseek.com/v1'
  },
  {
    id: 'dashscope',
    label: '阿里云百炼（通义千问）',
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1'
  },
  {
    id: 'zhipu',
    label: '智谱 AI（GLM）',
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4'
  },
  {
    id: 'moonshot',
    label: 'Moonshot（Kimi）',
    baseUrl: 'https://api.moonshot.cn/v1'
  },
  {
    id: 'siliconflow',
    label: '硅基流动 SiliconFlow',
    baseUrl: 'https://api.siliconflow.cn/v1'
  },
  {
    id: 'volcengine',
    label: '火山方舟（豆包）',
    baseUrl: 'https://ark.cn-beijing.volces.com/api/v3'
  },
  {
    id: 'ollama',
    label: 'Ollama（本地）',
    baseUrl: 'http://localhost:11434/v1'
  },
  {
    id: 'custom',
    label: '自定义（OpenAI 兼容）',
    baseUrl: ''
  }
]

const DEFAULTS: FormState = {
  'ai.enabled': '0',
  'ai.provider': 'openai',
  'ai.baseUrl': 'https://api.openai.com/v1',
  'ai.apiKey': '',
  'ai.model': '',
  'send.dailyLimit': '200',
  'send.humanizeDelay': '1',
  'send.sessionBurstWindowSec': '90',
  'send.dupMaxSessions': '20',
  'inject.enabled': '1',
  'notify.enabled': '1',
  'lark.appId': '',
  'lark.appSecret': ''
}

const configApi = window.api?.cs?.config
const replyApi = window.api?.cs?.reply
const appApi = window.api?.cs?.app
const aiApi = window.api?.cs?.ai

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`
  return `${(n / 1024 / 1024 / 1024).toFixed(2)} GB`
}

/** 新问题提示音开关(设置 → 偏好与数据 → 通用;配置 monitor.alertSound,默认开) */
function IssueSoundRow(): React.JSX.Element {
  const [on, setOn] = useState(true)
  useEffect(() => {
    let alive = true
    window.api?.cs?.config
      ?.getAll()
      .then((all) => {
        if (alive) setOn((all['monitor.alertSound'] ?? '1') !== '0')
      })
      .catch(() => undefined)
    return () => {
      alive = false
    }
  }, [])
  const change = (v: boolean): void => {
    setOn(v)
    setIssueAlertPref(v)
    void window.api?.cs?.config?.set('monitor.alertSound', v ? '1' : '0')
    toast.success(v ? '已开启新问题提示音' : '已关闭新问题提示音')
  }
  return (
    <SwitchRow
      label="新问题提示音"
      desc="后台巡检/分析发现新问题(新增条数>0)时播放提示音;在任意页面、窗口聚焦与否均生效。"
      checked={on}
      onChange={change}
    />
  )
}

/** 设置页 Tab 板块 */
type SettingsTab = 'wechat' | 'ai' | 'send' | 'other' | 'logs'

const SETTINGS_TAB_META: Array<{ key: SettingsTab; label: string; desc: string }> = [
  { key: 'wechat', label: '微信', desc: '账号、密钥与媒体' },
  { key: 'ai', label: '智能体', desc: '模型、人设与工具' },
  { key: 'send', label: '发送', desc: '开关与频控' },
  { key: 'other', label: '通用', desc: '通知、外观与存储' },
  { key: 'logs', label: '日志', desc: '运行诊断与成本' }
]

/**
 * 设置主题索引：把"用户脑子里的词"映射到板块 + 一句人话标题。
 *
 * 为什么需要它：卡片只在当前板块渲染，输入框单独过滤当前板块时，
 * 用户搜"飞书"却停在「微信」板块会以为没有这个设置。命中主题时列出"跳到"，一步到位。
 * 关键词表是手维护的，加设置项时顺手补一行即可。
 */
const SETTINGS_TOPICS: Array<{ tab: SettingsTab; label: string; kw: string[] }> = [
  {
    tab: 'wechat',
    label: '密钥与账号',
    kw: ['密钥', '数据库', '账号', '连接', '目录', 'key', 'db']
  },
  { tab: 'wechat', label: '媒体与转写', kw: ['媒体', '转写', '语音', 'ffmpeg', '视频'] },
  { tab: 'wechat', label: '体检与修复', kw: ['体检', '修复', '诊断', '健康'] },
  { tab: 'ai', label: '模型通道', kw: ['模型', 'api', 'baseurl', '通道', 'token'] },
  { tab: 'ai', label: '人设', kw: ['人设', '提示词', '角色', 'persona'] },
  { tab: 'ai', label: '运营备忘', kw: ['备忘', '记忆', 'memo'] },
  { tab: 'ai', label: '工具审批', kw: ['工具', '审批', '权限', 'tool'] },
  { tab: 'send', label: '发送开关与频控', kw: ['发送', '频控', '上限', '频率', '熔断', '延迟'] },
  { tab: 'send', label: '置顶与 UIA', kw: ['置顶', 'uia', '探测', '焦点'] },
  { tab: 'send', label: '发送质量', kw: ['质量', '校验', '成功率'] },
  { tab: 'other', label: '通知与飞书', kw: ['通知', '桌面', '飞书', '提醒'] },
  { tab: 'other', label: '外观与启动', kw: ['外观', '主题', '浅色', '深色', '启动'] },
  { tab: 'other', label: '存储与缓存', kw: ['存储', '缓存', '清理', '占用'] },
  { tab: 'other', label: '监控与索引', kw: ['监控', '索引', '搜索', '重建'] },
  { tab: 'logs', label: '运行与成本', kw: ['成本', '运行', 'token', '调用'] },
  { tab: 'logs', label: '日志', kw: ['日志', 'log', '文件'] }
]

function SettingsTabIcon({ tab }: { tab: SettingsTab }): React.JSX.Element {
  if (tab === 'wechat') {
    return (
      <svg
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.7"
        aria-hidden="true"
      >
        <path d="M9.5 14.5 14.5 9.5" strokeLinecap="round" />
        <path d="M8 12.5 6 14.5a3.2 3.2 0 0 0 4.5 4.5l2-2" strokeLinecap="round" />
        <path d="m16 11.5 2-2A3.2 3.2 0 0 0 13.5 5l-2 2" strokeLinecap="round" />
      </svg>
    )
  }
  if (tab === 'ai') {
    return (
      <svg
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.7"
        aria-hidden="true"
      >
        <path
          d="M12 3.5 13.7 9l5.3 1.7-5.3 1.7L12 18l-1.7-5.6L5 10.7 10.3 9 12 3.5z"
          strokeLinejoin="round"
        />
      </svg>
    )
  }
  if (tab === 'send') {
    return (
      <svg
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.7"
        aria-hidden="true"
      >
        <path d="M20 4 4 10.5l6 2.5 2.5 6L20 4z" strokeLinejoin="round" />
        <path d="m10 13 4.5-4.5" strokeLinecap="round" />
      </svg>
    )
  }
  if (tab === 'other') {
    return (
      <svg
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.7"
        aria-hidden="true"
      >
        <path d="M5 7h9M18 7h1M5 12h3M12 12h7M5 17h8M17 17h2" strokeLinecap="round" />
        <circle cx="16" cy="7" r="1.6" />
        <circle cx="10" cy="12" r="1.6" />
        <circle cx="15" cy="17" r="1.6" />
      </svg>
    )
  }
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden="true">
      <rect x="4" y="5" width="16" height="14" rx="2" />
      <path d="m8 10 2.5 2L8 14M13 14h3" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

const SETTINGS_TAB_KEYS: readonly SettingsTab[] = ['wechat', 'ai', 'send', 'other', 'logs']
/** 记住上次所选 Tab（localStorage，首次进入默认「微信数据」） */
const SETTINGS_TAB_KEY = 'cs.settingsTab'

type AiPane = 'channel' | 'persona' | 'memo' | 'skills' | 'approval'
type OtherPane = 'notify' | 'feishu' | 'push' | 'appearance' | 'storage' | 'index'
type LogsPane = 'cost' | 'logs'

/** 设置卡横向页签：与微信板块同一套视觉，复用给智能体/通用/日志 */
function PaneTabs<T extends string>({
  tabs,
  value,
  onChange,
  label
}: {
  tabs: Array<[T, string]>
  value: T
  onChange: (v: T) => void
  label: string
}): React.JSX.Element {
  return (
    <div className="set-pane-tabs" role="tablist" aria-label={label}>
      {tabs.map(([id, text]) => (
        <button
          key={id}
          type="button"
          role="tab"
          aria-selected={value === id}
          className={`set-pane-tab${value === id ? ' is-on' : ''}`}
          onClick={() => onChange(id)}
        >
          {text}
        </button>
      ))}
    </div>
  )
}

/**
 * 失败原因的显示名。
 *
 * send_log 里的失败原因存的是「稳定错误码 · 中文提示」，看板按 code 归并——所以这里要能把
 * code 翻成人话。**只做显示**：未知 code 原样显示（比猜一个错的解释好），老记录的整串中文
 * 失败原因也会原样透出。
 */
const REASON_LABELS: Record<string, string> = {
  VERIFY_MISSING: '已发出，但库里没有新消息',
  VERIFY_UNMATCHED: '已发出，但内容未逐字匹配',
  VERIFY_UNAVAILABLE: '无法校验（库读不出来 / 没拍成水位）',
  BODY_NOT_IN_INPUT: '正文没能进到输入框',
  ATTACHMENT_MISSING: '图片/文件没能粘进输入框',
  WRONG_CHAT: '打开的不是目标会话',
  SEARCH_ROW_MISSING: '搜索结果里没找到该会话',
  SEARCH_BOX_UNAVAILABLE: '微信搜索框打不开',
  WINDOW_COVERED: '微信窗口被别的窗口盖住',
  FOCUS_FAILED: '微信窗口没拿到前台焦点',
  FOCUS_STOLEN: '发送过程中焦点被抢',
  MOUSE_STOLEN: '发送过程中鼠标被移走',
  CLIPBOARD_BUSY: '系统剪贴板被占用',
  OCR_MISSING: '系统缺中文 OCR 组件',
  OCR_FAILED: '截图识别失败',
  SCREENSHOT_FAILED: '窗口截图失败',
  MULTI_INSTANCE: '检测到多个微信实例',
  WINDOW_NOT_FOUND: '没找到微信窗口',
  USER_ACTIVE: '检测到你正在操作，已让路',
  WORKSTATION_LOCKED: '电脑已锁屏',
  LOCKED_BY_PEER: '另一个实例正在发送',
  SCRIPT_ERROR: '注入脚本异常',
  TIMEOUT: '注入超时',
  STATE_UNKNOWN: '发送状态未知',
  FILE_MISSING: '待发送的文件不存在'
}

function reasonLabel(reason: string): string {
  return REASON_LABELS[reason] ?? reason
}

function SettingsPage(): React.JSX.Element {
  /** 外观主题：真源在 lib/appearance（localStorage），这里留一份 state 只为了让按钮选中态刷新 */
  const [themeMode, setThemeModeState] = useState<ThemeMode>(() => readThemeMode())
  const [tab, setTab] = useState<SettingsTab>(() => {
    const saved = localStorage.getItem(SETTINGS_TAB_KEY)
    // 旧版把「工作台」单列一个 tab；现在并入智能体，读到旧值时直接落到 ai
    const normalized = saved === 'workbench' ? 'ai' : saved
    return (SETTINGS_TAB_KEYS as readonly string[]).includes(normalized as string)
      ? (normalized as SettingsTab)
      : 'wechat'
  })
  /** 微信板块内部用横向页签收敛三张卡，避免纵向滚动 */
  const [wechatPane, setWechatPane] = useState<'connect' | 'media' | 'diag'>('connect')
  const [aiPane, setAiPane] = useState<AiPane>('channel')
  const [otherPane, setOtherPane] = useState<OtherPane>('notify')
  const [logsPane, setLogsPane] = useState<LogsPane>('cost')
  const [form, setForm] = useState<FormState>(DEFAULTS)
  const [loaded, setLoaded] = useState(false)
  const [savedTip, setSavedTip] = useState('')
  const [sendStatus, setSendStatus] = useState<SendStatusInfo | null>(null)
  const [sendOverview, setSendOverview] = useState<SendOverview | null>(null)
  const [uiaCap, setUiaCap] = useState<UiaCapability | null>(null)
  /** 设置项搜索：过滤当前板块的卡片（标题/说明），同时收窄左侧板块列表 */
  const [settingsQuery, setSettingsQuery] = useState('')

  /** 跨板块主题命中：搜"飞书"时提示去「通用」板块，而不是在当前板块空手而归 */
  const topicHits = useMemo(() => {
    const q = settingsQuery.trim().toLowerCase()
    if (!q) return []
    return SETTINGS_TOPICS.filter((t) => t.kw.some((k) => k.includes(q) || q.includes(k))).slice(
      0,
      6
    )
  }, [settingsQuery])
  const [aiTesting, setAiTesting] = useState(false)
  /** AI 运行与成本的范围：'run'=本次运行(内存态) / 数字=近 N 天(落库) */
  const [aiCostScope, setAiCostScope] = useState<'run' | 1 | 7 | 30>(7)
  const [aiTestRes, setAiTestRes] = useState<{
    ok: boolean
    latencyMs?: number
    error?: string
  } | null>(null)
  const [aiModelsLoading, setAiModelsLoading] = useState(false)
  const [aiModels, setAiModels] = useState<string[]>([])
  const [aiModelsMsg, setAiModelsMsg] = useState<{ ok: boolean; text: string } | null>(null)
  /** true 时模型名称为自由文本输入（自定义/手动填模型）；false 为下拉选择 */
  const [modelFree, setModelFree] = useState(false)
  const [cacheEffective, setCacheEffective] = useState<{
    path: string
    defaultPath: string
    isDefault: boolean
  } | null>(null)
  const [autoLaunch, setAutoLaunch] = useState(false)
  const [dataStats, setDataStats] = useState<{ dbBytes: number; cacheBytes: number } | null>(null)
  const [clearArmed, setClearArmed] = useState(false)
  const [version, setVersion] = useState('')
  // 问题监控口径(小时):积压超时 / 跟进超时
  // 静默收尾阈值(小时；0 = 关闭该策略)
  const [autoCloseHours, setAutoCloseHours] = useState(72)
  // 后台自动增量分析(全部活跃群,不限于当前打开的群;默认开)
  const [autoScanIssue, setAutoScanIssue] = useState(true)
  // 分析范围：仅群聊（默认）/ 群聊 + 单聊
  const [scopeAll, setScopeAll] = useState(false)
  // 历史检索索引（设置页只读展示 + 重建；账号取密钥库里的当前有效账号）
  const [searchIdx, setSearchIdx] = useState<{
    enabled: boolean
    messages: number
    sessions: number
    lastTs: number
    pending: number
  } | null>(null)
  const [searchAccount, setSearchAccount] = useState<string | null>(null)
  const [searchIndexEnabled, setSearchIndexEnabled] = useState(true)
  const [searchRebuilding, setSearchRebuilding] = useState(false)
  // 智能体发送微信消息:总开关与逐次审批(默认均开)
  const [agentSendEnabled, setAgentSendEnabled] = useState(true)

  /** 历史检索索引：取当前账号并读一次状态（重建后也用它刷新） */
  const refreshSearchStatus = async (wxid: string): Promise<void> => {
    const r = await window.api?.cs?.search?.status?.(wxid).catch(() => null)
    if (r?.ok && r.status) setSearchIdx(r.status)
  }

  useEffect(() => {
    let alive = true
    void (async () => {
      const rows = await window.api?.cs?.keyStore?.list?.().catch(() => null)
      const cur = rows?.find((r) => r.status === 'valid') ?? rows?.[0]
      if (!alive || !cur?.wxid) return
      setSearchAccount(cur.wxid)
      await refreshSearchStatus(cur.wxid)
    })()
    return () => {
      alive = false
    }
    // 仅首次挂载读一次；重建后由按钮自己刷新
  }, [])

  const rebuildSearch = async (): Promise<void> => {
    if (!searchAccount) return
    setSearchRebuilding(true)
    try {
      const r = await window.api?.cs?.search?.rebuild(searchAccount)
      if (!r?.ok) {
        toast.error(r?.error || '重建失败')
        return
      }
      toast.success(`已清空 ${r.removed ?? 0} 条，正在后台重建`)
      await refreshSearchStatus(searchAccount)
    } finally {
      setSearchRebuilding(false)
    }
  }

  const fmtIndexTs = (ms: number): string => {
    if (!ms) return '—'
    const d = new Date(ms)
    const pad = (n: number): string => String(n).padStart(2, '0')
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
  }

  /** 刷新缓存目录状态（生效目录/默认目录；effect 与路径变更共用） */
  const refreshCachePath = async (): Promise<void> => {
    const r = await configApi?.cachePath().catch(() => null)
    if (r?.ok && r.path && r.defaultPath) {
      setCacheEffective({ path: r.path, defaultPath: r.defaultPath, isDefault: !!r.isDefault })
    }
  }

  /** 刷新本地库/缓存占用统计（effect 与清理缓存后共用） */
  const refreshDataStats = async (): Promise<void> => {
    const r = await appApi?.dataStats().catch(() => null)
    if (r?.ok && r.dbBytes !== undefined && r.cacheBytes !== undefined) {
      setDataStats({ dbBytes: r.dbBytes, cacheBytes: r.cacheBytes })
    }
  }

  /** 近 7 天发送质量：闭环校验通过率 + 失败原因 Top（来自 send_log 审计） */
  const refreshSendOverview = async (): Promise<void> => {
    const r = await replyApi?.overview().catch(() => null)
    if (r?.ok && r.data) setSendOverview(r.data)
  }

  useEffect(() => {
    void configApi?.getAll().then((cfg) => {
      setForm((prev) => {
        const next = { ...prev }
        for (const k of Object.keys(next) as Array<keyof FormState>) {
          if (cfg[k] !== undefined && cfg[k] !== '') next[k] = cfg[k]
        }
        // 旧配置没有 ai.provider 时按已存 baseUrl 反推通道，避免下拉与地址不一致
        if (cfg['ai.provider'] === undefined && cfg['ai.baseUrl']) {
          const saved = cfg['ai.baseUrl'].trim().replace(/\/+$/, '')
          const hit = AI_PRESETS.find((p) => p.baseUrl === saved)
          if (hit) next['ai.provider'] = hit.id
        }
        return next
      })
      // 自动收尾允许 0（=关闭），0 是合法值
      const acRaw = Number(cfg['monitor.autoCloseHours'])
      setAutoCloseHours(
        cfg['monitor.autoCloseHours'] !== undefined && Number.isFinite(acRaw) && acRaw >= 0
          ? Math.floor(acRaw)
          : 72
      )
      setAutoScanIssue(cfg['issue.autoScan.enabled'] !== '0')
      setScopeAll(cfg['monitor.scope'] === 'all')
      setAgentSendEnabled(cfg['send.agentEnabled'] !== '0')
      setSearchIndexEnabled(cfg['search.enabled'] !== '0')
      setLoaded(true)
    })
    void replyApi
      ?.getSendStatus()
      .then(setSendStatus)
      .catch(() => undefined)
    void replyApi
      ?.overview()
      .then((r) => {
        if (r?.ok && r.data) setSendOverview(r.data)
      })
      .catch(() => undefined)
    void window.api?.cs?.wx
      ?.uiaState()
      .then((r) => setUiaCap(r?.capability ?? null))
      .catch(() => undefined)
    // eslint-disable-next-line react-hooks/set-state-in-effect -- 挂载时一次性刷新缓存目录展示（异步回调后 setState）
    void refreshCachePath()
    void appApi?.getAutoLaunch().then((r) => setAutoLaunch(!!r?.enabled))
    void appApi?.info().then((r) => setVersion(r?.version ?? ''))
    void refreshDataStats()
  }, [])

  /** 路径是否相同（忽略末尾分隔符与大小写，Windows 路径不区分大小写） */
  const samePath = (a: string, b: string): boolean =>
    a.replace(/\\+$/, '').toLowerCase() === b.replace(/\\+$/, '').toLowerCase()

  /** 应用缓存目录配置并刷新状态：对话框选完/恢复默认后即保存生效 */
  const applyCachePath = async (dir: string): Promise<void> => {
    const dir2 = dir.trim()
    // 恰好选回默认目录时归一化为空配置，保持「默认目录」展示
    const final = dir2 && cacheEffective && samePath(dir2, cacheEffective.defaultPath) ? '' : dir2
    if (cacheEffective && !cacheEffective.isDefault && samePath(final, cacheEffective.path)) return
    await configApi?.set('cache.path', final)
    await refreshCachePath()
    toast.success(final ? '缓存目录已更新' : '已恢复默认缓存目录')
  }

  /** 浏览：对话框从当前生效缓存目录定位（不存在时主进程向上回退） */
  const browseCachePath = async (): Promise<void> => {
    const r = await window.api?.cs?.dialog?.pickDirectory('选择数据缓存目录', cacheEffective?.path)
    if (r?.ok && r.path) void applyCachePath(r.path)
  }

  const resetCachePath = async (): Promise<void> => {
    await applyCachePath('')
  }

  /** 保存口径阈值(失焦/回车)：非法值回落默认并回填输入框；静默收尾允许 0(=关闭策略) */
  const saveThreshold = (
    key: 'monitor.autoCloseHours',
    value: number,
    fallback: number,
    apply: (v: number) => void
  ): void => {
    const min = key === 'monitor.autoCloseHours' ? 0 : 1
    if (!Number.isFinite(value) || value < min || value > 24 * 30) {
      apply(fallback)
      toast.error(
        min === 0 ? '请输入 0~720 之间的整数小时(0 = 关闭)' : '请输入 1~720 之间的整数小时'
      )
      return
    }
    void configApi?.set(key, String(Math.floor(value)))
    toast.success('口径已保存(监控与群问题面板即时生效)')
  }

  const toggleAutoLaunch = async (enabled: boolean): Promise<void> => {
    const r = await appApi?.setAutoLaunch(enabled).catch(() => null)
    setAutoLaunch(!!r?.enabled)
  }

  /** 清理缓存：两次点击确认（第一次进入确认态，3s 不点自动取消） */
  const clearCache = async (): Promise<void> => {
    if (!clearArmed) {
      setClearArmed(true)
      setTimeout(() => setClearArmed(false), 3000)
      return
    }
    setClearArmed(false)
    const r = await appApi?.clearCache().catch(() => null)
    if (r?.ok) {
      toast.success('缓存已清理')
      void refreshDataStats()
    } else {
      toast.error(r?.error || '清理失败')
    }
  }

  const patch = (key: keyof FormState, value: string): void => {
    setForm((prev) => ({ ...prev, [key]: value }))
  }

  /** 切换设置 Tab 并记忆选择（下次进入直接定位） */
  const switchTab = (key: SettingsTab): void => {
    const go = (): void => {
      setTab(key)
      try {
        localStorage.setItem(SETTINGS_TAB_KEY, key)
      } catch {
        /* localStorage 不可用（隐私模式等）时仅本次生效 */
      }
    }
    // 人设存在未保存修改时先确认,避免切换板块丢失编辑
    if (key !== tab && agentFormDirty()) {
      void confirmAsk({
        title: '切换设置板块',
        message: '智能体人设还有未保存的修改,切换板块将丢失。确定继续?',
        confirmText: '仍要切换'
      }).then((ok) => {
        if (ok) go()
      })
      return
    }
    go()
  }

  /** 保存反馈：统一在标题下方闪一下，替代每个卡片各自的「保存」按钮 */
  const flashSaved = (): void => {
    setSavedTip('已保存')
    window.setTimeout(() => setSavedTip(''), 1500)
  }

  /**
   * 开关 / 下拉：一次操作就是一次完整决定 → **立即落库**。
   * （此前同一张卡里开关要"保存"才生效、旁边开关却即时生效，用户无法预判。）
   */
  const setNow = (key: keyof FormState, value: string): void => {
    patch(key, value)
    if (!configApi || !loaded) return
    void configApi.set(key, value)
    flashSaved()
  }

  /**
   * 输入框：**失焦 / 回车落库**。
   * 不用 onChange 直写：半截输入（https://api.）不该被当成配置存进去。
   */
  const saveField = (key: keyof FormState, value: string): void => {
    patch(key, value)
    if (!configApi || !loaded) return
    void configApi.set(key, value)
    flashSaved()
  }

  /** 飞书凭证：失焦即存（告警推送与日报共用这一份机器人身份） */
  const saveLarkField = (key: 'lark.appId' | 'lark.appSecret', value: string): void => {
    patch(key, value)
    if (!configApi || !loaded) return
    void configApi.set(key, value)
    flashSaved()
  }

  /** UIA 能力：手动重探（写 1 字节后立刻回滚；发送不依赖它） */
  const probeUia = async (): Promise<void> => {
    const r = await window.api?.cs?.wx?.uiaProbe(true).catch(() => null)
    if (r?.ok && r.capability) {
      setUiaCap(r.capability)
      toast.success(
        r.capability.supported
          ? `UIA 可用（${r.capability.descendants} 个控件）`
          : 'UIA 不可用：本版客户端只暴露自绘表面（不影响发送）'
      )
      return
    }
    toast.error(r?.error || 'UIA 探测失败')
  }

  const resetCircuit = async (): Promise<void> => {
    await replyApi?.resetCircuit()
    const s = await replyApi?.getSendStatus().catch(() => null)
    setSendStatus(s ?? null)
    await refreshSendOverview()
  }

  /** 选择通道预设：仅自动填充官方接口地址（模型名不预置，留空待「获取模型」或手动填写） */
  const pickAiProvider = (id: string): void => {
    // 通道切换后清空上次拉取的模型列表与当前模型名，避免串入上一通道的值
    setAiModels([])
    setAiModelsMsg(null)
    // 自定义通道无预置地址 → 直接进入自由输入；其它通道用下拉选择
    setModelFree(id === 'custom')
    const preset = AI_PRESETS.find((p) => p.id === id)
    setNow('ai.provider', id)
    setNow('ai.model', '')
    setNow('ai.baseUrl', preset ? preset.baseUrl : '')
  }

  /** 用当前表单值（无需先保存）拉取该通道可用模型并列入下拉 */
  const fetchAiModels = async (): Promise<void> => {
    if (!aiApi) return
    setAiModelsLoading(true)
    setAiModelsMsg(null)
    try {
      const r = await aiApi.models({
        baseUrl: form['ai.baseUrl'].trim(),
        apiKey: form['ai.apiKey'].trim()
      })
      if (r?.ok && r.models && r.models.length > 0) {
        setAiModels(r.models)
        setModelFree(false)
        // 模型名空（自定义等未填）才自动选第一个；已填模型尊重用户手动输入，不覆盖
        const current = form['ai.model'].trim()
        if (!current || !r.models.includes(current)) patch('ai.model', r.models[0])
        setAiModelsMsg({
          ok: true,
          text: current
            ? `已获取 ${r.models.length} 个模型，保留当前填写（可下拉切换）`
            : `已获取 ${r.models.length} 个模型，默认选中第一个，可下拉切换`
        })
      } else {
        setAiModelsMsg({ ok: false, text: r?.error ?? '获取模型失败' })
      }
    } catch (e) {
      setAiModelsMsg({ ok: false, text: e instanceof Error ? e.message : '获取模型失败' })
    } finally {
      setAiModelsLoading(false)
    }
  }

  /** 用当前表单值（无需先保存）测试 OpenAI 兼容通道 */
  const testAi = async (): Promise<void> => {
    if (!aiApi) return
    setAiTesting(true)
    setAiTestRes(null)
    try {
      const r = await aiApi.test({
        baseUrl: form['ai.baseUrl'].trim(),
        apiKey: form['ai.apiKey'].trim(),
        model: form['ai.model'].trim()
      })
      setAiTestRes(r ?? { ok: false, error: '测试调用失败' })
    } catch (e) {
      setAiTestRes({ ok: false, error: e instanceof Error ? e.message : '测试调用失败' })
    } finally {
      setAiTesting(false)
    }
  }

  const boolVal = (v: string): boolean => v === '1' || v === 'true'
  const boolStr = (b: boolean): string => (b ? '1' : '0')

  // 模型下拉候选：远程获取模型 ∪ 当前已填值（保证已选项可见；不预置任何模型名）
  const modelCandidates = Array.from(
    new Set([...aiModels, form['ai.model']].filter((m) => typeof m === 'string' && m.trim() !== ''))
  ) as string[]

  // 发送质量卡片：只做展示，数值全部来自 send_log 聚合（没数据时显示破折号而不是 0%）
  const sendSent = sendOverview?.totals?.sent ?? 0
  const sendFailed = sendOverview?.totals?.failed ?? 0
  const sendBlocked = (sendOverview?.totals?.rejected ?? 0) + (sendOverview?.totals?.halted ?? 0)
  const sendRate = sendOverview?.verifiedRate ?? null
  const sendRateText = sendRate === null ? '—' : Math.round(sendRate * 100) + '%'
  const sendUnverifiedText =
    sendRate === null || sendSent === 0 ? '—' : String(Math.round(sendSent * (1 - sendRate)))
  const sendFailReasons = sendOverview?.failReasons ?? []
  const uiaCapText = uiaCap
    ? uiaCap.supported
      ? `可用（${uiaCap.descendants} 控件）`
      : '不可用'
    : '未检测'

  return (
    <div className="page-scroll">
      <h2 className="page-title">设置</h2>
      <div className="page-subtitle st-page-sub">
        配置只保存在本机，修改即时生效
        {savedTip && <span className="st-saved">{savedTip}</span>}
        {!loaded && '（加载中…）'}
      </div>

      <div className="st-search-row">
        <input
          className="ui-input st-search"
          placeholder="搜索设置项（如：密钥、频控、外观、日志）"
          value={settingsQuery}
          onChange={(e) => setSettingsQuery(e.target.value)}
        />
        {settingsQuery.trim() && (
          <span className="st-search-tip">
            正在过滤「{SETTINGS_TAB_META.find((x) => x.key === tab)?.label ?? ''}」板块 ·
            没看到结果就切换左侧板块
          </span>
        )}
      </div>

      {topicHits.length > 0 && (
        <div className="st-jump-row">
          <span className="st-jump-label">跳到</span>
          {topicHits.map((t) => {
            const tabLabel = SETTINGS_TAB_META.find((m) => m.key === t.tab)?.label ?? ''
            return (
              <button
                key={t.tab + t.label}
                type="button"
                className={`ui-chip is-sm st-jump-chip${tab === t.tab ? ' is-on' : ''}`}
                onClick={() => switchTab(t.tab)}
              >
                {tabLabel} · {t.label}
              </button>
            )
          })}
        </div>
      )}

      <SettingsQueryContext.Provider value={settingsQuery}>
        <div className="st-layout">
          <aside className="st-nav" role="tablist" aria-label="设置板块">
            {SETTINGS_TAB_META.filter(
              ({ key, label, desc }) =>
                key === tab ||
                !settingsQuery.trim() ||
                `${label} ${desc}`.toLowerCase().includes(settingsQuery.trim().toLowerCase())
            ).map(({ key, label, desc }) => (
              <button
                key={key}
                type="button"
                role="tab"
                aria-selected={tab === key}
                className={`st-nav-item${tab === key ? ' is-active' : ''}`}
                onClick={() => switchTab(key)}
              >
                <span className="st-nav-icon" aria-hidden="true">
                  <SettingsTabIcon tab={key} />
                </span>
                <span className="st-nav-text">
                  <b>{label}</b>
                  <em>{desc}</em>
                </span>
              </button>
            ))}
          </aside>

          <div className="st-content">
            {tab === 'logs' && (
              <div className="st-tab-panel">
                <div className="set-panes">
                  <PaneTabs<LogsPane>
                    label="日志设置"
                    value={logsPane}
                    onChange={setLogsPane}
                    tabs={[
                      ['cost', '运行与成本'],
                      ['logs', '日志']
                    ]}
                  />
                  <div className="set-pane" hidden={logsPane !== 'cost'}>
                    {/* 页签已经写着「运行与成本」，卡片标题不再重复一遍 */}
                    <SettingsCard
                      title="调用质量与用量"
                      desc="模型调用成功率、失败原因与 token 用量；本次运行仅在内存。"
                    >
                      <div className="st-actions">
                        <div className="ui-seg" role="group" aria-label="统计范围">
                          {(['run', 1, 7, 30] as const).map((s) => (
                            <button
                              key={String(s)}
                              type="button"
                              className={'ui-seg-btn' + (aiCostScope === s ? ' is-on' : '')}
                              aria-pressed={aiCostScope === s}
                              onClick={() => setAiCostScope(s)}
                            >
                              {s === 'run' ? '本次运行' : String(s) + ' 天'}
                            </button>
                          ))}
                        </div>
                      </div>
                      {aiCostScope === 'run' ? (
                        <WorkbenchReliabilitySection />
                      ) : (
                        <AiRunPanel days={aiCostScope} />
                      )}
                    </SettingsCard>
                  </div>
                  <div className="set-pane" hidden={logsPane !== 'logs'}>
                    <LogSection />
                  </div>
                </div>
              </div>
            )}

            {tab === 'wechat' && (
              <div className="st-tab-panel">
                <div className="wx-tabbed set-panes" data-pane={wechatPane}>
                  <div className="set-pane-tabs" role="tablist" aria-label="微信设置">
                    {(
                      [
                        ['connect', '连接微信'],
                        ['media', '媒体与转写'],
                        ['diag', '体检与修复']
                      ] as Array<['connect' | 'media' | 'diag', string]>
                    ).map(([id, label]) => (
                      <button
                        key={id}
                        type="button"
                        role="tab"
                        aria-selected={wechatPane === id}
                        className={`set-pane-tab${wechatPane === id ? ' is-on' : ''}`}
                        onClick={() => setWechatPane(id)}
                      >
                        {label}
                        {id === 'media' && <span className="set-pane-opt">可选</span>}
                      </button>
                    ))}
                  </div>
                  <div className="st-grid wx-wechat-grid">
                    <WechatKeySection />
                    <CryptoCenterSection />
                  </div>
                </div>
              </div>
            )}

            {tab === 'ai' && (
              <div className="st-tab-panel">
                <div className="set-panes">
                  <PaneTabs<AiPane>
                    label="智能体设置"
                    value={aiPane}
                    onChange={setAiPane}
                    tabs={[
                      ['channel', '通道'],
                      ['persona', '人设'],
                      ['memo', '备忘'],
                      ['skills', '技能'],
                      ['approval', '审批']
                    ]}
                  />
                  <div className="set-pane" hidden={aiPane !== 'channel'}>
                    <SettingsCard
                      title="AI 通道"
                      desc="OpenAI 兼容接口。"
                      extra={
                        <StatusPill
                          tone={boolVal(form['ai.enabled']) ? 'ok' : 'off'}
                          text={boolVal(form['ai.enabled']) ? '已启用' : '未启用'}
                        />
                      }
                    >
                      <SwitchRow
                        label="启用 AI 调用"
                        desc="关闭后回复建议不产出候选、群问题提取走本地规则降级。"
                        checked={boolVal(form['ai.enabled'])}
                        onChange={(v) => setNow('ai.enabled', boolStr(v))}
                      />
                      <FieldRow label="通道">
                        <select
                          className="st-input"
                          value={form['ai.provider']}
                          onChange={(e) => pickAiProvider(e.target.value)}
                        >
                          {AI_PRESETS.map((p) => (
                            <option key={p.id} value={p.id}>
                              {p.label}
                            </option>
                          ))}
                        </select>
                      </FieldRow>
                      <FieldRow label="接口地址(Base URL)">
                        <input
                          className="st-input"
                          value={form['ai.baseUrl']}
                          onChange={(e) => patch('ai.baseUrl', e.target.value)}
                          onBlur={(e) => saveField('ai.baseUrl', e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') saveField('ai.baseUrl', e.currentTarget.value)
                          }}
                          placeholder="https://api.openai.com/v1"
                        />
                      </FieldRow>
                      <FieldRow label="API Key">
                        <input
                          className="st-input"
                          type="password"
                          value={form['ai.apiKey']}
                          onChange={(e) => patch('ai.apiKey', e.target.value)}
                          onBlur={(e) => saveField('ai.apiKey', e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') saveField('ai.apiKey', e.currentTarget.value)
                          }}
                          placeholder="sk-..."
                        />
                      </FieldRow>
                      <FieldRow label="模型名称">
                        <span className="st-mrow">
                          {modelFree ? (
                            <input
                              className="st-input"
                              value={form['ai.model']}
                              onChange={(e) => patch('ai.model', e.target.value)}
                              onBlur={(e) => saveField('ai.model', e.target.value)}
                              onKeyDown={(e) => {
                                if (e.key === 'Enter') saveField('ai.model', e.currentTarget.value)
                              }}
                              placeholder={
                                form['ai.provider'] === 'custom'
                                  ? '输入任意 OpenAI 兼容模型名'
                                  : '模型名'
                              }
                            />
                          ) : (
                            <select
                              className="st-input"
                              value={
                                modelCandidates.includes(form['ai.model']) ? form['ai.model'] : ''
                              }
                              onChange={(e) => {
                                if (e.target.value === '__manual__') {
                                  setModelFree(true)
                                } else {
                                  setNow('ai.model', e.target.value)
                                }
                              }}
                            >
                              {modelCandidates.length === 0 && (
                                <option value="" disabled>
                                  （暂无模型，可点右侧「获取模型」或手动输入）
                                </option>
                              )}
                              {modelCandidates.map((m) => (
                                <option key={`model-opt-${m}`} value={m}>
                                  {m}
                                </option>
                              ))}
                              <option value="__manual__">✍️ 手动输入模型…</option>
                            </select>
                          )}
                          {modelFree && modelCandidates.length > 0 && (
                            <button
                              type="button"
                              className="ui-btn"
                              onClick={() => setModelFree(false)}
                              title="从下拉列表选择模型"
                            >
                              列表选择
                            </button>
                          )}
                          <button
                            type="button"
                            className="ui-btn"
                            disabled={aiModelsLoading || !form['ai.baseUrl'].trim()}
                            onClick={() => void fetchAiModels()}
                            title="调用 {Base URL}/models 拉取当前通道可用模型"
                          >
                            {aiModelsLoading ? '获取中…' : '获取模型'}
                          </button>
                        </span>
                      </FieldRow>
                      <div className="st-model-msg">
                        {aiModelsMsg &&
                          (aiModelsMsg.ok ? (
                            <span className="st-ok">✓ {aiModelsMsg.text}</span>
                          ) : (
                            <span className="st-bad">✗ {aiModelsMsg.text}</span>
                          ))}
                      </div>
                      <div className="st-actions">
                        <button
                          type="button"
                          className="ui-btn"
                          disabled={aiTesting}
                          onClick={() => void testAi()}
                        >
                          {aiTesting ? '测试中…' : '测试连接'}
                        </button>
                        {!loaded && <span className="st-hint">配置加载中…</span>}
                      </div>
                      <div className="st-ai-test">
                        {aiTestRes &&
                          (aiTestRes.ok ? (
                            <span className="st-ok">✓ 连接成功 · {aiTestRes.latencyMs} ms</span>
                          ) : (
                            <span className="st-bad">✗ {aiTestRes.error}</span>
                          ))}
                      </div>
                    </SettingsCard>
                  </div>

                  <div className="set-pane" hidden={aiPane !== 'persona'}>
                    <SettingsCard title="人设" desc="回复建议与助理共用同一人设。">
                      <AgentSettingsSection />
                    </SettingsCard>
                  </div>

                  <div className="set-pane" hidden={aiPane !== 'memo'}>
                    <SettingsCard title="运营备忘" desc="每轮自动注入的长期事实。">
                      <WorkbenchMemoSection />
                    </SettingsCard>
                  </div>

                  <div className="set-pane" hidden={aiPane !== 'skills'}>
                    <WorkbenchSkillsSection />
                  </div>

                  <div className="set-pane" hidden={aiPane !== 'approval'}>
                    <SettingsCard title="工具审批" desc="写操作统一策略；白名单内工具不再确认。">
                      <WorkbenchApprovalSection />
                    </SettingsCard>
                  </div>
                </div>
              </div>
            )}

            {tab === 'send' && (
              <div className="st-tab-panel">
                <SettingsCard
                  title="发送"
                  desc="只影响主动代发。"
                  extra={
                    <button
                      type="button"
                      className="ui-btn is-ghost"
                      title="探测当前微信客户端是否暴露控件树（写 1 字节后立即回滚；探测结果不影响发送）"
                      onClick={() => void probeUia()}
                    >
                      检测 UIA
                    </button>
                  }
                >
                  <div className="st-statbar">
                    <div className="st-status">
                      <div className="st-kv">
                        <span>熔断状态</span>
                        <span className={sendStatus?.halted ? 'st-bad' : 'st-ok'}>
                          {sendStatus ? (sendStatus.halted ? '已熔断' : '正常') : '—'}
                        </span>
                      </div>
                      <div className="st-kv">
                        <span>今日已发送</span>
                        <span>
                          {sendStatus ? `${sendStatus.todayCount} / ${sendStatus.dailyLimit}` : '—'}
                        </span>
                      </div>
                      <div className="st-kv">
                        <span>队列等待</span>
                        <span>{sendStatus?.queued ?? '—'}</span>
                      </div>
                      <div className="st-kv">
                        <span>UIA 控件树</span>
                        <span
                          className={uiaCap?.supported ? 'st-ok' : undefined}
                          title={
                            uiaCap
                              ? `客户端 ${uiaCap.identity}；根节点 ${uiaCap.rootClass || '—'}；后代 ${uiaCap.descendants}`
                              : '还没检测：点右上「检测 UIA」（发送走 OCR 路径，不依赖它）'
                          }
                        >
                          {uiaCapText}
                        </span>
                      </div>
                    </div>
                    <button
                      type="button"
                      className="ui-btn is-danger is-solid"
                      disabled={!sendStatus?.halted}
                      title="连续 2 次「发了但没确认」或链路级失败（正文进不了输入框 / 缺 OCR 组件）会自动熔断；复位前先排查原因"
                      onClick={() => void resetCircuit()}
                    >
                      复位熔断
                    </button>
                  </div>
                  <SwitchRow
                    label="启用注入发送"
                    desc="关闭后所有发送请求会被拒绝（仅记录审计）。"
                    checked={boolVal(form['inject.enabled'])}
                    onChange={(v) => setNow('inject.enabled', boolStr(v))}
                  />
                  <SwitchRow
                    label="智能体发送消息"
                    desc="允许智能体通过 send_message 代发微信消息；关闭后该工具直接返回未开启。"
                    checked={agentSendEnabled}
                    onChange={(v) => {
                      setAgentSendEnabled(v)
                      void configApi?.set('send.agentEnabled', v ? '1' : '0')
                      toast.success(v ? '已开启智能体发送' : '已关闭智能体发送')
                    }}
                  />
                  <details className="st-fold">
                    <summary>高级频控（默认值适用大多数情况）</summary>
                    <FieldRow label="每日发送上限">
                      <input
                        className="st-input sm"
                        type="number"
                        min={1}
                        max={2000}
                        value={form['send.dailyLimit']}
                        onChange={(e) => patch('send.dailyLimit', e.target.value)}
                        onBlur={(e) => saveField('send.dailyLimit', e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') saveField('send.dailyLimit', e.currentTarget.value)
                        }}
                      />
                      <div className="st-hint">当天累计到这个数后，新发送被拒绝；0 = 不限制。</div>
                    </FieldRow>
                    <FieldRow label="同会话连发窗口(秒)">
                      <input
                        className="st-input sm"
                        type="number"
                        min={0}
                        max={3600}
                        value={form['send.sessionBurstWindowSec']}
                        onChange={(e) => patch('send.sessionBurstWindowSec', e.target.value)}
                        onBlur={(e) => saveField('send.sessionBurstWindowSec', e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter')
                            saveField('send.sessionBurstWindowSec', e.currentTarget.value)
                        }}
                      />
                      <div className="st-hint">同一会话窗口内最多连发 3 条；0 = 关闭该限制。</div>
                    </FieldRow>
                    <FieldRow label="重复内容上限">
                      <input
                        className="st-input sm"
                        type="number"
                        min={0}
                        max={500}
                        value={form['send.dupMaxSessions']}
                        onChange={(e) => patch('send.dupMaxSessions', e.target.value)}
                        onBlur={(e) => saveField('send.dupMaxSessions', e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter')
                            saveField('send.dupMaxSessions', e.currentTarget.value)
                        }}
                      />
                      <div className="st-hint">
                        同一文案 24 小时内发往多少会话后开始拦截；0 = 不限制。
                      </div>
                    </FieldRow>
                    <SwitchRow
                      label="拟人化延迟"
                      desc="在节流区间内随机延迟后再发出。"
                      checked={boolVal(form['send.humanizeDelay'])}
                      onChange={(v) => setNow('send.humanizeDelay', boolStr(v))}
                    />
                  </details>
                </SettingsCard>

                <SettingsCard
                  title="近 7 天发送质量"
                  desc="来自发送审计：闭环校验通过率与失败原因 Top（失败原因按稳定错误码归并，鼠标悬停看原始码）。"
                  extra={
                    <button
                      type="button"
                      className="ui-btn is-ghost"
                      onClick={() => void refreshSendOverview()}
                    >
                      刷新
                    </button>
                  }
                >
                  <div className="st-statbar">
                    <div className="st-status">
                      <div className="st-kv">
                        <span>已发送</span>
                        <span>{sendOverview ? sendSent : '—'}</span>
                      </div>
                      <div className="st-kv">
                        <span>闭环校验通过率</span>
                        <span>{sendRateText}</span>
                      </div>
                      <div className="st-kv">
                        <span>未确认</span>
                        <span>{sendUnverifiedText}</span>
                      </div>
                      <div className="st-kv">
                        <span>失败 / 被拦</span>
                        <span className={sendFailed > 0 ? 'st-bad' : undefined}>
                          {sendOverview ? sendFailed + ' / ' + sendBlocked : '—'}
                        </span>
                      </div>
                    </div>
                  </div>
                  {sendFailReasons.length === 0 ? (
                    <div className="st-hint">
                      {sendOverview ? '近 7 天没有失败记录。' : '还没有读取到发送记录。'}
                    </div>
                  ) : (
                    sendFailReasons.map((r) => (
                      <div className="st-kv" key={r.reason}>
                        <span title={r.reason}>{reasonLabel(r.reason)}</span>
                        <span>{r.count}</span>
                      </div>
                    ))
                  )}
                </SettingsCard>
              </div>
            )}

            {tab === 'other' && (
              <div className="st-tab-panel">
                <div className="set-panes">
                  <PaneTabs<OtherPane>
                    label="通用设置"
                    value={otherPane}
                    onChange={setOtherPane}
                    tabs={[
                      ['notify', '桌面'],
                      ['feishu', '凭证'],
                      ['push', '推送'],
                      ['appearance', '外观'],
                      ['storage', '存储'],
                      ['index', '索引']
                    ]}
                  />
                  <div className="set-pane" hidden={otherPane !== 'notify'}>
                    <SettingsCard title="桌面通知">
                      <SwitchRow
                        label="新消息系统通知"
                        desc="后台消息到达时弹出系统通知（窗口未聚焦时）。"
                        checked={boolVal(form['notify.enabled'])}
                        onChange={(v) => setNow('notify.enabled', boolStr(v))}
                      />
                      <IssueSoundRow />
                    </SettingsCard>
                  </div>

                  <div className="set-pane" hidden={otherPane !== 'feishu'}>
                    <SettingsCard title="飞书凭证" desc="飞书应用身份，仅本地加密存储。">
                      <FieldRow label="App ID">
                        <input
                          className="st-input"
                          value={form['lark.appId'] ?? ''}
                          onChange={(e) => patch('lark.appId', e.target.value)}
                          onBlur={(e) => saveLarkField('lark.appId', e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter')
                              saveLarkField('lark.appId', e.currentTarget.value)
                          }}
                          placeholder="cli_…"
                        />
                      </FieldRow>
                      <FieldRow label="App Secret">
                        <input
                          className="st-input"
                          type="password"
                          value={form['lark.appSecret'] ?? ''}
                          onChange={(e) => patch('lark.appSecret', e.target.value)}
                          onBlur={(e) => saveLarkField('lark.appSecret', e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter')
                              saveLarkField('lark.appSecret', e.currentTarget.value)
                          }}
                          placeholder="应用密钥（本地加密存储）"
                        />
                      </FieldRow>
                    </SettingsCard>
                  </div>

                  <div className="set-pane" hidden={otherPane !== 'push'}>
                    <SettingsCard title="飞书推送" desc="接收目标、事件开关、日报与发送记录。">
                      <FeishuNotifySection />
                    </SettingsCard>
                  </div>

                  <div className="set-pane" hidden={otherPane !== 'appearance'}>
                    <SettingsCard title="外观与启动" desc="本机显示与启动。">
                      <div className="st-row">
                        <span className="st-label">主题</span>
                        <div className="ui-seg">
                          {(
                            [
                              ['light', '浅色'],
                              ['dark', '深色'],
                              ['system', '跟随系统']
                            ] as Array<[ThemeMode, string]>
                          ).map(([value, label]) => (
                            <button
                              key={value}
                              type="button"
                              className={'ui-seg-btn' + (themeMode === value ? ' is-on' : '')}
                              onClick={() => {
                                setThemeMode(value)
                                setThemeModeState(value)
                              }}
                            >
                              {label}
                            </button>
                          ))}
                        </div>
                      </div>
                      <SwitchRow
                        label="开机自动启动"
                        desc="打包安装后生效；关闭窗口会最小化到托盘。"
                        checked={autoLaunch}
                        onChange={(v) => void toggleAutoLaunch(v)}
                      />
                    </SettingsCard>
                  </div>

                  <div className="set-pane" hidden={otherPane !== 'storage'}>
                    <SettingsCard title="存储" desc="缓存目录与占用；cs.db 不随此项迁移。">
                      <div
                        className="st-cache-pick"
                        role="button"
                        tabIndex={0}
                        title="点击选择新的缓存目录"
                        onClick={() => void browseCachePath()}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' || e.key === ' ') {
                            e.preventDefault()
                            void browseCachePath()
                          }
                        }}
                      >
                        <div className="st-cache-main">
                          <span
                            className={
                              'st-cache-tag' +
                              (cacheEffective?.isDefault === false ? ' custom' : '')
                            }
                          >
                            {cacheEffective?.isDefault === false ? '自定义目录' : '默认目录'}
                          </span>
                          <span className="st-cache-dir">
                            {cacheEffective ? cacheEffective.path : '加载中…'}
                          </span>
                        </div>
                        <span className="st-cache-change">选择…</span>
                      </div>
                      <div className="st-actions">
                        {cacheEffective?.isDefault === false && (
                          <button
                            type="button"
                            className="ui-btn"
                            onClick={() => void resetCachePath()}
                          >
                            恢复默认
                          </button>
                        )}
                        <span className="st-hint">切换后仅新缓存/导出写入新位置</span>
                      </div>
                      <div className="st-kv">
                        <span>本地数据库</span>
                        <span>{dataStats ? formatBytes(dataStats.dbBytes) : '—'}</span>
                      </div>
                      <div className="st-kv">
                        <span>缓存占用</span>
                        <span>{dataStats ? formatBytes(dataStats.cacheBytes) : '—'}</span>
                      </div>
                      <div className="st-actions">
                        <button
                          type="button"
                          className={`ui-btn${clearArmed ? ' is-danger is-solid' : ''}`}
                          onClick={() => void clearCache()}
                        >
                          {clearArmed ? '再点一次确认清理' : '清理缓存'}
                        </button>
                        <span className="st-hint">仅清缓存，不影响密钥、配置与审计</span>
                      </div>
                      <div className="st-version">
                        {APP_NAME} v{version || '—'}
                      </div>
                    </SettingsCard>
                  </div>

                  <div className="set-pane" hidden={otherPane !== 'index'}>
                    <SettingsCard title="监控与索引" desc="问题提取与历史检索。">
                      <SwitchRow
                        label="后台自动增量分析"
                        desc="覆盖活跃会话的新消息自动提取；无新消息不消耗模型。"
                        checked={autoScanIssue}
                        onChange={(v) => {
                          setAutoScanIssue(v)
                          void configApi?.set('issue.autoScan.enabled', v ? '1' : '0')
                          toast.success(v ? '已开启后台自动分析' : '已关闭后台自动分析')
                        }}
                      />
                      <SwitchRow
                        label="把单聊也纳入分析"
                        desc="默认只分析群聊；开启后单聊也参与提取（模型调用变多）。"
                        checked={scopeAll}
                        onChange={(v) => {
                          setScopeAll(v)
                          void configApi?.set('monitor.scope', v ? 'all' : 'groups')
                          toast.success(v ? '已开启：单聊也会被分析' : '已恢复：仅分析群聊')
                        }}
                      />
                      <FieldRow
                        label="静默收尾阈值"
                        hint="小时：客服已回复、客户超过该时长再无消息 → 自动闭环；0 = 关闭"
                      >
                        <input
                          type="number"
                          min={0}
                          max={720}
                          className="st-input st-th-input"
                          value={autoCloseHours}
                          onChange={(e) => setAutoCloseHours(Number(e.target.value))}
                          onBlur={() =>
                            saveThreshold(
                              'monitor.autoCloseHours',
                              autoCloseHours,
                              72,
                              setAutoCloseHours
                            )
                          }
                          onKeyDown={(e) => {
                            if (e.key === 'Enter')
                              saveThreshold(
                                'monitor.autoCloseHours',
                                autoCloseHours,
                                72,
                                setAutoCloseHours
                              )
                          }}
                        />
                      </FieldRow>
                      <div className="st-subtitle">历史检索</div>
                      <SwitchRow
                        label="建立历史消息索引"
                        desc="把最近 N 天正文写入本地 cs.db（明文，仅本机）；关闭后不再更新，已有索引仍可搜。"
                        checked={searchIndexEnabled}
                        onChange={(v) => {
                          setSearchIndexEnabled(v)
                          void configApi?.set('search.enabled', v ? '1' : '0')
                          if (v && searchAccount) void window.api?.cs?.search?.ensure(searchAccount)
                          toast.success(v ? '已开启历史消息索引' : '已关闭：不再更新索引')
                        }}
                      />
                      <div className="st-hint">
                        {searchIdx
                          ? `已索引 ${searchIdx.messages} 条 / ${searchIdx.sessions} 个会话 · 待回填 ${searchIdx.pending} · 最近 ${fmtIndexTs(searchIdx.lastTs)}`
                          : '索引状态读取中…'}
                      </div>
                      <div className="st-actions">
                        <button
                          type="button"
                          className="ui-btn"
                          disabled={!searchAccount || searchRebuilding}
                          onClick={() => void rebuildSearch()}
                        >
                          {searchRebuilding ? '重建中…' : '重建索引'}
                        </button>
                        <span className="st-hint">图片/视频没有 OCR，只保留占位后的文件名</span>
                      </div>
                    </SettingsCard>
                  </div>
                </div>
              </div>
            )}
          </div>
        </div>
      </SettingsQueryContext.Provider>
    </div>
  )
}

export default SettingsPage

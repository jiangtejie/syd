import { useCallback, useState } from 'react'
import { SettingsCard, StatusPill } from './ui'
import { useWorkbenchStore } from '../../stores/workbench'
import type { AccountReadiness } from '../../../../shared/api'
import { useAsyncEffect } from '../../lib/useAsyncEffect'

/**
 * 体检：把「密钥 → 库解密 → 图片密钥 → 语音/转写 → 缓存」的现状一处说清。
 * 连接动作在「微信 → 连接微信」的大按钮里（走一体化接入），这里只做诊断，避免两个主按钮。
 */

function fmtMB(bytes: number): string {
  return bytes >= 1024 * 1024
    ? `${Math.round(bytes / 1024 / 1024)}MB`
    : `${Math.max(1, Math.round(bytes / 1024))}KB`
}

function CryptoCenterSection(): React.JSX.Element {
  const wxid = useWorkbenchStore((s) => s.wxid)
  const cryptoApi = window.api?.cs?.crypto
  const [busy, setBusy] = useState<'check' | null>(null)
  const [readiness, setReadiness] = useState<AccountReadiness | null>(null)

  const check = useCallback(async (): Promise<void> => {
    if (!wxid) return
    setBusy('check')
    try {
      const r = await cryptoApi?.readiness(wxid).catch(() => null)
      if (r?.ok && r.report) setReadiness(r.report)
    } finally {
      setBusy(null)
    }
  }, [cryptoApi, wxid])

  useAsyncEffect(check, [check])

  const steps = readiness?.steps ?? []
  const failed = steps.filter((s) => s.status === 'fail').length
  const warned = steps.filter((s) => s.status === 'warn').length
  const okCount = steps.filter((s) => s.status === 'ok').length

  return (
    <SettingsCard
      className="wx-diag-card"
      title="体检与修复"
      desc="只读检查：账号、密钥、库解密、图片密钥、语音与缓存。连接动作在左侧大按钮。"
      extra={
        <StatusPill
          tone={!wxid ? 'off' : failed > 0 ? 'bad' : warned > 0 ? 'warn' : 'ok'}
          text={
            !wxid
              ? '未选择账号'
              : failed > 0
                ? `${failed} 项未通过`
                : warned > 0
                  ? `${warned} 项待完善`
                  : '全部就绪'
          }
        />
      }
    >
      <div className="st-actions">
        <button
          type="button"
          className="ui-btn"
          disabled={busy !== null || !wxid}
          onClick={() => void check()}
        >
          {busy === 'check' ? '体检中…' : '体检'}
        </button>
        <span className="st-hint">
          {wxid
            ? failed > 0
              ? `${failed} 项未通过、${warned} 项待完善`
              : warned > 0
                ? `主链路可用，${warned} 项待完善`
                : '全部就绪'
            : '尚未选择账号'}
        </span>
      </div>

      {steps.length > 0 && (
        <div className="st-probe">
          <div className="st-probe-head">
            <span>体检结果</span>
            <span className="ui-num">
              {okCount}/{steps.length}
            </span>
          </div>
          {steps.map((s) => (
            <div key={s.id} className={`st-probe-row is-${s.status}`}>
              <span className="st-probe-icon" aria-hidden="true">
                {s.status === 'ok'
                  ? '✓'
                  : s.status === 'fail'
                    ? '✗'
                    : s.status === 'warn'
                      ? '!'
                      : '–'}
              </span>
              <span className="st-probe-label">{s.label}</span>
              <span className="st-probe-detail">{s.detail}</span>
            </div>
          ))}
        </div>
      )}

      {readiness && (
        <div className="st-hint">
          缓存：媒体 {readiness.cache.files} 个 · {fmtMB(readiness.cache.bytes)} · 归档{' '}
          {fmtMB(readiness.cache.archiveBytes)}（不清理） · 保留 {readiness.cache.policy.keepDays}{' '}
          天{readiness.voice.cachedWav > 0 ? ` · 语音已缓存 ${readiness.voice.cachedWav} 条` : ''}
        </div>
      )}
    </SettingsCard>
  )
}

export default CryptoCenterSection

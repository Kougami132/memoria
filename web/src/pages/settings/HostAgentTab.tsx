import { useState, useEffect, useRef } from 'react'
import { useNavigate } from 'react-router-dom'
import { useQueryClient } from '@tanstack/react-query'
import { Button } from '@/components/ui/button'
import { Textarea } from '@/components/ui/textarea'
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from '@/components/ui/card'
import { Badge } from '@/components/ui/badge'
import {
  ShieldAlert,
  Server,
  Save,
  Check,
  ArrowRight,
  RotateCcw,
  Shield,
  Gauge,
} from 'lucide-react'
import * as api from '@/api'
import type { Settings, SettingsUpdate, HostSecurityProfile, OperationRiskTier } from '@/api'
import { RECOMMENDED_HOST_DANGEROUS_PATTERNS } from './constants'
import {
  HOST_PROFILES,
  POLICY_VERDICT_META as VERDICT_META,
  PROFILE_META,
  PROFILE_RISK_MATRIX,
  RISK_TIER_EXAMPLE,
  RISK_TIER_LABEL,
  RISK_TIER_ORDER,
} from '@/lib/host-security'

interface HostAgentTabProps {
  settings?: Settings
}

const PROFILE_ROWS: { key: HostSecurityProfile; label: string; note: string }[] = HOST_PROFILES.map(
  (key) => ({ key, label: PROFILE_META[key].label, note: PROFILE_META[key].note }),
)

const RISK_COLS: { key: OperationRiskTier; label: string }[] = RISK_TIER_ORDER.map((key) => ({
  key,
  label: `${RISK_TIER_LABEL[key]} (${key})`,
}))

function parseListSetting(raw?: string, fallback: string[] = []): string[] {
  if (!raw) return fallback
  try {
    const parsed = JSON.parse(raw)
    return Array.isArray(parsed) ? parsed.map(String) : fallback
  } catch {
    return raw
      .split('\n')
      .map((s) => s.trim())
      .filter(Boolean)
  }
}

export default function HostAgentTab({ settings }: HostAgentTabProps) {
  const qc = useQueryClient()
  const navigate = useNavigate()
  const [patternsText, setPatternsText] = useState('')
  const [saved, setSaved] = useState(false)
  const [isSaving, setIsSaving] = useState(false)
  const hasInitializedRef = useRef(false)

  useEffect(() => {
    if (settings && !hasInitializedRef.current) {
      hasInitializedRef.current = true
      setPatternsText(
        parseListSetting(settings.host_dangerous_patterns, RECOMMENDED_HOST_DANGEROUS_PATTERNS).join('\n'),
      )
    }
  }, [settings])

  const handleResetPatterns = () => {
    setPatternsText(RECOMMENDED_HOST_DANGEROUS_PATTERNS.join('\n'))
  }

  const toLines = (text: string) =>
    text
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.length > 0)

  const handleSave = async () => {
    setIsSaving(true)
    try {
      const payload: SettingsUpdate = {
        host_dangerous_patterns: toLines(patternsText),
      }
      await api.updateSettings(payload)
      qc.invalidateQueries({ queryKey: ['settings'] })
      setSaved(true)
      setTimeout(() => setSaved(false), 3000)
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e)
      alert(`保存失败: ${msg}`)
    } finally {
      setIsSaving(false)
    }
  }

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between">
        <div>
          <h2 className="text-xl font-bold tracking-tight">主机安全策略</h2>
          <p className="text-sm text-muted-foreground mt-0.5">
            配置受控服务器三档安全画像 × 三级指令风险裁决矩阵，以及全局防自毁红线黑名单
          </p>
        </div>
        <Button
          onClick={handleSave}
          disabled={isSaving}
          className="rounded-xl bg-foreground text-background hover:opacity-90 gap-2 shadow-xs cursor-pointer"
        >
          {saved ? <Check className="h-4 w-4 text-emerald-400" /> : <Save className="h-4 w-4" />}
          {isSaving ? '保存中…' : saved ? '已保存' : '保存'}
        </Button>
      </div>

      {/* Safety framework: 3x3 staircase matrix + ceiling */}
      <Card className="rounded-2xl border-border bg-card shadow-xs">
        <CardHeader className="pb-3">
          <div className="flex items-center gap-2">
            <Shield className="w-4 h-4 text-foreground" />
            <CardTitle className="text-base font-semibold">安全画像 × 风险等级裁决矩阵</CardTitle>
          </div>
          <CardDescription>
            每台受控主机在主机管理页选择一档安全画像作为不可突破的权限上限（Ceiling）；系统按三级指令风险给出默认 allow / ask / deny 裁决。
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="overflow-x-auto rounded-xl border border-border/70">
            <table className="w-full text-xs border-collapse">
              <thead>
                <tr className="bg-accent/40">
                  <th className="text-left py-2 px-3 font-semibold text-muted-foreground whitespace-nowrap">
                    安全画像 \ 风险等级
                  </th>
                  {RISK_COLS.map((col) => (
                    <th key={col.key} className="text-center py-2 px-2 font-semibold text-muted-foreground whitespace-nowrap">
                      {col.label}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody className="divide-y divide-border/60">
                {PROFILE_ROWS.map((row) => (
                  <tr key={row.key}>
                    <td className="py-2 px-3 whitespace-nowrap">
                      <div className="font-medium text-foreground">{row.label}</div>
                      <div className="text-[10px] text-muted-foreground font-mono">{row.key} · {row.note}</div>
                    </td>
                    {RISK_COLS.map((col) => {
                      const verdict = PROFILE_RISK_MATRIX[row.key][col.key]
                      const meta = VERDICT_META[verdict]
                      return (
                        <td key={col.key} className="py-2 px-2 text-center">
                          <span className={`inline-flex items-center justify-center px-2 py-0.5 rounded-md border text-[11px] font-medium ${meta.className}`}>
                            {meta.label}
                          </span>
                        </td>
                      )
                    })}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          {/* 三级指令风险典型命令范围 */}
          <div className="rounded-xl border border-border/70 divide-y divide-border/60 text-xs">
            {RISK_TIER_ORDER.map((tier) => (
              <div key={tier} className="flex flex-col sm:flex-row sm:items-center gap-1 sm:gap-3 px-3 py-2">
                <span className="font-medium text-foreground whitespace-nowrap">
                  {RISK_TIER_LABEL[tier]} <span className="font-mono text-[10px] text-muted-foreground">({tier})</span>
                </span>
                <span className="text-muted-foreground font-mono text-[11px]">{RISK_TIER_EXAMPLE[tier]}</span>
              </div>
            ))}
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            <div className="p-3 rounded-xl bg-destructive/10 border border-destructive/20 text-xs text-destructive flex items-start gap-2.5">
              <ShieldAlert className="w-4 h-4 shrink-0 mt-0.5" />
              <div className="leading-relaxed">
                <strong>硬拦截红线原则：</strong>命中下方全局红线黑名单的毁灭性指令，一律强制熔断，<strong>即使人工手动审批也绝对无法放行</strong>。
              </div>
            </div>
            <div className="p-3 rounded-xl bg-blue-500/10 border border-blue-500/20 text-xs text-blue-700 dark:text-blue-300 flex items-start gap-2.5">
              <Gauge className="w-4 h-4 shrink-0 mt-0.5" />
              <div className="leading-relaxed">
                <strong>主机上限（Ceiling）：</strong>会话只可在不超过主机安全画像的前提下临时收紧权限，<strong>任何会话均无法向主机画像之上提权</strong>。
              </div>
            </div>
          </div>

          <div className="flex items-center justify-between pt-1">
            <div className="flex items-center gap-2 text-xs text-muted-foreground">
              <Server className="w-4 h-4 text-foreground" />
              <span>受控主机连接、SSH 凭据加密与单机安全画像在主机管理维护</span>
            </div>
            <Button
              variant="outline"
              size="sm"
              onClick={() => navigate('/hosts')}
              className="gap-1.5 rounded-xl border-border text-xs cursor-pointer"
            >
              <Server className="w-3.5 h-3.5" />
              前往主机管理
              <ArrowRight className="w-3 h-3 ml-0.5" />
            </Button>
          </div>
        </CardContent>
      </Card>

      {/* Global dangerous regex blacklist editor */}
      <Card className="rounded-2xl border-border bg-card shadow-xs">
        <CardHeader className="pb-4">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2">
              <ShieldAlert className="w-4 h-4 text-destructive" />
              <CardTitle className="text-base font-semibold">全局红线正则黑名单 (host_dangerous_patterns)</CardTitle>
            </div>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={handleResetPatterns}
              className="gap-1.5 rounded-xl border-border text-xs cursor-pointer"
              title="恢复系统推荐的硬拦截红线规则"
            >
              <RotateCcw className="w-3.5 h-3.5" />
              恢复推荐规则
            </Button>
          </div>
          <CardDescription>
            每行一条正则表达式。命中该黑名单的指令在任何安全画像下均直接拒绝执行，从底层彻底杜绝主机自毁风险。
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-2">
          <Textarea
            value={patternsText}
            onChange={(e) => setPatternsText(e.target.value)}
            rows={8}
            className="rounded-xl border-border bg-background font-mono text-xs leading-relaxed"
            placeholder="每行一个正则表达式，例如：\\brm\\s+-.*[rf]\\s+/"
          />
          <div className="flex items-center justify-between text-[11px] text-muted-foreground">
            <span>支持标准正则语法。空行将被自动过滤。</span>
            <Badge variant="secondary" className="font-mono text-[10px]">
              当前规则数: {toLines(patternsText).length} 条
            </Badge>
          </div>
        </CardContent>
      </Card>
    </div>
  )
}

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
  Lock,
  Gauge,
} from 'lucide-react'
import * as api from '@/api'
import type { Settings, SettingsUpdate, HostSecurityProfile, OperationRiskTier, PolicyVerdict } from '@/api'
import { RECOMMENDED_HOST_DANGEROUS_PATTERNS, RECOMMENDED_HOST_SENSITIVE_PATHS } from './constants'

interface HostAgentTabProps {
  settings?: Settings
}

const PROFILE_ROWS: { key: HostSecurityProfile; label: string; note: string }[] = [
  { key: 'observe_only', label: '只读观测', note: '仅只读可放行' },
  { key: 'guarded', label: '标准受控 (推荐)', note: '写/变更需审批' },
  { key: 'ops_trusted', label: '运维免批', note: '常规运维免批' },
  { key: 'autonomous', label: '沙箱自治', note: '变更自动执行' },
]

const RISK_COLS: { key: OperationRiskTier; label: string }[] = [
  { key: 'observe', label: '观测 observe' },
  { key: 'sensitive_read', label: '敏感读取 sensitive_read' },
  { key: 'operate', label: '运维 operate' },
  { key: 'mutate', label: '变更 mutate' },
  { key: 'forbidden', label: '高危 forbidden' },
]

const PROFILE_RISK_MATRIX: Record<HostSecurityProfile, Record<OperationRiskTier, PolicyVerdict>> = {
  observe_only: { observe: 'allow', sensitive_read: 'deny', operate: 'deny', mutate: 'deny', forbidden: 'deny' },
  guarded: { observe: 'allow', sensitive_read: 'ask', operate: 'ask', mutate: 'ask', forbidden: 'deny' },
  ops_trusted: { observe: 'allow', sensitive_read: 'ask', operate: 'allow', mutate: 'ask', forbidden: 'deny' },
  autonomous: { observe: 'allow', sensitive_read: 'ask', operate: 'allow', mutate: 'allow', forbidden: 'deny' },
}

const VERDICT_META: Record<PolicyVerdict, { label: string; className: string }> = {
  allow: { label: '放行', className: 'bg-emerald-500/15 text-emerald-600 dark:text-emerald-400 border-emerald-500/30' },
  ask: { label: '审批', className: 'bg-amber-500/15 text-amber-600 dark:text-amber-400 border-amber-500/30' },
  deny: { label: '拒绝', className: 'bg-rose-500/15 text-rose-600 dark:text-rose-400 border-rose-500/30' },
}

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
  const [sensitiveText, setSensitiveText] = useState('')
  const [saved, setSaved] = useState(false)
  const [isSaving, setIsSaving] = useState(false)
  const hasInitializedRef = useRef(false)

  useEffect(() => {
    if (settings && !hasInitializedRef.current) {
      hasInitializedRef.current = true
      setPatternsText(
        parseListSetting(settings.host_dangerous_patterns, RECOMMENDED_HOST_DANGEROUS_PATTERNS).join('\n'),
      )
      setSensitiveText(
        parseListSetting(settings.host_sensitive_paths, RECOMMENDED_HOST_SENSITIVE_PATHS).join('\n'),
      )
    }
  }, [settings])

  const handleResetPatterns = () => {
    setPatternsText(RECOMMENDED_HOST_DANGEROUS_PATTERNS.join('\n'))
  }
  const handleResetSensitive = () => {
    setSensitiveText(RECOMMENDED_HOST_SENSITIVE_PATHS.join('\n'))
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
        host_sensitive_paths: toLines(sensitiveText),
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
          <h2 className="text-xl font-bold tracking-tight">主机运维设置 (HostAgent)</h2>
          <p className="text-sm text-muted-foreground mt-0.5">
            配置受控服务器四档安全画像 × 五级语义风险矩阵，以及全局硬拦截红线与敏感路径守卫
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

      {/* Safety framework: 4x5 matrix + ceiling */}
      <Card className="rounded-2xl border-border bg-card shadow-xs">
        <CardHeader className="pb-3">
          <div className="flex items-center gap-2">
            <Shield className="w-4 h-4 text-foreground" />
            <CardTitle className="text-base font-semibold">安全画像 × 风险等级裁决矩阵</CardTitle>
          </div>
          <CardDescription>
            每台受控主机在主机管理页选择一档安全画像作为不可突破的权限上限（Ceiling）；系统按五级语义风险给出默认 allow / ask / deny 裁决。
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

      {/* Global sensitive paths guard editor */}
      <Card className="rounded-2xl border-border bg-card shadow-xs">
        <CardHeader className="pb-4">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2">
              <Lock className="w-4 h-4 text-foreground" />
              <CardTitle className="text-base font-semibold">全局敏感路径守卫清单 (host_sensitive_paths)</CardTitle>
            </div>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={handleResetSensitive}
              className="gap-1.5 rounded-xl border-border text-xs cursor-pointer"
              title="恢复系统推荐的敏感路径守卫清单"
            >
              <RotateCcw className="w-3.5 h-3.5" />
              恢复推荐规则
            </Button>
          </div>
          <CardDescription>
            每行一条路径通配（支持 <code>*</code> 与 <code>~</code>）。读取命中即至少升为敏感读取，写入命中升为变更操作。
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-2">
          <Textarea
            value={sensitiveText}
            onChange={(e) => setSensitiveText(e.target.value)}
            rows={10}
            className="rounded-xl border-border bg-background font-mono text-xs leading-relaxed"
            placeholder={RECOMMENDED_HOST_SENSITIVE_PATHS.join('\n')}
          />
          <div className="flex items-center justify-between text-[11px] text-muted-foreground">
            <span>例如 /etc/shadow、~/.ssh/*、*.pem、.env、/proc/*/environ。</span>
            <Badge variant="secondary" className="font-mono text-[10px]">
              当前路径数: {toLines(sensitiveText).length} 项
            </Badge>
          </div>
        </CardContent>
      </Card>
    </div>
  )
}

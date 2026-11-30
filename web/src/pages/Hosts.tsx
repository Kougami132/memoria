import { useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { PasswordInput } from '@/components/ui/password-input'
import { Textarea } from '@/components/ui/textarea'
import { Card, CardContent } from '@/components/ui/card'
import { Label } from '@/components/ui/label'
import { Badge } from '@/components/ui/badge'
import { TagInput } from '@/components/ui/tag-input'
import {
  Server,
  Plus,
  Trash2,
  Pencil,
  X,
  Check,
  ShieldCheck,
  ShieldAlert,
  Activity,
  Terminal,
  Key,
  Lock,
  Loader2,
  Zap,
  Globe,
  FolderOpen,
  Clock,
  History,
  ChevronDown,
  ChevronUp,
  SlidersHorizontal,
} from 'lucide-react'
import * as api from '@/api'
import type {
  Host as HostType,
  HostCreate,
  HostUpdate,
  HostSecurityProfile,
  HostChannelKey,
  HostCustomRule,
  PolicyVerdict,
} from '@/api'

interface ProfileOption {
  key: HostSecurityProfile
  label: string
  tagline: string
  desc: string
  icon: React.ComponentType<{ className?: string }>
  activeClass: string
  iconClass: string
}

const SECURITY_PROFILES: ProfileOption[] = [
  {
    key: 'observe_only',
    label: '只读观测',
    tagline: 'observe_only',
    desc: '仅放行只读观测指令；敏感读取、写与变更操作一律直接拦截。',
    icon: ShieldCheck,
    activeClass: 'border-emerald-500 bg-emerald-50/60 dark:bg-emerald-950/20',
    iconClass: 'text-emerald-600 dark:text-emerald-400',
  },
  {
    key: 'guarded',
    label: '标准受控',
    tagline: 'guarded · 推荐',
    desc: '只读自动放行；敏感读取、运维与变更操作需人工审批后执行。',
    icon: Activity,
    activeClass: 'border-blue-500 bg-blue-50/60 dark:bg-blue-950/20',
    iconClass: 'text-blue-600 dark:text-blue-400',
  },
  {
    key: 'ops_trusted',
    label: '运维免批',
    tagline: 'ops_trusted',
    desc: '只读与常规运维（重启服务等）自动放行；高危变更仍需审批。',
    icon: SlidersHorizontal,
    activeClass: 'border-indigo-500 bg-indigo-50/60 dark:bg-indigo-950/20',
    iconClass: 'text-indigo-600 dark:text-indigo-400',
  },
  {
    key: 'autonomous',
    label: '沙箱自治',
    tagline: 'autonomous',
    desc: '常规运维与变更自动执行；仅保留敏感读取审批与全局硬拦截红线。',
    icon: ShieldAlert,
    activeClass: 'border-amber-500 bg-amber-50/60 dark:bg-amber-950/20',
    iconClass: 'text-amber-600 dark:text-amber-400',
  },
]

export const PROFILE_LABEL: Record<HostSecurityProfile, string> = {
  observe_only: '只读观测',
  guarded: '标准受控',
  ops_trusted: '运维免批',
  autonomous: '沙箱自治',
}

export const PROFILE_BADGE_CLASS: Record<HostSecurityProfile, string> = {
  observe_only:
    'bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 border-emerald-500/30',
  guarded: 'bg-blue-500/10 text-blue-600 dark:text-blue-400 border-blue-500/30',
  ops_trusted: 'bg-indigo-500/10 text-indigo-600 dark:text-indigo-400 border-indigo-500/30',
  autonomous: 'bg-amber-500/10 text-amber-600 dark:text-amber-400 border-amber-500/30',
}

const CHANNEL_OPTIONS: { key: HostChannelKey; label: string; desc: string }[] = [
  { key: 'web', label: 'Web 控制台', desc: '允许在 Web 对话中调用该主机' },
  { key: 'qq_private', label: 'QQ 私聊', desc: '允许通过 QQ 私聊通道调用' },
  { key: 'openai_api', label: '外部 /v1 API', desc: '允许第三方客户端经 /v1 接口调用' },
]

export const CHANNEL_LABEL: Record<HostChannelKey, string> = {
  web: 'Web',
  qq_private: 'QQ 私聊',
  openai_api: '外部 /v1',
}

function normalizeProfile(initial?: HostType): HostSecurityProfile {
  if (initial?.security_profile) return initial.security_profile
  if (initial?.security_mode === 'read_only') return 'observe_only'
  if (initial?.security_mode === 'unrestricted') return 'autonomous'
  if (initial?.security_mode === 'ask_confirmation') return 'guarded'
  if (initial?.safe_mode) return 'observe_only'
  return 'guarded'
}

function HostForm({
  initial,
  onSubmit,
  onCancel,
  isPending,
}: {
  initial?: HostType
  onSubmit: (data: HostCreate | HostUpdate) => void
  onCancel?: () => void
  isPending: boolean
}) {
  const [name, setName] = useState(initial?.name ?? '')
  const [host, setHost] = useState(initial?.host ?? '')
  const [port, setPort] = useState(initial?.port ? String(initial.port) : '22')
  const [username, setUsername] = useState(initial?.username ?? 'root')
  const [authType, setAuthType] = useState<'password' | 'key'>(initial?.auth_type ?? 'password')
  const [credential, setCredential] = useState('')
  const [description, setDescription] = useState(initial?.description ?? '')
  const [proxyUrl, setProxyUrl] = useState(initial?.proxy_url ?? '')
  const [tagsInput, setTagsInput] = useState(initial?.tags?.join(', ') ?? '')

  const [securityProfile, setSecurityProfile] = useState<HostSecurityProfile>(normalizeProfile(initial))
  const [defaultCwd, setDefaultCwd] = useState(initial?.default_cwd ?? '')
  const [writablePaths, setWritablePaths] = useState<string[]>(initial?.writable_paths ?? ['/tmp'])
  const [allowedChannels, setAllowedChannels] = useState<HostChannelKey[]>(
    initial?.allowed_channels ?? ['web', 'qq_private'],
  )
  const [timeoutSeconds, setTimeoutSeconds] = useState(String(initial?.timeout_seconds ?? 30))
  const [sensitivePaths, setSensitivePaths] = useState<string[]>(initial?.sensitive_paths ?? [])
  const [customRules, setCustomRules] = useState<HostCustomRule[]>(initial?.custom_rules ?? [])
  const [advancedOpen, setAdvancedOpen] = useState(false)

  const trimmedCwd = defaultCwd.trim()
  const cwdInWritable = trimmedCwd.length > 0 && writablePaths.includes(trimmedCwd)
  const toggleCwdWritable = (checked: boolean) => {
    if (!trimmedCwd) return
    setWritablePaths((prev) =>
      checked
        ? prev.includes(trimmedCwd)
          ? prev
          : [...prev, trimmedCwd]
        : prev.filter((p) => p !== trimmedCwd),
    )
  }

  const toggleChannel = (key: HostChannelKey) => {
    setAllowedChannels((prev) =>
      prev.includes(key) ? prev.filter((c) => c !== key) : [...prev, key],
    )
  }

  const updateRule = (idx: number, patch: Partial<HostCustomRule>) => {
    setCustomRules((prev) => prev.map((rule, i) => (i === idx ? { ...rule, ...patch } : rule)))
  }
  const addRule = () => {
    setCustomRules((prev) => [
      ...prev,
      { id: `rule_${Date.now()}_${prev.length}`, pattern: '', action: 'ask', description: '' },
    ])
  }
  const removeRule = (idx: number) => {
    setCustomRules((prev) => prev.filter((_, i) => i !== idx))
  }

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault()
    if (!name.trim() || !host.trim() || !username.trim()) return

    const tags = tagsInput
      .split(/[,，\s]+/)
      .map((t) => t.trim())
      .filter(Boolean)

    const timeout = Math.max(5, Math.min(600, parseInt(timeoutSeconds, 10) || 30))

    const payload: HostCreate = {
      name: name.trim(),
      host: host.trim(),
      port: parseInt(port, 10) || 22,
      username: username.trim(),
      auth_type: authType,
      proxy_url: proxyUrl.trim(),
      default_cwd: defaultCwd.trim(),
      description: description.trim(),
      tags,
      security_profile: securityProfile,
      safe_mode: securityProfile === 'observe_only',
      writable_paths: writablePaths.map((p) => p.trim()).filter(Boolean),
      sensitive_paths: sensitivePaths.map((p) => p.trim()).filter(Boolean),
      custom_rules: customRules
        .filter((r) => r.pattern.trim())
        .map((r) => ({
          id: r.id || `rule_${Math.random().toString(36).slice(2, 8)}`,
          pattern: r.pattern.trim(),
          action: r.action,
          description: r.description?.trim() || undefined,
        })),
      allowed_channels: allowedChannels,
      timeout_seconds: timeout,
    }

    if (credential.trim()) {
      payload.credential = credential.trim()
    }

    onSubmit(payload)
  }

  return (
    <form onSubmit={handleSubmit} className="space-y-4">
      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
        <div className="space-y-1.5">
          <Label className="text-xs font-semibold text-muted-foreground uppercase tracking-wider">
            主机别名 <span className="text-destructive">*</span>
          </Label>
          <Input
            placeholder="例如：生产服务器 / 数据库节点 01"
            value={name}
            onChange={(e) => setName(e.target.value)}
            className="rounded-xl border-border bg-background"
            required
          />
        </div>

        <div className="space-y-1.5">
          <Label className="text-xs font-semibold text-muted-foreground uppercase tracking-wider">
            标签 <span className="normal-case font-normal text-muted-foreground">(英文或逗号分隔)</span>
          </Label>
          <Input
            placeholder="prod, gpu, web, cluster"
            value={tagsInput}
            onChange={(e) => setTagsInput(e.target.value)}
            className="rounded-xl border-border bg-background"
          />
        </div>
      </div>

      <div className="grid grid-cols-3 gap-3">
        <div className="col-span-2 space-y-1.5">
          <Label className="text-xs font-semibold text-muted-foreground uppercase tracking-wider">
            IP 地址 / 域名 <span className="text-destructive">*</span>
          </Label>
          <Input
            placeholder="192.168.1.100 或 server.example.com"
            value={host}
            onChange={(e) => setHost(e.target.value)}
            className="rounded-xl border-border bg-background font-mono text-sm"
            required
          />
        </div>

        <div className="space-y-1.5">
          <Label className="text-xs font-semibold text-muted-foreground uppercase tracking-wider">
            SSH 端口
          </Label>
          <Input
            type="number"
            placeholder="22"
            value={port}
            onChange={(e) => setPort(e.target.value)}
            className="rounded-xl border-border bg-background font-mono text-sm"
          />
        </div>
      </div>

      <div className="space-y-1.5">
        <Label className="text-xs font-semibold text-muted-foreground uppercase tracking-wider">
          网络代理 (可选)
        </Label>
        <Input
          placeholder="socks5://127.0.0.1:1080 或 http://user:pass@10.0.0.1:8080"
          value={proxyUrl}
          onChange={(e) => setProxyUrl(e.target.value)}
          className="rounded-xl border-border bg-background font-mono text-sm"
        />
        <p className="text-[11px] text-muted-foreground">
          支持 HTTP CONNECT 与 SOCKS5 出网代理（http://, https://, socks5://, socks5h://），SOCKS5 自动启用远端 DNS 解析。
        </p>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
        <div className="space-y-1.5">
          <Label className="text-xs font-semibold text-muted-foreground uppercase tracking-wider">
            SSH 登录用户 <span className="text-destructive">*</span>
          </Label>
          <Input
            placeholder="root / ubuntu / debian"
            value={username}
            onChange={(e) => setUsername(e.target.value)}
            className="rounded-xl border-border bg-background font-mono text-sm"
            required
          />
        </div>

        <div className="space-y-1.5">
          <Label className="text-xs font-semibold text-muted-foreground uppercase tracking-wider">
            认证方式
          </Label>
          <div className="flex gap-2">
            <Button
              type="button"
              variant={authType === 'password' ? 'default' : 'outline'}
              className="flex-1 rounded-xl text-xs gap-1.5"
              onClick={() => setAuthType('password')}
            >
              <Lock className="w-3.5 h-3.5" />
              密码认证
            </Button>
            <Button
              type="button"
              variant={authType === 'key' ? 'default' : 'outline'}
              className="flex-1 rounded-xl text-xs gap-1.5"
              onClick={() => setAuthType('key')}
            >
              <Key className="w-3.5 h-3.5" />
              私钥认证
            </Button>
          </div>
        </div>
      </div>

      <div className="space-y-1.5">
        <Label className="text-xs font-semibold text-muted-foreground uppercase tracking-wider">
          {authType === 'password' ? 'SSH 密码' : 'SSH 私钥内容 (OpenSSH / RSA / ED25519)'}
          {initial?.credential_set && !credential && (
            <span className="ml-2 normal-case text-[11px] text-green-600 dark:text-green-400 font-normal">
              (已保存凭据，留空表示保持不变)
            </span>
          )}
        </Label>
        {authType === 'password' ? (
          <PasswordInput
            placeholder={initial?.credential_set ? '•••••••• (保持原密码)' : '输入远程登录密码'}
            value={credential}
            onChange={(e) => setCredential(e.target.value)}
            className="rounded-xl border-border bg-background"
          />
        ) : (
          <Textarea
            placeholder={
              initial?.credential_set
                ? '-----BEGIN OPENSSH PRIVATE KEY-----\n••••••••\n-----END OPENSSH PRIVATE KEY-----\n(保持原私钥)'
                : '-----BEGIN OPENSSH PRIVATE KEY-----\n...\n-----END OPENSSH PRIVATE KEY-----'
            }
            value={credential}
            onChange={(e) => setCredential(e.target.value)}
            rows={4}
            className="rounded-xl border-border bg-background font-mono text-xs leading-relaxed"
          />
        )}
      </div>

      <div className="space-y-1.5">
        <Label className="text-xs font-semibold text-muted-foreground uppercase tracking-wider">
          描述信息 (可选)
        </Label>
        <Input
          placeholder="说明主机用途、机房位置或环境"
          value={description}
          onChange={(e) => setDescription(e.target.value)}
          className="rounded-xl border-border bg-background"
        />
      </div>

      {/* Host Security Profile Selector (4 cards) */}
      <div className="space-y-2 pt-1">
        <Label className="text-xs font-semibold text-muted-foreground uppercase tracking-wider">
          主机安全画像（权限上限 Ceiling）
        </Label>
        <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5">
          {SECURITY_PROFILES.map((profile) => {
            const active = securityProfile === profile.key
            const Icon = profile.icon
            return (
              <div
                key={profile.key}
                onClick={() => setSecurityProfile(profile.key)}
                className={`p-3 rounded-xl border cursor-pointer transition-all ${
                  active ? profile.activeClass : 'border-border/80 bg-accent/20 hover:border-border'
                }`}
              >
                <div className={`flex items-center gap-1.5 font-medium text-sm ${profile.iconClass}`}>
                  <Icon className="w-4 h-4" />
                  <span>{profile.label}</span>
                  <span className="text-[11px] font-mono opacity-70">({profile.tagline})</span>
                </div>
                <p className="text-xs text-muted-foreground mt-1 leading-normal">{profile.desc}</p>
              </div>
            )
          })}
        </div>
      </div>

      {/* Runtime boundary: default cwd / writable paths / timeout */}
      <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
        <div className="space-y-1.5">
          <Label className="text-xs font-semibold text-muted-foreground uppercase tracking-wider">
            默认工作目录 (default_cwd)
          </Label>
          <Input
            placeholder="/var/www 或 /srv/app"
            value={defaultCwd}
            onChange={(e) => setDefaultCwd(e.target.value)}
            className="rounded-xl border-border bg-background font-mono text-sm"
          />
          <p className="text-[11px] text-muted-foreground">命令的相对路径以此为基准解析。</p>
        </div>

        <div className="space-y-1.5">
          <Label className="text-xs font-semibold text-muted-foreground uppercase tracking-wider">
            命令超时（秒）
          </Label>
          <Input
            type="number"
            min={5}
            max={600}
            value={timeoutSeconds}
            onChange={(e) => setTimeoutSeconds(e.target.value)}
            className="rounded-xl border-border bg-background font-mono text-sm"
          />
          <p className="text-[11px] text-muted-foreground">范围 5 ~ 600 秒，默认 30 秒。</p>
        </div>

        <div className="space-y-1.5">
          <Label className="text-xs font-semibold text-muted-foreground uppercase tracking-wider">
            允许接入通道
          </Label>
          <div className="space-y-1.5">
            {CHANNEL_OPTIONS.map((opt) => {
              const checked = allowedChannels.includes(opt.key)
              return (
                <button
                  key={opt.key}
                  type="button"
                  onClick={() => toggleChannel(opt.key)}
                  className={`w-full flex items-center gap-2 px-2.5 py-1.5 rounded-lg border text-left transition-colors cursor-pointer ${
                    checked
                      ? 'border-foreground/30 bg-accent/60 text-foreground'
                      : 'border-border/70 bg-accent/10 text-muted-foreground hover:bg-accent/30'
                  }`}
                  title={opt.desc}
                >
                  <span
                    className={`w-3.5 h-3.5 rounded border flex items-center justify-center shrink-0 ${
                      checked ? 'bg-foreground text-background border-foreground' : 'border-muted-foreground/40'
                    }`}
                  >
                    {checked && <Check className="w-2.5 h-2.5 stroke-[3]" />}
                  </span>
                  <span className="text-xs font-medium">{opt.label}</span>
                </button>
              )
            })}
          </div>
        </div>
      </div>

      <div className="space-y-1.5">
        <Label className="text-xs font-semibold text-muted-foreground uppercase tracking-wider">
          允许常规写入目录 (writable_paths)
        </Label>
        <TagInput
          value={writablePaths}
          onChange={setWritablePaths}
          placeholder="输入目录后回车，例：/tmp、/var/www"
        />
        <label className="flex items-center gap-2 text-[11px] text-muted-foreground cursor-pointer select-none">
          <input
            type="checkbox"
            className="h-3.5 w-3.5 rounded border-border"
            checked={cwdInWritable}
            disabled={!trimmedCwd}
            onChange={(e) => toggleCwdWritable(e.target.checked)}
          />
          <span>{trimmedCwd ? `将默认工作目录 ${trimmedCwd} 加入允许写入范围` : '填写默认工作目录后可一键加入写入范围'}</span>
        </label>
      </div>

      {/* Advanced collapsible: custom rules + extra sensitive paths */}
      <div className="rounded-xl border border-border/80 bg-accent/10">
        <button
          type="button"
          onClick={() => setAdvancedOpen((v) => !v)}
          className="w-full flex items-center justify-between px-3.5 py-2.5 text-xs font-semibold text-muted-foreground hover:text-foreground transition-colors"
        >
          <span className="flex items-center gap-2">
            <SlidersHorizontal className="w-3.5 h-3.5" />
            高级设置（单机自定义通配规则 · 单机附加敏感路径）
          </span>
          {advancedOpen ? <ChevronUp className="w-4 h-4" /> : <ChevronDown className="w-4 h-4" />}
        </button>
        {advancedOpen && (
          <div className="border-t border-border/70 p-3.5 space-y-4">
            <div className="space-y-2">
              <div className="flex items-center justify-between">
                <Label className="text-xs font-semibold text-muted-foreground">
                  单机自定义通配规则 (custom_rules)
                </Label>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={addRule}
                  className="h-7 rounded-lg text-xs gap-1 border-border"
                >
                  <Plus className="w-3 h-3" />
                  添加规则
                </Button>
              </div>
              {customRules.length === 0 ? (
                <p className="text-[11px] text-muted-foreground/70 italic">暂无自定义规则，未命中时使用安全画像矩阵裁决。</p>
              ) : (
                <div className="space-y-2">
                  {customRules.map((rule, idx) => (
                    <div key={rule.id || idx} className="grid grid-cols-12 gap-2 items-center">
                      <Input
                        value={rule.pattern}
                        onChange={(e) => updateRule(idx, { pattern: e.target.value })}
                        placeholder="前缀或 * 通配，如 systemctl restart *"
                        className="col-span-5 rounded-lg border-border bg-background font-mono text-xs h-8"
                      />
                      <select
                        value={rule.action}
                        onChange={(e) => updateRule(idx, { action: e.target.value as PolicyVerdict })}
                        className="col-span-3 rounded-lg border border-border bg-background text-xs h-8 px-2"
                      >
                        <option value="allow">允许 (allow)</option>
                        <option value="ask">审批 (ask)</option>
                        <option value="deny">拒绝 (deny)</option>
                      </select>
                      <Input
                        value={rule.description ?? ''}
                        onChange={(e) => updateRule(idx, { description: e.target.value })}
                        placeholder="说明(可选)"
                        className="col-span-3 rounded-lg border-border bg-background text-xs h-8"
                      />
                      <button
                        type="button"
                        onClick={() => removeRule(idx)}
                        className="col-span-1 flex items-center justify-center h-8 rounded-lg text-muted-foreground hover:text-destructive hover:bg-destructive/10 transition-colors"
                        title="删除规则"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  ))}
                </div>
              )}
              <p className="text-[11px] text-muted-foreground/80">
                自定义规则严格受全局硬拦截红线压制，无法放行命中红线的毁灭性指令。
              </p>
            </div>

            <div className="space-y-1.5">
              <Label className="text-xs font-semibold text-muted-foreground">
                单机附加敏感路径 (sensitive_paths)
              </Label>
              <TagInput
                value={sensitivePaths}
                onChange={setSensitivePaths}
                placeholder="输入额外受限路径通配，如 /srv/secrets/*"
              />
            </div>
          </div>
        )}
      </div>

      <div className="flex gap-2 pt-2">
        <Button
          type="submit"
          disabled={!name.trim() || !host.trim() || !username.trim() || isPending}
          className="rounded-xl bg-foreground text-background hover:opacity-90 gap-1.5"
        >
          {isPending ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Check className="h-3.5 w-3.5" />}
          {initial ? '保存主机配置' : '添加主机'}
        </Button>
        {onCancel && (
          <Button type="button" variant="outline" onClick={onCancel} className="rounded-xl border-border gap-1.5">
            <X className="h-3.5 w-3.5" />
            取消
          </Button>
        )}
      </div>
    </form>
  )
}

export default function Hosts() {
  const qc = useQueryClient()
  const navigate = useNavigate()
  const { data: hosts = [], isPending } = useQuery({ queryKey: ['hosts'], queryFn: api.listHosts })
  const [editingId, setEditingId] = useState<string | null>(null)
  const [showCreate, setShowCreate] = useState(false)
  const [testingId, setTestingId] = useState<string | null>(null)
  const [testResult, setTestResult] = useState<{ id: string; result: api.TestHostResult } | null>(null)

  const createHost = useMutation({
    mutationFn: api.createHost,
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['hosts'] })
      setShowCreate(false)
    },
  })

  const updateHost = useMutation({
    mutationFn: ({ id, data }: { id: string; data: api.HostUpdate }) => api.updateHost(id, data),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['hosts'] })
      setEditingId(null)
    },
  })

  const deleteHost = useMutation({
    mutationFn: api.deleteHost,
    onSuccess: () => qc.invalidateQueries({ queryKey: ['hosts'] }),
  })

  const handleTestConnection = async (hostItem: HostType) => {
    setTestingId(hostItem.id)
    setTestResult(null)
    try {
      const res = await api.testHostConnection(hostItem.id)
      setTestResult({ id: hostItem.id, result: res })
      qc.invalidateQueries({ queryKey: ['hosts'] })
    } catch (err: any) {
      setTestResult({
        id: hostItem.id,
        result: { ok: false, message: err.message || '连接测试失败' },
      })
    } finally {
      setTestingId(null)
    }
  }

  return (
    <div className="p-8 w-[880px] max-w-full mx-auto space-y-6">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-2xl font-bold tracking-tight">主机管理 (SSH Hosts)</h1>
          <p className="text-sm text-muted-foreground mt-1">
            配置可供对话与 Agent 调用的 Linux / Unix 远程主机，按安全画像设定不可突破的权限上限
          </p>
        </div>
        <Button
          onClick={() => setShowCreate(v => !v)}
          className="rounded-xl bg-foreground text-background hover:opacity-90 gap-2 shrink-0 shadow-xs"
        >
          <Plus className="h-4 w-4" />
          添加主机
        </Button>
      </div>

      {showCreate && (
        <Card className="rounded-2xl border-border bg-card shadow-sm">
          <CardContent className="p-6">
            <h3 className="font-semibold text-base mb-4">添加新 SSH 主机</h3>
            <HostForm
              onSubmit={data => createHost.mutate(data as HostCreate)}
              onCancel={() => setShowCreate(false)}
              isPending={createHost.isPending}
            />
          </CardContent>
        </Card>
      )}

      {hosts.length === 0 && !isPending ? (
        <div className="flex flex-col items-center justify-center py-24 text-center rounded-2xl border border-dashed border-border/80">
          <div className="w-12 h-12 rounded-2xl bg-secondary flex items-center justify-center text-muted-foreground mb-4">
            <Server className="h-6 w-6" />
          </div>
          <p className="font-semibold text-base">暂无配置的主机</p>
          <p className="text-sm text-muted-foreground mt-1 max-w-sm">
            添加 SSH 服务器后，可以在 Bots 助手或 Agent 中直接查询主机运行状态、服务进程与日志。
          </p>
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-4">
          {hosts.map(hostItem => {
            const isEditing = editingId === hostItem.id
            const isTesting = testingId === hostItem.id
            const currentTestRes = testResult?.id === hostItem.id ? testResult.result : null
            const profile = normalizeProfile(hostItem)
            const channels = hostItem.allowed_channels ?? ['web', 'qq_private']

            return (
              <div
                key={hostItem.id}
                className="group rounded-2xl border border-border bg-card hover:border-foreground/20 transition-all p-5 shadow-xs space-y-4"
              >
                <div className="flex items-start justify-between gap-4">
                  <div className="flex items-start gap-3.5">
                    <div className="w-10 h-10 rounded-xl bg-secondary flex items-center justify-center shrink-0 mt-0.5">
                      <Server className="h-5 w-5 text-foreground" />
                    </div>
                    <div>
                      <div className="flex items-center gap-2 flex-wrap">
                        <h3 className="font-semibold text-base text-foreground">{hostItem.name}</h3>
                        <Badge
                          variant="outline"
                          className={`text-xs gap-1 py-0.5 ${PROFILE_BADGE_CLASS[profile]}`}
                        >
                          <ShieldCheck className="w-3 h-3" />
                          {PROFILE_LABEL[profile]}
                          <span className="font-mono opacity-70">({profile})</span>
                        </Badge>
                        {channels.map((ch) => (
                          <Badge
                            key={ch}
                            variant="outline"
                            className="text-xs gap-1 py-0.5 bg-sky-500/10 text-sky-600 dark:text-sky-400 border-sky-500/30 font-normal"
                          >
                            <Globe className="w-3 h-3" />
                            {CHANNEL_LABEL[ch]}
                          </Badge>
                        ))}
                        {hostItem.proxy_url_set && hostItem.proxy_url && (
                          <Badge variant="outline" className="text-xs bg-purple-500/10 text-purple-600 dark:text-purple-400 border-purple-500/30 gap-1 py-0.5 font-mono">
                            <Zap className="w-3 h-3 shrink-0" />
                            代理: {hostItem.proxy_url.toLowerCase().startsWith('socks5') ? 'SOCKS5' : 'HTTP'}
                          </Badge>
                        )}
                        <span className={`inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-medium ${
                          hostItem.status === 'active'
                            ? 'bg-green-100 text-green-800 dark:bg-green-900/40 dark:text-green-300'
                            : hostItem.status === 'error'
                            ? 'bg-red-100 text-red-800 dark:bg-red-900/40 dark:text-red-300'
                            : 'bg-muted text-muted-foreground'
                        }`}>
                          {hostItem.status === 'active' ? '在线' : hostItem.status === 'error' ? '连接异常' : '未连接'}
                        </span>
                      </div>

                      <div className="flex items-center gap-3 text-xs text-muted-foreground font-mono mt-1 flex-wrap">
                        <span>{hostItem.username}@{hostItem.host}:{hostItem.port}</span>
                        <span>•</span>
                        <span>{hostItem.auth_type === 'password' ? '密码认证' : '私钥认证'}</span>
                        {hostItem.credential_set && (
                          <span className="text-emerald-600 dark:text-emerald-400">已存凭据</span>
                        )}
                        {hostItem.proxy_url_set && hostItem.proxy_url && (
                          <>
                            <span>•</span>
                            <span className="text-purple-600 dark:text-purple-400 truncate max-w-[260px]" title={hostItem.proxy_url}>
                              via {hostItem.proxy_url}
                            </span>
                          </>
                        )}
                      </div>

                      <div className="flex items-center gap-3 text-xs text-muted-foreground mt-1.5 flex-wrap">
                        <span className="inline-flex items-center gap-1">
                          <FolderOpen className="w-3 h-3" />
                          默认目录: <span className="font-mono text-foreground/80">{hostItem.default_cwd?.trim() || '(未设置)'}</span>
                        </span>
                        <span className="inline-flex items-center gap-1">
                          <Clock className="w-3 h-3" />
                          超时: <span className="font-mono text-foreground/80">{hostItem.timeout_seconds ?? 30}s</span>
                        </span>
                        <span className="inline-flex items-center gap-1">
                          写入目录: <span className="font-mono text-foreground/80">{(hostItem.writable_paths ?? ['/tmp']).join(', ')}</span>
                        </span>
                      </div>

                      {hostItem.description && (
                        <p className="text-xs text-muted-foreground mt-2 leading-relaxed">
                          {hostItem.description}
                        </p>
                      )}

                      {hostItem.os_info && (
                        <div className="flex items-center gap-1.5 text-xs text-muted-foreground/80 mt-2 font-mono bg-accent/40 px-2.5 py-1 rounded-lg">
                          <Terminal className="w-3 h-3 shrink-0" />
                          <span className="truncate">{hostItem.os_info}</span>
                        </div>
                      )}

                      {hostItem.tags && hostItem.tags.length > 0 && (
                        <div className="flex flex-wrap gap-1.5 mt-3">
                          {hostItem.tags.map(tag => (
                            <Badge key={tag} variant="secondary" className="text-[11px] font-normal px-2 py-0.5 rounded-md">
                              {tag}
                            </Badge>
                          ))}
                        </div>
                      )}
                    </div>
                  </div>

                  <div className="flex items-center gap-1 shrink-0">
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => navigate(`/logs?tab=hosts&host_id=${encodeURIComponent(hostItem.id)}`)}
                      className="rounded-xl text-xs gap-1.5 h-8 px-2.5 border-border hover:bg-accent"
                      title="查看该主机的操作审计记录"
                    >
                      <History className="w-3.5 h-3.5 text-indigo-600 dark:text-indigo-400" />
                      审计记录
                    </Button>
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={isTesting}
                      onClick={() => handleTestConnection(hostItem)}
                      className="rounded-xl text-xs gap-1.5 h-8 px-2.5 border-border hover:bg-accent"
                      title="测试 SSH 连接与主机响应"
                    >
                      {isTesting ? (
                        <Loader2 className="w-3.5 h-3.5 animate-spin" />
                      ) : (
                        <Activity className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" />
                      )}
                      测试连接
                    </Button>
                    <Button
                      variant="ghost"
                      size="icon"
                      className="h-8 w-8 rounded-lg text-muted-foreground hover:text-foreground"
                      onClick={() => setEditingId(isEditing ? null : hostItem.id)}
                    >
                      {isEditing ? <X className="h-4 w-4" /> : <Pencil className="h-3.5 w-3.5" />}
                    </Button>
                    <Button
                      variant="ghost"
                      size="icon"
                      className="h-8 w-8 rounded-lg text-muted-foreground hover:text-destructive"
                      onClick={() => {
                        if (confirm(`确认删除主机「${hostItem.name}」？`)) deleteHost.mutate(hostItem.id)
                      }}
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </Button>
                  </div>
                </div>

                {currentTestRes && (
                  <div className={`p-3 rounded-xl text-xs border ${
                    (currentTestRes.ok || (currentTestRes as any).status === "success")
                      ? 'bg-emerald-500/10 border-emerald-500/30 text-emerald-800 dark:text-emerald-300'
                      : 'bg-destructive/10 border-destructive/30 text-destructive'
                  }`}>
                    <div className="font-semibold flex items-center justify-between">
                      <span>{(currentTestRes.ok || (currentTestRes as any).status === "success") ? '✓ 连接测试成功' : '✗ 连接测试失败'}</span>
                      {currentTestRes.latency_ms !== undefined && (
                        <span className="font-mono">{currentTestRes.latency_ms} ms</span>
                      )}
                    </div>
                    {currentTestRes.os_info && (
                      <div className="mt-1 font-mono text-[11px]">{currentTestRes.os_info}</div>
                    )}
                    {currentTestRes.message && !(currentTestRes.ok || (currentTestRes as any).status === "success") && (
                      <div className="mt-1 break-all">{currentTestRes.message}</div>
                    )}
                  </div>
                )}

                {isEditing && (
                  <div className="pt-4 border-t border-border">
                    <HostForm
                      initial={hostItem}
                      onSubmit={data => updateHost.mutate({ id: hostItem.id, data })}
                      onCancel={() => setEditingId(null)}
                      isPending={updateHost.isPending}
                    />
                  </div>
                )}
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}

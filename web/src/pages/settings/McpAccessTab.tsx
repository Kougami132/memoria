import { useMemo, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import {
  Check,
  Clock,
  Copy,
  Key,
  Pencil,
  Plus,
  Server,
  ShieldAlert,
  ShieldCheck,
  Trash2,
  X,
} from 'lucide-react'
import * as api from '@/api'
import type {
  Host,
  McpCredentialCreateResponse,
  McpCredentialPublicView,
  McpCredentialScopeMode,
} from '@/api'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Badge } from '@/components/ui/badge'
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from '@/components/ui/card'
import {
  PROFILE_BADGE_CLASS,
  PROFILE_LABEL,
  resolveHostProfile,
} from '@/lib/host-security'

function buildMcpConfigSnippet(token: string): string {
  const origin = typeof window !== 'undefined' ? window.location.origin : 'http://localhost:8000'
  return JSON.stringify(
    {
      mcpServers: {
        'memoria-hosts': {
          type: 'streamable-http',
          url: `${origin}/mcp`,
          headers: {
            Authorization: `Bearer ${token}`,
          },
        },
      },
    },
    null,
    2,
  )
}

async function writeClipboard(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text)
      return true
    }
  } catch {
    // 回退到兼容路径
  }
  try {
    const ta = document.createElement('textarea')
    ta.value = text
    ta.style.position = 'fixed'
    ta.style.opacity = '0'
    document.body.appendChild(ta)
    ta.select()
    const ok = typeof document.execCommand === 'function' ? document.execCommand('copy') : false
    ta.remove()
    return ok
  } catch {
    return false
  }
}

function formatTimestamp(iso: string | null | undefined): string {
  if (!iso) return '从未使用'
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return iso
  return d.toLocaleString('zh-CN', { hour12: false })
}

function HostScopeBadges({
  credential,
  hostNameById,
}: {
  credential: McpCredentialPublicView
  hostNameById: Map<string, string>
}) {
  if (credential.scope_mode === 'all') {
    return (
      <Badge variant="secondary" className="text-[10px] font-medium">
        全部受控主机
      </Badge>
    )
  }
  if (credential.host_ids.length === 0) {
    return <span className="text-[11px] text-muted-foreground">未绑定主机</span>
  }
  return (
    <div className="flex flex-wrap gap-1">
      {credential.host_ids.map((id) => (
        <Badge key={id} variant="outline" className="text-[10px] font-mono">
          {hostNameById.get(id) ?? id}
        </Badge>
      ))}
    </div>
  )
}

export default function McpAccessTab() {
  const qc = useQueryClient()
  const { data: credentialsData, isLoading: credentialsLoading } = useQuery({
    queryKey: ['mcp-credentials'],
    queryFn: api.listMcpCredentials,
  })
  const { data: hostsData } = useQuery({
    queryKey: ['hosts'],
    queryFn: api.listHosts,
  })
  const credentials = Array.isArray(credentialsData) ? credentialsData : []
  const hosts: Host[] = Array.isArray(hostsData) ? hostsData : []
  const hostNameById = useMemo(
    () => new Map(hosts.map((h) => [h.id, h.name])),
    [hosts],
  )

  // 创建表单状态
  const [createName, setCreateName] = useState('')
  const [createScopeMode, setCreateScopeMode] = useState<McpCredentialScopeMode>('subset')
  const [createHostIds, setCreateHostIds] = useState<string[]>([])
  const [createError, setCreateError] = useState<string | null>(null)
  const [isCreating, setIsCreating] = useState(false)

  // 一次性明文弹窗状态：仅驻留组件内存，关闭即清除
  const [createdSecret, setCreatedSecret] = useState<McpCredentialCreateResponse | null>(null)
  const [copiedKey, setCopiedKey] = useState<'token' | 'config' | null>(null)

  // 在线编辑/吊销状态
  const [editingId, setEditingId] = useState<string | null>(null)
  const [editName, setEditName] = useState('')
  const [editScopeMode, setEditScopeMode] = useState<McpCredentialScopeMode>('subset')
  const [editHostIds, setEditHostIds] = useState<string[]>([])
  const [editError, setEditError] = useState<string | null>(null)
  const [isEditingPending, setIsEditingPending] = useState(false)
  const [revokingId, setRevokingId] = useState<string | null>(null)

  const canCreate =
    Boolean(createName.trim()) && (createScopeMode === 'all' || createHostIds.length > 0)
  const canEdit =
    Boolean(editName.trim()) && (editScopeMode === 'all' || editHostIds.length > 0)

  const toggleId = (ids: string[], id: string) =>
    ids.includes(id) ? ids.filter((item) => item !== id) : [...ids, id]

  const handleCreate = async () => {
    if (!canCreate || isCreating) return
    setIsCreating(true)
    setCreateError(null)
    try {
      const created = await api.createMcpCredential({
        name: createName.trim(),
        scope_mode: createScopeMode,
        host_ids: createScopeMode === 'subset' ? createHostIds : [],
      })
      setCreatedSecret(created)
      setCopiedKey(null)
      setCreateName('')
      setCreateHostIds([])
      setCreateScopeMode('subset')
      await qc.invalidateQueries({ queryKey: ['mcp-credentials'] })
    } catch (e: unknown) {
      setCreateError(e instanceof Error ? e.message : String(e))
    } finally {
      setIsCreating(false)
    }
  }

  const closeCreatedDialog = () => {
    setCreatedSecret(null)
    setCopiedKey(null)
  }

  const handleCopy = async (key: 'token' | 'config', text: string) => {
    await writeClipboard(text)
    setCopiedKey(key)
  }

  const startEdit = (cred: McpCredentialPublicView) => {
    setEditingId(cred.id)
    setEditName(cred.name)
    setEditScopeMode(cred.scope_mode)
    setEditHostIds(cred.host_ids)
    setEditError(null)
  }

  const cancelEdit = () => {
    setEditingId(null)
    setEditName('')
    setEditScopeMode('subset')
    setEditHostIds([])
    setEditError(null)
  }

  const handleSaveEdit = async () => {
    if (!editingId || !canEdit || isEditingPending) return
    setIsEditingPending(true)
    setEditError(null)
    try {
      await api.updateMcpCredential(editingId, {
        name: editName.trim(),
        scope_mode: editScopeMode,
        host_ids: editScopeMode === 'subset' ? editHostIds : [],
      })
      cancelEdit()
      await qc.invalidateQueries({ queryKey: ['mcp-credentials'] })
    } catch (e: unknown) {
      setEditError(e instanceof Error ? e.message : String(e))
    } finally {
      setIsEditingPending(false)
    }
  }

  const handleRevoke = async (cred: McpCredentialPublicView) => {
    if (typeof window.confirm === 'function' && !window.confirm(`确定吊销凭证「${cred.name}」吗？`)) {
      return
    }
    setRevokingId(cred.id)
    try {
      await api.deleteMcpCredential(cred.id)
      if (editingId === cred.id) cancelEdit()
      await qc.invalidateQueries({ queryKey: ['mcp-credentials'] })
    } finally {
      setRevokingId(null)
    }
  }

  return (
    <div className="space-y-6">
      <div>
        <h2 className="text-xl font-bold tracking-tight">MCP 主机通道接入</h2>
        <p className="text-sm text-muted-foreground mt-0.5">
          管理外部 Coding Agent 的无状态 Streamable HTTP MCP 接入凭证与受控主机可见范围
        </p>
      </div>

      {/* 安全边界说明 */}
      <Card className="rounded-2xl border-border bg-card shadow-xs" data-testid="mcp-safety-card">
        <CardHeader className="pb-3">
          <div className="flex items-center gap-2">
            <ShieldCheck className="w-4 h-4 text-foreground" />
            <CardTitle className="text-base font-semibold">MCP 通道安全边界</CardTitle>
          </div>
          <CardDescription>
            /mcp 全程脱敏（真实地址、端口、登录用户名、代理地址与输出凭据均由服务端替换），并 100% 遵循每台受控主机自身的主机安全画像。
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-2.5 text-xs">
          <div className="grid grid-cols-1 md:grid-cols-3 gap-2.5">
            <div className="p-3 rounded-xl border border-border/70 bg-emerald-500/5">
              <div className="font-medium text-foreground">三档画像均支持只读查日志</div>
              <div className="text-[11px] text-muted-foreground mt-1 leading-relaxed">
                host_read_log 与只读查询指令在「只读观测」「标准受控」「全权自治」主机上均自动放行。
              </div>
            </div>
            <div className="p-3 rounded-xl border border-border/70 bg-blue-500/5">
              <div className="font-medium text-foreground">标准受控主机的变更请求自动拦截</div>
              <div className="text-[11px] text-muted-foreground mt-1 leading-relaxed">
                无交互通道下 0 等待 Fail-Closed：不创建审批单、不挂起请求，明确提示需人工执行或切换画像。
              </div>
            </div>
            <div className="p-3 rounded-xl border border-border/70 bg-amber-500/5">
              <div className="font-medium text-foreground">仅全权自治主机放行变更操作</div>
              <div className="text-[11px] text-muted-foreground mt-1 leading-relaxed">
                仅「全权自治」主机允许通过 MCP 执行变更操作；红线禁令与交互阻塞指令在所有主机上一律硬拦截。
              </div>
            </div>
          </div>
          <div className="flex items-start gap-2 p-3 rounded-xl bg-destructive/10 border border-destructive/20 text-destructive">
            <ShieldAlert className="w-4 h-4 shrink-0 mt-0.5" />
            <span className="leading-relaxed">
              外部接入凭证仅界定身份鉴权与可见受控主机集合，不携带任何独立于主机安全画像之外的权限上限；所有调用均记入「日志 -&gt; 主机审计」并可按「MCP 通道」筛选。
            </span>
          </div>
        </CardContent>
      </Card>

      {/* 创建凭证 */}
      <Card className="rounded-2xl border-border bg-card shadow-xs">
        <CardHeader className="pb-3">
          <div className="flex items-center gap-2">
            <Plus className="w-4 h-4 text-foreground" />
            <CardTitle className="text-base font-semibold">签发新的外部接入凭证</CardTitle>
          </div>
          <CardDescription>
            明文密钥仅在创建成功当次展示一次，后台仅保存单向 SHA-256 哈希与掩码前缀。
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="space-y-1.5">
            <Label className="text-xs font-semibold text-muted-foreground uppercase tracking-wider">
              凭证名称 <span className="text-destructive">*</span>
            </Label>
            <Input
              placeholder="输入凭证名称，例如：主力开发机 Coding Agent"
              aria-label="凭证名称"
              value={createName}
              onChange={(e) => setCreateName(e.target.value)}
              className="rounded-xl border-border bg-background"
            />
          </div>

          <div className="space-y-2">
            <Label className="text-xs font-semibold text-muted-foreground uppercase tracking-wider">
              主机可见范围
            </Label>
            <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5">
              <label className="flex items-start gap-2.5 p-3 rounded-xl border border-border/70 bg-accent/20 hover:bg-accent/40 cursor-pointer">
                <input
                  type="radio"
                  name="mcp-create-scope"
                  value="subset"
                  checked={createScopeMode === 'subset'}
                  onChange={() => setCreateScopeMode('subset')}
                  className="mt-0.5 h-4 w-4 accent-primary"
                />
                <div className="space-y-0.5">
                  <span className="text-xs font-medium text-foreground block">
                    指定受控主机子集（默认）
                  </span>
                  <span className="text-[11px] text-muted-foreground block leading-relaxed">
                    仅授权显式勾选的受控主机；后续新增的受控主机不会自动暴露给该凭证。
                  </span>
                </div>
              </label>
              <label className="flex items-start gap-2.5 p-3 rounded-xl border border-border/70 bg-accent/20 hover:bg-accent/40 cursor-pointer">
                <input
                  type="radio"
                  name="mcp-create-scope"
                  value="all"
                  checked={createScopeMode === 'all'}
                  onChange={() => setCreateScopeMode('all')}
                  className="mt-0.5 h-4 w-4 accent-primary"
                />
                <div className="space-y-0.5">
                  <span className="text-xs font-medium text-foreground block">
                    全部受控主机（含后续新增）
                  </span>
                  <span className="text-[11px] text-muted-foreground block leading-relaxed">
                    动态跟随系统当前已登记的全部受控主机，后续新增主机自动可见。
                  </span>
                </div>
              </label>
            </div>
          </div>

          {createScopeMode === 'subset' && (
            <div className="space-y-2">
              <div className="flex items-center gap-1.5 text-xs font-semibold text-muted-foreground uppercase tracking-wider">
                <Server className="w-3.5 h-3.5" />
                <span>选择可见受控主机</span>
              </div>
              {hosts.length === 0 ? (
                <div className="p-3 rounded-xl border border-dashed border-border text-xs text-muted-foreground">
                  暂无已登记受控主机，请先在「主机管理」添加受控主机。
                </div>
              ) : (
                <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
                  {hosts.map((host) => {
                    const profile = resolveHostProfile(host)
                    return (
                      <label
                        key={host.id}
                        className="flex items-start gap-2.5 p-2.5 rounded-xl border border-border/70 bg-background hover:bg-accent/30 cursor-pointer"
                      >
                        <input
                          type="checkbox"
                          value={host.id}
                          checked={createHostIds.includes(host.id)}
                          onChange={() => setCreateHostIds((ids) => toggleId(ids, host.id))}
                          className="mt-0.5 h-4 w-4 accent-primary"
                        />
                        <div className="min-w-0 flex-1 space-y-1">
                          <div className="flex items-center gap-1.5 flex-wrap">
                            <span className="text-xs font-medium text-foreground">{host.name}</span>
                            <span
                              className={`inline-flex items-center px-1.5 py-0.5 rounded border text-[10px] font-medium ${PROFILE_BADGE_CLASS[profile]}`}
                            >
                              {PROFILE_LABEL[profile]}
                            </span>
                          </div>
                          {host.tags?.length > 0 && (
                            <div className="flex flex-wrap gap-1">
                              {host.tags.map((tag) => (
                                <Badge key={tag} variant="secondary" className="text-[10px]">
                                  {tag}
                                </Badge>
                              ))}
                            </div>
                          )}
                        </div>
                      </label>
                    )
                  })}
                </div>
              )}
              {createHostIds.length === 0 && (
                <p className="text-[11px] text-amber-600 dark:text-amber-400">
                  请至少勾选 1 台受控主机（未选主机时无法创建凭证）
                </p>
              )}
            </div>
          )}

          {createError && (
            <div role="alert" className="text-xs text-destructive bg-destructive/10 p-2.5 rounded-xl border border-destructive/20 break-all">
              {createError}
            </div>
          )}

          <div className="flex justify-end">
            <Button
              type="button"
              onClick={handleCreate}
              disabled={isCreating || !canCreate}
              className="rounded-xl bg-foreground text-background hover:opacity-90 gap-2 shadow-xs cursor-pointer"
            >
              <Key className="h-4 w-4" />
              {isCreating ? '创建中…' : '创建凭证'}
            </Button>
          </div>
        </CardContent>
      </Card>

      {/* 已签发凭证列表 */}
      <Card className="rounded-2xl border-border bg-card shadow-xs">
        <CardHeader className="pb-3">
          <div className="flex items-center gap-2">
            <LockIcon />
            <CardTitle className="text-base font-semibold">已签发的外部接入凭证</CardTitle>
          </div>
          <CardDescription>
            支持在线修改凭证名称与绑定主机范围（无需更换客户端密钥），或一键吊销使其立即失效。
          </CardDescription>
        </CardHeader>
        <CardContent>
          <div data-testid="mcp-credentials-list" className="space-y-2.5">
            {credentialsLoading && credentials.length === 0 ? (
              <div className="text-xs text-muted-foreground py-4 text-center">正在加载凭证列表…</div>
            ) : credentials.length === 0 ? (
              <div className="text-xs text-muted-foreground py-6 text-center border border-dashed border-border rounded-xl">
                尚未签发任何外部接入凭证
              </div>
            ) : (
              credentials.map((cred) => {
                const isEditing = editingId === cred.id
                return (
                  <div
                    key={cred.id}
                    className="p-3 rounded-xl border border-border/70 bg-background space-y-2"
                  >
                    {isEditing ? (
                      <div data-testid="mcp-edit-form" className="space-y-3">
                        <div className="space-y-1.5">
                          <Label className="text-xs font-semibold text-muted-foreground uppercase tracking-wider">
                            凭证名称
                          </Label>
                          <Input
                            placeholder="输入凭证名称"
                            aria-label="编辑凭证名称"
                            value={editName}
                            onChange={(e) => setEditName(e.target.value)}
                            className="rounded-xl border-border bg-background"
                          />
                        </div>
                        <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
                          <label className="flex items-center gap-2 text-xs cursor-pointer">
                            <input
                              type="radio"
                              name="mcp-edit-scope"
                              value="subset"
                              checked={editScopeMode === 'subset'}
                              onChange={() => setEditScopeMode('subset')}
                              className="h-4 w-4 accent-primary"
                            />
                            <span>指定受控主机子集</span>
                          </label>
                          <label className="flex items-center gap-2 text-xs cursor-pointer">
                            <input
                              type="radio"
                              name="mcp-edit-scope"
                              value="all"
                              checked={editScopeMode === 'all'}
                              onChange={() => setEditScopeMode('all')}
                              className="h-4 w-4 accent-primary"
                            />
                            <span>全部受控主机（含后续新增）</span>
                          </label>
                        </div>
                        {editScopeMode === 'subset' && (
                          <div className="space-y-2">
                            {hosts.map((host) => {
                              const profile = resolveHostProfile(host)
                              return (
                                <label
                                  key={host.id}
                                  className="flex items-center gap-2 text-xs cursor-pointer"
                                >
                                  <input
                                    type="checkbox"
                                    value={host.id}
                                    checked={editHostIds.includes(host.id)}
                                    onChange={() =>
                                      setEditHostIds((ids) => toggleId(ids, host.id))
                                    }
                                    className="h-4 w-4 accent-primary"
                                  />
                                  <span>{host.name}</span>
                                  <span
                                    className={`inline-flex items-center px-1.5 py-0.5 rounded border text-[10px] font-medium ${PROFILE_BADGE_CLASS[profile]}`}
                                  >
                                    {PROFILE_LABEL[profile]}
                                  </span>
                                </label>
                              )
                            })}
                            {editHostIds.length === 0 && (
                              <p className="text-[11px] text-amber-600 dark:text-amber-400">
                                请至少勾选 1 台受控主机
                              </p>
                            )}
                          </div>
                        )}
                        {editError && (
                          <div role="alert" className="text-xs text-destructive break-all">
                            {editError}
                          </div>
                        )}
                        <div className="flex justify-end gap-2">
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            onClick={cancelEdit}
                            className="rounded-xl gap-1.5 cursor-pointer"
                          >
                            <X className="w-3.5 h-3.5" />
                            取消
                          </Button>
                          <Button
                            type="button"
                            size="sm"
                            onClick={handleSaveEdit}
                            disabled={isEditingPending || !canEdit}
                            className="rounded-xl gap-1.5 cursor-pointer"
                          >
                            <Check className="w-3.5 h-3.5" />
                            {isEditingPending ? '保存中…' : '保存修改'}
                          </Button>
                        </div>
                      </div>
                    ) : (
                      <>
                        <div className="flex flex-wrap items-start justify-between gap-2">
                          <div className="min-w-0 space-y-1">
                            <div className="flex items-center gap-2 flex-wrap">
                              <span className="text-sm font-medium text-foreground">
                                {cred.name}
                              </span>
                              <Badge variant="secondary" className="font-mono text-[10px]">
                                {cred.token_mask}
                              </Badge>
                            </div>
                            <div className="flex items-center gap-2 flex-wrap">
                              <span className="text-[11px] text-muted-foreground">授权范围：</span>
                              <HostScopeBadges credential={cred} hostNameById={hostNameById} />
                            </div>
                          </div>
                          <div className="flex items-center gap-1.5">
                            <Button
                              type="button"
                              variant="outline"
                              size="sm"
                              onClick={() => startEdit(cred)}
                              className="h-7 rounded-xl gap-1 text-xs cursor-pointer"
                            >
                              <Pencil className="w-3 h-3" />
                              编辑
                            </Button>
                            <Button
                              type="button"
                              variant="ghost"
                              size="sm"
                              onClick={() => handleRevoke(cred)}
                              disabled={revokingId === cred.id}
                              className="h-7 rounded-xl gap-1 text-xs text-rose-600 hover:text-rose-700 hover:bg-rose-50 dark:hover:bg-rose-950/40 cursor-pointer"
                            >
                              <Trash2 className="w-3 h-3" />
                              {revokingId === cred.id ? '吊销中…' : '吊销'}
                            </Button>
                          </div>
                        </div>
                        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px] text-muted-foreground">
                          <span className="inline-flex items-center gap-1">
                            <Clock className="w-3 h-3" />
                            创建于 {formatTimestamp(cred.created_at)}
                          </span>
                          <span className="inline-flex items-center gap-1">
                            <Clock className="w-3 h-3" />
                            最近使用：
                            {cred.last_used_at ? formatTimestamp(cred.last_used_at) : '从未使用'}
                          </span>
                        </div>
                      </>
                    )}
                  </div>
                )
              })
            )}
          </div>
        </CardContent>
      </Card>

      {/* 标准配置示例 */}
      <Card className="rounded-2xl border-border bg-card shadow-xs">
        <CardHeader className="pb-3">
          <CardTitle className="text-base font-semibold">标准 MCP 客户端配置示例</CardTitle>
          <CardDescription>
            将 &lt;YOUR_MCP_TOKEN&gt; 替换为创建凭证时一次性展示的明文令牌，即可在 Claude Code、Codex、Cursor 等客户端中直接使用 Streamable HTTP MCP 接入。
          </CardDescription>
        </CardHeader>
        <CardContent>
          <pre
            data-testid="mcp-config-template"
            className="p-3 bg-zinc-900 text-zinc-200 rounded-xl border border-zinc-800 whitespace-pre-wrap overflow-auto text-[11px] font-mono"
          >
            {buildMcpConfigSnippet('<YOUR_MCP_TOKEN>')}
          </pre>
        </CardContent>
      </Card>

      {/* 一次性明文弹窗 */}
      {createdSecret && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
          <div
            role="dialog"
            aria-modal="true"
            data-testid="mcp-created-dialog"
            className="w-full max-w-xl rounded-2xl border border-border bg-card shadow-xl max-h-[90vh] overflow-auto"
          >
            <div className="p-5 space-y-4">
              <div className="flex items-start justify-between gap-3">
                <div>
                  <h3 className="text-base font-semibold">凭证已创建：{createdSecret.name}</h3>
                  <p className="text-xs text-amber-600 dark:text-amber-400 mt-1">
                    此密钥仅展示一次，关闭后无法再次查看完整明文。请立即复制并妥善保存。
                  </p>
                </div>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={closeCreatedDialog}
                  className="h-7 rounded-xl gap-1 text-xs cursor-pointer"
                >
                  <X className="w-3.5 h-3.5" />
                  关闭
                </Button>
              </div>

              <div className="space-y-1.5">
                <Label className="text-xs font-semibold text-muted-foreground uppercase tracking-wider">
                  一次性明文 Token
                </Label>
                <div className="flex items-center gap-2">
                  <code
                    data-testid="mcp-plaintext-token"
                    className="flex-1 p-2.5 rounded-xl bg-zinc-900 text-emerald-300 border border-zinc-800 font-mono text-xs break-all select-all"
                  >
                    {createdSecret.token}
                  </code>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => handleCopy('token', createdSecret.token)}
                    className="h-8 rounded-xl gap-1.5 text-xs cursor-pointer"
                  >
                    {copiedKey === 'token' ? (
                      <Check className="w-3.5 h-3.5 text-emerald-500" />
                    ) : (
                      <Copy className="w-3.5 h-3.5" />
                    )}
                    复制明文 Token
                  </Button>
                </div>
              </div>

              <div className="space-y-1.5">
                <div className="flex items-center justify-between">
                  <Label className="text-xs font-semibold text-muted-foreground uppercase tracking-wider">
                    Streamable HTTP MCP 接入配置
                  </Label>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() =>
                      handleCopy('config', buildMcpConfigSnippet(createdSecret.token))
                    }
                    className="h-7 rounded-xl gap-1.5 text-xs cursor-pointer"
                  >
                    {copiedKey === 'config' ? (
                      <Check className="w-3.5 h-3.5 text-emerald-500" />
                    ) : (
                      <Copy className="w-3.5 h-3.5" />
                    )}
                    复制 MCP 配置
                  </Button>
                </div>
                <pre
                  data-testid="mcp-config-snippet"
                  className="p-3 bg-zinc-900 text-zinc-200 rounded-xl border border-zinc-800 whitespace-pre-wrap overflow-auto text-[11px] font-mono"
                >
                  {buildMcpConfigSnippet(createdSecret.token)}
                </pre>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}

function LockIcon() {
  return <ShieldCheck className="w-4 h-4 text-foreground" />
}
